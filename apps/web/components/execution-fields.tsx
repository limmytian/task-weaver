"use client";

import { useState, type ReactNode } from "react";
import { executionSchema, type Execution, type resolveExecution } from "@task-weaver/contracts";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";

export type { Execution };

export function Examples({ onPick }: { onPick: (text: string) => void }) {
  return <details><summary className="cursor-pointer text-sm text-muted-foreground">Insert an editable example</summary>
    {["Summarize progress and write back a direct answer. No workspace.",
      "Prepare a report from the attachments and upload it without Git.",
      "Commit fixes to the shared development branch.",
      "Use a separate branch and integrate only after acceptance."].map(text =>
      <button key={text} type="button" className="block py-1 text-left text-sm hover:underline" onClick={() => onPick(text)}>{text}</button>)}
  </details>;
}

export function ExecutionFields({ value, onChange }: { value: Execution; onChange: (value: Execution) => void }) {
  function set(key: keyof Execution, input: string) {
    const next = { ...value };
    if (input) Object.assign(next, { [key]: input });
    else delete next[key];
    onChange(next);
  }
  const select = (key: keyof Execution, title: string, options: string[]) =>
    <label className="grid gap-1">{title}<select aria-label={title} className="rounded border bg-background p-2" value={value[key] ?? ""} onChange={e => set(key, e.target.value)}>
      <option value="">Inherit</option>{options.map(option => <option key={option} value={option}>{option}</option>)}
    </select></label>;
  return <div className="grid gap-2 text-sm">
    {select("workspace", "Workspace", ["direct", "files", "git"])}
    {value.workspace !== "direct" && select("cleanup", "Clean up", ["success", "keep"])}
    {(!value.workspace || value.workspace === "git") && <details open={!!(value.repositoryId || value.branch || value.submission)}>
      <summary className="cursor-pointer">Git delivery</summary>
      <label>Repository ID<Input value={value.repositoryId ?? ""} onChange={e => set("repositoryId", e.target.value)} /></label>
      <label>Development branch<Input value={value.branch ?? ""} onChange={e => set("branch", e.target.value)} /></label>
      {select("submission", "Submission", ["report", "push"])}
    </details>}
    <Button type="button" variant="outline" size="sm" onClick={() => onChange({})}>Restore inheritance</Button>
  </div>;
}

export function ExecutionEditor({ value, save }: { value?: Execution | null; save: (value: Execution) => void }) {
  const [draft, set] = useState(value ?? {});
  const parsed = executionSchema.safeParse(draft);
  return <div className="space-y-2">
    <ExecutionFields value={draft} onChange={set} />
    {!parsed.success && <p role="alert">Check the repository UUID and branch name.</p>}
    <Button type="button" disabled={!parsed.success} onClick={() => save(draft)}>Save execution settings</Button>
  </div>;
}

export function Preview({ label, preview, children }: { label?: string; preview: ReturnType<typeof resolveExecution>; children?: ReactNode }) {
  return <details className="rounded border p-2 text-sm"><summary className="cursor-pointer">
    {label && label + " · "}{preview.summary}{preview.blocker && <span className="block text-destructive">{preview.blocker}</span>}
  </summary>
    {Object.entries(preview.sources).map(([key, source]) => <p key={key}>{key} · {source}</p>)}
    {children}
  </details>;
}

export function SubmitResult({ onSubmit }: { onSubmit: (value: { text?: string; url?: string; documentId?: string; fileVersionId?: string }) => void }) {
  const [text, setText] = useState("");
  const [url, setUrl] = useState("");
  const [documentId, setDocument] = useState("");
  const [fileVersionId, setFile] = useState("");
  return <details className="space-y-2 text-sm"><summary className="cursor-pointer">Submit and complete</summary>
    <Textarea placeholder="Result (optional)" value={text} onChange={e => setText(e.target.value)} />
    <Input placeholder="Link or pull request (optional)" value={url} onChange={e => setUrl(e.target.value)} />
    <details><summary>Reference a project attachment</summary>
      <Input placeholder="Document ID" value={documentId} onChange={e => setDocument(e.target.value)} />
      <Input placeholder="File version ID" value={fileVersionId} onChange={e => setFile(e.target.value)} />
    </details>
    <Button type="button" onClick={() => onSubmit({ text: text || undefined, url: url || undefined,
      documentId: documentId || undefined, fileVersionId: fileVersionId || undefined })}>Submit and complete</Button>
  </details>;
}
