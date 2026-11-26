/** Session-scoped PiDesk panel projection. No global roster reaches this view. */
import type { ViewAction, ViewLimits, ViewNode, ViewUpdatePayload } from "@pidesk/view-sdk";
import type { AgentRecordEntryData } from "../agent-record-entry.js";

export const SUBAGENTS_PANEL_ID = "subagents";

export interface DesktopAgent extends AgentRecordEntryData {
  live: boolean;
  parentAgentId?: string;
  workflowId?: string;
}

export interface DesktopPanelState {
  search: string;
  filter: "all" | "active" | "completed" | "failed";
  page: number;
  selectedId?: string;
  confirmStopId?: string;
  notice?: string;
  /** Only ids actually offered by the latest projection may be selected. */
  visibleIds: Set<string>;
}

export function newDesktopPanelState(): DesktopPanelState {
  return { search: "", filter: "all", page: 0, visibleIds: new Set() };
}

const STATUS_LABELS: Record<DesktopAgent["status"], string> = {
  queued: "排队中",
  running: "运行中",
  completed: "已完成",
  steered: "已收尾（达到轮次限制）",
  aborted: "已中止（达到轮次限制）",
  stopped: "已停止",
  error: "失败",
};

export function isActiveAgent(agent: Pick<DesktopAgent, "status">): boolean {
  return agent.status === "running" || agent.status === "queued";
}

export function canStopDesktopAgent(agent: DesktopAgent): boolean {
  return agent.live && isActiveAgent(agent) && !agent.parentAgentId && !agent.workflowId;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function duration(agent: DesktopAgent, now: number): string {
  const seconds = Math.max(0, Math.floor(((agent.completedAt ?? now) - agent.startedAt) / 1000));
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

/** Rebuilt from a strictly scoped snapshot; totals are independent of search/pagination. */
export function renderDesktopPanel(
  agents: DesktopAgent[],
  state: DesktopPanelState,
  limits: ViewLimits,
  now = Date.now(),
): ViewUpdatePayload & { root: ViewNode; actions: ViewAction[] } {
  const activeCount = agents.filter(isActiveAgent).length;
  const completedCount = agents.filter(a => a.status === "completed" || a.status === "steered").length;
  const failedCount = agents.length - activeCount - completedCount;
  const query = state.search.trim().toLocaleLowerCase();
  const filtered = agents.filter(agent => {
    if (state.filter === "active" && !isActiveAgent(agent)) return false;
    if (state.filter === "completed" && agent.status !== "completed" && agent.status !== "steered") return false;
    if (state.filter === "failed" && (isActiveAgent(agent) || agent.status === "completed" || agent.status === "steered")) return false;
    return !query || [agent.description, agent.type, agent.id, agent.handle, agent.alias]
      .some(value => value?.toLocaleLowerCase().includes(query));
  }).sort((a, b) => Number(isActiveAgent(b)) - Number(isActiveAgent(a)) || b.startedAt - a.startedAt || a.id.localeCompare(b.id));

  const pageSize = Math.max(1, Math.min(50, limits.maxOptionItems));
  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  state.page = Math.max(0, Math.min(state.page, pageCount - 1));
  const page = filtered.slice(state.page * pageSize, (state.page + 1) * pageSize);
  state.visibleIds = new Set(page.map(agent => agent.id));
  if (!state.selectedId || !state.visibleIds.has(state.selectedId)) {
    state.selectedId = page[0]?.id;
    state.confirmStopId = undefined;
  }
  const selected = page.find(agent => agent.id === state.selectedId);
  if (!selected || !canStopDesktopAgent(selected) || state.confirmStopId !== selected.id) {
    state.confirmStopId = undefined;
  }

  const children: ViewNode[] = [
    { type: "text", content: "当前主会话", variant: "heading" },
    { type: "text", content: `共 ${agents.length} 个 · 进行中 ${activeCount} · 已完成 ${completedCount} · 异常 / 中止 ${failedCount}`, variant: "caption", tone: "muted" },
    { type: "input", id: "subagents:search", label: "搜索任务", placeholder: "描述、类型、名称或 ID", value: state.search },
    { type: "select", id: "subagents:filter", label: "任务状态", value: state.filter, options: [
      { value: "all", label: "全部" },
      { value: "active", label: "进行中" },
      { value: "completed", label: "已完成" },
      { value: "failed", label: "异常 / 中止" },
    ] },
  ];
  if (state.notice) children.push({ type: "text", content: state.notice, variant: "caption", tone: "muted" });
  if (page.length === 0) {
    children.push({ type: "card", title: agents.length === 0 ? "当前会话暂无子代理" : "没有匹配的任务", children: [
      { type: "text", content: agents.length === 0 ? "在此主会话启动子代理后，任务会显示在这里。" : "请调整搜索内容或状态筛选。", tone: "muted" },
    ] });
  } else {
    children.push({ type: "list", id: "subagents:agents", value: state.selectedId, items: page.map(agent => ({
      value: agent.id,
      label: clip(agent.description || agent.alias || agent.handle || agent.type, 160),
      description: [
        clip(agent.type, 80), STATUS_LABELS[agent.status] ?? agent.status, duration(agent, now),
        agent.toolUses === undefined ? undefined : `${agent.toolUses} 次工具调用`,
        agent.ownTokens === undefined ? undefined : `${agent.ownTokens.toLocaleString("en-US")} 自身 Token`,
      ].filter(Boolean).join(" · "),
    })) });
    if (pageCount > 1) children.push({ type: "row", children: [
      { type: "button", id: "subagents:previous", label: "上一页", variant: "ghost", disabled: state.page === 0 },
      { type: "text", content: `${state.page + 1} / ${pageCount} 页 · ${filtered.length} 个匹配任务`, variant: "caption" },
      { type: "button", id: "subagents:next", label: "下一页", variant: "ghost", disabled: state.page === pageCount - 1 },
    ] });
  }

  if (selected) {
    const detail: ViewNode[] = [
      { type: "text", content: clip(selected.description, 500) },
      { type: "text", content: `${clip(selected.type, 80)} · ${STATUS_LABELS[selected.status] ?? selected.status} · ${duration(selected, now)}`, variant: "caption" },
      { type: "text", content: `ID: ${clip(selected.id, 120)}${selected.alias || selected.handle ? ` · @${clip(selected.alias ?? selected.handle ?? "", 80)}` : ""}`, variant: "caption", tone: "muted" },
    ];
    if (selected.parentAgentId || selected.workflowId) detail.push({
      type: "text", variant: "caption", tone: "muted",
      content: selected.parentAgentId
        ? `嵌套子代理 · 由父代理 ${clip(selected.parentAgentId, 120)} 控制`
        : `工作流子代理 · 由工作流 ${clip(selected.workflowId ?? "", 120)} 控制`,
    });
    const maxOutputChars = Math.max(1, Math.min(12_000, Math.floor(limits.maxStringBytes / 4) - 32));
    if (selected.error) detail.push({ type: "text", content: clip(selected.error, maxOutputChars), tone: "danger" });
    if (selected.result) {
      detail.push({ type: "text", content: clip(selected.result, maxOutputChars) });
      if (selected.result.length > maxOutputChars) detail.push({ type: "text", content: "结果较长，此处仅显示预览；可通过 get_subagent_result 查看完整结果。", variant: "caption", tone: "muted" });
    } else if (!selected.error) {
      detail.push({ type: "text", content: isActiveAgent(selected) ? "等待代理输出…" : "此任务没有输出。", tone: "muted" });
    }
    if (selected.status === "stopped" || selected.status === "aborted" || selected.status === "steered" || selected.status === "error") {
      detail.push({ type: "text", content: "此任务提前结束，已有输出可能不完整。", variant: "caption", tone: "warning" });
    }
    if (state.confirmStopId) detail.push({ type: "text", content: "确认停止此任务？正在执行的工具调用可能需要时间才能退出。", tone: "warning" });
    children.push({ type: "card", title: "任务详情", children: detail });
  }

  const actions: ViewAction[] = state.confirmStopId ? [
    { id: "subagents:cancel-stop", label: "取消", variant: "ghost", kind: "event" },
    { id: "subagents:confirm-stop", label: "确认停止", variant: "danger", kind: "event" },
  ] : [
    { id: "subagents:refresh", label: "刷新", variant: "ghost", kind: "event" },
    { id: "subagents:stop", label: "停止所选任务", variant: "danger", kind: "event", disabled: !selected || !canStopDesktopAgent(selected) },
  ];
  return { root: { type: "column", gap: 12, children }, actions };
}
