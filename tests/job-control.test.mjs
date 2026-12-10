import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import {
  buildSingleJobSnapshot,
  readStoredJob,
  resolveResultJob
} from "../plugins/codex/scripts/lib/job-control.mjs";
import { resolveStateDir, resolveStateFile, saveState, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";
import { initGitRepo, makeTempDir } from "./helpers.mjs";
import { SESSION_ID_ENV } from "../plugins/codex/scripts/lib/tracked-jobs.mjs";

test("exact local status and result remain available when the shared registry cannot be scanned", (t) => {
  const previousPluginData = process.env.CLAUDE_PLUGIN_DATA;
  process.env.CLAUDE_PLUGIN_DATA = makeTempDir();
  const workspace = makeTempDir();
  try {
    initGitRepo(workspace);
    const job = completedJob("task-local-exact", workspace);
    saveCompletedJob(workspace, job);
    t.mock.method(fs, "readdirSync", () => {
      throw new Error("Shared registry unavailable");
    });
    assert.equal(buildSingleJobSnapshot(workspace, job.id).job.id, job.id);
    assert.equal(resolveResultJob(workspace, job.id).job.id, job.id);
  } finally {
    if (previousPluginData == null) delete process.env.CLAUDE_PLUGIN_DATA;
    else process.env.CLAUDE_PLUGIN_DATA = previousPluginData;
  }
});

test("implicit result reports active jobs only from the current session", () => {
  const previousPluginData = process.env.CLAUDE_PLUGIN_DATA;
  const previousSession = process.env[SESSION_ID_ENV];
  process.env.CLAUDE_PLUGIN_DATA = makeTempDir();
  process.env[SESSION_ID_ENV] = "current-session";
  const workspace = makeTempDir();
  try {
    initGitRepo(workspace);
    for (const status of ["queued", "running"]) {
      saveState(workspace, { jobs: [
        { ...completedJob("other-job", workspace), status: "running", sessionId: "other-session" },
        { ...completedJob("current-job", workspace), status, sessionId: "current-session" }
      ] });
      assert.throws(() => resolveResultJob(workspace), new RegExp(`Job current-job is still ${status}`));
    }
    saveState(workspace, { jobs: [
      { ...completedJob("other-job", workspace), status: "running", sessionId: "other-session" }
    ] });
    assert.throws(() => resolveResultJob(workspace), /No finished Codex jobs/);
  } finally {
    if (previousPluginData == null) delete process.env.CLAUDE_PLUGIN_DATA;
    else process.env.CLAUDE_PLUGIN_DATA = previousPluginData;
    if (previousSession == null) delete process.env[SESSION_ID_ENV];
    else process.env[SESSION_ID_ENV] = previousSession;
  }
});

function completedJob(id, workspaceRoot) {
  return {
    id,
    kind: "task",
    jobClass: "task",
    title: "Codex Task",
    workspaceRoot,
    status: "completed",
    createdAt: "2026-07-25T10:00:00.000Z",
    updatedAt: "2026-07-25T10:01:00.000Z"
  };
}

function saveCompletedJob(workspaceRoot, job) {
  saveState(workspaceRoot, {
    version: 1,
    config: { stopReviewGate: false },
    jobs: [job]
  });
  writeJobFile(workspaceRoot, job.id, {
    ...job,
    result: { rawOutput: `result for ${job.id}` }
  });
}

test("prefix lookups deduplicate a non-Git workspace reached through a symlink", () => {
  const previousPluginData = process.env.CLAUDE_PLUGIN_DATA;
  const root = makeTempDir();
  const realParent = path.join(root, "real");
  const linkedParent = path.join(root, "link");
  const workspace = path.join(realParent, "project");
  const alias = path.join(linkedParent, "project");
  process.env.CLAUDE_PLUGIN_DATA = makeTempDir();

  try {
    fs.mkdirSync(workspace, { recursive: true });
    fs.symlinkSync(realParent, linkedParent, process.platform === "win32" ? "junction" : "dir");
    assert.equal(resolveStateDir(alias), resolveStateDir(workspace));
    const job = completedJob("task-symlink-prefix-1234", workspace);
    saveCompletedJob(workspace, job);

    const status = buildSingleJobSnapshot(alias, "task-symlink-prefix");
    assert.equal(status.job.id, job.id);
    const result = resolveResultJob(alias, "task-symlink-prefix");
    assert.equal(result.job.id, job.id);
    assert.equal(readStoredJob(result.workspaceRoot, result.job.id).result.rawOutput, `result for ${job.id}`);
  } finally {
    if (previousPluginData == null) delete process.env.CLAUDE_PLUGIN_DATA;
    else process.env.CLAUDE_PLUGIN_DATA = previousPluginData;
  }
});

test("explicit status and result lookups find a job after cwd moves to another repository", () => {
  const previousPluginData = process.env.CLAUDE_PLUGIN_DATA;
  const pluginData = makeTempDir();
  const originalWorkspace = makeTempDir();
  const currentWorkspace = makeTempDir();
  process.env.CLAUDE_PLUGIN_DATA = pluginData;

  try {
    initGitRepo(originalWorkspace);
    initGitRepo(currentWorkspace);
    const job = completedJob("task-cross-workspace-1234", originalWorkspace);
    saveCompletedJob(originalWorkspace, job);

    const status = buildSingleJobSnapshot(currentWorkspace, job.id);
    assert.equal(status.workspaceRoot, originalWorkspace);
    assert.equal(status.job.id, job.id);

    const result = resolveResultJob(currentWorkspace, "task-cross-workspace");
    assert.equal(result.workspaceRoot, originalWorkspace);
    assert.equal(result.job.id, job.id);
    assert.equal(readStoredJob(result.workspaceRoot, result.job.id).result.rawOutput, `result for ${job.id}`);
  } finally {
    if (previousPluginData == null) {
      delete process.env.CLAUDE_PLUGIN_DATA;
    } else {
      process.env.CLAUDE_PLUGIN_DATA = previousPluginData;
    }
  }
});

test("cross-workspace lookup rejects ambiguous prefixes", () => {
  const previousPluginData = process.env.CLAUDE_PLUGIN_DATA;
  const pluginData = makeTempDir();
  const firstWorkspace = makeTempDir();
  const secondWorkspace = makeTempDir();
  const currentWorkspace = makeTempDir();
  process.env.CLAUDE_PLUGIN_DATA = pluginData;

  try {
    for (const workspace of [firstWorkspace, secondWorkspace, currentWorkspace]) {
      initGitRepo(workspace);
    }
    saveCompletedJob(firstWorkspace, completedJob("task-shared-prefix-one", firstWorkspace));
    saveCompletedJob(secondWorkspace, completedJob("task-shared-prefix-two", secondWorkspace));

    assert.throws(
      () => buildSingleJobSnapshot(currentWorkspace, "task-shared-prefix"),
      /Job reference "task-shared-prefix" is ambiguous/
    );

    const exactJob = completedJob("task-shared-prefix", currentWorkspace);
    saveCompletedJob(currentWorkspace, exactJob);
    const exact = buildSingleJobSnapshot(currentWorkspace, exactJob.id);
    assert.equal(path.normalize(exact.workspaceRoot), path.normalize(currentWorkspace));
    assert.equal(exact.job.id, exactJob.id);
  } finally {
    if (previousPluginData == null) {
      delete process.env.CLAUDE_PLUGIN_DATA;
    } else {
      process.env.CLAUDE_PLUGIN_DATA = previousPluginData;
    }
  }
});

for (const exactActiveId of [false, true]) {
  test(`explicit results ${exactActiveId ? "prefer exact active IDs" : "reject mixed-status prefix ambiguity"}`, () => {
    const previousPluginData = process.env.CLAUDE_PLUGIN_DATA;
    const currentWorkspace = makeTempDir();
    const otherWorkspace = makeTempDir();
    process.env.CLAUDE_PLUGIN_DATA = makeTempDir();

    try {
      for (const status of ["queued", "running"]) {
        for (const activeWorkspace of [currentWorkspace, otherWorkspace]) {
          const finishedWorkspace = activeWorkspace === currentWorkspace ? otherWorkspace : currentWorkspace;
          const activeId = exactActiveId ? "task-mixed" : "task-mixed-active";
          saveCompletedJob(activeWorkspace, {
            ...completedJob(activeId, activeWorkspace),
            status
          });
          saveCompletedJob(finishedWorkspace, completedJob("task-mixed-finished", finishedWorkspace));

          if (exactActiveId) {
            assert.equal(buildSingleJobSnapshot(currentWorkspace, "task-mixed").job.id, activeId);
          } else {
            assert.throws(() => buildSingleJobSnapshot(currentWorkspace, "task-mixed"), /ambiguous/);
          }
          assert.throws(
            () => resolveResultJob(currentWorkspace, "task-mixed"),
            exactActiveId ? new RegExp(`Job ${activeId} is still ${status}`) : /ambiguous/
          );
        }
      }
    } finally {
      if (previousPluginData == null) delete process.env.CLAUDE_PLUGIN_DATA;
      else process.env.CLAUDE_PLUGIN_DATA = previousPluginData;
    }
  });
}

test("cross-workspace lookup ignores records stored under the wrong workspace key", () => {
  const previousPluginData = process.env.CLAUDE_PLUGIN_DATA;
  const pluginData = makeTempDir();
  const claimedWorkspace = makeTempDir();
  const storageWorkspace = makeTempDir();
  const currentWorkspace = makeTempDir();
  process.env.CLAUDE_PLUGIN_DATA = pluginData;

  try {
    for (const workspace of [claimedWorkspace, storageWorkspace, currentWorkspace]) {
      initGitRepo(workspace);
    }
    const forgedJob = completedJob("task-mismatched-workspace", claimedWorkspace);
    const stateFile = resolveStateFile(storageWorkspace);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(
      stateFile,
      `${JSON.stringify(
        {
          version: 1,
          config: { stopReviewGate: false },
          jobs: [forgedJob]
        },
        null,
        2
      )}\n`,
      "utf8"
    );

    assert.throws(
      () => buildSingleJobSnapshot(currentWorkspace, forgedJob.id),
      /No job found for "task-mismatched-workspace"/
    );
  } finally {
    if (previousPluginData == null) {
      delete process.env.CLAUDE_PLUGIN_DATA;
    } else {
      process.env.CLAUDE_PLUGIN_DATA = previousPluginData;
    }
  }
});
