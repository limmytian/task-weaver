"use client";

import { useState } from "react";
import { toast } from "sonner";
import { trpc } from "@/trpc/client";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";

type Kind = "human" | "agent";
type Item = { id: string; title: string };
type Props = {
  task: Item & {
    status: string; version: number;
    review: { kind: Kind; reviewerId: string; criteria: string[]; reworkTaskIds: string[]; maxRounds: number } | null;
    dependencies: { type: string; dependsOn: Item }[];
    dependents: { type: string; task: Item }[];
  };
  candidates: { id: string; type: Kind; displayName: string }[];
  onChange: () => void;
  onSelect?: (id: string) => void;
};

const field = "block w-full rounded-md border bg-background p-2 text-sm";
const toggle = (list: string[], id: string) => list.includes(id) ? list.filter(i => i !== id) : [...list, id];

export function ReviewPanel({ task, candidates, onChange, onSelect }: Props) {
  const config = task.review;
  const [kind, setKind] = useState<Kind>(config?.kind ?? "human");
  const [reviewerId, setReviewer] = useState(config?.reviewerId ?? "");
  const [criteria, setCriteria] = useState(config?.criteria.join("\n") ?? "");
  const [maxRounds, setLimit] = useState(config?.maxRounds ?? 2);
  const [allowed, setAllowed] = useState(config?.reworkTaskIds ?? []);
  const [targets, setTargets] = useState<string[]>([]);
  const [feedback, setFeedback] = useState("");
  const [checks, setChecks] = useState<boolean[]>(config?.criteria.map(() => false) ?? []);
  const blockers = task.dependencies.filter(d => d.type === "blocks").map(d => d.dependsOn);
  const downstream = task.dependents.filter(d => d.type === "blocks").map(d => d.task);
  const query = trpc.task.review.useQuery({ id: task.id }, { enabled: !!config, retry: false, refetchOnWindowFocus: false });
  const view = query.data;
  const options = { onSuccess: onChange, onError: (error: { message: string }) =>
    toast.error(error.message, { description: "Refresh the inputs and check reviewer and project permissions." }) };
  const save = trpc.task.update.useMutation(options);
  const decide = trpc.task.decideReview.useMutation(options);
  const names = (items: Item[]) => items.map(item =>
    <button key={item.id} type="button" className="mr-2 text-left underline" onClick={() => onSelect?.(item.id)}>{item.title}</button>);
  const passed = checks.every(Boolean);
  return <section className="mt-5 space-y-3 rounded-lg border p-4 text-sm">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-medium">{config ? (config.kind === "agent" ? "AI review" : "Human review") : "Acceptance review"}</h3>
      {view && <span className="rounded-md bg-muted px-2 py-1 text-xs capitalize">{view.state.replaceAll("_", " ")}</span>}
    </div>
    {config && <p className="break-words">Reviewer · {candidates.find(a => a.id === config.reviewerId)?.displayName ?? config.reviewerId}</p>}
    {blockers.length > 0 && <p>Inputs · {names(blockers)}</p>}
    {downstream.length > 0 && <p>Gates · {names(downstream)}</p>}
    {task.status === "todo" && <details>
      <summary className="cursor-pointer font-medium">{config ? "Edit review" : "Configure review"}</summary>
      {!blockers.length ? <p className="mt-2">Add blocking dependencies below to choose what to review.</p> :
        <div className="mt-3 space-y-3">
          <label>Review type<select className={field} value={kind} onChange={e => { setKind(e.target.value as Kind); setReviewer(""); }}>
            <option value="human">Human</option><option value="agent">AI</option>
          </select></label>
          <label>Reviewer<select className={field} value={reviewerId} onChange={e => setReviewer(e.target.value)}>
            <option value="">Select a project member</option>
            {candidates.filter(a => a.type === kind).map(a => <option key={a.id} value={a.id}>{a.displayName}</option>)}
          </select></label>
          <label>Criteria, one per line<Textarea value={criteria} onChange={e => setCriteria(e.target.value)} /></label>
          <fieldset><legend>Eligible rework tasks</legend>{blockers.map(item => <label className="block" key={item.id}>
            <input type="checkbox" checked={allowed.includes(item.id)} onChange={() => setAllowed(toggle(allowed, item.id))} /> {item.title}
          </label>)}</fieldset>
          {kind === "agent" && <label>Automatic repair limit<input className={field} type="number" min={0} max={10}
            value={maxRounds} onChange={e => setLimit(Number(e.target.value))} /></label>}
          <Button size="sm" disabled={!reviewerId || !criteria.trim() || save.isPending} onClick={() => save.mutate({
            id: task.id, data: { expectedVersion: task.version, review: { kind, reviewerId, criteria: criteria.split("\n").filter(s => s.trim()), maxRounds, reworkTaskIds: allowed } },
          })}>Save review</Button>
        </div>}
    </details>}
    {query.isError && <p role="alert">Cannot load evidence. Ask the project owner for access.</p>}
    {view && config && <>
      {view.inputs.map(item => <div className="break-all text-xs text-muted-foreground" key={item.taskId}>
        {blockers.find(b => b.id === item.taskId)?.title} · v{item.version} · {item.status}
        {item.documentId ? <a className="ml-1 underline" href={`/projects/documents/${item.documentId}`}>Artifact {item.fileId}</a> : " · Task record"}
        {item.deliveries?.map(hash => <div key={hash}>{hash}</div>)}
      </div>)}
      {view.state === "stale" && <p>Inputs changed. Inspect the new evidence{config.kind === "agent" ? " and reopen this task for a new Worker review" : ""}.</p>}
      {view.state === "escalated" && <p>Automatic repair stopped. Inspect the findings and decide how to proceed.</p>}
      {view.state === "execution_attention" && <p>Worker execution needs attention. No review decision was recorded for this attempt.</p>}
      {config.kind === "human" && !view.canDecide && view.state === "pending" &&
        <p>Ask the assigned reviewer with project write access to decide.</p>}
      {view.canDecide && view.ready && !["accepted", "cancelled", "escalated"].includes(view.state) ?
        <div className="space-y-2">
          <p>Check each criterion that passed.</p>
          {config.criteria.map((text, i) => <label key={i} className="block"><input type="checkbox" checked={checks[i]}
            onChange={() => setChecks(checks.map((v, j) => i === j ? !v : v))} /> {text}</label>)}
          <Textarea aria-label="Review feedback" placeholder="Decision and evidence" value={feedback} onChange={e => setFeedback(e.target.value)} />
          {!passed && <fieldset><legend>Return for rework</legend>{blockers.filter(b => config.reworkTaskIds.includes(b.id)).map(item =>
            <label key={item.id} className="block"><input type="checkbox" checked={targets.includes(item.id)}
              onChange={() => setTargets(toggle(targets, item.id))} /> {item.title}</label>)}</fieldset>}
          <Button size="sm" disabled={!feedback.trim() || decide.isPending || view.version !== task.version} onClick={() => decide.mutate({
            id: task.id, decision: { decision: passed ? "accept" : "changes_requested", feedback, checks, targets: passed ? [] : targets,
              expectedVersion: view.version, fingerprint: view.fingerprint },
          })}>{passed ? "Accept inputs" : targets.length ? "Request changes" : "Escalate findings"}</Button>
        </div> : <ul className="list-inside list-disc">{config.criteria.map((text, i) => <li key={i}>{text}</li>)}</ul>}
      {view.history.map(row => <details key={row.id} className="break-words border-t pt-2">
        <summary className="cursor-pointer">Round {row.round} · {row.decision.replaceAll("_", " ")} · {new Date(row.createdAt).toLocaleString()}</summary>
        <p className="whitespace-pre-wrap">{row.feedback}</p>
        <p className="text-xs">{row.actorType} · {row.actorId}</p>
        {row.config.criteria.map((text, i) => <p key={i}>{row.checks[i] ? "Passed" : "Failed"} · {text}</p>)}
        {row.inputs.map(item => <p className="break-all text-xs" key={item.taskId}>{row.targets.includes(item.taskId) ? "Rework" : "Input"} · {item.taskId} v{item.version} · {item.outputId ?? "Task record"}</p>)}
      </details>)}
    </>}
  </section>;
}
