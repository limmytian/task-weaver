"use client";

import { useState } from "react";
import { toast } from "sonner";
import type { TaskStatus, RequirementStatus } from "@task-weaver/contracts";
import { trpc } from "@/trpc/client";
import { Button } from "./ui/button";
import { ConfirmDialog } from "./confirm-dialog";

export function ProjectStatusAction({ id, name, status }: { id: string; name: string; status: "active" | "archived" }) {
  const [open, setOpen] = useState(false);
  const utils = trpc.useUtils();
  const access = trpc.project.managedIds.useQuery();
  const archive = status === "active";
  const impact = trpc.project.archiveImpact.useQuery({ id }, { enabled: open && archive, retry: false });
  const update = trpc.project.update.useMutation({
    onSuccess: () => toast.success(archive ? "Project archived" : "Project restored"),
    onSettled: () => {
      void utils.project.invalidate();
      void utils.auth.permissions.invalidate();
    },
  });
  if (!access.data?.includes(id)) return null;
  const change = () => update.mutate({ id, data: { status: archive ? "archived" : "active", expectedStatus: status } });
  return <div>
    <Button type="button" variant="outline" size="sm" disabled={update.isPending} onClick={() => archive ? setOpen(true) : change()}>
      {archive ? "Archive project" : "Restore project"}
    </Button>
    {update.error && <p role="alert" className="mt-2 text-sm text-destructive">{update.error.message} {archive &&
      <a className="underline" href={`/projects/${id}?tab=workers`}>Inspect workers</a>}</p>}
    <ConfirmDialog open={open} onOpenChange={setOpen} title="Archive project?" confirmLabel="Archive" destructive
      pending={impact.isFetching || update.isPending}
      description={`${impact.data ? `${impact.data.todo} to do · ${impact.data.unresolved} running or unresolved attempts. ` : ""}New work in “${name}” will stop. Queued tasks will wait. Resolve active attempts first. Tasks, requirements and evidence are retained. You can restore the project later.`}
      onConfirm={change} />
  </div>;
}

export function RequirementProgress({ id, status, title }: { id: string; status: RequirementStatus; title: string }) {
  const utils = trpc.useUtils();
  const update = trpc.requirement.update.useMutation({
    onSettled: () => { void utils.requirement.invalidate(); },
    onError: error => toast.error(error.message),
  });
  return <select aria-label={`Progress for ${title}`} className="rounded border bg-background p-1 text-xs"
    value={status} disabled={status === "cancelled" || update.isPending} onClick={event => event.stopPropagation()}
    onChange={event => update.mutate({ id, data: { status: event.target.value as RequirementStatus, expectedStatus: status } })}>
    {Object.entries({ draft: "Draft", approved: "Approved", in_progress: "In progress", in_review: "In review", ready_to_merge: "Ready to merge", done: "Done", archived: "Archived", cancelled: "Cancelled" })
      .map(([key, label]) => <option key={key} value={key}>{label}</option>)}
  </select>;
}

export function TaskProgress({ id, status, title, version }: { id: string; status: TaskStatus; title: string; version: number }) {
  const utils = trpc.useUtils();
  const update = trpc.task.updateStatus.useMutation({
    onSettled: () => { void utils.task.invalidate(); void utils.requirement.invalidate(); },
    onSuccess: result => { if (result.warnings.length) toast.warning(result.warnings[0]!.next); },
    onError: error => toast.error(error.message),
  });
  return <select aria-label={`Progress for ${title}`} className="rounded border bg-background p-1 text-xs"
    value={status} disabled={status === "cancelled" || update.isPending} onClick={event => event.stopPropagation()}
    onChange={event => update.mutate({ id, status: event.target.value as TaskStatus, expectedVersion: version })}>
    {Object.entries({ todo: "To do", in_progress: "In progress", in_review: "In review", done: "Done", cancelled: "Cancelled" })
      .map(([key, label]) => <option key={key} value={key}>{label}</option>)}
  </select>;
}
