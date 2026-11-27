/** PiDesk resident panel. The SDK owns the connection, retries and frame scheduling. */
import type { AgentSessionEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  acquireProcessViewClient, createViewFrameScheduler, type DesktopViewClient, type LiveViewSession,
  openPanelResult, releaseProcessViewClient, resolveContributionKey,
  type SlotRegisterFailure, type SlotSupervisor, superviseSlot, supportsAgentWorkspace, type ViewFrameScheduler,
  type ViewOpenFailureCode, type ViewSessionEvent,
} from "@pidesk/view-sdk";
import type { AgentManager } from "./agent-manager.js";
import { AGENT_RECORD_ENTRY_TYPE, agentRecordEntryData, isAgentRecordEntryData } from "./agent-record-entry.js";
import type { AgentRecord } from "./types.js";
import { DesktopConversation, type DesktopConversationSource } from "./ui/desktop-conversation.js";
import {
  canStopDesktopAgent, type DesktopAgent, type DesktopPanelState, isActiveAgent,
  newDesktopPanelState, renderDesktopPanel, renderDesktopUpgrade,
  SUBAGENTS_MAIN_ID, SUBAGENTS_PANEL_ID, SUBAGENTS_WORKSPACE_ID,selectDesktopAgent,
} from "./ui/desktop-panel-view.js";

interface PanelBinding {
  ctx: ExtensionContext;
  rootSessionId: string;
  /** PiDesk runtime identity is distinct from the persisted pi session id. */
  hostSessionId: string;
  client: DesktopViewClient;
  abort: AbortController;
  state: DesktopPanelState;
  frames: ViewFrameScheduler;
  conversation: DesktopConversation;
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
    agents.set(record.id, { ...agentRecordEntryData(record), result: record.result ?? output?.(record.id), live: true });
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
    private readonly pi: Pick<ExtensionAPI, "events"> & Partial<Pick<ExtensionAPI, "on">>,
    private readonly manager: Pick<AgentManager, "listAgents" | "getRecord" | "abort">,
    private readonly output?: (id: string) => string | undefined,
  ) {}

  /** Called only from the bound main session's session_start, never during activation. */
  start(ctx: ExtensionContext): void {
    this.stop();
    const client = acquireProcessViewClient();
    if (!client) return;
    const hostSessionId = client.env.sessionId;
    const rootSessionId = ctx.sessionManager.getSessionId();
    if (!hostSessionId || !rootSessionId || client.env.role === "worker") {
      releaseProcessViewClient();
      return;
    }
    const frames = createViewFrameScheduler({ send: () => this.publish(binding) });
    const conversation = new DesktopConversation(id => this.conversationSource(binding, id), () => {
      if (this.isCurrent(binding)) frames.markDirty();
    });
    const binding: PanelBinding = {
      ctx, rootSessionId, hostSessionId, client, frames, conversation,
      abort: new AbortController(), state: newDesktopPanelState(), unsubscribers: [],
    };
    this.binding = binding;
    binding.supervisor = superviseSlot({
      client,
      leaseKey: "pi-subagents:panel",
      register: async desktop => {
        if (!this.isCurrent(binding)) return { ok: false, reason: "invalid" };
        if (!await desktop.ensureConnected()) return { ok: false, reason: "no-host" };
        if (!this.isCurrent(binding)) return { ok: false, reason: "invalid" };
        const frame = this.project(binding);
        const result = await openPanelResult(desktop, {
          panelId: SUBAGENTS_PANEL_ID, title: "Subagents",
          contributionKey: resolveContributionKey(SUBAGENTS_PANEL_ID), root: frame.root, actions: frame.actions,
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
    ]) binding.unsubscribers.push(this.pi.events.on(event, () => this.refresh()));
    // Main-session partial events are already exposed by the extension API; no global session lookup.
    if (this.pi.on) {
      const mainEvent = (event: AgentSessionEvent, current: ExtensionContext) => {
        if (!this.isCurrent(binding) || current.sessionManager.getSessionId() !== rootSessionId) return;
        binding.ctx = current;
        if (binding.state.selectedId === SUBAGENTS_MAIN_ID) binding.conversation.accept(event);
      };
      binding.unsubscribers.push(
        this.pi.on("message_start", mainEvent), this.pi.on("message_update", mainEvent), this.pi.on("message_end", mainEvent),
        this.pi.on("tool_execution_start", mainEvent), this.pi.on("tool_execution_update", mainEvent), this.pi.on("tool_execution_end", mainEvent),
        this.pi.on("agent_start", (_event, current) => { if (this.isCurrent(binding) && current.sessionManager.getSessionId() === rootSessionId) { binding.ctx = current; this.refresh(); } }),
        this.pi.on("agent_end", (_event, current) => { if (this.isCurrent(binding) && current.sessionManager.getSessionId() === rootSessionId) { binding.ctx = current; this.refresh(); } }),
        this.pi.on("agent_settled", (_event, current) => { if (this.isCurrent(binding) && current.sessionManager.getSessionId() === rootSessionId) { binding.ctx = current; this.refresh(); } }),
        this.pi.on("model_select", (_event, current) => { if (this.isCurrent(binding) && current.sessionManager.getSessionId() === rootSessionId) { binding.ctx = current; this.refresh(); } }),
      );
    }
    void binding.supervisor.ensure().catch(error => this.warn(error));
  }

  /** Stream callbacks mark state dirty; the SDK serializes at most four frames/second. */
  refresh(): void {
    const binding = this.binding;
    if (binding && this.isCurrent(binding)) {
      // Also reconciles completion immediately, so no terminal child retains a listener until the next frame.
      if (binding.state.selectedId) binding.conversation.select(binding.state.selectedId);
      binding.frames.markDirty();
    }
  }

  stop(): void {
    const binding = this.binding;
    if (!binding) return;
    this.binding = undefined;
    binding.conversation.dispose();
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

  private conversationSource(binding: PanelBinding, id: string): DesktopConversationSource | undefined {
    if (!this.isCurrent(binding) || !supportsAgentWorkspace(binding.client)) return undefined;
    if (id === SUBAGENTS_MAIN_ID) return { id, manager: binding.ctx.sessionManager, rootSessionId: binding.rootSessionId, active: !binding.ctx.isIdle() };
    // Token callbacks resolve one live record; fleet/history projection belongs to the frame scheduler.
    const record = this.manager.getRecord(id);
    if (record?.rootSessionId === binding.rootSessionId) return {
      id, session: record.session, sessionFile: record.sessionFile, prompt: record.prompt,
      rootSessionId: binding.rootSessionId, active: isActiveAgent(record),
      result: record.result ?? this.output?.(id), error: record.error,
    };
    const agent = sessionDesktopAgents(binding.ctx, [], binding.rootSessionId).find(candidate => candidate.id === id);
    if (!agent) return undefined;
    return { id, sessionFile: agent.sessionFile, prompt: agent.prompt, rootSessionId: binding.rootSessionId, active: isActiveAgent(agent), result: agent.result, error: agent.error };
  }

  private project(binding: PanelBinding) {
    if (!supportsAgentWorkspace(binding.client)) return renderDesktopUpgrade();
    const agents = sessionDesktopAgents(binding.ctx, this.manager.listAgents(), binding.rootSessionId, this.output);
    selectDesktopAgent(agents, binding.state);
    binding.conversation.select(binding.state.selectedId!);
    return renderDesktopPanel(agents, binding.state, binding.client.limits, Date.now(), {
      main: { label: binding.ctx.sessionManager.getSessionName(), model: binding.ctx.model ? `${binding.ctx.model.provider}/${binding.ctx.model.id}` : undefined, idle: binding.ctx.isIdle() },
      conversation: binding.conversation.snapshot(),
    });
  }

  private publish(binding: PanelBinding): void {
    if (!this.isCurrent(binding)) {
      binding.conversation.dispose();
      return;
    }
    binding.supervisor?.handle?.update(this.project(binding));
  }

  private onEvent(binding: PanelBinding, session: LiveViewSession, event: ViewSessionEvent): void {
    if (!this.isCurrent(binding) || binding.supervisor?.handle !== session) return;
    const state = binding.state;
    if (event.type === "error") { this.warn(event); return; }
    if (!supportsAgentWorkspace(binding.client) && !(event.type === "action" && event.actionId === "subagents:refresh")) return;
    if (event.type === "change") {
      if (event.nodeId !== SUBAGENTS_WORKSPACE_ID || typeof event.value !== "string" || !state.visibleIds.has(event.value)) return;
      state.selectedId = event.value;
      state.confirmStopId = undefined;
      state.notice = undefined;
      binding.conversation.select(event.value);
    } else if (event.type === "action") {
      if (event.actionId === "subagents:previous") state.page = Math.max(0, state.page - 1);
      else if (event.actionId === "subagents:next") state.page++;
      else if (event.actionId === "subagents:load-earlier" && state.hasEarlier && state.selectedId && state.firstEventId) state.eventBefore.set(state.selectedId, state.firstEventId);
      else if (event.actionId === "subagents:latest" && state.selectedId) state.eventBefore.delete(state.selectedId);
      else if (event.actionId === "subagents:cancel-stop") state.confirmStopId = undefined;
      else if (event.actionId === "subagents:stop" || event.actionId === "subagents:confirm-stop") {
        const record = state.selectedId ? this.manager.getRecord(state.selectedId) : undefined;
        if (!record || record.rootSessionId !== binding.rootSessionId || !canStopDesktopAgent({ ...agentRecordEntryData(record), live: true })) return;
        if (event.actionId === "subagents:stop") state.confirmStopId = record.id;
        else if (state.confirmStopId === record.id) {
          if (this.manager.abort(record.id)) state.notice = "已请求停止，正在等待当前调用结束。";
          state.confirmStopId = undefined;
          binding.conversation.select(record.id);
        }
      } else if (event.actionId === "subagents:refresh") binding.conversation.refresh();
      else return;
    } else return;
    binding.frames.markDirty();
    void binding.frames.flush().catch(error => this.warn(error));
  }

  private warn(error: unknown): void {
    console.warn("[pi-subagents] Desktop panel:", error);
  }
}
