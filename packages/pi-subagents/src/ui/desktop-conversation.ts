/** Read-only transcript projection. Sources are resolved by the scoped panel, never by client paths. */
import { open } from "node:fs/promises";
import {
  type AgentSession,
  type AgentSessionEvent,
  type ExtensionContext,
  parseSessionEntries,
  type SessionEntry,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { VIEW_SESSION_OWNER_ENTRY_TYPE, type ViewAgentEvent } from "@pidesk/view-sdk";

export interface DesktopConversationSource {
  id: string;
  manager?: Pick<ExtensionContext["sessionManager"], "getBranch">;
  session?: AgentSession;
  sessionFile?: string;
  prompt?: string;
  rootSessionId: string;
  active: boolean;
  result?: string;
  error?: string;
}

export interface DesktopConversationSnapshot {
  events: ViewAgentEvent[];
  notice?: string;
  emptyText?: string;
}

type Message = AgentSession["messages"][number];
type StreamEvent = Extract<AgentSessionEvent, { type: "message_start" | "message_update" | "message_end" | "tool_execution_start" | "tool_execution_update" | "tool_execution_end" }>;

interface TransientTool {
  id: string;
  toolName: string;
  input?: string;
  content: string;
  state: "running" | "completed" | "error";
}

/** A byte cap, including the ellipsis, without splitting UTF-8 codepoints. */
export function clipDesktopUtf8(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value);
  const max = Math.max(0, Math.floor(maxBytes));
  if (bytes.length <= max) return value;
  if (max < 3) return ".".repeat(max);
  let end = max - 3;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return `${bytes.subarray(0, end).toString("utf8")}…`;
}

function textContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.map((part: unknown) => {
    if (!part || typeof part !== "object") return "";
    const block = part as Record<string, unknown>;
    if (block.type === "text" && typeof block.text === "string") return block.text;
    if (block.type === "image") return "[图片附件未在此显示]";
    return "";
  }).filter(Boolean).join("\n");
}

function toolResultText(value: unknown): string {
  if (!value || typeof value !== "object") return "";
  return textContent((value as Record<string, unknown>).content);
}

function inputText(value: unknown): string {
  if (value === undefined) return "";
  try { return JSON.stringify(value, null, 2) ?? ""; }
  catch { return "[工具参数无法序列化]"; }
}

function messageKey(message: Message): string {
  return `${message.role}:${message.timestamp}`;
}

/** Keeps in-flight message snapshots until the canonical branch owns them. */
export class DesktopConversationStream {
  private messages = new Map<string, Message>();
  private tools = new Map<string, TransientTool>();

  accept(event: StreamEvent): void {
    if (event.type === "message_start" || event.type === "message_update" || event.type === "message_end") {
      this.messages.set(messageKey(event.message), event.message);
      if (this.messages.size > 16) this.messages.delete(this.messages.keys().next().value!);
      return;
    }
    const previous = this.tools.get(event.toolCallId);
    this.tools.set(event.toolCallId, {
      id: event.toolCallId,
      toolName: event.toolName,
      input: event.type === "tool_execution_end" ? previous?.input : inputText(event.args),
      content: event.type === "tool_execution_start" ? "" : toolResultText(event.type === "tool_execution_update" ? event.partialResult : event.result),
      state: event.type === "tool_execution_end" ? event.isError ? "error" : "completed" : "running",
    });
    if (this.tools.size > 128) this.tools.delete(this.tools.keys().next().value!);
  }

  project(id: string, entries: SessionEntry[], fallback: readonly Message[] = []): ViewAgentEvent[] {
    const messages: Message[] = [];
    const counts = new Map<string, number>();
    const branchCounts = new Map<string, number>();
    for (const entry of entries) {
      if (entry.type !== "message" || !entry.message || typeof entry.message.role !== "string") continue;
      messages.push(entry.message);
      const key = messageKey(entry.message);
      branchCounts.set(key, (branchCounts.get(key) ?? 0) + 1);
      this.messages.delete(key);
    }
    // Runtime context can omit pre-compaction entries. Only append messages absent from the branch.
    for (const message of fallback) {
      const key = messageKey(message);
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      if (count > (branchCounts.get(key) ?? 0)) messages.push(message);
    }
    for (const [key, message] of this.messages) {
      let index = -1;
      for (let candidate = 0; candidate < messages.length; candidate++) {
        if (messageKey(messages[candidate]) === key) index = candidate;
      }
      if (index < 0) messages.push(message);
      else messages[index] = message;
    }
    const events: ViewAgentEvent[] = [];
    const toolEvents = new Map<string, ViewAgentEvent>();
    counts.clear();
    for (const message of messages) {
      const key = messageKey(message);
      const ordinal = counts.get(key) ?? 0;
      counts.set(key, ordinal + 1);
      const base = `${id}:${key}:${ordinal}`;
      const timestamp = typeof message.timestamp === "number" && Number.isFinite(message.timestamp) ? message.timestamp : undefined;
      if (message.role === "assistant") {
        if (!Array.isArray(message.content)) continue;
        for (const [index, block] of message.content.entries()) {
          if (block.type === "text" || block.type === "thinking") {
            const content = block.type === "text" ? block.text : block.thinking;
            if (typeof content === "string" && content) events.push({ id: `${base}:${index}`, kind: block.type === "text" ? "assistant" : "thinking", content, timestamp });
          } else if (block.type === "toolCall") {
            const event: ViewAgentEvent = {
              id: `${id}:tool:${block.id}`, kind: "tool", title: block.name,
              toolName: block.name, input: inputText(block.arguments), content: "", timestamp,
              state: message.stopReason === "error" ? "error" : message.stopReason === "aborted" ? "stopped" : "queued",
            };
            events.push(event);
            toolEvents.set(block.id, event);
          }
        }
        if (message.errorMessage) events.push({ id: `${base}:error`, kind: "error", content: message.errorMessage, timestamp });
      } else if (message.role === "toolResult") {
        let event = toolEvents.get(message.toolCallId);
        if (!event) {
          event = { id: `${id}:tool:${message.toolCallId}`, kind: "tool", toolName: message.toolName, title: message.toolName, content: "", timestamp };
          events.push(event);
          toolEvents.set(message.toolCallId, event);
        }
        event.content = textContent(message.content);
        event.state = message.isError ? "error" : "completed";
        this.tools.delete(message.toolCallId);
      } else if (message.role === "user") {
        events.push({ id: `${base}:user`, kind: "user", content: textContent(message.content), timestamp });
      } else if (message.role === "bashExecution") {
        events.push({ id: `${base}:bash`, kind: "tool", toolName: "bash", input: message.command, content: message.output, timestamp, state: message.cancelled ? "stopped" : message.exitCode ? "error" : "completed" });
      } else if (message.role === "custom" && message.display) {
        events.push({ id: `${base}:custom`, kind: "notice", title: message.customType, content: textContent(message.content), timestamp });
      }
    }
    for (const tool of this.tools.values()) {
      const existing = toolEvents.get(tool.id);
      if (existing) Object.assign(existing, { input: tool.input || existing.input, content: tool.content, state: tool.state });
      else events.push({ id: `${id}:tool:${tool.id}`, kind: "tool", title: tool.toolName, toolName: tool.toolName, input: tool.input, content: tool.content, state: tool.state });
    }
    return events;
  }
}

const MAX_HISTORY_BYTES = 16 * 1024 * 1024;
const MAX_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_CACHE_EVENTS = 4000;

/** Async, size-limited file read; parsing in memory never reopens or runs an AgentSession. */
export async function readDesktopHistory(sessionFile: string, rootSessionId: string): Promise<DesktopConversationSnapshot> {
  const file = await open(sessionFile, "r");
  try {
    if ((await file.stat()).size > MAX_HISTORY_BYTES) throw new Error("会话文件超过 16 MiB 读取上限");
    // Fixed allocation also bounds a file that grows between stat and read.
    const buffer = Buffer.alloc(MAX_HISTORY_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > MAX_HISTORY_BYTES) throw new Error("会话文件超过 16 MiB 读取上限");
    const content = buffer.subarray(0, length).toString("utf8");
    const entries = parseSessionEntries(content);
    const header = entries[0];
    if (header?.type !== "session" || typeof header.id !== "string") throw new Error("会话文件缺少有效的 session 头");
    const hasOwner = entries.some(entry => entry.type === "custom" && entry.customType === VIEW_SESSION_OWNER_ENTRY_TYPE
      && entry.data && typeof entry.data === "object"
      && (entry.data as { panelId?: unknown }).panelId === "subagents"
      && (entry.data as { rootSessionId?: unknown }).rootSessionId === rootSessionId);
    if (!hasOwner) throw new Error("会话归属标记缺失或与当前主会话不符；为避免跨会话显示，未加载记录");
    const ids = new Set<string>();
    for (const entry of entries.slice(1)) {
      if (!entry || typeof entry !== "object" || entry.type === "session" || typeof entry.id !== "string"
        || (entry.parentId !== null && typeof entry.parentId !== "string") || ids.has(entry.id)
        || (entry.parentId !== null && !ids.has(entry.parentId))) throw new Error("会话文件的分支结构无效");
      ids.add(entry.id);
    }
    const branch = SessionManager.inMemory(undefined, undefined, entries).getBranch();
    const skipped = content.split("\n").filter(line => line.trim()).length - entries.length;
    return { events: new DesktopConversationStream().project("history", branch), notice: skipped > 0 ? `会话文件中 ${skipped} 行损坏，已跳过；记录可能不完整。` : undefined };
  } finally {
    await file.close();
  }
}

/** Owns only the selected authorized source. Late reads/listeners cannot cross selections. */
export class DesktopConversation {
  private selected?: DesktopConversationSource;
  private stream = new DesktopConversationStream();
  private unsubscribe?: () => void;
  private generation = 0;
  private saved?: DesktopConversationSnapshot;
  private cache = new Map<string, DesktopConversationSnapshot>();
  private loadKey?: string;
  private loadGeneration = 0;

  constructor(
    private readonly resolve: (id: string) => DesktopConversationSource | undefined,
    private readonly changed: () => void,
    private readonly readHistory = readDesktopHistory,
  ) {}

  select(id: string): void {
    const source = this.resolve(id);
    const prior = this.selected;
    if (!source || prior?.id !== source.id || prior.rootSessionId !== source.rootSessionId
      || prior.session !== source.session || prior.manager !== source.manager || prior.sessionFile !== source.sessionFile) {
      this.detach();
      this.selected = source;
      this.saved = undefined;
      this.stream = new DesktopConversationStream();
      this.loadKey = undefined;
    } else this.selected = source;
    if (!source) return;
    const cacheKey = JSON.stringify([source.rootSessionId, source.sessionFile]);
    if (source.session || source.active || prior?.active !== source.active) {
      this.cache.delete(cacheKey);
      this.loadKey = undefined;
      this.loadGeneration++;
    }
    if (source.session && source.active && !this.unsubscribe) {
      const generation = this.generation;
      const streaming = source.session.state.streamingMessage;
      if (streaming) this.stream.accept({ type: "message_start", message: streaming });
      this.unsubscribe = source.session.subscribe(event => {
        if (generation !== this.generation || this.resolve(id)?.session !== source.session) return;
        this.accept(event);
      });
    } else if (!source.active && this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = undefined;
      this.generation++;
    }
    if (source.manager || source.session || source.active || !source.sessionFile || this.loadKey === cacheKey) return;
    this.loadKey = cacheKey;
    const cached = this.cache.get(cacheKey);
    if (cached) { this.saved = cached; return; }
    this.saved = { events: [], notice: "正在加载会话记录…" };
    const generation = this.generation;
    const file = source.sessionFile;
    const loadGeneration = ++this.loadGeneration;
    void this.readHistory(file, source.rootSessionId).then(snapshot => {
      const current = this.resolve(id);
      if (generation !== this.generation || loadGeneration !== this.loadGeneration
        || current?.sessionFile !== file || current.rootSessionId !== source.rootSessionId) return;
      let bytes = 0;
      let start = snapshot.events.length;
      while (start > 0 && snapshot.events.length - start < MAX_CACHE_EVENTS) {
        const next = Buffer.byteLength(JSON.stringify(snapshot.events[start - 1]));
        if (bytes + next > MAX_CACHE_BYTES && start < snapshot.events.length) break;
        bytes += next;
        start--;
      }
      const events = snapshot.events.slice(start).map(event => ({
        ...event, content: clipDesktopUtf8(event.content, 128 * 1024), input: event.input === undefined ? undefined : clipDesktopUtf8(event.input, 128 * 1024),
      }));
      const clipped = snapshot.events.slice(start).some(event => Buffer.byteLength(event.content) > 128 * 1024 || Buffer.byteLength(event.input ?? "") > 128 * 1024);
      this.saved = { ...snapshot, events, notice: [snapshot.notice, start ? `更早的 ${start} 条记录超出缓存上限；可在原会话查看。` : undefined, clipped ? "单条记录超过缓存上限，内容已截断。" : undefined].filter(Boolean).join("\n") || undefined };
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, this.saved);
      while (this.cache.size > 4) this.cache.delete(this.cache.keys().next().value!);
      this.changed();
    }).catch((error: unknown) => {
      const current = this.resolve(id);
      if (generation !== this.generation || loadGeneration !== this.loadGeneration
        || current?.sessionFile !== file || current.rootSessionId !== source.rootSessionId) return;
      this.saved = { events: [], notice: `无法读取完整会话：${error instanceof Error ? error.message : String(error)}` };
      this.changed();
    });
  }

  accept(event: AgentSessionEvent): void {
    if (!this.selected || !this.resolve(this.selected.id)) return;
    if (event.type === "message_start" || event.type === "message_update" || event.type === "message_end"
      || event.type === "tool_execution_start" || event.type === "tool_execution_update" || event.type === "tool_execution_end") {
      this.stream.accept(event);
      this.changed();
    }
  }

  snapshot(): DesktopConversationSnapshot {
    const source = this.selected && this.resolve(this.selected.id);
    if (!source) return { events: [], notice: "所选任务不属于当前主会话或已不可用。" };
    let snapshot: DesktopConversationSnapshot;
    try {
      const manager = source.session?.sessionManager ?? source.manager;
      snapshot = manager ? { events: this.stream.project(source.id, manager.getBranch(), source.session?.messages) }
        : this.saved ?? { events: [], notice: source.sessionFile ? "正在加载会话记录…" : "完整会话不可用：此任务未保留会话文件，且内存会话已不可用。" };
    } catch (error) {
      snapshot = { events: [], notice: `无法读取完整会话：${error instanceof Error ? error.message : String(error)}` };
    }
    const events = snapshot.events.map(event => event.id.startsWith("history:") ? { ...event, id: `${source.id}:${event.id.slice(8)}` } : event);
    if (events.length === 0) {
      if (source.prompt) events.push({ id: `${source.id}:record:prompt`, kind: "user", title: "原始任务", content: source.prompt });
      if (source.result) events.push({ id: `${source.id}:record:result`, kind: "assistant", title: "已保留的结果", content: source.result });
    }
    if (source.error && !events.some(event => event.kind === "error" && event.content === source.error)) events.push({ id: `${source.id}:record:error`, kind: "error", content: source.error });
    return { ...snapshot, events, emptyText: source.active ? "等待代理输出…" : "此会话暂无可显示的消息。" };
  }

  refresh(): void {
    if (this.selected?.sessionFile) this.cache.delete(JSON.stringify([this.selected.rootSessionId, this.selected.sessionFile]));
    this.loadGeneration++;
    this.loadKey = undefined;
  }

  dispose(): void {
    this.detach();
    this.selected = undefined;
    this.cache.clear();
  }

  private detach(): void {
    this.generation++;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }
}
