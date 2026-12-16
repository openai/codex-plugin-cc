#!/usr/bin/env node

import fs from "node:fs";
import process from "node:process";

import { terminateProcessTree } from "./lib/process.mjs";
import { BROKER_ENDPOINT_ENV } from "./lib/app-server.mjs";
import {
  clearBrokerSession,
  LOG_FILE_ENV,
  loadBrokerSession,
  PID_FILE_ENV,
  sendBrokerShutdown,
  teardownBrokerSession
} from "./lib/broker-lifecycle.mjs";
import { loadState, resolveStateFile, saveState } from "./lib/state.mjs";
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

// SessionStart runs on every start and every resume, and the env file is not
// reset between them. Appending one export per event grew the file by a few
// hundred bytes each time until shells could no longer source it. Instead the
// companion's exports live in one delimited block that is rewritten in place,
// and any exact-format line an older build appended is dropped on the way. All
// other lines are kept as found, so other plugins can share the same file.
const ENV_BLOCK_BEGIN = "# >>> codex companion session env";
const ENV_BLOCK_END = "# <<< codex companion session env";

function fileStamp(file) {
  try {
    const stats = fs.statSync(file, { bigint: true });
    return `${stats.size}:${stats.mtimeNs}`;
  } catch {
    return "none";
  }
}

function readEnvFile(file) {
  try {
    return { text: fs.readFileSync(file, "utf8"), stamp: fileStamp(file) };
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { text: "", stamp: "none" };
    }
    // Anything else (permissions, a directory) means leave the file alone.
    return { text: null, stamp: null };
  }
}

function stripOwnedLines(text, names) {
  const owned = names.map((name) => new RegExp(`^export ${name}='.*'$`));
  const kept = [];
  let inBlock = false;
  let held = [];

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === ENV_BLOCK_BEGIN) {
      if (inBlock) {
        // A second opener before an end line means the earlier block was cut
        // short. Keep what sat under it instead of dropping it.
        kept.push(...held);
      }
      inBlock = true;
      held = [];
      continue;
    }
    if (trimmed === ENV_BLOCK_END) {
      inBlock = false;
      held = [];
      continue;
    }
    if (inBlock) {
      held.push(line);
      continue;
    }
    if (owned.some((pattern) => pattern.test(trimmed))) {
      continue;
    }
    kept.push(line);
  }

  if (inBlock) {
    // An opener with no end line is a half-written block. Keep what sits under
    // it rather than delete lines that follow it.
    kept.push(...held);
  }

  while (kept.length > 0 && kept[kept.length - 1].trim() === "") {
    kept.pop();
  }
  return kept;
}

function writeEnvVars(pairs) {
  const file = process.env.CLAUDE_ENV_FILE;
  if (!file) {
    return;
  }
  const wanted = pairs.filter(([, value]) => value != null && value !== "");
  if (wanted.length === 0) {
    return;
  }
  const names = wanted.map(([name]) => name);
  const block = [
    ENV_BLOCK_BEGIN,
    ...wanted.map(([name, value]) => `export ${name}=${shellEscape(value)}`),
    ENV_BLOCK_END
  ];
  const payload = `${block.join("\n")}\n`;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const current = readEnvFile(file);
    if (current.text === null) {
      return;
    }
    const text = `${[...stripOwnedLines(current.text, names), ...block].join("\n")}\n`;
    // Another hook may have written between the read and the replace; start
    // over rather than clobber its line.
    if (fileStamp(file) !== current.stamp) {
      continue;
    }
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, text, "utf8");
      fs.renameSync(tmp, file);
      return;
    } catch {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // Ignore: the env file is what matters.
      }
    }
  }

  // Could not publish a rewrite after three tries. Appending is the old
  // behaviour: a little growth beats a missing value the companion needs.
  try {
    const tail = readEnvFile(file);
    const separator = tail.text && !tail.text.endsWith("\n") ? "\n" : "";
    fs.appendFileSync(file, separator + payload, "utf8");
  } catch {
    // Nothing left to try; the companion reports a missing export itself.
  }
}

function cleanupSessionJobs(cwd, sessionId) {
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

  for (const job of removedJobs) {
    const stillRunning = job.status === "queued" || job.status === "running";
    if (!stillRunning) {
      continue;
    }
    try {
      terminateProcessTree(job.pid ?? Number.NaN);
    } catch {
      // Ignore teardown failures during session shutdown.
    }
  }

  saveState(workspaceRoot, {
    ...state,
    jobs: state.jobs.filter((job) => job.sessionId !== sessionId)
  });
}

function handleSessionStart(input) {
  writeEnvVars([
    [SESSION_ID_ENV, input.session_id],
    [TRANSCRIPT_PATH_ENV, input.transcript_path],
    [PLUGIN_DATA_ENV, process.env[PLUGIN_DATA_ENV]]
  ]);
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

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
