---
doc_id: commands/bg-forget
audience: user
mode: authored
review_policy: contract
stability: evolving
covers_surfaces: [command:bg_forget, tool:bg_forget]
covers_sources: []
---
# `/bg_forget`

Forget one terminal local task or persistent remote monitor without stopping any process.

The AI can call the `bg_forget` tool with `{ "taskId": "<exact-full-id>", "force": false }`. `taskId` is required; `force` is optional and defaults to false. The tool shares the command's local-only registry operation and all identity and ownership checks below. It returns a task snapshot and message in details, plus text confirming that remote execution continues and historical logs are retained. Failures throw tool errors without removing monitoring. Successful removal refreshes the footer and task list. The slash command remains available for direct user invocation.

## Usage

```text
/bg_forget <exact-task-id> [--force]
```

Use the complete ID shown by `/jobs` or `/tasks`. Prefixes and multiple IDs are not accepted. The task must belong to the current Pi session. Local tasks must be terminal (`completed`, `failed`, or `killed`); running local tasks are rejected even with `--force`. Terminal local removal retains logs and metadata and suppresses restoration in the current process registry (including reload). A fresh Pi process may rediscover durable local records. No process is killed. Remote tasks must have a captured persistent external execution identity; legacy spawn-only remote tasks are not eligible.

For remote monitors, forgetting removes the selected task from the local registry, footer and task list, stops its monitoring, and stores a local exclusion record so matching remote discovery cannot restore it. Matching includes the owning session, execution endpoint, remote working directory and task incarnation, not just the visible ID. Historical logs and task metadata remain available on disk.

**Forgetting monitoring does not stop the remote task.** The command sends no remote request, does not reconnect SSH, and does not modify the remote task record or invent a terminal status. Already-submitted completion notifications cannot be retracted. An in-flight request may finish, but its result cannot revive forgotten monitoring or initiate a new completion notification.

Missing records, ENOENT, disconnections and transient query failures never automatically forget tasks. Use this command only when you deliberately want to stop monitoring that exact task.

## Errors

An unknown or partial ID, foreign owner, unsupported execution type, or failure to persist the local exclusion is reported explicitly. If persistence fails, monitoring remains in place. An admission still awaiting its first confirmed remote record requires explicit `--force`. This removes only the pending in-memory monitor and blocks its in-flight admission response from reattaching it. No durable exclusion is written: the provisional start timestamp cannot identify the actual remote incarnation. Later discovery of a valid remote record may restore monitoring. `--force` retains all owner, endpoint, working-directory and exact-ID checks; confirmed monitors retain normal durable exclusion behavior. For monitors retained from older extension versions, the command uses the validated in-memory monitor and captured client identity. Neither the remote `record.json` nor local `.output.json` is required. The exclusion retains the exact in-memory start timestamp; it is not an ID-wide exclusion and does not suppress a subsequently discovered task with a different timestamp. It does not recreate missing metadata.

## Loading the feature

After updating the plugin, run `/reload` in the owning Pi session, then run the forget command there. The process registry retains tasks and captured backend APIs across reload; acquisition updates its methods, rewraps clients using their captured endpoint and working directory, and invalidates prior polling generations before rebinding the host. This lets an already-monitored unavailable task be forgotten while SSH remains disconnected. Already-started adapter work from an older extension version can finish, but stale results must not update monitoring or publish a completion. A command cannot recall notifications already submitted to Pi.

## Related commands

- [`/bg-clear`](bg-clear.md) clears finished footer badges only.
- [`/kill`](kill.md) controls task lifetime; it is not a local-monitor cleanup operation.
- [`/tasks`](task-manager.md) opens the monitor.
