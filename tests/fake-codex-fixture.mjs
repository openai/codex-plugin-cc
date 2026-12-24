import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { writeExecutable } from "./helpers.mjs";

export function installFakeCodex(binDir, behavior = "review-ok") {
  const statePath = path.join(binDir, "fake-codex-state.json");
  const scriptPath = path.join(binDir, "codex");
  const source = `#!/usr/bin/env node
const fs = require("node:fs");
const crypto = require("node:crypto");
const path = require("node:path");
const readline = require("node:readline");

	const STATE_PATH = ${JSON.stringify(statePath)};
	const BEHAVIOR = ${JSON.stringify(behavior)};
	const interruptibleTurns = new Map();

	function loadState() {
	  if (!fs.existsSync(STATE_PATH)) {
	    return { nextThreadId: 1, nextTurnId: 1, appServerStarts: 0, threads: [], subscriptions: [], unsubscribeRequests: [], requestOrder: [], capabilities: null, lastInterrupt: null };
	  }
	  return JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
	}

function saveState(state) {
  // Write atomically so a test reading the file never sees a partial document.
  const tmpPath = STATE_PATH + ".tmp";
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2));
  fs.renameSync(tmpPath, STATE_PATH);
}

function requiresExperimental(field, message, state) {
  if (!(field in (message.params || {}))) {
    return false;
  }
  return !state.capabilities || state.capabilities.experimentalApi !== true;
}

function now() {
  return Math.floor(Date.now() / 1000);
}

function buildThread(thread) {
  return {
    id: thread.id,
    forkedFromId: thread.forkedFromId || null,
    parentThreadId: thread.parentThreadId || null,
    preview: thread.preview || "",
    ephemeral: Boolean(thread.ephemeral),
    modelProvider: "openai",
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    status: { type: "idle" },
    path: null,
    cwd: thread.cwd,
    cliVersion: "fake-codex",
    source: "appServer",
    agentNickname: null,
    agentRole: null,
    gitInfo: null,
    name: thread.name || null,
    turns: []
  };
}

function buildTurn(id, status = "inProgress", error = null) {
  return { id, status, items: [], error };
}

function buildAccountReadResult() {
  switch (BEHAVIOR) {
    case "logged-out":
    case "refreshable-auth":
    case "auth-run-fails":
      return { account: null, requiresOpenaiAuth: true };
    case "provider-no-auth":
    case "env-key-provider":
      return { account: null, requiresOpenaiAuth: false };
    case "api-key-account-only":
      return { account: { type: "apiKey" }, requiresOpenaiAuth: true };
    default:
      return {
        account: { type: "chatgpt", email: "test@example.com", planType: "plus" },
        requiresOpenaiAuth: true
      };
  }
}

function buildConfigReadResult() {
  switch (BEHAVIOR) {
    case "provider-no-auth":
      return {
        config: { model_provider: "ollama" },
        origins: {}
      };
    case "env-key-provider":
      return {
        config: {
          model_provider: "openai-custom",
          model_providers: {
            "openai-custom": {
              name: "OpenAI custom",
              env_key: "OPENAI_API_KEY",
              requires_openai_auth: false
            }
          }
        },
        origins: {}
      };
    default:
      return {
        config: { model_provider: "openai" },
        origins: {}
      };
  }
}

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\\n");
}

function nextThread(state, cwd, ephemeral, { forkedFromId = null, parentThreadId = null } = {}) {
  const thread = {
    // The real app-server names threads with UUIDs and parses them case-insensitively.
    id: BEHAVIOR === "uuid-threads" ? "aaaaaaaa-0000-4000-8000-" + String(state.nextThreadId++).padStart(12, "0") : "thr_" + state.nextThreadId++,
    forkedFromId,
    parentThreadId,
    cwd: cwd || process.cwd(),
    name: null,
    preview: "",
    ephemeral: Boolean(ephemeral),
    createdAt: now(),
    updatedAt: now()
  };
  state.threads.unshift(thread);
  saveState(state);
  return thread;
}

function ensureThread(state, threadId) {
  const wanted = BEHAVIOR === "uuid-threads" && typeof threadId === "string" ? threadId.toLowerCase() : threadId;
  const thread = state.threads.find((candidate) => candidate.id === wanted);
  if (!thread) {
    throw new Error("unknown thread " + threadId);
  }
  return thread;
}

function nextTurnId(state) {
  const turnId = "turn_" + state.nextTurnId++;
  saveState(state);
  return turnId;
}

function importLedgerPath() {
  return path.join(process.env.CODEX_HOME || path.join(process.env.HOME, ".codex"), "external_agent_session_imports.json");
}

function loadImportLedger() {
  const ledgerPath = importLedgerPath();
  return fs.existsSync(ledgerPath) ? JSON.parse(fs.readFileSync(ledgerPath, "utf8")) : { records: [] };
}

function saveImportLedger(ledger) {
  const ledgerPath = importLedgerPath();
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  fs.writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
}

function emitTurnCompleted(threadId, turnId, item) {
  const items = Array.isArray(item) ? item : [item];
  send({ method: "turn/started", params: { threadId, turn: buildTurn(turnId) } });
  for (const entry of items) {
    if (entry && entry.started) {
      send({ method: "item/started", params: { threadId, turnId, item: entry.started } });
    }
    if (entry && entry.completed) {
      send({ method: "item/completed", params: { threadId, turnId, item: entry.completed } });
    }
  }
  send({ method: "turn/completed", params: { threadId, turn: buildTurn(turnId, "completed") } });
}

function emitTurnCompletedLater(threadId, turnId, item, delayMs) {
  setTimeout(() => {
    emitTurnCompleted(threadId, turnId, item);
  }, delayMs);
}

function nativeReviewText(target) {
  if (target.type === "baseBranch") {
    return "Reviewed changes against " + target.branch + ".\\nNo material issues found.";
  }
  if (target.type === "custom") {
    return "Reviewed custom target.\\nNo material issues found.";
  }
  return "Reviewed uncommitted changes.\\nNo material issues found.";
}

function structuredReviewPayload(prompt) {
  if (prompt.includes("adversarial software review")) {
    if (BEHAVIOR === "adversarial-clean") {
      return JSON.stringify({
        verdict: "approve",
        summary: "No material issues found.",
        findings: [],
        next_steps: []
      });
    }

    return JSON.stringify({
      verdict: "needs-attention",
      summary: "One adversarial concern surfaced.",
      findings: [
        {
          severity: "high",
          title: "Missing empty-state guard",
          body: "The change assumes data is always present.",
          file: "src/app.js",
          line_start: 4,
          line_end: 6,
          confidence: 0.87,
          recommendation: "Handle empty collections before indexing."
        }
      ],
      next_steps: ["Add an empty-state test."]
    });
  }

  if (BEHAVIOR === "invalid-json") {
    return "not valid json";
  }

  return JSON.stringify({
    verdict: "approve",
    summary: "No material issues found.",
    findings: [],
    next_steps: []
  });
}

function taskPayload(prompt, resume) {
  if (prompt.includes("<task>") && prompt.includes("Only review the work from the previous Claude turn.")) {
    if (BEHAVIOR === "adversarial-clean") {
      return "ALLOW: No blocking issues found in the previous turn.";
    }
    return "BLOCK: Missing empty-state guard in src/app.js:4-6.";
  }

  if (resume || prompt.includes("Continue from the current thread state") || prompt.includes("follow up")) {
    return "Resumed the prior run.\\nFollow-up prompt accepted.";
  }

  return "Handled the requested task.\\nTask prompt accepted.";
}

const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("codex-cli test");
  process.exit(0);
}
if (args[0] === "app-server" && args[1] === "--help") {
  console.log("fake app-server help");
  process.exit(0);
}
if (args[0] === "login" && args[1] === "status") {
  if (BEHAVIOR === "logged-out" || BEHAVIOR === "refreshable-auth" || BEHAVIOR === "auth-run-fails" || BEHAVIOR === "provider-no-auth" || BEHAVIOR === "env-key-provider" || BEHAVIOR === "api-key-account-only") {
    console.error("not authenticated");
    process.exit(1);
  }
  console.log("logged in");
  process.exit(0);
}
if (args[0] === "login") {
  process.exit(0);
}
if (args[0] !== "app-server") {
  process.exit(1);
}
const bootState = loadState();
bootState.appServerStarts = (bootState.appServerStarts || 0) + 1;
saveState(bootState);

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) {
    return;
  }

  const message = JSON.parse(line);
  const state = loadState();

  try {
    switch (message.method) {
      case "initialize":
        state.capabilities = message.params.capabilities || null;
        saveState(state);
        send({ id: message.id, result: { userAgent: "fake-codex-app-server" } });
        break;

      case "initialized":
        break;

      case "account/read":
        send({ id: message.id, result: buildAccountReadResult() });
        break;

      case "config/read":
        if (BEHAVIOR === "config-read-fails") {
          throw new Error("config/read failed for cwd");
        }
        send({ id: message.id, result: buildConfigReadResult() });
        break;

      case "thread/start": {
        if (BEHAVIOR === "auth-run-fails") {
          throw new Error("authentication expired; run codex login");
        }
        if (requiresExperimental("persistExtendedHistory", message, state) || requiresExperimental("persistFullHistory", message, state)) {
          throw new Error("thread/start.persistFullHistory requires experimentalApi capability");
        }
        const thread = nextThread(state, message.params.cwd, message.params.ephemeral);
        state.subscriptions = [...new Set([...(state.subscriptions || []), thread.id])];
        saveState(state);
        send({ id: message.id, result: { thread: buildThread(thread), model: message.params.model || "gpt-5.4", modelProvider: "openai", serviceTier: null, cwd: thread.cwd, approvalPolicy: "never", sandbox: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false }, reasoningEffort: null } });
        send({ method: "thread/started", params: { thread: buildThread(thread) } });
        break;
      }

      case "thread/name/set": {
        const thread = ensureThread(state, message.params.threadId);
        thread.name = message.params.name;
        thread.updatedAt = now();
        saveState(state);
        send({ id: message.id, result: {} });
        break;
      }

      case "thread/list": {
        let threads = state.threads.slice();
        if (message.params.cwd) {
          threads = threads.filter((thread) => thread.cwd === message.params.cwd);
        }
        if (message.params.searchTerm) {
          threads = threads.filter((thread) => (thread.name || "").includes(message.params.searchTerm));
        }
        threads.sort((left, right) => right.updatedAt - left.updatedAt);
        send({ id: message.id, result: { data: threads.map(buildThread), nextCursor: null } });
        break;
      }

      case "thread/resume": {
        if (BEHAVIOR === "with-delayed-subagent" && message.params.persistFullHistory === true) {
          state.nestedSubagentRequested = true;
          saveState(state);
          setTimeout(() => {
            send({ id: message.id, error: { code: -32000, message: "forced resume failure after child arrival" } });
          }, 250);
          break;
        }
        if (BEHAVIOR === "resume-fails-unsubscribe-hangs" && message.params.persistFullHistory === true) {
          setTimeout(() => {
            send({ id: message.id, error: { code: -32000, message: "forced resume failure" } });
          }, 50);
          break;
        }
        if (BEHAVIOR === "overlapping-resume" && message.params.persistFullHistory === true) {
          setTimeout(() => {
            send({ id: message.id, error: { code: -32000, message: "forced delayed resume failure" } });
          }, 100);
          break;
        }
        if (requiresExperimental("persistExtendedHistory", message, state) || requiresExperimental("persistFullHistory", message, state)) {
          throw new Error("thread/resume.persistFullHistory requires experimentalApi capability");
        }
        const thread = ensureThread(state, message.params.threadId);
        thread.updatedAt = now();
        if (BEHAVIOR === "unsubscribe-delayed" || BEHAVIOR === "resume-fails-unsubscribe-hangs") {
          state.requestOrder = [...(state.requestOrder || []), "thread/resume"];
        }
        state.subscriptions = [...new Set([...(state.subscriptions || []), thread.id])];
        saveState(state);
        send({ id: message.id, result: { thread: buildThread(thread), model: message.params.model || "gpt-5.4", modelProvider: "openai", serviceTier: null, cwd: thread.cwd, approvalPolicy: "never", sandbox: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false }, reasoningEffort: null } });
        break;
      }

      case "thread/fork": {
        const sourceThread = ensureThread(state, message.params.threadId);
        const thread = nextThread(state, sourceThread.cwd, message.params.ephemeral, { forkedFromId: sourceThread.id });
        state.subscriptions = [...new Set([...(state.subscriptions || []), thread.id])];
        saveState(state);
        send({ id: message.id, result: { thread: buildThread(thread) } });
        send({ method: "thread/started", params: { thread: buildThread(thread) } });
        break;
      }

      case "thread/unsubscribe": {
        const subscriptions = state.subscriptions || [];
        const wasSubscribed = subscriptions.includes(message.params.threadId);
        const wasLoaded = state.threads.some((thread) => thread.id === message.params.threadId);
        state.unsubscribeRequests = [...(state.unsubscribeRequests || []), message.params.threadId];
        if (BEHAVIOR === "interruptible-slow-task" || BEHAVIOR === "start-delayed-interruptible" || BEHAVIOR === "start-hangs-after-started" || BEHAVIOR === "start-hangs-late-started" || BEHAVIOR === "start-hangs-late-completed" || BEHAVIOR.startsWith("steer-late-") || BEHAVIOR.startsWith("orphan-steer-") || BEHAVIOR === "uuid-threads") {
          state.requestOrder = [...(state.requestOrder || []), "unsubscribe:" + message.params.threadId];
        }
        if (BEHAVIOR === "resume-fails-unsubscribe-hangs") {
          saveState(state);
          break;
        }
        if (BEHAVIOR === "unsubscribe-fails-once-delayed" && state.unsubscribeRequests.length === 1) {
          saveState(state);
          setTimeout(() => {
            send({ id: message.id, error: { code: -32000, message: "thread unsubscribe failed" } });
          }, 300);
          break;
        }
        if (
          BEHAVIOR === "unsubscribe-fails" ||
          (BEHAVIOR === "unsubscribe-fails-once" && state.unsubscribeRequests.length === 1)
        ) {
          saveState(state);
          send({ id: message.id, error: { code: -32000, message: "thread unsubscribe failed" } });
          break;
        }
        if (BEHAVIOR === "unsubscribe-delayed") {
          state.subscriptions = subscriptions.filter((threadId) => threadId !== message.params.threadId);
          saveState(state);
          setTimeout(() => {
            const delayedState = loadState();
            delayedState.requestOrder = [...(delayedState.requestOrder || []), "unsubscribe:response"];
            saveState(delayedState);
            send({
              id: message.id,
              result: { status: wasSubscribed ? "unsubscribed" : wasLoaded ? "notSubscribed" : "notLoaded" }
            });
          }, 300);
          break;
        }
        if (BEHAVIOR === "unsubscribe-notifies") {
          send({
            method: "thread/status/changed",
            params: { threadId: message.params.threadId, status: { type: "idle" } }
          });
        }
        state.subscriptions = subscriptions.filter((threadId) => threadId !== message.params.threadId);
        saveState(state);
        send({
          id: message.id,
          result: { status: wasSubscribed ? "unsubscribed" : wasLoaded ? "notSubscribed" : "notLoaded" }
        });
        break;
      }

      case "externalAgentConfig/import": {
        if (BEHAVIOR === "external-import-unsupported") {
          send({ id: message.id, error: { code: -32601, message: "Unsupported method: externalAgentConfig/import" } });
          break;
        }
        if (BEHAVIOR === "external-import-fails") {
          send({ id: message.id, result: {} });
          send({ method: "externalAgentConfig/import/completed", params: {} });
          break;
        }
        const sessions = (message.params.migrationItems || [])
          .flatMap((item) => item.details && Array.isArray(item.details.sessions) ? item.details.sessions : []);
        const session = sessions[0];
        if (!session) {
          throw new Error("missing external session migration");
        }
        const sourcePath = fs.realpathSync(session.path);
        const contents = fs.readFileSync(sourcePath, "utf8");
        const contentSha256 = crypto.createHash("sha256").update(contents).digest("hex");
        const ledger = loadImportLedger();
        let record = ledger.records.find(
          (candidate) => candidate.source_path === sourcePath && candidate.content_sha256 === contentSha256
        );
        let thread;
        if (record) {
          thread = ensureThread(state, record.imported_thread_id);
        } else {
          const records = contents.split(/\\r?\\n/).filter(Boolean).map((line) => JSON.parse(line));
          const title = records.find((entry) => entry.type === "custom-title")?.customTitle || null;
          const messages = records
            .filter((entry) => entry.type === "user" || entry.type === "assistant")
            .map((entry) => ({ role: entry.type, text: entry.message?.content || "" }));
          thread = nextThread(state, session.cwd, false);
          thread.name = title;
          thread.preview = messages.find((entry) => entry.role === "user")?.text || "";
          thread.visibleMessages = messages;
          state.lastExternalAgentImport = { sourcePath, threadId: thread.id, messages };
          record = {
            source_path: sourcePath,
            content_sha256: contentSha256,
            imported_thread_id: thread.id,
            imported_at: now(),
            source_modified_at: null
          };
          ledger.records.push(record);
          saveState(state);
          saveImportLedger(ledger);
        }
        send({ id: message.id, result: {} });
        send({ method: "externalAgentConfig/import/completed", params: {} });
        break;
      }

      case "thread/compact/start": {
        // The compaction response carries no turn id. With compact-with-child, a child thread starts and
        // completes before the compaction itself completes.
        const thread = ensureThread(state, message.params.threadId);
        const turnId = nextTurnId(state);
        send({ id: message.id, result: {} });
        if (BEHAVIOR === "compact-with-child") {
          setTimeout(() => {
            const childState = loadState();
            const child = nextThread(childState, thread.cwd, true, { parentThreadId: thread.id });
            const childTurnId = nextTurnId(childState);
            childState.subscriptions = [...new Set([...(childState.subscriptions || []), child.id])];
            saveState(childState);
            send({ method: "thread/started", params: { thread: buildThread(child) } });
            send({ method: "turn/started", params: { threadId: child.id, turn: buildTurn(childTurnId) } });
            send({ method: "turn/completed", params: { threadId: child.id, turn: buildTurn(childTurnId, "completed") } });
          }, 200);
          setTimeout(() => {
            send({ method: "turn/completed", params: { threadId: thread.id, turn: buildTurn(turnId, "completed") } });
          }, 1000);
        } else {
          send({ method: "turn/completed", params: { threadId: thread.id, turn: buildTurn(turnId, "completed") } });
        }
        break;
      }

      case "review/start": {
        const thread = ensureThread(state, message.params.threadId);
        let reviewThread = thread;
        if (message.params.delivery === "detached") {
          reviewThread = nextThread(state, thread.cwd, true);
          state.subscriptions = [...new Set([...(state.subscriptions || []), reviewThread.id])];
          saveState(state);
          send({ method: "thread/started", params: { thread: { id: reviewThread.id } } });
        }
        const turnId = nextTurnId(state);
        if (BEHAVIOR === "review-completes-before-response") {
          // The review finishes before its start response arrives, as a slow app-server may do.
          emitTurnCompleted(reviewThread.id, turnId, []);
          setTimeout(() => send({ id: message.id, result: { turn: buildTurn(turnId), reviewThreadId: reviewThread.id } }), 300);
          break;
        }
        send({ id: message.id, result: { turn: buildTurn(turnId), reviewThreadId: reviewThread.id } });
        emitTurnCompleted(reviewThread.id, turnId, [
          {
            started: { type: "enteredReviewMode", id: turnId, review: "current changes" }
          },
          ...(BEHAVIOR === "with-reasoning"
            ? [
                {
                  completed: {
                    type: "reasoning",
                    id: "reasoning_" + turnId,
                    summary: [{ text: "Reviewed the changed files and checked the likely regression paths." }],
                    content: []
                  }
                }
              ]
            : []),
          {
            completed: { type: "exitedReviewMode", id: turnId, review: nativeReviewText(message.params.target) }
          }
        ]);
        break;
      }

	      case "turn/start": {
	        const thread = ensureThread(state, message.params.threadId);
	        const prompt = (message.params.input || [])
          .filter((item) => item.type === "text")
          .map((item) => item.text)
          .join("\\n");
        const turnId = nextTurnId(state);
        thread.updatedAt = now();
	        state.lastTurnStart = {
	          threadId: message.params.threadId,
	          turnId,
	          model: message.params.model ?? null,
	          effort: message.params.effort ?? null,
	          prompt
	        };
	        saveState(state);
        if (BEHAVIOR === "collab-after-unsubscribe" && !state.collabChildId) {
          // A subagent starts at once; the parent's collaboration item naming it completes 800ms later.
          const child = nextThread(state, thread.cwd, true, { parentThreadId: thread.id });
          state.collabChildId = child.id;
          state.subscriptions = [...new Set([...(state.subscriptions || []), child.id])];
          saveState(state);
          send({ id: message.id, result: { turn: buildTurn(turnId) } });
          send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
          send({ method: "thread/started", params: { thread: buildThread(child) } });
          const collab = (status) => ({
            type: "collabAgentToolCall",
            id: "collab_" + turnId,
            tool: "wait",
            status,
            senderThreadId: thread.id,
            receiverThreadIds: [child.id],
            prompt: "wait",
            model: null,
            reasoningEffort: null,
            agentsStates: {}
          });
          send({ method: "item/started", params: { threadId: thread.id, turnId, item: collab("inProgress") } });
          setTimeout(() => {
            send({ method: "item/completed", params: { threadId: thread.id, turnId, item: collab("completed") } });
            send({ method: "turn/completed", params: { threadId: thread.id, turn: buildTurn(turnId, "completed") } });
          }, 800);
          break;
        }
        if (BEHAVIOR === "orphan-steer-a" || BEHAVIOR === "orphan-steer-b") {
          // The first start (X) keeps running. A start on another thread (Y) answers after 800ms and its
          // interrupt answers slowly. A later start on X's thread steers into X.
          if (!state.osX) {
            state.osX = { threadId: thread.id, turnId };
            saveState(state);
            send({ id: message.id, result: { turn: buildTurn(turnId) } });
            send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
            interruptibleTurns.set(turnId, { threadId: thread.id, timer: setTimeout(() => {}, 60000) });
          } else if (thread.id === state.osX.threadId) {
            const steered = state.osX.turnId;
            setTimeout(() => send({ id: message.id, result: { turn: buildTurn(steered) } }), BEHAVIOR === "orphan-steer-a" ? 0 : 2500);
          } else if (state.osY) {
            // Any later start on another thread is an ordinary running turn.
            send({ id: message.id, result: { turn: buildTurn(turnId) } });
            send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
            interruptibleTurns.set(turnId, { threadId: thread.id, timer: setTimeout(() => {}, 60000) });
          } else {
            state.osY = turnId;
            saveState(state);
            send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
            interruptibleTurns.set(turnId, { threadId: thread.id, timer: setTimeout(() => {}, 60000) });
            setTimeout(() => send({ id: message.id, result: { turn: buildTurn(turnId) } }), 800);
          }
          break;
        }
        if (BEHAVIOR === "steer-late-a-first" || BEHAVIOR === "steer-late-b-pending") {
          // A later start on the same thread steers into the running turn and gets the same turn id.
          // The first start's response is late; the second answers at once or after the first.
          const steered = state.steerTurn && state.steerTurn.threadId === thread.id ? state.steerTurn.turnId : null;
          if (!steered) {
            state.steerTurn = { threadId: thread.id, turnId };
            saveState(state);
            send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
            interruptibleTurns.set(turnId, { threadId: thread.id, timer: setTimeout(() => {}, 60000) });
            setTimeout(() => send({ id: message.id, result: { turn: buildTurn(turnId) } }), BEHAVIOR === "steer-late-a-first" ? 1500 : 1200);
          } else {
            setTimeout(() => send({ id: message.id, result: { turn: buildTurn(steered) } }), BEHAVIOR === "steer-late-a-first" ? 0 : 2500);
          }
          break;
        }
        if (BEHAVIOR === "start-hangs-late-completed") {
          // The first start hangs and reports its completion late; later starts answer and keep running.
          const isFirst = !state.lateCompletedSent;
          state.lateCompletedSent = true;
          saveState(state);
          if (isFirst) {
            setTimeout(() => {
              send({ method: "turn/completed", params: { threadId: thread.id, turn: buildTurn(turnId, "completed") } });
            }, 1500);
          } else {
            send({ id: message.id, result: { turn: buildTurn(turnId) } });
            send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
          }
          break;
        }
        if (BEHAVIOR === "start-hangs-late-started") {
          // Every start hangs. Only the first one reports turn/started, and only after a delay.
          const isFirst = !state.lateStartedSent;
          state.lateStartedSent = true;
          saveState(state);
          if (isFirst) {
            setTimeout(() => {
              send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
            }, 1500);
          }
          break;
        }
        if ((BEHAVIOR === "start-hangs" || BEHAVIOR === "start-hangs-after-started") && !state.startHungOnce) {
          state.startHungOnce = true;
          saveState(state);
          if (BEHAVIOR === "start-hangs-after-started") {
            send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
          }
          break;
        }
        if (BEHAVIOR === "start-delayed-interruptible") {
          // turn/started arrives before the start response, as a slow app-server may do.
          send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
          const timer = setTimeout(() => {}, 60000);
          interruptibleTurns.set(turnId, { threadId: thread.id, timer });
          setTimeout(() => send({ id: message.id, result: { turn: buildTurn(turnId) } }), 600);
          break;
        }
	        send({ id: message.id, result: { turn: buildTurn(turnId) } });

        const payload = message.params.outputSchema && message.params.outputSchema.properties && message.params.outputSchema.properties.verdict
          ? structuredReviewPayload(prompt)
          : taskPayload(prompt, thread.name && thread.name.startsWith("Codex Companion Task") && prompt.includes("Continue from the current thread state"));

        if (BEHAVIOR === "with-delayed-subagent") {
          setTimeout(() => {
            const delayedState = loadState();
            const subThread = nextThread(delayedState, thread.cwd, true, { parentThreadId: thread.id });
            const subThreadRecord = ensureThread(delayedState, subThread.id);
            subThreadRecord.name = "delayed-design-challenger";
            delayedState.subscriptions = [...new Set([...(delayedState.subscriptions || []), subThread.id])];
            saveState(delayedState);
            const subTurnId = nextTurnId(delayedState);
            send({ method: "thread/started", params: { thread: { ...buildThread(subThreadRecord), name: subThreadRecord.name, agentNickname: subThreadRecord.name } } });
            send({ method: "turn/started", params: { threadId: subThread.id, turn: buildTurn(subTurnId) } });
            send({ method: "turn/completed", params: { threadId: subThread.id, turn: buildTurn(subTurnId, "completed") } });
            if (delayedState.nestedSubagentRequested) {
              setTimeout(() => {
                const nestedState = loadState();
                const grandchild = nextThread(nestedState, thread.cwd, true, { parentThreadId: subThread.id });
                const grandchildRecord = ensureThread(nestedState, grandchild.id);
                grandchildRecord.name = "delayed-design-grandchild";
                nestedState.subscriptions = [...new Set([...(nestedState.subscriptions || []), grandchild.id])];
                saveState(nestedState);
                send({ method: "thread/started", params: { thread: { ...buildThread(grandchildRecord), name: grandchildRecord.name, agentNickname: grandchildRecord.name } } });
              }, 100);
            }
          }, 100);
          break;
        }

        if (
          BEHAVIOR === "with-subagent" ||
          BEHAVIOR === "with-receiver-only-subagent" ||
          BEHAVIOR === "with-late-subagent-message" ||
          BEHAVIOR === "with-subagent-no-main-turn-completed"
        ) {
          const subThread = nextThread(state, thread.cwd, true, { parentThreadId: thread.id });
          const subThreadRecord = ensureThread(state, subThread.id);
          subThreadRecord.name = "design-challenger";
          state.subscriptions = [...new Set([...(state.subscriptions || []), subThread.id])];
          saveState(state);
          const subTurnId = nextTurnId(state);

          if (BEHAVIOR !== "with-receiver-only-subagent") {
            send({ method: "thread/started", params: { thread: { ...buildThread(subThreadRecord), name: "design-challenger", agentNickname: "design-challenger" } } });
          }
          send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
          send({
            method: "item/started",
            params: {
              threadId: thread.id,
              turnId,
              item: {
                type: "collabAgentToolCall",
                id: "collab_" + turnId,
                tool: "wait",
                status: "inProgress",
                senderThreadId: thread.id,
                receiverThreadIds: [subThread.id],
                prompt: "Challenge the implementation approach",
                model: null,
                reasoningEffort: null,
                agentsStates: {
                  [subThread.id]: { status: "inProgress", message: "Investigating design tradeoffs" }
                }
              }
            }
          });
          if (BEHAVIOR === "with-late-subagent-message") {
            send({
              method: "item/completed",
              params: {
                threadId: thread.id,
                turnId,
                item: { type: "agentMessage", id: "msg_" + turnId, text: payload, phase: "final_answer" }
              }
            });
          }
          send({ method: "turn/started", params: { threadId: subThread.id, turn: buildTurn(subTurnId) } });
          send({
            method: "item/completed",
            params: {
              threadId: subThread.id,
              turnId: subTurnId,
              item: {
                type: "reasoning",
                id: "reasoning_" + subTurnId,
                summary: [{ text: "Questioned the retry strategy and the cache invalidation boundaries." }],
                content: []
              }
            }
          });
          send({
            method: "item/completed",
            params: {
              threadId: subThread.id,
              turnId: subTurnId,
              item: {
                type: "agentMessage",
                id: "msg_" + subTurnId,
                text: "The design assumes retries are harmless, but they can duplicate side effects without stronger idempotency guarantees.",
                phase: "analysis"
              }
            }
          });
          send({ method: "turn/completed", params: { threadId: subThread.id, turn: buildTurn(subTurnId, "completed") } });
          send({
            method: "item/completed",
            params: {
              threadId: thread.id,
              turnId,
              item: {
                type: "collabAgentToolCall",
                id: "collab_" + turnId,
                tool: "wait",
                status: "completed",
                senderThreadId: thread.id,
                receiverThreadIds: [subThread.id],
                prompt: "Challenge the implementation approach",
                model: null,
                reasoningEffort: null,
                agentsStates: {
                  [subThread.id]: { status: "completed", message: "Finished" }
                }
              }
            }
          });
          if (BEHAVIOR !== "with-late-subagent-message") {
            send({
              method: "item/completed",
              params: {
                threadId: thread.id,
                turnId,
                item: { type: "agentMessage", id: "msg_" + turnId, text: payload, phase: "final_answer" }
              }
            });
          }
          if (BEHAVIOR !== "with-subagent-no-main-turn-completed") {
            send({ method: "turn/completed", params: { threadId: thread.id, turn: buildTurn(turnId, "completed") } });
          }
          break;
        }

        const items = [
          ...(BEHAVIOR === "with-reasoning"
            ? [
                {
                  completed: {
                    type: "reasoning",
                    id: "reasoning_" + turnId,
                    summary: [{ text: "Inspected the prompt, gathered evidence, and checked the highest-risk paths first." }],
                    content: []
                  }
              }
            ]
            : []),
          {
            completed: { type: "agentMessage", id: "msg_" + turnId, text: payload, phase: "final_answer" }
          }
        ];

	        if (BEHAVIOR === "interruptible-slow-task") {
	          send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
	          const timer = setTimeout(() => {
	            if (!interruptibleTurns.has(turnId)) {
	              return;
	            }
	            interruptibleTurns.delete(turnId);
	            for (const entry of items) {
	              if (entry && entry.completed) {
	                send({ method: "item/completed", params: { threadId: thread.id, turnId, item: entry.completed } });
	              }
	            }
	            send({ method: "turn/completed", params: { threadId: thread.id, turn: buildTurn(turnId, "completed") } });
	          }, 5000);
	          interruptibleTurns.set(turnId, { threadId: thread.id, timer });
	        } else if (BEHAVIOR === "slow-task") {
	          emitTurnCompletedLater(thread.id, turnId, items, 400);
	        } else {
	          emitTurnCompleted(thread.id, turnId, items);
	        }
	        break;
	      }

	      case "turn/interrupt": {
	        state.lastInterrupt = {
	          threadId: message.params.threadId,
	          turnId: message.params.turnId
	        };
        if (BEHAVIOR === "interruptible-slow-task" || BEHAVIOR === "start-delayed-interruptible" || BEHAVIOR === "start-hangs-after-started" || BEHAVIOR === "start-hangs-late-started" || BEHAVIOR === "start-hangs-late-completed" || BEHAVIOR.startsWith("steer-late-") || BEHAVIOR.startsWith("orphan-steer-") || BEHAVIOR === "uuid-threads") {
          state.requestOrder = [...(state.requestOrder || []), "interrupt:" + message.params.turnId];
        }
	        saveState(state);
        if (BEHAVIOR.startsWith("orphan-steer-") && message.params.turnId === state.osY) {
          const slow = interruptibleTurns.get(message.params.turnId);
          interruptibleTurns.delete(message.params.turnId);
          setTimeout(() => {
            if (slow) {
              clearTimeout(slow.timer);
              send({ method: "turn/completed", params: { threadId: slow.threadId, turn: buildTurn(message.params.turnId, "interrupted") } });
            }
            send({ id: message.id, result: {} });
          }, 1000);
          break;
        }
	        const pending = interruptibleTurns.get(message.params.turnId);
	        if (pending) {
	          clearTimeout(pending.timer);
	          interruptibleTurns.delete(message.params.turnId);
	          send({
	            method: "turn/completed",
	            params: {
	              threadId: pending.threadId,
	              turn: buildTurn(message.params.turnId, "interrupted")
	            }
	          });
	        }
	        send({ id: message.id, result: {} });
	        break;
	      }

	      default:
	        send({ id: message.id, error: { code: -32601, message: "Unsupported method: " + message.method } });
        break;
    }
  } catch (error) {
    send({ id: message.id, error: { code: -32000, message: error.message } });
  }
});
`;
  writeExecutable(scriptPath, source);

  // On Windows, npm global binaries are invoked via .cmd wrappers.
  // Create a codex.cmd so the fake binary is discoverable by spawn with shell: true.
  if (process.platform === "win32") {
    const cmdWrapper = `@echo off\r\nnode "%~dp0codex" %*\r\n`;
    fs.writeFileSync(path.join(binDir, "codex.cmd"), cmdWrapper, { encoding: "utf8" });
  }
}

export function buildEnv(binDir) {
  const sep = process.platform === "win32" ? ";" : ":";
  return {
    ...process.env,
    PATH: `${binDir}${sep}${process.env.PATH}`
  };
}
