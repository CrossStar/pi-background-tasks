---
doc_id: tools/bg_status
audience: agent
mode: mixed
review_policy: contract
stability: stable
covers_surfaces: [tool:bg_status]
covers_sources: []
---
# `bg_status`

<!-- pi-docs:begin name="tool-contract-bg_status" generator="scripts/docs/generate.mjs" -->
- Label: **Background Status**
- Source: `src/extension.ts:1206`
- Description: Inspect one background task or list all running/recent background tasks. This is a point-in-time inspection tool, not a waiting primitive.
- Root schema: `object`

| Field | Required | Type | Description | Constraints |
| --- | --- | --- | --- | --- |
| `taskId` | no | `string` | Optional task ID or unambiguous prefix. If omitted, all running/recent tasks are returned. |  |

<details>
<summary>Normalized TypeBox contract</summary>


```json
{
  "properties": {
    "taskId": {
      "description": "Optional task ID or unambiguous prefix. If omitted, all running/recent tasks are returned.",
      "type": "string"
    }
  },
  "required": [],
  "type": "object"
}
```

</details>
<!-- pi-docs:end name="tool-contract-bg_status" -->

Inspect one background task or list all running/recent tasks.

## Schema


Optional fields:

- `taskId: string` — exact task id or unambiguous prefix. If omitted, all retained tasks are returned.

## When to use

Use for deliberate point-in-time inspection: the user asks for an update, completion handling was disabled, or there is concrete evidence a task is hung.

Do **not** use `bg_status` as a polling or waiting primitive. A `running` result is not an instruction to call it again, and a terminal notification does not need reconfirmation.

## Defaults

No `taskId` means list all tasks retained by this extension runtime.

## Lifecycle

Returns current snapshots. Status values are exactly `running`, `completed`, `failed`, and `killed`.

## Examples

```json
{}
```

```json
{"taskId":"b1234"}
```

## Output/result

Text content uses the same snapshot formatting as [`/jobs`](../commands/jobs.md), including output path. Structured details are:

```ts
{ tasks: BgTaskSnapshot[] }
```

Each snapshot includes delivery flags, notification state, optional telemetry reported by the task, and optional error. Read-only monitors carry their `slurm` attachment and their text line is prefixed `[monitor slurm <J>]` or `[monitor resource_session <J> task-<N>]`.

## Errors

- Missing id is only possible when an empty string is supplied: `Task ID is required`.
- Unknown id/prefix: `Unknown background task ID: <id>`.
- Ambiguous prefix: lists matching task ids.

Tool execution rejects loudly; there is no silent fallback to an empty list.

## Runtime artifacts

Read-only in-memory snapshots. It does not read or write `.pi/tasks` files.

## Safety boundaries

Inspection only. Not a polling primitive, not a wait loop, and not a task-control operation.

## Related docs

- [`/jobs`](../commands/jobs.md)
- [`bg_logs`](bg_logs.md)
- [`bg_run`](bg_run.md)
- [Completion delivery](../concepts/completion-delivery.md)
- [Background task runtime](../subsystems/background-task-runtime.md)

## Source ownership/reference

Tool registration lives in `src/extension.ts`; snapshots and task resolution are owned by [background-task-runtime](../subsystems/background-task-runtime.md).

## Log source discovery

`bg_run`, `bg_status`, and `bg_logs` show registered source IDs, paths, and concrete `bg_logs` examples. For example, `logs.files: ["trainer.log"]` registers `file-0`; use `bg_logs {"taskId":"<id>","source":"file-0"}`. `source` takes an ID, not a filesystem path. Invalid selectors report valid IDs without reading arbitrary files. Listings show at most 20 sources with bounded sanitized labels; structured task details retain the complete source list.

Omitting `source` selects the monitor digest when registered, otherwise shell command stdout/stderr. In task detail, `[` / `]` select sources and `m` merges them. Slurm RUNNING describes allocation state: an allocation held by `sleep infinity` can remain running after evaluation exits. The shell executor's terminal notification remains authoritative for its execution.

## Bounded output capture

Output volume never terminates computation. Shell and agent output retains the verbatim head (20 MiB by default), one overflow notice, and a rolling tail up to 2 MiB bounded by the head cap. Source `tail` exposes recent output and is replaced atomically at most every two seconds while bytes arrive, plus on finish. The running default log view includes a truncation notice and the tail; terminal output appends an omitted-byte count and final tail before terminal publication. Exit status and completion delivery follow the process outcome. Slurm and resource_session digest budgets are unchanged. Long-running compute should write full logs to its own files and keep executor stdout to stage events; capture limits protect disk and context.
