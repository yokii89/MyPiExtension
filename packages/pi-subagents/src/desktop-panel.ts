/** PiDesk resident panel. The SDK owns the connection, retries and frame scheduling. */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  acquireProcessViewClient,
  createViewFrameScheduler,
  type DesktopViewClient,
  type LiveViewSession,
  openPanelResult,
  releaseProcessViewClient,
  resolveContributionKey,
  type SlotRegisterFailure,
  type SlotSupervisor,
  superviseSlot,
  type ViewFrameScheduler,
  type ViewOpenFailureCode,
  type ViewSessionEvent,
} from "@pidesk/view-sdk";
import type { AgentManager } from "./agent-manager.js";
import { AGENT_RECORD_ENTRY_TYPE, isAgentRecordEntryData } from "./agent-record-entry.js";
import type { AgentRecord } from "./types.js";
import {
  canStopDesktopAgent,
  type DesktopAgent,
  type DesktopPanelState,
  newDesktopPanelState,
  renderDesktopPanel,
  SUBAGENTS_PANEL_ID,
} from "./ui/desktop-panel-view.js";
import { getLifetimeTotal } from "./usage.js";

interface PanelBinding {
  ctx: ExtensionContext;
  rootSessionId: string;
  /** PiDesk runtime identity is distinct from the persisted pi session id. */
  hostSessionId: string;
  client: DesktopViewClient;
  abort: AbortController;
  state: DesktopPanelState;
  frames: ViewFrameScheduler;
  supervisor?: SlotSupervisor<LiveViewSession>;
  unsubscribers: (() => void)[];
}

/** Never infer ownership from cwd, handles, the selected row, or a missing id. */
export function sessionDesktopAgents(
  ctx: Pick<ExtensionContext, "sessionManager">,
  records: AgentRecord[],
  rootSessionId: string,
  output?: (id: string) => string | undefined,
): DesktopAgent[] {
  if (!rootSessionId || ctx.sessionManager.getSessionId() !== rootSessionId) return [];
  const agents = new Map<string, DesktopAgent>();
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== "custom" || entry.customType !== AGENT_RECORD_ENTRY_TYPE || !isAgentRecordEntryData(entry.data)) continue;
    if (entry.data.rootSessionId !== rootSessionId) continue;
    agents.set(entry.data.id, { ...entry.data, live: false });
  }
  for (const record of records) {
    if (record.rootSessionId !== rootSessionId) continue;
    agents.set(record.id, {
      id: record.id,
      type: record.type,
      description: record.description,
      status: record.status,
      startedAt: record.startedAt,
      completedAt: record.completedAt,
      rootSessionId: record.rootSessionId,
      handle: record.handle,
      alias: record.alias,
      toolUses: record.toolUses,
      ownTokens: getLifetimeTotal(record.ownUsage),
      result: record.result ?? output?.(record.id),
      error: record.error,
      parentAgentId: record.parentAgentId,
      workflowId: record.workflowId,
      live: true,
    });
  }
  return [...agents.values()];
}

function slotFailure(code: ViewOpenFailureCode): SlotRegisterFailure {
  switch (code) {
    case "no-host": return "no-host";
    case "placement": return "unsupported";
    case "invalid": return "invalid";
    case "handshake-timeout": return "timeout";
    case "transport": return "transport";
    default: return "refused";
  }
}

export class SubagentsDesktopPanel {
  private binding?: PanelBinding;

  constructor(
    private readonly pi: Pick<ExtensionAPI, "events">,
    private readonly manager: Pick<AgentManager, "listAgents" | "getRecord" | "abort">,
    private readonly output?: (id: string) => string | undefined,
  ) {}

  /** Called only from the bound main session's session_start, never during activation. */
  start(ctx: ExtensionContext): void {
    this.stop();
    const client = acquireProcessViewClient();
    if (!client) return;
    // A worker/global connection has no authority to render this session's roster.
    // Keep Host routing on its injected id; substituting the pi file UUID leaks panels.
    const hostSessionId = client.env.sessionId;
    const rootSessionId = ctx.sessionManager.getSessionId();
    if (!hostSessionId || !rootSessionId || client.env.role === "worker") {
      releaseProcessViewClient();
      return;
    }
    const frames = createViewFrameScheduler({ send: () => this.publish(binding) });
    const binding: PanelBinding = {
      ctx, rootSessionId, hostSessionId, client, frames,
      abort: new AbortController(), state: newDesktopPanelState(), unsubscribers: [],
    };
    this.binding = binding;
    binding.supervisor = superviseSlot({
      client,
      leaseKey: "pi-subagents:panel",
      register: async desktop => {
        if (!this.isCurrent(binding)) return { ok: false, reason: "invalid" };
        const frame = this.project(binding);
        const result = await openPanelResult(desktop, {
          panelId: SUBAGENTS_PANEL_ID,
          title: "Subagents",
          contributionKey: resolveContributionKey(SUBAGENTS_PANEL_ID),
          root: frame.root,
          actions: frame.actions,
          signal: binding.abort.signal,
          onEvent: (event, session) => this.onEvent(binding, session, event),
        });
        if (!result.ok) return { ok: false, reason: slotFailure(result.code) };
        if (!this.isCurrent(binding)) {
          result.session.close();
          return { ok: false, reason: "invalid" };
        }
        return { ok: true, handle: result.session };
      },
      getSession: session => session,
      onRegistered: () => { void frames.flushNow().catch(error => this.warn(error)); },
    });
    for (const event of [
      "subagents:created", "subagents:started", "subagents:completed", "subagents:failed",
      "subagents:steered", "subagents:compacted", "subagents:usage", "subagents:scheduled",
    ]) {
      binding.unsubscribers.push(this.pi.events.on(event, () => this.refresh()));
    }
    void binding.supervisor.ensure().catch(error => this.warn(error));
  }

  /** Stream callbacks mark state dirty; the SDK serializes at most four frames/second. */
  refresh(): void {
    if (this.binding && this.isCurrent(this.binding)) this.binding.frames.markDirty();
  }

  stop(): void {
    const binding = this.binding;
    if (!binding) return;
    this.binding = undefined;
    binding.frames.stop();
    binding.abort.abort();
    for (const unsubscribe of binding.unsubscribers) unsubscribe();
    binding.supervisor?.stop();
    releaseProcessViewClient();
  }

  private isCurrent(binding: PanelBinding): boolean {
    return this.binding === binding && !binding.abort.signal.aborted
      && binding.ctx.sessionManager.getSessionId() === binding.rootSessionId
      && binding.client.env.sessionId === binding.hostSessionId;
  }

  private project(binding: PanelBinding) {
    return renderDesktopPanel(
      sessionDesktopAgents(binding.ctx, this.manager.listAgents(), binding.rootSessionId, this.output),
      binding.state, binding.client.limits,
    );
  }

  private publish(binding: PanelBinding): void {
    if (!this.isCurrent(binding)) return;
    binding.supervisor?.handle?.update(this.project(binding));
  }

  private onEvent(binding: PanelBinding, session: LiveViewSession, event: ViewSessionEvent): void {
    if (!this.isCurrent(binding) || binding.supervisor?.handle !== session) return;
    const state = binding.state;
    if (event.type === "error") {
      this.warn(event);
      return;
    }
    if (event.type === "change") {
      if (event.nodeId === "subagents:search" && typeof event.value === "string") {
        state.search = event.value.slice(0, 200);
        state.page = 0;
        state.selectedId = undefined;
      } else if (event.nodeId === "subagents:filter" && (event.value === "all" || event.value === "active" || event.value === "completed" || event.value === "failed")) {
        state.filter = event.value;
        state.page = 0;
        state.selectedId = undefined;
      } else if (event.nodeId === "subagents:agents" && typeof event.value === "string" && state.visibleIds.has(event.value)) {
        state.selectedId = event.value;
      } else return;
      state.confirmStopId = undefined;
      state.notice = undefined;
    } else if (event.type === "action") {
      if (event.actionId === "subagents:previous") {
        state.page = Math.max(0, state.page - 1);
      } else if (event.actionId === "subagents:next") {
        state.page++;
      } else if (event.actionId === "subagents:cancel-stop") {
        state.confirmStopId = undefined;
      } else if (event.actionId === "subagents:stop" || event.actionId === "subagents:confirm-stop") {
        const record = state.selectedId ? this.manager.getRecord(state.selectedId) : undefined;
        // Recheck ownership at the action boundary, including nested/workflow control.
        if (!record || record.rootSessionId !== binding.rootSessionId
          || !canStopDesktopAgent({ ...record, live: true })) return;
        if (event.actionId === "subagents:stop") {
          state.confirmStopId = record.id;
        } else if (state.confirmStopId === record.id) {
          if (this.manager.abort(record.id)) state.notice = "已请求停止，正在等待当前调用结束。";
          state.confirmStopId = undefined;
        }
      } else if (event.actionId !== "subagents:refresh") return;
    } else return;
    binding.frames.markDirty();
    void binding.frames.flush().catch(error => this.warn(error));
  }

  private warn(error: unknown): void {
    console.warn("[pi-subagents] Desktop panel:", error);
  }
}
