---
doc_id: PERSISTENT-REMOTE
audience: maintainer
mode: authored
review_policy: behavioral
stability: stable
covers_surfaces: []
covers_sources: [src/core/persistent-runtime.ts, src/core/remote-persistent.ts]
---
# Persistent remote execution

## Protocol 2 upgrade

The stable roots remain `~/.pi/background-tasks` locally and `~/.pi/background-tasks-remote` remotely. On Linux, ensure automatically replaces an authenticated protocol-1 daemon after checking its current-user PID, daemon entrypoint and service root through /proc. Only that daemon receives SIGTERM; old supervisors keep running. Legacy records remain untouched, invisible to all sessions, and receive no notifications. Unsupported or unidentifiable daemons require explicit operator recovery. Runtime assets remain installed by digest.

Providers optionally expose `persistent` start/get/list/cancel/logs methods alongside the legacy spawn method. The registry captures provider identity, cwd, and bound methods synchronously before admission. A persistent admission error never selects the legacy spawn or local runner. Ambiguous starts retain their original ID and are queried rather than resubmitted.

Remote output paths are opaque. Log data is canonical base64; offsets and lengths count bytes. The registry downloads chunks of at most 49,152 bytes into `.pi/tasks/remote/<sha256(JSON.stringify([provider.id,cwd,ownerSession]))>/<id>.output`. Existing file length is the resume offset. Terminal publication waits until `min(outputBytes, capturedOutputLimit(cap))` bytes are cached. The shared limit includes the head cap, up to 2 MiB of final tail, and a small notice allowance; main output is append-only even when its rolling `tail` source is atomically replaced. Interrupted or malformed responses leave the task monitored with a diagnostic.

On session start and `sydney-kit:bg-persistent-ready:v1`, fresh synchronous discovery supplies a provider for listing its cwd. Newly discovered tasks preserve their original notification preferences and catch up unacknowledged completions only in their owning session; terminal EventBus events are not replayed. Existing tasks rebind to the current provider when route, directory, owner and local cache identity match. Task IDs colliding across endpoints, directories, or local tasks are rejected. Shutdown detaches monitoring without cancellation.

## Mirror transport and memory

Protocol 2 adds `mirrorLogs(id, offset, maxBytes, ownerSession?, source?)`, a source-ID-only operation capped at 512 KiB. It uses the same ownership and cursor validation as `logs`; ordinary/model-facing reads retain their 49,152-byte RPC cap. A 4 MiB window needs eight data transfers rather than 86. Providers without the optional method use their ordinary bounded range API. In-memory source windows are released at terminal state, forget and host detach; release generations prevent in-flight synchronization from repopulating released buffers. Disk mirrors remain available.

Both packages must be installed together: sydney-kit accepts only protocol-2 bundles. sydney-kit validates the bridge `ensure` identity but forwards requests and capability fields unchanged; the remote bridge itself refuses `kind:"resource_session"` starts unless the running daemon advertises `resourceSession: 1` (see [persistent runtime](subsystems/persistent-runtime.md)). A remote daemon started by an earlier bundle must be upgraded by stopping only that daemon process (its supervisors keep running); nothing restarts it automatically. Old local and remote service tasks keep running, but are invisible and receive no completion notifications through the new extension.

## Explicit local forgetting

[`/bg_forget`](commands/bg-forget.md) removes local monitoring only. It uses the client identity captured at admission, even while SSH is disconnected or another route is selected. It never calls persistent start/get/list/cancel/logs, changes remote files, or declares the task completed. Cached logs are preserved. Durable local exclusions match full task identity and are consulted during remote discovery; a missing remote record or transient query error is not an exclusion.

The mutable `sydney-kit:bg-hook:v1` request still receives `available:true`. Setting `includePersistentRuntime:true` additionally returns `runtimeBundle:{protocol:2,sha256,files}` or an explicit `error`. Files are UTF-8 strings for exactly daemon.mjs, shared.mjs, supervisor.mjs, windows-tree.mjs, remote-bridge.mjs, log-sources.mjs, slurm-watch.mjs, cron.mjs, and scheduler.mjs. Assets are lazily read relative to this package, cached only after successful loading, and contain no authentication files or environment. The digest is SHA256 over UTF-8 `JSON.stringify(Object.fromEntries(Object.entries(files).sort(([a],[b])=>a.localeCompare(b))))`.

## Operational runtime upgrade order

After updating the plugin, every Pi process connected to the remote must `/reload` or exit. Reloaded sessions rebind existing monitors to the current provider runtime without restarting tasks or replaying commands. Route, remote cwd, owner and cache root must match; discovery retries the rebind when SSH becomes ready later. Unreloaded processes cannot be repaired by this code.

Before stopping the old daemon, sample `ps -u "$USER" -o args | grep 'background-tasks-runtime/.*/remote-bridge.mjs'` over about 15 seconds and confirm that only the current runtime hash appears. Once no old-runtime bridges remain active, send one SIGTERM to the old daemon PID. Detached supervisors and tasks continue; the next request starts the current daemon.
