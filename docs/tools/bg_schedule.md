---
doc_id: tools/bg_schedule
audience: agent
mode: authored
review_policy: behavioral
stability: evolving
covers_surfaces: [command:schedule, command:schedules, tool:bg_schedule]
covers_sources: []
---
# Durable schedules

<!-- pi-docs:begin name="tool-contract-bg_schedule" generator="scripts/docs/generate.mjs" -->
- Label: **Background Schedules**
- Source: `src/extension.ts:782`
- Description: Manage durable ordinary shell schedules. Five-field cron; UTC default; skip overlap; failure-only notifications without automatic turns. No agents.
- Root schema: `object`

| Field | Required | Type | Description | Constraints |
| --- | --- | --- | --- | --- |
| `action` | yes | `string` |  | enum `create` \| `list` \| `get` \| `pause` \| `resume` \| `delete` \| `run_now` |
| `command` | no | `string` |  |  |
| `cron` | no | `string` |  |  |
| `name` | no | `string` |  |  |
| `scheduleId` | no | `string` |  |  |
| `timeoutSeconds` | no | `number` |  |  |
| `timezone` | no | `string` |  |  |

<details>
<summary>Normalized TypeBox contract</summary>


```json
{
  "properties": {
    "action": {
      "enum": [
        "create",
        "list",
        "get",
        "pause",
        "resume",
        "delete",
        "run_now"
      ],
      "type": "string"
    },
    "command": {
      "type": "string"
    },
    "cron": {
      "type": "string"
    },
    "name": {
      "type": "string"
    },
    "scheduleId": {
      "type": "string"
    },
    "timeoutSeconds": {
      "minimum": 0,
      "type": "number"
    },
    "timezone": {
      "type": "string"
    }
  },
  "required": [
    "action"
  ],
  "type": "object"
}
```

</details>
<!-- pi-docs:end name="tool-contract-bg_schedule" -->

`bg_schedule` accepts action create, list, get, pause, resume, delete, or run_now. Create requires command and five-field numeric cron; name, timezone (UTC default), and timeoutSeconds are optional. Other individual operations require scheduleId. Agent execution is not supported.

`/schedules` opens a read-only scrolling schedule view (arrow keys scroll; Enter/Escape close). Non-TUI modes receive readable notifications. Tool results retain JSON and structured details while the TUI shows concise schedule fields and expandable run history. Paused/deleted schedules show no next trigger; unfinished claims show outcome pending. Scheduled executions have an early `[S]` marker in the task panel and full schedule ID/run index in details.

`/schedule` accepts a JSON object with the same arguments, for example:

```text
/schedule {"action":"create","name":"Daily report","cron":"0 9 * * *","timezone":"UTC","command":"./report.sh"}
```

Schedules run in the selected execution cwd and remain bound to the creating owner session. Remote providers must implement persistent.schedule; unsupported routes fail without local fallback. Failure notifications do not automatically trigger an agent turn. Successful runs are silent. Runs are discovered every five seconds while Pi is open and appear in ordinary status and task UI. `bg_logs` accepts scheduleId to resolve its latest run, with ordinary source selection; `source:"events"` reads bounded schedule events, including before the first run. `bg_schedule get` returns bounded run and event history.

Overlap is skipped, elapsed cron slots coalesce to one run, and five consecutive failures pause a schedule. Resume clears the failure streak. Delete prevents future launches without stopping a current run. History retains 20 run summaries and 100 events; verified terminal task admissions and logs are removed when their summaries age out. Running or unreadable admissions are protected. Claims are never replayed. A claim without any admission becomes abandoned; an existing but unreadable or running admission remains protected.

The daemon survives Pi exit but requires an external service manager or a later client connection after reboot or daemon failure. Commands inherit the daemon environment; caller environments are not persisted. This feature does not enforce cluster quotas.
