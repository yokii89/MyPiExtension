# PiDesk Subagents panel

For PiDesk users running pi-subagents. This guide covers the first desktop panel and its session boundaries; `/agents` remains the terminal management interface.

## Open the panel

Reload the extension or restart the pi session after installing this version. In PiDesk, open **Subagents** from the right sidebar's start page or **+** menu. The extension registers it when the main session starts. The manifest contribution uses the stable id `subagents`, `activation: onSessionView`, and the `robot` icon.

The panel uses `@pidesk/view-sdk` and PiDesk's own view renderer. There is no separate frontend bundle or development server. Outside PiDesk, no desktop connection or panel is created.

## First version

- A list of the current main session's agents, including its live nested and workflow agents.
- Counts for active, completed, and failed/stopped agents. These always describe this main session, even when search or status filters narrow the list.
- Search by description, type, name/handle, or id; filter by status. Active agents sort first, followed by newest first.
- Up to 50 agents per page, with previous/next navigation. Pagination also respects the Host's advertised option limit.
- Select a task to read its status, elapsed time as of the latest update, tool-call count, own token count, and output/error preview. Token counts exclude descendants and cache reads, so a parent and its child are not counted twice.
- **刷新** reloads the snapshot. Agent lifecycle changes and output streaming update the panel through the SDK frame scheduler, at most four frames per second.
- **停止所选任务** asks for confirmation before stopping a running or queued top-level task. Nested/workflow children name their owner and remain controlled by that owner. Stopping may take time if a tool call does not respond immediately to cancellation.

Long descriptions and output are visibly clipped to stay within the View protocol budget. Use `get_subagent_result` for a complete result and `/agents` for the full conversation viewer. Reading an output in the desktop panel does not consume the main agent's completion notification.

## Session isolation

Two identities have different purposes:

- The SDK connection's Host-injected `sessionId` routes the panel to a PiDesk session. The extension does not replace it with a pi transcript UUID. A connection with no Host session, or a worker-role connection, cannot publish this panel globally.
- An agent's `rootSessionId` identifies the pi main session that created it. Every snapshot filters on exact equality with the current main session's `sessionManager.getSessionId()` **before** building lists, details, and counts. Working-directory equality never establishes ownership.

Agent-tool, cross-extension RPC, direct mention, scheduled and workflow spawns record this ownership; nested spawns inherit their parent's root. RPC callers cannot supply another root id to the trusted spawn path.

Changing the selected main session in PiDesk shows that session's registered panel. Rebinding an extension activation resets search, selection, and pending stop confirmation. Old view events, late opens and pending frame deliveries cannot act on the new binding. Closing/hiding a panel tab follows PiDesk's native launcher behavior and does not itself stop agents. The extension's existing pi session shutdown behavior is unchanged.

On reload/resume, completed top-level records are restored from this session's `subagents:record` entries, with the latest entry per id winning. Live records override saved snapshots. Only entries with explicit matching ownership are included: old entries without `rootSessionId`, and source-session entries copied into a fork, are not attributed to the new session. Nested/workflow history is not newly persisted by this panel.

## Lifecycle

The main session's `session_start` acquires a refcounted process View client and registers the panel with `superviseSlot`. The SDK owns reconnection/backoff and frame coalescing. Registration uses `resolveContributionKey("subagents")` when PiDesk injects a Catalog binding.

`session_shutdown` aborts pending opens, stops frame scheduling and the slot supervisor, removes bus subscriptions, and releases only this extension's client reference. Other extensions sharing the View connection retain their references.

## Verification

`test/desktop-panel.test.ts` checks ownership, saved history, fork isolation, counts, filters, pagination and payload budgets. `test/desktop-panel-host.test.ts` uses the real SDK against a local pipe/socket Host fixture to check routing, coalescing, actions, reconnects and cleanup.

For an interactive PiDesk smoke test:

1. Start two main sessions in the same directory and launch agents in both.
2. Open Subagents in A: only A's agents and counts should appear. Switch to B and verify the inverse; switch back to A and check the latest state.
3. Complete/fail an agent in the inactive session and confirm it never appears in the active session's list or detail.
4. Search/filter/select a task, request stop, and confirm it. The other session's agents must keep their state.
5. Hide and reopen the panel, reload/resume the session, and interrupt/reconnect the View transport. Confirm there is one stable Subagents tab and no duplicate updates.
