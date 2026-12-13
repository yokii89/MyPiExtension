/**
 * Production desktop adapter contract tests over a local socket or Windows pipe.
 * Zones: telegram, desktop, SDK boundary
 * Exercises SDK loading, contribution identity, events, frames and teardown.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { VIEW_LIMITS, VIEW_PROTOCOL_VERSION, type ViewNode } from "@pidesk/view-sdk";
import { createTelegramInboxRuntime } from "../lib/desktop-inbox.ts";
import { createTelegramPanelRuntime } from "../lib/desktop-panel.ts";
import { createTelegramPanelSdk } from "../lib/desktop-panel-sdk.ts";
import { TELEGRAM_PANEL_ACTIONS, TELEGRAM_PANEL_ID, TELEGRAM_THREAD_LIST_ID } from "../lib/desktop-view.ts";

interface Frame {
	id: string;
	type: string;
	payload: {
		root?: ViewNode;
		actions?: unknown[];
		placement?: string;
		placementHint?: { panelId?: string; panelCloseButton?: boolean };
		contributionKey?: string;
	};
}

async function until(check: () => boolean): Promise<void> {
	const deadline = Date.now() + 2000;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("SDK frame did not arrive");
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

test("Production adapter preserves native navigation and settings over real View SDK IPC", async (t) => {
	const endpoint =
		process.platform === "win32"
			? `\\\\.\\pipe\\telegram-view-test-${randomUUID()}`
			: join(tmpdir(), `tg-view-${randomUUID()}.sock`);
	const saved = new Map<string, string | undefined>();
	for (const prefix of ["PIDESK_VIEW_", "PI_VIEW_"]) {
		for (const key of ["ENDPOINT", "TOKEN", "SESSION", "ROLE", "RENDEZVOUS", "PROTOCOL", "CONTRIBUTION_KEYS"]) {
			const name = `${prefix}${key}`;
			saved.set(name, process.env[name]);
			delete process.env[name];
		}
	}
	Object.assign(process.env, {
		PIDESK_VIEW_ENDPOINT: endpoint,
		PIDESK_VIEW_TOKEN: "test-view-token",
		PIDESK_VIEW_SESSION: "desktop-test-session",
		PIDESK_VIEW_ROLE: "session",
		PIDESK_VIEW_CONTRIBUTION_KEYS: JSON.stringify({ [TELEGRAM_PANEL_ID]: "ck:telegram-test" }),
	});
	const negotiatedLimits = { ...VIEW_LIMITS, maxStringBytes: 512 };
	const frames: Frame[] = [];
	const sockets: Socket[] = [];
	const server = createServer((socket) => {
		sockets.push(socket);
		socket.setEncoding("utf8");
		let buffer = "";
		let authenticated = false;
		socket.on("error", () => undefined);
		socket.on("data", (chunk) => {
			buffer += chunk;
			let end = buffer.indexOf("\n");
			while (end >= 0) {
				const frame = JSON.parse(buffer.slice(0, end));
				buffer = buffer.slice(end + 1);
				if (!authenticated) {
					authenticated = true;
					socket.write(
						`${JSON.stringify({
							v: VIEW_PROTOCOL_VERSION,
							id: "",
							type: "hello",
							payload: {
								protocol: VIEW_PROTOCOL_VERSION,
								placements: ["panel"],
								limits: negotiatedLimits,
								capabilities: [],
							},
						})}\n`,
					);
				} else {
					frames.push(frame);
					if (frame.type === "open")
						socket.write(
							`${JSON.stringify({
								v: VIEW_PROTOCOL_VERSION,
								id: frame.id,
								type: "opened",
								payload: { placement: "panel", panelId: TELEGRAM_PANEL_ID },
							})}\n`,
						);
				}
				end = buffer.indexOf("\n");
			}
		});
	});
	const inbox = createTelegramInboxRuntime({
		getConfig: () => ({ allowedUserId: 7, botId: 101 }),
		getActiveProfileName: () => undefined,
	});
	const body = `Full message body ${"𠮷".repeat(500)}`;
	inbox.observeUpdate({
		message: {
			message_id: 1,
			chat: { id: 7, type: "private" },
			from: { id: 7, is_bot: false },
			text: body,
			date: 100,
		},
	});
	const configured: string[] = [];
	const errors: Array<{ category: string; message: string; details?: Record<string, unknown> }> = [];
	const runtime = createTelegramPanelRuntime({
		sdk: createTelegramPanelSdk(),
		source: {
			areDraftPreviewsEnabled: () => false,
			getInbox: inbox.getSnapshot,
			listThreads: () => [],
			getStatusState: () => ({
				hasBotToken: true,
				pollingActive: true,
				pendingDispatch: false,
				compactionInProgress: false,
				activeToolExecutions: 0,
				pendingModelSwitch: false,
				queuedItems: [],
				recentRuntimeEvents: [],
			}),
		},
		actions: {
			setDraftPreviewsEnabled: async () => undefined,
			configure: (ctx: string) => {
				configured.push(ctx);
			},
		},
		getSessionContext: () => "live-context",
		recordRuntimeEvent: (category, error, details) => {
			errors.push({ category, message: error instanceof Error ? error.message : String(error), details });
		},
		pollIntervalMs: 0,
	});
	t.after(async () => {
		runtime.dispose();
		for (const socket of sockets) socket.destroy();
		if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(endpoint, resolve);
	});
	assert.equal(await runtime.open(), true);
	await until(() => frames.some((frame) => frame.type === "update" && frame.payload.root));
	const opened = frames.find((frame) => frame.type === "open")!;
	assert.equal(opened.payload.placement, "panel");
	assert.equal(opened.payload.placementHint?.panelId, TELEGRAM_PANEL_ID);
	assert.equal(opened.payload.contributionKey, "ck:telegram-test");
	assert.deepEqual(opened.payload.actions, []);
	assert.ok(
		frames.some(
			(frame) =>
				frame.id === opened.id &&
				frame.type === "update" &&
				frame.payload.placementHint?.panelId === TELEGRAM_PANEL_ID &&
				frame.payload.placementHint.panelCloseButton === false,
		),
	);
	const openingRoot = opened.payload.root;
	assert.ok(openingRoot?.type === "column");
	const heading = openingRoot.children[0];
	assert.ok(heading.type === "row");
	assert.deepEqual(heading.children[1], {
		type: "button",
		id: TELEGRAM_PANEL_ACTIONS.settings,
		label: "设置",
		variant: "ghost",
		icon: "settings",
		iconOnly: true,
	});
	const send = (type: string, payload: unknown) =>
		sockets[0].write(`${JSON.stringify({ v: VIEW_PROTOCOL_VERSION, id: opened.id, type, payload })}\n`);
	send("error", { code: "limit", message: "host rejected update" });
	await until(() => errors.length === 1);
	assert.deepEqual(errors, [
		{
			category: "desktop-panel",
			message: "host rejected update",
			details: { phase: "host", code: "limit" },
		},
	]);
	send("event", { type: "change", nodeId: TELEGRAM_THREAD_LIST_ID, value: "7:private" });
	await until(() => JSON.stringify(frames.at(-1)?.payload.root).includes('"type":"card"'));
	assert.ok(JSON.stringify(frames.at(-1)?.payload.root).includes("Full message body"));
	const root = frames.at(-1)!.payload.root!;
	const children = "children" in root ? root.children : [];
	const card = children.find((node) => node.type === "card");
	assert.ok(card?.type === "card");
	const parts = card.children.filter((node) => node.type === "text" && node.variant === "body");
	assert.equal(parts.map((node) => (node.type === "text" ? node.content : "")).join(""), body);
	for (const node of parts)
		if (node.type === "text") assert.ok(Buffer.byteLength(node.content) <= negotiatedLimits.maxStringBytes);
	send("event", { type: "action", actionId: TELEGRAM_PANEL_ACTIONS.settings });
	await until(() => JSON.stringify(frames.at(-1)?.payload.root).includes('"type":"checkbox"'));
	send("event", { type: "action", actionId: TELEGRAM_PANEL_ACTIONS.configure });
	await until(() => configured.length === 1);
	assert.deepEqual(configured, ["live-context"]);
	assert.equal(runtime.isOpen, true);
	send("event", { type: "action", actionId: TELEGRAM_PANEL_ACTIONS.closeSettings });
	await until(() => JSON.stringify(frames.at(-1)?.payload.root).includes('"type":"card"'));
	send("event", { type: "action", actionId: TELEGRAM_PANEL_ACTIONS.back });
	await until(() => JSON.stringify(frames.at(-1)?.payload.root).includes('"type":"list"'));
	send("closed", { reason: "dismissed" });
	await until(() => !runtime.isOpen);
	assert.equal(await runtime.open(), true);
	await until(() => frames.filter((frame) => frame.type === "open").length === 2);
	const reopened = frames.filter((frame) => frame.type === "open")[1];
	assert.equal(reopened.payload.placementHint?.panelId, TELEGRAM_PANEL_ID);
	await until(() =>
		frames.some((frame) => frame.id === reopened.id && frame.payload.placementHint?.panelCloseButton === false),
	);
});
