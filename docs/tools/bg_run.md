---
doc_id: tools/bg_run
audience: agent
mode: mixed
review_policy: contract
stability: stable
covers_surfaces: [tool:bg_run]
covers_sources: []
---
# `bg_run`

`bg_run` has three kinds. Omitted `kind` (or `"shell"`) runs a command; `"slurm"` and `"resource_session"` attach strictly read-only monitors to existing scheduler work.

Use `kind: "slurm"`, `attach: {jobId: "42", arrayTaskId?: 3}`, and a concise `name` to monitor an existing allocation. Do not supply `command` or `isAgent:true`. Optional `logs: {files: ["logs/train.log"], extra: ["runs/**/*.log"]}` selects full logs; globs resolve relative to execution cwd and include later files. `keyPattern` customizes the case-insensitive digest filter. It is limited to 256 characters and rejects quantifiers, groups and backreferences; use literal alternatives or character classes. Matching sees at most 300 characters per line. A persistent remote provider is required unless `localSlurm:true` explicitly selects a local Slurm installation. There is no submission or automatic local fallback. Duplicate active attachments in the same service and owner return the existing monitor. Stop only stops monitoring, never the allocation.

Use `kind: "resource_session"`, `attach: {jobId: "4242", logDirectory: "/abs/tool/logs/job_4242", taskNumber: 3}` to follow one task started with `session.py run` inside a resource_session allocation; the allocation stays RUNNING after the task ends, so a plain `slurm` monitor cannot signal completion. `logDirectory` must be absolute (status reports it as `log_directory`) and `taskNumber` a positive integer; `arrayTaskId`, `command` and `isAgent:true` are rejected. The default name is `rs <jobId> task-<N>`. `<logDirectory>/task-<N>.log` is registered automatically as source `task-<N>` (also when it appears later); `logs` and `keyPattern` work as for slurm. Completion comes from `<logDirectory>/last_task.json`, read about every four seconds: a `task-<N>.log` record with integer `exit_code` completes (0) or fails (`task-N exit_code=X`) after a ten-second settle and final log read; `stopped:true` fails with `task-N stopped via stop-task`; a record for a later task before task N's record was observed fails as undeterminable (the later code is never attributed to N); terminal allocation accounting before any task-N record fails with `allocation <J> ended (<STATE>) before task-N completion record` after settle and one re-check. Unreadable or partial JSON is transient (diagnostic after two minutes, never failure); a missing task log is only a diagnostic. The monitor never runs `srun`, contacts the session socket, stops tasks or cancels jobs. Provider rules, deduplication (same owner, jobId and taskNumber) and kill semantics match slurm; kill and timeout stop monitoring only. The persistent daemon (local or remote) must advertise `resourceSession: 1`; an older still-running daemon is refused with `RESOURCE_SESSION_UNSUPPORTED` and an upgrade instruction (stop only that daemon process; supervisors and tasks keep running; the next request starts the current daemon). The request is not sent and nothing is restarted automatically.

Omitted `kind` means shell execution and requires `command` plus boolean `isAgent`; a missing name is derived by argument preparation. Shell tasks also accept `logs`. Delivery flags, description and timeout apply to all kinds. Monitor timeouts terminate monitoring only.

Execution uses the provider captured at admission, or the local shell if none is selected. External backends support only `isAgent:false`; discovery and transport failures never fall back locally. Logs remain in the local runtime directory. An unverified remote outcome is reported as failed, not killed. See [execution backends v1](../api/execution-backends-v1.md).

<!-- pi-docs:begin name="tool-contract-bg_run" generator="scripts/docs/generate.mjs" -->
- Label: **Background Run**
- Source: `src/extension.ts:1027`
- Description: Start a named long-running shell command or attach a read-only Slurm or resource_session task monitor in the background and return immediately with a task ID and output path. By default, completed, failed, or killed terminal state is delivered automatically as <background-task-notification> and starts a follow-up agent turn; do not sleep or poll merely to wait. Output is written to .pi/tasks and model-visible logs are bounded to 50.0KB.
- Root schema: `object`

| Field | Required | Type | Description | Constraints |
| --- | --- | --- | --- | --- |
| `attach` | no | `object` | Required for slurm and resource_session; forbidden for shell. |  |
| `attach.arrayTaskId` | no | `number` | slurm only: array index. |  |
| `attach.jobId` | yes | `string` | Slurm job ID (for resource_session: the allocation job ID). |  |
| `attach.logDirectory` | no | `string` | resource_session only, required: absolute allocation log directory (status log_directory). |  |
| `attach.taskNumber` | no | `number` | resource_session only, required: task number N whose task-N.log and completion record are monitored. |  |
| `command` | no | `string` | Shell command; required for shell kind, forbidden for slurm and resource_session |  |
| `description` | no | `string` | Optional longer human-readable context for the task |  |
| `isAgent` | no | `boolean` | Required for shell commands. Set true only for LLM/agent processes; false for scripts, tests, servers and ordinary commands. Slurm and resource_session monitors always use false. |  |
| `keyPattern` | no | `string` | Case-insensitive digest key-line regular expression. |  |
| `kind` | no | `string` | shell (default) runs command; slurm monitors an existing Slurm job; resource_session monitors one task of a resource_session allocation. | enum `shell` \| `slurm` \| `resource_session` |
| `localSlurm` | no | `boolean` | Explicitly allow a local Slurm installation; never falls back from remote. |  |
| `logs` | no | `object` |  |  |
| `logs.extra` | no | `string[]` |  |  |
| `logs.files` | no | `string[]` |  |  |
| `name` | no | `string` | Short human-readable task name; defaults to the Slurm job id (slurm) or "rs <jobId> task-<N>" (resource_session). |  |
| `notifyOnCompletion` | no | `boolean` | Whether to deliver the durable terminal notification. Default: true; disable only when deliberately taking over completion monitoring. |  |
| `timeoutSeconds` | no | `number` | Optional timeout; task is failed and killed when exceeded |  |
| `triggerOnCompletion` | no | `boolean` | Whether that notification should automatically trigger a follow-up agent turn. Default: true for bg_run; requires notifyOnCompletion. |  |

<details>
<summary>Normalized TypeBox contract</summary>


```json
{
  "properties": {
    "attach": {
      "description": "Required for slurm and resource_session; forbidden for shell.",
      "properties": {
        "arrayTaskId": {
          "description": "slurm only: array index.",
          "minimum": 0,
          "multipleOf": 1,
          "type": "number"
        },
        "jobId": {
          "description": "Slurm job ID (for resource_session: the allocation job ID).",
          "pattern": "^\\d+$",
          "type": "string"
        },
        "logDirectory": {
          "description": "resource_session only, required: absolute allocation log directory (status log_directory).",
          "type": "string"
        },
        "taskNumber": {
          "description": "resource_session only, required: task number N whose task-N.log and completion record are monitored.",
          "minimum": 1,
          "multipleOf": 1,
          "type": "number"
        }
      },
      "required": [
        "jobId"
      ],
      "type": "object"
    },
    "command": {
      "description": "Shell command; required for shell kind, forbidden for slurm and resource_session",
      "type": "string"
    },
    "description": {
      "description": "Optional longer human-readable context for the task",
      "type": "string"
    },
    "isAgent": {
      "description": "Required for shell commands. Set true only for LLM/agent processes; false for scripts, tests, servers and ordinary commands. Slurm and resource_session monitors always use false.",
      "type": "boolean"
    },
    "keyPattern": {
      "description": "Case-insensitive digest key-line regular expression.",
      "type": "string"
    },
    "kind": {
      "description": "shell (default) runs command; slurm monitors an existing Slurm job; resource_session monitors one task of a resource_session allocation.",
      "enum": [
        "shell",
        "slurm",
        "resource_session"
      ],
      "type": "string"
    },
    "localSlurm": {
      "description": "Explicitly allow a local Slurm installation; never falls back from remote.",
      "type": "boolean"
    },
    "logs": {
      "properties": {
        "extra": {
          "items": {
            "type": "string"
          },
          "type": "array"
        },
        "files": {
          "items": {
            "type": "string"
          },
          "type": "array"
        }
      },
      "required": [],
      "type": "object"
    },
    "name": {
      "description": "Short human-readable task name; defaults to the Slurm job id (slurm) or \"rs <jobId> task-<N>\" (resource_session).",
      "type": "string"
    },
    "notifyOnCompletion": {
      "description": "Whether to deliver the durable terminal notification. Default: true; disable only when deliberately taking over completion monitoring.",
      "type": "boolean"
    },
    "timeoutSeconds": {
      "description": "Optional timeout; task is failed and killed when exceeded",
      "type": "number"
    },
    "triggerOnCompletion": {
      "description": "Whether that notification should automatically trigger a follow-up agent turn. Default: true for bg_run; requires notifyOnCompletion.",
      "type": "boolean"
    }
  },
  "required": [],
  "type": "object"
}
```

</details>
<!-- pi-docs:end name="tool-contract-bg_run" -->

Start a named long-running shell command, or a read-only monitor, in the background and return immediately.

## Schema

The JSON schema above is deliberately permissive (every field optional); per-kind rules are enforced at execution and repeated by the persistent daemon.

- Shell (`kind` omitted or `"shell"`): `command: string` and `isAgent: boolean` are required (`true` only for LLM/agent processes such as child `pi -p ...` or `pi --mode json ...`); `attach` is forbidden. `name` should be a concise 2-6 word label; argument preparation derives a missing name from `description` or `command`.
- `"slurm"`: `attach.jobId` (digits) required, optional `attach.arrayTaskId`; `command` and `isAgent:true` forbidden; `logDirectory`/`taskNumber` forbidden.
- `"resource_session"`: `attach.jobId`, absolute `attach.logDirectory` and positive integer `attach.taskNumber` required; `arrayTaskId`, `command` and `isAgent:true` forbidden.
- Monitors accept `logs`, `keyPattern` and `localSlurm`.

Optional fields for all kinds: `name`, `description`, `timeoutSeconds`, `notifyOnCompletion`, `triggerOnCompletion`.

## When to use

Use for long-running tests, builds, servers, watchers, sleeps, and child agent work. Do not use normal foreground shell tools for commands expected to outlive the current turn.

For an Anthropic child `pi`, keep normal extension discovery enabled. Do not pass `--no-extensions` unless the command also explicitly loads this package's `extensions/anthropic-attribution.ts` with `-e`/`--extension`.

## Defaults

- `notifyOnCompletion`: `true`.
- `triggerOnCompletion`: `true`.
- `timeoutSeconds`: absent means no timeout.
- `isAgent`: no default in the tool contract; callers must provide a boolean. It is not inferred from command text.

## Lifecycle

The tool returns a task id, current `running` status, pid if known, output path, and completion-delivery guidance. Terminal statuses are exactly `completed`, `failed`, or `killed`. With default delivery, terminal state is sent as `<background-task-notification>` and starts a follow-up agent turn; after launching, do not sleep or poll merely to wait.

## Examples

```json
{"name":"Docs build","command":"npm run docs","isAgent":false}
```

```json
{"name":"Child summary","command":"pi -p 'summarize changes'","isAgent":true,"timeoutSeconds":600}
```

```json
{"kind":"resource_session","attach":{"jobId":"4242","logDirectory":"/shared/resource_session/logs/job_4242","taskNumber":3},"keyPattern":"loss|eval|error|Traceback"}
```

```json
{"name":"Manual server","command":"npm run dev","isAgent":false,"notifyOnCompletion":false,"triggerOnCompletion":false}
```

## Output/result

Text result:

```text
Started background task <name> (<id>)
Status: running
PID: <pid|unknown>
Output: .pi/tasks/.../<id>.output
Terminal notification: enabled.
Automatic follow-up turn: enabled.
...
```

Structured details include `task`, a snapshot with command, status, output path, cwd, timing, pid, byte count, `isAgent`, delivery flags, telemetry fields when available, and error when present.

## Errors

- Missing/non-object args in preparation: `bg_run arguments must be an object`.
- Missing command: `bg_run requires command string`.
- Monitor kinds with `command` or `isAgent:true`: `<kind> requires attach and forbids command/isAgent:true`; invalid `attach` fields are rejected by name (for example `resource_session attach requires an absolute logDirectory`).
- Monitor without a persistent provider or `localSlurm:true`: `Slurm attach requires a persistent remote provider or explicit localSlurm:true`.
- Missing `isAgent`: loud error explaining true/false use.
- Empty command at execution: `Background command is empty`.
- Shell/spawn/timeout/output-cap failures become loud task failures.

## Runtime artifacts

Creates `.pi/tasks/<session-id>-<pid>/<task-id>.output` and `.json`. If `isAgent:true` and the command matches an interceptable POSIX `pi -p`, `pi --print`, or `pi --mode json` invocation, a temporary telemetry wrapper file is also written in the task directory.

## Safety boundaries

The command runs through the platform shell and is not sandboxed. Use `isAgent:true` only to request Pi-agent telemetry wrapping; setting it does not make execution safer. Model-visible logs are bounded and point to the full output path.

`bg_run` does not parse or repair arbitrary child `pi` argv. An Anthropic command that uses `--no-extensions` without explicitly loading the attribution extension bypasses the package's attribution/sanitization contract and is unsupported.

## Related docs

- [Completion delivery](../concepts/completion-delivery.md)
- [`bg_status`](bg_status.md)
- [`bg_logs`](bg_logs.md)
- [`bg_kill`](bg_kill.md)
- [`/bg`](../commands/bg.md)
- [Background task runtime](../subsystems/background-task-runtime.md)
- [Anthropic attribution](../subsystems/anthropic-attribution.md)

## Source ownership/reference

Tool registration lives in `src/extension.ts`; runtime lifecycle is owned by [background-task-runtime](../subsystems/background-task-runtime.md).

## Log source discovery

`bg_run`, `bg_status`, and `bg_logs` show registered source IDs, paths, and concrete `bg_logs` examples. For example, `logs.files: ["trainer.log"]` registers `file-0`; use `bg_logs {"taskId":"<id>","source":"file-0"}`. `source` takes an ID, not a filesystem path. Invalid selectors report valid IDs without reading arbitrary files. Listings show at most 20 sources with bounded sanitized labels; structured task details retain the complete source list.

Omitting `source` selects the monitor digest when registered, otherwise shell command stdout/stderr. In task detail, `[` / `]` select sources and `m` merges them. Slurm RUNNING describes allocation state: an allocation held by `sleep infinity` can remain running after evaluation exits. The shell executor's terminal notification remains authoritative for its execution.

## Bounded output capture

Output volume never terminates computation. Shell and agent output retains the verbatim head (20 MiB by default), one overflow notice, and a rolling tail up to 2 MiB bounded by the head cap. Source `tail` exposes recent output and is replaced atomically at most every two seconds while bytes arrive, plus on finish. The running default log view includes a truncation notice and the tail; terminal output appends an omitted-byte count and final tail before terminal publication. Exit status and completion delivery follow the process outcome. Slurm and resource_session digest budgets are unchanged. Long-running compute should write full logs to its own files and keep executor stdout to stage events; capture limits protect disk and context.
