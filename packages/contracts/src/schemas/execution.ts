import { z } from "zod";

export const executionSchema = z.object({
  workspace: z.enum(["direct", "files", "git"]).optional(),
  repositoryId: z.string().uuid().optional(),
  branch: z.string().regex(/^(?![-.])(?!.*(?:\.\.|\/\.|\/\/|\.lock(?:\/|$)))[\w./-]{1,200}(?<![./])$/).optional(),
  submission: z.enum(["report", "push"]).optional(),
  cleanup: z.enum(["success", "keep"]).optional(),
}).strict();

export type Execution = z.infer<typeof executionSchema>;
type Layer = { assigneeType?: string | null; execution?: Execution | null; description?: string | null; title?: string; tags?: string[] | null };
type Requirement = Layer & { executionDefaults?: Execution | null; workflow?: unknown; workflowSource?: string | null };
type Link = { repositoryId: string; workingBranch?: string | null; baseBranch?: string | null };

function intent(text: string) {
  const direct = /direct (?:answer|reply)|write (?:back|the .* back)|text.only|no (?:workspace|directory)|\u76f4\u63a5(?:\u628a.*)?(?:\u5199\u56de|\u56de\u586b|\u7b54\u590d|\u56de\u590d)|\u4e0d\u5efa\u76ee\u5f55|\u53ea\u5199\u56de|\u5199\u56de\u4efb\u52a1/i.test(text);
  const files = /\b(?:attachments?|upload|files?|pdf|spreadsheet)\b|\u9644\u4ef6|\u4e0a\u4f20|\u6587\u4ef6|\u8868\u683c/i.test(text);
  const noGit = /(?:no|without|do not use|don't use|\u4e0d\u7528|\u4e0d\u8981\u7528|\u65e0\u9700|\u4e0d\u4f7f\u7528)\s*git\b/i.test(text);
  const independent = /independent branch|separate branch|\u72ec\u7acb\u5206\u652f|\u5355\u72ec\u5f00\u5206\u652f|\u9a8c\u6536.*\u518d(?:\u5408\u5e76|\u96c6\u6210)/i.test(text);
  const suppressPush = /(?:no|without|do not|don't|never)\s+(?:commit|push)|(?:\u4e0d\u8981|\u7981\u6b62|\u4e0d)(?:\u63a8\u9001|\u63d0\u4ea4)/i.test(text);
  const git = independent || /\b(?:push|commit|checkout|implement|refactor|fix|code changes?|development branch)\b|\u5f00\u53d1\u5206\u652f|\u63d0\u4ea4\u4ee3\u7801|\u4fee\u590d|\u91cd\u6784|\u4fee\u6539\u4ee3\u7801/i.test(text);
  const target = text.match(/(?:push to|commit to|\u63a8\u9001\u5230|\u63d0\u4ea4\u5230)\s*[`'"]?([\w./-]+)/i)?.[1];
  return { suppressPush, workspace: direct ? "direct" : files && (!git || noGit) ? "files" : noGit ? "direct" : git ? "git" : undefined,
    conflict: (direct || noGit) && (git && !!target || independent), independent, target } as const;
}

export function resolveExecution(task: Layer, requirement: Requirement, links: Link[] = []) {
  const sources: Record<string, string> = {};
  const config: Execution = {};
  let blocker: string | undefined;
  let independent = false;
  let target: string | undefined;
  const workflow = requirement.workflow as { worktreeMode?: string; delivery?: { method?: string } } | null;
  const legacy = requirement.executionDefaults == null;
  const method = workflow?.delivery?.method;
  const prior: Execution = requirement.workflowSource !== "basic" && method && (method !== "none" || workflow?.worktreeMode !== "auto")
    ? { workspace: method.startsWith("git") ? "git" : workflow?.worktreeMode === "none" && method === "none" ? "direct" : "files" } : {};
  for (const [name, layer] of [["task", task], ["requirement", requirement], ["workflow", { execution: prior }],
    ["project", { execution: requirement.executionDefaults }]] as const satisfies readonly (readonly [string, Layer])[]) {
    const hint = intent((!legacy && "description" in layer && layer.description) || "");
    const prefs = layer.execution ?? {};
    if (!config.submission && hint.suppressPush) {
      if (prefs.submission === "push") blocker = "Resolve the conflicting push instructions before delivery.";
      config.submission = "report";
      sources.submission = name + " description";
    }
    if (name === "project" && !config.workspace && !legacy) {
      config.workspace = intent(task.title ?? "").workspace;
      if (config.workspace) sources.workspace = "task title";
    }
    if (!config.workspace && (hint.workspace || prefs.workspace)) {
      if (hint.conflict || (prefs.workspace && hint.workspace && prefs.workspace !== hint.workspace && [prefs.workspace, hint.workspace].includes("git")))
        blocker = "Conflicting Git and local instructions. Clarify the workspace before delivery.";
      config.workspace = prefs.workspace ?? hint.workspace;
      sources.workspace = name + (prefs.workspace ? "" : " description");
      independent = hint.independent;
      target = hint.target;
    }
    for (const key of ["branch", "repositoryId", "submission", "cleanup"] as const) {
      if (!config[key] && prefs[key]) { Object.assign(config, { [key]: prefs[key] }); sources[key] = name; }
    }
  }
  const role = task.tags?.find(tag => ["worker:integration", "worker:coordinator", "worker:acceptance"].includes(tag));
  if (role && role !== "worker:coordinator") {
    // Review and integration cover the linked sources, including multi-repository plans.
    delete config.repositoryId;
    delete sources.repositoryId;
  }
  const mode = role ? (role === "worker:integration" && task.assigneeType !== "human") || (role === "worker:acceptance" && links.length) ? "git" : "files"
    : config.workspace ?? (legacy ? links.length ? "git" : "files" : intent(task.title ?? "").workspace ?? "direct");
  if (role) sources.workspace = role;
  sources.workspace ??= legacy ? "legacy plan" : "automatic";
  if (links.length && sources.repositoryId === "project" && !links.some(link => link.repositoryId === config.repositoryId)) {
    delete config.repositoryId;
    sources.repositoryId = "linked repository";
  }
  const selected = config.repositoryId ? links.filter(link => link.repositoryId === config.repositoryId) : links;
  if (selected.length && sources.branch === "project") {
    config.branch = undefined;
    sources.branch = "linked repository";
  }
  const branch = config.branch ?? selected[0]?.workingBranch;
  const submission = role === "worker:acceptance" || role === "worker:coordinator" ? "report" : config.submission ?? "push";
  if (mode === "git") {
    if (!selected.length && (!branch || !config.repositoryId || requirement.executionDefaults?.branch !== branch || requirement.executionDefaults?.repositoryId !== config.repositoryId)) blocker = "Choose a repository and development branch.";
    if (selected.some(link => !link.workingBranch || (config.branch && config.branch !== link.workingBranch)) || (target && target !== branch))
      blocker = "Delivery target differs from the authorized development branch.";
    if ((independent || role === "worker:integration") && (!selected.length || selected.some(link => !link.baseBranch || link.baseBranch === link.workingBranch)))
      blocker = "Link a separate working branch and integration target.";
    if (!legacy && submission === "push" && [branch, ...selected.map(link => role === "worker:integration" ? link.baseBranch : link.workingBranch)].some(name => /^(main|master|production|prod)$/i.test(name ?? ""))) blocker = "Choose a development branch. Protected delivery requires separate authorization.";
  } else {
    for (const key of ["branch", "repositoryId", "submission"]) delete sources[key];
  }
  const targets = selected.length ? selected.map(link => role === "worker:integration" ? link.baseBranch : link.workingBranch) : [branch];
  if (mode !== "direct") sources.cleanup ??= "automatic";
  else delete sources.cleanup;
  if (mode === "git") { sources.branch ??= "linked repository"; sources.submission ??= "automatic"; }
  return { mode, sources, blocker, cleanup: config.cleanup ?? (legacy ? "keep" : "success"),
    repositoryId: mode === "git" ? config.repositoryId : undefined, branch: mode === "git" ? branch : undefined,
    submission: mode === "git" ? submission : "report",
    summary: role === "worker:integration" && task.assigneeType === "human" ? "Human integration · record evidence after review" : mode === "direct" ? "Direct answer in Task Weaver" : mode === "files" ? "File workspace \u00b7 upload report" :
      `Git \u00b7 ${submission} \u00b7 ${targets.filter(Boolean).join(", ") || "target required"}` } as const;
}
