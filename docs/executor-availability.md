# Executor availability and quota recovery

Task Weaver reports a task Worker's presence and activity separately from its
agent identity. An online worker may be in quota cooldown. Token totals from
previous runs do not establish remaining provider allowance, and unavailable or
unsupported quota information remains unknown.

```bash
tw worker presence --project <project-id>
tw worker attempts --project <project-id>
```

The Codex executor performs a bounded availability check before acquiring a
task and observes provider limit errors during execution. It retains cooldown
on the worker node for the configured Codex home. The latest reset among
exhausted windows in the default quota bucket determines when to check again.
An execution error with a reliable reset or retry delay needs no extra query.
Without either hint the worker requests status once. Restarting during a known
cooldown preserves the deadline.

If the reset remains unknown or availability cannot be verified, automatic
provider checks stop. After checking the account, restart the worker with its
usual arguments and add `--refresh-quota` to recheck an undated block once.
A successful check allows normal acquisition. It does not replay an interrupted
attempt. The flag leaves a future reset in place. Separate nodes do not yet
coordinate these checks.

Investigate the configured Codex home and account when another login appears to
have different allowance. A different account can have a different quota; do
not clear a cooldown or retry uncertain work without checking its cause.

If an attempt stopped or its result is uncertain, inspect the workspace and any
external effects before recording a decision with `tw worker resolve`. A retry
requires an explicit safety assessment. Automatic fallback to another provider
or model is not implied by a quota error.
