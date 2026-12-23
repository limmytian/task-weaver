# Correct progress

Choose a target status from the project list or settings, the requirement list
or detail, or the task list, detail or board. The board supports dragging on
desktop. Open **Workers** before changing an item with unresolved execution.

| Object | Direct edit | Effect on work |
| --- | --- | --- |
| Project | Archive or restore with project management permission | The confirmation shows queued tasks and unresolved attempts. Archive stops acquisition and retains children, evidence and history. Restore checks current grants. |
| Requirement | Reopen completed work or correct a historical review or merge status | Child progress, stage decisions and repository evidence stay separate. A pending decision must use the latest workflow revision. |
| Project or personal task | Change progress or reopen, including in a batch | Entering done sets the completion time. Leaving done clears it. Blockers generate warnings and still prevent acquisition. |

Cancelled requirements and tasks stay terminal. A progress edit never submits
a worker result, accepts evidence, merges changes or publishes a release.
Automatic delivery still uses its own checks. Inspect the recorded workflow
and actual outputs before deciding a stage. A task correction does not advance
its parent automatically.

## Examples

```sh
tw project update "$PROJECT_ID" --status archived --expected-status active
tw project update "$PROJECT_ID" --status active --expected-status archived
tw req update "$REQUIREMENT_ID" --status in_progress --expected-status done
tw task status "$TASK_ID" todo --expected-version 3 --reason "Follow-up needed"
```

Both MCP transports accept the same inputs. Pass the first object to
`tw_projects_status`, the second to `tw_requirements_update` and the third to
`tw_tasks_status`. Replace the example IDs and use the current task version.

```json
[
  { "id": "11111111-1111-4111-8111-111111111111", "status": "active", "expectedStatus": "archived" },
  { "id": "22222222-2222-4222-8222-222222222222", "patch": { "status": "in_progress", "expectedStatus": "done" } },
  { "id": "33333333-3333-4333-8333-333333333333", "status": "todo", "expectedVersion": 3 }
]
```

A repeated target returns `changed: false` when its precondition still matches.
On `progress_changed`, reload before deciding whether to retry. On
`execution_pending`, wait for completion or inspect the attempt in Workers.
Resolve uncertain external effects before retrying. A human project manager
can cancel a quota wait by cancelling the task. Execution credentials cannot
use progress edits to replace their own worker results. Use a separate
collaboration credential for planning. Read-only and personal scopes still apply.

## Compatibility

No migration or status conversion is required. Existing review and merge
values remain readable. For rollback, deploy the previous matching API, Web
and CLI builds together. Existing history and progress remain stored.
Earlier builds can enforce the old transition sequence again. Inspect current
progress and outstanding stage decisions before resuming automation.
