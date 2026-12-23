import test from "node:test";
import assert from "node:assert/strict";
import { resolveExecution, executionSchema } from "./execution";

const repositoryId = "0a2deadb-8d71-4249-90af-68cce7f66665";
const executionDefaults = { repositoryId, branch: "dev", workspace: "git" as const, cleanup: "keep" as const };
const parent = { executionDefaults, description: "Commit fixes to the shared development branch" };
test("task exceptions, inheritance, omission and legacy workflows", () => {
  assert.equal(resolveExecution({}, { executionDefaults: {} }).mode, "direct");
  assert.equal(resolveExecution({}, {}).mode, "files");
  assert.equal(resolveExecution({}, { workflow: { worktreeMode: "none", delivery: { method: "none" } } }).mode, "direct");
  assert.equal(resolveExecution({ description: "Write back a direct answer" }, parent).mode, "direct");
  assert.equal(resolveExecution({ description: "Upload a file without Git" }, parent).mode, "files");
  const restored = resolveExecution({ execution: { cleanup: "success" } }, parent);
  assert.equal(restored.mode, "git");
  assert.equal(resolveExecution({ description: "Fix the issue but do not push" }, parent).submission, "report");
  assert.equal(resolveExecution({ title: "Direct answer" }, { executionDefaults }).mode, "direct");
  assert.equal(restored.cleanup, "success");
  assert.equal(restored.sources.branch, "project");
  assert.equal(restored.blocker, undefined);
  assert.equal(resolveExecution({}, parent).cleanup, "keep");
});
test("intent never authorizes a new destination or self-integration", () => {
  assert.ok(resolveExecution({ description: "Push to prod" }, parent).blocker);
  assert.ok(resolveExecution({ description: "Use a separate branch" }, parent).blocker);
  assert.ok(resolveExecution({ description: "No Git", execution: { workspace: "git" } }, parent).blocker);
  assert.ok(resolveExecution({ tags: ["worker:integration"] }, parent, [{ repositoryId, workingBranch: "dev", baseBranch: "dev" }]).blocker);
  assert.equal(executionSchema.safeParse({ branch: "../outside" }).success, false);
});
