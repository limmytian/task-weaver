"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { trpc } from "@/trpc/client";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";

function localTime(value: Date | string) {
  return new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "long" });
}

function ResetTime({ value }: { value: Date | string }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.ceil((new Date(value).getTime() - now) / 1000);
  return <span>Reset {localTime(value)} · {seconds > 0
    ? `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m ${seconds % 60}s left`
    : "Awaiting verification"}</span>;
}

export function WorkerQuota({ projectId, taskId }: { projectId: string; taskId?: string }) {
  const utils = trpc.useUtils();
  const query = trpc.worker.quotaOverview.useQuery({ projectId }, { refetchInterval: 10000 });
  const workers = trpc.worker.thinWorkers.useQuery({ projectId }, { refetchInterval: 30000 });
  const action = trpc.worker.quotaAction.useMutation({ onSuccess: async () => {
    await Promise.all([utils.worker.quotaOverview.invalidate({ projectId }), utils.worker.thinAttempts.invalidate({ projectId }),
      utils.task.get.invalidate(), utils.task.boardColumn.invalidate({ projectId })]);
  } });
  if (query.error) return <p role="alert">Quota information unavailable.</p>;
  if (query.isLoading) return <p>Loading execution resources…</p>;
  const executable = query.data?.filter(source => source.bindings.some(worker => worker.online && worker.canExecute)) ?? [];
  const nextCheck = executable.some(source => source.ready) ? undefined : executable.flatMap(source => source.retryAt ? [new Date(source.retryAt).getTime()] : []).sort((a, b) => a - b)[0];
  return <>
    {!taskId && <div className="mb-3 space-y-1">
      <h2 className="text-lg font-semibold"><Link href={`/projects/${projectId}/resources`}>Execution resources</Link></h2>
      <p className="text-sm text-muted-foreground">{query.data?.length ? "Reserves stop new work at or below each limit. Running tasks can still consume quota." : "Start a worker to register a resource."}</p>
      {nextCheck && <p className="text-sm">Earliest scheduled check {localTime(new Date(nextCheck))}</p>}
    </div>}
    {action.error && <p role="alert">{action.error.message}</p>}
    {query.data?.map(source => {
      const waiting = source.waiting.filter(wait => !taskId || taskId === wait.taskId);
      if (taskId && !waiting.length) return null;
      const online = source.bindings.filter(worker => worker.online && worker.canExecute);
      const kind = { native: "Native Codex", cockpit_local: "Cockpit local", cockpit_api: "Cockpit API" }[source.kind];
      const status = source.paused ? "Paused" : source.state === "cooldown" ? "Waiting for quota"
        : !source.ready ? source.reason : online.length ? "Ready" : source.bindings.some(worker => worker.canExecute) ? "Offline" : "Observation only";
      return <section key={source.id} className="mb-4 space-y-3 rounded-xl border bg-card p-4 text-left text-sm shadow-sm">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="font-semibold">{source.alias ?? `${kind} · ${source.id.slice(0, 8)}`}</h3>
          {source.alias && <span className="text-muted-foreground">{kind}</span>}
          {source.model && <span className="font-mono text-xs">{source.model}</span>}
          <Badge variant={status === "Ready" ? "default" : "secondary"}>{status}</Badge>
          <span className="text-muted-foreground">{online.length} execution workers online</span>
        </div>
        {source.reason !== status && source.reason !== "Ready" && <p>{source.reason}</p>}
        {source.retryAt ? <ResetTime value={source.retryAt} /> : source.state === "cooldown" && <span>Reset time unknown</span>}
        {["offline", "stale", "failed", "missing", "unsupported", "auth"].includes(source.state) &&
          <p className="text-muted-foreground">Check the worker configuration and connection, then refresh quota.</p>}
        {!online.length && <p className="text-muted-foreground">Start an authorized worker with this binding to take new work.</p>}
        <div className="grid gap-3 md:grid-cols-2">
          {source.windows.map((window, i) => {
            const label = window.minutes === 10080 ? "Weekly" : window.minutes === 300 ? "5 hours" : window.minutes ? `${window.minutes} min` : "Quota window";
            const reserve = source.reserves[String(window.minutes)];
            return <div key={i} className="space-y-2 rounded-lg border p-3">
              <p>{label} · {window.remaining == null ? "Remaining unknown" : `${window.remaining}% remaining`}</p>
              {window.remaining != null && <div className="relative h-2 rounded bg-muted">
                <div className="h-2 rounded bg-teal-600" style={{ width: `${window.remaining}%` }} />
                {reserve != null && <div className="absolute -top-0.5 h-3 w-0.5 bg-amber-600" style={{ left: `${reserve}%` }} />}
              </div>}
              {window.resetAt && <div className="text-xs text-muted-foreground">Resets {localTime(window.resetAt)}</div>}
              {reserve != null && <span>Reserve {reserve}%</span>}
              {source.canManage && source.kind !== "cockpit_api" && window.minutes && window.remaining !== null &&
                <form key={reserve ?? "unset"} className="flex flex-wrap items-center gap-2" onSubmit={event => {
                  event.preventDefault();
                  const value = new FormData(event.currentTarget).get("percent");
                  action.mutate({ action: "reserve", quotaId: source.id, minutes: window.minutes!, percent: value ? Number(value) : null });
                }}>
                  <input className="w-24 rounded border px-2 py-1" name="percent" type="number" min="0" max="100" step="any" placeholder="None" aria-label={label + " reserve percent"} defaultValue={reserve} />
                  <span>%</span><Button type="submit" size="sm" variant="outline" disabled={action.isPending}>Save reserve</Button>
                </form>}
            </div>;
          })}
        </div>
        {Object.entries(source.reserves).map(([minutes, percent]) => !source.windows.some(w => String(w.minutes) === minutes && w.remaining !== null) &&
          <p key={minutes}>{minutes} min · {percent}% reserved · Window unavailable {source.canManage && <Button size="sm" variant="outline"
            onClick={() => action.mutate({ action: "reserve", quotaId: source.id, minutes: Number(minutes), percent: null })}>Remove reserve</Button>}</p>)}
        {source.kind === "cockpit_api" && <p className="text-muted-foreground">Member quotas and reserves are managed by Cockpit. Model access does not guarantee pool capacity.</p>}
        <div className="flex flex-wrap items-center gap-2">
          <span>Last check {source.checkedAt || source.observedAt ? localTime((source.checkedAt ?? source.observedAt)!) : "pending"}</span>
          {source.history[0] && <span>Observed {localTime(source.history[0].observedAt)} · {source.history[0].via}</span>}
          {source.pending && <span role="status">Refresh pending</span>}
          {source.canManage && <>
            <Button size="sm" variant="outline" disabled={source.pending || action.isPending} onClick={() => action.mutate({ action: "refresh", quotaId: source.id })}>Refresh quota</Button>
            <Button size="sm" variant="outline" disabled={action.isPending} onClick={() => action.mutate({ action: "setPaused", quotaId: source.id, paused: !source.paused })}>{source.paused ? "Resume new work" : "Pause new work"}</Button>
          </>}
        </div>
        <details className="border-t pt-2">
          <summary className="cursor-pointer">Workers ({source.bindings.length}) and quota history ({source.history.length})</summary>
          {source.bindings.map(binding => <div key={binding.id} className="mt-2 break-words">
            {binding.nodeId} · {binding.id.slice(0, 8)} · {binding.model} · {binding.online ? "Online" : "Offline"} · {binding.canExecute ? "Execution enabled" : "Observation only"}
            {binding.tasks.map(task => <Link key={task.taskId} className="block underline" href={`/projects/${projectId}/requirements/${task.requirementId}?task=${task.taskId}`}>{task.title}</Link>)}
          </div>)}
          <p className="my-2 text-xs text-muted-foreground">Observations include usage outside Task Weaver. Cache reads do not request a provider refresh.</p>
          <ol className="max-h-56 space-y-1 overflow-y-auto text-xs">
            {source.history.map((entry, i) => <li key={i}>Checked {localTime(entry.at)} · observed {localTime(entry.observedAt)} · {entry.via} · {entry.state}
              {entry.windows.map(w => ` · ${w.minutes ?? "?"} min: ${w.remaining == null ? "unknown" : w.remaining + "%"}`).join("")}</li>)}
          </ol>
        </details>
        {waiting.map(wait => <div key={wait.id} className="space-y-2 border-t pt-2">
          {!taskId && <Link className="underline" href={`/projects/${projectId}/requirements/${wait.requirementId}?task=${wait.taskId}`}>{wait.title}</Link>}
          <p>{wait.nodeId} · {workers.data?.find(item => item.nodeId === wait.nodeId)?.status ?? "Presence unknown"} · {wait.phase} · {wait.paused ? "Automatic resume paused" : "Automatic resume enabled"}</p>
          {!wait.resumable && <p>{wait.summary}</p>}
          {source.canManage && <div className="flex flex-wrap gap-2">
            {wait.resumable && <Button variant="outline" size="sm" disabled={action.isPending}
              onClick={() => action.mutate({ action: wait.paused ? "resume" : "pause", attemptId: wait.id })}>{wait.paused ? "Enable auto-resume" : "Pause auto-resume"}</Button>}
            <Button variant="outline" size="sm" disabled={action.isPending} onClick={() => {
              if (confirm("Stop this attempt and assign the in-progress task to yourself?")) action.mutate({ action: "takeover", attemptId: wait.id });
            }}>Take over</Button>
            <Button variant="outline" size="sm" disabled={action.isPending} onClick={() => {
              if (confirm("End this attempt? The task stays in progress and will need manual follow-up.")) action.mutate({ action: "cancel", attemptId: wait.id });
            }}>Cancel execution</Button>
          </div>}
        </div>)}
      </section>;
    })}
  </>;
}
