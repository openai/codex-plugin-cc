#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { readProcessStartTimes, terminateProcessTree, terminateVerifiedProcessTree } from "./lib/process.mjs";
import { BROKER_ENDPOINT_ENV } from "./lib/app-server.mjs";
import {
  clearBrokerSession,
  LOG_FILE_ENV,
  loadBrokerSession,
  PID_FILE_ENV,
  sendBrokerShutdown,
  teardownBrokerSession
} from "./lib/broker-lifecycle.mjs";
import { loadState, resolveJobFile, resolveStateFile, saveState } from "./lib/state.mjs";
import { TRANSCRIPT_PATH_ENV } from "./lib/claude-session-transfer.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

export const SESSION_ID_ENV = "CODEX_COMPANION_SESSION_ID";
const PLUGIN_DATA_ENV = "CLAUDE_PLUGIN_DATA";

function readHookInput() {
  const raw = fs.readFileSync(0, "utf8").trim();
  if (!raw) {
    return {};
  }
  return JSON.parse(raw);
}

function shellEscape(value) {
  return `'${String(value).replace(/'/g, `'\"'\"'`)}'`;
}

function appendEnvVar(name, value) {
  if (!process.env.CLAUDE_ENV_FILE || value == null || value === "") {
    return;
  }
  fs.appendFileSync(process.env.CLAUDE_ENV_FILE, `export ${name}=${shellEscape(value)}\n`, "utf8");
}

export function cleanupSessionJobs(cwd, sessionId, options = {}) {
  if (!cwd || !sessionId) {
    return;
  }

  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const stateFile = resolveStateFile(workspaceRoot);
  if (!fs.existsSync(stateFile)) {
    return;
  }

  const state = loadState(workspaceRoot);
  const removedJobs = state.jobs.filter((job) => job.sessionId === sessionId);
  if (removedJobs.length === 0) {
    return;
  }

  const removedIds = new Set(removedJobs.map((job) => job.id));

  // Persist job removal before blocking PID verification so queued or starting
  // workers cannot pass their startup guard while teardown probes other PIDs.
  saveState(workspaceRoot, {
    ...state,
    jobs: state.jobs.filter((job) => job.sessionId !== sessionId)
  });

  const activeJobs = removedJobs.filter(
    (job) => job.status === "queued" || job.status === "running"
  );
  const pidsToVerify = activeJobs
    .filter(
      (job) =>
        Number.isInteger(job.pid) &&
        job.pid > 0 &&
        typeof job.pidStartTime === "string" &&
        job.pidStartTime.trim().length > 0
    )
    .map((job) => job.pid);
  const readStartTimes = options.readProcessStartTimes ?? readProcessStartTimes;
  const terminateVerified = options.terminateVerifiedProcessTree ?? terminateVerifiedProcessTree;
  const startTimes = pidsToVerify.length > 0 ? readStartTimes(pidsToVerify) : new Map();

  for (const job of activeJobs) {
    try {
      terminateVerified(job.pid ?? Number.NaN, job.pidStartTime ?? null, {
        actualStartTime: startTimes.get(job.pid) ?? null
      });
    } catch {
      // Ignore teardown failures during session shutdown.
    }
  }

  // Final sweep after active workers have stopped so any late writes from a
  // finishing worker (including entries recreated without sessionId) are removed.
  const afterState = loadState(workspaceRoot);
  const remaining = afterState.jobs.filter(
    (job) => job.sessionId !== sessionId && !removedIds.has(job.id)
  );
  if (remaining.length !== afterState.jobs.length) {
    saveState(workspaceRoot, {
      ...afterState,
      jobs: remaining
    });
  }
  for (const job of removedJobs) {
    try {
      fs.rmSync(resolveJobFile(workspaceRoot, job.id), { force: true });
      if (job.logFile) {
        fs.rmSync(job.logFile, { force: true });
      }
    } catch {
      // Ignore teardown cleanup failures for job artifacts.
    }
  }
}

function handleSessionStart(input) {
  appendEnvVar(SESSION_ID_ENV, input.session_id);
  appendEnvVar(TRANSCRIPT_PATH_ENV, input.transcript_path);
  appendEnvVar(PLUGIN_DATA_ENV, process.env[PLUGIN_DATA_ENV]);
}

async function handleSessionEnd(input) {
  const cwd = input.cwd || process.cwd();
  const brokerSession =
    loadBrokerSession(cwd) ??
    (process.env[BROKER_ENDPOINT_ENV]
      ? {
          endpoint: process.env[BROKER_ENDPOINT_ENV],
          pidFile: process.env[PID_FILE_ENV] ?? null,
          logFile: process.env[LOG_FILE_ENV] ?? null
        }
      : null);
  const brokerEndpoint = brokerSession?.endpoint ?? null;
  const pidFile = brokerSession?.pidFile ?? null;
  const logFile = brokerSession?.logFile ?? null;
  const sessionDir = brokerSession?.sessionDir ?? null;
  const pid = brokerSession?.pid ?? null;

  if (brokerEndpoint) {
    await sendBrokerShutdown(brokerEndpoint);
  }

  cleanupSessionJobs(cwd, input.session_id || process.env[SESSION_ID_ENV]);
  teardownBrokerSession({
    endpoint: brokerEndpoint,
    pidFile,
    logFile,
    sessionDir,
    pid,
    killProcess: terminateProcessTree
  });
  clearBrokerSession(cwd);
}

async function main() {
  const input = readHookInput();
  const eventName = process.argv[2] ?? input.hook_event_name ?? "";

  if (eventName === "SessionStart") {
    handleSessionStart(input);
    return;
  }

  if (eventName === "SessionEnd") {
    await handleSessionEnd(input);
  }
}

function canonicalPath(filePath) {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

export function isSessionLifecycleMain(argv1 = process.argv[1], moduleUrl = import.meta.url) {
  if (!argv1) {
    return false;
  }
  return canonicalPath(argv1) === canonicalPath(fileURLToPath(moduleUrl));
}

if (isSessionLifecycleMain()) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
