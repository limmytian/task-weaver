# Requirement workflows

Create a project with a name and a requirement or task with a title in its parent. Dates stay empty until set. Use ordinary tasks for work, optional review nodes for decisions, and blocking dependencies for ordering. A status edit never submits evidence or initiates a merge.

## Execution preferences

Use the project settings panel or `--execution` on project, requirement and task create/update. The object replaces overrides at that level. Omit a key to restore inheritance for it, send `{}` to reset the level, or leave the whole field out to preserve existing settings. New requirements snapshot project preferences at creation. This includes drafts. Older plans keep their existing workspace behavior. Resolve each field in order from the task, requirement, compatible workflow, project snapshot and automatic behavior.

```sh
tw project update "$PROJECT" --execution '{"repositoryId":"00000000-0000-4000-8000-000000000001","branch":"dev","cleanup":"success"}'
tw task create --project "$PROJECT" --req "$REQ" --title "Progress" --description "Write back a direct answer without Git"
tw task update "$TASK" --execution '{"workspace":"files","cleanup":"keep"}'
tw task update "$TASK" --execution '{"cleanup":"keep"}'
tw task get "$TASK" --json
tw task submit "$TASK" --version 1 --text "Reviewed the report"
```

The task preview and plan dry run show the selected resources, sources and blocking configuration. Descriptions remain editable. Common English and Chinese instructions select direct answers, file work, shared development or isolated work. For ambiguous wording use an explicit workspace. A description never grants access, creates a remote branch, or approves a merge. An independent branch must already exist and be linked with a distinct base branch. A configured project repository and development branch can supply a shared target at first Git acquisition. Missing or conflicting targets require correction before delivery.

- `direct` runs in a transient read-only process environment. The answer is stored on a versioned output with its attempt and upstream IDs. No repository checkout, task directory or attachment is needed.
- `files` uses a private attempt directory and publishes the report without loading Git. `git` isolates worktrees, uses signed-off commits and serializes writes by repository and branch. `submission: report` preserves the patch in the package for later collection. `push` uses the configured target and the worker's own authorization.
- `cleanup: success` removes verified clean managed worktrees and known packaged files. Unknown files, pending changes, resumed workspaces, failed or uncertain attempts are retained. Use `keep` for inspection.
- Use `tw task create --role collect` with blocking task dependencies to collect fixed versions. Previously confirmed commits are checked for ancestry and skipped. Review nodes can read inline results without a Git snapshot.
- Add `--role integration` only for a distinct target. Assign a human to record the external result after review, or an authorized agent to integrate the verified source snapshots. Agent integration requires a blocking agent acceptance with Git snapshots. Human evidence is a declaration and does not certify remote ancestry. A retry rechecks the accepted source, permissions and confirmed target history. Inspect uncertain deliveries before retrying. Protected branch changes and production releases need separate authorization.

## Existing requirement workflows

Explicit requirement workflows remain available for projects that use staged delivery.

## Configuration and defaults

Web creation, REST, CLI, batch creation, and plan application resolve the same configuration: explicit requirement workflow or preset, project default, then `basic`. The effective definition is stored on the requirement. Later project changes do not rewrite existing requirements. Requirements created before this feature keep their legacy workflow until explicitly migrated while draft or approved, with all tasks unstarted.

| Stage | Automatic role | Purpose |
| --- | --- | --- |
| Delivery | Executor | Finish execution and register the selected primary evidence |
| Acceptance | Reviewer | Evaluate instructions and named required checks |
| Integration | Merger | Apply accepted results to the selected destination |

Each stage supports `automatic`, `manual`, and `skip`. Manual decisions require a human credential. Skipped stages add no work. Empty instructions add no agent invocation; selected delivery evidence and built-in Git actions still apply. The basic default is automatic delivery with no required output and skipped acceptance/integration. All tasks must finish or be cancelled before delivery completes. A requirement with no tasks can also complete delivery.

Presets: `basic`, `comment`, `attachment`, `url`, `local`, `git_branch`, and `git_pr`. The PR preset requests automatic review and manual provider integration. PR creation is optional. Git targets are the linked repository base branches; an explicit integration target must match them. The daemon does not assume that every result belongs in `main`.

Use the structured Web editor or `tw req create --workflow <preset>` / `--workflow-file <json>`. Project defaults use `tw project update --default-workflow <preset>` or `--default-workflow-file <json>`. Configuration changes are allowed only before execution. Workflow updates increment a definition revision; outputs from an earlier definition cannot satisfy current delivery.

## Evidence and decisions

Outputs may reference a task comment, platform attachment, HTTP(S) URL, durable local file, Git branch, or PR. Several output types may coexist. No output is required for the basic workflow. A comment output references an existing task comment. Register evidence using `tw req output register`.

Stage decisions use `tw req advance` with the current `workflowStateRevision`, stage, decision, and reason. Decisions are `complete`, `changes_requested`, `failed`, or human `retry` for a failed stage. Required check results must be explicitly reported as passed. Acceptance may require a human decision. Feedback creates a follow-up task and routes execution back to the executor. Accepted evidence is frozen until rework resets the relevant stages.

The server enforces permissions, lease ownership, stage order, evidence, and revision checks. Agent instructions describe the work; they cannot bypass those controls. Delegated agents register evidence and return structured results; the supervising daemon advances stages. Custom integration (`publish`, `attach`, `archive`, `custom`) needs nonempty instructions for automatic execution and an available agent tool. Such actions depend on that agent's available tools and credentials.

## Local artifacts and scheduling

`tw req output register <requirement> --type local --file <path>` copies the file into `TW_ARTIFACT_ROOT` (default `~/.task-weaver/artifacts`) and registers its relative path, stable node ID, size, and SHA-256. File bytes remain on that machine.

Declare a downstream input with `tw req input add <consumer-requirement> <output-id>` and optionally `--task` or `--slice`. This is separate from a requirement blocking dependency. Use both when the consumer must wait for the producer to finish. Scheduling requires the producing node, and the daemon probes the file before work. Missing, changed, or retired inputs block execution. Matching node IDs require access to the same durable artifact root; they are not a file transfer mechanism. Conflicting node requirements cannot run until the dependencies are made accessible together.

Retirement requires completed producers/consumers and elapsed local retention (default 30 days). `tw req output retire` records retirement; `--delete-local` additionally removes the local file. Nothing is automatically uploaded or deleted.

## Workspaces

`worktreeMode: auto` provisions Git worktrees only when Git delivery or integration needs them. `none` uses an ordinary runtime workspace and rejects Git actions. `isolated` explicitly requests worktrees for linked repositories. Artifacts belong in the durable artifact root, outside worktrees.

`tw req workspace cleanup` checks terminal requirement state, completed consumers, and retention (default 7 days). It removes only registered clean worktrees under the managed root; dirty worktrees are preserved. Base checkouts and branches are retained. Cleanup is explicit.

## Authenticated AI tools

Workers keep a separate task HOME and task API configuration, while Codex and Claude use the operator's authenticated CLI configuration directory. Override it with `TW_CODEX_HOME` or `TW_CLAUDE_CONFIG_DIR`; otherwise the corresponding native configuration environment variable or normal user configuration directory applies. Supervisor Task Weaver keys and Git/provider secret environment variables remain outside the child environment. Authenticate the selected AI CLI before starting a daemon.

A project owner or maintainer using a recently confirmed browser session can issue a managed Agent Key containing execution entitlements already approved for that Agent in that project. This does not give the human those execution rights. An API-key caller can only issue within its own parent credential ceiling; changing Agent membership never expands an existing Key.


## Human PR reconciliation

For externally delivered pull requests, use the human-only trusted synchronization flow described in [Human PR reconciliation](manual-pr-reconciliation.md). Verified merge facts and configured workflow decisions remain separate.

For human integration without a PR, use `tw req repo sync-direct` to verify the delivered commit against the configured target branch, then complete the normal requirement/workflow controls. See [human delivery reconciliation](manual-pr-reconciliation.md).

## Reviewing delivery and reconciling completed work

The requirement page separates Delivery, Acceptance and Integration. Finishing tasks
prepares delivery; it does not grant human acceptance. Read-only viewers can inspect
states and evidence. Contributors record a reason for each decision, and acceptance
requires all configured checks. Refresh after a revision conflict before retrying.
Completed stages collapse; historical evidence and recovery diagnostics remain available.

Automatic delivery with method `none` and no delivery instructions reconciles when the
last ordinary task reaches `done` or `cancelled`. Draft requirements, live executor
leases, open tasks, unresolved recovery controls, unavailable inputs, stale evidence
and blocking requirements prevent automatic reconciliation. Manual acceptance and
integration remain separate gates. Existing completed requirements can use
`tw req advance <id> --help` to advance delivery with the observed revision and an audit
reason. Repeating a terminal task update does not repeat workflow completion.

Git evidence offers three review choices:

- Historical delivery baseline, pinned by the trusted server when a new Git output is
  registered. Target-branch movement cannot change this comparison. Registration during
  a forge outage or on an unsupported provider leaves the baseline explicitly absent.
- Current target branch, resolved separately when requested. An already-contained head
  produces an explained empty comparison rather than an invented historical diff.
- Delivered commit, compared with its parent. Merge commits require an explicit parent;
  root commits use the forge's empty-tree result.

Historical baselines are not reconstructed for older outputs or already-merged external
reconciliations. Use the catalog-derived commit link when a baseline or supported preview
is unavailable. GitHub previews are bounded to a 2 MB response, 200 displayed files,
1 MB of patches and 2,000 rendered lines per patch. Root commit previews request at most
100 files and flag that boundary as potentially truncated. Missing patches may represent
binary files or forge omissions. Other forges retain trusted commit navigation.
