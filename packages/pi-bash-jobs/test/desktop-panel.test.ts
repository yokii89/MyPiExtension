import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	createViewFrameScheduler,
	type DesktopViewClient,
	type LiveViewSession,
	type OpenPanelOptions,
	type SlotSupervisor,
	superviseSlot,
	VIEW_LIMITS,
	type ViewBashWorkspaceNode,
	type ViewClosedPayload,
	type ViewSessionEvent,
} from "@pidesk/view-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJobRegistry, type Job } from "../core/jobs.ts";
import { BashDesktopPanel, type BashDesktopPorts } from "../desktop/panel.ts";
import { BASH_WORKSPACE_ID, stopActionId } from "../desktop/projection.ts";
import { createRingBuffer } from "../infra/ring.ts";

type Context = Pick<ExtensionContext, "sessionManager">;
interface Opened {
	session: LiveViewSession;
	options: OpenPanelOptions;
	update: ReturnType<typeof vi.fn>;
	end: (payload?: ViewClosedPayload) => void;
	emit: (event: ViewSessionEvent) => void;
}

const panels: BashDesktopPanel[] = [];
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
	for (const panel of panels.splice(0)) panel.stop();
	vi.useRealTimers();
});

function harness(
	options: {
		count?: number;
		supported?: boolean;
		role?: "session" | "worker";
		noHost?: boolean;
		detached?: boolean;
	} = {},
) {
	let sessionId = "root-a";
	let clock = 0;
	const ctx = { sessionManager: { getSessionId: () => sessionId } } as Context;
	const registry = createJobRegistry({ now: () => clock++ });
	const killers = Array.from({ length: options.count ?? 1 }, () => vi.fn());
	const jobs = killers.map((kill, i) => {
		const job = registry.create({
			command: `command ${i}`,
			mode: "detach",
			reason: "explicit",
			kill,
			ring: createRingBuffer({ maxBytes: 65536, maxLines: 1000 }),
		});
		if (options.detached !== false) job.markDetached();
		return job;
	});
	const jobKills = vi.spyOn(registry, "kill");
	let registryListeners = 0;
	let ringListeners = 0;
	const subscribe = registry.onEvent.bind(registry);
	vi.spyOn(registry, "onEvent").mockImplementation((listener) => {
		registryListeners++;
		const unsubscribe = subscribe(listener);
		return () => {
			registryListeners--;
			unsubscribe();
		};
	});
	const watchRing = (job: Job) => {
		const onCommit = job.ring.onCommit.bind(job.ring);
		vi.spyOn(job.ring, "onCommit").mockImplementation((listener) => {
			ringListeners++;
			const unsubscribe = onCommit(listener);
			return () => {
				ringListeners--;
				unsubscribe();
			};
		});
	};
	jobs.forEach(watchRing);
	const opened: Opened[] = [];
	const hello = { capabilities: ["panel", "view-bash-workspace"], limits: VIEW_LIMITS };
	const client = {
		env: { role: options.role ?? "session", sessionId: "host-runtime" },
		limits: VIEW_LIMITS,
		ensureConnected: vi.fn(async () => hello),
	} as unknown as DesktopViewClient;
	let supervisor: SlotSupervisor<LiveViewSession>;
	const ports: BashDesktopPorts = {
		acquire: vi.fn(() => (options.noHost ? null : client)),
		release: vi.fn(),
		contributionKey: vi.fn(() => "test:contribution"),
		supportsWorkspace: () => options.supported !== false,
		createFrames: createViewFrameScheduler,
		supervise: (configuration) => {
			supervisor = superviseSlot(configuration);
			return supervisor;
		},
		openPanel: vi.fn(async (_client, spec) => {
			let resolve!: (payload: ViewClosedPayload | null) => void;
			const update = vi.fn();
			const closed = new Promise<ViewClosedPayload | null>((done) => {
				resolve = done;
			});
			const session = {
				id: `view-${opened.length}`,
				closed,
				update,
				close: vi.fn(() => resolve({ reason: "user" })),
			} as unknown as LiveViewSession;
			opened.push({
				session,
				options: spec,
				update,
				end: (payload = { reason: "dispose" }) => resolve(payload),
				emit: (event) => spec.onEvent?.(event, session),
			});
			return { ok: true as const, session };
		}),
	};
	const panel = new BashDesktopPanel(registry, ports);
	panels.push(panel);
	return {
		ctx,
		registry,
		jobs,
		jobKills,
		killers,
		opened,
		client,
		ports,
		panel,
		start: async () => {
			panel.start(ctx);
			await vi.advanceTimersByTimeAsync(0);
		},
		switchSession: (id: string) => {
			sessionId = id;
		},
		listeners: () => ({ registry: registryListeners, rings: ringListeners }),
		get supervisor() {
			return supervisor!;
		},
	};
}

async function tick(ms = 250) {
	await vi.advanceTimersByTimeAsync(ms);
}
function latest(view: Opened): ViewBashWorkspaceNode {
	const root = view.update.mock.calls.at(-1)?.[0].root ?? view.options.root;
	expect(root.type).toBe("bash-workspace");
	return root as ViewBashWorkspaceNode;
}
function select(view: Opened, selectedId: string) {
	view.emit({ type: "change", nodeId: BASH_WORKSPACE_ID, value: { ...latest(view).value, selectedId } });
}

describe("PiBash desktop lifecycle with injected SDK ports", () => {
	it("allocates nothing at activation and opens only for a main session with both identities", async () => {
		const h = harness();
		expect(h.ports.acquire).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
		await h.start();
		expect(h.opened).toHaveLength(1);
		expect(h.opened[0].options).toMatchObject({
			panelId: "bash-jobs",
			title: "PiBash",
			contributionKey: "test:contribution",
		});
		expect(h.listeners()).toEqual({ registry: 1, rings: 1 });
		h.panel.stop();
		expect(h.listeners()).toEqual({ registry: 0, rings: 0 });
		expect(h.ports.release).toHaveBeenCalledTimes(1);
		expect(h.supervisor.snapshot.status).toBe("stopped");
		expect(vi.getTimerCount()).toBe(0);
		h.panel.stop();
		expect(h.ports.release).toHaveBeenCalledTimes(1);
		const worker = harness({ role: "worker" });
		await worker.start();
		expect(worker.opened).toHaveLength(0);
		expect(worker.ports.release).toHaveBeenCalledTimes(1);
		const noHost = harness({ noHost: true });
		await noHost.start();
		expect(noHost.opened).toHaveLength(0);
		expect(noHost.ports.release).not.toHaveBeenCalled();
		const noIdentity = harness();
		noIdentity.client.env.sessionId = undefined;
		await noIdentity.start();
		expect(noIdentity.opened).toHaveLength(0);
		expect(noIdentity.ports.release).toHaveBeenCalledTimes(1);
	});

	it("gives old Hosts only upgrade text, without registry listeners, sampling or stop controls", async () => {
		const h = harness({ supported: false });
		await h.start();
		const view = h.opened[0];
		expect(view.options.root).toMatchObject({ type: "text", content: expect.stringContaining("升级") });
		expect(view.options.actions).toEqual([]);
		expect(h.listeners()).toEqual({ registry: 0, rings: 0 });
		view.emit({ type: "action", actionId: stopActionId(h.jobs[0].id) });
		await tick(2000);
		expect(h.jobKills).not.toHaveBeenCalled();
		expect(view.update).toHaveBeenCalledTimes(1);
	});

	it("samples foreground promotion without exposing its output, subscription or stop action early", async () => {
		const h = harness({ detached: false });
		const job = h.jobs[0];
		job.mode = "long";
		job.ring.append("foreground output\n");
		await h.start();
		const view = h.opened[0];
		expect(view.options.root).toMatchObject({ jobs: [], counts: { total: 0 } });
		expect(view.options.actions).toEqual([]);
		expect(h.listeners()).toEqual({ registry: 1, rings: 0 });
		await tick();
		view.update.mockClear();
		job.ring.append("still foreground\n");
		await tick();
		expect(view.update).not.toHaveBeenCalled();
		select(view, job.id);
		view.emit({ type: "action", actionId: stopActionId(job.id) });
		expect(h.jobKills).not.toHaveBeenCalled();
		job.markDetached();
		await tick(1250);
		expect(latest(view).jobs).toMatchObject([{ id: job.id, mode: "long", detached: true }]);
		expect(latest(view).counts).toEqual({ total: 1, running: 1, ended: 0, orphaned: 0 });
		expect(latest(view).output).toContain("still foreground");
		expect(latest(view).stopActionId).toBe(stopActionId(job.id));
		expect(h.listeners()).toEqual({ registry: 1, rings: 1 });
		job.ring.append("background output\n");
		await tick();
		expect(latest(view).output).toContain("background output");
		expect(job.consumed).toBeUndefined();
	});

	it("keeps foreground failures hidden while retaining a detached job that fails before the first frame", async () => {
		const h = harness({ count: 2, detached: false });
		h.jobs[0].mode = "finish";
		h.jobs[1].markDetached();
		h.registry.settle(h.jobs[0].id, { exitCode: 1 });
		h.registry.settle(h.jobs[1].id, { exitCode: 1 });
		await h.start();
		const view = h.opened[0];
		expect(latest(view).jobs).toMatchObject([{ id: h.jobs[1].id, status: "exited", exitCode: 1 }]);
		expect(latest(view).counts).toEqual({ total: 1, running: 0, ended: 1, orphaned: 0 });
		expect(latest(view).stopActionId).toBeUndefined();
		expect(h.listeners()).toEqual({ registry: 1, rings: 1 });
		expect(h.registry.list()).toHaveLength(2);
	});

	it("coalesces committed lines to four frames/second and samples pending/detach/removal", async () => {
		const h = harness();
		await h.start();
		const view = h.opened[0];
		await tick();
		view.update.mockClear();
		for (let window = 0; window < 4; window++) {
			for (let line = 0; line < 100; line++) h.jobs[0].ring.append(`${window}:${line}\n`);
			await tick(250);
		}
		expect(view.update).toHaveBeenCalledTimes(4);
		expect(latest(view).cursor).toBe("400");
		h.jobs[0].ring.append("Password:");
		h.jobs[0].markDetached();
		await tick(1250);
		expect(latest(view).output).toContain("Password:");
		expect(latest(view).jobs[0].detached).toBe(true);
		expect(h.jobs[0].consumed).toBeUndefined();
		h.registry.settle(h.jobs[0].id, { exitCode: 0 });
		await tick();
		h.registry.remove(h.jobs[0].id);
		await tick(1250);
		expect(latest(view).jobs).toHaveLength(0);
		expect(h.listeners().rings).toBe(0);
	});

	it("coalesces rapid complete search values while invalidating the old stop action", async () => {
		const h = harness();
		await h.start();
		const view = h.opened[0];
		const value = latest(view).value;
		for (const query of ["c", "co", "command"]) {
			view.emit({ type: "change", nodeId: BASH_WORKSPACE_ID, value: { ...value, query } });
		}
		view.emit({ type: "action", actionId: stopActionId(h.jobs[0].id) });
		expect(h.jobKills).not.toHaveBeenCalled();
		await tick();
		expect(latest(view).value.query).toBe("command");
		expect(view.update).toHaveBeenCalledTimes(1);
	});

	it("reconnects through the SDK with clean listeners/timers and ignores the previous view", async () => {
		const h = harness();
		await h.start();
		await tick();
		const old = h.opened[0];
		const count = old.update.mock.calls.length;
		old.end({ reason: "dispose" });
		await tick(0);
		expect(h.opened).toHaveLength(2);
		expect(h.listeners()).toEqual({ registry: 1, rings: 1 });
		old.emit({ type: "action", actionId: stopActionId(h.jobs[0].id) });
		old.emit({ type: "change", nodeId: BASH_WORKSPACE_ID, value: { ...latest(old).value, query: "forged" } });
		h.jobs[0].ring.append("new connection\n");
		await tick();
		expect(old.update).toHaveBeenCalledTimes(count);
		expect(latest(h.opened[1]).output).toContain("new connection");
		expect(latest(h.opened[1]).value.query).toBe("");
		expect(h.jobKills).not.toHaveBeenCalled();
		h.panel.stop();
		expect(h.listeners()).toEqual({ registry: 0, rings: 0 });
		expect(h.ports.acquire).toHaveBeenCalledTimes(1);
		expect(h.ports.release).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("retains registry jobs on session replacement, closes the old slot and releases each client reference", async () => {
		const h = harness();
		await h.start();
		const old = h.opened[0];
		h.switchSession("root-b");
		await h.start();
		old.emit({ type: "action", actionId: stopActionId(h.jobs[0].id) });
		await tick(1250);
		expect(h.opened).toHaveLength(2);
		expect(h.registry.list()).toEqual(h.jobs);
		expect(h.jobs[0].status).toBe("running");
		expect(latest(h.opened[1]).jobs[0].id).toBe(h.jobs[0].id);
		expect(h.jobKills).not.toHaveBeenCalled();
		expect(old.session.close).toHaveBeenCalledTimes(1);
		expect(h.ports.acquire).toHaveBeenCalledTimes(2);
		expect(h.ports.release).toHaveBeenCalledTimes(1);
		expect(h.listeners()).toEqual({ registry: 1, rings: 1 });
	});

	it("fails closed if session identity changes before a lifecycle callback arrives", async () => {
		const h = harness();
		await h.start();
		const old = h.opened[0];
		h.switchSession("root-b");
		old.emit({ type: "action", actionId: stopActionId(h.jobs[0].id) });
		await tick(1250);
		expect(h.jobKills).not.toHaveBeenCalled();
		expect(old.update).not.toHaveBeenCalled();
		expect(h.listeners()).toEqual({ registry: 0, rings: 0 });
		expect(h.ports.release).toHaveBeenCalledTimes(1);
	});

	it("authorizes only IDs actually sent in open while registry changes await registration", async () => {
		const h = harness();
		let complete!: () => void;
		const open = h.ports.openPanel;
		h.ports.openPanel = async (client, spec) => {
			const result = await open(client, spec);
			return new Promise((resolve) => {
				complete = () => resolve(result);
			});
		};
		await h.start();
		const job = h.registry.create({
			command: "new arrival",
			mode: "detach",
			reason: "explicit",
			kill: vi.fn(),
			ring: createRingBuffer({ maxBytes: 1000, maxLines: 10 }),
		});
		job.markDetached();
		complete();
		await tick(0);
		const view = h.opened[0];
		select(view, job.id);
		view.emit({ type: "action", actionId: stopActionId(job.id) });
		expect(h.jobKills).not.toHaveBeenCalled();
		await tick();
		expect(latest(view).value.selectedId).toBe(h.jobs[0].id);
		expect(latest(view).jobs.map((item) => item.id)).toContain(job.id);
	});

	it("closes a late open after shutdown and never attaches resources to it", async () => {
		const h = harness();
		let complete!: () => void;
		const open = h.ports.openPanel;
		h.ports.openPanel = async (client, spec) => {
			const result = await open(client, spec);
			return new Promise((resolve) => {
				complete = () => resolve(result);
			});
		};
		await h.start();
		h.panel.stop();
		complete();
		await tick(0);
		expect(h.opened[0].session.close).toHaveBeenCalled();
		expect(h.listeners()).toEqual({ registry: 0, rings: 0 });
		expect(h.opened[0].update).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe("confirmed PiBash stop actions", () => {
	it("attributes stops to the user, deduplicates pending events, and waits for actual exit", async () => {
		const h = harness();
		await h.start();
		const job = h.jobs[0];
		const view = h.opened[0];
		view.emit({ type: "action", actionId: stopActionId(job.id) });
		view.emit({ type: "action", actionId: stopActionId(job.id) });
		expect(h.jobKills).toHaveBeenCalledExactlyOnceWith(job.id, "user");
		expect(h.killers[0]).toHaveBeenCalledExactlyOnceWith("user");
		expect(job.status).toBe("running");
		await tick();
		expect(latest(view).stoppingJobId).toBe(job.id);
		expect(latest(view).jobs[0].status).toBe("running");
		expect(view.update.mock.calls.at(-1)?.[0].actions[0]).toMatchObject({
			id: stopActionId(job.id),
			kind: "event",
			disabled: true,
		});
		h.registry.settle(job.id, { exitCode: null, killedBy: "user" });
		await tick();
		expect(latest(view).jobs[0]).toMatchObject({ status: "killed", killedBy: "user" });
		expect(latest(view).stoppingJobId).toBeUndefined();
		expect(latest(view).stopActionId).toBeUndefined();
		expect(latest(view).notice).toContain("已观察到进程退出");
		expect(job.consumed).toBeUndefined();
		view.emit({ type: "action", actionId: stopActionId(job.id) });
		expect(h.jobKills).toHaveBeenCalledTimes(1);
	});

	it("shows exceptions and the bounded timeout without inventing a stopped state", async () => {
		const h = harness();
		await h.start();
		const view = h.opened[0];
		h.killers[0].mockImplementationOnce(() => {
			throw new Error("tree kill denied");
		});
		view.emit({ type: "action", actionId: stopActionId(h.jobs[0].id) });
		await tick();
		expect(latest(view).notice).toContain("tree kill denied");
		expect(latest(view).jobs[0].status).toBe("running");
		expect(latest(view).stoppingJobId).toBeUndefined();
		view.emit({ type: "action", actionId: stopActionId(h.jobs[0].id) });
		await tick(5250);
		expect(latest(view).notice).toContain("5 秒内未观察到退出");
		expect(latest(view).jobs[0].status).toBe("running");
		expect(latest(view).stoppingJobId).toBeUndefined();
	});

	it("rejects malformed changes, invisible IDs, non-selected jobs, stale pages and orphaned/settled jobs", async () => {
		const h = harness({ count: 45 });
		await h.start();
		const view = h.opened[0];
		const first = latest(view);
		for (const value of [
			{ ...first.value, selectedId: h.jobs[0].id },
			{ ...first.value, page: 99 },
			{ ...first.value, filter: "invalid" },
			{ ...first.value, query: null },
			{ ...first.value, selectedId: h.jobs[43].id, extra: true },
		])
			view.emit({ type: "change", nodeId: BASH_WORKSPACE_ID, value });
		view.emit({ type: "action", actionId: stopActionId(h.jobs[0].id) });
		view.emit({ type: "action", actionId: stopActionId(h.jobs[43].id) });
		select(view, h.jobs[43].id);
		view.emit({ type: "action", actionId: stopActionId(h.jobs[44].id) });
		view.emit({ type: "action", actionId: stopActionId(h.jobs[43].id) }); // not yet advertised
		expect(h.jobKills).not.toHaveBeenCalled();
		await tick();
		view.emit({ type: "change", nodeId: BASH_WORKSPACE_ID, value: { ...latest(view).value, page: 1 } });
		view.emit({ type: "action", actionId: stopActionId(h.jobs[43].id) });
		await tick();
		expect(latest(view).value.selectedId).toBe(h.jobs[4].id);
		view.emit({ type: "action", actionId: stopActionId(h.jobs[43].id) });
		h.registry.settle(h.jobs[4].id, { exitCode: 0 });
		view.emit({ type: "action", actionId: stopActionId(h.jobs[4].id) });
		expect(h.jobKills).not.toHaveBeenCalled();
		await tick();
		h.registry.restore([
			{
				record: { ...h.jobs[0].snapshot(), id: "J-99", status: "running" },
				ring: createRingBuffer({ maxBytes: 100, maxLines: 5 }),
			},
		]);
		view.emit({
			type: "change",
			nodeId: BASH_WORKSPACE_ID,
			value: { ...latest(view).value, filter: "orphaned", page: 0 },
		});
		await tick();
		expect(latest(view).jobs[0].status).toBe("orphaned");
		expect(latest(view).stopActionId).toBeUndefined();
		view.emit({ type: "action", actionId: stopActionId("J-99") });
		expect(h.jobKills).not.toHaveBeenCalled();
	});

	it("discards a disconnected stop observer before reopening the slot", async () => {
		const h = harness();
		await h.start();
		const old = h.opened[0];
		old.emit({ type: "action", actionId: stopActionId(h.jobs[0].id) });
		await tick();
		const count = old.update.mock.calls.length;
		old.end({ reason: "dispose" });
		await tick(0);
		const current = h.opened[1];
		await tick();
		expect(latest(current).stoppingJobId).toBeUndefined();
		expect(latest(current).notice).toContain("连接已变化");
		expect(vi.getTimerCount()).toBe(1); // Only the 1s sampler, no old stop/frame timer.
		old.emit({ type: "action", actionId: stopActionId(h.jobs[0].id) });
		h.registry.settle(h.jobs[0].id, { exitCode: null, killedBy: "user" });
		await tick(6000);
		expect(old.update).toHaveBeenCalledTimes(count);
		expect(latest(current).notice).not.toContain("5 秒");
		expect(h.jobKills).toHaveBeenCalledTimes(1);
	});

	it("cancels pending stop observers on shutdown, never kills on close, and blocks late exit frames", async () => {
		const h = harness();
		await h.start();
		const old = h.opened[0];
		old.emit({ type: "action", actionId: stopActionId(h.jobs[0].id) });
		await tick();
		const updates = old.update.mock.calls.length;
		h.panel.stop();
		expect(vi.getTimerCount()).toBe(0);
		expect(h.listeners()).toEqual({ registry: 0, rings: 0 });
		h.switchSession("root-b");
		await h.start();
		h.registry.settle(h.jobs[0].id, { exitCode: null, killedBy: "user" });
		await tick(6000);
		expect(old.update).toHaveBeenCalledTimes(updates);
		expect(h.jobKills).toHaveBeenCalledTimes(1);
		expect(latest(h.opened[1]).stoppingJobId).toBeUndefined();
		expect(latest(h.opened[1]).notice).not.toContain("5 秒");
	});
});
