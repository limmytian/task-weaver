# Worker execution resources

Open **Execution resources** in the project or the Workers view. Expand a resource
to inspect bound nodes, execution capability, active tasks and its last 24 checks.
Times use the browser's time zone. Quota can include activity outside Task Weaver.
Each resource has its own percentages. A worker still needs a live grant and an
eligible task to acquire work.

## Bind a worker

After [worker setup](task-worker.md), merge this example into the local
`~/.config/tw/config.json` (or `$TW_CONFIG_DIR/config.json`). Use neutral aliases
and opaque identifiers. Keep this file private. Replace the example identifiers
with the bindings you have verified.

```json
{
  "workerResources": {
    "desk": { "kind": "native", "alias": "Office", "source": "subscription-a" },
    "monitor": {
      "kind": "cockpit_local", "alias": "Studio", "source": "subscription-b",
      "accountId": "opaque-local-id", "executeWithNative": false
    },
    "team": {
      "kind": "cockpit_api", "alias": "Shared service", "pool": "team-a",
      "endpoint": "https://gateway.example.org/v1",
      "keyEnv": "TW_COCKPIT_KEY_TEAM", "model": "gpt-5.4"
    }
  }
}
```

```sh
tw worker start --project "$PROJECT_ID" --model gpt-5.4 --resource team
```

* Native Codex works independently with no resource flag. Use the same explicit
  source name across nodes using a confirmed shared login. Scope includes the
  project and worker actor. Unnamed local profiles remain node-specific.
* For Cockpit local, use the same OS user and data profile as the desktop app.
  Set `executable` to the installed CLI path if necessary. A container must have
  working desktop connectivity. The local adapter only observes by default.
  Enable `executeWithNative` only after confirming the worker's existing Codex
  login matches the observed account. This assertion is the operator's
  responsibility. Use one adapter consistently per shared subscription.
* For the API service, provision the named environment variable through your
  secret manager. Use HTTPS or loopback HTTP. The service must support
  `GET /models` and streaming `POST /responses` under the configured base.
  Endpoint, pool name, model and key scope determine sharing. Rotating the key
  creates a new binding. Verify policy again before starting new workers.
  Codex uses an isolated home and temporary loopback transport. The worker
  supplies the upstream key. No desktop or personal Codex login is needed.

## Operate and recover

Set a reserve for each reported duration, then choose **Save reserve**.
Clear the field and save to remove it. At or below any threshold, new acquisition
stops. Running tasks can consume the reserve. **Pause new work** affects the
resource. **Pause auto-resume** affects one interrupted task. Inspect partial
results and external effects before taking over an interrupted stream.

Leave a resident worker running to handle resets with the browser closed.
Each independent resource wakes at its own deadline. For overlapping limits on
one resource, the last applicable reset wins. A shared lease permits one check.
A missing reset requires manual verification. **Refresh quota** queues a single
check on a connected worker. Use `--refresh-quota` for an explicit startup check.
Page reloads and heartbeats only read or update TW state.

History distinguishes cache reads, live requests, native checks, gateway probes
and execution failures. Cockpit may refresh independently. A cached local
reading older than five minutes requires verification. For missing or offline
data, check the CLI path and desktop connection, then request a refresh.
An unavailable reserved window blocks acquisition.

The gateway model catalog establishes model access only. Member selection and
reserves belong to Cockpit. A member failure or ordinary HTTP 429 cannot prove
pool exhaustion. TW recognizes an optional model-specific `pool_status` or
request error with `scope: "pool"`, `code: "pool_quota_exhausted"` and optional
Unix-seconds `resets_at`. This extension is not assumed to exist in stock Cockpit.
Without reliable pool data, capacity remains unknown. Busy and network errors
use short backoffs. Correct invalid credentials or incompatible models before
refreshing. TW never switches accounts or models.

## Compatibility and verification

The [Cockpit local contract](https://github.com/jlcodes99/cockpit-tools/blob/323c9d2/skills/cockpit-local/SKILL.md)
maps these optional checks to MCP `check_connection`, `get_account_quota` and
`refresh_account_quota`. Run them locally only for an authorized test account.
The last command requests a live refresh. Keep raw output private.

```sh
cockpit-cli doctor --json
cockpit-cli account quota codex "$ACCOUNT_ID" --json
cockpit-cli account quota codex "$ACCOUNT_ID" --refresh --json
```

The local fixture checks sanitized window parsing and offline recovery. The
gateway fixture uses Codex CLI 0.179.0 with an isolated two-member simulator,
real shell tool calls, delivery, AI acceptance and an interrupted response.
It requires no production credentials. With Docker and Codex installed, run

```sh
pnpm --filter @task-weaver/cli exec tsx --test src/cockpit.test.ts
TW_TEST_CODEX_GATEWAY=1 node scripts/verify-execution-recovery-postgres.mjs
```

For a browser check, bind two workers to one test source and a third to another.
Set the shared five-hour reserve to its current remaining percentage. Verify both
shared workers wait and the independent worker can acquire work. Pause the
shared source, request a refresh and verify it remains paused. Resume and check
the reset time and history before removing the test reserve.
