---
doc_id: commands/bg-display
audience: user
mode: authored
review_policy: contract
stability: stable
covers_surfaces: [command:bg-display]
covers_sources: []
---
# `/bg-display`

Choose which footer counts to display. With no arguments, reports current visibility and usage.

```text
/bg-display hide failed,done
/bg-display show running,schedules
/bg-display only running,schedules
/bg-display reset
```

All five categories (`running`, `schedules`, `failed`, `stopped`, `done`) default to visible. Settings persist locally in `background-tasks-ui.json` under Pi's agent directory, respecting `PI_CODING_AGENT_DIR`. Invalid commands and unreadable or malformed settings report errors; malformed files are never silently overwritten, even by reset.

Hiding a category does not mark tasks seen, change notifications, or filter the task panel. `/bg-clear` appears only for visible nonzero terminal counts. Hiding running counts never causes running tasks to be described as idle.

Schedule counts include paused, nondeleted definitions in the same owner/cwd/provider scope as `/schedules`. Counts refresh at session start, after schedule commands and every five seconds. Unavailable counts are omitted, and stale routes or sessions cannot supply a new count.
