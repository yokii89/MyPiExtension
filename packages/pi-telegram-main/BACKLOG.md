# Project Backlog

_This backlog tracks only open release-relevant work: hotfixes, bounded maintenance, live runtime verification, evidence-gated Telegram client follow-ups, and upstream Pi API blockers. Completed outcomes and validation evidence belong in `CHANGELOG.md`, not in this queue._

## P1 — Native Windows Threaded Mode Follow-Ups

Context: Native Windows smoke on the WIP `dev` build now passes for classic mode, classic ownership handoff, hot upgrade to Threaded Mode, leader/follower registration and delivery, and hot downgrade back to classic with follower disconnect. The observed downgrade status convergence can take around 10 seconds, which is acceptable for the current retry-based safety model but should remain evidence-gated if it becomes user-visible friction.

Open work:

- [ ] Capture text diagnostics if Windows classic restore/status convergence repeatedly exceeds the intended 5–15 second fallback window.
- [ ] Add a focused regression or transport/status adjustment only if new Windows evidence shows a repeatable named-pipe, lock, heartbeat, queue, or status-convergence issue.
- [ ] For every Windows connect/runtime crash report, classify the failing boundary (`owners.json` atomic write, named pipe, heartbeat, polling, queue, or status), ensure `logs.jsonl` captures enough redacted evidence before shutdown, and add a minimized regression when the failure can be simulated deterministically.

Done when: new Windows-specific runtime issues are either fixed with targeted coverage or left out of the backlog because the native smoke remains green.

## P1 — Evidence-Backed Telegram Client Follow-Ups

Context: The release should avoid speculative live-test matrices. Future Telegram-client quirks should be handled only when there is concrete evidence or a minimized fixture.

Open work:

- [ ] Capture any new Telegram client or Bot API behavior that contradicts the documented Threaded Mode contract, including a live local/autonomous `…typing` observation when convenient.
- [ ] Add a focused regression or documented client caveat only for confirmed behavior.
- [ ] Keep one-off live environment names, thread names, and operator-specific observations out of repository context unless they demonstrate a general product issue.

Done when: new client quirks are either fixed with targeted coverage or documented as evidence-backed exceptions, without keeping broad manual smoke matrices in the backlog.

## P1 — PiDesk Desktop Panel Live Verification

Context: The PiDesk panel has automated coverage for projection budgets (including host-negotiated limits and long Rich Messages), retention/page reconciliation, lifecycle races, stale setup commands across session/profile changes, and the real SDK's local IPC event/frame/error adapter. A real desktop run is still needed to verify Electron rendering, focus/scroll behavior and configuration dialogs.

Open work:

- [ ] Verify in a running PiDesk build: the compact `Telegram` thread list, selected user-message view (including long Rich Message paging), return/settings icon buttons (including tooltips, accessible names and keyboard focus) and paging controls use the native sidebar appearance in light/dark themes and at narrow/wide sidebar widths; supporting hosts omit the separate end-panel button, tab switching preserves the chosen conversation and reconnecting reuses the same tab.
- [ ] Verify dismissal isolation: closing the tab leaves the bridge polling and sending, and `/telegram-*` commands behave identically in a terminal-only `pi`.
- [ ] Verify session replacement re-attaches the panel while the bridge stays live, and that `stop()` leaves no residual refresh timer.
- [ ] Confirm real owner messages and edits appear under the correct thread for a leader and a manually started follower; classic private chat, empty history and retention notices remain clear. Verify Settings opens the Rich Draft control, reflects saved values, enables/disables live answer previews, and returns to the selected conversation; Bot configuration validates and saves through the existing Pi setup flow and no View payload carries a bot token.
- [ ] Add a minimized regression only if live evidence shows a projection, throttling, or lifecycle defect the suites do not already pin.

Done when: the acceptance list above is observed on a real desktop build, or each unverified item is documented as an explicit limitation.

## Blocked — Same-Thread Telegram `/new`

Blocked: upstream Pi core API.

Context: Threaded Mode manual followers are separate visible Pi processes. Same-thread `/new` is a different feature: replacing the current Pi session inside the same Telegram thread. Extension-only hacks are rejected because they would desynchronize Pi lifecycle/TUI semantics.

Current upstream evidence: Pi 0.80.6 safely exposes `ctx.newSession()` to registered extension commands through `ExtensionCommandContext`, including fresh-context rebinding after replacement. Telegram update and callback handlers still receive only `ExtensionContext`, and extension-origin `pi.sendUserMessage()` deliberately disables slash-command handling. An async extension bridge may become possible after the current Pi refactor, but no supported API exists yet.

Required upstream shape:

- `pi.newSession(...)` or `pi.requestSessionReplacement(...)` callable from trusted extension runtime code.
- Must use the same session-replacement path as the terminal command, including normal `session_shutdown` / `session_start` lifecycle.

Constraints:

- Do not store stale `ExtensionCommandContext`.
- Do not inject TUI input.
- Do not spawn a shadow `pi` subprocess.
- Do not mutate session files directly.
- Do not route through `pi.exec`; it is shell execution, not a Pi slash-command dispatcher.

Done when: `/new` in the current Telegram thread performs an official same-instance session replacement, preserves the thread binding, rebinds after lifecycle restart, reports success/cancellation in the same thread, and has regressions for active turns, pending Pi messages, queue state, preview cleanup, cancellation, failure, and success.
