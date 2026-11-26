/** Exercises the actual ViewSDK over a local pipe/socket, without a model or PiDesk UI. */
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  acquireProcessViewClient, disposeProcessViewClient, processViewClientRefCount,
  releaseProcessViewClient, VIEW_HOST_CAPABILITIES, VIEW_LIMITS, VIEW_PROTOCOL_VERSION,
  type ViewEvent, type ViewOpenPayload,
} from "@pidesk/view-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SubagentsDesktopPanel } from "../src/desktop-panel.js";
import type { AgentRecord } from "../src/types.js";

interface Frame {
  id: string;
  type: string;
  payload: ViewOpenPayload;
}

function record(id: string, rootSessionId: string): AgentRecord {
  return {
    id, rootSessionId, type: "Explore", description: `task-${id}`, status: "running",
    startedAt: 1000, toolUses: 0, compactionCount: 0,
    lifetimeUsage: { input: 0, output: 0, cacheWrite: 0, cost: 0 },
    ownUsage: { input: 0, output: 0, cacheWrite: 0, cost: 0 },
  };
}

function context(id: string): ExtensionContext {
  return { sessionManager: { getSessionId: () => id, getBranch: () => [] } } as unknown as ExtensionContext;
}

describe("SubagentsDesktopPanel with the real ViewSDK", () => {
  let server: Server;
  let sockets: Socket[];
  let frames: Frame[];
  let auth: { token: string; sessionId?: string }[];
  let panel: SubagentsDesktopPanel;
  let records: AgentRecord[];
  let emitter: EventEmitter;
  let manager: {
    listAgents: () => AgentRecord[];
    getRecord: (id: string) => AgentRecord | undefined;
    abort: ReturnType<typeof vi.fn<(id: string) => boolean>>;
  };

  beforeEach(async () => {
    disposeProcessViewClient();
    sockets = [];
    frames = [];
    auth = [];
    records = [record("a", "main-a"), record("b", "main-b")];
    emitter = new EventEmitter();
    const pi: Pick<ExtensionAPI, "events"> = { events: {
      emit: (event, data) => { emitter.emit(event, data); },
      on: (event, handler) => { emitter.on(event, handler); return () => { emitter.off(event, handler); }; },
    } };
    manager = {
      listAgents: () => records,
      getRecord: id => records.find(r => r.id === id),
      abort: vi.fn(id => {
        const agent = records.find(r => r.id === id);
        if (!agent) return false;
        agent.status = "stopped";
        return true;
      }),
    };
    panel = new SubagentsDesktopPanel(pi, manager);
    const endpoint = process.platform === "win32"
      ? `\\\\.\\pipe\\pi-subagents-test-${randomUUID()}`
      : join(tmpdir(), `pi-sa-${randomUUID()}.sock`);
    for (const prefix of ["PIDESK_VIEW_", "PI_VIEW_"]) {
      for (const key of ["RENDEZVOUS", "ENDPOINT", "TOKEN", "SESSION", "ROLE", "CONTRIBUTION_KEYS"]) vi.stubEnv(`${prefix}${key}`, undefined);
    }
    vi.stubEnv("PIDESK_VIEW_ENDPOINT", endpoint);
    vi.stubEnv("PIDESK_VIEW_TOKEN", "local-test-token");
    vi.stubEnv("PIDESK_VIEW_SESSION", "desktop-a");
    vi.stubEnv("PIDESK_VIEW_ROLE", "session");
    vi.stubEnv("PIDESK_VIEW_CONTRIBUTION_KEYS", JSON.stringify({ subagents: "ck:test-subagents" }));
    server = createServer(socket => {
      sockets.push(socket);
      socket.setEncoding("utf8");
      let buffer = "";
      let authenticated = false;
      socket.on("data", chunk => {
        buffer += chunk;
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const message = JSON.parse(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
          if (!authenticated) {
            authenticated = true;
            auth.push(message);
            socket.write(`${JSON.stringify({
              v: VIEW_PROTOCOL_VERSION, id: "", type: "hello", payload: {
                protocol: VIEW_PROTOCOL_VERSION, placements: ["panel"], capabilities: VIEW_HOST_CAPABILITIES, limits: VIEW_LIMITS,
              },
            })}\n`);
          } else {
            frames.push(message);
            if (message.type === "open") socket.write(`${JSON.stringify({
              v: VIEW_PROTOCOL_VERSION, id: message.id, type: "opened", payload: { placement: "panel", panelId: "subagents" },
            })}\n`);
          }
          newline = buffer.indexOf("\n");
        }
      });
      socket.on("error", () => {});
    });
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(endpoint, resolve); });
  });

  afterEach(async () => {
    panel.stop();
    disposeProcessViewClient();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => { server.close(() => resolve()); });
    vi.unstubAllEnvs();
  });

  async function opened(): Promise<Frame> {
    await vi.waitFor(() => expect(frames.some(f => f.type === "open")).toBe(true));
    await vi.waitFor(() => expect(frames.some(f => f.type === "update")).toBe(true));
    return frames.find(f => f.type === "open")!;
  }

  function send(viewId: string, event: ViewEvent): void {
    sockets.at(-1)!.write(`${JSON.stringify({ v: VIEW_PROTOCOL_VERSION, id: viewId, type: "event", payload: event })}\n`);
  }

  it("registers a right panel under the Host id, with only the pi session's agents", async () => {
    panel.start(context("main-a"));
    const frame = await opened();
    expect(auth[0]).toMatchObject({ sessionId: "desktop-a" });
    expect(frame.payload).toMatchObject({
      placement: "panel", placementRequired: true, sessionId: "desktop-a",
      contributionKey: "ck:test-subagents", placementHint: { panelId: "subagents" },
    });
    expect(JSON.stringify(frame.payload.root)).toContain("task-a");
    expect(JSON.stringify(frame.payload.root)).not.toContain("task-b");
  });

  it("coalesces rapid stream changes and sends the newest statistics", async () => {
    panel.start(context("main-a"));
    await opened();
    const before = frames.filter(f => f.type === "update").length;
    for (let i = 1; i <= 40; i++) { records[0].toolUses = i; panel.refresh(); }
    await vi.waitFor(() => expect(JSON.stringify(frames.at(-1))).toContain("40 次工具调用"));
    expect(frames.filter(f => f.type === "update").length - before).toBe(1);
  });

  it("recomputes snapshots on completion without consuming the model's notification", async () => {
    panel.start(context("main-a"));
    await opened();
    records[0].status = "completed";
    records[0].result = "RESULT-A";
    emitter.emit("subagents:completed", { id: "a" });
    await vi.waitFor(() => expect(JSON.stringify(frames.at(-1))).toContain("RESULT-A"));
    expect(records[0].resultConsumed).toBeUndefined();
  });

  it("requires confirmation and checks the target's ownership again before stopping", async () => {
    panel.start(context("main-a"));
    const frame = await opened();
    send(frame.id, { type: "action", actionId: "subagents:confirm-stop" });
    send(frame.id, { type: "change", nodeId: "subagents:agents", value: "b" });
    send(frame.id, { type: "action", actionId: "subagents:stop" });
    await vi.waitFor(() => expect(JSON.stringify(frames.at(-1))).toContain("确认停止"));
    expect(manager.abort).not.toHaveBeenCalled();
    // Even a formerly valid selection loses authority when its owner changes.
    records[0].rootSessionId = "main-b";
    send(frame.id, { type: "action", actionId: "subagents:confirm-stop" });
    send(frame.id, { type: "action", actionId: "subagents:refresh" });
    await vi.waitFor(() => expect(JSON.stringify(frames.at(-1))).toContain("当前会话暂无子代理"));
    expect(manager.abort).not.toHaveBeenCalled();
  });

  it("stops the selected owned task after confirmation", async () => {
    panel.start(context("main-a"));
    const frame = await opened();
    send(frame.id, { type: "action", actionId: "subagents:stop" });
    await vi.waitFor(() => expect(JSON.stringify(frames.at(-1))).toContain("确认停止"));
    send(frame.id, { type: "action", actionId: "subagents:confirm-stop" });
    await vi.waitFor(() => expect(manager.abort).toHaveBeenCalledExactlyOnceWith("a"));
    expect(records[1].status).toBe("running");
  });

  it("replaces session state, releases listeners, and ignores old-view actions on switch", async () => {
    panel.start(context("main-a"));
    const old = await opened();
    expect(emitter.listenerCount("subagents:completed")).toBe(1);
    panel.start(context("main-b"));
    await vi.waitFor(() => expect(frames.filter(f => f.type === "open")).toHaveLength(2));
    const next = frames.filter(f => f.type === "open")[1];
    expect(next.payload.placementHint?.panelId).toBe(old.payload.placementHint?.panelId);
    expect(JSON.stringify(next.payload.root)).toContain("task-b");
    expect(JSON.stringify(next.payload.root)).not.toContain("task-a");
    expect(emitter.listenerCount("subagents:completed")).toBe(1);
    send(old.id, { type: "action", actionId: "subagents:stop" });
    send(old.id, { type: "action", actionId: "subagents:confirm-stop" });
    send(next.id, { type: "action", actionId: "subagents:refresh" });
    await vi.waitFor(() => expect(frames.at(-1)?.id).toBe(next.id));
    expect(manager.abort).not.toHaveBeenCalled();
  });

  it("does not release another extension's shared connection on shutdown", async () => {
    const peer = acquireProcessViewClient();
    expect(peer).not.toBeNull();
    try {
      panel.start(context("main-a"));
      await opened();
      expect(processViewClientRefCount()).toBe(2);
      panel.stop();
      expect(processViewClientRefCount()).toBe(1);
      expect(emitter.listenerCount("subagents:completed")).toBe(0);
      expect(await peer!.ensureConnected()).not.toBeNull();
    } finally {
      releaseProcessViewClient();
    }
  });

  it("re-registers with the same scope and panel id after a pipe drop", async () => {
    panel.start(context("main-a"));
    await opened();
    sockets[0].destroy();
    await vi.waitFor(() => expect(frames.filter(f => f.type === "open")).toHaveLength(2));
    const reopened = frames.filter(f => f.type === "open")[1];
    expect(reopened.payload.sessionId).toBe("desktop-a");
    expect(reopened.payload.placementHint?.panelId).toBe("subagents");
    expect(JSON.stringify(reopened.payload.root)).not.toContain("task-b");
  });

  it("does not publish a global/worker panel or retain a client without a Host session", () => {
    vi.stubEnv("PIDESK_VIEW_SESSION", undefined);
    panel.start(context("main-a"));
    expect(processViewClientRefCount()).toBe(0);
    vi.stubEnv("PIDESK_VIEW_SESSION", "desktop-a");
    vi.stubEnv("PIDESK_VIEW_ROLE", "worker");
    panel.start(context("main-a"));
    expect(processViewClientRefCount()).toBe(0);
    expect(emitter.eventNames()).toEqual([]);
  });

  it("cleans up safely if shutdown races with the first connection", async () => {
    panel.start(context("main-a"));
    panel.stop();
    expect(processViewClientRefCount()).toBe(0);
    expect(emitter.eventNames()).toEqual([]);
    await new Promise<void>(resolve => { setImmediate(resolve); });
    expect(manager.abort).not.toHaveBeenCalled();
    expect(frames.filter(f => f.type === "open")).toEqual([]);
  });
});
