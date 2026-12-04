---
doc_id: tools/bg_logs
audience: agent
mode: mixed
review_policy: contract
stability: stable
covers_surfaces: [tool:bg_logs]
covers_sources: []
---
# `bg_logs`

`source` selects a registered source ID; omission selects digest when present, otherwise primary output. Reads stay capped at 50 KiB (individual persistent RPC ranges are at most 49,152 bytes). Use `source: "array-3-stdout"` or `"array-3-stderr"` on a Slurm monitor to discover and read one array index without tailing every index. This syntax resolves through read-only scheduler discovery, never a caller path. Full logs remain authoritative on their execution host. Cached fallback explicitly reports its timestamp and refresh error.

<!-- pi-docs:begin name="tool-contract-bg_logs" generator="scripts/docs/generate.mjs" -->
- Label: **Background Logs**
- Source: `src/extension.ts:1259`
- Description: Read bounded output from a background task for deliberate inspection; this is not a waiting primitive. Output is capped at 50.0KB for model safety and points to the full output file when truncated.
- Root schema: `object`

| Field | Required | Type | Description | Constraints |
| --- | --- | --- | --- | --- |
| `maxBytes` | no | `number` | Maximum bytes to return, capped at 50.0KB. Default: 50.0KB. |  |
| `scheduleId` | no | `string` | Schedule ID; resolves latest run. Use bg_schedule get for event history. |  |
| `source` | no | `string` | Registered source id; defaults to digest when present, otherwise primary output. |  |
| `tail` | no | `boolean` | Read the tail of the log when true, head when false. Default: true. |  |
| `taskId` | no | `string` | Task ID or unambiguous prefix |  |

<details>
<summary>Normalized TypeBox contract</summary>


```json
{
  "properties": {
    "maxBytes": {
      "description": "Maximum bytes to return, capped at 50.0KB. Default: 50.0KB.",
      "type": "number"
    },
    "scheduleId": {
      "description": "Schedule ID; resolves latest run. Use bg_schedule get for event history.",
      "type": "string"
    },
    "source": {
      "description": "Registered source id; defaults to digest when present, otherwise primary output.",
      "type": "string"
    },
    "tail": {
      "description": "Read the tail of the log when true, head when false. Default: true.",
      "type": "boolean"
    },
    "taskId": {
      "description": "Task ID or unambiguous prefix",
      "type": "string"
    }
  },
  "required": [],
  "type": "object"
}
```

</details>
<!-- pi-docs:end name="tool-contract-bg_logs" -->

Read bounded output from a background task.

## Schema


Required fields:

- `taskId: string` — exact task id or unambiguous prefix.

Optional fields:

- `maxBytes: number` — normalized to `[1, MAX_LOG_BYTES]`, with a current cap of up to 50 KiB.
- `tail: boolean` — `true` reads the tail; `false` reads the head. Default `true`.

## When to use

Use only when output bytes are needed: after a terminal notification and you need details, when the user asks for logs, when automatic completion was disabled, or when diagnosing a concrete hang.

Do **not** repeatedly call `bg_logs` to wait for completion while a notification is pending.

## Defaults

- `maxBytes`: default bounded log size, currently up to 50 KiB.
- `tail`: `true`.

## Lifecycle

`bg_logs` is a point-in-time file read. Running tasks may append more output later; the tool does not follow or subscribe.

## Examples

```json
{"taskId":"b12345678"}
```

```json
{"taskId":"b1234","maxBytes":4096,"tail":false}
```

## Output/result

Text content is the selected output slice plus a full-output notice. If truncated:

- tail reads prepend `[Showing tail ... Full output: <path>]`,
- head reads append `[Showing head ... Full output: <path>]`.

If not truncated, the result appends `[Full output: <path>]`. Structured details:

```ts
{ task: BgTaskSnapshot, path: string, bytesRead: number, truncated: boolean, tail: boolean }
```

The `path` is the full output path relative to the task cwd, preserved for opening the complete file.

## Errors

- Missing/empty id: `Task ID is required`.
- Unknown id/prefix: `Unknown background task ID: <id>`.
- Ambiguous prefix: lists matching task ids.
- Missing output file: `Output file does not exist for <id>: <path>`.

## Runtime artifacts

Reads `.pi/tasks/<session-id>-<pid>/<task-id>.output`; does not modify output or metadata.

## Safety boundaries

Read-only, bounded, model-safe inspection. It is not a polling primitive. For the larger interactive tail buffer, use the [`/tasks`](../commands/task-manager.md) detail view.

## Related docs

- [`/logs`](../commands/logs.md)
- [`bg_status`](bg_status.md)
- [`bg_run`](bg_run.md)
- [Completion delivery](../concepts/completion-delivery.md)
- [Background task runtime](../subsystems/background-task-runtime.md)

## Source ownership/reference

Tool registration lives in `src/extension.ts`; bounded log reads are owned by [background-task-runtime](../subsystems/background-task-runtime.md).

## Log source discovery

`bg_run`, `bg_status`, and `bg_logs` show registered source IDs, paths, and concrete `bg_logs` examples. For example, `logs.files: ["trainer.log"]` registers `file-0`; use `bg_logs {"taskId":"<id>","source":"file-0"}`. `source` takes an ID, not a filesystem path. Invalid selectors report valid IDs without reading arbitrary files. Listings show at most 20 sources with bounded sanitized labels; structured task details retain the complete source list.

Omitting `source` selects the monitor digest when registered, otherwise shell command stdout/stderr. In task detail, `[` / `]` select sources and `m` merges them. Slurm RUNNING describes allocation state: an allocation held by `sleep infinity` can remain running after evaluation exits. The shell executor's terminal notification remains authoritative for its execution.

Digest presentation is content-neutral: it sanitizes terminal controls and displays the latest carriage-return frame, preserving process names, PIDs, source labels, timestamps, stage names and counters. It does not compute percentages, translate records or infer completion. Raw files remain unchanged. `bg_logs` stays plain text, with registry metadata and the source guide preserved.

## Bounded output capture

Output volume never terminates computation. Shell and agent output retains the verbatim head (20 MiB by default), one overflow notice, and a rolling tail up to 2 MiB bounded by the head cap. Source `tail` exposes recent output and is replaced atomically at most every two seconds while bytes arrive, plus on finish. The running default log view includes a truncation notice and the tail; terminal output appends an omitted-byte count and final tail before terminal publication. Exit status and completion delivery follow the process outcome. Slurm and resource_session digest budgets are unchanged. Long-running compute should write full logs to its own files and keep executor stdout to stage events; capture limits protect disk and context.
