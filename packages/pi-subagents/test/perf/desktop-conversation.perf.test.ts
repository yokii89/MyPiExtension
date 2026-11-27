import { type AgentSession, type AgentSessionEvent, SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { DesktopConversation, DesktopConversationStream } from "../../src/ui/desktop-conversation.js";

type Message = AgentSession["messages"][number];

function assistant(timestamp: number, content: Extract<Message, { role: "assistant" }>["content"]): Extract<Message, { role: "assistant" }> {
  return {
    role: "assistant", content, timestamp, api: "anthropic-messages", provider: "anthropic", model: "test", stopReason: "stop",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}

describe("desktop conversation performance invariants", () => {
  it("does not serialize historical tool arguments again while a message streams", () => {
    const manager = SessionManager.inMemory();
    const serialize = vi.fn(() => ({ path: "file.ts" }));
    for (let i = 0; i < 500; i++) {
      manager.appendMessage(assistant(i, [{ type: "toolCall", id: `tool-${i}`, name: "read", arguments: { toJSON: serialize } }]));
      manager.appendMessage({ role: "toolResult", toolCallId: `tool-${i}`, toolName: "read", content: [{ type: "text", text: `result-${i}` }], isError: false, timestamp: i + 1000 });
    }
    const stream = new DesktopConversationStream();
    const entries = manager.getBranch();
    const initial = stream.project("child", entries);
    expect(serialize).toHaveBeenCalledTimes(500);
    serialize.mockClear();
    const message = assistant(2000, [{ type: "text", text: "" }]);
    for (let i = 1; i <= 20; i++) {
      message.content = [{ type: "text", text: `partial-${i}` }];
      stream.accept({ type: "message_start", message });
      const events = stream.project("child", entries);
      expect(events.at(-1)?.content).toBe(`partial-${i}`);
      expect(events[0]).toMatchObject({ content: "result-0", state: "completed", input: '{\n  "path": "file.ts"\n}' });
    }
    expect(serialize.mock.calls.length).toBe(0);
    expect(initial[0]).toMatchObject({ content: "result-0", state: "completed" });
  });

  it("formats only the latest partial tool output at projection time", () => {
    const stream = new DesktopConversationStream();
    const serialize = vi.fn(() => ({ path: "file.ts" }));
    const readOutput = vi.fn(() => [{ type: "text", text: "latest" }]);
    for (let i = 0; i < 100; i++) {
      stream.accept({ type: "tool_execution_update", toolCallId: "tool", toolName: "read", args: { toJSON: serialize }, partialResult: { get content() { return readOutput(); }, details: {} } });
    }
    expect(serialize.mock.calls.length).toBe(0);
    expect(readOutput.mock.calls.length).toBe(0);
    expect(stream.project("child", [])[0]).toMatchObject({ state: "running", content: "latest", input: '{\n  "path": "file.ts"\n}' });
    expect(serialize).toHaveBeenCalledTimes(1);
    expect(readOutput).toHaveBeenCalledTimes(1);
    stream.accept({ type: "tool_execution_end", toolCallId: "tool", toolName: "read", result: { content: [{ type: "text", text: "done" }], details: {} }, isError: false });
    expect(stream.project("child", [])[0]).toMatchObject({ state: "completed", content: "done", input: '{\n  "path": "file.ts"\n}' });
  });

  it("does not leak reconciled tool state into cached messages after branch navigation", () => {
    const manager = SessionManager.inMemory();
    const stream = new DesktopConversationStream();
    const callId = manager.appendMessage(assistant(1, [{ type: "toolCall", id: "tool", name: "read", arguments: { path: "file.ts" } }]));
    const initial = stream.project("child", manager.getBranch());
    expect(initial[0].state).toBe("queued");
    stream.accept({ type: "tool_execution_start", toolCallId: "tool", toolName: "read", args: { path: "file.ts" } });
    expect(stream.project("child", manager.getBranch())[0].state).toBe("running");
    manager.appendMessage({ role: "toolResult", toolCallId: "tool", toolName: "read", content: [{ type: "text", text: "done" }], isError: false, timestamp: 2 });
    expect(stream.project("child", manager.getBranch())[0]).toMatchObject({ state: "completed", content: "done", timestamp: 1 });
    manager.branch(callId);
    expect(stream.project("child", manager.getBranch())[0]).toMatchObject({ state: "queued", content: "" });
    expect(initial[0]).toMatchObject({ state: "queued", content: "" });
  });

  it("reuses an unchanged selected transcript when other agents refresh the graph", () => {
    const manager = SessionManager.inMemory();
    manager.appendMessage({ role: "user", content: "selected task", timestamp: 1 });
    const getBranch = vi.spyOn(manager, "getBranch");
    const listeners = new Set<(event: AgentSessionEvent) => void>();
    const session = {
      sessionManager: manager, messages: [] as Message[], state: { streamingMessage: null },
      subscribe: (listener: (event: AgentSessionEvent) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    } as unknown as AgentSession;
    const source = { id: "selected", rootSessionId: "root", active: true, session };
    const conversation = new DesktopConversation(() => source, vi.fn());
    conversation.select(source.id);
    const first = conversation.snapshot();
    getBranch.mockClear();
    for (let i = 0; i < 100; i++) {
      conversation.select(source.id);
      expect(conversation.snapshot().events).toBe(first.events);
    }
    expect(getBranch).not.toHaveBeenCalled();
    const leafId = manager.getLeafId()!;
    manager.appendMessage({ role: "user", content: "new branch entry", timestamp: 2 });
    expect(conversation.snapshot().events.at(-1)?.content).toBe("new branch entry");
    manager.branch(leafId);
    expect(conversation.snapshot().events.map(event => event.content)).toEqual(["selected task"]);
    const live = assistant(3, [{ type: "text", text: "live" }]);
    for (const listener of listeners) listener({ type: "message_start", message: live });
    expect(conversation.snapshot().events.at(-1)?.content).toBe("live");
    live.content = [{ type: "text", text: "final" }];
    for (const listener of listeners) listener({ type: "message_end", message: live });
    expect(conversation.snapshot().events.at(-1)?.content).toBe("final");
    const fallback: Message = { role: "user", content: "runtime-only", timestamp: 4 };
    session.messages.push(fallback);
    expect(conversation.snapshot().events.some(event => event.content === "runtime-only")).toBe(true);
    conversation.dispose();
  });
});
