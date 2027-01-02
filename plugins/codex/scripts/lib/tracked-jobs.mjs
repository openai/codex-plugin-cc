import fs from "node:fs";
import process from "node:process";

import { readProcessStartTime } from "./process.mjs";
import { readJobFile, resolveJobFile, resolveJobLogFile, updateState, upsertJob, writeJobFile } from "./state.mjs";

export const SESSION_ID_ENV = "CODEX_COMPANION_SESSION_ID";

export function nowIso() {
  return new Date().toISOString();
}

function normalizeProgressEvent(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return {
      message: String(value.message ?? "").trim(),
      phase: typeof value.phase === "string" && value.phase.trim() ? value.phase.trim() : null,
      threadId: typeof value.threadId === "string" && value.threadId.trim() ? value.threadId.trim() : null,
      turnId: typeof value.turnId === "string" && value.turnId.trim() ? value.turnId.trim() : null,
      stderrMessage: value.stderrMessage == null ? null : String(value.stderrMessage).trim(),
      logTitle: typeof value.logTitle === "string" && value.logTitle.trim() ? value.logTitle.trim() : null,
      logBody: value.logBody == null ? null : String(value.logBody).trimEnd()
    };
  }

  return {
    message: String(value ?? "").trim(),
    phase: null,
    threadId: null,
    turnId: null,
    stderrMessage: String(value ?? "").trim(),
    logTitle: null,
    logBody: null
  };
}

export function appendLogLine(logFile, message) {
  const normalized = String(message ?? "").trim();
  if (!logFile || !normalized) {
    return;
  }
  fs.appendFileSync(logFile, `[${nowIso()}] ${normalized}\n`, "utf8");
}

export function appendLogBlock(logFile, title, body) {
  if (!logFile || !body) {
    return;
  }
  fs.appendFileSync(logFile, `\n[${nowIso()}] ${title}\n${String(body).trimEnd()}\n`, "utf8");
}

export function createJobLogFile(workspaceRoot, jobId, title) {
  const logFile = resolveJobLogFile(workspaceRoot, jobId);
  fs.writeFileSync(logFile, "", "utf8");
  if (title) {
    appendLogLine(logFile, `Starting ${title}.`);
  }
  return logFile;
}

export function createJobRecord(base, options = {}) {
  const env = options.env ?? process.env;
  const sessionId = env[options.sessionIdEnv ?? SESSION_ID_ENV];
  return {
    ...base,
    createdAt: nowIso(),
    ...(sessionId ? { sessionId } : {})
  };
}

const TERMINAL_JOB_STATUSES = new Set(["cancelled", "completed", "failed"]);

function updateExistingJob(workspaceRoot, jobId, patch) {
  let updated = false;
  updateState(workspaceRoot, (state) => {
    const index = state.jobs.findIndex((entry) => entry.id === jobId);
    if (index === -1 || TERMINAL_JOB_STATUSES.has(state.jobs[index].status)) {
      return;
    }
    const stored = readStoredJobOrNull(workspaceRoot, jobId);
    if (stored && TERMINAL_JOB_STATUSES.has(stored.status)) {
      return;
    }
    state.jobs[index] = {
      ...state.jobs[index],
      ...patch,
      updatedAt: nowIso()
    };
    updated = true;
  });
  return updated;
}

export function createJobProgressUpdater(workspaceRoot, jobId) {
  let lastPhase = null;
  let lastThreadId = null;
  let lastTurnId = null;

  return (event) => {
    const normalized = normalizeProgressEvent(event);
    const patch = { id: jobId };
    let changed = false;

    if (normalized.phase && normalized.phase !== lastPhase) {
      lastPhase = normalized.phase;
      patch.phase = normalized.phase;
      changed = true;
    }

    if (normalized.threadId && normalized.threadId !== lastThreadId) {
      lastThreadId = normalized.threadId;
      patch.threadId = normalized.threadId;
      changed = true;
    }

    if (normalized.turnId && normalized.turnId !== lastTurnId) {
      lastTurnId = normalized.turnId;
      patch.turnId = normalized.turnId;
      changed = true;
    }

    if (!changed) {
      return;
    }

    if (!updateExistingJob(workspaceRoot, jobId, patch)) {
      return;
    }

    const jobFile = resolveJobFile(workspaceRoot, jobId);
    if (!fs.existsSync(jobFile)) {
      return;
    }

    const storedJob = readJobFile(jobFile);
    if (TERMINAL_JOB_STATUSES.has(storedJob?.status)) {
      return;
    }
    writeJobFile(workspaceRoot, jobId, {
      ...storedJob,
      ...patch
    });
  };
}

export function createProgressReporter({ stderr = false, logFile = null, onEvent = null } = {}) {
  if (!stderr && !logFile && !onEvent) {
    return null;
  }

  return (eventOrMessage) => {
    const event = normalizeProgressEvent(eventOrMessage);
    const stderrMessage = event.stderrMessage ?? event.message;
    if (stderr && stderrMessage) {
      process.stderr.write(`[codex] ${stderrMessage}\n`);
    }
    appendLogLine(logFile, event.message);
    appendLogBlock(logFile, event.logTitle, event.logBody);
    onEvent?.(event);
  };
}

function readStoredJobOrNull(workspaceRoot, jobId) {
  const jobFile = resolveJobFile(workspaceRoot, jobId);
  if (!fs.existsSync(jobFile)) {
    return null;
  }
  return readJobFile(jobFile);
}

export function enqueueQueuedJob(
  job,
  request,
  {
    logFile,
    spawnWorker,
    readProcessStartTime: readProcessStartTimeImpl = readProcessStartTime
  }
) {
  const queuedRecord = {
    ...job,
    status: "queued",
    phase: "queued",
    pid: null,
    pidStartTime: null,
    logFile,
    request
  };
  writeJobFile(job.workspaceRoot, job.id, queuedRecord);
  upsertJob(job.workspaceRoot, queuedRecord);

  let child;
  try {
    child = spawnWorker();
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const completedAt = nowIso();
    writeJobFile(job.workspaceRoot, job.id, {
      ...queuedRecord,
      status: "failed",
      phase: "failed",
      errorMessage,
      completedAt
    });
    upsertJob(job.workspaceRoot, {
      id: job.id,
      status: "failed",
      phase: "failed",
      pid: null,
      pidStartTime: null,
      errorMessage,
      completedAt
    });
    throw error;
  }

  const childPid = child?.pid ?? null;
  if (childPid != null) {
    const childPidStartTime = readProcessStartTimeImpl(childPid);
    let stillQueued = false;
    updateState(job.workspaceRoot, (state) => {
      const existing = state.jobs.find((entry) => entry.id === job.id);
      if (!existing || existing.status !== "queued") {
        return;
      }
      stillQueued = true;
      existing.pid = childPid;
      existing.pidStartTime = childPidStartTime;
      existing.updatedAt = nowIso();
    });
    if (stillQueued) {
      const stored = readStoredJobOrNull(job.workspaceRoot, job.id);
      if (stored && stored.status === "queued") {
        writeJobFile(job.workspaceRoot, job.id, {
          ...stored,
          pid: childPid,
          pidStartTime: childPidStartTime
        });
      }
    }
  }

  return queuedRecord;
}

export async function runTrackedJob(job, runner, options = {}) {
  const readStartTime = options.readProcessStartTime ?? readProcessStartTime;
  const requireExistingRecord = options.requireExistingRecord ?? job.status === "queued";
  const logFile = options.logFile ?? job.logFile ?? null;
  if (!requireExistingRecord) {
    const initialRecord = {
      ...job,
      status: "queued",
      phase: "queued",
      pid: null,
      pidStartTime: null,
      logFile
    };
    writeJobFile(job.workspaceRoot, job.id, initialRecord);
    upsertJob(job.workspaceRoot, initialRecord);
  }
  const workerStartTime = readStartTime(process.pid);
  const runningRecord = {
    ...job,
    status: "running",
    startedAt: nowIso(),
    phase: "starting",
    pid: process.pid,
    pidStartTime: workerStartTime,
    logFile
  };

  let abortedBeforeStart = false;
  updateState(job.workspaceRoot, (state) => {
    const existing = state.jobs.find((entry) => entry.id === job.id);
    const stored = readStoredJobOrNull(job.workspaceRoot, job.id);
    if (
      !existing ||
      !stored ||
      TERMINAL_JOB_STATUSES.has(existing.status) ||
      TERMINAL_JOB_STATUSES.has(stored.status)
    ) {
      abortedBeforeStart = true;
      return;
    }
    const merged = {
      ...(existing ?? {}),
      ...runningRecord,
      updatedAt: nowIso()
    };
    const index = state.jobs.findIndex((entry) => entry.id === job.id);
    if (index >= 0) {
      state.jobs[index] = merged;
    } else {
      state.jobs.push(merged);
    }
  });
  if (abortedBeforeStart) {
    return null;
  }
  writeJobFile(job.workspaceRoot, job.id, runningRecord);

  try {
    const execution = await runner();
    const completionStatus = execution.exitStatus === 0 ? "completed" : "failed";
    const completedAt = nowIso();
    const updated = updateExistingJob(job.workspaceRoot, job.id, {
      id: job.id,
      status: completionStatus,
      threadId: execution.threadId ?? null,
      turnId: execution.turnId ?? null,
      summary: execution.summary,
      phase: completionStatus === "completed" ? "done" : "failed",
      pid: null,
      pidStartTime: null,
      completedAt
    });
    if (updated) {
      writeJobFile(job.workspaceRoot, job.id, {
        ...runningRecord,
        status: completionStatus,
        threadId: execution.threadId ?? null,
        turnId: execution.turnId ?? null,
        pid: null,
        pidStartTime: null,
        phase: completionStatus === "completed" ? "done" : "failed",
        completedAt,
        result: execution.payload,
        rendered: execution.rendered
      });
      appendLogBlock(logFile, "Final output", execution.rendered);
    }
    return execution;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const existing = readStoredJobOrNull(job.workspaceRoot, job.id) ?? runningRecord;
    const completedAt = nowIso();
    const updated = updateExistingJob(job.workspaceRoot, job.id, {
      id: job.id,
      status: "failed",
      phase: "failed",
      pid: null,
      pidStartTime: null,
      errorMessage,
      completedAt
    });
    if (updated) {
      writeJobFile(job.workspaceRoot, job.id, {
        ...existing,
        status: "failed",
        phase: "failed",
        errorMessage,
        pid: null,
        pidStartTime: null,
        completedAt,
        logFile: logFile ?? existing.logFile ?? null
      });
    }
    throw error;
  }
}
