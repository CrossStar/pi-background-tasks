---
doc_id: subsystems/host-ui-and-telemetry
audience: maintainer
mode: authored
review_policy: behavioral
stability: stable
covers_surfaces: [command:bg-scheduler]
covers_sources: [extensions/background-tasks.ts, src/core/completion-receipt.ts, src/core/update-check.ts, src/extension.ts, src/ui/background-tasks-manager.ts, src/ui/digest-presentation.ts, src/ui/display-settings.ts, src/ui/footer-display.ts, src/ui/log-search.ts, src/ui/sanitize-display.ts, src/ui/schedule-presentation.ts, src/ui/scheduler-settings.ts, src/ui/terminal-log-view.ts]
---
# Host UI and telemetry

This subsystem owns the extension entrypoint, command/tool registration, footer dock, task manager UI, completion renderer, and update-available footer notice. Task lifecycle internals are owned by [background-task-runtime](background-task-runtime.md).

## Entrypoint and registration

`extensions/background-tasks.ts` re-exports `src/extension.ts`. The extension registers:

- commands: `/bg`, `/tasks`, `/bg-tasks`, `/bg-clear`, `/bg_forget`, `/bg-update`, `/jobs`, `/logs`, `/kill`;
- tools: `bg_run`, `bg_status`, `bg_logs`, `bg_kill`, `bg_forget` plus package-owned advanced tools documented elsewhere;
- shortcuts: `shift+down` and `ctrl+alt+c`;
- renderer: `background-task-notification`.

## Schedule presentation

`/schedules` and `/schedule` show a read-only scrolling view in the TUI and readable notifications in other modes. Arrow keys scroll and Enter/Escape close. Lists use collapsed summaries without run history; single schedule results retain full details. Next triggers use the schedule timezone with an explicit zone label (invalid zones fall back to labeled UTC). Failed or missing-detail tool results fall back to sanitized text bounded to 4096 characters. `bg_schedule` retains JSON model content and structured details with readable collapsed and expanded rendering. Schedule text is sanitized before display; paused and deleted definitions have no predicted next trigger. Unfinished claims are labeled outcome pending. Scheduled task rows carry an early `[S]` marker and detail metadata includes the full schedule ID and run index.

## Execution discovery

`completion-receipt.ts` checks the active owner session's full entry tree for an exact notification task ID. A recorded receipt wins even while the host is busy; otherwise delivery waits for an idle host with no pending messages. The extension installs this checker before restoring tasks and rebinds it after reload. The receipt confirms presence in the session tree, not successful model processing or stronger disk durability than Pi supplies.

Periodic five-second task discovery reports each changed error once through UI notifications when available, otherwise as a bounded console message. Messages are sanitized and limited to 2048 characters; repeated errors remain suppressed until successful discovery or a changed session/route. Shutdown and replacement invalidate in-flight reports. Provider failures still fail closed without local fallback.

Connection-ready, session-start and periodic remote restoration share sanitized, deduplicated UI failure reporting and exponential retry backoff capped at 30 seconds. `/jobs retry` requests an immediate manual retry without replaying commands. Remote retry remains enabled when scheduler integration is off. Generation, session and route checks suppress obsolete results.

Connection-ready restoration failures are reported as bounded message strings, not Error objects with stacks. Identical failures are suppressed until a successful restoration; callbacks from an obsolete hook generation or session context cannot report into the replacement session.

The host emits `sydney-kit:bg-execution:v1` synchronously for each task admission and exposes the compatible `sydney-kit:bg-hook:v1` readiness probe. Discovery errors and conflicting providers fail closed. Readiness listeners are detached on shutdown and rebound on session start; registry handoff receives the new host resolver, while admitted tasks keep their original backend. External task reruns from the dock are rejected to prevent executing an old remote command against a new target. See [execution backends v1](../api/execution-backends-v1.md).

## Footer status

`/bg-display` controls visibility of running, schedules, failed, stopped and done counts. Preferences persist in the local Pi agent directory, separate from execution routing. Hidden counts do not change seen state, notifications or the task manager. Schedule definitions (including paused, excluding deleted) refresh every five seconds, on startup and after schedule operations. Pending or failed lookups omit the count; generation and route guards discard stale responses.

The footer widget is updated on task changes and once per second while a session is active. The background-task entry remains visible: if there are no running tasks and no unseen finished tasks, it displays `bg idle · Shift↓` (or `focused` while the dock is open). An available update segment is appended. Footer text, manager titles and selected rows use the theme accent foreground without a background fill.

When visible, the footer label includes counts in this order:

1. running,
2. schedules (singular for one),
3. failed,
3. stopped (`killed`),
4. done (`completed`),
5. entry hint (`focused` while the dock is open, otherwise `Shift↓`),
6. `/bg-clear` hint when there are visible unseen finished tasks **and the dock is closed**,
7. optional update segment.

A finished badge is cleared when that task's detail view is opened, or when `/bg-clear` or its shortcut marks all currently unseen finished tasks as seen. Merely opening the list view or closing the dock does not clear badges.

## Task manager UI

For tasks with registered log sources, detail keys `[` and `]` select sources, and `m` selects a merged view. Each physical log row receives a sanitized `[label]` prefix. Source views share bounded reads, pause/follow and width-safe layout. Remote sources show their cache timestamp and retained byte intervals; omitted bytes are explicitly marked. The full remote files remain authoritative. Source selection resets when opening another task.

`/tasks`, `/bg-tasks`, and `Shift+Down` open the same overlay. Non-interactive contexts receive an error notification directing users to `/jobs`, `/logs`, `bg_status`, or `bg_logs`.


On Pi hosts that dispatch normalized mouse events (fullscreen TUI), `handleMouse` scrolls only when a wheel event is inside the rendered log body. Both wide/narrow previews and detail output use the same scrolling/follow behavior as the keyboard. Hit regions are rebuilt on render and clipped to the visible body, so headers, the task list, command viewer and clipped rows do not consume wheel events. The extension does not enable terminal mouse reporting itself; older Pi versions and normal terminal scrollback modes retain keyboard controls.

Detail output semantics:

- reads a UI-only tail buffer of 128 KiB;
- refreshes every second while following; paused views retain their buffer and count newly observed newline bytes in bounded 64 KiB increments (a `+` suffix means more bytes remain to scan);
- shows up to 12 output lines, adapting to the overlay height;
- scrolling up pauses follow and freezes the buffer;
- reaching the bottom or pressing `r` or `f` resumes follow;
- normalizes CRLF newlines and displays the latest carriage-return (`\r`) frame on each line, so single-line progress bars such as tqdm refresh instead of concatenating old frames; a trailing CR retains the visible frame until replacement text arrives;
- compact command previews and metadata are normalized to one physical row, including newline and tab whitespace, before measuring or truncating; full-command views retain explicit line breaks; original commands and log files remain unchanged for copying, rerunning and external viewing;
- missing output files and read failures are displayed in the detail box.

`v` opens a full-command view from either the list or detail. It wraps the complete command to terminal width, preserves explicit line breaks, and pages within the available height. Arrows and PgUp/PgDn scroll, Home/End jump, `y` copies the unchanged command, and Esc returns to the previous view without closing the monitor.

`/` opens a literal, case-sensitive search input. Enter searches the full file using bounded 64 KiB reads against the size observed when search starts. Queries are limited to 4096 UTF-8 bytes. A match displays a bounded 16 KiB excerpt beginning at the matched byte, with the byte offset shown; `n` and `N` find subsequent/previous matches without wrapping. Searching does not load the whole file into memory. Switching tasks, following again, or closing cancels pending search and prevents stale results replacing another task's output. `y` copies the command, `p` copies the absolute output path, and `o` opens the complete log in the host's default application. Failures remain visible inside the monitor.

## Monitor kinds in bg_run

`bg_run` accepts `kind` `shell` (default), `slurm` and `resource_session`; monitor kinds bypass shell argument preparation, forbid `command`/`isAgent:true`, and map `attach`, `logs` and `keyPattern` to the registry's monitor attachment (adding `kind:"resource_session"` for that kind). A resource_session monitor's default name is `rs <jobId> task-<N>` and its admission command text is `resource_session attach <J> task-<N>`. `bg_kill` on it reports that neither the allocation nor the task was stopped.

## Local monitor removal

The `bg_forget` tool and [`/bg_forget`](../commands/bg-forget.md) command take one exact task ID and delegate to the registry's removal of terminal local tasks or persistent remote monitors. Running local tasks are rejected even with force; no process is stopped and historical logs remain on disk. Local task success messages explicitly report terminal local removal. The tool accepts required `taskId` and optional `force`; errors throw instead of relying on UI notifications. Successful removal refreshes the footer and task list and explicitly states that remote execution continues and historical logs are retained. Neither surface falls back to remote cancellation.

## Completion rendering

`background-task-notification` renders `[bg completed]`, `[bg failed]`, `[bg killed]`, or other status with task name, id, output path, and error. The notification content itself is produced by the runtime and may trigger a follow-up turn depending on task flags.

## Update check

The update check is one-shot per extension runtime, launched after `session_start` without blocking session startup. It is skipped for `PI_BG_DISABLE_UPDATE_CHECK=1`, `PI_OFFLINE=1`, or missing installed version. The npm registry URL defaults to `https://registry.npmjs.org` and can be overridden by `PI_BG_REGISTRY_URL`. Fetch is time-boxed by `DEFAULT_UPDATE_TIMEOUT_MS` (2000 ms) and every network/status/payload failure resolves to no update segment.

When a newer semver is found, the footer segment is `⬆ v<latest> /bg-update`. `/bg-update` prints npm/git install instructions only; it never installs or self-updates.

## Telemetry display


## Reload and shutdown


On quit or session replacement (`new`, `resume`, `fork`), the extension stops session-owned tasks, detaches durable local non-agent tasks, clears polling and the status interval, releases the process registry, and closes the event service. Session start restores durable project tasks from the service without unsolicited model wake or terminal EventBus replay. Offline completions remain visible as unread tasks. Reload preserves the same registry and its existing delivery eligibility.

## Related docs

- [Shortcuts and dock](../reference/shortcuts-and-dock.md)
- [`/tasks` and `/bg-tasks`](../commands/task-manager.md)
- [`/bg-clear`](../commands/bg-clear.md)
- [`/bg-update`](../commands/bg-update.md)
- [Completion delivery](../concepts/completion-delivery.md)
- [Background task runtime](background-task-runtime.md)

## Source ownership/reference

Primary source ownership for this document is `extensions/background-tasks.ts`, `src/extension.ts`, `src/core/update-check.ts`, and `src/ui/background-tasks-manager.ts`.

## Scheduler integration switch

`/bg-scheduler on|off|status` persists `{ "enabled": boolean }` in the local agent directory file `background-tasks-scheduler.json`. Missing configuration defaults to enabled. Session start and reload read it. Off hides the schedule count, disables scheduler count polling and periodic discovery, and rejects `bg_schedule`, `/schedule`, and `/schedules` without provider calls. It preserves definitions and existing daemon jobs; ordinary task polling and session startup restoration continue. Switching invalidates stale count and discovery reports. This is separate from `/bg-display`.

## Log source discovery

`bg_run`, `bg_status`, and `bg_logs` show registered source IDs, paths, and concrete `bg_logs` examples. For example, `logs.files: ["trainer.log"]` registers `file-0`; use `bg_logs {"taskId":"<id>","source":"file-0"}`. `source` takes an ID, not a filesystem path. Invalid selectors report valid IDs without reading arbitrary files. Listings show at most 20 sources with bounded sanitized labels; structured task details retain the complete source list.

Omitting `source` selects the monitor digest when registered, otherwise shell command stdout/stderr. In task detail, `[` / `]` select sources and `m` merges them. Slurm RUNNING describes allocation state: an allocation held by `sleep infinity` can remain running after evaluation exits. The shell executor's terminal notification remains authoritative for its execution.

Digest presentation is content-neutral: it sanitizes terminal controls and displays the latest carriage-return frame, preserving process names, PIDs, source labels, timestamps, stage names and counters. It does not compute percentages, translate records or infer completion. Raw files remain unchanged. `bg_logs` stays plain text, with registry metadata and the source guide preserved.

Detail logs use one headless terminal per source, with incremental reads capped at 128 KiB per refresh and 5000 lines of scrollback. Large initial files start at a bounded tail with an omitted-byte notice; if a producer gets more than four refresh budgets ahead, replay also skips to the bounded tail with the same notice instead of lagging. File replacement or shrink resets replay. Terminal cells produce only SGR styling; a non-empty NO_COLOR disables log styling (task manager chrome is unchanged). CR, erase and cursor movement update the screen. Width follows the pane; producer width assumptions may differ, and xterm may retain wrapping on the current cursor line after a resize. Merged sources remain separate terminals. Errors fall back to plain sanitized output with a notice. Closing or switching tasks disposes terminals. bg_logs remains plain text.

## Bounded output capture

Output volume never terminates computation. Shell and agent output retains the verbatim head (20 MiB by default), one overflow notice, and a rolling tail up to 2 MiB bounded by the head cap. Source `tail` exposes recent output and is replaced atomically at most every two seconds while bytes arrive, plus on finish. The running default log view includes a truncation notice and the tail; terminal output appends an omitted-byte count and final tail before terminal publication. Exit status and completion delivery follow the process outcome. Slurm and resource_session digest budgets are unchanged. Long-running compute should write full logs to its own files and keep executor stdout to stage events; capture limits protect disk and context.
