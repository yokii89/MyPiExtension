import { readFileSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { frameBudgetViolations, VIEW_LIMITS, type ViewAgentEvent, type ViewLimits } from "@pidesk/view-sdk";
import { describe, expect, it } from "vitest";
import { AGENT_RECORD_ENTRY_TYPE, agentRecordEntryData } from "../src/agent-record-entry.js";
import { sessionDesktopAgents } from "../src/desktop-panel.js";
import type { AgentRecord } from "../src/types.js";
import { type DesktopAgent, newDesktopPanelState, renderDesktopPanel, SUBAGENTS_MAIN_ID, SUBAGENTS_PANEL_ID } from "../src/ui/desktop-panel-view.js";

type Branch = ReturnType<ExtensionContext["sessionManager"]["getBranch"]>;

function record(patch: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: "agent-a", type: "Explore", description: "检查当前会话", status: "running",
    rootSessionId: "main-a", startedAt: 1000, toolUses: 2, compactionCount: 0,
    lifetimeUsage: { input: 100, output: 20, cacheWrite: 0, cost: 0 },
    ownUsage: { input: 40, output: 10, cacheWrite: 0, cost: 0 },
    ...patch,
  };
}

function context(root = "main-a", branch: Branch = []): Pick<ExtensionContext, "sessionManager"> {
  return { sessionManager: { getSessionId: () => root, getBranch: () => branch } as ExtensionContext["sessionManager"] };
}

function saved(agent: AgentRecord): Branch[number] {
  return { type: "custom", customType: AGENT_RECORD_ENTRY_TYPE, data: agentRecordEntryData(agent) } as Branch[number];
}

function desktop(patch: Partial<DesktopAgent> = {}): DesktopAgent {
  return { ...agentRecordEntryData(record()), live: true, ...patch };
}

describe("PiDesk subagent session scope", () => {
  it("only projects the active main session, including its nested and workflow agents", () => {
    const agents = sessionDesktopAgents(context(), [
      record(), record({ id: "other", rootSessionId: "main-b", description: "OTHER-SESSION-SECRET" }),
      record({ id: "unowned", rootSessionId: undefined }),
      record({ id: "nested", parentAgentId: "agent-a" }), record({ id: "workflow", workflowId: "wf_a" }),
    ], "main-a");
    expect(agents.map(a => a.id)).toEqual(["agent-a", "nested", "workflow"]);
    expect(JSON.stringify(agents)).not.toContain("OTHER-SESSION-SECRET");
    expect(agents[0].ownTokens).toBe(50); // Never add the ancestor's rolled-up usage twice.
  });

  it("restores only explicitly owned saved records and lets live/resumed state win", () => {
    const branch: Branch = [
      saved(record({ id: "saved", status: "completed", result: "OLD" })),
      saved(record({ id: "saved", status: "completed", result: "LATEST" })),
      saved(record({ status: "completed", result: "BEFORE-RESUME" })),
      saved(record({ id: "copied-from-b", rootSessionId: "main-b" })),
      saved(record({ id: "legacy-unowned", rootSessionId: undefined })),
    ];
    const agents = sessionDesktopAgents(context("main-a", branch), [record()], "main-a");
    expect(agents).toHaveLength(2);
    expect(agents.find(a => a.id === "saved")).toMatchObject({ result: "LATEST", live: false });
    expect(agents.find(a => a.id === "agent-a")).toMatchObject({ status: "running", live: true });
  });

  it("fails closed if the context has moved to a different session or has no owner", () => {
    expect(sessionDesktopAgents(context("main-b"), [record()], "main-a")).toEqual([]);
    expect(sessionDesktopAgents(context(""), [record({ rootSessionId: undefined })], "")).toEqual([]);
  });

  it("does not carry the source session's saved agents into a fork", () => {
    expect(sessionDesktopAgents(context("fork", [saved(record())]), [], "fork")).toEqual([]);
  });

  it("persists ownership and own statistics for reloads", () => {
    expect(agentRecordEntryData(record())).toMatchObject({ rootSessionId: "main-a", toolUses: 2, ownTokens: 50 });
  });
});

type Frame = ReturnType<typeof renderDesktopPanel>;

function workspace(frame: Frame) {
  expect(frame.root.type).toBe("agent-workspace");
  if (frame.root.type !== "agent-workspace") throw new Error("Expected an agent workspace");
  return frame.root;
}

function expectWithinBudget(frame: Frame, limits: ViewLimits): void {
  for (const type of ["open", "update"]) {
    const payload = type === "open"
      ? { ...frame, title: "Subagents", placement: "panel", placementRequired: true, placementHint: { panelId: SUBAGENTS_PANEL_ID }, sessionId: "desktop-test", contributionKey: "ck:test-subagents" }
      : frame;
    expect(frameBudgetViolations({
      root: frame.root, line: JSON.stringify({ v: "view/v1", id: "view-desktop-test", type, payload }),
      limits, maxMessageBytes: limits.maxMessageBytes,
    })).toEqual([]);
  }
}

function events(count: number): ViewAgentEvent[] {
  return Array.from({ length: count }, (_, i) => ({ id: `e${i}`, kind: "assistant", content: `message ${i}` }));
}

function expectEveryTaskReachable(agents: DesktopAgent[], limits: ViewLimits): void {
  const state = newDesktopPanelState();
  const seen = new Set<string>();
  for (let index = 0; index <= agents.length; index++) {
    const frame = renderDesktopPanel(agents, state, limits, 1000);
    expectWithinBudget(frame, limits);
    const root = workspace(frame);
    expect(root.agents.some(agent => agent.id === SUBAGENTS_MAIN_ID)).toBe(true);
    expect(root.agents.some(agent => agent.id === state.selectedId)).toBe(true);
    expect(state.visibleIds).toEqual(new Set(root.agents.map(agent => agent.id)));
    for (const agent of root.agents) seen.add(agent.id);
    if (!frame.actions.some(action => action.id === "subagents:next" && !action.disabled)) break;
    if (index === agents.length) throw new Error("Pagination did not terminate");
    state.page++;
  }
  expect(agents.every(agent => seen.has(agent.id))).toBe(true);
  const lastPage = state.page;
  for (let page = lastPage; page > 0; page--) {
    const frame = renderDesktopPanel(agents, state, limits, 1000);
    expectWithinBudget(frame, limits);
    expect(frame.actions.find(action => action.id === "subagents:previous")?.disabled).toBe(false);
    state.page--;
  }
  const first = renderDesktopPanel(agents, state, limits, 1000);
  expectWithinBudget(first, limits);
  if (lastPage > 0) expect(first.actions.find(action => action.id === "subagents:previous")?.disabled).toBe(true);
}

describe("PiDesk workspace projection", () => {
  it("uses the stable panel contribution and the vendored workspace SDK", () => {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(manifest.pidesk.contributes.panels).toContainEqual(expect.objectContaining({ id: SUBAGENTS_PANEL_ID, activation: "onSessionView" }));
    expect(manifest.dependencies["@pidesk/view-sdk"]).toMatch(/^file:.*pidesk-view-sdk-0\.6\.0\.tgz$/);
  });

  it("exposes the same static contribution at the monorepo extension entrypoint", () => {
    const rootUrl = new URL("../../../package.json", import.meta.url);
    const root = JSON.parse(readFileSync(rootUrl, "utf8"));
    const entry = "./packages/pi-subagents/src/index.ts";
    expect(root.pi.extensions).toContain(entry);
    const sidecar = JSON.parse(readFileSync(new URL(entry.replace(/\.ts$/, ".pidesk.json"), rootUrl), "utf8"));
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(sidecar).toEqual(manifest.pidesk);
    expect(sidecar.contributes.panels).toContainEqual(expect.objectContaining({ id: SUBAGENTS_PANEL_ID, activation: "onSessionView" }));
  });

  it("shows the main agent and scoped empty state without footer controls", () => {
    const frame = renderDesktopPanel([], newDesktopPanelState(), VIEW_LIMITS);
    expect(workspace(frame).value).toBe(SUBAGENTS_MAIN_ID);
    expect(JSON.stringify(frame.root)).toContain("当前会话暂无子代理");
    expect(frame.actions).toEqual([]);
    expectWithinBudget(frame, VIEW_LIMITS);
  });

  it("preserves explicit selection and real parent edges", () => {
    const state = newDesktopPanelState();
    state.selectedId = "done";
    const agents = [desktop({ id: "running" }), desktop({ id: "done", parentAgentId: "running", status: "completed" })];
    const frame = renderDesktopPanel(agents, state, VIEW_LIMITS);
    expect(workspace(frame)).toMatchObject({ value: "done", streamAgentId: "done" });
    expect(workspace(frame).agents.find(agent => agent.id === "done")?.parentId).toBe("running");
    state.selectedId = SUBAGENTS_MAIN_ID;
    expect(workspace(renderDesktopPanel(agents, state, VIEW_LIMITS)).value).toBe(SUBAGENTS_MAIN_ID);
    expectWithinBudget(frame, VIEW_LIMITS);
  });

  it("formats task duration, tool calls, and own tokens compactly", () => {
    const agent = desktop({
      id: "stats",
      startedAt: 1000,
      completedAt: 480_000,
      status: "completed",
      toolUses: 79,
      ownTokens: 155_477,
    });
    const frame = renderDesktopPanel([agent], newDesktopPanelState(), VIEW_LIMITS, 480_000);
    expect(workspace(frame).agents.find(node => node.id === "stats")?.meta).toEqual([
      "7 m 59 s",
      "79 次工具调用",
      "155.47 K Token",
    ]);
    expectWithinBudget(frame, VIEW_LIMITS);
  });

  it("keeps an off-page selection while making every task reachable", () => {
    const agents = Array.from({ length: 111 }, (_, i) => desktop({ id: `a-${i}`, startedAt: i }));
    expectEveryTaskReachable(agents, VIEW_LIMITS);
    const state = newDesktopPanelState();
    state.selectedId = "a-0";
    for (const page of [0, 1, 2]) {
      state.page = page;
      const frame = renderDesktopPanel(agents, state, VIEW_LIMITS);
      expect(workspace(frame).value).toBe("a-0");
      expect(workspace(frame).agents.some(agent => agent.id === "a-0")).toBe(true);
      expectWithinBudget(frame, VIEW_LIMITS);
    }
  });

  it("caps graph arrays without losing the main, selected task, or later pages", () => {
    const limits = { ...VIEW_LIMITS, maxOptionItems: 5 };
    const agents = Array.from({ length: 12 }, (_, i) => desktop({ id: `a${i}`, startedAt: i }));
    expectEveryTaskReachable(agents, limits);
  });

  it("paginates newest-first event windows before the Host array cap", () => {
    const limits = { ...VIEW_LIMITS, maxOptionItems: 5 };
    const state = newDesktopPanelState();
    const history = events(200);
    const seen: string[] = [];
    let frame = renderDesktopPanel([desktop()], state, limits, 1000, { conversation: { events: history } });
    expect(workspace(frame).events.map(event => event.id)).toEqual(["e195", "e196", "e197", "e198", "e199"]);
    for (let page = 0; page < 41; page++) {
      expectWithinBudget(frame, limits);
      const window = workspace(frame).events;
      seen.push(...window.map(event => event.id));
      expect(state.firstEventId).toBe(window[0]?.id);
      if (!state.hasEarlier) break;
      expect(workspace(frame).loadEarlierActionId).toBe("subagents:load-earlier");
      state.eventBefore.set(state.selectedId!, state.firstEventId!);
      frame = renderDesktopPanel([desktop()], state, limits, 1000, { conversation: { events: history } });
    }
    expect(seen).toHaveLength(200);
    expect(new Set(seen)).toEqual(new Set(history.map(event => event.id)));
    state.eventBefore.delete(state.selectedId!);
    frame = renderDesktopPanel([desktop()], state, limits, 1000, { conversation: { events: history } });
    expect(workspace(frame).events.at(-1)?.id).toBe("e199");
    expectWithinBudget(frame, limits);
  });

  it("uses serialized graph bytes to paginate every task in both directions", () => {
    const limits = { ...VIEW_LIMITS, maxMessageBytes: 8192 };
    const agents = Array.from({ length: 20 }, (_, i) => desktop({ id: `a${i}`, startedAt: i, description: "x".repeat(600) }));
    expectEveryTaskReachable(agents, limits);
  });

  it("trims optional ancestors without dropping byte-paginated tasks", () => {
    const limits = { ...VIEW_LIMITS, maxMessageBytes: 8192 };
    const agents = Array.from({ length: 20 }, (_, i) => desktop({
      id: `a${i}`, startedAt: i, description: "x".repeat(600), parentAgentId: i === 0 ? undefined : `a${i - 1}`,
    }));
    expectEveryTaskReachable(agents, limits);
    const state = newDesktopPanelState();
    const frame = renderDesktopPanel(agents, state, limits, 1000);
    const root = workspace(frame);
    expect(root.agents.some(agent => agent.id === "a19")).toBe(true);
    expect(root.agents.some(agent => agent.id === "a0")).toBe(true);
    expect(root.notice).toContain("父链超过图预算");
    for (const node of root.agents) {
      if (node.parentId) expect(root.agents.some(parent => parent.id === node.parentId)).toBe(true);
    }
    expectWithinBudget(frame, limits);
  });

  it.each([
    VIEW_LIMITS,
    { ...VIEW_LIMITS, maxMessageBytes: 8192, maxOptionItems: 5 },
    { ...VIEW_LIMITS, maxStringBytes: 256, maxOptionItems: 5 },
  ])("keeps every byte of long messages and tool input reachable through history for %o", limits => {
    const state = newDesktopPanelState();
    const history: ViewAgentEvent[] = [
      { id: "task", kind: "user", content: "开始🙂".repeat(2000) },
      { id: "tool", kind: "tool", toolName: "read", content: "\u0000\"\\测🙂".repeat(6000), input: "参数🙂\u0001".repeat(6000) },
      { id: "answer", kind: "assistant", content: "结论🙂".repeat(2000) },
    ];
    const collected: ViewAgentEvent[] = [];
    for (let page = 0; page < 1000; page++) {
      const frame = renderDesktopPanel([desktop()], state, limits, 1000, { conversation: { events: history } });
      expectWithinBudget(frame, limits);
      const root = workspace(frame);
      collected.unshift(...root.events);
      expect(root.notice).not.toContain("截断");
      if (!state.hasEarlier) break;
      state.eventBefore.set(state.selectedId!, state.firstEventId!);
      if (page === 999) throw new Error("History pagination did not terminate");
    }
    for (const original of history) {
      const parts = collected.filter(event => event.kind === original.kind);
      expect(parts.map(event => event.content).join("")).toBe(original.content);
      expect(parts.map(event => event.input ?? "").join("")).toBe(original.input ?? "");
    }
    expect(new Set(collected.map(event => event.id)).size).toBe(collected.length);
    expect(history[1].content.endsWith("测🙂")).toBe(true);
  });

  it("bounds real Unicode fragments without losing codepoints", () => {
    const frame = renderDesktopPanel([desktop({ description: "测".repeat(80_000) })], newDesktopPanelState(), VIEW_LIMITS, 1000, {
      conversation: { events: [{ id: "unicode", kind: "tool", content: "测🙂".repeat(80_000), input: "🙂测".repeat(80_000) }] },
    });
    const event = workspace(frame).events[0];
    expect(Buffer.byteLength(event.content)).toBeLessThanOrEqual(32 * 1024);
    expect(Buffer.byteLength(event.input!)).toBeLessThanOrEqual(16 * 1024);
    expect(event.content).not.toContain("�");
    expect(event.input).not.toContain("�");
    expect(workspace(frame).notice).toContain("分段");
    expectWithinBudget(frame, VIEW_LIMITS);
  });

  it("counts JSON escaping when paging fragments of a single large event", () => {
    const limits = { ...VIEW_LIMITS, maxMessageBytes: 8192 };
    const state = newDesktopPanelState();
    const frame = renderDesktopPanel([desktop()], state, limits, 1000, {
      conversation: { events: [{ id: "escaped", kind: "tool", content: "\u0000\"\\测".repeat(20_000), input: "\u0001\"\\".repeat(20_000) }] },
    });
    expect(workspace(frame).events[0].id).toMatch(/^escaped:part:\d+$/);
    expect(workspace(frame).notice).toContain("分段");
    expect(state.firstEventId).toBe(workspace(frame).events[0].id);
    expect(state.hasEarlier).toBe(true);
    expectWithinBudget(frame, limits);
  });

  it.each([
    { maxNodes: 2 }, { maxOptionItems: 1 }, { maxMessageBytes: 1024 },
  ])("returns a bounded diagnostic and clears stale controls/cursors for %o", patch => {
    const limits = { ...VIEW_LIMITS, ...patch };
    const state = newDesktopPanelState();
    state.page = 10;
    state.selectedId = "agent-a";
    state.confirmStopId = "agent-a";
    state.visibleIds.add("agent-a");
    state.eventBefore.set("agent-a", "old-event");
    state.firstEventId = "old-event";
    state.hasEarlier = true;
    const frame = renderDesktopPanel([desktop({ description: "x".repeat(600) })], state, limits, 1000, { conversation: { events: events(200) } });
    expect(frame.root.type).toBe("text");
    expect(JSON.stringify(frame.root)).toContain("预算");
    expect(state.selectedId).toBeUndefined();
    expect(state.confirmStopId).toBeUndefined();
    expect(state.visibleIds.size).toBe(0);
    expect(state.eventBefore.size).toBe(0);
    expect(state.firstEventId).toBeUndefined();
    expect(state.hasEarlier).toBe(false);
    expect(state.page).toBe(0);
    expect(frame.actions.some(action => action.id === "subagents:stop" || action.id === "subagents:confirm-stop")).toBe(false);
    expectWithinBudget(frame, limits);
  });

  it("does not offer refresh or stop controls for running, nested, workflow, saved, or terminal records", () => {
    for (const patch of [{}, { parentAgentId: "parent" }, { workflowId: "wf_a" }, { live: false }, { status: "completed" as const }]) {
      const frame = renderDesktopPanel([desktop(patch)], newDesktopPanelState(), VIEW_LIMITS);
      expect(frame.actions).toEqual([]);
    }
  });

  it("cancels a stop confirmation if the target disappears or finishes", () => {
    const state = newDesktopPanelState();
    state.selectedId = "old";
    state.confirmStopId = "old";
    let frame = renderDesktopPanel([desktop({ id: "new" })], state, VIEW_LIMITS);
    expect(state.confirmStopId).toBeUndefined();
    expect(frame.actions.some(a => a.id === "subagents:confirm-stop")).toBe(false);
    state.confirmStopId = "new";
    frame = renderDesktopPanel([desktop({ id: "new", status: "completed" })], state, VIEW_LIMITS);
    expect(frame.actions.some(a => a.id === "subagents:confirm-stop")).toBe(false);
  });
});
