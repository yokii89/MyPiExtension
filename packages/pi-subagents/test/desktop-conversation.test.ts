import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentSession, type AgentSessionEvent, SessionManager } from "@earendil-works/pi-coding-agent";
import { VIEW_SESSION_OWNER_ENTRY_TYPE } from "@pidesk/view-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clipDesktopUtf8, DesktopConversation, type DesktopConversationSnapshot, type DesktopConversationSource,
  DesktopConversationStream, readDesktopHistory,
} from "../src/ui/desktop-conversation.js";

type Message = AgentSession["messages"][number];

function user(text: string, timestamp = 1): Message {
  return { role: "user", content: text, timestamp };
}

function sessionFixture() {
  const manager = SessionManager.inMemory();
  const listeners = new Set<(event: AgentSessionEvent) => void>();
  const session = {
    sessionManager: manager, messages: [] as Message[], state: { streamingMessage: null },
    subscribe: vi.fn((listener: (event: AgentSessionEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
  } as unknown as AgentSession;
  return { manager, session, listeners };
}

function deferred() {
  let resolve!: (snapshot: DesktopConversationSnapshot) => void;
  const promise = new Promise<DesktopConversationSnapshot>(done => { resolve = done; });
  return { promise, resolve };
}

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function historyFile(manager: SessionManager, extra = ""): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "pi-desktop-history-"));
  directories.push(directory);
  const file = join(directory, "session.jsonl");
  await writeFile(file, [manager.getHeader(), ...manager.getEntries()].map(entry => JSON.stringify(entry)).join("\n") + extra);
  return file;
}

describe("desktop conversation projection", () => {
  it("clips UTF-8 within the byte cap without replacement characters", () => {
    for (let budget = 0; budget < 24; budget++) {
      const clipped = clipDesktopUtf8("测😀abc".repeat(8), budget);
      expect(Buffer.byteLength(clipped)).toBeLessThanOrEqual(budget);
      expect(clipped).not.toContain("�");
    }
  });

  it("retains both the original task and saved result when no transcript remains", () => {
    const source: DesktopConversationSource = {
      id: "child", rootSessionId: "root", active: false, prompt: "Original task", result: "Saved answer", error: "Stopped early",
    };
    const conversation = new DesktopConversation(() => source, vi.fn());
    conversation.select(source.id);
    expect(conversation.snapshot().events.map(event => [event.kind, event.content])).toEqual([
      ["user", "Original task"], ["assistant", "Saved answer"], ["error", "Stopped early"],
    ]);
  });

  it("reconciles partial tools with persisted messages without duplicate results", () => {
    const manager = SessionManager.inMemory();
    const stream = new DesktopConversationStream();
    stream.accept({ type: "tool_execution_start", toolCallId: "tool", toolName: "read", args: { path: "file" } });
    stream.accept({ type: "tool_execution_update", toolCallId: "tool", toolName: "read", args: { path: "file" }, partialResult: { content: [{ type: "text", text: "partial" }], details: {} } });
    expect(stream.project("child", [])[0]).toMatchObject({ state: "running", content: "partial" });
    const result: Message = { role: "toolResult", toolCallId: "tool", toolName: "read", content: [{ type: "text", text: "final" }], isError: false, timestamp: 2 };
    manager.appendMessage(result);
    expect(stream.project("child", manager.getBranch(), [result])).toEqual([
      expect.objectContaining({ id: "child:tool:tool", state: "completed", content: "final" }),
    ]);
  });

  it("detaches live child listeners on completion, selection change and disposal", () => {
    const first = sessionFixture();
    const second = sessionFixture();
    let source: DesktopConversationSource = { id: "first", rootSessionId: "root", session: first.session, active: true };
    const changed = vi.fn();
    const conversation = new DesktopConversation(id => source.id === id ? source : undefined, changed);
    conversation.select("first");
    expect(first.listeners.size).toBe(1);
    for (const listener of first.listeners) listener({ type: "message_start", message: user("Live message") });
    expect(conversation.snapshot().events[0].content).toBe("Live message");
    source = { ...source, active: false };
    conversation.select("first");
    expect(first.listeners.size).toBe(0);
    source = { id: "second", rootSessionId: "root", session: second.session, active: true };
    conversation.select("second");
    expect(second.listeners.size).toBe(1);
    expect(conversation.snapshot().events).toEqual([]);
    conversation.dispose();
    expect(second.listeners.size).toBe(0);
  });

  it("ignores an older history read after refreshing the same selected file", async () => {
    const first = deferred();
    const second = deferred();
    const reader = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const source: DesktopConversationSource = { id: "child", rootSessionId: "root", sessionFile: "saved.jsonl", active: false };
    const conversation = new DesktopConversation(() => source, vi.fn(), reader);
    conversation.select("child");
    conversation.refresh();
    conversation.select("child");
    second.resolve({ events: [{ id: "history:new", kind: "assistant", content: "new" }] });
    await vi.waitFor(() => expect(conversation.snapshot().events[0]?.content).toBe("new"));
    first.resolve({ events: [{ id: "history:old", kind: "assistant", content: "old" }] });
    await first.promise;
    expect(conversation.snapshot().events[0]?.content).toBe("new");
    expect(reader).toHaveBeenLastCalledWith("saved.jsonl", "root");
  });

  it.each([{ count: 4100, repeats: 160 }, { count: 8, repeats: 100_000 }])("retains complete saved history beyond the cache budget for %o", async ({ count, repeats }) => {
    const events: DesktopConversationSnapshot["events"] = [
      { id: "history:first", kind: "user", content: "first task" },
      ...Array.from({ length: count }, (_, index) => ({ id: `history:${index}`, kind: "assistant" as const, content: "测🙂".repeat(repeats) })),
      { id: "history:last", kind: "tool", content: "完整输出🙂".repeat(30_000), input: "完整参数🙂".repeat(30_000) },
    ];
    const reader = vi.fn().mockResolvedValue({ events });
    const sources: DesktopConversationSource[] = [
      { id: "child", rootSessionId: "root", sessionFile: "saved.jsonl", active: false },
      { id: "other", rootSessionId: "root", active: false },
    ];
    const conversation = new DesktopConversation(id => sources.find(source => source.id === id), vi.fn(), reader);
    conversation.select("child");
    await vi.waitFor(() => expect(conversation.snapshot().events).toHaveLength(events.length));
    expect(conversation.snapshot().events.map(event => [event.content, event.input])).toEqual(events.map(event => [event.content, event.input]));
    expect(conversation.snapshot().notice).toBeUndefined();
    conversation.select("other");
    conversation.select("child");
    await vi.waitFor(() => expect(conversation.snapshot().events).toHaveLength(events.length));
    expect(reader).toHaveBeenCalledTimes(2);
    conversation.dispose();
  });

  it("invalidates cached history when the same source becomes active again", async () => {
    const reader = vi.fn().mockResolvedValue({ events: [{ id: "history:old", kind: "assistant", content: "old" }] });
    let source: DesktopConversationSource = { id: "child", rootSessionId: "root", sessionFile: "saved.jsonl", active: false };
    const conversation = new DesktopConversation(() => source, vi.fn(), reader);
    conversation.select("child");
    await vi.waitFor(() => expect(conversation.snapshot().events[0]?.content).toBe("old"));
    source = { ...source, active: true };
    conversation.select("child");
    source = { ...source, active: false };
    reader.mockResolvedValueOnce({ events: [{ id: "history:new", kind: "assistant", content: "new" }] });
    conversation.select("child");
    await vi.waitFor(() => expect(conversation.snapshot().events[0]?.content).toBe("new"));
  });

  it("does not reuse a cached file across different session owners", async () => {
    const reader = vi.fn().mockResolvedValue({ events: [{ id: "history:answer", kind: "assistant", content: "private" }] });
    let source: DesktopConversationSource = { id: "child", rootSessionId: "root-a", sessionFile: "saved.jsonl", active: false };
    const conversation = new DesktopConversation(() => source, vi.fn(), reader);
    conversation.select("child");
    await vi.waitFor(() => expect(conversation.snapshot().events).toHaveLength(1));
    source = { ...source, rootSessionId: "root-b" };
    reader.mockRejectedValueOnce(new Error("wrong owner"));
    conversation.select("child");
    await vi.waitFor(() => expect(conversation.snapshot().notice).toContain("wrong owner"));
    expect(conversation.snapshot().events).toEqual([]);
  });

  it("discards late history reads after changing selection or disposing", async () => {
    const pending = deferred();
    let source: DesktopConversationSource | undefined = { id: "first", rootSessionId: "root", sessionFile: "saved.jsonl", active: false };
    const changed = vi.fn();
    const conversation = new DesktopConversation(id => source?.id === id ? source : undefined, changed, () => pending.promise);
    conversation.select("first");
    source = { id: "second", rootSessionId: "root", active: false, result: "second" };
    conversation.select("second");
    conversation.dispose();
    pending.resolve({ events: [{ id: "history:late", kind: "assistant", content: "late" }] });
    await pending.promise;
    expect(changed).not.toHaveBeenCalled();
    expect(conversation.snapshot().events).toEqual([]);
  });
});

describe("read-only desktop history", () => {
  it("reads an owned transcript and warns about malformed JSON without starting a session", async () => {
    const manager = SessionManager.inMemory();
    manager.appendCustomEntry(VIEW_SESSION_OWNER_ENTRY_TYPE, { panelId: "subagents", rootSessionId: "root" });
    manager.appendMessage(user("Saved task"));
    const file = await historyFile(manager, "\n{broken JSON}\n");
    const snapshot = await readDesktopHistory(file, "root");
    expect(snapshot.events.map(event => event.content)).toEqual(["Saved task"]);
    expect(snapshot.notice).toContain("1 行损坏");
    await expect(readDesktopHistory(file, "another-root")).rejects.toThrow("归属");
  });

  it("rejects history files larger than the bounded reader permits", async () => {
    const file = await historyFile(SessionManager.inMemory());
    await truncate(file, 16 * 1024 * 1024 + 1);
    await expect(readDesktopHistory(file, "root")).rejects.toThrow("16 MiB");
  });

  it("rejects missing ownership and invalid branch parent links", async () => {
    const manager = SessionManager.inMemory();
    manager.appendMessage(user("Unowned"));
    await expect(readDesktopHistory(await historyFile(manager), "root")).rejects.toThrow("归属");
    manager.appendCustomEntry(VIEW_SESSION_OWNER_ENTRY_TYPE, { panelId: "subagents", rootSessionId: "root" });
    const invalid = await historyFile(manager, `\n${JSON.stringify({ type: "message", id: "bad", parentId: "missing", message: user("bad") })}\n`);
    await expect(readDesktopHistory(invalid, "root")).rejects.toThrow("分支结构");
  });
});
