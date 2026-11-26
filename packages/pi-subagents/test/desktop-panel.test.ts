import { readFileSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { frameBudgetViolations, VIEW_LIMITS } from "@pidesk/view-sdk";
import { describe, expect, it } from "vitest";
import { AGENT_RECORD_ENTRY_TYPE, agentRecordEntryData } from "../src/agent-record-entry.js";
import { sessionDesktopAgents } from "../src/desktop-panel.js";
import type { AgentRecord } from "../src/types.js";
import { type DesktopAgent, newDesktopPanelState, renderDesktopPanel, SUBAGENTS_PANEL_ID } from "../src/ui/desktop-panel-view.js";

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

describe("PiDesk first panel projection", () => {
  it("uses the same stable panel id as the static contribution and ships the SDK dependency", () => {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(manifest.pidesk.contributes.panels).toContainEqual(expect.objectContaining({ id: SUBAGENTS_PANEL_ID, activation: "onSessionView" }));
    expect(manifest.dependencies["@pidesk/view-sdk"]).toBe("^0.5.2");
  });

  it("shows a scoped empty state and disables stop", () => {
    const frame = renderDesktopPanel([], newDesktopPanelState(), VIEW_LIMITS);
    expect(JSON.stringify(frame.root)).toContain("当前会话暂无子代理");
    expect(frame.actions.find(a => a.id === "subagents:stop")?.disabled).toBe(true);
  });

  it("keeps totals scoped to the session while filtering and searching its tasks", () => {
    const state = newDesktopPanelState();
    state.filter = "active";
    state.search = "AUTH";
    const frame = renderDesktopPanel([
      desktop({ id: "running", description: "auth routes", status: "running" }),
      desktop({ id: "done", description: "auth tests", status: "completed" }),
      desktop({ id: "other", description: "database", status: "running" }),
    ], state, VIEW_LIMITS);
    expect([...state.visibleIds]).toEqual(["running"]);
    expect(JSON.stringify(frame.root)).toContain("共 3 个 · 进行中 2 · 已完成 1");
    expect(JSON.stringify(frame.root)).not.toContain("auth tests");
  });

  it("paginates every task instead of silently dropping over-budget list items", () => {
    const state = newDesktopPanelState();
    const agents = Array.from({ length: 111 }, (_, i) => desktop({ id: `a-${i}`, startedAt: i }));
    const first = renderDesktopPanel(agents, state, VIEW_LIMITS);
    expect(state.visibleIds.size).toBe(50);
    expect(JSON.stringify(first)).toContain("1 / 3 页");
    state.page = 2;
    const last = renderDesktopPanel(agents, state, VIEW_LIMITS);
    expect(state.visibleIds.size).toBe(11);
    expect(JSON.stringify(last)).toContain("3 / 3 页");
    expect(frameBudgetViolations({ root: last.root, line: JSON.stringify(last), limits: VIEW_LIMITS, maxMessageBytes: VIEW_LIMITS.maxMessageBytes })).toEqual([]);
  });

  it("bounds long Unicode output and labels with a visible preview notice", () => {
    const frame = renderDesktopPanel([desktop({ description: "测".repeat(80_000), result: "测".repeat(80_000) })], newDesktopPanelState(), VIEW_LIMITS);
    expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThan(VIEW_LIMITS.maxMessageBytes);
    expect(JSON.stringify(frame.root)).toContain("仅显示预览");
    expect(frameBudgetViolations({ root: frame.root, line: JSON.stringify(frame), limits: VIEW_LIMITS, maxMessageBytes: VIEW_LIMITS.maxMessageBytes })).toEqual([]);
  });

  it("does not offer top-level stop for nested, workflow, saved, or terminal records", () => {
    for (const patch of [{ parentAgentId: "parent" }, { workflowId: "wf_a" }, { live: false }, { status: "completed" as const }]) {
      const frame = renderDesktopPanel([desktop(patch)], newDesktopPanelState(), VIEW_LIMITS);
      expect(frame.actions.find(a => a.id === "subagents:stop")?.disabled).toBe(true);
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
