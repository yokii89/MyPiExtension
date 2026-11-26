/** Finished owned agents must survive a real session-file reload without acquiring top-level controls. */
import { join } from "node:path";
import { type AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import type * as ViewSdkModule from "@pidesk/view-sdk";
import { VIEW_LIMITS } from "@pidesk/view-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as AgentRunnerModule from "../src/agent-runner.js";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof AgentRunnerModule>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

// These tests exercise the graph projection, never the developer's live PiDesk connection.
vi.mock("@pidesk/view-sdk", async () => {
  const actual = await vi.importActual<typeof ViewSdkModule>("@pidesk/view-sdk");
  return { ...actual, acquireProcessViewClient: () => undefined };
});

import { AgentManager } from "../src/agent-manager.js";
import { AGENT_RECORD_ENTRY_TYPE, type AgentRecordEntryData, findAgentRecordEntry, isAgentRecordEntryData } from "../src/agent-record-entry.js";
import { type RunOptions, type RunResult, resumeAgent, runAgent } from "../src/agent-runner.js";
import { sessionDesktopAgents } from "../src/desktop-panel.js";
import subagentsExtension from "../src/index.js";
import { createNestedSubagentTools } from "../src/nested-tools.js";
import { DesktopConversation } from "../src/ui/desktop-conversation.js";
import { newDesktopPanelState, renderDesktopPanel, SUBAGENTS_MAIN_ID } from "../src/ui/desktop-panel-view.js";
import { ctx, type Hermetic, hermeticDir, makePi, textOf } from "./helpers/boot-extension.js";

let hermetic: Hermetic;
let active: ReturnType<typeof boot> | undefined;
let manager: AgentManager | undefined;
let runTask: ((prompt: string, options: RunOptions, session: AgentSession) => Promise<Partial<RunResult> | undefined>) | undefined;

function mainSession(): SessionManager {
  const session = SessionManager.create(process.cwd(), join(hermetic.dir, "sessions"));
  session.appendMessage({ role: "user", content: "Run delegated work.", timestamp: 1 });
  return session;
}

function boot(initial: SessionManager) {
  let session = initial;
  const { pi, tools, lifecycle } = makePi();
  const context = ctx({ sessionManager: session });
  pi.appendEntry.mockImplementation((customType: string, data: unknown) => session.appendCustomEntry(customType, data));
  subagentsExtension(pi);
  const instance = {
    pi, tools, lifecycle, context,
    async start() { await lifecycle.get("session_start")({ type: "session_start", reason: "startup" }, context); },
    async flushNotifications() {
      await lifecycle.get("turn_end")({ message: { role: "assistant", stopReason: "stop" } }, context);
    },
    async rebind(next: SessionManager) {
      session = next;
      context.sessionManager = next;
      await instance.start();
    },
    async close() {
      await lifecycle.get("session_shutdown")({ type: "session_shutdown", reason: "reload" }, context);
      if (active === instance) active = undefined;
    },
    async spawn(prompt = "parent") {
      return tools.get("Agent").execute("tc-parent", {
        subagent_type: "Explore", description: "Inspect delegated work", prompt, run_in_background: false,
      }, undefined, undefined, context);
    },
  };
  active = instance;
  return instance;
}

function records(session: SessionManager): AgentRecordEntryData[] {
  return session.getBranch().flatMap(entry => entry.type === "custom" && entry.customType === AGENT_RECORD_ENTRY_TYPE
    && isAgentRecordEntryData(entry.data) ? [entry.data] : []);
}

function nestedTools(options: RunOptions, session: AgentSession) {
  if (!options.nestedRuntime) throw new Error("Missing nested manager bridge");
  return {
    tools: createNestedSubagentTools({
      ...options.nestedRuntime, pi: options.pi, allowedSubagents: "all", maxSubagentDepth: 4, configCwd: process.cwd(),
    }),
    context: ctx({ sessionManager: session.sessionManager }),
  };
}

async function spawnNested(options: RunOptions, session: AgentSession, prompt: string): Promise<string> {
  const child = nestedTools(options, session);
  const tool = child.tools.find(candidate => candidate.name === "Agent");
  if (!tool) throw new Error("Missing scoped Agent tool");
  await tool.execute("tc-nested", {
    prompt, description: `Inspect ${prompt}`, subagent_type: "Explore", run_in_background: false,
  }, undefined, undefined, child.context);
  const record = manager?.listAgents().find(candidate => candidate.parentAgentId === options.agentId);
  if (!record) throw new Error("Nested agent was not created");
  return record.id;
}

beforeEach(() => {
  hermetic = hermeticDir({ settings: {
    schedulingEnabled: false, outputTranscript: false, rememberAgents: false, maxSubagentDepth: 4,
  } });
  manager = undefined;
  runTask = undefined;
  vi.mocked(runAgent).mockReset();
  vi.mocked(resumeAgent).mockReset();
  vi.mocked(resumeAgent).mockResolvedValue({ text: "LATEST-RESUME", aborted: false, steered: false });
  vi.mocked(runAgent).mockImplementation(async (_context, _type, prompt, options) => {
    if (!(options.nestedRuntime?.manager instanceof AgentManager)) throw new Error("Expected the real AgentManager");
    manager = options.nestedRuntime.manager;
    const session = {
      sessionManager: SessionManager.inMemory(process.cwd()), messages: [],
      dispose: vi.fn(), subscribe: vi.fn(() => () => {}),
    } as unknown as AgentSession;
    options.onSessionCreated?.(session);
    options.onToolActivity?.({ type: "end", toolName: "read" });
    options.onAssistantUsage?.({ input: 20, output: 5, cacheWrite: 0, cost: 0 });
    const outcome = await runTask?.(prompt, options, session);
    return { responseText: `RESULT:${prompt}`, session, aborted: false, steered: false, ...outcome };
  });
});

afterEach(async () => {
  await active?.close();
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("pi-subagents:manager")];
  vi.restoreAllMocks();
  hermetic.restore();
});

describe("owned agent records on disk", () => {
  it("restores completed nested generations and their graph edges with an empty live manager", async () => {
    runTask = async (prompt, options, session) => {
      if (prompt === "parent") await spawnNested(options, session, "child");
      if (prompt === "child") await spawnNested(options, session, "grandchild");
    };
    const root = mainSession();
    const first = boot(root);
    await first.start();
    const result = await first.spawn();
    await first.flushNotifications();
    const parentId = result.details.agentId as string;
    const live = manager!.listAgents();
    const child = live.find(record => record.parentAgentId === parentId)!;
    const grandchild = live.find(record => record.parentAgentId === child.id)!;
    expect(records(root)).toHaveLength(3);
    manager!.clearCompleted();
    expect(manager!.listAgents()).toEqual([]);
    expect(sessionDesktopAgents(first.context, manager!.listAgents(), root.getSessionId())).toHaveLength(3);
    await first.close();

    const restored = SessionManager.open(root.getSessionFile()!);
    const second = boot(restored);
    await second.start();
    const agents = sessionDesktopAgents(second.context, [], restored.getSessionId());
    expect(agents).toHaveLength(3);
    expect(agents.every(agent => !agent.live && agent.status === "completed")).toBe(true);
    expect(agents.find(agent => agent.id === grandchild.id)).toMatchObject({
      rootSessionId: root.getSessionId(), parentAgentId: child.id, result: "RESULT:grandchild", toolUses: 1, ownTokens: 25,
    });
    const frame = renderDesktopPanel(agents, newDesktopPanelState(), VIEW_LIMITS);
    expect(frame.root.type).toBe("agent-workspace");
    if (frame.root.type !== "agent-workspace") throw new Error("Expected graph");
    expect(frame.root.agents.find(agent => agent.id === parentId)?.parentId).toBe(SUBAGENTS_MAIN_ID);
    expect(frame.root.agents.find(agent => agent.id === child.id)?.parentId).toBe(parentId);
    expect(frame.root.agents.find(agent => agent.id === grandchild.id)?.parentId).toBe(child.id);
    expect(second.pi.sendMessage).not.toHaveBeenCalled();
    expect(first.pi.sendMessage).not.toHaveBeenCalled();

    const conversation = new DesktopConversation(id => {
      const agent = agents.find(candidate => candidate.id === id);
      return agent ? { ...agent, active: false, rootSessionId: restored.getSessionId() } : undefined;
    }, () => {});
    conversation.select(child.id);
    expect(conversation.snapshot()).toMatchObject({
      notice: expect.stringContaining("未保留会话文件"),
      events: [expect.objectContaining({ content: "child" }), expect.objectContaining({ content: "RESULT:child" })],
    });
    conversation.dispose();
  });

  it("persists the latest foreground nested resume once, without notifying the main agent", async () => {
    let childId = "";
    runTask = async (prompt, options, session) => {
      if (prompt !== "parent") return;
      childId = await spawnNested(options, session, "child");
      const child = nestedTools(options, session);
      await child.tools.find(tool => tool.name === "Agent")!.execute("tc-resume", {
        prompt: "continue", description: "Continue child", subagent_type: "Explore", resume: childId,
      }, undefined, undefined, child.context);
    };
    const root = mainSession();
    const first = boot(root);
    await first.start();
    await first.spawn();
    expect(records(root).filter(record => record.id === childId).map(record => record.result)).toEqual(["RESULT:child", "LATEST-RESUME"]);
    await first.flushNotifications();
    expect(first.pi.sendMessage).not.toHaveBeenCalled();
    await first.close();
    const reopened = SessionManager.open(root.getSessionFile()!);
    const second = boot(reopened);
    const agents = sessionDesktopAgents(second.context, [], reopened.getSessionId());
    expect(agents.filter(agent => agent.id === childId)).toEqual([expect.objectContaining({ result: "LATEST-RESUME", live: false })]);
  });

  it("persists an unread background nested child without notifying the main agent", async () => {
    let childId = "";
    runTask = async (prompt, options, session) => {
      if (prompt !== "parent") return;
      const child = nestedTools(options, session);
      await child.tools.find(tool => tool.name === "Agent")!.execute("tc-background-child", {
        prompt: "background child", description: "Background child", subagent_type: "Explore", run_in_background: true,
      }, undefined, undefined, child.context);
      const record = manager!.listAgents().find(candidate => candidate.parentAgentId === options.agentId)!;
      childId = record.id;
      await record.promise;
      expect(record.resultConsumed).not.toBe(true);
    };
    const root = mainSession();
    const instance = boot(root);
    await instance.start();
    const parent = await instance.spawn();
    await instance.flushNotifications();
    expect(records(root).find(record => record.id === childId)).toMatchObject({
      parentAgentId: parent.details.agentId, result: "RESULT:background child", status: "completed",
    });
    expect(instance.pi.sendMessage).not.toHaveBeenCalled();
  });

  it("persists real workflow children and their latest resumed result", async () => {
    const root = mainSession();
    const first = boot(root);
    await first.start();
    const script = `export const meta = { name: "history", description: "Check child history" };
const child = await agent("workflow-child", { label: "worker" });
return await agent("continue workflow child", { resume: "worker" });`;
    const started = await first.tools.get("SubagentWorkflow").execute("tc-workflow", { script }, undefined, undefined, first.context);
    const workflowId = started.details.taskId as string;
    await vi.waitFor(() => expect(first.pi.events.emit).toHaveBeenCalledWith("subagents:workflow_settled", expect.objectContaining({ id: workflowId })));
    const owned = records(root).filter(record => record.workflowId === workflowId);
    expect(owned.map(record => record.result)).toEqual(["RESULT:workflow-child", "LATEST-RESUME"]);
    expect(new Set(owned.map(record => record.id)).size).toBe(1);
    // Cross the delivery boundary so an empty outbox cannot make this assertion pass.
    await first.flushNotifications();
    expect(first.pi.sendMessage).toHaveBeenCalledOnce();
    const notified = first.pi.sendMessage.mock.calls.flatMap(([message]: [{ details: { id: string; others?: { id: string }[] } }]) => [
      message.details.id, ...(message.details.others ?? []).map(other => other.id),
    ]);
    expect(notified).toEqual([workflowId]);
    await first.close();
    const reopened = SessionManager.open(root.getSessionFile()!);
    const second = boot(reopened);
    expect(sessionDesktopAgents(second.context, [], reopened.getSessionId())).toEqual([
      expect.objectContaining({ id: owned[0].id, workflowId, result: "LATEST-RESUME", live: false }),
    ]);
  });

  it("does not create new agent records for a workflow journal replay", async () => {
    const root = mainSession();
    const instance = boot(root);
    await instance.start();
    const workflow = instance.tools.get("SubagentWorkflow");
    const script = `export const meta = { name: "replay-history", description: "Reuse real child history" };
return await agent("workflow-child", { label: "worker" });`;
    const first = await workflow.execute("tc-first", { script }, undefined, undefined, instance.context);
    await vi.waitFor(() => expect(instance.pi.events.emit).toHaveBeenCalledWith("subagents:workflow_settled", expect.objectContaining({ id: first.details.taskId })));
    const before = records(root);
    expect(before).toHaveLength(1);
    const replayed = await workflow.execute("tc-replay", { resumeFromRunId: first.details.taskId }, undefined, undefined, instance.context);
    await vi.waitFor(() => expect(instance.pi.events.emit).toHaveBeenCalledWith("subagents:workflow_settled", expect.objectContaining({ id: replayed.details.taskId })));
    expect(runAgent).toHaveBeenCalledTimes(1);
    expect(records(root)).toEqual(before);
    await instance.close();
    const reopened = SessionManager.open(root.getSessionFile()!);
    const second = boot(reopened);
    expect(sessionDesktopAgents(second.context, [], reopened.getSessionId())).toEqual([
      expect.objectContaining({ id: before[0].id, workflowId: first.details.taskId, live: false }),
    ]);
  });

  it("keeps completed children when their parent had not settled at reload", async () => {
    let finish!: () => void;
    let childFinished!: () => void;
    const held = new Promise<void>(resolve => { finish = resolve; });
    const childDone = new Promise<void>(resolve => { childFinished = resolve; });
    let childId = "";
    runTask = async (prompt, options, session) => {
      if (prompt !== "parent") return;
      childId = await spawnNested(options, session, "child");
      childFinished();
      await held;
    };
    const root = mainSession();
    const first = boot(root);
    await first.start();
    const started = await first.tools.get("Agent").execute("tc-running-parent", {
      subagent_type: "Explore", description: "Running parent", prompt: "parent", run_in_background: true,
    }, undefined, undefined, first.context);
    await childDone;
    const pending = manager!.getRecord(started.details.agentId)!.promise;
    await first.close();
    finish();
    await pending;
    expect(records(root).map(record => record.id)).toEqual([childId]);
    const reopened = SessionManager.open(root.getSessionFile()!);
    const second = boot(reopened);
    const agents = sessionDesktopAgents(second.context, [], reopened.getSessionId());
    expect(agents).toEqual([expect.objectContaining({ id: childId, parentAgentId: started.details.agentId, live: false })]);
    const frame = renderDesktopPanel(agents, newDesktopPanelState(), VIEW_LIMITS);
    expect(frame.root.type).toBe("agent-workspace");
    if (frame.root.type !== "agent-workspace") throw new Error("Expected graph");
    expect(frame.root.agents.find(agent => agent.id === childId)?.parentId).toBeUndefined();
    expect(frame.root.notice).toContain("部分父代理不可用");
  });

  it("saves trusted internal top-level spawns that omit an explicit root id", async () => {
    const root = mainSession();
    const first = boot(root);
    await first.start();
    await first.spawn("seed manager");
    // The /agents generation wizard uses this internal spawnAndWait shape.
    const generated = await manager!.spawnAndWait(first.pi, first.context, "general-purpose", "generate agent", {
      description: "Generate agent", maxTurns: 5, bypassQueue: true,
    });
    expect(records(root).find(record => record.id === generated.id)).toMatchObject({
      rootSessionId: root.getSessionId(), result: "RESULT:generate agent",
    });
    await first.close();
    const reopened = SessionManager.open(root.getSessionFile()!);
    const second = boot(reopened);
    await second.start();
    const result = await second.tools.get("get_subagent_result").execute("tc-generated", {
      agent_id: generated.id,
    }, undefined, undefined, second.context);
    expect(textOf(result)).toContain("RESULT:generate agent");
    expect(sessionDesktopAgents(second.context, [], reopened.getSessionId()).find(agent => agent.id === generated.id)).toMatchObject({ live: false });
  });

  it("writes each top-level foreground resume exactly once", async () => {
    const root = mainSession();
    const instance = boot(root);
    await instance.start();
    const first = await instance.spawn();
    await instance.tools.get("Agent").execute("tc-resume-top", {
      subagent_type: "Explore", description: "Continue top-level", prompt: "continue", resume: first.details.agentId, run_in_background: false,
    }, undefined, undefined, instance.context);
    expect(records(root).map(record => record.result)).toEqual(["RESULT:parent", "LATEST-RESUME"]);
  });

  it("keeps a successful run successful when its history cannot be written", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const root = mainSession();
    const instance = boot(root);
    await instance.start();
    instance.pi.appendEntry.mockImplementationOnce(() => { throw new Error("disk full"); });
    const first = await instance.spawn();
    expect(first.details.status).toBe("completed");
    expect(textOf(first)).toContain("RESULT:parent");
    expect(warn.mock.calls.flat().map(String).join(" ")).toContain("disk full");
    await instance.spawn("next");
    expect(records(root).map(record => record.result)).toEqual(["RESULT:next"]);
  });

  it.each([
    { failure: "provider failed", aborted: false, steered: false, status: "error" },
    { aborted: true, steered: false, status: "aborted" },
    { aborted: false, steered: true, status: "steered" },
    { aborted: false, steered: false, status: "stopped" },
  ])("keeps $status nested output and errors after reload", async outcome => {
    runTask = async (prompt, options, session) => {
      if (prompt === "parent") await spawnNested(options, session, "child");
      else {
        if (outcome.status === "stopped") manager!.abort(options.agentId!);
        return { responseText: "PARTIAL", ...outcome };
      }
    };
    const root = mainSession();
    const first = boot(root);
    await first.start();
    await first.spawn();
    await first.close();
    const reopened = SessionManager.open(root.getSessionFile()!);
    const second = boot(reopened);
    expect(sessionDesktopAgents(second.context, [], reopened.getSessionId()).find(agent => agent.parentAgentId)).toMatchObject({
      status: outcome.status, result: "PARTIAL", ...(outcome.failure ? { error: outcome.failure } : {}),
    });
  });

  it("does not write a late completion into a different main session", async () => {
    let finish!: () => void;
    const held = new Promise<void>(resolve => { finish = resolve; });
    runTask = async () => { await held; };
    const original = mainSession();
    const first = boot(original);
    await first.start();
    const started = await first.tools.get("Agent").execute("tc-held", {
      subagent_type: "Explore", description: "Held work", prompt: "held", run_in_background: true,
    }, undefined, undefined, first.context);
    const pending = manager!.getRecord(started.details.agentId)!.promise;
    const other = mainSession();
    await first.rebind(other);
    finish();
    await pending;
    expect(records(other)).toEqual([]);
    expect(first.pi.appendEntry).not.toHaveBeenCalled();
  });
});

describe("top-level saved lookups", () => {
  it.each([{ parentAgentId: "parent" }, { workflowId: "wf_owner" }])("keeps owned history out of top-level tools (%j)", async ownership => {
    const root = mainSession();
    const child = mainSession();
    root.appendCustomEntry(AGENT_RECORD_ENTRY_TYPE, {
      id: "owned", type: "Explore", description: "Owned work", status: "completed", startedAt: 1,
      rootSessionId: root.getSessionId(), sessionFile: child.getSessionFile(), result: "OWNED-RESULT",
      handle: "owned-handle", alias: "owned-alias", ...ownership,
    } satisfies AgentRecordEntryData);
    // Names share a namespace with other names, not with opaque record ids.
    // An owned id must still win over a top-level alias with the same spelling.
    root.appendCustomEntry(AGENT_RECORD_ENTRY_TYPE, {
      id: "top-level", type: "Explore", description: "Top-level work", status: "completed", startedAt: 2,
      rootSessionId: root.getSessionId(), alias: "owned", result: "TOP-LEVEL-RESULT",
    } satisfies AgentRecordEntryData);
    const reopened = SessionManager.open(root.getSessionFile()!);
    const instance = boot(reopened);
    await instance.start();
    expect(findAgentRecordEntry(instance.context, "owned")).toBeUndefined();
    expect(findAgentRecordEntry(instance.context, "owned", true)).toBeUndefined();
    expect(findAgentRecordEntry(instance.context, "top-level")?.result).toBe("TOP-LEVEL-RESULT");
    expect(findAgentRecordEntry(instance.context, "owned-handle", true)).toBeUndefined();
    expect(findAgentRecordEntry(instance.context, "owned-alias", true)).toBeUndefined();
    for (const agent_id of ["owned", "owned-handle", "owned-alias"]) {
      expect(textOf(await instance.tools.get("get_subagent_result").execute("tc-read", { agent_id }, undefined, undefined, instance.context))).toContain("Agent not found");
    }
    const result = await instance.tools.get("Agent").execute("tc-reopen", {
      subagent_type: "Explore", description: "Try owned reopen", prompt: "continue", resume: "owned", run_in_background: false,
    }, undefined, undefined, instance.context);
    expect(textOf(result)).toContain("Agent not found");
    expect(runAgent).not.toHaveBeenCalled();
    expect(sessionDesktopAgents(instance.context, [], reopened.getSessionId())).toHaveLength(2);
  });
});
