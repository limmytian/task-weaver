# Review tasks

Start with an ordinary task graph. A standalone report needs no review. To
gate one path, add a pending task to the requirement, add blocking edges
from the work it reviews, then make only the gated work depend on that task.
Open it in **Task DAG → Configure review**. Choose a human or AI reviewer,
enter one check per line and select eligible repair tasks. All direct blocking
inputs belong to the same requirement. Related links are informational.

A design signoff can gate two implementation tasks. An AI check can inspect
both deliveries and gate a deployment task. A final human signoff can then
review the deployment evidence. Use a separate authorization for any
protected operation. Progress corrections never issue a decision.

## Configure and inspect

Set the environment variables below to IDs from the project and task details.
The reviewer must be an active member with read and write access. An AI
reviewer also needs execution access and a compatible authorized Worker.

```sh
version=$(tw task get "$GATE" --json | jq .version)
config=$(jq -nc --arg reviewer "$HUMAN" --arg input "$DESIGN" \
  '{kind:"human",reviewerId:$reviewer,criteria:["Works offline"],reworkTaskIds:[$input],maxRounds:2}')
tw task review "$GATE" --configure "$config" --expected-version "$version" --json
tw task review "$GATE" --json > review.json
```

Read the inputs and inspect each task, file version and commit before
deciding. The assigned human can request changes against this exact view.

```sh
decision=$(jq -c --arg target "$DESIGN" '{
  expectedVersion:.version, fingerprint, decision:"changes_requested",
  checks:[false], targets:[$target], feedback:"Document offline storage and test reconnection."
}' review.json)
tw task review "$GATE" --decide "$decision" --json
```

The repair task receives the findings and recheck criteria. It returns to
To Do, preserving the original decision. Complete the repair and submit fresh
evidence if the reviewed input had an output. Inspect a fresh review before
approving with `decision: "accept"`, all checks true, an empty target list
and the verification result in feedback. A conflict requires a fresh read.

## Plan import and AI execution

Inside a requirement, use task keys for the plan's blocking edges and repair
targets. Replace the example UUID with an active project agent.

```json
{
  "tasks": [
    {"key":"api","title":"Build API"},
    {"key":"web","title":"Build UI"},
    {"key":"verify","title":"Check both deliveries","dependsOn":["api","web"],
     "review":{"kind":"agent","reviewerId":"11111111-1111-4111-8111-111111111111",
       "criteria":["Both artifacts pass the contract tests"],
       "reworkTaskIds":["api","web"],"maxRounds":2}},
    {"key":"handoff","title":"Prepare handoff","dependsOn":["verify"]}
  ]
}
```

The Worker downloads and checks the input attachments, fixes Git snapshots
when applicable and submits a report with an explicit decision. The executor
writes `decision.json` containing `decision`, `summary`, ordered boolean
`checks` and `targets` using actual task IDs from the manifest. Missing
execution evidence or a failed run requires inspection. Neither counts as a
rejection. A repeated normalized finding, an empty repair selection or an
exhausted automatic budget stops repair for that node. The default allows
two automatic repairs. Zero disables automatic repair. Inspect the attempt
and evidence before using the existing Worker resolution controls. Human
decisions always require an explicit action.

## Compatibility and recovery

Existing tag-only Worker reviews keep the original report format and manual
recovery. Configured AI reviews use the same verified attachment and Git
snapshot checks. Version integration requires direct accepted Worker reviews
covering the delivered changes and matching current repository snapshots.
Retrying integration with unchanged inputs can reuse those decisions. A
changed branch, file, output or task version requires checking the affected
review again. Reopen a stale AI node for a fresh Worker run after inspecting
the change. Keep uncertain pushes fenced until reconciled.

Historical workflow decisions remain available in requirement history. A
manual acceptance stage with no extra instructions can reuse an explicit
human review covering every other completed task and all required checks
when the delivery method is none. Repository policies and independent
delivery requirements still apply. Do not run an older scheduler against
plans with configured gates. Drain Workers before downgrading and retain
the additive review columns and decision table for audit.
