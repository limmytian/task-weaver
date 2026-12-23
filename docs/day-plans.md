# Unattended day plans

## Before leaving

Start a [resident worker](task-worker.md) for the project. In **Plans → Day plans** select
individual tasks or use a requirement button to toggle its visible tasks. The picker shows
the 500 newest pending tasks. Select up to 200 per confirmation. Existing approved work
can still be claimed while you review it. Use drafts for work that must wait for approval.

**Check readiness** reads the current graph, effective execution settings, recent worker
presence, credential permissions, repository policy and cached [resource state](worker-resources.md).
It does not run the model, clone a repository, probe credentials or refresh quota. A bound
worker needs a recent heartbeat and matching assignment, requirement scope and model.
Observation-only accounts do not supply execution capacity. An accessible API pool can
have unknown member allowance. Shared sources appear once. A reset time is the earliest
time to check again, never a promise that capacity will be available.

Expand **Settings and workers** to inspect inheritance, edit an exception or restore
inheritance and save. A direct answer needs no repository, files or Git identity.
A file report needs a writable workspace. A Git push also needs a usable target and
signoff identity. Actual remote access is checked during execution. A missing deadline
or template does not prevent execution.

A human with project management and write access can **Confirm selected tasks**. This
approves the selected draft requirements and restricts their worker queues to the
checked tasks. Other requirements retain their own schedules. Include prerequisite,
repair, review and integration tasks you expect to run. Confirmation checks the preview
again. Refresh it after edits or changes in worker availability. A changed task definition
or dependency graph can require a new confirmation. A plan has no midnight expiry.
Closing the tab is safe. Keep the worker, configuration and workspaces available.

## Recovery and decisions

- Connection retries (0–5, default 3) bound transient recovery per attempt. Startup
  and idle polling reconnect with jitter and a 30-second delay cap. A missing result
  response triggers a fenced receipt read before resubmission. Unknown Git effects
  require inspection. No automatic retry of a push or tool side effect is authorized.
- AI repairs (0–10, default 2) are also limited by each review's own budget. The
  reviewer must identify configured targets and provide failed checks and feedback.
  A repeated finding, exhausted budget or out-of-scope repair needs a decision.
- Quota waits have their own shared check and consume no connection retries. Resume
  requires matching inputs, node, model, source and a valid local checkpoint. A paused
  source or a reserve can prevent new work even after a reset.
- **Pause plan** blocks new claims and continuation. Active attempts lose their leases.
  A pause cannot undo an external operation. Inspect interrupted work in **Workers**,
  reconcile uncertain deliveries, then take over or authorize a safe retry. Resume
  with the current revision. Reconfirm an adjusted selection after pausing and
  resolving outstanding attempts. Replacing one requirement leaves other bindings intact.

## After returning

Choose the plan by confirmation time in **Plans** or filter **Needs attention** by
project. Date filters use an inclusive start and exclusive end. Narrow them for history
older than the newest 100 matches. Inspect inline answers, artifact links, commits,
review checks and findings, quota waits and retry counts. A delivered result does not
imply a passing review. A progress update alone is not evidence. Open the task to add
missing evidence or decide a human gate. Only plan attempts contribute token reports,
which require audit access. Missing token counts are unknown. Account observations
remain separate in **Execution resources**. Results stay in Task Weaver.

## CLI

Use the same task order and budgets for both calls. Supply the reviewed fingerprint
and use the plan ID and current revision returned by the service.

```sh
tw worker day preview --project "$PROJECT" --tasks "$FIRST,$SECOND" --repairs 1 --retries 3
tw worker day confirm --project "$PROJECT" --tasks "$FIRST,$SECOND" --repairs 1 --retries 3 --fingerprint "$FINGERPRINT"
tw worker day report --project "$PROJECT" --plan "$PLAN"
tw worker day pause --project "$PROJECT" --plan "$PLAN" --revision "$REVISION"
tw worker day resume --project "$PROJECT" --plan "$PLAN" --revision "$PAUSED_REVISION"
```

## Rollback

Pause affected plans, stop workers and inspect active leases, quota checkpoints,
review decisions and outstanding Git deliveries. Put unfinished requirements back in
draft before starting a server that predates day plans. Older servers do not enforce
the selection. Preserve a database backup and retain the additive migration and
evidence. Upgrade the API and web app together before restarting workers. Recheck
scope and resolve external effects before resuming. Do not delete attempt records
or rerun delivery as a rollback technique.
