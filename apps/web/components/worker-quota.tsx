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
  return <>
    {action.error && <p role="alert">{action.error.message}</p>}
    {query.data?.map(source => {
      const waiting = source.waiting.filter(wait => !taskId || taskId === wait.taskId);
      if (!waiting.length && (taskId || source.state === "available")) return null;
      const lastChecker = workers.data?.find(item => item.workerId === source.workerId);
      const worker = workers.data?.find(item => item.status === "online" && item.nodeId === (waiting[0]?.nodeId ?? lastChecker?.nodeId)) ?? lastChecker;
      const reason = { billing: "Billing requires attention", auth: "Authentication required", unknown: "Quota unavailable",
        cooldown: "Waiting for quota", available: "Quota last reported available" }[source.state];
      return <section key={source.id} className="space-y-2 rounded-lg border bg-muted/20 p-4 text-left text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="secondary">{reason}</Badge>
          <span>{worker?.nodeId ?? waiting[0]?.nodeId ?? "Worker"} · {worker?.status ?? "Presence unknown"}</span>
          {source.retryAt ? <ResetTime value={source.retryAt} /> : source.state !== "available" && <span>Reset time unknown</span>}
        </div>
        {source.windows.map((window, i) => <p key={i} className="text-muted-foreground">
          {window.minutes === 10080 ? "Weekly" : window.minutes === 300 ? "5 hours" : window.minutes ? `${window.minutes} min` : "Quota window"}
          {" · "}{window.remaining == null ? "Remaining unknown" : `${window.remaining}% remaining`}
          {window.resetAt && ` · Resets ${localTime(window.resetAt)}`}
        </p>)}
        <div className="flex flex-wrap items-center gap-2">
          <span>Last check {source.observedAt ? localTime(source.observedAt) : "pending"}</span>
          {source.pending && <span role="status">Refresh pending</span>}
          {source.canManage && <Button size="sm" variant="outline" disabled={source.pending || action.isPending}
            onClick={() => action.mutate({ action: "refresh", quotaId: source.id })}>Refresh quota</Button>}
        </div>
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
