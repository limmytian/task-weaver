# Executor availability and quota recovery

The Workers panel shows the last provider observation, affected allowance
windows, local reset time with time zone and the state of interrupted tasks.
Presence describes the worker process. Token usage from previous runs cannot
establish the remaining allowance.

```bash
tw worker presence --project <project-id>
tw worker attempts --project <project-id>
```

See [Worker execution resources](worker-resources.md) for named bindings, Cockpit compatibility and reserve policies.

## Configure the quota source

By default the CLI identifies a local source by the node ID and Codex home.
When several workers in one project run under the same Task Weaver agent and
share one confirmed allowance, set the same stable, non-secret
`TW_QUOTA_SOURCE` label on those workers. Use different labels for independent
allowances. The CLI sends a digest of the binding. The label does not select a
provider account, change the model or grant execution rights.

Run the database migrations and update the API before starting the new CLI.
Keep a resident worker running on the original node for automatic continuation.
The browser can close. A worker launched with `--once` reports the interruption
and exits with a nonzero status. Start a worker with the original node, model,
reasoning effort, Codex home and project scope to continue.

## Check and wait

The worker checks availability before acquisition. The server serializes checks
per source, leases one check for 30 seconds and reuses a verified available
observation for up to a minute. A worker that loses the check lease cannot
replace a newer observation. The latest reset among exhausted windows in the
default bucket governs the wait. A provider retry delay is relative to the
observation time. An execution error without a reliable deadline can trigger
one status read. Unknown availability blocks acquisition.

The worker checks the server for manual requests while waiting. Heartbeats,
page reloads and the browser countdown make no provider requests. At a known
deadline one worker checks the source. If all workers are offline, the next
connected worker performs the overdue check. A new future deadline replaces
the old one. An unknown reset needs an explicit refresh.

## Intervene

Project managers can use the Workers panel or the task detail view.

- **Refresh quota** requests a new observation from a connected worker. It
  leaves paused tasks paused. The CLI option `--refresh-quota` requests a check
  at startup, including during a known cooldown.
- **Pause auto-resume** keeps the task reserved. **Enable auto-resume** allows
  continuation when the source and original execution context are ready.
- **Take over** ends the wait and assigns the in-progress task to you.
- **Cancel execution** ends the interrupted attempt and leaves business progress
  unchanged. Decide separately whether to change the task status.

An interrupted attempt loses its lease. The server keeps the task in progress
and checks permissions, plan, dependencies, model and delivery records before
granting a fresh lease. The node retains the session reference outside the
workspace and verifies the original session before running Codex resume.
Private session contents stay on the node.

Ordinary text tasks with both `worktreeMode` and `delivery.method` set to
`none` run read-only without a persistent task workspace. Their temporary
process directory can disappear between attempts. The worker resumes the
same session, captures the final answer and registers it as verified task
evidence. Repository work, coordination, acceptance and integration retain
their workspace checks. A missing workspace for those tasks requires inspection.

If the workspace or session is missing, the plan changed, or a Git operation
might have taken effect, inspect the attempt and any external effects. Use the
recovery controls or `tw worker resolve` after inspection. Reconcile uncertain
Git deliveries before retrying. The worker never automatically repeats a push
or starts a replacement session for an interrupted task.
