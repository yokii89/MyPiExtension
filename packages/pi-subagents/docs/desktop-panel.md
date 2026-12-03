# PiDesk Subagents workspace

For PiDesk users running pi-subagents. This guide covers the desktop relationship graph, conversation stream and session boundaries; `/agents` remains the terminal management interface.

## Open the workspace

Reload the extension or restart the pi session after installing this version. In PiDesk, open **Subagents** from the right sidebar's start page or **+** menu. The static Catalog entry is available before the main session starts, including when installed through this monorepo's root package: `src/index.pidesk.json` accompanies the extension entrypoint and mirrors the standalone package's `pidesk` declaration. Both use the stable id `subagents`, `activation: onSessionView`, and the `robot` icon. Opening the entry starts or reuses the main session and waits for its live workspace registration. Closing the tab hides it; the Catalog entry remains available to reopen it.

The workspace uses `@pidesk/view-sdk` and PiDesk's view renderer. It requires the Host's `view-agent-workspace` capability, checked after the connection handshake. An older Host receives an upgrade message; upgrade PiDesk and reopen the session. Outside PiDesk, no desktop connection or panel is created. The workspace uses the published `@pidesk/view-sdk` `^0.7.0`; npm installs it with the consumer package. Historical local SDK snapshots are documented in the repository's `vendor/README.md`.

## Graph and conversation

- The graph includes the main agent and this main session's agents, including live and saved nested and workflow children. Edges use explicit `parentAgentId` values; unavailable ancestors are reported rather than inferred. Workflow ownership is shown separately in task metadata.
- Nodes show state, elapsed time in a compact spaced form (for example, `7 m 59 s`), tool-call count (for example, `79 次工具调用`) and own tokens (for example, `155.47 K Token`). Compact token values are truncated to two decimal places. Token counts exclude descendants and cache reads, so parent and child rows do not double-count their spend. The main node shows the current model and running/idle state.
- Initially, the earliest active child is selected, or the main agent if none is active. Explicit selections remain selected while available, including after completion or a task-page change.
- Select a node to read its user and assistant messages, thinking, tool input/output, visible notices and errors. PiDesk reuses its main conversation message components, including user bubbles, assistant Markdown, collapsed thinking and tool groups. Selecting a child subscribes to its live session; completion, selection changes and shutdown detach the listener. Reading a transcript never consumes the main agent's completion notification or executes a tool.
- Graph pages contain up to 50 tasks, plus the selected task and ancestors that fit. The Host's array, node and serialized-message limits may reduce page size. Task navigation keeps agents reachable when the graph must use smaller pages.
- Conversation windows contain up to 100 events, subject to the same Host limits. **加载更早记录** replaces the window with earlier events; **返回最新记录** resumes the latest window. The Host owns graph layout, scrolling, tool expansion and follow state.
- Lifecycle and stream events refresh through the SDK frame scheduler, at most four frames per second. Only the selected conversation is subscribed to: its live callbacks resolve that agent directly, and partial tool updates are formatted when the next frame is projected. Unchanged conversation projections are reused while other agents update the graph; historical message projections are reused during streaming, with live message events invalidating their own cached projection. Main-session text/tool events do not schedule a child-conversation frame; main lifecycle and model changes still update the graph.
- The workspace has no refresh, stop-selected-task or end-panel footer buttons. Use `/agents` to manage running tasks; nested/workflow children name their owner. Close the sidebar tab to hide the workspace without stopping agents.

Long messages and tool input/output are split into UTF-8-safe continuation events before sending a frame. All text remains reachable through **加载更早记录**; the panel reports when it is showing fragments or only a window of the conversation. Graph packing reserves room for a complete fragment so a tight frame budget cannot discard its suffix. If even a minimal workspace cannot fit the Host's limits, the panel shows a compact diagnostic instead.

## Saved conversations

Live sessions are projected from their current branch, including streaming updates. Once an in-memory child session is unavailable, the panel may read its trusted, saved `sessionFile` asynchronously. This is a read-only parse into an in-memory session tree; it does not reopen an executing agent.

Saved child transcripts require an explicit `pidesk:view-owner` marker with `panelId: subagents` and the current main session's `rootSessionId`. Missing or mismatched ownership is reported without displaying the transcript. Newly created/reopened child sessions receive the marker from the agent manager. Old files without a marker are not silently attributed to the current session.

A file larger than 16 MiB or with an invalid branch structure is rejected. Malformed JSON lines may be skipped with a warning when the remaining branch is valid. The selected saved projection retains all events and full content/input strings. The panel additionally caches at most four complete saved projections of at most 4 MiB and 4,000 events each; larger projections are read again after switching away and back instead of dropping earlier records. Cache entries are scoped by owner and file, and a resumed live session invalidates its saved projection.

Nested agents still do not persist full pi sessions by default. When no complete transcript remains, the workspace displays any retained original task, result and error, with an availability notice. An empty or missing transcript is never presented as a successful complete conversation.

## Session isolation

Two identities have different purposes:

- The SDK connection's Host-injected `sessionId` routes the panel to a PiDesk session. The extension does not replace it with a pi transcript UUID. A connection with no Host session, or a worker-role connection, cannot publish this panel globally.
- An agent's `rootSessionId` identifies the pi main session that created it. Every snapshot filters on exact equality with the current main session's `sessionManager.getSessionId()` before building graph nodes and details. Working-directory equality never establishes ownership.

Agent-tool, cross-extension RPC, direct mention, scheduled and workflow spawns record this ownership; nested spawns inherit their parent's root. RPC callers cannot supply another root id to the trusted spawn path.

Changing the selected main session in PiDesk shows that session's registered workspace. Rebinding resets selection, paging cursors and pending stop confirmation. Old view events, late opens, pending history reads and frame deliveries cannot act on the new binding. Closing/hiding a panel tab follows PiDesk's launcher behavior and does not itself stop agents. The extension's existing pi session shutdown behavior is unchanged.

Terminal snapshots for actual top-level, nested and workflow-owned agents are saved as `subagents:record` entries in the root main session. This covers fresh spawns, foreground/background resumes and queued paths that reach a terminal state while retaining their record. The existing schema retains ownership, the original task, result, error, own statistics and any existing `sessionFile`.

On reload/resume, `sessionDesktopAgents` reads saved snapshots only from the current branch and requires explicit `rootSessionId` equality with the current main session. The last saved entry per id wins, and matching live records override saved snapshots. Old entries without `rootSessionId`, source-session entries copied into a fork and entries on other branches are excluded.

Saved snapshots populate historical graph nodes without recreating live `AgentRecord` instances or extending workflow scheduling recovery. Workflow journal replay alone creates neither an `AgentRecord` nor a graph node. History never saved by older versions cannot always be backfilled.

## Lifecycle

The main session's `session_start` acquires a refcounted process View client and registers the workspace with `superviseSlot`. The SDK owns reconnection/backoff and frame coalescing. Registration uses `resolveContributionKey("subagents")` when PiDesk injects a Catalog binding.

`session_shutdown` aborts pending opens, disposes the selected conversation, stops frame scheduling and the slot supervisor, removes bus and main-session subscriptions, and releases only this extension's client reference. Other extensions sharing the View connection retain their references.

## Verification

`test/perf/desktop-conversation.perf.test.ts` guards historical tool-argument serialization counts, deferred partial-tool formatting, unchanged selected-conversation reuse and cache invalidation on branch and stream changes. `test/desktop-panel.test.ts` checks ownership, saved records, fork isolation, selection, graph/event pagination and payload budgets. `test/desktop-conversation.test.ts` checks live projection, saved-history ownership, cache invalidation and stale-read rejection. `test/desktop-panel-host.test.ts` uses the real SDK against a local pipe/socket Host fixture to check capability negotiation, routing, coalescing, actions, history loading, reconnects and cleanup. `test/record-settled.test.ts` covers per-run settlement, queued cancellation and persistence-hook failures. `test/owned-record-history.test.ts` reloads real main-session files to check nested/workflow history, resumed results, graph edges and top-level access boundaries.

For an interactive PiDesk smoke test:

1. Start two main sessions in the same directory and launch agents in both.
2. Open Subagents in A: only A's graph and conversation should appear. Switch to B and verify the inverse; switch back to A and check the latest state in the same Subagents tab. Complete a task in inactive A before returning and confirm its update is retained.
3. Select main, a running child and a nested/workflow child. Check streaming text, tool states and control ownership. Complete/fail an agent in the inactive main session and confirm it never appears in the active workspace.
4. Load earlier records, return to the latest window, change graph pages and switch nodes. Check that selected conversations and the Host's reading/follow state behave as expected.
5. Verify the footer has no refresh, stop-selected-task or end-panel buttons, and that both the docked and expanded conversation use the main chat's message and tool UI. Stop an agent through `/agents` and check the workspace updates automatically.
6. Hide and reopen the panel through **+**, including after switching between A and B. End an idle test session's pi process, confirm **Subagents** remains in the Catalog, and reopen it to activate the saved session without manually restarting it. Reload/resume the session and interrupt/reconnect the View transport. Confirm one stable Subagents tab, owned saved conversations and no duplicate listeners or updates.
7. Connect an older Host without workspace support and verify the upgrade message without extension action buttons.
