import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const name = `tw-execution-recovery-e2e-${randomUUID().slice(0, 8)}`;
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
docker("run", "--rm", "-d", "--name", name, "--memory", "1g", "--cpus", "2", "-e", "POSTGRES_DB=tw_execution_recovery_e2e", "-e", "POSTGRES_USER=fixture", "-e", "POSTGRES_PASSWORD=fixture-only", "-p", "127.0.0.1::5432", "pgvector/pgvector:0.8.6-pg16-bookworm");
try {
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    if (spawnSync("docker", ["exec", name, "pg_isready", "-U", "fixture", "-d", "tw_execution_recovery_e2e"], { stdio: "ignore" }).status === 0) { ready = true; break; }
    await delay(200);
  }
  assert.ok(ready, "Disposable PostgreSQL did not become ready");
  const port = JSON.parse(docker("inspect", name))[0].NetworkSettings.Ports["5432/tcp"][0].HostPort;
  let created = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    if (spawnSync("docker", ["exec", name, "createdb", "-U", "fixture", "tw_thin_upgrade_e2e"], { stdio: "ignore" }).status === 0) { created = true; break; }
    await delay(200);
  }
  assert.ok(created, "Disposable upgrade database could not be created");
  const upgrade = spawnSync("pnpm", ["--filter", "@task-weaver/db", "exec", "tsx", "--test", "src/thin-worker-upgrade.postgres-e2e.test.ts"], { encoding: "utf8", timeout: 150_000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, PGOPTIONS: "-c client_min_messages=warning", TW_THIN_UPGRADE_E2E_DATABASE_URL: `postgres://fixture:fixture-only@127.0.0.1:${port}/tw_thin_upgrade_e2e` } });
  process.stdout.write(`${upgrade.stdout ?? ""}${upgrade.stderr ?? ""}`);
  assert.equal(upgrade.status, 0, "Thin worker upgrade verification failed");
  for (const args of [["--filter", "@task-weaver/api", "exec", "tsx", "--test", "src/thin-worker.postgres-e2e.test.ts"], ["exec", "tsx", "--test", "scripts/thin-worker-deterministic.postgres-e2e.test.mts"], ["exec", "tsx", "--test", "scripts/thin-worker-runner.postgres-e2e.test.mts"], ["exec", "tsx", "--test", "scripts/day-plans.postgres-e2e.test.mts"], ["exec", "tsx", "--test", "scripts/task-reviews.postgres-e2e.test.mts"], ["exec", "tsx", "--test", "scripts/worker-quota.postgres-e2e.test.mts"], ["exec", "tsx", "--test", "scripts/worker-resources.postgres-e2e.test.mts"], ["--filter", "@task-weaver/api", "exec", "tsx", "--test", "src/progress.postgres-e2e.test.ts"], ["exec", "node", "--test", "scripts/postgres-disconnect.postgres-e2e.test.mjs"]]) {
    const result = spawnSync("pnpm", args, {
      encoding: "utf8", timeout: 150_000, maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, TW_DAEMON_MODE: "sse", PGOPTIONS: "-c client_min_messages=warning", TW_EXECUTION_RECOVERY_E2E_DATABASE_URL: `postgres://fixture:fixture-only@127.0.0.1:${port}/tw_execution_recovery_e2e` },
    });
    process.stdout.write(`${result.stdout ?? ""}${result.stderr ?? ""}`);
    assert.equal(result.status, 0, "Execution recovery PostgreSQL verification failed");
  }
  const state = JSON.parse(docker("inspect", name))[0];
  const peak = Number(docker("exec", name, "cat", "/sys/fs/cgroup/memory.peak"));
  assert.equal(state.State.OOMKilled, false, "Disposable database was OOM-killed");
  assert.ok(Number.isSafeInteger(peak) && peak > 0 && peak <= state.HostConfig.Memory, "Invalid database memory peak");
  console.log(JSON.stringify({ scope: "isolated PostgreSQL 16 worker acquisition, recovery, upgrade and disconnect regression", memoryLimitBytes: state.HostConfig.Memory, memoryPeakBytes: peak, cpuLimit: 2, oomKilled: state.State.OOMKilled }));
} finally { docker("rm", "-f", name); }
