import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { collectReviewContext, resolveReviewTarget } from "../plugins/codex/scripts/lib/git.mjs";
import {
  captureReviewBaseline,
  clearReviewBaseline,
  getTurnRepositoryChanges
} from "../plugins/codex/scripts/lib/stop-review-state.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

test("resolveReviewTarget prefers working tree when repo is dirty", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");

  const target = resolveReviewTarget(cwd, {});

  assert.equal(target.mode, "working-tree");
});

test("resolveReviewTarget falls back to branch diff when repo is clean", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "change"], { cwd });

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "branch");
  assert.match(target.label, /main/);
  assert.match(context.content, /Branch Diff/);
});

test("default branch names with special characters are passed to git literally", () => {
  const cwd = makeTempDir();
  const branchName = "main&branch-helper&x";
  const helperOutputPath = path.join(cwd, "branch-helper-output");
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "branch-helper.cmd"), "@echo branch-helper>branch-helper-output\r\n");
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('base');\n");
  run("git", ["add", "app.js", "branch-helper.cmd"], { cwd });
  run("git", ["commit", "-m", "base"], { cwd });
  run("git", ["branch", "-m", branchName], { cwd, shell: false });
  run("git", ["update-ref", `refs/remotes/origin/${branchName}`, branchName], { cwd, shell: false });
  run("git", ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branchName}`], {
    cwd,
    shell: false
  });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('feature');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "feature"], { cwd });

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "branch");
  assert.equal(target.baseRef, branchName);
  assert.match(context.content, /Branch Diff/);
  assert.equal(fs.existsSync(helperOutputPath), false);
});

test("resolveReviewTarget honors explicit base overrides", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "change"], { cwd });

  const target = resolveReviewTarget(cwd, { base: "main" });

  assert.equal(target.mode, "branch");
  assert.equal(target.baseRef, "main");
});

test("resolveReviewTarget requires an explicit base when no default branch can be inferred", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["branch", "-m", "feature-only"], { cwd });

  assert.throws(
    () => resolveReviewTarget(cwd, {}),
    /Unable to detect the repository default branch\. Pass --base <ref> or use --scope working-tree\./
  );
});

test("collectReviewContext keeps inline diffs for tiny adversarial reviews", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('INLINE_MARKER');\n");

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(context.inputMode, "inline-diff");
  assert.equal(context.fileCount, 1);
  assert.match(context.collectionGuidance, /primary evidence/i);
  assert.match(context.content, /INLINE_MARKER/);
});

test("collectReviewContext skips untracked directories in working tree review", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });

  const nestedRepoDir = path.join(cwd, ".claude", "worktrees", "agent-test");
  fs.mkdirSync(nestedRepoDir, { recursive: true });
  initGitRepo(nestedRepoDir);

  const target = resolveReviewTarget(cwd, { scope: "working-tree" });
  const context = collectReviewContext(cwd, target);

  assert.match(context.content, /### \.claude\/worktrees\/agent-test\/\n\(skipped: directory\)/);
});

test("collectReviewContext skips broken untracked symlinks instead of crashing", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.symlinkSync("missing-target", path.join(cwd, "broken-link"));

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "working-tree");
  assert.match(context.content, /### broken-link/);
  assert.match(context.content, /skipped: broken symlink or unreadable file/i);
});

test("collectReviewContext falls back to lightweight context for larger adversarial reviews", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  for (const name of ["a.js", "b.js", "c.js"]) {
    fs.writeFileSync(path.join(cwd, name), `export const value = "${name}-v1";\n`);
  }
  run("git", ["add", "a.js", "b.js", "c.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "a.js"), 'export const value = "SELF_COLLECT_MARKER_A";\n');
  fs.writeFileSync(path.join(cwd, "b.js"), 'export const value = "SELF_COLLECT_MARKER_B";\n');
  fs.writeFileSync(path.join(cwd, "c.js"), 'export const value = "SELF_COLLECT_MARKER_C";\n');

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(context.inputMode, "self-collect");
  assert.equal(context.fileCount, 3);
  assert.match(context.collectionGuidance, /lightweight summary/i);
  assert.match(context.collectionGuidance, /read-only git commands/i);
  assert.doesNotMatch(context.content, /SELF_COLLECT_MARKER_[ABC]/);
  assert.match(context.content, /## Changed Files/);
});

test("collectReviewContext falls back to lightweight context for oversized single-file diffs", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "export const value = 'v1';\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), `export const value = '${"x".repeat(512)}';\n`);

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target, { maxInlineDiffBytes: 128 });

  assert.equal(context.fileCount, 1);
  assert.equal(context.inputMode, "self-collect");
  assert.ok(context.diffBytes > 128);
  assert.doesNotMatch(context.content, /xxx/);
  assert.match(context.content, /## Changed Files/);
});

test("collectReviewContext keeps untracked file content in lightweight working tree context", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  for (const name of ["a.js", "b.js"]) {
    fs.writeFileSync(path.join(cwd, name), `export const value = "${name}-v1";\n`);
  }
  run("git", ["add", "a.js", "b.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "a.js"), 'export const value = "TRACKED_MARKER_A";\n');
  fs.writeFileSync(path.join(cwd, "b.js"), 'export const value = "TRACKED_MARKER_B";\n');
  fs.writeFileSync(path.join(cwd, "new-risk.js"), 'export const value = "UNTRACKED_RISK_MARKER";\n');

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(context.inputMode, "self-collect");
  assert.equal(context.fileCount, 3);
  assert.doesNotMatch(context.content, /TRACKED_MARKER_[AB]/);
  assert.match(context.content, /## Untracked Files/);
  assert.match(context.content, /UNTRACKED_RISK_MARKER/);
});

test("stop review retains parent index changes at paths shared with a linked worktree", (t) => {
  const cwd = makeTempDir();
  const sessionId = "overlapping-index-path";
  initGitRepo(cwd);
  t.after(() => clearReviewBaseline(cwd, sessionId));

  const git = (args) => {
    const result = run("git", args, { cwd, shell: false });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  fs.writeFileSync(path.join(cwd, "work.js"), "const value = 0;\n");
  git(["add", "work.js"]);
  git(["commit", "-m", "initial commit"]);
  const initial = git(["rev-parse", "HEAD"]);

  const nested = path.join(cwd, "nested");
  fs.mkdirSync(nested);
  const file = path.join(nested, "work.js");
  fs.copyFileSync(path.join(cwd, "work.js"), file);
  git(["add", "nested/work.js"]);
  git(["commit", "-m", "track nested path in parent"]);
  fs.unlinkSync(file);
  fs.rmdirSync(nested);

  git(["worktree", "add", "--detach", "nested", initial]);
  fs.writeFileSync(file, "const value = 1;\n");
  captureReviewBaseline(cwd, sessionId);
  git(["add", "--", "nested/work.js"]);

  assert.deepEqual(getTurnRepositoryChanges(cwd, sessionId)?.files, ["nested/work.js"]);
});

test("a slow interrupted-turn refresh cannot overwrite another process's fresh baseline", (t) => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  const sessionId = "overlapping-refresh";
  const transcriptPath = path.join(makeTempDir(), "session.jsonl");
  t.after(() => clearReviewBaseline(cwd, sessionId));
  captureReviewBaseline(cwd, sessionId, transcriptPath);
  fs.writeFileSync(transcriptPath, JSON.stringify({
    type: "user", message: { role: "user", content: "[Request interrupted by user]" }
  }) + "\n");

  // Pause this hook after it reads the old baseline. Let a second hook finish
  // and Claude edit the tree before the first hook takes its Git snapshot.
  const read = fs.readFileSync;
  let refreshed;
  const stub = t.mock.method(fs, "readFileSync", (file, ...args) => {
    const data = read(file, ...args);
    if (typeof file === "string" && path.basename(file).startsWith("stop-review-")) {
      stub.mock.restore();
      const moduleUrl = new URL("../plugins/codex/scripts/lib/stop-review-state.mjs", import.meta.url);
      refreshed = run(process.execPath, ["--input-type=module", "-e",
        `import { captureReviewBaseline } from ${JSON.stringify(moduleUrl.href)};
         captureReviewBaseline(...process.argv.slice(1));`,
        cwd, sessionId, transcriptPath
      ], { shell: false });
      fs.writeFileSync(path.join(cwd, "work.js"), "const value = 1;\n");
    }
    return data;
  });
  captureReviewBaseline(cwd, sessionId, transcriptPath);
  assert.equal(refreshed?.status, 0, refreshed?.stderr);
  assert.deepEqual(getTurnRepositoryChanges(cwd, sessionId)?.files, ["work.js"]);
});

test("an unfinished replacement forces review until the baseline is cleared", (t) => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  const sessionId = "interrupted-replacement";
  const transcriptPath = path.join(makeTempDir(), "session.jsonl");
  t.after(() => clearReviewBaseline(cwd, sessionId));
  captureReviewBaseline(cwd, sessionId, transcriptPath);
  fs.writeFileSync(transcriptPath, JSON.stringify({
    type: "user", message: { role: "user", content: "[Request interrupted by user]" }
  }) + "\n");
  const rename = t.mock.method(fs, "renameSync", () => { throw new Error("replacement failed"); });
  captureReviewBaseline(cwd, sessionId, transcriptPath);
  rename.mock.restore();
  assert.equal(getTurnRepositoryChanges(cwd, sessionId), null);
  const [claim] = rename.mock.calls[0].arguments;
  clearReviewBaseline(cwd, sessionId);
  assert.equal(fs.existsSync(claim), false);
  captureReviewBaseline(cwd, sessionId, transcriptPath);
  assert.deepEqual(getTurnRepositoryChanges(cwd, sessionId)?.files, []);
});

test("an interruption clears an unavailable baseline before the next turn", (t) => {
  const cwd = makeTempDir();
  const transcriptPath = path.join(makeTempDir(), "session.jsonl");
  const sessionId = "interrupted-missing-baseline";
  t.after(() => clearReviewBaseline(cwd, sessionId));
  captureReviewBaseline(cwd, sessionId, transcriptPath);

  initGitRepo(cwd);
  captureReviewBaseline(cwd, sessionId, transcriptPath);
  assert.equal(getTurnRepositoryChanges(cwd, sessionId), null);

  const entry = {
    type: "user",
    message: {
      role: "user",
      content: [{ type: "text", text: "[Request interrupted by user]" }]
    }
  };
  fs.writeFileSync(transcriptPath, `${JSON.stringify(entry)}\n`);
  captureReviewBaseline(cwd, sessionId, transcriptPath);
  assert.deepEqual(getTurnRepositoryChanges(cwd, sessionId)?.files, []);
});
