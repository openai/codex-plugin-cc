import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { makeTempDir, run, writeExecutable } from "./helpers.mjs";
import { CodexAppServerClient } from "../plugins/codex/scripts/lib/app-server.mjs";
import {
  clearBrokerSession,
  ensureBrokerSession,
  loadBrokerSession,
  resolveBrokerStateDir,
  sendBrokerShutdown,
  teardownBrokerSession,
  waitForBrokerEndpoint
} from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { resolveStateDir, resolveStateRoot } from "../plugins/codex/scripts/lib/state.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SESSION_HOOK = path.join(ROOT, "plugins", "codex", "scripts", "session-lifecycle-hook.mjs");

async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 50 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await predicate();
    if (value) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error("Timed out waiting for condition.");
}

function isProcessAlive(pid) {
  if (!Number.isFinite(pid)) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function installConcurrentFakeCodex(binDir) {
  const statePath = path.join(binDir, "fake-codex-state.json");
  const scriptPath = path.join(binDir, "codex");
  const source = `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");

const STATE_PATH = ${JSON.stringify(statePath)};

function loadState() {
  if (!fs.existsSync(STATE_PATH)) {
    return { nextThreadId: 1, nextTurnId: 1, appServerStarts: 0 };
  }
  return JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
}

function saveState(state) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\\n");
}

const args = process.argv.slice(2);
if (args[0] !== "app-server") {
  process.exit(1);
}

const boot = loadState();
boot.appServerStarts += 1;
saveState(boot);

let deferredStart;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) {
    return;
  }
  const message = JSON.parse(line);
  const state = loadState();

  if (process.env.FAKE_REPLY_ONLY) {
    if (message.method === "turn/start" || message.method === "review/start") {
      const result = { turn: { id: "orphan", status: "inProgress" } };
      if (message.method === "review/start") result.reviewThreadId = "review-thread";
      send({ id: message.id, result });
      return;
    }
    if (message.method === "turn/interrupt") {
      send({ id: message.id, result: {} });
      send({ method: "thread/started", params: { thread: { id: "child", parentThreadId: message.params.threadId } } });
      send({ method: "item/completed", params: { threadId: "child", item: { type: "reasoning" } } });
      send({ method: "fake/cancelled", params: { target: message.params } });
      return;
    }
  }

  if (process.env.FAKE_DEFER_START && (message.method === "turn/start" || message.method === "review/start")) {
    const result = { turn: { id: "late-turn", status: "inProgress" } };
    if (message.method === "review/start") {
      result.reviewThreadId = "detached-thread";
    }
    deferredStart = { id: message.id, result };
    send({ method: "fake/startPending", params: {} });
    return;
  }

  switch (message.method) {
    case "initialize":
      send({ id: message.id, result: { userAgent: "fake-concurrent-app-server" } });
      break;
    case "initialized":
      break;
    case "thread/start": {
      if (deferredStart) {
        send(deferredStart);
        deferredStart = null;
      }
      const id = "thr_" + state.nextThreadId++;
      saveState(state);
      send({ id: message.id, result: { thread: { id, cwd: message.params.cwd || process.cwd() } } });
      break;
    }
    case "review/start": {
      const reviewThreadId = "review_" + message.params.threadId;
      const messages = [
        { id: message.id, result: { reviewThreadId } },
        { method: "thread/started", params: { thread: { id: reviewThreadId } } },
        { method: "item/completed", params: { threadId: reviewThreadId, item: { type: "reasoning", id: "review-item" } } }
      ];
      process.stdout.write(messages.map((m) => JSON.stringify(m)).join("\\n") + "\\n");
      break;
    }
    case "turn/start": {
      const threadId = message.params.threadId;
      const turnId = "turn_" + state.nextTurnId++;
      const text = (message.params.input || []).map((entry) => entry.text || "").join("");
      const spawnSubagent = text.includes("with-subagent");
      const broadcastGlobal = text.includes("broadcast-global");
      const delayMs = text.includes("slow") ? 350 : 120;
      let subThreadId = null;
      if (spawnSubagent) {
        subThreadId = "thr_" + state.nextThreadId++;
      }
      saveState(state);

      send({ id: message.id, result: { turn: { id: turnId, status: "inProgress", items: [], error: null } } });
      send({ method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress", items: [], error: null } } });

      if (subThreadId) {
        setTimeout(() => {
          send({
            method: "thread/started",
            params: { thread: { id: subThreadId, parentThreadId: threadId, name: "sub-worker" } }
          });
          send({
            method: "item/completed",
            params: {
              threadId: subThreadId,
              turnId: "sub_" + turnId,
              item: { type: "agentMessage", id: "sub_msg_" + turnId, text: "subagent-output-for-" + threadId }
            }
          });
          send({
            method: "turn/completed",
            params: { threadId: subThreadId, turn: { id: "sub_" + turnId, status: "completed", items: [], error: null } }
          });
        }, 40);
      }

      if (broadcastGlobal) {
        setTimeout(() => {
          send({ method: "externalAgentConfig/import/completed", params: {} });
        }, 60);
      }

      setTimeout(() => {
        send({
          method: "item/completed",
          params: {
            threadId,
            turnId,
            item: { type: "agentMessage", id: "msg_" + turnId, text: "reply:" + text }
          }
        });
        send({
          method: "turn/completed",
          params: { threadId, turn: { id: turnId, status: "completed", items: [], error: null } }
        });
      }, delayMs);
      break;
    }
    case "turn/interrupt":
      if (process.env.FAKE_DEFER_START) {
        send({ method: "fake/cancelled", params: { target: message.params } });
        send({ id: message.id, result: {} });
        break;
      }
      // A stalled app-server must not hold SessionEnd open indefinitely.
      state.interrupts = [...(state.interrupts || []), message.params.turnId];
      saveState(state);
      break;
    default:
      send({ id: message.id, error: { code: -32601, message: "Unsupported method: " + message.method } });
      break;
  }
});
`;
  writeExecutable(scriptPath, source);
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(binDir, "codex.cmd"), `@echo off\r\nnode "%~dp0codex" %*\r\n`, "utf8");
  }
  return statePath;
}

function buildIsolatedEnv(binDir, pluginDataDir, extra = {}) {
  return {
    ...buildEnv(binDir),
    CLAUDE_PLUGIN_DATA: pluginDataDir,
    ...extra
  };
}

test("concurrent ensureBrokerSession across two workspaces shares one broker and one app-server", async () => {
  const workspaceA = makeTempDir("cxc-ws-a-");
  const workspaceB = makeTempDir("cxc-ws-b-");
  const binDir = makeTempDir("cxc-bin-");
  const pluginDataDir = makeTempDir("cxc-data-");
  const statePath = installConcurrentFakeCodex(binDir);
  const env = buildIsolatedEnv(binDir, pluginDataDir);

  let sessionA = null;
  try {
    const [first, second] = await Promise.all([
      ensureBrokerSession(workspaceA, { env }),
      ensureBrokerSession(workspaceB, { env })
    ]);
    sessionA = first;

    assert.ok(first?.endpoint, "workspaceA should obtain a broker session");
    assert.ok(second?.endpoint, "workspaceB should obtain a broker session");
    assert.equal(first.endpoint, second.endpoint, "both workspaces must share one broker endpoint");
    assert.equal(
      fs.existsSync(path.join(resolveBrokerStateDir(env), "broker.json")),
      true,
      "broker.json should live in the shared runtime directory"
    );

    const fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.equal(fakeState.appServerStarts, 1, "only one app-server should be spawned");
  } finally {
    if (sessionA?.endpoint) {
      await sendBrokerShutdown(sessionA.endpoint);
      teardownBrokerSession(sessionA);
      clearBrokerSession(workspaceA, env);
    }
  }
});

test("shared broker multiplexes concurrent turns, routes subagent threads to owner, and broadcasts thread-less notifications", async () => {
  const workspaceA = makeTempDir("cxc-ws-a-");
  const workspaceB = makeTempDir("cxc-ws-b-");
  const binDir = makeTempDir("cxc-bin-");
  const pluginDataDir = makeTempDir("cxc-data-");
  const statePath = installConcurrentFakeCodex(binDir);
  const env = buildIsolatedEnv(binDir, pluginDataDir);

  let clientA = null;
  let clientB = null;
  try {
    [clientA, clientB] = await Promise.all([
      CodexAppServerClient.connect(workspaceA, { env }),
      CodexAppServerClient.connect(workspaceB, { env })
    ]);

    assert.equal(clientA.transport, "broker");
    assert.equal(clientB.transport, "broker");

    const notificationsA = [];
    const notificationsB = [];

    let resolveDoneA;
    let resolveDoneB;
    const doneA = new Promise((resolve) => {
      resolveDoneA = resolve;
    });
    const doneB = new Promise((resolve) => {
      resolveDoneB = resolve;
    });

    const threadA = (await clientA.request("thread/start", { cwd: workspaceA })).thread.id;
    const threadB = (await clientB.request("thread/start", { cwd: workspaceB })).thread.id;

    clientA.setNotificationHandler((msg) => {
      notificationsA.push(msg);
      if (msg.method === "turn/completed" && msg.params?.threadId === threadA) {
        resolveDoneA();
      }
    });
    clientB.setNotificationHandler((msg) => {
      notificationsB.push(msg);
      if (msg.method === "turn/completed" && msg.params?.threadId === threadB) {
        resolveDoneB();
      }
    });

    await Promise.all([
      clientA.request("turn/start", {
        threadId: threadA,
        input: [{ type: "text", text: "job-a with-subagent broadcast-global" }]
      }),
      clientB.request("turn/start", {
        threadId: threadB,
        input: [{ type: "text", text: "job-b slow" }]
      })
    ]);

    await Promise.all([doneA, doneB]);

    // Client A received its own turn + its subagent's notifications, and NONE of Client B's thread notifications.
    assert.equal(
      notificationsA.some((m) => m.params?.threadId === threadB),
      false,
      "clientA must not receive clientB thread notifications"
    );
    assert.equal(
      notificationsA.some((m) => m.method === "item/completed" && m.params?.item?.text === `subagent-output-for-${threadA}`),
      true,
      "clientA must receive its subagent notifications"
    );

    // Client B received its own turn notifications, and NONE of Client A's or Client A's subagent notifications.
    assert.equal(
      notificationsB.some((m) => m.params?.threadId === threadA),
      false,
      "clientB must not receive clientA thread notifications"
    );
    assert.equal(
      notificationsB.some((m) => m.method === "item/completed" && String(m.params?.item?.text ?? "").includes("subagent-output")),
      false,
      "clientB must not receive clientA subagent notifications"
    );

    // Both clients received the thread-less broadcast notification.
    assert.equal(
      notificationsA.some((m) => m.method === "externalAgentConfig/import/completed"),
      true,
      "clientA should receive thread-less broadcast notification"
    );
    assert.equal(
      notificationsB.some((m) => m.method === "externalAgentConfig/import/completed"),
      true,
      "clientB should receive thread-less broadcast notification"
    );

    const fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.equal(fakeState.appServerStarts, 1);
  } finally {
    await clientA?.close().catch(() => {});
    await clientB?.close().catch(() => {});
    const brokerSession = loadBrokerSession(workspaceA, env);
    if (brokerSession?.endpoint) {
      await sendBrokerShutdown(brokerSession.endpoint);
      teardownBrokerSession(brokerSession);
      clearBrokerSession(workspaceA, env);
    }
  }
});

test("coalesced detached review notifications reach only the requesting client", async () => {
  const binDir = makeTempDir("cxc-bin-");
  installConcurrentFakeCodex(binDir);
  const env = buildIsolatedEnv(binDir, makeTempDir("cxc-data-"));
  const workspace = makeTempDir();
  const clients = [];
  try {
    clients.push(await CodexAppServerClient.connect(workspace, { env }));
    clients.push(await CodexAppServerClient.connect(workspace, { env }));
    const [task, reviewer] = clients;
    const taskEvents = [];
    const reviewEvents = [];
    task.setNotificationHandler((event) => taskEvents.push(event));
    reviewer.setNotificationHandler((event) => reviewEvents.push(event));
    const { thread } = await reviewer.request("thread/start", { cwd: workspace });
    const { reviewThreadId } = await reviewer.request("review/start", { threadId: thread.id, delivery: "detached" });
    // Read a subsequent response on each socket before checking for stray notifications.
    await Promise.all(clients.map((client) => client.request("thread/start", { cwd: workspace })));
    assert.equal(reviewEvents[0].params.thread.id, reviewThreadId);
    assert.equal(reviewEvents[1].params.threadId, reviewThreadId);
    assert.deepEqual(taskEvents, []);
  } finally {
    await Promise.all(clients.map((client) => client.close()));
    const session = loadBrokerSession(workspace, env);
    if (session) {
      await sendBrokerShutdown(session.endpoint);
    }
  }
});

for (const method of ["turn/start", "review/start"]) {
  test(`disconnect after ${method} reply interrupts the turn and isolates late child events`, async () => {
    const binDir = makeTempDir("cxc-bin-");
    installConcurrentFakeCodex(binDir);
    const env = buildIsolatedEnv(binDir, makeTempDir("cxc-data-"), { FAKE_REPLY_ONLY: "1" });
    const workspace = makeTempDir();
    const other = await CodexAppServerClient.connect(workspace, { env });
    const worker = await CodexAppServerClient.connect(makeTempDir(), { env });
    const events = [];
    other.setNotificationHandler((event) => events.push(event));
    try {
      const { thread } = await worker.request("thread/start", {});
      const result = await worker.request(method, { threadId: thread.id });
      await worker.close();
      await waitFor(() => events.some((event) => event.method === "fake/cancelled"));
      assert.deepEqual(events.map((event) => event.method), ["fake/cancelled"]);
      assert.deepEqual(events[0].params.target, {
        threadId: result.reviewThreadId || thread.id,
        turnId: result.turn.id
      });
    } finally {
      await worker.close();
      await other.close();
      await sendBrokerShutdown(loadBrokerSession(workspace, env).endpoint);
    }
  });

  test(`a draining broker interrupts an abandoned ${method} when its response arrives`, async () => {
    const binDir = makeTempDir("cxc-bin-");
    installConcurrentFakeCodex(binDir);
    const env = buildIsolatedEnv(binDir, makeTempDir("cxc-data-"), { FAKE_DEFER_START: "1" });
    const workspace = makeTempDir();
    const other = await CodexAppServerClient.connect(workspace, { env });
    const session = loadBrokerSession(workspace, env);
    let worker;
    try {
      worker = await CodexAppServerClient.connect(makeTempDir(), { env });
      const { thread } = await worker.request("thread/start", {});
      let held = false;
      let cancelled;
      worker.setNotificationHandler((msg) => {
        if (msg.method === "fake/startPending") held = true;
      });
      other.setNotificationHandler((msg) => {
        if (msg.method === "fake/cancelled") cancelled = msg.params.target;
      });
      const pending = assert.rejects(worker.request(method, { threadId: thread.id }), /closed/);
      await waitFor(() => held);
      await worker.close();
      await pending;
      await sendBrokerShutdown(session.endpoint);

      // The surviving client's request releases the late reply on the shared app-server.
      const live = await other.request("thread/start", {});
      assert.notEqual(live.thread.id, thread.id);
      assert.deepEqual(await waitFor(() => cancelled), {
        threadId: method === "review/start" ? "detached-thread" : thread.id,
        turnId: "late-turn"
      });
    } finally {
      await worker?.close();
      await other.close();
      await sendBrokerShutdown(session.endpoint);
    }
  });
}

test("SessionEnd drains shared broker without killing another client's active turn", async () => {
  const workspaceA = makeTempDir("cxc-ws-a-");
  const workspaceB = makeTempDir("cxc-ws-b-");
  const binDir = makeTempDir("cxc-bin-");
  const pluginDataDir = makeTempDir("cxc-data-");
  installConcurrentFakeCodex(binDir);
  const env = buildIsolatedEnv(binDir, pluginDataDir);

  const clientA = await CodexAppServerClient.connect(workspaceA, { env });
  const brokerSession = loadBrokerSession(workspaceA, env);
  assert.ok(brokerSession?.endpoint);

  try {
    const threadA = (await clientA.request("thread/start", { cwd: workspaceA })).thread.id;

    let completedText = null;
    const doneA = new Promise((resolve) => {
      clientA.setNotificationHandler((msg) => {
        if (msg.method === "item/completed" && msg.params?.threadId === threadA) {
          completedText = msg.params.item?.text ?? null;
        }
        if (msg.method === "turn/completed" && msg.params?.threadId === threadA) {
          resolve();
        }
      });
    });

    await clientA.request("turn/start", {
      threadId: threadA,
      input: [{ type: "text", text: "keep-running slow" }]
    });

    // SessionEnd for workspaceB runs while workspaceA's client still has an active turn.
    const hookResult = run("node", [SESSION_HOOK, "SessionEnd"], {
      cwd: workspaceB,
      env,
      input: JSON.stringify({
        hook_event_name: "SessionEnd",
        cwd: workspaceB
      })
    });
    assert.equal(hookResult.status, 0, hookResult.stderr);

    // Client A must still complete its in-flight turn cleanly.
    await doneA;
    assert.equal(completedText, "reply:keep-running slow");

    await clientA.close();

    // Once the last client leaves, the draining broker exits on its own.
    await waitFor(() => !isProcessAlive(brokerSession.pid), { timeoutMs: 5000 });
  } finally {
    await clientA.close().catch(() => {});
    clearBrokerSession(workspaceA, env);
  }
});

test("SessionEnd interrupts only the ending session's running turn using the saved job details", async () => {
  const workspace = makeTempDir("cxc-ws-end-");
  const binDir = makeTempDir("cxc-bin-");
  installFakeCodex(binDir);
  const env = buildIsolatedEnv(binDir, makeTempDir("cxc-data-"));
  const stateDir = path.join(resolveStateRoot(env), path.basename(resolveStateDir(workspace)));
  const jobs = [
    { id: "ending", status: "running", sessionId: "a" },
    { id: "finished", status: "completed", sessionId: "a", threadId: "old", turnId: "old" },
    { id: "other", status: "running", sessionId: "b", threadId: "other", turnId: "other" }
  ];
  fs.mkdirSync(path.join(stateDir, "jobs"), { recursive: true });
  fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify({ jobs }));
  const turn = { threadId: "active-thread", turnId: "active-turn" };
  fs.writeFileSync(path.join(stateDir, "jobs", "ending.json"), JSON.stringify({ ...jobs[0], ...turn }));

  const other = await CodexAppServerClient.connect(workspace, { env });
  try {
    const hook = run("node", [SESSION_HOOK, "SessionEnd"], {
      cwd: workspace, env, input: JSON.stringify({ cwd: workspace, session_id: "a" })
    });
    assert.equal(hook.status, 0, hook.stderr);
    const fake = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
    assert.deepEqual(fake.lastInterrupt, turn);
    assert.equal(fake.appServerStarts, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8")).jobs, [jobs[2]]);
  } finally {
    await other.close();
  }
});

test("a separate cancel client still reaches the same broker while other clients drain", async () => {
  const workspace = makeTempDir("cxc-ws-cancel-");
  const binDir = makeTempDir("cxc-bin-");
  installFakeCodex(binDir);
  const env = buildIsolatedEnv(binDir, makeTempDir("cxc-data-"));
  const active = await CodexAppServerClient.connect(workspace, { env });
  const session = loadBrokerSession(workspace, env);
  let cancel;
  try {
    const hook = run("node", [SESSION_HOOK, "SessionEnd"], {
      cwd: workspace, env, input: JSON.stringify({ cwd: workspace, session_id: "a" })
    });
    assert.equal(hook.status, 0, hook.stderr);
    assert.equal(loadBrokerSession(workspace, env)?.endpoint, session.endpoint);
    cancel = await CodexAppServerClient.connect(workspace, { env, reuseExistingBroker: true });
    const turn = { threadId: "remaining", turnId: "cancel-me" };
    await cancel.request("turn/interrupt", turn);
    const fake = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
    assert.deepEqual(fake.lastInterrupt, turn);
    assert.equal(fake.appServerStarts, 1);
  } finally {
    await cancel?.close();
    await active.close();
  }
  await waitFor(() => !isProcessAlive(session.pid));
  assert.equal(loadBrokerSession(workspace, env), null);
});

test("an empty search entry or relative Codex home makes broker lookup cwd-dependent", () => {
  const a = makeTempDir();
  const b = makeTempDir();
  const env = { CLAUDE_PLUGIN_DATA: makeTempDir(), PATH: path.dirname(process.execPath) };
  assert.equal(resolveBrokerStateDir(env, a), resolveBrokerStateDir(env, b));
  for (const settings of [{ PATH: path.delimiter + env.PATH }, { CODEX_HOME: ".codex" }]) {
    const local = { ...env, ...settings };
    assert.notEqual(resolveBrokerStateDir(local, a), resolveBrokerStateDir(local, b));
  }
});

test("relative PATH entries select a separate broker for each workspace", async () => {
  const workspaces = [makeTempDir(), makeTempDir()];
  const states = workspaces.map((workspace) => {
    const bin = path.join(workspace, "bin");
    fs.mkdirSync(bin);
    return installConcurrentFakeCodex(bin);
  });
  const env = buildIsolatedEnv("./bin", makeTempDir("cxc-data-"));
  const sessions = [];
  try {
    for (const workspace of workspaces) {
      sessions.push(await ensureBrokerSession(workspace, { env }));
    }
    assert.notEqual(sessions[0].endpoint, sessions[1].endpoint);
    for (const [i, workspace] of workspaces.entries()) {
      assert.equal(loadBrokerSession(workspace, env).endpoint, sessions[i].endpoint);
      assert.equal(JSON.parse(fs.readFileSync(states[i], "utf8")).appServerStarts, 1);
    }
    clearBrokerSession(workspaces[0], env);
    assert.equal(loadBrokerSession(workspaces[1], env).endpoint, sessions[1].endpoint);
  } finally {
    for (const endpoint of new Set(sessions.map((s) => s?.endpoint).filter(Boolean))) {
      await sendBrokerShutdown(endpoint);
    }
  }
});

test("one plugin data root isolates different app-server environments", async () => {
  const binDir = makeTempDir("cxc-bin-");
  installFakeCodex(binDir);
  const workspace = makeTempDir();
  const env = buildIsolatedEnv(binDir, makeTempDir("cxc-data-"), { CODEX_HOME: makeTempDir() });
  const other = { ...env, CODEX_HOME: makeTempDir() };
  const provider = { ...env, CUSTOM_PROVIDER: "alternative" };
  const sessions = [];
  try {
    for (const runtime of [env, other, provider]) {
      sessions.push(await ensureBrokerSession(workspace, { env: runtime }));
    }
    assert.equal(new Set(sessions.map((s) => s.endpoint)).size, 3);
    assert.equal(loadBrokerSession(workspace, { ...env, PWD: makeTempDir(), CODEX_COMPANION_SESSION_ID: "b" }).endpoint, sessions[0].endpoint);
    assert.equal(loadBrokerSession(workspace, other).endpoint, sessions[1].endpoint);
    assert.equal(loadBrokerSession(workspace, provider).endpoint, sessions[2].endpoint);
  } finally {
    for (const endpoint of new Set(sessions.map((s) => s?.endpoint).filter(Boolean))) {
      await sendBrokerShutdown(endpoint);
    }
  }
});

test("SessionEnd cleans up all jobs within one deadline when interrupt replies stall", async () => {
  const workspace = makeTempDir();
  const binDir = makeTempDir("cxc-bin-");
  const statePath = installConcurrentFakeCodex(binDir);
  const env = buildIsolatedEnv(binDir, makeTempDir("cxc-data-"));
  const stateDir = path.join(resolveStateRoot(env), path.basename(resolveStateDir(workspace)));
  fs.mkdirSync(stateDir, { recursive: true });
  const jobs = ["one", "two", "three", "four"].map((id) => ({
    id, status: "running", sessionId: "ending", threadId: "thread-" + id, turnId: id
  }));
  fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify({ jobs }));
  const other = await CodexAppServerClient.connect(workspace, { env });
  try {
    const hook = spawnSync(process.execPath, [SESSION_HOOK, "SessionEnd"], {
      cwd: workspace, env, timeout: 4500, encoding: "utf8",
      input: JSON.stringify({ cwd: workspace, session_id: "ending" })
    });
    assert.equal(hook.status, 0, hook.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8")).jobs, []);
    assert.deepEqual(JSON.parse(fs.readFileSync(statePath, "utf8")).interrupts?.sort(), jobs.map((j) => j.id).sort());
  } finally {
    await other.close();
    const session = loadBrokerSession(workspace, env);
    if (session) await sendBrokerShutdown(session.endpoint);
  }
});

test("broker exits automatically after idle timeout when no clients are connected", async () => {
  const workspace = makeTempDir("cxc-ws-idle-");
  const binDir = makeTempDir("cxc-bin-");
  const pluginDataDir = makeTempDir("cxc-data-");
  installFakeCodex(binDir);
  const env = buildIsolatedEnv(binDir, pluginDataDir, {
    CODEX_COMPANION_BROKER_IDLE_TIMEOUT_MS: "250"
  });

  const session = await ensureBrokerSession(workspace, { env });
  assert.ok(session?.endpoint);
  assert.ok(Number.isFinite(session.pid));

  try {
    await waitFor(() => !isProcessAlive(session.pid), { timeoutMs: 5000 });
    assert.equal(await waitForBrokerEndpoint(session.endpoint, 150), false);
    assert.equal(loadBrokerSession(workspace, env), null);
  } finally {
    teardownBrokerSession(session);
    clearBrokerSession(workspace, env);
  }
});

test("ensureBrokerSession recovers from a stale broker.lock directory", async () => {
  const workspace = makeTempDir("cxc-ws-stale-lock-");
  const binDir = makeTempDir("cxc-bin-");
  const pluginDataDir = makeTempDir("cxc-data-");
  installFakeCodex(binDir);
  const env = buildIsolatedEnv(binDir, pluginDataDir);

  const stateRoot = resolveBrokerStateDir(env);
  const lockDir = path.join(stateRoot, "broker.lock");
  fs.mkdirSync(lockDir, { recursive: true });
  const staleTime = new Date(Date.now() - 60_000);
  fs.utimesSync(lockDir, staleTime, staleTime);

  let session = null;
  try {
    session = await ensureBrokerSession(workspace, { env });
    assert.ok(session?.endpoint, "should recover from stale lock and start broker");
    assert.equal(fs.existsSync(lockDir), false, "lock dir should be released after startup");
  } finally {
    if (session?.endpoint) {
      await sendBrokerShutdown(session.endpoint);
      teardownBrokerSession(session);
      clearBrokerSession(workspace, env);
    }
  }
});
