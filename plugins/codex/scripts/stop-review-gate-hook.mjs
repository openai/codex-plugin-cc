#!/usr/bin/env node

import fs from "node:fs";
import process from "node:process";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { getCodexAvailability } from "./lib/codex.mjs";
import { loadPromptTemplate, interpolateTemplate } from "./lib/prompts.mjs";
import { getConfig, listJobs } from "./lib/state.mjs";
import { sortJobsNewestFirst } from "./lib/job-control.mjs";
import { SESSION_ID_ENV } from "./lib/tracked-jobs.mjs";
import {
  captureReviewBaseline,
  clearReviewBaseline,
  getTurnRepositoryChanges,
  preserveUnavailableReviewBaseline
} from "./lib/stop-review-state.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

const STOP_REVIEW_TIMEOUT_MS = 15 * 60 * 1000;
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(SCRIPT_DIR, "..");
const STOP_REVIEW_TASK_MARKER = "Run a stop-gate review of the previous Claude turn.";

function readHookInput() {
  const raw = fs.readFileSync(0, "utf8").trim();
  if (!raw) {
    return {};
  }
  return JSON.parse(raw);
}

function emitDecision(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function logNote(message) {
  if (!message) {
    return;
  }
  process.stderr.write(`${message}\n`);
}

function filterJobsForCurrentSession(jobs, input = {}) {
  const sessionId = input.session_id || process.env[SESSION_ID_ENV] || null;
  if (!sessionId) {
    return jobs;
  }
  return jobs.filter((job) => job.sessionId === sessionId);
}

function buildStopReviewPrompt(input, changes) {
  const lastAssistantMessage = String(input.last_assistant_message ?? "").trim();
  const template = loadPromptTemplate(ROOT_DIR, "stop-review-gate");
  const claudeResponseBlock = lastAssistantMessage
    ? ["Previous Claude response:", lastAssistantMessage].join("\n")
    : "";
  return interpolateTemplate(template, {
    REPOSITORY_CHANGES: formatRepositoryChanges(changes),
    CLAUDE_RESPONSE_BLOCK: claudeResponseBlock
  });
}

function formatRepositoryChanges(changes) {
  if (!changes) {
    return "No before-turn Git snapshot is available. Inspect Git status and recent commits to determine which changes belong to this turn, even if the working tree is clean.";
  }
  const lines = ["Repository state observed during this turn:"];
  if (changes.beforeHead !== changes.afterHead) {
    if (changes.beforeHead && changes.afterHead) {
      lines.push(`Git HEAD changed: ${changes.beforeHead}..${changes.afterHead}`);
    } else if (changes.afterHead) {
      lines.push(`Git HEAD was created: ${changes.afterHead}`);
    } else {
      lines.push(`Git HEAD was removed: ${changes.beforeHead}`);
    }
  }
  if (changes.worktreeChanges.length) {
    const details = JSON.stringify(changes.worktreeChanges);
    lines.push(Buffer.byteLength(details) <= 24 * 1024
      ? `Linked worktree HEAD changes: ${details}. Inspect each listed worktree's Git history.`
      : `HEAD changes observed in ${changes.worktreeChanges.length} linked worktrees. Use Git's worktree list to inspect them.`);
  }
  if (changes.files.length) {
    const names = JSON.stringify(changes.files);
    lines.push(Buffer.byteLength(names) <= 24 * 1024
      ? `Working-tree or index paths changed: ${names}`
      : `${changes.files.length} working-tree or index paths changed. Inspect Git status for details.`);
  }
  if (changes.inconclusivePaths.length) {
    const names = JSON.stringify(changes.inconclusivePaths);
    lines.push(Buffer.byteLength(names) <= 24 * 1024
      ? `Changes could not be ruled out inside these repository paths: ${names}. Inspect these working trees before deciding.`
      : `Changes could not be ruled out inside ${changes.inconclusivePaths.length} repository paths. Inspect nested working trees before deciding.`);
  }
  return lines.join("\n");
}

function buildSetupNote(cwd) {
  const availability = getCodexAvailability(cwd);
  if (availability.available) {
    return null;
  }

  const detail = availability.detail ? ` ${availability.detail}.` : "";
  return `Codex is not set up for the review gate.${detail} Run /codex:setup.`;
}

function parseStopReviewOutput(rawOutput) {
  const text = String(rawOutput ?? "").trim();
  if (!text) {
    return {
      ok: false,
      reason:
        "The stop-time Codex review task returned no final output. Run /codex:review --wait manually or bypass the gate."
    };
  }

  const firstLine = text.split(/\r?\n/, 1)[0].trim();
  if (firstLine.startsWith("ALLOW:")) {
    return { ok: true, reason: null };
  }
  if (firstLine.startsWith("BLOCK:")) {
    const reason = firstLine.slice("BLOCK:".length).trim() || text;
    return {
      ok: false,
      reason: `Codex stop-time review found issues that still need fixes before ending the session: ${reason}`
    };
  }

  return {
    ok: false,
    reason:
      "The stop-time Codex review task returned an unexpected answer. Run /codex:review --wait manually or bypass the gate."
  };
}

function runStopReview(cwd, input, changes) {
  const scriptPath = path.join(SCRIPT_DIR, "codex-companion.mjs");
  const prompt = buildStopReviewPrompt(input, changes);
  const childEnv = {
    ...process.env,
    ...(input.session_id ? { [SESSION_ID_ENV]: input.session_id } : {})
  };
  const result = spawnSync(process.execPath, [scriptPath, "task", "--json", prompt], {
    cwd,
    env: childEnv,
    encoding: "utf8",
    timeout: STOP_REVIEW_TIMEOUT_MS
  });

  if (result.error?.code === "ETIMEDOUT") {
    return {
      ok: false,
      reason:
        "The stop-time Codex review task timed out after 15 minutes. Run /codex:review --wait manually or bypass the gate."
    };
  }

  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || "").trim();
    return {
      ok: false,
      reason: detail
        ? `The stop-time Codex review task failed: ${detail}`
        : "The stop-time Codex review task failed. Run /codex:review --wait manually or bypass the gate."
    };
  }

  try {
    const payload = JSON.parse(result.stdout);
    return parseStopReviewOutput(payload?.rawOutput);
  } catch {
    return {
      ok: false,
      reason:
        "The stop-time Codex review task returned invalid JSON. Run /codex:review --wait manually or bypass the gate."
    };
  }
}

function main() {
  const input = readHookInput();
  const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const config = getConfig(workspaceRoot);
  const sessionId = input.session_id || process.env[SESSION_ID_ENV];

  if (input.hook_event_name === "UserPromptSubmit") {
    if (config.stopReviewGate) {
      captureReviewBaseline(workspaceRoot, sessionId, input.transcript_path);
    }
    return;
  }

  const jobs = sortJobsNewestFirst(filterJobsForCurrentSession(listJobs(workspaceRoot), input));
  const runningJob = jobs.find((job) => job.status === "queued" || job.status === "running");
  const runningTaskNote = runningJob
    ? `Codex task ${runningJob.id} is still running. Check /codex:status and use /codex:cancel ${runningJob.id} if you want to stop it before ending the session.`
    : null;

  if (!config.stopReviewGate) {
    clearReviewBaseline(workspaceRoot, sessionId);
    logNote(runningTaskNote);
    return;
  }

  const changes = getTurnRepositoryChanges(workspaceRoot, sessionId);
  if (
    changes &&
    changes.beforeHead === changes.afterHead &&
    changes.files.length === 0 &&
    changes.worktreeChanges.length === 0 &&
    changes.inconclusivePaths.length === 0
  ) {
    clearReviewBaseline(workspaceRoot, sessionId);
    logNote(runningTaskNote);
    return;
  }

  const setupNote = buildSetupNote(cwd);
  if (setupNote) {
    clearReviewBaseline(workspaceRoot, sessionId);
    logNote(setupNote);
    logNote(runningTaskNote);
    return;
  }

  if (!changes) {
    // A blocked fallback review leaves the turn open. Reserve its baseline
    // before starting the review so a background prompt cannot capture it late.
    preserveUnavailableReviewBaseline(workspaceRoot, sessionId, input.transcript_path);
  }
  const review = runStopReview(cwd, input, changes);
  if (!review.ok) {
    emitDecision({
      decision: "block",
      reason: runningTaskNote ? `${runningTaskNote} ${review.reason}` : review.reason
    });
    return;
  }

  clearReviewBaseline(workspaceRoot, sessionId);
  logNote(runningTaskNote);
}

try {
  main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}
