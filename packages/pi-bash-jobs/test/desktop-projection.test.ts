import { frameBudgetViolations, VIEW_LIMITS, type ViewBashWorkspaceNode, type ViewLimits } from "@pidesk/view-sdk";
import { describe, expect, it, vi } from "vitest";
import { createJobRegistry } from "../core/jobs.ts";
import { decideExitWake } from "../core/notify.ts";
import {
	applyWorkspaceValue,
	BASH_WORKSPACE_ID,
	clipUtf8,
	MAX_QUERY_BYTES,
	newBashPanelState,
	renderBashUpgrade,
	renderBashWorkspace,
	stopActionId,
	validateWorkspaceValue,
} from "../desktop/projection.ts";
import { createRingBuffer } from "../infra/ring.ts";
import type { JobMode, JobRecord, JobStatus } from "../types.ts";

function fixture(count = 1) {
	let now = 100;
	const registry = createJobRegistry({ now: () => now++ });
	const jobs = Array.from({ length: count }, (_, index) => {
		const job = registry.create({
			command: `command ${index}`,
			label: `任务 ${index}`,
			mode: "detach",
			reason: "explicit",
			ring: createRingBuffer({ maxBytes: 1024 * 1024, maxLines: 1000 }),
			kill: vi.fn(),
		});
		job.markDetached();
		return job;
	});
	return { registry, jobs };
}

function workspace(frame: ReturnType<typeof renderBashWorkspace>): ViewBashWorkspaceNode {
	expect(frame.root.type).toBe("bash-workspace");
	return frame.root as ViewBashWorkspaceNode;
}

function assertBudget(frame: ReturnType<typeof renderBashWorkspace>, limits: ViewLimits) {
	expect(
		frameBudgetViolations({
			root: frame.root,
			line: JSON.stringify(frame),
			limits,
			maxMessageBytes: limits.maxMessageBytes,
		}),
	).toEqual([]);
	const visit = (value: unknown) => {
		if (typeof value === "string") expect(Buffer.byteLength(value)).toBeLessThanOrEqual(limits.maxStringBytes);
		else if (value && typeof value === "object") Object.values(value).forEach(visit);
	};
	visit(frame);
	if (frame.root.type === "bash-workspace") {
		expect(frame.root.jobs.length).toBeLessThanOrEqual(Math.min(40, limits.maxOptionItems, limits.maxNodes - 1));
	}
}

describe("PiBash registry projection", () => {
	it("excludes foreground calls from counts, filters, search, paging and selection without removing them", () => {
		const { registry, jobs } = fixture(2);
		registry.settle(jobs[0].id, { exitCode: 0 });
		const modes: JobMode[] = ["finish", "long", "detach"];
		const foreground = Array.from({ length: 45 }, (_, index) => {
			const job = registry.create({
				command: `foreground command ${index}`,
				label: `foreground label ${index}`,
				mode: modes[index % modes.length],
				reason: "explicit",
				kill: vi.fn(),
				ring: createRingBuffer({ maxBytes: 1000, maxLines: 10 }),
			});
			if (index % 4 !== 0)
				registry.settle(job.id, {
					exitCode: index % 4 === 1 ? 0 : 1,
					killedBy: index % 4 === 3 ? "timeout" : undefined,
				});
			return job;
		});
		registry.restore([
			{
				record: { ...foreground[0].snapshot(), id: "J-999" },
				ring: createRingBuffer({ maxBytes: 1000, maxLines: 10 }),
			},
		]);
		const state = newBashPanelState();
		state.selectedId = foreground[0].id;
		const limits = { ...VIEW_LIMITS, maxOptionItems: 1 };
		let node = workspace(renderBashWorkspace(registry.list(), state, limits));
		expect(node.counts).toEqual({ total: 2, running: 1, ended: 1, orphaned: 0 });
		expect(node.matchedJobs).toBe(2);
		expect(node.pageCount).toBe(2);
		expect(node.jobs.map((job) => job.id)).toEqual([jobs[1].id]);
		expect(node.value.selectedId).toBe(jobs[1].id);
		expect(
			validateWorkspaceValue({ ...node.value, selectedId: foreground[0].id }, state, limits.maxStringBytes),
		).toBe(false);
		state.page = 1;
		node = workspace(renderBashWorkspace(registry.list(), state, limits));
		expect(node.jobs.map((job) => job.id)).toEqual([jobs[0].id]);
		for (const filter of ["all", "running", "ended", "orphaned"] as const) {
			state.filter = filter;
			for (const query of [foreground[0].id, "foreground label", "foreground command"]) {
				state.query = query;
				const frame = renderBashWorkspace(registry.list(), state, limits);
				const empty = workspace(frame);
				expect(empty.counts).toEqual(node.counts);
				expect(empty.jobs).toEqual([]);
				expect(empty.matchedJobs).toBe(0);
				expect(empty.pageCount).toBe(1);
				expect(empty.outputJobId).toBeUndefined();
				expect(empty.stopActionId).toBeUndefined();
				expect(frame.actions).toEqual([]);
				expect(empty.notice).not.toContain("恢复作业");
			}
		}
		expect(registry.list()).toHaveLength(48);
		expect(registry.get(foreground[0].id)).toBe(foreground[0]);
	});

	it.each<JobMode>(["finish", "long", "detach"])(
		"admits %s only after it actually detaches and retains its completed and restored history",
		(mode) => {
			const { registry } = fixture(0);
			const job = registry.create({
				command: "background candidate",
				mode,
				reason: "explicit",
				kill: vi.fn(),
				ring: createRingBuffer({ maxBytes: 1000, maxLines: 10 }),
			});
			const state = newBashPanelState();
			expect(workspace(renderBashWorkspace(registry.list(), state, VIEW_LIMITS)).jobs).toEqual([]);
			job.markDetached();
			let node = workspace(renderBashWorkspace(registry.list(), state, VIEW_LIMITS));
			expect(node.jobs[0]).toMatchObject({ id: job.id, mode, detached: true, status: "running" });
			expect(node.stopActionId).toBe(stopActionId(job.id));
			registry.restore([
				{
					record: { ...job.snapshot(), id: "J-99" },
					ring: createRingBuffer({ maxBytes: 1000, maxLines: 10 }),
				},
			]);
			registry.settle(job.id, { exitCode: 1 });
			node = workspace(renderBashWorkspace(registry.list(), state, VIEW_LIMITS));
			expect(node.counts).toEqual({ total: 2, running: 0, ended: 1, orphaned: 1 });
			expect(node.jobs).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ id: job.id, status: "exited", exitCode: 1 }),
					expect.objectContaining({ id: "J-99", status: "orphaned", detached: true }),
				]),
			);
			expect(node.stopActionId).toBeUndefined();
		},
	);

	it("preserves actual statuses and sorts running first, then newest; counts precede all filters", () => {
		const { registry, jobs } = fixture(5);
		registry.settle(jobs[0].id, { exitCode: 0 });
		registry.settle(jobs[1].id, { exitCode: 1 });
		registry.settle(jobs[2].id, { exitCode: null, killedBy: "timeout" });
		registry.restore([
			{
				record: { ...jobs[0].snapshot(), id: "J-99", status: "running" },
				ring: createRingBuffer({ maxBytes: 100, maxLines: 10 }),
			},
		]);
		const state = newBashPanelState();
		const node = workspace(renderBashWorkspace(registry.list(), state, VIEW_LIMITS));
		expect(node.id).toBe(BASH_WORKSPACE_ID);
		expect(node.jobs.map((job) => [job.id, job.status])).toEqual([
			[jobs[4].id, "running"],
			[jobs[3].id, "running"],
			[jobs[2].id, "killed"],
			[jobs[1].id, "exited"],
			["J-99", "orphaned"],
			[jobs[0].id, "exited"],
		]);
		expect(node.counts).toEqual({ total: 6, running: 2, ended: 3, orphaned: 1 });
		expect(node.jobs.find((job) => job.id === jobs[1].id)?.exitCode).toBe(1);
		expect(node.jobs.find((job) => job.id === jobs[2].id)?.killedBy).toBe("timeout");
		for (const [filter, statuses, count] of [
			["running", ["running"], 2],
			["ended", ["exited", "killed"], 3],
			["orphaned", ["orphaned"], 1],
		] as const) {
			state.filter = filter;
			const filtered = workspace(renderBashWorkspace(registry.list(), state, VIEW_LIMITS));
			expect(filtered.matchedJobs).toBe(count);
			expect(filtered.counts).toEqual(node.counts);
			expect(filtered.jobs.every((job) => (statuses as readonly JobStatus[]).includes(job.status))).toBe(true);
			if (filter !== "running") expect(filtered.stopActionId).toBeUndefined();
		}
	});

	it("searches the complete ID/label/command set before paging and retains only current-page selection", () => {
		const { registry, jobs } = fixture(95);
		const state = newBashPanelState();
		let node = workspace(renderBashWorkspace(registry.list(), state, VIEW_LIMITS));
		expect(node.jobs).toHaveLength(40);
		expect(node.pageCount).toBe(3);
		expect(node.value.selectedId).toBe(jobs[94].id);
		state.selectedId = jobs[90].id;
		node = workspace(renderBashWorkspace(registry.list(), state, VIEW_LIMITS));
		expect(node.value.selectedId).toBe(jobs[90].id);
		applyWorkspaceValue({ ...node.value, page: 1 }, state);
		expect(state.visibleIds.size).toBe(40); // Still the last frame until the new page is sent.
		node = workspace(renderBashWorkspace(registry.list(), state, VIEW_LIMITS));
		expect(node.value.selectedId).toBe(jobs[54].id);
		expect(node.jobs.some((job) => job.id === jobs[90].id)).toBe(false);
		for (const query of [jobs[0].id, "任务 0", "COMMAND 0"]) {
			applyWorkspaceValue({ ...node.value, query }, state);
			node = workspace(renderBashWorkspace(registry.list(), state, VIEW_LIMITS));
			expect(node.value.page).toBe(0);
			expect(node.jobs.map((job) => job.id)).toContain(jobs[0].id);
			expect(node.counts.total).toBe(95);
		}
		state.query = "nothing matches";
		node = workspace(renderBashWorkspace(registry.list(), state, VIEW_LIMITS));
		expect(node.jobs).toEqual([]);
		expect(node.matchedJobs).toBe(0);
		expect(node.pageCount).toBe(1);
		expect(node.value.selectedId).toBeUndefined();
	});

	it("packs every matching job into reachable pages under actual node, option, string and message budgets", () => {
		const { registry, jobs } = fixture(50);
		jobs.forEach((job) => {
			job.command = '中😀"\\'.repeat(4000);
			job.reason = "说明".repeat(2000);
		});
		const state = newBashPanelState();
		const limits = { ...VIEW_LIMITS, maxNodes: 5, maxOptionItems: 3, maxStringBytes: 200, maxMessageBytes: 4400 };
		const ids: string[] = [];
		let pageCount = 1;
		for (let page = 0; page < pageCount; page++) {
			state.page = page;
			const frame = renderBashWorkspace(registry.list(), state, limits);
			assertBudget(frame, limits);
			const node = workspace(frame);
			pageCount = node.pageCount;
			expect(node.value.selectedId).toBe(node.jobs[0].id);
			ids.push(...node.jobs.map((job) => job.id));
		}
		expect(new Set(ids).size).toBe(50);
		expect(ids).toHaveLength(50);
		expect(pageCount).toBeGreaterThan(16);
	});

	it("uses diagnostic text without controls when the workspace cannot fit", () => {
		const { jobs } = fixture();
		for (const limits of [
			{ ...VIEW_LIMITS, maxNodes: 1 },
			{ ...VIEW_LIMITS, maxOptionItems: 0 },
			{ ...VIEW_LIMITS, maxMessageBytes: 700 },
			{ ...VIEW_LIMITS, maxStringBytes: 12 },
		]) {
			const state = newBashPanelState();
			const frame = renderBashWorkspace(jobs, state, limits);
			expect(frame.root.type).toBe("text");
			expect(frame.actions).toEqual([]);
			expect(state.visibleIds.size).toBe(0);
			assertBudget(frame, limits);
		}
		const upgrade = renderBashUpgrade(newBashPanelState(), VIEW_LIMITS);
		expect(upgrade.root).toMatchObject({ type: "text", content: expect.stringContaining("view-bash-workspace") });
		expect(upgrade.actions).toEqual([]);
	});

	it("bounds UTF-8 tails and escaped JSON without splitting code points or fabricating cursor/line numbers", () => {
		const { jobs } = fixture();
		const job = jobs[0];
		job.ring.append(Array.from({ length: 500 }, (_, i) => `\x1b[32m${i} 中文😀\x1b[0m\n`).join(""));
		job.ring.append("当前片段😀".repeat(2000));
		const limits = { ...VIEW_LIMITS, maxStringBytes: 300, maxMessageBytes: 4000 };
		const frame = renderBashWorkspace(jobs, newBashPanelState(), limits);
		const node = workspace(frame);
		assertBudget(frame, limits);
		expect(node.output).not.toContain("\x1b");
		expect(node.output).not.toContain("�");
		expect(node.cursor).toBe("500");
		expect(node.outputStartLine).toBe(501);
		// The panel tail is bounded, but the underlying ring has not lost output.
		expect(node.outputTruncated).toBe(false);
		expect(node.outputMore).toBe(true);
		expect(node.partial).toBe(true);
		expect(node.notice).toContain("最近输出片段");
		job.ring.append(`\n${'"\\\t'.repeat(30_000)}\n`);
		assertBudget(renderBashWorkspace(jobs, newBashPanelState(), limits), limits);
	});

	it("reports current retained output for restored and unterminated lines", () => {
		const registry = createJobRegistry();
		const ring = createRingBuffer({ maxBytes: 1000, maxLines: 10 });
		ring.append("restored\npending");
		registry.restore([
			{
				record: {
					id: "J-8",
					command: "old-server",
					mode: "detach",
					status: "running",
					reason: "explicit",
					startedAt: 1,
					lastOutputAt: 2,
					detached: true,
					outputBytes: 900000,
					outputLines: 4000,
				},
				ring,
			},
		]);
		const node = workspace(renderBashWorkspace(registry.list(), newBashPanelState(), VIEW_LIMITS));
		expect(node.jobs[0]).toMatchObject({ status: "orphaned", outputLines: 2, outputBytes: 15 });
		expect(node.output).toBe("restored\npending");
	});

	it("numbers retained committed lines from the real cursor, including CR progress and a pending line", () => {
		const registry = createJobRegistry();
		const job = registry.create({
			command: "curl",
			mode: "long",
			reason: "explicit",
			kill: vi.fn(),
			ring: createRingBuffer({ maxBytes: 1000, maxLines: 3 }),
		});
		job.markDetached();
		job.ring.append("1%\r2%\r3%\r4%\r\nPassword:");
		let node = workspace(renderBashWorkspace([job], newBashPanelState(), VIEW_LIMITS));
		expect(node.output).toBe("2%\n3%\n4%\nPassword:");
		expect(node.cursor).toBe("4");
		expect(node.outputStartLine).toBe(2);
		expect(node.outputTruncated).toBe(true);
		expect(node.outputMore).toBe(false);
		expect(node.partial).toBe(true);
		registry.settle(job.id, { exitCode: 0 });
		node = workspace(renderBashWorkspace([job], newBashPanelState(), VIEW_LIMITS));
		expect(node.partial).toBe(false);
		expect(node.stopActionId).toBeUndefined();
	});

	it("never writes consumed state and leaves an unread terminal completion deliverable", () => {
		const { registry, jobs } = fixture();
		const job = jobs[0];
		job.markDetached();
		job.markConsumed({ cursor: "0", pending: "", at: 1, terminal: false });
		const consumed = { ...job.consumed };
		const markConsumed = vi.spyOn(job, "markConsumed");
		job.ring.append("finished\n");
		registry.settle(job.id, { exitCode: 0 });
		const state = newBashPanelState();
		for (let i = 0; i < 3; i++) renderBashWorkspace(jobs, state, VIEW_LIMITS);
		expect(job.consumed).toEqual(consumed);
		expect(markConsumed).not.toHaveBeenCalled();
		expect(
			decideExitWake({
				job: job.snapshot(),
				finalCursor: job.ring.cursor(),
				finalPending: job.ring.pending(),
				consumed: job.consumed,
			}).deliver,
		).toBe(true);
	});

	it("clips metadata prefixes at code point boundaries and preserves actual job fields", () => {
		expect(clipUtf8("中😀a", 6)).toBe("中");
		expect(clipUtf8("中😀a", 7)).toBe("中😀");
		const { jobs } = fixture();
		const record: JobRecord = jobs[0].snapshot();
		const node = workspace(renderBashWorkspace(jobs, newBashPanelState(), VIEW_LIMITS));
		expect(node.jobs[0]).toEqual({ ...record, logAvailable: false });
		expect(node.stopActionId).toBe(stopActionId(record.id));
	});
});

describe("complete workspace values", () => {
	it("accepts only bounded complete objects and the latest visible IDs", () => {
		const { jobs } = fixture(45);
		const state = newBashPanelState();
		const node = workspace(renderBashWorkspace(jobs, state, VIEW_LIMITS));
		const good = { ...node.value };
		expect(validateWorkspaceValue(good, state, VIEW_LIMITS.maxStringBytes)).toBe(true);
		for (const bad of [
			null,
			"J-1",
			[],
			{},
			{ ...good, query: 12 },
			{ ...good, filter: "success" },
			{ ...good, page: -1 },
			{ ...good, page: 0.5 },
			{ ...good, page: Infinity },
			{ ...good, page: state.pageCount },
			{ ...good, page: Number.MAX_SAFE_INTEGER },
			{ ...good, selectedId: jobs[0].id },
			{ ...good, selectedId: null },
			{ ...good, extra: true },
			{ ...good, query: "x".repeat(MAX_QUERY_BYTES + 1) },
			{ ...good, query: "中".repeat(MAX_QUERY_BYTES / 2) },
			Object.create({ ...good }),
			{ selectedId: good.selectedId, filter: "all", page: 0 },
		])
			expect(validateWorkspaceValue(bad, state, VIEW_LIMITS.maxStringBytes)).toBe(false);
		state.visibleIds.clear();
		expect(validateWorkspaceValue(good, state, VIEW_LIMITS.maxStringBytes)).toBe(false);
	});
});
