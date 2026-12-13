/**
 * Native Telegram sidebar regressions.
 * Zones: telegram, desktop
 * Covers thread navigation, complete message bodies, protocol budgets, guarded
 * configuration actions and resident lifecycle with the real SDK frame scheduler.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createViewFrameScheduler, measureViewTree, VIEW_LIMITS, type ViewNode } from "@pidesk/view-sdk";
import type { TelegramInboxSnapshot } from "../lib/desktop-inbox.ts";
import {
	createTelegramPanelRuntime,
	type TelegramPanelEvent,
	type TelegramPanelSdk,
	type TelegramPanelSession,
} from "../lib/desktop-panel.ts";
import {
	TELEGRAM_PANEL_ACTIONS as ACTION,
	listTelegramPanelThreads,
	PANEL_MESSAGE_PAGE_SIZE,
	PANEL_THREAD_PAGE_SIZE,
	projectTelegramPanel,
	TELEGRAM_DRAFT_PREVIEWS_ID,
	TELEGRAM_PANEL_ID,
	TELEGRAM_THREAD_LIST_ID,
	type TelegramPanelSource,
} from "../lib/desktop-view.ts";
import type { TelegramBridgeStatusLineState } from "../lib/status.ts";
import { getTelegramTargetKey } from "../lib/target.ts";
import type { TelegramTopicTargetRecord } from "../lib/threads.ts";

const NOW = new Date(2026, 10, 30, 14, 32).getTime();

function fixture(count = 2, messages = 3) {
	const status: TelegramBridgeStatusLineState = {
		hasBotToken: true,
		pollingActive: true,
		pendingDispatch: false,
		compactionInProgress: false,
		activeToolExecutions: 0,
		pendingModelSwitch: false,
		queuedItems: [],
		recentRuntimeEvents: [],
	};
	const inbox: TelegramInboxSnapshot = { scopeKey: "default:bot:owner", threads: [], droppedThreads: 0 };
	const records: TelegramTopicTargetRecord[] = [];
	for (let index = 0; index < count; index++) {
		const target = { chatId: 7, threadId: index + 1 };
		inbox.threads.push({
			key: getTelegramTargetKey(target),
			target,
			droppedMessages: 0,
			messages: Array.from({ length: messages }, (_, message) => ({
				id: message + 1,
				text: `thread ${index + 1} message ${message + 1}`,
				at: NOW - index * 100000 - (messages - message) * 1000,
			})),
		});
		records.push({
			profileKey: `thread-${index}`,
			target,
			threadName: index === 0 ? "Orbit" : `Thread ${index + 1}`,
			status: "active",
			createdAtMs: NOW,
			updatedAtMs: NOW,
		});
	}
	const settings = { draftPreviews: false };
	const source: TelegramPanelSource = {
		areDraftPreviewsEnabled: () => settings.draftPreviews,
		getStatusState: () => status,
		listThreads: () => records,
		getInbox: () => inbox,
	};
	return { source, inbox, status, records, settings };
}

function nodes(root: ViewNode): ViewNode[] {
	return [root, ...("children" in root ? root.children.flatMap(nodes) : [])];
}

function text(root: ViewNode): string {
	return nodes(root)
		.filter((node) => node.type === "text")
		.map((node) => node.content)
		.join("\n");
}

function list(root: ViewNode) {
	return nodes(root).find((node) => node.type === "list");
}

function selected(source: TelegramPanelSource, messagePage = 0) {
	return projectTelegramPanel(source, {
		nowMs: NOW,
		viewState: { selectedThreadKey: source.getInbox().threads[0].key, threadPage: 0, messagePage },
	});
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(check: () => boolean): Promise<void> {
	const deadline = Date.now() + 1500;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("condition not reached");
		await delay(5);
	}
}

function fakeSdk() {
	type OpenOptions = Parameters<TelegramPanelSdk["openPanel"]>[1];
	const opens: OpenOptions[] = [];
	const sessions: Array<{
		updates: Array<{ root: unknown; actions: unknown }>;
		emit(event: TelegramPanelEvent): void;
		resolveClosed(value: { reason?: string } | null): void;
		closed: boolean;
	}> = [];
	let disposals = 0;
	const sdk: TelegramPanelSdk = {
		connect: () => ({
			dispose: () => {
				disposals++;
			},
		}),
		async openPanel(_client, options) {
			opens.push(options);
			let resolveClosed!: (value: { reason?: string } | null) => void;
			const closed = new Promise<{ reason?: string } | null>((resolve) => {
				resolveClosed = resolve;
			});
			const record = {
				updates: [] as Array<{ root: unknown; actions: unknown }>,
				emit: options.onEvent,
				resolveClosed,
				closed: false,
			};
			sessions.push(record);
			const session: TelegramPanelSession = {
				update: (payload) => {
					record.updates.push(payload);
				},
				close: () => {
					record.closed = true;
				},
				closed,
				createFrameScheduler: createViewFrameScheduler,
			};
			return session;
		},
	};
	return {
		sdk,
		opens,
		sessions,
		get disposals() {
			return disposals;
		},
	};
}

function lastRoot(host: ReturnType<typeof fakeSdk>, session = 0): ViewNode {
	return host.sessions[session].updates.at(-1)!.root as ViewNode;
}

function runtimeFixture(count = 2, messages = 3) {
	const data = fixture(count, messages);
	const host = fakeSdk();
	const errors: unknown[] = [];
	const configured: unknown[] = [];
	let context: { session: string } | undefined = { session: "current" };
	const runtime = createTelegramPanelRuntime({
		source: data.source,
		sdk: host.sdk,
		pollIntervalMs: 0,
		frameIntervalMs: 5,
		getSessionContext: () => context,
		actions: {
			setDraftPreviewsEnabled: async (enabled) => {
				data.settings.draftPreviews = enabled;
			},
			configure: (ctx) => {
				configured.push(ctx);
			},
		},
		recordRuntimeEvent: (_category, error) => {
			errors.push(error);
		},
	});
	return {
		...data,
		...host,
		host,
		runtime,
		errors,
		configured,
		setContext: (ctx?: { session: string }) => {
			context = ctx;
		},
	};
}

test("Standalone and monorepo installs expose the same cold-state Telegram launcher", () => {
	const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	const sidecar = JSON.parse(readFileSync(new URL("../index.pidesk.json", import.meta.url), "utf8"));
	assert.deepEqual(sidecar, manifest.pidesk);
	assert.ok(manifest.files.includes("index.pidesk.json"));
	assert.ok(
		sidecar.contributes.panels.some(
			(panel: { id: string; activation: string }) =>
				panel.id === TELEGRAM_PANEL_ID && panel.activation === "onSessionView",
		),
	);
});

test("Sidebar presents a native thread list and settings without diagnostic tabs or footer actions", () => {
	const { source } = fixture();
	const frame = projectTelegramPanel(source, { nowMs: NOW });
	assert.equal(frame.root.type, "column");
	assert.equal(list(frame.root)?.items[0].label.startsWith("Orbit · "), true);
	assert.equal(list(frame.root)?.items[0].description, "thread 1 message 3");
	assert.deepEqual(frame.actions, []);
	assert.deepEqual(frame.actionIds, [ACTION.settings]);
	assert.deepEqual(
		nodes(frame.root).find((node) => node.type === "button" && node.id === ACTION.settings),
		{ type: "button", id: ACTION.settings, label: "设置", variant: "ghost", icon: "settings", iconOnly: true },
	);
	assert.equal(
		nodes(frame.root).some((node) => ["tabs", "table", "input", "markdown"].includes(node.type)),
		false,
	);
	assert.equal(text(frame.root).includes("Telegram"), true);
});

test("Threads use full chat/thread identity, current names and latest received-message order", () => {
	const { source, inbox } = fixture();
	inbox.threads[1].messages[2].at = NOW + 1000;
	const threads = listTelegramPanelThreads(source);
	assert.equal(threads[0].name, "Thread 2");
	assert.equal(threads.length, 2);
	assert.notEqual(threads[0].key, threads[1].key);
});

test("Named thread records with no received messages stay selectable and have an honest empty state", () => {
	const { source, inbox } = fixture(1);
	inbox.threads = [];
	const frame = projectTelegramPanel(source);
	assert.equal(list(frame.root)?.items[0].description, "暂无收到的用户消息");
	const conversation = projectTelegramPanel(source, {
		viewState: { threadPage: 0, messagePage: 0, selectedThreadKey: frame.threadKeys[0] },
	});
	assert.ok(text(conversation.root).includes("暂无收到的用户消息"));
	assert.ok(conversation.actionIds.includes(ACTION.back));
});

test("Classic private chat is shown without inventing a Telegram thread", () => {
	const { source, inbox, records } = fixture(1);
	records.length = 0;
	inbox.threads[0].target = { chatId: 7 };
	inbox.threads[0].key = getTelegramTargetKey({ chatId: 7 });
	assert.equal(listTelegramPanelThreads(source)[0].name, "私聊");
});

test("Unconfigured, disconnected and connected empty states give the next useful action", () => {
	const { source, status } = fixture(0);
	status.hasBotToken = false;
	assert.ok(text(projectTelegramPanel(source).root).includes("配置 Bot Token"));
	status.hasBotToken = true;
	status.pollingActive = false;
	assert.ok(text(projectTelegramPanel(source).root).includes("/telegram-connect"));
	status.pollingActive = true;
	assert.ok(text(projectTelegramPanel(source).root).includes("发送消息给 Bot"));
});

test("Conversation shows only the selected thread, complete literal message bodies, dates and timestamps", () => {
	const { source, inbox } = fixture();
	const body = "```ts\nconst user_name = '<script>unsafe</script>';\n```\n" + "完整消息".repeat(900);
	inbox.threads[0].messages[0].text = body;
	const frame = selected(source);
	assert.ok(text(frame.root).includes(body));
	assert.ok(text(frame.root).includes("今天"));
	assert.ok(!text(frame.root).includes("thread 2 message"));
	assert.equal(nodes(frame.root).filter((node) => node.type === "card").length, 3);
	assert.ok(frame.actionIds.includes(ACTION.back));
	assert.deepEqual(
		nodes(frame.root).find((node) => node.type === "button" && node.id === ACTION.back),
		{
			type: "button",
			id: ACTION.back,
			label: "返回线程",
			variant: "ghost",
			icon: "arrow-left",
			iconOnly: true,
		},
	);
});

test("Messages page from newest to oldest without dropping the earlier body", () => {
	const { source } = fixture(1, PANEL_MESSAGE_PAGE_SIZE + 4);
	const latest = selected(source);
	assert.ok(latest.actionIds.includes(ACTION.earlier));
	assert.ok(!latest.actionIds.includes(ACTION.later));
	assert.ok(!text(latest.root).includes("thread 1 message 1\n"));
	const earlier = selected(source, 1);
	assert.ok(text(earlier.root).includes("thread 1 message 1\n"));
	assert.ok(earlier.actionIds.includes(ACTION.later));
	assert.ok(!earlier.actionIds.includes(ACTION.earlier));
});

test("Thread pagination keeps every available thread reachable", () => {
	const { source } = fixture(PANEL_THREAD_PAGE_SIZE + 3);
	const first = projectTelegramPanel(source);
	assert.equal(list(first.root)?.items.length, PANEL_THREAD_PAGE_SIZE);
	assert.ok(first.actionIds.includes(ACTION.nextThreads));
	const second = projectTelegramPanel(source, { viewState: { threadPage: 1, messagePage: 0 } });
	assert.equal(list(second.root)?.items.length, 3);
	assert.ok(second.actionIds.includes(ACTION.previousThreads));
	assert.equal(new Set([...first.threadKeys, ...second.threadKeys]).size, PANEL_THREAD_PAGE_SIZE + 3);
});

test("Retention notices disclose messages and threads removed from memory", () => {
	const { source, inbox } = fixture(1);
	inbox.droppedThreads = 2;
	inbox.threads[0].droppedMessages = 9;
	assert.ok(text(projectTelegramPanel(source).root).includes("2 个较早对话"));
	assert.ok(text(selected(source).root).includes("9 条较早消息"));
});

test("Wider sidebars get more preview text while full conversation bodies stay intact", () => {
	const { source, inbox } = fixture(1, 1);
	inbox.threads[0].messages[0].text = "长".repeat(400);
	const narrow = list(projectTelegramPanel(source, { width: 300 }).root)!.items[0].description!;
	const wide = list(projectTelegramPanel(source, { width: 600 }).root)!.items[0].description!;
	assert.ok(wide.length > narrow.length);
	assert.ok(text(selected(source).root).includes("长".repeat(400)));
});

test("Worst normal Telegram message page stays inside the SDK's node, depth, string and frame budgets", () => {
	const { source, inbox } = fixture(50, 100);
	for (const thread of inbox.threads) for (const message of thread.messages) message.text = "字".repeat(4096);
	for (const frame of [projectTelegramPanel(source), selected(source)]) {
		const measured = measureViewTree(frame.root, VIEW_LIMITS);
		assert.ok(measured.nodes <= VIEW_LIMITS.maxNodes);
		assert.ok(measured.depth <= VIEW_LIMITS.maxDepth);
		assert.ok(Buffer.byteLength(JSON.stringify(frame)) < VIEW_LIMITS.maxMessageBytes);
		for (const node of nodes(frame.root))
			if (node.type === "text") assert.ok(Buffer.byteLength(node.content) <= VIEW_LIMITS.maxStringBytes);
	}
});

test("Rich Message pages preserve all Unicode text inside negotiated SDK budgets", () => {
	const { source, inbox } = fixture(1, PANEL_MESSAGE_PAGE_SIZE);
	const bodies = inbox.threads[0].messages.map((_message, index) => `${index}:${"𠮷".repeat(32760)}`);
	inbox.threads[0].messages.forEach((message, index) => {
		message.text = bodies[index];
	});
	const seen: string[] = [];
	for (let messagePage = 0; messagePage < bodies.length; messagePage++) {
		const frame = projectTelegramPanel(source, {
			limits: VIEW_LIMITS,
			viewState: { threadPage: 0, messagePage, selectedThreadKey: inbox.threads[0].key },
		});
		assert.ok(Buffer.byteLength(JSON.stringify(frame)) < VIEW_LIMITS.maxMessageBytes);
		assert.ok(measureViewTree(frame.root, VIEW_LIMITS).nodes <= VIEW_LIMITS.maxNodes);
		seen.unshift(
			nodes(frame.root)
				.filter((node) => node.type === "text" && node.variant === "body")
				.map((node) => (node.type === "text" ? node.content : ""))
				.join(""),
		);
		for (const node of nodes(frame.root)) {
			if (node.type === "text") assert.ok(Buffer.byteLength(node.content) <= VIEW_LIMITS.maxStringBytes);
		}
		if (!frame.actionIds.includes(ACTION.earlier)) break;
	}
	assert.equal(seen.join(""), bodies.join(""));
});

test("A single message spans small frames without losing text or exceeding wire budgets", () => {
	const { source, inbox } = fixture(1, 1);
	for (const body of ["x".repeat(4096), '"\u0000\\'.repeat(1365)]) {
		inbox.threads[0].messages[0].text = body;
		const parts: string[] = [];
		for (let page = 0; page <= body.length; page++) {
			const frame = projectTelegramPanel(source, {
				limits: { ...VIEW_LIMITS, maxMessageBytes: 4096 },
				viewState: { selectedThreadKey: inbox.threads[0].key, threadPage: 0, messagePage: page },
			});
			assert.ok(
				Buffer.byteLength(
					JSON.stringify({
						v: "view/v1",
						id: "test-view",
						type: "update",
						payload: { root: frame.root, actions: frame.actions },
					}),
				) < 4096,
			);
			parts.unshift(
				nodes(frame.root)
					.filter((node) => node.type === "text" && node.variant === "body")
					.map((node) => (node.type === "text" ? node.content : ""))
					.join(""),
			);
			if (!frame.actionIds.includes(ACTION.earlier)) break;
		}
		assert.equal(parts.join(""), body);
	}
});

test("Thread pages respect negotiated option counts and UTF-8 string and frame limits", () => {
	const { source, inbox, records } = fixture(11, 1);
	for (const thread of inbox.threads) thread.messages[0].text = "汉".repeat(80);
	for (const record of records) record.threadName = "名".repeat(80);
	const keys: string[] = [];
	for (let page = 0; page < records.length; page++) {
		const frame = projectTelegramPanel(source, {
			limits: { ...VIEW_LIMITS, maxOptionItems: 10, maxStringBytes: 128, maxMessageBytes: 4096 },
			viewState: { threadPage: page, messagePage: 0 },
		});
		const items = list(frame.root)!.items;
		assert.ok(items.length <= 10);
		for (const item of items) {
			assert.ok(Buffer.byteLength(item.label) <= 128);
			assert.ok(Buffer.byteLength(item.description ?? "") <= 128);
		}
		assert.ok(Buffer.byteLength(JSON.stringify(frame)) < 4096);
		keys.push(...frame.threadKeys);
		if (!frame.actionIds.includes(ACTION.nextThreads)) break;
	}
	assert.equal(new Set(keys).size, records.length);
});

test("Projection does not serialize tokens, runtime errors, queue data or diagnostic paths", () => {
	const { source, status } = fixture();
	Object.assign(status, {
		botToken: "secret-token",
		diagnosticPath: "private-path",
		recentRuntimeEvents: [{ message: "secret-runtime-error" }],
	});
	for (const frame of [projectTelegramPanel(source), selected(source)]) {
		const encoded = JSON.stringify(frame);
		for (const secret of ["secret-token", "private-path", "secret-runtime-error"])
			assert.ok(!encoded.includes(secret));
	}
});

test("No desktop SDK means the terminal path is untouched", async () => {
	const { source } = fixture();
	const runtime = createTelegramPanelRuntime({
		source,
		sdk: null,
		actions: { configure: () => assert.fail(), setDraftPreviewsEnabled: async () => assert.fail() },
	});
	assert.equal(await runtime.open(), false);
	runtime.refresh();
	runtime.close();
	runtime.dispose();
});

test("The panel opens one stable slot and publishes the first frame immediately", async (t) => {
	const f = runtimeFixture();
	t.after(() => f.runtime.dispose());
	assert.equal(await f.runtime.open(), true);
	assert.equal(await f.runtime.open(), true);
	await until(() => f.sessions[0].updates.length > 0);
	assert.equal(f.opens.length, 1);
	assert.equal(f.opens[0].panelId, TELEGRAM_PANEL_ID);
	assert.equal(f.opens[0].title, "Telegram");
	assert.ok(list(lastRoot(f.host)));
});

test("Selecting a thread, receiving a poll frame and returning keep navigation coherent", async (t) => {
	const f = runtimeFixture();
	t.after(() => f.runtime.dispose());
	await f.runtime.open();
	f.sessions[0].emit({ type: "change", nodeId: TELEGRAM_THREAD_LIST_ID, value: f.inbox.threads[0].key });
	await until(() => text(lastRoot(f.host)).includes("thread 1 message 3"));
	assert.equal(list(lastRoot(f.host)), undefined);
	f.runtime.refresh();
	await delay(20);
	assert.equal(list(lastRoot(f.host)), undefined);
	f.sessions[0].emit({ type: "action", actionId: ACTION.back });
	await until(() => list(lastRoot(f.host)) !== undefined);
});

test("Forged thread selections and unadvertised page actions have no effect", async (t) => {
	const f = runtimeFixture();
	t.after(() => f.runtime.dispose());
	await f.runtime.open();
	f.sessions[0].emit({ type: "change", nodeId: TELEGRAM_THREAD_LIST_ID, value: "other-profile-thread" });
	f.sessions[0].emit({ type: "change", nodeId: "other-list", value: f.inbox.threads[0].key });
	f.sessions[0].emit({ type: "action", actionId: ACTION.earlier });
	await delay(25);
	assert.ok(list(lastRoot(f.host)));
	assert.equal(f.configured.length, 0);
});

test("Native earlier/newer and thread-page buttons navigate the rendered windows", async (t) => {
	const f = runtimeFixture(PANEL_THREAD_PAGE_SIZE + 2, PANEL_MESSAGE_PAGE_SIZE + 1);
	t.after(() => f.runtime.dispose());
	await f.runtime.open();
	f.sessions[0].emit({ type: "action", actionId: ACTION.nextThreads });
	await until(() => list(lastRoot(f.host))?.items.length === 2);
	f.sessions[0].emit({ type: "action", actionId: ACTION.previousThreads });
	await until(() => list(lastRoot(f.host))?.items.length === PANEL_THREAD_PAGE_SIZE);
	f.sessions[0].emit({ type: "change", nodeId: TELEGRAM_THREAD_LIST_ID, value: f.inbox.threads[0].key });
	await until(() => list(lastRoot(f.host)) === undefined);
	f.sessions[0].emit({ type: "action", actionId: ACTION.earlier });
	await until(() => text(lastRoot(f.host)).includes("thread 1 message 1\n"));
	f.sessions[0].emit({ type: "action", actionId: ACTION.later });
	await until(() => text(lastRoot(f.host)).includes("thread 1 message 11\n"));
});

test("Shrinking the thread list clamps navigation before the next page action", async (t) => {
	const f = runtimeFixture(PANEL_THREAD_PAGE_SIZE * 2 + 1);
	t.after(() => f.runtime.dispose());
	await f.runtime.open();
	f.sessions[0].emit({ type: "action", actionId: ACTION.nextThreads });
	await until(() => text(lastRoot(f.host)).includes("2 / 3"));
	f.sessions[0].emit({ type: "action", actionId: ACTION.nextThreads });
	await until(() => text(lastRoot(f.host)).includes("3 / 3"));
	f.inbox.threads.splice(PANEL_THREAD_PAGE_SIZE + 1);
	f.records.splice(PANEL_THREAD_PAGE_SIZE + 1);
	f.runtime.refresh();
	await until(() => text(lastRoot(f.host)).includes("2 / 2"));
	f.sessions[0].emit({ type: "action", actionId: ACTION.previousThreads });
	await until(() => text(lastRoot(f.host)).includes("1 / 2"));
	assert.equal(list(lastRoot(f.host))?.items.length, PANEL_THREAD_PAGE_SIZE);
});

test("Evicting a selected conversation resets its message page before new messages arrive", async (t) => {
	const f = runtimeFixture(1, PANEL_MESSAGE_PAGE_SIZE * 2 + 1);
	t.after(() => f.runtime.dispose());
	await f.runtime.open();
	f.sessions[0].emit({ type: "change", nodeId: TELEGRAM_THREAD_LIST_ID, value: f.inbox.threads[0].key });
	await until(() => list(lastRoot(f.host)) === undefined);
	f.sessions[0].emit({ type: "action", actionId: ACTION.earlier });
	await until(() => text(lastRoot(f.host)).includes("thread 1 message 11\n"));
	f.sessions[0].emit({ type: "action", actionId: ACTION.earlier });
	await until(() => text(lastRoot(f.host)).includes("thread 1 message 1\n"));
	const messages = f.inbox.threads[0].messages;
	f.inbox.threads[0].messages = [];
	f.runtime.refresh();
	await until(() => text(lastRoot(f.host)).includes("暂无收到的用户消息"));
	f.inbox.threads[0].messages = messages.slice(-PANEL_MESSAGE_PAGE_SIZE - 1);
	f.runtime.refresh();
	await until(() => nodes(lastRoot(f.host)).some((node) => node.type === "card"));
	assert.equal(nodes(lastRoot(f.host)).filter((node) => node.type === "card").length, PANEL_MESSAGE_PAGE_SIZE);
	assert.ok(text(lastRoot(f.host)).includes("thread 1 message 21"));
});

test("Profile changes reset selected conversation and pagination", async (t) => {
	const f = runtimeFixture();
	t.after(() => f.runtime.dispose());
	await f.runtime.open();
	f.sessions[0].emit({ type: "change", nodeId: TELEGRAM_THREAD_LIST_ID, value: f.inbox.threads[0].key });
	await until(() => list(lastRoot(f.host)) === undefined);
	f.inbox.scopeKey = "different-bot";
	f.runtime.refresh();
	await until(() => list(lastRoot(f.host)) !== undefined);
});

test("Rich Draft settings persist explicit values, preserve navigation and reject hidden or stale changes", async (t) => {
	const f = runtimeFixture();
	t.after(() => f.runtime.dispose());
	await f.runtime.open();
	await until(() => f.sessions[0].updates.length > 0);
	const emit = (value: unknown) => f.sessions[0].emit({ type: "change", nodeId: TELEGRAM_DRAFT_PREVIEWS_ID, value });
	emit(true);
	await delay(20);
	assert.equal(f.settings.draftPreviews, false);
	f.sessions[0].emit({ type: "change", nodeId: TELEGRAM_THREAD_LIST_ID, value: f.inbox.threads[0].key });
	await until(() => text(lastRoot(f.host)).includes("thread 1 message 1"));
	f.sessions[0].emit({ type: "action", actionId: ACTION.settings });
	await until(() => nodes(lastRoot(f.host)).some((node) => node.type === "checkbox"));
	const checkbox = () => nodes(lastRoot(f.host)).find((node) => node.type === "checkbox");
	assert.equal(checkbox()?.checked, false);
	emit(true);
	await until(() => checkbox()?.checked === true);
	assert.equal(f.settings.draftPreviews, true);
	emit("false");
	await delay(20);
	assert.equal(f.settings.draftPreviews, true);
	emit(false);
	await until(() => checkbox()?.checked === false);
	assert.equal(f.settings.draftPreviews, false);
	f.sessions[0].emit({ type: "action", actionId: ACTION.closeSettings });
	await until(() => text(lastRoot(f.host)).includes("thread 1 message 1"));
	f.runtime.close();
	await f.runtime.open();
	emit(true);
	await delay(20);
	assert.equal(f.settings.draftPreviews, false);
});

test("Settings resolves the current live context and never replays against a missing context", async (t) => {
	const f = runtimeFixture();
	t.after(() => f.runtime.dispose());
	await f.runtime.open();
	f.setContext({ session: "replacement" });
	f.sessions[0].emit({ type: "action", actionId: ACTION.settings });
	await until(() => text(lastRoot(f.host)).includes("Telegram 设置"));
	f.sessions[0].emit({ type: "action", actionId: ACTION.configure });
	await until(() => f.configured.length === 1);
	assert.deepEqual(f.configured, [{ session: "replacement" }]);
	f.setContext(undefined);
	f.sessions[0].emit({ type: "action", actionId: ACTION.configure });
	await until(() => f.errors.length === 1);
	assert.equal(f.configured.length, 1);
});

test("Closing or dismissing a panel stops frames and preserves transport isolation", async () => {
	const f = runtimeFixture();
	await f.runtime.open();
	await until(() => f.sessions[0].updates.length > 0);
	f.sessions[0].resolveClosed({ reason: "dismissed" });
	await until(() => !f.runtime.isOpen);
	const count = f.sessions[0].updates.length;
	f.runtime.refresh();
	await delay(20);
	assert.equal(f.sessions[0].updates.length, count);
	assert.equal(f.sessions[0].closed, false);
	assert.equal(f.configured.length, 0);
	assert.equal(await f.runtime.open(), true);
	await until(() => f.sessions[1].updates.length > 0);
	f.runtime.dispose();
	assert.equal(f.sessions[1].closed, true);
	assert.equal(f.host.disposals, 1);
});

test("Stale view events cannot act on a replacement panel", async (t) => {
	const f = runtimeFixture();
	t.after(() => f.runtime.dispose());
	await f.runtime.open();
	f.runtime.close();
	await f.runtime.open();
	f.sessions[0].emit({ type: "action", actionId: ACTION.configure });
	f.sessions[0].emit({ type: "change", nodeId: TELEGRAM_THREAD_LIST_ID, value: f.inbox.threads[0].key });
	f.sessions[0].emit({ type: "error", error: { code: "limit", message: "stale host error" } });
	await delay(20);
	assert.equal(f.configured.length, 0);
	assert.equal(f.errors.length, 0);
	assert.ok(list(lastRoot(f.host, 1)));
});

test("Reopening while an invalidated open is pending creates a fresh panel", async (t) => {
	const f = runtimeFixture();
	t.after(() => f.runtime.dispose());
	const openPanel = f.host.sdk.openPanel;
	let release: (() => void) | undefined;
	let delayFirstOpen = true;
	f.host.sdk.openPanel = async (...args) => {
		if (delayFirstOpen) {
			delayFirstOpen = false;
			await new Promise<void>((resolve) => {
				release = resolve;
			});
		}
		return openPanel(...args);
	};
	const first = f.runtime.open();
	await until(() => release !== undefined);
	f.runtime.close();
	const reopened = f.runtime.open();
	release!();
	assert.equal(await first, false);
	assert.equal(await reopened, true);
	assert.equal(f.opens.length, 2);
	assert.equal(f.sessions[0].closed, true);
	assert.equal(f.runtime.isOpen, true);
});

test("Disposing during an asynchronous open closes its late view", async () => {
	const { source } = fixture();
	let resolve!: (session: TelegramPanelSession) => void;
	let closed = false;
	const sdk: TelegramPanelSdk = {
		connect: () => ({}),
		openPanel: () =>
			new Promise((done) => {
				resolve = done;
			}),
	};
	const runtime = createTelegramPanelRuntime({
		source,
		sdk,
		actions: { configure: () => undefined, setDraftPreviewsEnabled: async () => undefined },
	});
	const opening = runtime.open();
	await until(() => resolve !== undefined);
	runtime.dispose();
	resolve({
		update: () => assert.fail(),
		close: () => {
			closed = true;
		},
		closed: new Promise(() => undefined),
		createFrameScheduler: createViewFrameScheduler,
	});
	assert.equal(await opening, false);
	assert.equal(closed, true);
	assert.equal(runtime.isOpen, false);
});

test("Open failures are recorded and remain soft failures", async () => {
	const f = runtimeFixture();
	f.host.sdk.openPanel = async () => {
		throw new Error("host refused");
	};
	assert.equal(await f.runtime.open(), false);
	assert.equal(f.errors.length, 1);
	f.runtime.dispose();
});

test("The real SDK scheduler coalesces a burst of refreshes", async (t) => {
	const { source } = fixture();
	const host = fakeSdk();
	const runtime = createTelegramPanelRuntime({
		source,
		sdk: host.sdk,
		pollIntervalMs: 0,
		frameIntervalMs: 250,
		actions: { configure: () => undefined, setDraftPreviewsEnabled: async () => undefined },
	});
	t.after(() => runtime.dispose());
	await runtime.open();
	await until(() => host.sessions[0].updates.length === 1);
	for (let i = 0; i < 20; i++) runtime.refresh();
	await delay(60);
	assert.equal(host.sessions[0].updates.length, 1);
});

test("Layout events update previews while invalid widths are ignored", async (t) => {
	const f = runtimeFixture(1, 1);
	f.inbox.threads[0].messages[0].text = "宽".repeat(400);
	t.after(() => f.runtime.dispose());
	await f.runtime.open();
	await until(() => f.sessions[0].updates.length > 0);
	const narrow = list(lastRoot(f.host))!.items[0].description!.length;
	f.sessions[0].emit({ type: "layout", width: 600 });
	await until(() => list(lastRoot(f.host))!.items[0].description!.length > narrow);
	f.sessions[0].emit({ type: "layout", width: Number.NaN });
	f.sessions[0].emit({ type: "layout", width: -1 });
	await delay(20);
	assert.equal(list(lastRoot(f.host))!.items[0].description!.length, 160);
});
