/** Session-scoped graph and selected conversation. The Host owns layout and scroll/follow state. */
import { frameBudgetViolations, type ViewAction, type ViewAgentEvent, type ViewAgentNode, type ViewAgentState, type ViewAgentWorkspaceNode, type ViewLimits, type ViewNode, type ViewUpdatePayload } from "@pidesk/view-sdk";
import type { AgentRecordEntryData } from "../agent-record-entry.js";
import { clipDesktopUtf8, type DesktopConversationSnapshot } from "./desktop-conversation.js";

export const SUBAGENTS_PANEL_ID = "subagents";
export const SUBAGENTS_MAIN_ID = "subagents:main";
export const SUBAGENTS_WORKSPACE_ID = "subagents:agents";

export interface DesktopAgent extends AgentRecordEntryData {
  live: boolean;
}

export interface DesktopPanelState {
  page: number;
  selectedId?: string;
  confirmStopId?: string;
  notice?: string;
  /** Only ids actually offered by the latest graph may be selected. */
  visibleIds: Set<string>;
  /** An exclusive end cursor per stream; undefined follows the latest events. */
  eventBefore: Map<string, string>;
  firstEventId?: string;
  hasEarlier: boolean;
}

export function newDesktopPanelState(): DesktopPanelState {
  return { page: 0, visibleIds: new Set(), eventBefore: new Map(), hasEarlier: false };
}

const STATUS_LABELS: Record<DesktopAgent["status"], string> = {
  queued: "排队中", running: "运行中", completed: "已完成",
  steered: "已收尾（达到轮次限制）", aborted: "已中止（达到轮次限制）", stopped: "已停止", error: "失败",
};

type DesktopPanelFrame = ViewUpdatePayload & { root: ViewNode; actions: ViewAction[] };

const TOKEN_FORMAT_OPTIONS = {
  notation: "compact",
  maximumFractionDigits: 2,
  roundingMode: "trunc",
} as const;

export function isActiveAgent(agent: Pick<DesktopAgent, "status">): boolean {
  return agent.status === "running" || agent.status === "queued";
}

export function canStopDesktopAgent(agent: DesktopAgent): boolean {
  return agent.live && isActiveAgent(agent) && !agent.parentAgentId && !agent.workflowId;
}

function agentState(status: DesktopAgent["status"]): ViewAgentState {
  return status === "steered" ? "completed" : status === "aborted" ? "stopped" : status;
}

function duration(agent: DesktopAgent, now: number): string {
  const seconds = Math.max(0, Math.floor(((agent.completedAt ?? now) - agent.startedAt) / 1000));
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} m ${seconds % 60} s`;
}

export interface DesktopPanelContent {
  main?: { label?: string; model?: string; idle: boolean };
  conversation?: DesktopConversationSnapshot;
}

/** Default once to an active child, otherwise the saved selection or main; never steal user selection. */
export function selectDesktopAgent(agents: DesktopAgent[], state: DesktopPanelState): void {
  if (state.selectedId === SUBAGENTS_MAIN_ID || agents.some(agent => agent.id === state.selectedId)) return;
  state.selectedId = [...agents].sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id)).find(isActiveAgent)?.id ?? SUBAGENTS_MAIN_ID;
  state.confirmStopId = undefined;
}

function splitDesktopUtf8(value: string, maxBytes: number): string[] {
  const bytes = Buffer.from(value);
  if (bytes.length <= maxBytes) return [value];
  const parts: string[] = [];
  for (let start = 0; start < bytes.length;) {
    let end = Math.min(bytes.length, start + maxBytes);
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
    parts.push(bytes.subarray(start, end).toString("utf8"));
    start = end;
  }
  return parts;
}

/** Every node/event and every string is bounded before the SDK receives a frame. */
export function renderDesktopPanel(
  agents: DesktopAgent[],
  state: DesktopPanelState,
  limits: ViewLimits,
  now = Date.now(),
  content: DesktopPanelContent = {},
): DesktopPanelFrame {
  selectDesktopAgent(agents, state);
  const ordered = [...agents].sort((a, b) => Number(isActiveAgent(b)) - Number(isActiveAgent(a)) || b.startedAt - a.startedAt || a.id.localeCompare(b.id));
  const byId = new Map(ordered.map(agent => [agent.id, agent]));
  const selected = byId.get(state.selectedId!);
  if (!selected || !canStopDesktopAgent(selected) || state.confirmStopId !== selected.id) state.confirmStopId = undefined;
  const clip = (value: string, max: number) => clipDesktopUtf8(value, Math.min(Math.max(0, limits.maxStringBytes), max));
  // Leave room for open/update envelopes, title and Host routing, including on small Hosts.
  const maxBytes = Math.max(0, limits.maxMessageBytes - Math.min(2048, Math.floor(limits.maxMessageBytes / 4)));
  const fits = (frame: DesktopPanelFrame) => frameBudgetViolations({
    root: frame.root, line: JSON.stringify(frame), limits, maxMessageBytes: maxBytes,
  }).length === 0;
  const diagnostic = (): DesktopPanelFrame => {
    state.page = 0;
    state.selectedId = undefined;
    state.confirmStopId = undefined;
    state.notice = undefined;
    state.visibleIds = new Set();
    state.eventBefore.clear();
    state.firstEventId = undefined;
    state.hasEarlier = false;
    const root = { type: "text" as const, content: clip("Host 协议预算不足，无法显示代理工作区；请提高节点、选项或消息预算后刷新。", 300) };
    const frame: DesktopPanelFrame = { root, actions: [] };
    while (root.content && !fits(frame)) root.content = clipDesktopUtf8(root.content, Math.floor(Buffer.byteLength(root.content) / 2));
    if (!fits(frame)) throw new RangeError("Host budget cannot fit a diagnostic View frame");
    return frame;
  };
  const main: ViewAgentNode = {
    id: SUBAGENTS_MAIN_ID, kind: "main", label: clip(content.main?.label || "主代理", 200), description: clip("当前主会话", 200),
    state: content.main?.idle === false ? "running" : "idle", stateLabel: clip(content.main?.idle === false ? "运行中" : "空闲", 100),
    meta: content.main?.model ? [clip(content.main.model, 240)] : [],
  };
  const agentNodes = new Map(ordered.map((agent): [string, ViewAgentNode] => [agent.id, {
    id: agent.id,
    parentId: agent.parentAgentId ? byId.has(agent.parentAgentId) && agent.parentAgentId !== agent.id ? agent.parentAgentId : undefined : SUBAGENTS_MAIN_ID,
    kind: "agent", label: clip(agent.alias || agent.handle || agent.type, 200), description: clip(agent.description, 600),
    state: agentState(agent.status), stateLabel: clip(STATUS_LABELS[agent.status] ?? agent.status, 160),
    meta: [
      duration(agent, now), agent.toolUses === undefined ? undefined : `${agent.toolUses} 次工具调用`,
      agent.ownTokens === undefined ? undefined : `${agent.ownTokens.toLocaleString("en-US", TOKEN_FORMAT_OPTIONS).replace(/([KMBT])$/, " $1")} Token`,
      agent.workflowId ? `由工作流 ${agent.workflowId} 控制` : undefined,
      agent.parentAgentId ? `由父代理 ${agent.parentAgentId} 控制` : undefined,
    ].filter((value): value is string => value !== undefined).map(value => clip(value, 240)),
  }]));
  const pinned = [main, ...(selected ? [agentNodes.get(selected.id)!] : [])];
  const nodesForPage = (page: ViewAgentNode[]) => [...new Map([main, ...page, ...pinned.slice(1)].map(node => [node.id, node])).values()].map(node => ({ ...node }));
  const snapshot = content.conversation ?? { events: [], notice: "完整会话尚未加载。" };
  // Leave room for JSON escaping, two text fields, graph metadata and controls.
  const partBytes = Math.min(16 * 1024, limits.maxStringBytes, Math.floor(maxBytes / 32));
  if (partBytes < 4) return diagnostic();
  const projected = snapshot.events.flatMap((event): ViewAgentEvent[] => {
    const contents = splitDesktopUtf8(event.content, partBytes);
    const inputs = event.input === undefined ? [] : splitDesktopUtf8(event.input, partBytes);
    return Array.from({ length: Math.max(contents.length, inputs.length) }, (_, index) => ({
      ...event, id: index === 0 ? event.id : `${event.id}:part:${index}`,
      title: clip(index > 0 ? `${event.title ?? event.toolName ?? "消息"}（续 ${index + 1}）` : event.title ?? "", 240) || undefined,
      toolName: event.toolName === undefined ? undefined : clip(event.toolName, 200),
      content: contents[index] ?? "", input: event.input === undefined ? undefined : inputs[index] ?? "",
    }));
  });
  const segmented = projected.length > snapshot.events.length;
  const before = state.eventBefore.get(state.selectedId!);
  const foundEnd = before ? projected.findIndex(event => event.id === before) : -1;
  const end = foundEnd < 0 ? projected.length : foundEnd;
  // Reserve the largest event so graph packing cannot force any text to be discarded.
  let reservedEvent: ViewAgentEvent | undefined;
  let reservedBytes = 0;
  for (const event of projected.slice(0, end)) {
    const bytes = Buffer.byteLength(JSON.stringify(event));
    if (bytes > reservedBytes) { reservedEvent = event; reservedBytes = bytes; }
  }
  const root: ViewAgentWorkspaceNode = {
    type: "agent-workspace", id: SUBAGENTS_WORKSPACE_ID, agents: nodesForPage([]), value: state.selectedId,
    streamAgentId: state.selectedId, events: reservedEvent ? [reservedEvent] : [],
    emptyText: clip(snapshot.emptyText ?? "此会话暂无可显示的消息。", 300),
  };
  const controls: ViewAction[] = [];
  if (before) controls.push({ id: "subagents:latest", label: "返回最新记录", variant: "ghost", kind: "event" });
  const navigation: ViewAction[] = [
    { id: "subagents:previous", label: "上一页", variant: "ghost", kind: "event", disabled: false },
    { id: "subagents:next", label: "下一页", variant: "ghost", kind: "event", disabled: false },
  ];
  const frame = { root, actions: ordered.length > 1 ? [...navigation, ...controls] : controls };
  const minimumGraph = pinned.length + Number(ordered.some(agent => agent.id !== state.selectedId));
  const graphBudget = Math.min(150, limits.maxOptionItems, limits.maxNodes - 1 - root.events.length, Math.max(minimumGraph, Math.floor((limits.maxNodes - 1) / 2)));
  const pageSize = Math.max(1, Math.min(50, graphBudget - pinned.length));
  const notices = [
    agents.length === 0 ? "当前会话暂无子代理。在此主会话启动子代理后，任务会显示在这里。" : undefined,
    selected && (selected.parentAgentId || selected.workflowId) ? "此任务由其父代理或工作流控制，不能在此单独停止。" : undefined,
    selected && ["stopped", "aborted", "steered", "error"].includes(selected.status) ? "此任务提前结束，已有输出可能不完整。" : undefined,
    state.confirmStopId ? "确认停止此任务？正在执行的工具调用可能需要时间才能退出。" : undefined,
    before ? "正在查看更早记录；使用“返回最新记录”恢复最新窗口。" : undefined,
    snapshot.notice, state.notice,
  ].filter((value): value is string => Boolean(value));
  const setNotice = (missingParents: boolean, start: number, page: number, count: number) => {
    root.notice = clip([
      count > 1 ? `${page + 1} / ${count} 页 · 每页最多 ${pageSize} 个任务，另含所选任务和可容纳的祖先。` : undefined,
      missingParents ? "部分父代理不可用或父链超过图预算；未推断父子关系。" : undefined,
      ...notices,
      segmented ? "长消息或工具输入/输出已分段显示；可加载更早记录查看前文。" : undefined,
      start > 0 ? "当前仅显示部分记录，可加载更早记录。" : undefined,
    ].filter(Boolean).join("\n"), 2400) || undefined;
    root.loadEarlierActionId = start > 0 ? "subagents:load-earlier" : undefined;
  };
  const mayMissParents = ordered.some(agent => Boolean(agent.parentAgentId));
  // Use worst-case page/notice metadata while packing; never remove a task from its assigned page.
  setNotice(mayMissParents, end > 1 ? end - 1 : 0, Math.max(0, ordered.length - 1), Math.max(1, ordered.length));
  if (pinned.length > graphBudget || !fits(frame)) return diagnostic();
  const pages: ViewAgentNode[][] = [[]];
  for (const node of agentNodes.values()) {
    const page = pages[pages.length - 1];
    root.agents = nodesForPage([...page, node]);
    if (page.length >= pageSize || root.agents.length > graphBudget || !fits(frame)) {
      if (page.length === 0) return diagnostic();
      pages.push([node]);
      root.agents = nodesForPage([node]);
      if (root.agents.length > graphBudget || !fits(frame)) return diagnostic();
    } else page.push(node);
  }
  state.page = Math.max(0, Math.min(state.page, pages.length - 1));
  root.agents = nodesForPage(pages[state.page]);
  const requiredIds = new Set(root.agents.map(node => node.id));
  const included = new Map(root.agents.map(node => [node.id, node]));
  let missingParents = false;
  for (const node of [...included.values()]) {
    let parentId = byId.get(node.id)?.parentAgentId;
    const seen = new Set([node.id]);
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId);
      const parent = agentNodes.get(parentId);
      if (!parent || (!included.has(parentId) && included.size >= graphBudget)) { missingParents = true; break; }
      included.set(parentId, { ...parent });
      parentId = byId.get(parentId)?.parentAgentId;
    }
    if (parentId && seen.has(parentId)) missingParents = true;
  }
  root.agents = [...included.values()];
  // Only optional ancestors can be trimmed. Page members, main and selection remain reachable.
  while (!fits(frame)) {
    let index = root.agents.length - 1;
    for (; index >= 0; index--) if (!requiredIds.has(root.agents[index].id)) break;
    if (index < 0) return diagnostic();
    root.agents.splice(index, 1);
    missingParents = true;
  }
  const retainedIds = new Set(root.agents.map(node => node.id));
  for (const node of root.agents) if (node.parentId && !retainedIds.has(node.parentId)) node.parentId = undefined;
  frame.actions = pages.length > 1 ? [...navigation, ...controls] : controls;
  navigation[0].disabled = state.page === 0;
  navigation[1].disabled = state.page === pages.length - 1;
  const eventBudget = Math.max(0, Math.min(100, limits.maxOptionItems, limits.maxNodes - root.agents.length - 1));
  let start = Math.max(0, end - eventBudget);
  const events = projected.slice(start, end);
  root.events = events;
  setNotice(missingParents, start, state.page, pages.length);
  while (events.length > 1 && !fits(frame)) {
    events.shift();
    start++;
    setNotice(missingParents, start, state.page, pages.length);
  }
  if (!fits(frame)) return diagnostic();
  state.visibleIds = retainedIds;
  state.firstEventId = events[0]?.id;
  state.hasEarlier = start > 0 && events.length > 0;
  return frame;
}

/** Old Hosts never receive an unknown critical node or controls that can stop an agent. */
export function renderDesktopUpgrade(): ViewUpdatePayload & { root: ViewNode; actions: ViewAction[] } {
  return {
    root: { type: "text", content: "此 Subagents 工作区需要支持 view-agent-workspace 的 PiDesk。请升级 PiDesk 并重新打开会话；当前版本无法显示代理图和会话流。" },
    actions: [],
  };
}
