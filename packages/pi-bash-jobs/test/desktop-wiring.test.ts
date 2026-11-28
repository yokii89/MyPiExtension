import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CONTRIBUTION_ICON_NAMES } from "@pidesk/view-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JobRegistry } from "../core/jobs.ts";
import bashJobsExtension from "../index.ts";
import { createRingBuffer } from "../infra/ring.ts";
import { buildSnapshot, loadSnapshot, saveSnapshot } from "../state/persist.ts";
import type { JobRecord } from "../types.ts";

const desktop = vi.hoisted(() => ({
	instances: [] as {
		registry: JobRegistry;
		start: ReturnType<typeof vi.fn>;
		stop: ReturnType<typeof vi.fn>;
		observed: JobRecord[][];
	}[],
}));
vi.mock("../desktop/panel.ts", () => ({
	BashDesktopPanel: class {
		constructor(registry: JobRegistry) {
			const observed: JobRecord[][] = [];
			const instance = {
				registry,
				observed,
				start: vi.fn(() => {
					observed.push(registry.list().map((job) => job.snapshot()));
				}),
				stop: vi.fn(),
			};
			desktop.instances.push(instance);
			Object.assign(this, instance);
		}
	},
}));

const dirs: string[] = [];
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	desktop.instances.length = 0;
});

function wiring() {
	const dir = mkdtempSync(join(tmpdir(), "pibash-desktop-wiring-"));
	dirs.push(dir);
	process.env.PI_CODING_AGENT_DIR = dir;
	const handlers = new Map<string, ((event: unknown, ctx: ExtensionContext) => void)[]>();
	const pi = {
		on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => void) => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
			return () => {};
		},
		registerTool: vi.fn(),
		registerCommand: vi.fn(),
		sendMessage: vi.fn(),
	} as unknown as ExtensionAPI;
	const ctx = {
		sessionManager: { getSessionId: () => "desktop-test" },
		ui: { notify: vi.fn() },
		isIdle: () => true,
	} as unknown as ExtensionContext;
	bashJobsExtension(pi);
	const emit = (event: string) => {
		for (const handler of handlers.get(event) ?? []) handler({}, ctx);
	};
	return { ctx, emit, panel: desktop.instances[0] };
}

describe("PiBash extension wiring and discovery", () => {
	it("starts independently after each restore-handler return and stops on shutdown", () => {
		const h = wiring();
		expect(h.panel.start).not.toHaveBeenCalled();
		h.emit("session_start"); // No snapshot: restore returns early.
		expect(h.panel.start).toHaveBeenCalledExactlyOnceWith(h.ctx);
		h.panel.registry.create({
			command: "server",
			mode: "detach",
			reason: "explicit",
			ring: createRingBuffer({ maxBytes: 1000, maxLines: 10 }),
			kill: vi.fn(),
		});
		h.emit("session_start"); // A live registry: restore returns before loading anything.
		expect(h.panel.start).toHaveBeenCalledTimes(2);
		expect(h.panel.observed[1][0].status).toBe("running");
		h.emit("session_shutdown");
		expect(h.panel.stop).toHaveBeenCalledTimes(1);
	});

	it("persists a delayed background promotion before the next debounce or shutdown", () => {
		vi.useFakeTimers();
		const h = wiring();
		try {
			h.emit("session_start");
			const job = h.panel.registry.create({
				command: "long-running build",
				mode: "long",
				reason: "classified",
				ring: createRingBuffer({ maxBytes: 1000, maxLines: 10 }),
				kill: vi.fn(),
			});

			// The create-time debounce writes while this long call is still foreground.
			vi.advanceTimersByTime(500);
			expect(loadSnapshot("desktop-test", { env: process.env })[0]?.record.detached).toBe(false);

			job.markDetached();
			expect(loadSnapshot("desktop-test", { env: process.env })[0]?.record.detached).toBe(true);
		} finally {
			h.emit("session_shutdown");
			vi.useRealTimers();
		}
	});

	it("opens only after the original handler restores the saved records", () => {
		const h = wiring();
		const record: JobRecord = {
			id: "J-7",
			command: "old-server",
			mode: "detach",
			status: "running",
			reason: "explicit",
			startedAt: Date.now(),
			lastOutputAt: Date.now(),
			detached: true,
			outputBytes: 4,
			outputLines: 1,
		};
		saveSnapshot(buildSnapshot("desktop-test", [{ record, tail: "ready" }], Date.now()));
		h.emit("session_start");
		expect(h.panel.observed[0][0]).toMatchObject({ id: "J-7", status: "orphaned" });
		h.emit("session_shutdown");
	});

	it("exposes identical discovery contributions for package and monorepo entrypoint installs", () => {
		const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
		const sidecar = JSON.parse(readFileSync(new URL("../index.pidesk.json", import.meta.url), "utf8"));
		expect(sidecar.contributes).toEqual(manifest.pidesk.contributes);
		expect(sidecar.contributes.panels).toEqual([
			{
				id: "bash-jobs",
				title: "PiBash",
				description: "Bash 后台作业、实时输出片段与停止控制",
				icon: "terminal-window",
				activation: "onSessionView",
			},
		]);
		expect(CONTRIBUTION_ICON_NAMES).toContain(sidecar.contributes.panels[0].icon);
		expect(manifest.dependencies["@pidesk/view-sdk"]).toBe("file:../../vendor/pidesk-view-sdk-0.7.0.tgz");
		expect(manifest.bundleDependencies).toContain("@pidesk/view-sdk");
	});
});
