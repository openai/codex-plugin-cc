import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { makeTempDir } from "./helpers.mjs";
import {
  loadState,
  readJobFile,
  resolveJobFile,
  resolveJobLogFile,
  resolveStateDir,
  resolveStateFile,
  saveState,
  upsertJob,
  writeJobFile
} from "../plugins/codex/scripts/lib/state.mjs";
import { enqueueQueuedJob, runTrackedJob } from "../plugins/codex/scripts/lib/tracked-jobs.mjs";

test("resolveStateDir uses a temp-backed per-workspace directory", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);

  assert.equal(stateDir.startsWith(os.tmpdir()), true);
  assert.match(path.basename(stateDir), /.+-[a-f0-9]{16}$/);
  assert.match(stateDir, new RegExp(`^${os.tmpdir().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
});

test("resolveStateDir uses CLAUDE_PLUGIN_DATA when it is provided", () => {
  const workspace = makeTempDir();
  const pluginDataDir = makeTempDir();
  const previousPluginDataDir = process.env.CLAUDE_PLUGIN_DATA;
  process.env.CLAUDE_PLUGIN_DATA = pluginDataDir;

  try {
    const stateDir = resolveStateDir(workspace);

    assert.equal(stateDir.startsWith(path.join(pluginDataDir, "state")), true);
    assert.match(path.basename(stateDir), /.+-[a-f0-9]{16}$/);
    assert.match(
      stateDir,
      new RegExp(`^${path.join(pluginDataDir, "state").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`)
    );
  } finally {
    if (previousPluginDataDir == null) {
      delete process.env.CLAUDE_PLUGIN_DATA;
    } else {
      process.env.CLAUDE_PLUGIN_DATA = previousPluginDataDir;
    }
  }
});

test("saveState prunes dropped job artifacts when indexed jobs exceed the cap", () => {
  const workspace = makeTempDir();
  const stateFile = resolveStateFile(workspace);
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });

  const jobs = Array.from({ length: 51 }, (_, index) => {
    const jobId = `job-${index}`;
    const updatedAt = new Date(Date.UTC(2026, 0, 1, 0, index, 0)).toISOString();
    const logFile = resolveJobLogFile(workspace, jobId);
    const jobFile = resolveJobFile(workspace, jobId);
    fs.writeFileSync(logFile, `log ${jobId}\n`, "utf8");
    fs.writeFileSync(jobFile, JSON.stringify({ id: jobId, status: "completed" }, null, 2), "utf8");
    return {
      id: jobId,
      status: "completed",
      logFile,
      updatedAt,
      createdAt: updatedAt
    };
  });

  fs.writeFileSync(
    stateFile,
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  saveState(workspace, {
    version: 1,
    config: { stopReviewGate: false },
    jobs
  });

  const prunedJobFile = resolveJobFile(workspace, "job-0");
  const prunedLogFile = resolveJobLogFile(workspace, "job-0");
  const retainedJobFile = resolveJobFile(workspace, "job-50");
  const retainedLogFile = resolveJobLogFile(workspace, "job-50");
  const jobsDir = path.dirname(prunedJobFile);

  assert.equal(fs.existsSync(retainedJobFile), true);
  assert.equal(fs.existsSync(retainedLogFile), true);

  const savedState = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  assert.equal(savedState.jobs.length, 50);
  assert.deepEqual(
    savedState.jobs.map((job) => job.id),
    Array.from({ length: 50 }, (_, index) => `job-${50 - index}`)
  );
  assert.deepEqual(
    fs.readdirSync(jobsDir).sort(),
    Array.from({ length: 50 }, (_, index) => `job-${index + 1}`)
      .flatMap((jobId) => [`${jobId}.json`, `${jobId}.log`])
      .sort()
  );
});

test("enqueueQueuedJob publishes the job request before spawning and avoids clobbering running workers", () => {
  const workspace = makeTempDir();
  const logFile = resolveJobLogFile(workspace, "task-queued");
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.writeFileSync(logFile, "", "utf8");

  let requestVisibleOnSpawn = null;
  enqueueQueuedJob(
    { id: "task-queued", workspaceRoot: workspace, title: "Codex Task", jobClass: "task" },
    { prompt: "investigate" },
    {
      logFile,
      spawnWorker: () => {
        const stored = readJobFile(resolveJobFile(workspace, "task-queued"));
        requestVisibleOnSpawn = stored?.request ?? null;
        return { pid: 4242 };
      },
      readProcessStartTime: (pid) => {
        assert.equal(pid, 4242);
        return "987654321";
      }
    }
  );

  assert.deepEqual(requestVisibleOnSpawn, { prompt: "investigate" });
  const queuedStateJob = loadState(workspace).jobs.find((entry) => entry.id === "task-queued");
  assert.equal(queuedStateJob?.status, "queued");
  assert.equal(queuedStateJob?.pid, 4242);
  assert.equal(queuedStateJob?.pidStartTime, "987654321");
  const queuedFileJob = readJobFile(resolveJobFile(workspace, "task-queued"));
  assert.equal(queuedFileJob?.pid, 4242);
  assert.equal(queuedFileJob?.pidStartTime, "987654321");

  const runningLog = resolveJobLogFile(workspace, "task-fast-worker");
  fs.writeFileSync(runningLog, "", "utf8");
  enqueueQueuedJob(
    { id: "task-fast-worker", workspaceRoot: workspace, title: "Codex Task", jobClass: "task" },
    { prompt: "fast start" },
    {
      logFile: runningLog,
      spawnWorker: () => ({ pid: 5151 }),
      readProcessStartTime: () => {
        // Simulate a fast worker transitioning the job before the parent's start-time probe returns.
        const runningRecord = {
          ...readJobFile(resolveJobFile(workspace, "task-fast-worker")),
          status: "running",
          phase: "starting",
          pid: 5151,
          pidStartTime: "worker-start-time"
        };
        writeJobFile(workspace, "task-fast-worker", runningRecord);
        upsertJob(workspace, runningRecord);
        return "parent-late-probe";
      }
    }
  );

  const runningStateJob = loadState(workspace).jobs.find((entry) => entry.id === "task-fast-worker");
  assert.equal(runningStateJob?.status, "running");
  assert.equal(runningStateJob?.pidStartTime, "worker-start-time");
  const runningFileJob = readJobFile(resolveJobFile(workspace, "task-fast-worker"));
  assert.equal(runningFileJob?.status, "running");
  assert.equal(runningFileJob?.pidStartTime, "worker-start-time");
});

test("runTrackedJob aborts without executing when cancelled during worker start-time probe", async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "codex-cancelled-before-start-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-cancelled-data-"));
  const previousDataDir = process.env.CLAUDE_PLUGIN_DATA;
  process.env.CLAUDE_PLUGIN_DATA = dataDir;
  t.after(() => {
    if (previousDataDir === undefined) {
      delete process.env.CLAUDE_PLUGIN_DATA;
    } else {
      process.env.CLAUDE_PLUGIN_DATA = previousDataDir;
    }
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const jobId = "task-cancel-during-probe";
  const queuedRecord = {
    id: jobId,
    workspaceRoot: workspace,
    title: "Codex Task",
    jobClass: "task",
    status: "queued",
    phase: "queued",
    pid: null,
    pidStartTime: null
  };
  writeJobFile(workspace, jobId, queuedRecord);
  upsertJob(workspace, queuedRecord);

  let runnerCalled = false;
  const result = await runTrackedJob(
    queuedRecord,
    async () => {
      runnerCalled = true;
      return { exitStatus: 0, payload: {}, rendered: "done", summary: "done" };
    },
    {
      readProcessStartTime: () => {
        // Simulate cancel recording cancelled state while worker identity probe is running.
        upsertJob(workspace, {
          id: jobId,
          status: "cancelled",
          phase: "cancelled",
          pid: null,
          pidStartTime: null
        });
        writeJobFile(workspace, jobId, {
          ...queuedRecord,
          status: "cancelled",
          phase: "cancelled"
        });
        return "worker-start-time";
      }
    }
  );

  assert.equal(result, null);
  assert.equal(runnerCalled, false);
  const stateJob = loadState(workspace).jobs.find((entry) => entry.id === jobId);
  assert.equal(stateJob?.status, "cancelled");
  assert.equal(readJobFile(resolveJobFile(workspace, jobId))?.status, "cancelled");
});

test("runTrackedJob aborts without executing when SessionEnd removes queued job during start-time probe", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "codex-sessionend-before-start-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-sessionend-data-"));
  const previousDataDir = process.env.CLAUDE_PLUGIN_DATA;
  process.env.CLAUDE_PLUGIN_DATA = dataDir;
  t.after(() => {
    if (previousDataDir === undefined) {
      delete process.env.CLAUDE_PLUGIN_DATA;
    } else {
      process.env.CLAUDE_PLUGIN_DATA = previousDataDir;
    }
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const jobId = "task-removed-by-session-end";
  const sessionId = "session-teardown-race";
  const queuedRecord = {
    id: jobId,
    sessionId,
    workspaceRoot: workspace,
    title: "Codex Task",
    jobClass: "task",
    status: "queued",
    phase: "queued",
    pid: null,
    pidStartTime: null
  };
  writeJobFile(workspace, jobId, queuedRecord);
  upsertJob(workspace, queuedRecord);

  const { fileURLToPath } = await import("node:url");
  const hookScript = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "plugins",
    "codex",
    "scripts",
    "session-lifecycle-hook.mjs"
  );

  let runnerCalled = false;
  const result = await runTrackedJob(
    queuedRecord,
    async () => {
      runnerCalled = true;
      return { exitStatus: 0, payload: {}, rendered: "done", summary: "done" };
    },
    {
      requireExistingRecord: true,
      readProcessStartTime: () => {
        const hook = spawnSync(process.execPath, [hookScript, "SessionEnd"], {
          cwd: workspace,
          env: { ...process.env, CLAUDE_PLUGIN_DATA: dataDir },
          input: JSON.stringify({ cwd: workspace, session_id: sessionId }),
          encoding: "utf8"
        });
        assert.equal(hook.status, 0, hook.stderr);
        return "worker-start-time";
      }
    }
  );

  assert.equal(result, null);
  assert.equal(runnerCalled, false);
  assert.deepEqual(loadState(workspace).jobs, []);
});

test("runTrackedJob registers foreground jobs before probing so SessionEnd aborts startup", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "codex-fg-sessionend-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-fg-sessionend-data-"));
  const previousDataDir = process.env.CLAUDE_PLUGIN_DATA;
  process.env.CLAUDE_PLUGIN_DATA = dataDir;
  t.after(() => {
    if (previousDataDir === undefined) {
      delete process.env.CLAUDE_PLUGIN_DATA;
    } else {
      process.env.CLAUDE_PLUGIN_DATA = previousDataDir;
    }
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const sessionId = "foreground-teardown-race";
  const foregroundJob = {
    id: "task-foreground-teardown",
    sessionId,
    workspaceRoot: workspace,
    title: "Codex Task",
    jobClass: "task"
  };

  const hookScript = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "plugins",
    "codex",
    "scripts",
    "session-lifecycle-hook.mjs"
  );

  let runnerCalled = false;
  const result = await runTrackedJob(
    foregroundJob,
    async () => {
      runnerCalled = true;
      return { exitStatus: 0, payload: {}, rendered: "done", summary: "done" };
    },
    {
      readProcessStartTime: () => {
        // Foreground job must already be visible in state before the probe completes.
        assert.equal(loadState(workspace).jobs.some((entry) => entry.id === foregroundJob.id), true);
        const hook = spawnSync(process.execPath, [hookScript, "SessionEnd"], {
          cwd: workspace,
          env: { ...process.env, CLAUDE_PLUGIN_DATA: dataDir },
          input: JSON.stringify({ cwd: workspace, session_id: sessionId }),
          encoding: "utf8"
        });
        assert.equal(hook.status, 0, hook.stderr);
        return "fg-start-time";
      }
    }
  );

  assert.equal(result, null);
  assert.equal(runnerCalled, false);
  assert.deepEqual(loadState(workspace).jobs, []);
});

test("cleanupSessionJobs removes queued jobs before blocking PID verification", async (t) => {
  const { cleanupSessionJobs } = await import("../plugins/codex/scripts/session-lifecycle-hook.mjs");
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "codex-cleanup-order-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-cleanup-order-data-"));
  const previousDataDir = process.env.CLAUDE_PLUGIN_DATA;
  process.env.CLAUDE_PLUGIN_DATA = dataDir;
  t.after(() => {
    if (previousDataDir === undefined) {
      delete process.env.CLAUDE_PLUGIN_DATA;
    } else {
      process.env.CLAUDE_PLUGIN_DATA = previousDataDir;
    }
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const sessionId = "session-cleanup-order";
  const runningJob = {
    id: "task-active-pid",
    sessionId,
    workspaceRoot: workspace,
    title: "Active Task",
    jobClass: "task",
    status: "running",
    phase: "running",
    pid: 99999,
    pidStartTime: "active-start-time"
  };
  const queuedJob = {
    id: "task-queued-null-pid",
    sessionId,
    workspaceRoot: workspace,
    title: "Queued Task",
    jobClass: "task",
    status: "queued",
    phase: "queued",
    pid: null,
    pidStartTime: null
  };
  writeJobFile(workspace, runningJob.id, runningJob);
  upsertJob(workspace, runningJob);
  writeJobFile(workspace, queuedJob.id, queuedJob);
  upsertJob(workspace, queuedJob);

  let queuedStartPromise = null;
  let queuedRunnerCalled = false;
  const terminated = [];

  cleanupSessionJobs(workspace, sessionId, {
    readProcessStartTimes: (pids) => {
      assert.deepEqual(pids, [99999]);
      // By the time blocking PID verification runs, state & job files are already pruned.
      assert.deepEqual(loadState(workspace).jobs, []);
      assert.equal(fs.existsSync(resolveJobFile(workspace, queuedJob.id)), false);
      queuedStartPromise = runTrackedJob(
        queuedJob,
        async () => {
          queuedRunnerCalled = true;
          return { exitStatus: 0, payload: {}, rendered: "done", summary: "done" };
        },
        { requireExistingRecord: true, readProcessStartTime: () => "late-worker-start" }
      );
      return new Map([[99999, "active-start-time"]]);
    },
    terminateVerifiedProcessTree: (pid, expectedStart, opts) => {
      terminated.push({ pid, expectedStart, actualStart: opts?.actualStartTime ?? null });
      return { attempted: true, terminated: true };
    }
  });

  assert.equal(await queuedStartPromise, null);
  assert.equal(queuedRunnerCalled, false);
  assert.deepEqual(loadState(workspace).jobs, []);
  assert.deepEqual(
    terminated.filter((entry) => entry.pid === 99999),
    [{ pid: 99999, expectedStart: "active-start-time", actualStart: "active-start-time" }]
  );
});

test("cleanupSessionJobs sweeps late worker writes and runTrackedJob suppresses completion after pruning", async (t) => {
  const { cleanupSessionJobs, isSessionLifecycleMain } = await import(
    "../plugins/codex/scripts/session-lifecycle-hook.mjs"
  );
  const { createJobProgressUpdater } = await import(
    "../plugins/codex/scripts/lib/tracked-jobs.mjs"
  );
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "codex-late-worker-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-late-worker-data-"));
  const previousDataDir = process.env.CLAUDE_PLUGIN_DATA;
  process.env.CLAUDE_PLUGIN_DATA = dataDir;
  t.after(() => {
    if (previousDataDir === undefined) {
      delete process.env.CLAUDE_PLUGIN_DATA;
    } else {
      process.env.CLAUDE_PLUGIN_DATA = previousDataDir;
    }
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const sessionId = "session-late-worker";
  const jobId = "task-finishes-during-cleanup";
  const logFile = resolveJobLogFile(workspace, jobId);
  fs.writeFileSync(logFile, "starting\n", "utf8");
  const runningJob = {
    id: jobId,
    sessionId,
    workspaceRoot: workspace,
    title: "Running Task",
    jobClass: "task",
    status: "running",
    phase: "running",
    pid: 88888,
    pidStartTime: "running-start-time",
    logFile
  };
  writeJobFile(workspace, jobId, runningJob);
  upsertJob(workspace, runningJob);

  const progress = createJobProgressUpdater(workspace, jobId);
  cleanupSessionJobs(workspace, sessionId, {
    readProcessStartTimes: () => {
      // Simulate a progress update and a rogue late write without sessionId during teardown.
      progress({ phase: "summarizing" });
      upsertJob(workspace, { id: jobId, status: "completed", phase: "done" });
      writeJobFile(workspace, jobId, { id: jobId, status: "completed" });
      fs.writeFileSync(logFile, "late log\n", "utf8");
      return new Map([[88888, "running-start-time"]]);
    },
    terminateVerifiedProcessTree: () => ({ attempted: true, terminated: true })
  });

  assert.deepEqual(loadState(workspace).jobs, []);
  assert.equal(fs.existsSync(resolveJobFile(workspace, jobId)), false);
  assert.equal(fs.existsSync(logFile), false);

  // Verify runTrackedJob does not recreate a pruned record on completion.
  const trackedId = "task-pruned-mid-run";
  const trackedLog = resolveJobLogFile(workspace, trackedId);
  fs.writeFileSync(trackedLog, "", "utf8");
  await runTrackedJob(
    {
      id: trackedId,
      sessionId,
      workspaceRoot: workspace,
      title: "Mid-Run Pruned",
      jobClass: "task",
      logFile: trackedLog
    },
    async () => {
      cleanupSessionJobs(workspace, sessionId, {
        readProcessStartTimes: () => new Map(),
        terminateVerifiedProcessTree: () => ({ attempted: false, terminated: false })
      });
      return { exitStatus: 0, payload: {}, rendered: "done", summary: "done" };
    },
    { logFile: trackedLog, readProcessStartTime: () => "mid-run-start" }
  );
  assert.deepEqual(loadState(workspace).jobs, []);
  assert.equal(fs.existsSync(resolveJobFile(workspace, trackedId)), false);

  // Verify canonicalized entry-point matching accepts equivalent paths and rejects others.
  const hookUrl = new URL("../plugins/codex/scripts/session-lifecycle-hook.mjs", import.meta.url);
  const { fileURLToPath } = await import("node:url");
  const realHook = fileURLToPath(hookUrl);
  assert.equal(isSessionLifecycleMain(realHook, hookUrl.href), true);
  assert.equal(isSessionLifecycleMain(path.join(path.dirname(realHook), ".", path.basename(realHook)), hookUrl.href), true);
  assert.equal(isSessionLifecycleMain(path.join(path.dirname(realHook), "other.mjs"), hookUrl.href), false);
});

test("runTrackedJob keeps cancelled status terminal when worker finishes after PID verification skipped", async (t) => {
  const { createJobProgressUpdater } = await import(
    "../plugins/codex/scripts/lib/tracked-jobs.mjs"
  );
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "codex-cancelled-terminal-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-cancelled-terminal-data-"));
  const previousDataDir = process.env.CLAUDE_PLUGIN_DATA;
  process.env.CLAUDE_PLUGIN_DATA = dataDir;
  t.after(() => {
    if (previousDataDir === undefined) {
      delete process.env.CLAUDE_PLUGIN_DATA;
    } else {
      process.env.CLAUDE_PLUGIN_DATA = previousDataDir;
    }
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const jobId = "task-cancelled-while-running";
  const logFile = resolveJobLogFile(workspace, jobId);
  fs.writeFileSync(logFile, "", "utf8");
  const progress = createJobProgressUpdater(workspace, jobId);

  await runTrackedJob(
    {
      id: jobId,
      workspaceRoot: workspace,
      title: "Cancelable Running Job",
      jobClass: "task",
      logFile
    },
    async () => {
      // Simulate cancel persisting cancelled while leaving the worker process alive.
      upsertJob(workspace, {
        id: jobId,
        status: "cancelled",
        phase: "cancelled",
        pid: null,
        pidStartTime: null
      });
      const existing = readJobFile(resolveJobFile(workspace, jobId));
      writeJobFile(workspace, jobId, {
        ...existing,
        status: "cancelled",
        phase: "cancelled",
        pid: null,
        pidStartTime: null
      });
      progress({ phase: "late-progress" });
      return { exitStatus: 0, payload: { ok: true }, rendered: "late output", summary: "late" };
    },
    { logFile, readProcessStartTime: () => null }
  );

  const stateJob = loadState(workspace).jobs.find((entry) => entry.id === jobId);
  assert.equal(stateJob?.status, "cancelled");
  assert.equal(stateJob?.phase, "cancelled");
  const fileJob = readJobFile(resolveJobFile(workspace, jobId));
  assert.equal(fileJob?.status, "cancelled");
  assert.equal(fileJob?.phase, "cancelled");
});
