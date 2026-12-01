/**
 * Received-message observation regressions.
 * Zones: telegram, desktop
 * Covers authorization, target/profile isolation, edits, media and retention.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createTelegramInboxRuntime, INBOX_MAX_MESSAGES, INBOX_MAX_THREADS } from "../lib/desktop-inbox.ts";

function fixture() {
	const config = { allowedUserId: 7, botId: 101 };
	let profile: string | undefined;
	const inbox = createTelegramInboxRuntime({
		getConfig: () => config,
		getActiveProfileName: () => profile,
		now: () => 123000,
	});
	return {
		config,
		inbox,
		setProfile: (name?: string) => {
			profile = name;
		},
	};
}

function message(id = 1, threadId: number | undefined = 10) {
	return {
		message_id: id,
		message_thread_id: threadId,
		chat: { id: 7, type: "private" },
		from: { id: 7, is_bot: false },
		text: `message ${id}`,
		date: 100 + id,
	};
}

test("Inbox observes only paired owner private messages", () => {
	const { inbox } = fixture();
	const input = message();
	for (const change of [
		{ from: { id: 8, is_bot: false } },
		{ from: { id: 7, is_bot: true } },
		{ from: undefined },
		{ chat: { id: 7, type: "supergroup" } },
		{ chat: { type: "private", id: Number.NaN } },
		{ message_id: Number.NaN },
	])
		inbox.observeUpdate({ message: { ...input, ...change } });
	assert.equal(inbox.getSnapshot().threads.length, 0);
	inbox.observeUpdate({ message: input });
	assert.equal(inbox.getSnapshot().threads[0].messages[0].text, "message 1");
});

test("An unpaired runtime records no messages", () => {
	const inbox = createTelegramInboxRuntime({ getConfig: () => ({}), getActiveProfileName: () => undefined });
	inbox.observeUpdate({ message: message() });
	assert.deepEqual(inbox.getSnapshot().threads, []);
});

test("Chat and thread jointly identify a conversation, including classic private chat", () => {
	const { inbox } = fixture();
	inbox.observeUpdate({ message: message(1, 10) });
	inbox.observeUpdate({ message: message(1, 11) });
	inbox.observeUpdate({ message: { ...message(1, 10), message_thread_id: undefined } });
	inbox.observeUpdate({ message: { ...message(1, 10), chat: { id: 8, type: "private" } } });
	assert.equal(inbox.getSnapshot().threads.length, 4);
	assert.equal(new Set(inbox.getSnapshot().threads.map((thread) => thread.key)).size, 4);
});

test("Repeated delivery and message edits update the same message in place", () => {
	const { inbox } = fixture();
	inbox.observeUpdate({ message: message(2) });
	inbox.observeUpdate({ message: message(1) });
	inbox.observeUpdate({ message: message(2) });
	inbox.observeUpdate({ edited_message: { ...message(1), date: 999, text: "edited" } });
	assert.deepEqual(inbox.getSnapshot().threads[0].messages, [
		{ id: 1, text: "edited", at: 101000 },
		{ id: 2, text: "message 2", at: 102000 },
	]);
});

test("A profile, bot or paired-owner change clears the prior identity's history", () => {
	const { inbox, config, setProfile } = fixture();
	for (const change of [
		() => setProfile("work"),
		() => {
			config.botId = 202;
		},
		() => {
			config.allowedUserId = 8;
		},
	]) {
		inbox.observeUpdate({ message: message() });
		assert.equal(inbox.getSnapshot().threads.length, 1);
		change();
		assert.equal(inbox.getSnapshot().threads.length, 0);
	}
	setProfile(undefined);
	assert.equal(inbox.getSnapshot().threads.length, 0);
});

test("Inbox captures captions, media placeholders and Rich Message plain text", () => {
	const { inbox } = fixture();
	const base = { ...message(), text: undefined };
	inbox.observeUpdate({ message: { ...base, caption: "photo caption" } });
	inbox.observeUpdate({ message: { ...base, message_id: 2, photo: [{ file_id: "p" }] } });
	inbox.observeUpdate({ message: { ...base, message_id: 3, document: { file_id: "f", file_name: "notes.txt" } } });
	inbox.observeUpdate({
		message: { ...base, message_id: 4, rich_message: { blocks: [{ type: "text", text: "rich text" }] } },
	});
	assert.deepEqual(
		inbox.getSnapshot().threads[0].messages.map((item) => item.text),
		["photo caption", "[图片]", "[文件] notes.txt", "rich text"],
	);
});

test("Service updates never become empty message bubbles", () => {
	const { inbox } = fixture();
	inbox.observeUpdate({ message: { ...message(), text: undefined, forum_topic_created: { name: "Thread" } } });
	inbox.observeUpdate({});
	assert.equal(inbox.getSnapshot().threads.length, 0);
});

test("Missing or invalid transport dates use receive time", () => {
	const { inbox } = fixture();
	inbox.observeUpdate({ message: { ...message(), date: Number.NaN } });
	assert.equal(inbox.getSnapshot().threads[0].messages[0].at, 123000);
});

test("Retention bounds message history and reports exactly how much was removed", () => {
	const { inbox } = fixture();
	for (let id = 1; id <= INBOX_MAX_MESSAGES + 5; id++) inbox.observeUpdate({ message: message(id) });
	const thread = inbox.getSnapshot().threads[0];
	assert.equal(thread.messages.length, INBOX_MAX_MESSAGES);
	assert.equal(thread.droppedMessages, 5);
	assert.equal(thread.messages[0].id, 6);
});

test("Thread retention evicts the least recently received conversation", () => {
	const { inbox } = fixture();
	for (let id = 1; id <= INBOX_MAX_THREADS + 2; id++) inbox.observeUpdate({ message: message(id, id) });
	const snapshot = inbox.getSnapshot();
	assert.equal(snapshot.threads.length, INBOX_MAX_THREADS);
	assert.equal(snapshot.droppedThreads, 2);
	assert.equal(snapshot.threads[0].target.threadId, 3);
});

test("Callers cannot mutate the stored inbox through a snapshot", () => {
	const { inbox } = fixture();
	inbox.observeUpdate({ message: message() });
	const snapshot = inbox.getSnapshot();
	snapshot.threads[0].messages[0].text = "changed";
	snapshot.threads[0].target.threadId = 99;
	assert.equal(inbox.getSnapshot().threads[0].messages[0].text, "message 1");
	assert.equal(inbox.getSnapshot().threads[0].target.threadId, 10);
});
