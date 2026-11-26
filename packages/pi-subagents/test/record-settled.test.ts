import type { AgentSession, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentManager, type OnAgentComplete, type OnAgentRecordSettled } from "../src/agent-manager.js";
import { type RunResult, resumeAgent, runAgent } from "../src/agent-runner.js";
import type { AgentRecord } from "../src/types.js";
import { cleanupWorktree, createWorktree } from "../src/worktree.js";
import { flush } from "./helpers/boot-extension.js";

vi.mock("../src/agent-runner.js", () => ({ runAgent: vi.fn(), resumeAgent: vi.fn() }));
vi.mock("../src/worktree.js", () => ({
  createWorktree: vi.fn(),
  cleanupWorktree: vi.fn(),
  pruneWorktrees: vi.fn(),
  isWorktreeIsolationEnabled: vi.fn(() => true),
}));

const pi = {} as ExtensionAPI;
const ctx = { cwd: process.cwd() } as ExtensionContext;
const modes = [false, true];
const owners = [
  { name: "top-level", options: {} },
  { name: "nested", options: { parentAgentId: "parent", depth: 2 } },
  { name: "workflow", options: { workflowId: "workflow" } },
];
type SpawnOptions = Parameters<AgentManager["spawn"]>[4];
type ResumeOutcome = Awaited<ReturnType<typeof resumeAgent>>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

function outcome(overrides: Partial<RunResult> = {}): RunResult {
  return {
    responseText: "answer",
    session: { dispose: vi.fn() } as unknown as AgentSession,
    aborted: false,
    steered: false,
    ...overrides,
  };
}

function snapshot(record: AgentRecord) {
  return {
    id: record.id,
    status: record.status,
    result: record.result,
    error: record.error,
    completedAt: record.completedAt,
    parentAgentId: record.parentAgentId,
    workflowId: record.workflowId,
    rootSessionId: record.rootSessionId,
    toolUses: record.toolUses,
    usage: { ...record.ownUsage },
    compactionCount: record.compactionCount,
    worktreeResult: record.worktreeResult,
    outputCleanup: record.outputCleanup,
    resultConsumed: record.resultConsumed,
    blocking: record.blocking,
  };
}

describe("AgentManager record-settled hook", () => {
  let manager: AgentManager;
  let snapshots: ReturnType<typeof snapshot>[];
  let onSettled: ReturnType<typeof vi.fn<OnAgentRecordSettled>>;
  let onComplete: ReturnType<typeof vi.fn<OnAgentComplete>>;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(runAgent).mockResolvedValue(outcome());
    vi.mocked(resumeAgent).mockResolvedValue({ text: "resumed", aborted: false, steered: false });
    vi.mocked(cleanupWorktree).mockResolvedValue({ hasChanges: false });
    snapshots = [];
    onSettled = vi.fn((record: AgentRecord) => { snapshots.push(snapshot(record)); });
    onComplete = vi.fn<OnAgentComplete>();
    manager = new AgentManager(onComplete, 1);
    manager.setMaxConcurrentForeground(1);
    manager.setOnRecordSettled(onSettled);
  });

  afterEach(async () => {
    await manager.dispose();
    vi.restoreAllMocks();
  });

  function spawn(prompt: string, options: Partial<SpawnOptions> = {}): AgentRecord {
    const id = manager.spawn(pi, ctx, "general-purpose", prompt, {
      description: prompt,
      isBackground: true,
      ...options,
    });
    return manager.getRecord(id)!;
  }

  async function settled(options: Partial<SpawnOptions> = {}): Promise<AgentRecord> {
    const record = spawn("initial", options);
    await record.promise;
    return record;
  }

  function resetHistory() {
    snapshots.length = 0;
    onSettled.mockClear();
    onComplete.mockClear();
  }

  for (const owner of owners) {
    it(`uses the caller session as an implicit root only for a ${owner.name} spawn`, async () => {
      const caller = { ...ctx, sessionManager: { getSessionId: () => "caller-session" } } as ExtensionContext;
      const { record } = await manager.spawnAndWait(pi, caller, "general-purpose", "task", {
        description: "task", ...owner.options,
      });
      expect(record.rootSessionId).toBe(owner.name === "top-level" ? "caller-session" : undefined);
      expect(snapshots[0].rootSessionId).toBe(record.rootSessionId);
    });

    it.each(modes)(`settles a ${owner.name} spawn once (background=%s) with ownership intact`, async (isBackground) => {
      const options = { description: "task", rootSessionId: "root", ...owner.options };
      const record = isBackground
        ? await settled(options)
        : (await manager.spawnAndWait(pi, ctx, "general-purpose", "task", options)).record;

      expect(onSettled).toHaveBeenCalledExactlyOnceWith(record);
      expect(snapshots).toEqual([expect.objectContaining({
        id: record.id, status: "completed", result: "answer", completedAt: expect.any(Number),
        parentAgentId: owner.options.parentAgentId, workflowId: owner.options.workflowId,
        rootSessionId: "root", blocking: false,
      })]);
      expect(onComplete).toHaveBeenCalledExactlyOnceWith(record);
      expect(record.resultConsumed).toBe(isBackground ? undefined : true);
    });

    it.each(modes)(`settles each ${owner.name} resume round once (background=%s)`, async (isBackground) => {
      const record = await settled({ ...owner.options, rootSessionId: "root" });
      resetHistory();
      for (let round = 1; round <= 3; round++) {
        vi.mocked(resumeAgent).mockImplementationOnce(async (_session, _prompt, options) => {
          options.onToolActivity?.({ type: "end", toolName: "read" });
          options.onAssistantUsage?.({ input: 2, output: 3, cacheWrite: 1, cost: 0.1 });
          options.onCompaction?.({ reason: "manual", tokensBefore: 100 });
          return { text: `round ${round}`, aborted: false, steered: false };
        });
        const resumed = await manager.resume(record.id, `more ${round}`, undefined, { isBackground });
        await resumed!.promise;
        expect(resumed).toBe(record);
        expect(onSettled).toHaveBeenCalledTimes(round);
        expect(snapshots[round - 1]).toMatchObject({
          status: "completed", result: `round ${round}`, completedAt: expect.any(Number),
          parentAgentId: owner.options.parentAgentId, workflowId: owner.options.workflowId,
          rootSessionId: "root", toolUses: round, compactionCount: round,
          usage: { input: 2 * round, output: 3 * round, cacheWrite: round },
        });
      }
      expect(onComplete).toHaveBeenCalledTimes(isBackground ? 3 : 0);
    });
  }

  const endings = [
    { name: "provider failure", result: { failure: "provider failed" }, status: "error", error: "provider failed" },
    { name: "rejection", result: {}, status: "error", error: "runner rejected" },
    { name: "hard abort", result: { aborted: true }, status: "aborted", error: undefined },
    { name: "steered turn", result: { steered: true }, status: "steered", error: undefined },
  ];

  for (const ending of endings) {
    it.each(modes)(`settles a spawn ${ending.name} once (background=%s)`, async (isBackground) => {
      if (ending.name === "rejection") vi.mocked(runAgent).mockRejectedValueOnce(new Error(ending.error));
      else vi.mocked(runAgent).mockResolvedValueOnce(outcome({ responseText: "partial", ...ending.result }));
      const record = isBackground ? await settled()
        : (await manager.spawnAndWait(pi, ctx, "general-purpose", "task", { description: "task" })).record;
      expect(onSettled).toHaveBeenCalledExactlyOnceWith(record);
      expect(snapshots[0]).toMatchObject({
        status: ending.status, error: ending.error, completedAt: expect.any(Number),
        result: ending.name === "rejection" ? undefined : "partial",
      });
    });

    it.each(modes)(`settles a resume ${ending.name} once (background=%s)`, async (isBackground) => {
      const record = await settled();
      resetHistory();
      if (ending.name === "rejection") vi.mocked(resumeAgent).mockRejectedValueOnce(new Error(ending.error));
      else vi.mocked(resumeAgent).mockResolvedValueOnce({ text: "partial", aborted: false, steered: false, ...ending.result });
      await manager.resume(record.id, "again", undefined, { isBackground });
      await record.promise;
      expect(onSettled).toHaveBeenCalledExactlyOnceWith(record);
      expect(snapshots[0]).toMatchObject({
        status: ending.status, error: ending.error, completedAt: expect.any(Number),
        result: ending.name === "rejection" ? undefined : "partial",
      });
      expect(onComplete).toHaveBeenCalledTimes(isBackground ? 1 : 0);
    });
  }

  it.each([false, true])("waits for output, stats and worktree cleanup (rejection=%s)", async (reject) => {
    const cleanup = deferred<Awaited<ReturnType<typeof cleanupWorktree>>>();
    vi.mocked(createWorktree).mockResolvedValueOnce({ path: "/wt", workPath: "/wt", branch: "saved", baseSha: "abc" });
    vi.mocked(cleanupWorktree).mockReturnValueOnce(cleanup.promise);
    const finished = outcome({ structuredJson: '{"ok":true}', structuredRetried: true });
    vi.mocked(runAgent).mockImplementationOnce(async (_ctx, _type, _prompt, options) => {
      options.onSessionCreated?.(finished.session);
      options.onToolActivity?.({ type: "end", toolName: "read" });
      options.onAssistantUsage?.({ input: 10, output: 4, cacheWrite: 2, cost: 0.25 });
      options.onCompaction?.({ reason: "manual", tokensBefore: 20 });
      if (reject) throw new Error("runner rejected");
      return finished;
    });
    const outputCleanup = vi.fn();
    const record = spawn("worktree", {
      isolation: "worktree",
      onSpawned: id => { manager.getRecord(id)!.outputCleanup = outputCleanup; },
    });
    await manager.awaitStartup(record.id);
    await flush();
    expect(outputCleanup).toHaveBeenCalledOnce();
    expect(cleanupWorktree).toHaveBeenCalledOnce();
    expect(onSettled).not.toHaveBeenCalled();
    cleanup.resolve({ hasChanges: true, branch: "saved" });
    await record.promise;
    expect(onSettled).toHaveBeenCalledExactlyOnceWith(record);
    expect(snapshots[0]).toMatchObject({
      status: reject ? "error" : "completed", toolUses: 1, compactionCount: 1,
      usage: { input: 10, output: 4, cacheWrite: 2, cost: 0.25 },
      worktreeResult: { hasChanges: true, branch: "saved" }, outputCleanup: undefined,
    });
    if (!reject) {
      expect(snapshots[0].result).toContain("Changes saved to branch `saved`");
      expect(record.structuredJson).toBe('{"ok":true}');
      expect(record.structuredRetried).toBe(true);
    }
  });

  for (const stopAll of [false, true]) {
    it.each(modes)(`defers a running spawn stop until its promise settles (abortAll=${stopAll}, background=%s)`, async (isBackground) => {
      const run = deferred<RunResult>();
      vi.mocked(runAgent).mockReturnValueOnce(run.promise);
      const record = spawn("running", { isBackground });
      if (stopAll) expect(manager.abortAll()).toBe(1);
      else expect(manager.abort(record.id)).toBe(true);
      expect(record.abortController!.signal.aborted).toBe(true);
      expect(onSettled).not.toHaveBeenCalled();
      run.resolve(outcome({ responseText: "final partial" }));
      await record.promise;
      expect(onSettled).toHaveBeenCalledExactlyOnceWith(record);
      expect(snapshots[0]).toMatchObject({ status: "stopped", result: "final partial" });
    });

    it.each(modes)(`defers a running resume stop until its promise settles (abortAll=${stopAll}, background=%s)`, async (isBackground) => {
      const record = await settled();
      resetHistory();
      const run = deferred<ResumeOutcome>();
      vi.mocked(resumeAgent).mockReturnValueOnce(run.promise);
      const resumed = manager.resume(record.id, "again", undefined, { isBackground });
      if (stopAll) expect(manager.abortAll()).toBe(1);
      else expect(manager.abort(record.id)).toBe(true);
      expect(record.abortController!.signal.aborted).toBe(true);
      expect(onSettled).not.toHaveBeenCalled();
      run.resolve({ text: "final partial", aborted: false, steered: false });
      await resumed;
      await record.promise;
      expect(onSettled).toHaveBeenCalledExactlyOnceWith(record);
      expect(snapshots[0]).toMatchObject({ status: "stopped", result: "final partial" });
    });

    it(`settles a stop during worktree creation only after cleanup (abortAll=${stopAll})`, async () => {
      const copy = deferred<Awaited<ReturnType<typeof createWorktree>>>();
      const cleanup = deferred<Awaited<ReturnType<typeof cleanupWorktree>>>();
      vi.mocked(createWorktree).mockReturnValueOnce(copy.promise);
      vi.mocked(cleanupWorktree).mockReturnValueOnce(cleanup.promise);
      const record = spawn("copy", { isolation: "worktree" });
      const startup = manager.awaitStartup(record.id);
      if (stopAll) manager.abortAll();
      else manager.abort(record.id);
      expect(onSettled).not.toHaveBeenCalled();
      copy.resolve({ path: "/wt", workPath: "/wt", branch: "copy", baseSha: "abc" });
      await flush();
      expect(onSettled).not.toHaveBeenCalled();
      cleanup.resolve({ hasChanges: false });
      await startup;
      expect(onSettled).toHaveBeenCalledExactlyOnceWith(record);
      expect(snapshots[0]).toMatchObject({ status: "stopped", worktreeResult: { hasChanges: false } });
      expect(runAgent).not.toHaveBeenCalled();
      expect(onComplete).not.toHaveBeenCalled();
    });
  }

  it.each(modes)("settles a queued cancellation once and releases its caller (background=%s)", async (isBackground) => {
    const run = deferred<RunResult>();
    vi.mocked(runAgent).mockReturnValueOnce(run.promise);
    const holder = spawn("holder", { isBackground, blocking: !isBackground });
    const queued = isBackground ? undefined
      : manager.spawnAndWait(pi, ctx, "general-purpose", "queued", { description: "queued" });
    const record = isBackground ? spawn("queued") : manager.listAgents().find(r => r.description === "queued")!;
    expect(record.status).toBe("queued");
    expect(onSettled).not.toHaveBeenCalled();
    expect(manager.abort(record.id)).toBe(true);
    expect(manager.abort(record.id)).toBe(false);
    expect(onSettled).toHaveBeenCalledExactlyOnceWith(record);
    expect(snapshots[0]).toMatchObject({ status: "stopped", completedAt: expect.any(Number) });
    if (queued) expect((await queued).record).toBe(record);
    expect(onComplete).not.toHaveBeenCalled();
    run.resolve(outcome());
    await holder.promise;
    expect(runAgent).toHaveBeenCalledTimes(1);
    expect(onSettled.mock.calls.filter(([r]) => r === record)).toHaveLength(1);
  });

  it.each([false, true])("settles queued parent cancellation once (alreadyAborted=%s)", async (alreadyAborted) => {
    vi.mocked(runAgent).mockReturnValueOnce(new Promise(() => {}));
    spawn("holder", { isBackground: false, blocking: true });
    const controller = new AbortController();
    if (alreadyAborted) controller.abort();
    const queued = manager.spawnAndWait(pi, ctx, "general-purpose", "queued", {
      description: "queued", signal: controller.signal,
    });
    if (!alreadyAborted) controller.abort();
    const { record } = await queued;
    expect(onSettled).toHaveBeenCalledExactlyOnceWith(record);
    expect(snapshots[0]).toMatchObject({ status: "stopped" });
    controller.abort();
    expect(onSettled).toHaveBeenCalledOnce();
    expect(onComplete).not.toHaveBeenCalled();
  });

  it.each(["spawn", "resume"])("preserves the old completion when its hook resumes itself (%s)", async (source) => {
    const record = source === "resume" ? await settled() : spawn("first");
    resetHistory();
    const run = deferred<ResumeOutcome>();
    if (source === "resume") {
      vi.mocked(resumeAgent).mockResolvedValueOnce({ text: "answer", aborted: false, steered: false });
    }
    vi.mocked(resumeAgent).mockReturnValueOnce(run.promise);
    const completions: ReturnType<typeof snapshot>[] = [];
    onComplete.mockImplementation(r => { completions.push(snapshot(r)); });
    let requested: Promise<AgentRecord | undefined> | undefined;
    manager.setOnRecordSettled(r => {
      onSettled(r);
      if (!requested) requested = manager.resume(r.id, "again", undefined, { isBackground: true });
    });
    const previousRequest = source === "resume"
      ? manager.resume(record.id, "old turn", undefined, { isBackground: true }) : undefined;
    const previousRun = record.promise;
    await previousRun;
    await previousRequest;
    expect(completions).toEqual([expect.objectContaining({
      id: record.id, status: "completed", result: "answer", completedAt: expect.any(Number),
    })]);
    expect(onSettled).toHaveBeenCalledExactlyOnceWith(record);
    expect(onComplete).toHaveBeenCalledExactlyOnceWith(record);
    expect(await requested).toBe(record);
    expect(record.status).toBe("running");
    run.resolve({ text: "continued", aborted: false, steered: false });
    await record.promise;
    expect(snapshots.map(r => [r.status, r.result])).toEqual([
      ["completed", "answer"], ["completed", "continued"],
    ]);
    expect(completions.map(r => [r.status, r.result])).toEqual([
      ["completed", "answer"], ["completed", "continued"],
    ]);
    expect(onSettled).toHaveBeenCalledTimes(2);
    expect(onSettled).toHaveBeenNthCalledWith(2, record);
    expect(onComplete).toHaveBeenCalledTimes(2);
    expect(resumeAgent).toHaveBeenCalledTimes(source === "resume" ? 2 : 1);
  });

  it("preserves all abortAll cancellation snapshots before a hook resumes another record", async () => {
    const first = await settled();
    const second = await settled();
    const holderRun = deferred<RunResult>();
    vi.mocked(runAgent).mockReturnValueOnce(holderRun.promise);
    const holder = spawn("holder");
    await manager.resume(first.id, "queued A", undefined, { isBackground: true });
    await manager.resume(second.id, "queued B", undefined, { isBackground: true });
    expect(first.status).toBe("queued");
    expect(second.status).toBe("queued");
    resetHistory();
    const resumedRun = deferred<ResumeOutcome>();
    vi.mocked(resumeAgent).mockReturnValueOnce(resumedRun.promise);
    const onStarted = vi.fn();
    let requested: Promise<AgentRecord | undefined> | undefined;
    manager.setOnRecordSettled(record => {
      onSettled(record);
      if (record === first) requested = manager.resume(second.id, "retry B", undefined, { isBackground: true, onStarted });
    });
    expect(manager.abortAll()).toBe(3);
    expect(snapshots).toEqual([first, second].map(record => expect.objectContaining({
      id: record.id, status: "stopped", completedAt: expect.any(Number),
    })));
    expect(onSettled).toHaveBeenCalledTimes(2);
    expect(onSettled).toHaveBeenNthCalledWith(1, first);
    expect(onSettled).toHaveBeenNthCalledWith(2, second);
    expect(onComplete).not.toHaveBeenCalled();
    expect(resumeAgent).not.toHaveBeenCalled();
    expect(onStarted).not.toHaveBeenCalled();
    expect(await requested).toBe(second);
    expect(second.status).toBe("queued");
    holderRun.resolve(outcome());
    await holder.promise;
    expect(second.status).toBe("running");
    expect(onStarted).toHaveBeenCalledOnce();
    expect(resumeAgent).toHaveBeenCalledOnce();
    const next = spawn("next");
    expect(next.status).toBe("queued");
    resumedRun.resolve({ text: "retry result", aborted: false, steered: false });
    await second.promise;
    await next.promise;
    expect(next.status).toBe("completed");
    expect(snapshots.filter(r => r.id === first.id).map(r => r.status)).toEqual(["stopped"]);
    expect(snapshots.filter(r => r.id === second.id).map(r => [r.status, r.result])).toEqual([
      ["stopped", undefined], ["completed", "retry result"],
    ]);
    expect(onSettled).toHaveBeenCalledTimes(5);
    expect(onComplete).toHaveBeenCalledTimes(3);
    expect(onComplete.mock.calls.filter(([r]) => r === second)).toHaveLength(1);
    expect(onStarted).toHaveBeenCalledOnce();
    expect(resumeAgent).toHaveBeenCalledOnce();
    expect(runAgent).toHaveBeenCalledTimes(4);
  });

  it("detaches all queued entries before abortAll hooks can drain or reenter", async () => {
    const resumed = await settled();
    const bg = deferred<RunResult>();
    const fg = deferred<RunResult>();
    vi.mocked(runAgent).mockReturnValueOnce(bg.promise).mockReturnValueOnce(fg.promise);
    const background = spawn("bg holder");
    const foreground = spawn("fg holder", { isBackground: false, blocking: true });
    const queuedBg = spawn("queued bg");
    const queuedFg = manager.spawnAndWait(pi, ctx, "general-purpose", "queued fg", { description: "queued fg" });
    const queuedResume = await manager.resume(resumed.id, "queued resume", undefined, { isBackground: true });
    const queuedRecord = manager.listAgents().find(r => r.description === "queued fg")!;
    resetHistory();
    const reentered: number[] = [];
    manager.setOnRecordSettled(record => {
      onSettled(record);
      manager.setMaxConcurrent(10);
      manager.setMaxConcurrentForeground(10);
      reentered.push(manager.abortAll());
    });
    expect(manager.abortAll()).toBe(5);
    expect((await queuedFg).record.status).toBe("stopped");
    expect(queuedResume).toBe(resumed);
    expect(new Set(snapshots.map(r => r.id))).toEqual(new Set([queuedBg.id, queuedRecord.id, resumed.id]));
    expect(snapshots).toHaveLength(3);
    expect(reentered).toEqual([0, 0, 0]);
    expect(onComplete).not.toHaveBeenCalled();
    expect(resumeAgent).not.toHaveBeenCalled();
    expect(runAgent).toHaveBeenCalledTimes(3); // initial + two holders
    bg.resolve(outcome());
    fg.resolve(outcome());
    await Promise.all([background.promise, foreground.promise]);
    expect(snapshots).toHaveLength(5);
    expect(new Set(snapshots.map(r => r.id)).size).toBe(5);
    expect(snapshots.every(r => r.status === "stopped")).toBe(true);
  });

  it.each(modes)("settles retained queued startup failure once and keeps draining (background=%s)", async (isBackground) => {
    const run = deferred<RunResult>();
    vi.mocked(runAgent).mockReturnValueOnce(run.promise);
    vi.mocked(createWorktree).mockResolvedValueOnce(undefined);
    const holder = spawn("holder", { isBackground, blocking: !isBackground });
    const queued = isBackground ? undefined
      : manager.spawnAndWait(pi, ctx, "general-purpose", "failure", { description: "failure", isolation: "worktree" });
    // Observe the rejection immediately, before draining starts it.
    const rejected = queued?.catch((error: unknown) => error);
    const failed = isBackground ? spawn("failure", { isolation: "worktree" })
      : manager.listAgents().find(r => r.description === "failure")!;
    const next = spawn("next", { isBackground, blocking: !isBackground });
    run.resolve(outcome());
    await holder.promise;
    await flush();
    if (rejected) expect(await rejected).toBeInstanceOf(Error);
    await next.promise;
    expect(onSettled.mock.calls.filter(([r]) => r === failed)).toHaveLength(1);
    expect(snapshots.find(r => r.id === failed.id)).toMatchObject({
      status: "error", error: expect.stringContaining('isolation: "worktree"'), completedAt: expect.any(Number),
      resultConsumed: isBackground ? undefined : true,
    });
    expect(manager.getRecord(failed.id)).toBe(failed);
    expect(next.status).toBe("completed");
  });

  it("does not settle an immediate startup failure whose record is deleted", async () => {
    vi.mocked(createWorktree).mockResolvedValueOnce(undefined);
    const record = spawn("failure", { isolation: "worktree" });
    await expect(manager.awaitStartup(record.id)).rejects.toThrow('isolation: "worktree"');
    expect(manager.getRecord(record.id)).toBeUndefined();
    expect(onSettled).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
  });

  it.each([false, true])("settles a queued background resume startup error once and keeps draining (stopped=%s)", async (stopped) => {
    await manager.dispose();
    let resumed: AgentRecord | undefined;
    const onStart = vi.fn((record: AgentRecord) => {
      if (record !== resumed) return;
      if (stopped) manager.abort(record.id);
      throw new Error("resume start failed");
    });
    manager = new AgentManager(onComplete, 1, onStart);
    manager.setOnRecordSettled(onSettled);
    resumed = await settled();
    const run = deferred<RunResult>();
    const nextRun = deferred<RunResult>();
    vi.mocked(runAgent).mockReturnValueOnce(run.promise).mockReturnValueOnce(nextRun.promise);
    const holder = spawn("holder");
    const onStarted = vi.fn();
    await manager.resume(resumed.id, "again", undefined, { isBackground: true, onStarted });
    const next = spawn("next");
    expect(next.status).toBe("queued");
    resetHistory();
    onComplete.mockImplementation(record => {
      if (record === resumed) throw new Error("completion failed");
    });
    run.resolve(outcome());
    await holder.promise;
    await flush();
    expect(onSettled.mock.calls.filter(([r]) => r === resumed)).toHaveLength(1);
    expect(snapshots.find(r => r.id === resumed!.id)).toMatchObject({
      status: stopped ? "stopped" : "error", error: stopped ? undefined : "resume start failed",
      result: undefined, completedAt: expect.any(Number),
    });
    expect(onComplete.mock.calls.filter(([r]) => r === resumed)).toHaveLength(1);
    expect(onStarted).not.toHaveBeenCalled();
    expect(resumeAgent).not.toHaveBeenCalled();
    expect(next.status).toBe("running");
    expect(runAgent).toHaveBeenCalledTimes(3);
    nextRun.resolve(outcome());
    await next.promise;
    expect(next.status).toBe("completed");
    expect(onSettled).toHaveBeenCalledTimes(3);
    expect(onComplete).toHaveBeenCalledTimes(3);
  });

  for (const owner of owners) {
    it.each([false, true])(`settles an immediate ${owner.name} background resume startup error without leaking a slot (stopped=%s)`, async (stopped) => {
      await manager.dispose();
      let resumed: AgentRecord | undefined;
      const onStart = vi.fn((record: AgentRecord) => {
        if (record !== resumed) return;
        if (stopped) manager.abort(record.id);
        throw new Error("resume start failed");
      });
      manager = new AgentManager(onComplete, 1, onStart);
      manager.setOnRecordSettled(onSettled);
      resumed = await settled({ ...owner.options, rootSessionId: "root" });
      const holderRun = deferred<RunResult>();
      let holder: AgentRecord | undefined;
      if (owner.name !== "top-level") {
        vi.mocked(runAgent).mockReturnValueOnce(holderRun.promise);
        holder = spawn("holder");
      }
      resetHistory();
      onComplete.mockImplementation(record => {
        if (record === resumed) throw new Error("completion failed");
      });
      const onStarted = vi.fn();
      await expect(manager.resume(resumed.id, "again", undefined, { isBackground: true, onStarted })).resolves.toBe(resumed);
      expect(onSettled).toHaveBeenCalledExactlyOnceWith(resumed);
      expect(snapshots[0]).toMatchObject({
        status: stopped ? "stopped" : "error", error: stopped ? undefined : "resume start failed",
        result: undefined, completedAt: expect.any(Number), rootSessionId: "root",
        parentAgentId: owner.options.parentAgentId, workflowId: owner.options.workflowId,
      });
      expect(onComplete).toHaveBeenCalledExactlyOnceWith(resumed);
      expect(onStarted).not.toHaveBeenCalled();
      expect(resumeAgent).not.toHaveBeenCalled();
      const nextRun = deferred<RunResult>();
      vi.mocked(runAgent).mockReturnValueOnce(nextRun.promise);
      const next = spawn("next");
      expect(next.status).toBe(holder ? "queued" : "running");
      if (holder) {
        holderRun.resolve(outcome());
        await holder.promise;
        expect(next.status).toBe("running");
      }
      const after = spawn("after");
      expect(after.status).toBe("queued");
      nextRun.resolve(outcome());
      await next.promise;
      await after.promise;
      expect(next.status).toBe("completed");
      expect(after.status).toBe("completed");
      expect(onSettled.mock.calls.filter(([r]) => r === resumed)).toHaveLength(1);
      expect(onComplete.mock.calls.filter(([r]) => r === resumed)).toHaveLength(1);
      expect(onSettled).toHaveBeenCalledTimes(holder ? 4 : 3);
      expect(onComplete).toHaveBeenCalledTimes(holder ? 4 : 3);
    });
  }

  it("settles a cancelled queued background resume once per round without starting it", async () => {
    const record = await settled();
    vi.mocked(runAgent).mockReturnValueOnce(new Promise(() => {}));
    spawn("holder");
    resetHistory();
    const onStarted = vi.fn();
    for (let round = 1; round <= 2; round++) {
      await manager.resume(record.id, "again", undefined, { isBackground: true, onStarted });
      expect(record.status).toBe("queued");
      expect(manager.abort(record.id)).toBe(true);
      expect(onSettled).toHaveBeenCalledTimes(round);
      expect(snapshots[round - 1]).toMatchObject({ status: "stopped", result: undefined });
    }
    expect(onStarted).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
    expect(resumeAgent).not.toHaveBeenCalled();
  });

  for (const resume of [false, true]) {
    it.each(modes)(`isolates throwing hooks from success and queue release (resume=${resume}, background=%s)`, async (isBackground) => {
      const existing = resume ? await settled() : undefined;
      resetHistory();
      const hookError = new Error("persistence failed");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      manager.setOnRecordSettled(record => { onSettled(record); throw hookError; });
      const run = deferred<RunResult>();
      const resumed = deferred<ResumeOutcome>();
      let record: AgentRecord;
      let inline: Promise<AgentRecord | undefined> | undefined;
      if (existing) {
        record = existing;
        vi.mocked(resumeAgent).mockReturnValueOnce(resumed.promise);
        inline = manager.resume(record.id, "again", undefined, { isBackground });
      } else {
        vi.mocked(runAgent).mockReturnValueOnce(run.promise);
        record = spawn("first", { isBackground, blocking: !isBackground });
      }
      // Foreground resumes historically do not charge the foreground pool.
      const queued = existing && !isBackground ? undefined
        : spawn("next", { isBackground, blocking: !isBackground });
      if (queued) expect(queued.status).toBe("queued");
      if (existing) resumed.resolve({ text: "success", aborted: false, steered: false });
      else run.resolve(outcome({ responseText: "success" }));
      await inline;
      await record.promise;
      await flush();
      await queued?.promise;
      expect(record.status).toBe("completed");
      expect(record.result).toBe("success");
      expect(record.error).toBeUndefined();
      expect(onSettled.mock.calls.filter(([r]) => r === record)).toHaveLength(1);
      expect(warn).toHaveBeenCalledTimes(queued ? 2 : 1);
      expect(warn.mock.calls[0]).toEqual([expect.stringContaining("onRecordSettled"), hookError]);
      if (queued) expect(queued.status).toBe("completed");
    });
  }

  it("releases every queued waiter even when cancellation hooks throw", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onSettled.mockImplementation(() => { throw new Error("persistence failed"); });
    const run = deferred<RunResult>();
    vi.mocked(runAgent).mockReturnValueOnce(run.promise);
    const holder = spawn("holder", { isBackground: false, blocking: true });
    const first = manager.spawnAndWait(pi, ctx, "general-purpose", "first", { description: "first" });
    const second = manager.spawnAndWait(pi, ctx, "general-purpose", "second", { description: "second" });
    expect(manager.abortAll()).toBe(3);
    expect((await first).record.status).toBe("stopped");
    expect((await second).record.status).toBe("stopped");
    expect(onSettled).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(onComplete).not.toHaveBeenCalled();
    run.resolve(outcome());
    await holder.promise;
    expect(onSettled).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledTimes(3);
    expect(runAgent).toHaveBeenCalledOnce();
  });

  it("preserves existing error-path lifecycle callback exceptions", async () => {
    const error = new Error("onComplete failed");
    onComplete.mockImplementation(() => { throw error; });
    vi.mocked(runAgent).mockRejectedValueOnce(new Error("runner rejected"));
    const record = spawn("failure");
    await expect(record.promise).rejects.toBe(error);
    expect(onSettled).toHaveBeenCalledExactlyOnceWith(record);
    expect(snapshots[0]).toMatchObject({ status: "error", error: "runner rejected" });
  });

  it("can replace and clear the callback without replaying earlier rounds", async () => {
    const record = await settled();
    const replacement = vi.fn<OnAgentRecordSettled>();
    manager.setOnRecordSettled(replacement);
    expect(replacement).not.toHaveBeenCalled();
    await manager.resume(record.id, "again");
    manager.setOnRecordSettled();
    await manager.resume(record.id, "without hook");
    expect(onSettled).toHaveBeenCalledOnce();
    expect(replacement).toHaveBeenCalledExactlyOnceWith(record);
  });

  it("does not invent a settled snapshot when dispose discards queued records", async () => {
    vi.mocked(runAgent).mockReturnValueOnce(new Promise(() => {}));
    spawn("holder", { isBackground: false, blocking: true });
    const queued = manager.spawnAndWait(pi, ctx, "general-purpose", "queued", { description: "queued" });
    await manager.dispose();
    await expect(queued).resolves.toBeDefined();
    expect(manager.listAgents()).toEqual([]);
    expect(onSettled).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
  });
});
