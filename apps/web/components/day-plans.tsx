"use client";

import { useState } from "react";
import { ExecutionEditor } from "./execution-fields";
import { DeferredTaskDetailSheet } from "./deferred-task-detail-sheet";
import Link from "next/link";
import { trpc } from "@/trpc/client";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";

const time = (value?: Date | string | null) => (value ? new Date(value).toLocaleString() : "Unknown");
const field = "rounded-md border bg-background px-2 py-1.5";
export function DayPlans({ projectId, attention = false }: { projectId: string; attention?: boolean }) {
  const [taskId, inspect] = useState<string | null>(null);
  const [since, from] = useState("");
  const [until, to] = useState("");
  const [taskIds, select] = useState<string[]>([]);
  const [retries, retry] = useState(3);
  const [repairs, repair] = useState(2);
  const [planId, show] = useState<string>();
  const [checking, check] = useState(false);
  const scope = { projectId, taskIds, retries, repairs };
  const report = trpc.worker.dayReport.useQuery(
    { projectId, planId, since: since ? new Date(since) : undefined, until: until ? new Date(until) : undefined },
    { refetchInterval: 30000 },
  );
  const preview = trpc.worker.dayPreview.useQuery(scope, {
    enabled: checking,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const edit = trpc.task.update.useMutation({
    onSuccess() {
      check(false);
      toast.success("Settings saved. Check readiness again.");
    },
    onError(error) {
      toast.error(error.message);
    },
  });
  const confirm = trpc.worker.dayConfirm.useMutation({
    onSuccess(plan) {
      check(false);
      select([]);
      show(plan.id);
      void report.refetch();
      toast.success("Day plan confirmed");
    },
    onError(error) {
      check(false);
      toast.error(error.message);
    },
  });
  const control = trpc.worker.dayControl.useMutation({
    onSuccess() {
      void report.refetch();
    },
    onError(error) {
      toast.error(error.message);
    },
  });
  const data = report.data;
  if (!data) return <p>{report.error?.message ?? "Loading day plans..."}</p>;
  const { plan, rows, choices, canManage } = data;
  const decisions = rows.filter((row) => row.requiresAction).length;
  const base = "/projects/" + projectId;
  return (
    <section className="mb-6 space-y-4 rounded-xl border p-5 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold">{attention ? "Day plan decisions" : "Day plans"}</h2>
        <Link href={base + "/resources"} className="underline">
          Execution resources
        </Link>
      </div>
      {!attention && canManage && (
        <details open={!plan}>
          <summary className="cursor-pointer font-medium">Choose tasks for unattended execution</summary>
          <p className="my-2 text-muted-foreground">
            Confirmation approves selected drafts. Only checked tasks in those requirements can run. Other requirements
            keep their existing schedules.
          </p>
          <div className="my-2 flex flex-wrap gap-2">
            {[...new Map(choices.map((item) => [item.requirementId, item.requirement])).entries()].map(
              ([id, title]) => (
                <Button
                  key={id}
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    check(false);
                    const group = choices.filter((item) => item.requirementId === id).map((item) => item.id);
                    select(
                      group.every((item) => taskIds.includes(item))
                        ? taskIds.filter((item) => !group.includes(item))
                        : [...new Set([...taskIds, ...group])],
                    );
                  }}
                >
                  {title}
                </Button>
              ),
            )}
          </div>
          <div className="max-h-64 overflow-auto">
            {choices.map((item) => (
              <label className="flex items-center gap-2 py-1.5" key={item.id}>
                <input
                  type="checkbox"
                  checked={taskIds.includes(item.id)}
                  onChange={(e) => {
                    check(false);
                    select(e.target.checked ? [...taskIds, item.id] : taskIds.filter((id) => id !== item.id));
                  }}
                />
                {item.title}{" "}
                <span className="text-muted-foreground">
                  {item.requirement} · {item.status}
                </span>
              </label>
            ))}
          </div>
          <div className="my-3 flex flex-wrap items-center gap-4">
            <label>
              Connection retries{" "}
              <input
                className={field}
                type="number"
                min={0}
                max={5}
                value={retries}
                onChange={(e) => {
                  check(false);
                  retry(Number(e.target.value));
                }}
              />
            </label>
            <label>
              AI repairs{" "}
              <input
                className={field}
                type="number"
                min={0}
                max={10}
                value={repairs}
                onChange={(e) => {
                  check(false);
                  repair(Number(e.target.value));
                }}
              />
            </label>
            <Button
              variant="outline"
              disabled={!taskIds.length || preview.isFetching}
              onClick={() => {
                check(true);
                void preview.refetch();
              }}
            >
              Check readiness
            </Button>
          </div>
          {checking && preview.error && <p role="alert">{preview.error.message}</p>}
          {checking && preview.data && !preview.isFetching && (
            <>
              <p className="mb-2 font-medium">
                {taskIds.length} selected · {preview.data.resources.length} bound quota {preview.data.resources.length === 1 ? "source" : "sources"}
              </p>
              {preview.data.resources.map((item) => (
                <p key={item.id} className="mb-2 text-muted-foreground">
                  {item.workers.join(", ")} · {item.reason} {item.retryAt && time(item.retryAt)}
                </p>
              ))}
              {preview.data.rows.map((row) => (
                <article className="border-t py-3" key={row.id}>
                  <strong>
                    {row.title} · {row.reason}
                  </strong>{" "}
                  {row.draft && <span> · Draft approval included</span>}
                  <p>{row.execution.summary}</p>
                  {row.waits.map((wait) => (
                    <p key={wait.id}>
                      Waiting for {wait.title}
                      {!wait.selected && " (outside selection)"}
                    </p>
                  ))}
                  <details>
                    <summary className="cursor-pointer">Settings and workers</summary>
                    <p>
                      {Object.entries(row.execution.sources)
                        .map(([key, value]) => key + " from " + value)
                        .join(" · ")}
                    </p>
                    {row.candidates.map((item, index) => (
                      <p key={index}>
                        {item.node} · {item.issue ?? item.quota} {item.retryAt && time(item.retryAt)}
                      </p>
                    ))}
                    <ExecutionEditor
                      key={row.version}
                      value={row.settings}
                      save={(execution) =>
                        edit.mutate({ id: row.id, data: { execution, expectedVersion: row.version } })
                      }
                    />
                  </details>
                </article>
              ))}
              <Button
                disabled={confirm.isPending}
                onClick={() => confirm.mutate({ ...scope, fingerprint: preview.data.fingerprint })}
              >
                Confirm selected tasks
              </Button>
            </>
          )}
        </details>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <label>
          From{" "}
          <input
            type="datetime-local"
            value={since}
            className={field}
            onChange={(e) => {
              from(e.target.value);
              show(undefined);
            }}
          />
        </label>
        <label>
          Before{" "}
          <input
            type="datetime-local"
            value={until}
            className={field}
            onChange={(e) => {
              to(e.target.value);
              show(undefined);
            }}
          />
        </label>
        {!!data.history.length && (
          <label>
            Plan{" "}
            <select className={field} value={plan?.id ?? ""} onChange={(e) => show(e.target.value)}>
              {data.history.map((item) => (
                <option key={item.id} value={item.id}>
                  {time(item.createdAt)} · {item.taskIds.length} tasks
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {!plan && <p className="text-muted-foreground">No confirmed plan in this period.</p>}
      {plan && (
        <div className="flex flex-wrap items-center gap-3">
          {plan.paused ? "Paused" : "Confirmed"} · {plan.retries} connection retries · {plan.repairs} AI repairs
          {!plan.paused && canManage && (
            <span className="text-xs text-muted-foreground">
              Pausing fences active attempts. Inspect them before retrying.
            </span>
          )}
          {canManage && (
            <Button
              variant="outline"
              disabled={control.isPending}
              onClick={() =>
                control.mutate({ projectId, planId: plan.id, revision: plan.revision, paused: !plan.paused })
              }
            >
              {plan.paused ? "Resume plan" : "Pause plan"}
            </Button>
          )}
        </div>
      )}
      {plan && (
        <p>
          {decisions} {decisions === 1 ? "decision" : "decisions"} ·{" "}
          {rows.filter((row) => ["Delivered", "Review recorded"].includes(row.state)).length} delivered or reviewed ·{" "}
          {rows.length} total
        </p>
      )}
      {rows
        .filter((row) => !attention || row.requiresAction)
        .map((row) => (
          <article className="space-y-1 border-t py-3" key={row.id}>
            <button type="button" className="font-semibold underline" onClick={() => inspect(row.id)}>
              {row.title}
            </button>{" "}
            · {row.state} · {time(row.updatedAt)}
            <p className="whitespace-pre-wrap break-words">
              {row.output?.result?.text ?? row.output?.summary ?? row.summary ?? "No evidence yet"}
            </p>
            {row.output?.documentId && (
              <Link className="underline" href={"/projects/documents/" + row.output.documentId}>
                Open artifact · {row.output.fileVersion}
              </Link>
            )}
            {row.output?.result?.url && /^https?:\/\//i.test(row.output.result.url) && (
              <a className="underline" rel="noreferrer" target="_blank" href={row.output.result.url}>
                Open preview
              </a>
            )}
            {row.output?.result?.data != null && (
              <pre className="whitespace-pre-wrap break-all">{JSON.stringify(row.output.result.data, null, 2)}</pre>
            )}
            {row.commits.map((commit) => (
              <p key={commit.commit} className="break-all font-mono">
                {commit.target} · {commit.commit} · {commit.state}
              </p>
            ))}
            {row.feedback.map((item) => (
              <p key={item.round}>
                Round {item.round} · {item.decision} · {item.checks.filter(Boolean).length}/{item.checks.length} checks
                · {item.feedback}
              </p>
            ))}
            {row.waits.map((wait) => (
              <p key={wait.id}>Waiting for {wait.title}</p>
            ))}
            {row.retryAt && <p>Next quota check {time(row.retryAt)}</p>}
            {row.initialWait && (
              <p>
                At confirmation · {row.initialWait.reason}
                {row.initialWait.started && " · Started " + time(row.initialWait.started)}
              </p>
            )}
            {row.quota.map((wait, index) => (
              <p key={index}>
                Quota wait since {time(wait.since)} ·{" "}
                {wait.resumedAt ? "Resumed " + time(wait.resumedAt) : "No continuation yet"}
              </p>
            ))}
            <details>
              <summary className="cursor-pointer text-muted-foreground">
                Connection retries {row.reconnects} · Plan usage
              </summary>
              <p>Per-attempt tokens only. Account observations appear under execution resources.</p>
              {!row.usage.length && <p>Usage unavailable or restricted.</p>}
              {row.usage.map((run, index) => (
                <p key={index}>
                  {run.model} · {run.inputTokens ?? "?"} in · {run.outputTokens ?? "?"} out · {run.completeness}
                </p>
              ))}
            </details>
            {row.requiresAction &&
              ["Needs inspection", "Inspect expired lease", "Verify external result"].includes(row.state) && (
                <Link className="mr-3 underline" href={base + "?tab=workers"}>
                  Inspect worker and take over
                </Link>
              )}
            {row.next && (
              <Button size="sm" variant="outline" onClick={() => inspect(row.id)}>
                {row.next}
              </Button>
            )}
          </article>
        ))}
      <DeferredTaskDetailSheet
        taskId={taskId}
        projectId={projectId}
        open={!!taskId}
        onTaskSelect={inspect}
        onOpenChange={(open) => {
          if (!open) {
            inspect(null);
            void report.refetch();
          }
        }}
      />
    </section>
  );
}
