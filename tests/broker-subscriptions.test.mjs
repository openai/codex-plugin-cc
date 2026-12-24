import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { makeTempDir } from "./helpers.mjs";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const BROKER = path.join(ROOT, "plugins", "codex", "scripts", "app-server-broker.mjs");

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitWithTimeout(promise, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitFor(predicate, { timeoutMs = 10000, intervalMs = 25 } = {}) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (await predicate()) {
      return true;
    }
    await delay(intervalMs);
  }
  return false;
}

function readState(statePath) {
  try {
    return JSON.parse(fs.readFileSync(statePath, "utf8"));
  } catch {
    return null;
  }
}

function startBroker(behavior = "review-ok", extraEnv = {}) {
  const binDir = makeTempDir("codex-broker-bin-");
  installFakeCodex(binDir, behavior);
  const sessionDir = makeTempDir("codex-broker-subscriptions-");
  const cwd = makeTempDir("codex-broker-cwd-");
  const socketPath = path.join(sessionDir, "broker.sock");
  const pidFile = path.join(sessionDir, "broker.pid");
  const statePath = path.join(binDir, "fake-codex-state.json");
  const tempDirs = [binDir, sessionDir, cwd];

  const child = spawn(
    process.execPath,
    [BROKER, "serve", "--endpoint", `unix:${socketPath}`, "--cwd", cwd, "--pid-file", pidFile],
    { env: { ...buildEnv(binDir), ...extraEnv }, stdio: ["ignore", "pipe", "pipe"] }
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((resolve) => {
    child.on("exit", (code, signal) => resolve({ code, signal }));
  });

  async function stop() {
    try {
      if (child.exitCode !== null || child.signalCode !== null) {
        await exited;
        return;
      }
      child.kill("SIGTERM");
      const result = await waitWithTimeout(exited, 5000);
      if (!result) {
        child.kill("SIGKILL");
        await exited;
      }
    } finally {
      for (const tempDir of tempDirs) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }
  }

  return {
    socketPath,
    statePath,
    stderr: () => stderr,
    listening: () => waitFor(() => fs.existsSync(socketPath)),
    stop
  };
}

async function connectClient(socketPath) {
  const socket = await new Promise((resolve, reject) => {
    const candidate = net.createConnection({ path: socketPath });
    candidate.on("connect", () => resolve(candidate));
    candidate.on("error", reject);
  });
  socket.setEncoding("utf8");

  let nextId = 1;
  let buffer = "";
  const pending = new Map();
  const notifications = [];
  const notificationWaiters = new Set();
  const closed = new Promise((resolve) => socket.on("close", resolve));

  function notifyWaiters(message) {
    for (const waiter of [...notificationWaiters]) {
      if (waiter.predicate(message)) {
        waiter.settle(message);
      }
    }
  }

  socket.on("data", (chunk) => {
    buffer += chunk;
    let newlineIndex = buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      newlineIndex = buffer.indexOf("\n");
      if (!line.trim()) {
        continue;
      }
      const message = JSON.parse(line);
      if (message.id !== undefined) {
        const request = pending.get(message.id);
        if (request) {
          pending.delete(message.id);
          if (message.error) {
            request.reject(new Error(message.error.message));
          } else {
            request.resolve(message.result);
          }
        }
        continue;
      }
      notifications.push(message);
      notifyWaiters(message);
    }
  });

  socket.on("error", (error) => {
    for (const request of pending.values()) {
      request.reject(error);
    }
    pending.clear();
  });

  function request(method, params = {}) {
    const id = nextId++;
    const response = new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
    });
    socket.write(`${JSON.stringify({ id, method, params })}\n`);
    return response;
  }

  async function waitForNotification(predicate, timeoutMs = 10000) {
    const existing = notifications.find(predicate);
    if (existing) {
      return existing;
    }
    return new Promise((resolve) => {
      let timer;
      const waiter = {
        predicate,
        settle(message) {
          clearTimeout(timer);
          notificationWaiters.delete(waiter);
          resolve(message);
        }
      };
      timer = setTimeout(() => waiter.settle(null), timeoutMs);
      notificationWaiters.add(waiter);
    });
  }

  await request("initialize", {});
  return {
    request,
    waitForNotification,
    async end() {
      socket.end();
      await closed;
    },
    destroy() {
      socket.destroy();
    }
  };
}

async function waitForUnsubscribes(statePath, expectedThreadIds) {
  const expected = [...expectedThreadIds].sort();
  const found = await waitFor(() => {
    const actual = [...(readState(statePath)?.unsubscribeRequests ?? [])].sort();
    return actual.length === expected.length && actual.every((threadId, index) => threadId === expected[index]);
  });
  assert.equal(found, true, `expected unsubscribe requests for ${expected.join(", ")}`);
}

test("broker unsubscribes a completed task thread when its client closes", async (t) => {
  const broker = startBroker();
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const client = await connectClient(broker.socketPath);
  const started = await client.request("thread/start", { cwd: process.cwd(), ephemeral: true });
  const threadId = started.thread.id;
  await client.request("turn/start", {
    threadId,
    input: [{ type: "text", text: "test normal completion" }]
  });
  const completed = await client.waitForNotification(
    (message) => message.method === "turn/completed" && message.params?.threadId === threadId
  );
  assert.ok(completed, "task never completed");

  await client.end();
  await waitForUnsubscribes(broker.statePath, [threadId]);
  assert.deepEqual(readState(broker.statePath).subscriptions, []);
});

test("broker keeps a resumed thread subscribed until its final client closes", async (t) => {
  const broker = startBroker();
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const firstClient = await connectClient(broker.socketPath);
  const threadId = (await firstClient.request("thread/start", { cwd: process.cwd(), ephemeral: false })).thread.id;
  const secondClient = await connectClient(broker.socketPath);
  await secondClient.request("thread/resume", { threadId });

  await firstClient.end();
  await delay(250);
  assert.deepEqual(readState(broker.statePath).unsubscribeRequests, []);

  await secondClient.end();
  await waitForUnsubscribes(broker.statePath, [threadId]);
});

test("broker serializes a resume behind an in-flight unsubscribe", async (t) => {
  const broker = startBroker("unsubscribe-delayed");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const firstClient = await connectClient(broker.socketPath);
  const threadId = (await firstClient.request("thread/start", { cwd: process.cwd(), ephemeral: false })).thread.id;
  await firstClient.end();
  const unsubscribeStarted = await waitFor(() =>
    readState(broker.statePath)?.unsubscribeRequests?.includes(threadId)
  );
  assert.equal(unsubscribeStarted, true, "unsubscribe request was not observed");

  const secondClient = await connectClient(broker.socketPath);
  await secondClient.request("thread/resume", { threadId });
  assert.deepEqual(readState(broker.statePath).requestOrder, ["unsubscribe:response", "thread/resume"]);
  assert.deepEqual(readState(broker.statePath).subscriptions, [threadId]);

  await secondClient.end();
  await waitForUnsubscribes(broker.statePath, [threadId, threadId]);
  assert.deepEqual(readState(broker.statePath).subscriptions, []);
});

test("broker cancels a retry when a client reacquires the thread", async (t) => {
  const broker = startBroker("unsubscribe-fails-once");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const firstClient = await connectClient(broker.socketPath);
  const threadId = (await firstClient.request("thread/start", { cwd: process.cwd(), ephemeral: false })).thread.id;
  await firstClient.end();
  const firstAttemptObserved = await waitFor(
    () => readState(broker.statePath)?.unsubscribeRequests?.length === 1
  );
  assert.equal(firstAttemptObserved, true, "initial unsubscribe request was not observed");

  const secondClient = await connectClient(broker.socketPath);
  await secondClient.request("thread/resume", { threadId });
  await delay(3000);
  assert.deepEqual(readState(broker.statePath).subscriptions, [threadId]);

  await secondClient.end();
  const unsubscribed = await waitFor(() => readState(broker.statePath)?.subscriptions?.length === 0);
  assert.equal(unsubscribed, true, "reacquired thread was not unsubscribed after its final owner closed");
  assert.equal(readState(broker.statePath).unsubscribeRequests.at(-1), threadId);
});

test("broker unsubscribes source and detached review threads", async (t) => {
  const broker = startBroker();
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const client = await connectClient(broker.socketPath);
  const sourceThreadId = (await client.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  const review = await client.request("review/start", {
    threadId: sourceThreadId,
    delivery: "detached",
    target: { type: "uncommittedChanges" }
  });
  assert.notEqual(review.reviewThreadId, sourceThreadId);
  const completed = await client.waitForNotification(
    (message) => message.method === "turn/completed" && message.params?.threadId === review.reviewThreadId
  );
  assert.ok(completed, "review never completed");

  await client.end();
  await waitForUnsubscribes(broker.statePath, [sourceThreadId, review.reviewThreadId]);
});

test("broker unsubscribes a forked thread when its client closes", async (t) => {
  const broker = startBroker();
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const client = await connectClient(broker.socketPath);
  const sourceThreadId = (await client.request("thread/start", { cwd: process.cwd(), ephemeral: false })).thread.id;
  const forkThreadId = (await client.request("thread/fork", { threadId: sourceThreadId, ephemeral: true })).thread.id;

  await client.end();
  await waitForUnsubscribes(broker.statePath, [sourceThreadId, forkThreadId]);
});

test("broker unsubscribes when a client disconnects during an active turn", async (t) => {
  const broker = startBroker("slow-task");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const client = await connectClient(broker.socketPath);
  const threadId = (await client.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  await client.request("turn/start", {
    threadId,
    input: [{ type: "text", text: "disconnect this client" }]
  });
  client.destroy();

  await waitForUnsubscribes(broker.statePath, [threadId]);
});

test("broker unsubscribes auto-subscribed subagent threads", async (t) => {
  const broker = startBroker("with-subagent");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const client = await connectClient(broker.socketPath);
  const threadId = (await client.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  await client.request("turn/start", {
    threadId,
    input: [{ type: "text", text: "delegate this task" }]
  });
  const completed = await client.waitForNotification(
    (message) => message.method === "turn/completed" && message.params?.threadId === threadId
  );
  assert.ok(completed, "task never completed");

  const subagentThread = readState(broker.statePath).threads.find((thread) => thread.name === "design-challenger");
  assert.ok(subagentThread, "subagent thread was not created");

  await client.end();
  await waitForUnsubscribes(broker.statePath, [threadId, subagentThread.id]);
  assert.deepEqual(readState(broker.statePath).subscriptions, []);
});

test("broker tracks subagent subscriptions from collaboration items", async (t) => {
  const broker = startBroker("with-receiver-only-subagent");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const client = await connectClient(broker.socketPath);
  const threadId = (await client.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  await client.request("turn/start", {
    threadId,
    input: [{ type: "text", text: "delegate without a thread-started notification" }]
  });
  const completed = await client.waitForNotification(
    (message) => message.method === "turn/completed" && message.params?.threadId === threadId
  );
  assert.ok(completed, "task never completed");

  const subagentThread = readState(broker.statePath).threads.find((thread) => thread.name === "design-challenger");
  assert.ok(subagentThread, "subagent thread was not created");

  await client.end();
  await waitForUnsubscribes(broker.statePath, [threadId, subagentThread.id]);
  assert.deepEqual(readState(broker.statePath).subscriptions, []);
});

test("broker unsubscribes a child thread created after its client disconnects", async (t) => {
  const broker = startBroker("with-delayed-subagent");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const client = await connectClient(broker.socketPath);
  const threadId = (await client.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  await client.request("turn/start", {
    threadId,
    input: [{ type: "text", text: "disconnect before delegation" }]
  });
  client.destroy();

  const childCreated = await waitFor(() =>
    readState(broker.statePath)?.threads.some((thread) => thread.name === "delayed-design-challenger")
  );
  assert.equal(childCreated, true, "delayed child thread was not created");
  const childThread = readState(broker.statePath).threads.find(
    (thread) => thread.name === "delayed-design-challenger"
  );

  await waitForUnsubscribes(broker.statePath, [threadId, childThread.id]);
  assert.deepEqual(readState(broker.statePath).subscriptions, []);
});

test("broker does not assign a delayed child thread to an unrelated active client", async (t) => {
  const broker = startBroker("with-delayed-subagent");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const firstClient = await connectClient(broker.socketPath);
  const firstThreadId = (
    await firstClient.request("thread/start", { cwd: process.cwd(), ephemeral: true })
  ).thread.id;
  await firstClient.request("turn/start", {
    threadId: firstThreadId,
    input: [{ type: "text", text: "create a delayed child" }]
  });
  firstClient.destroy();

  const secondClient = await connectClient(broker.socketPath);
  const secondThreadId = (
    await secondClient.request("thread/start", { cwd: process.cwd(), ephemeral: true })
  ).thread.id;
  await secondClient.request("turn/start", {
    threadId: secondThreadId,
    input: [{ type: "text", text: "remain active while the first child arrives" }]
  });

  const childrenCreated = await waitFor(
    () => readState(broker.statePath)?.threads.filter((thread) => thread.parentThreadId).length === 2
  );
  assert.equal(childrenCreated, true, "delayed child threads were not created");

  const state = readState(broker.statePath);
  const firstChild = state.threads.find((thread) => thread.parentThreadId === firstThreadId);
  const secondChild = state.threads.find((thread) => thread.parentThreadId === secondThreadId);
  assert.ok(firstChild, "the first client's child thread was not recorded");
  assert.ok(secondChild, "the second client's child thread was not recorded");

  const firstReleased = await waitFor(() => {
    const requests = readState(broker.statePath)?.unsubscribeRequests ?? [];
    return requests.includes(firstThreadId) && requests.includes(firstChild.id);
  });
  assert.equal(firstReleased, true, "the disconnected client's subscriptions were not released");
  const requestsBeforeSecondClientCloses = readState(broker.statePath).unsubscribeRequests;
  assert.equal(requestsBeforeSecondClientCloses.includes(secondThreadId), false);
  assert.equal(requestsBeforeSecondClientCloses.includes(secondChild.id), false);

  await secondClient.end();
  await waitForUnsubscribes(broker.statePath, [firstThreadId, firstChild.id, secondThreadId, secondChild.id]);
  assert.deepEqual(readState(broker.statePath).subscriptions, []);
});

test("broker serializes subscription requests from one downstream client", async (t) => {
  const broker = startBroker("overlapping-resume");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const firstClient = await connectClient(broker.socketPath);
  const threadId = (await firstClient.request("thread/start", { cwd: process.cwd(), ephemeral: false })).thread.id;
  const secondClient = await connectClient(broker.socketPath);
  const results = await Promise.allSettled([
    secondClient.request("thread/resume", { threadId, persistFullHistory: true }),
    secondClient.request("thread/resume", { threadId })
  ]);
  assert.equal(results[0].status, "rejected");
  assert.match(results[0].reason.message, /forced delayed resume failure/);
  assert.equal(results[1].status, "fulfilled");

  await firstClient.end();
  await delay(250);
  assert.deepEqual(readState(broker.statePath).unsubscribeRequests, []);
  assert.deepEqual(readState(broker.statePath).subscriptions, [threadId]);

  await secondClient.end();
  await waitForUnsubscribes(broker.statePath, [threadId]);
});

test("broker replies to a failed resume even when the upstream unsubscribe hangs", async (t) => {
  const broker = startBroker("resume-fails-unsubscribe-hangs");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  // Nobody owns this thread, so the failed provisional claim releases it upstream.
  const threadId = "thr_unowned";
  const firstClient = await connectClient(broker.socketPath);
  const failedResume = await waitWithTimeout(
    firstClient.request("thread/resume", { threadId, persistFullHistory: true }).then(
      () => ({ status: "fulfilled" }),
      (error) => ({ status: "rejected", error })
    ),
    2000
  );
  assert.notEqual(failedResume, null, "failed resume did not receive a response");
  assert.equal(failedResume.status, "rejected");
  assert.match(failedResume.error.message, /forced resume failure/);

  const secondClient = await connectClient(broker.socketPath);
  const secondStarted = await waitWithTimeout(
    secondClient.request("thread/start", { cwd: process.cwd(), ephemeral: false }),
    2000
  );
  assert.notEqual(secondStarted, null, "broker remained busy after the failed resume");

  const unsubscribeStarted = await waitFor(() =>
    readState(broker.statePath)?.unsubscribeRequests?.includes(threadId)
  );
  assert.equal(unsubscribeStarted, true, "the released thread was not unsubscribed upstream");
  await secondClient.end();
  await firstClient.end();
});

test("broker keeps shared upstream subscriptions when one client explicitly unsubscribes", async (t) => {
  const broker = startBroker();
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const firstClient = await connectClient(broker.socketPath);
  const threadId = (await firstClient.request("thread/start", { cwd: process.cwd(), ephemeral: false })).thread.id;
  const secondClient = await connectClient(broker.socketPath);
  await secondClient.request("thread/resume", { threadId });

  assert.deepEqual(await firstClient.request("thread/unsubscribe", { threadId }), { status: "unsubscribed" });
  assert.deepEqual(readState(broker.statePath).unsubscribeRequests, []);
  assert.deepEqual(readState(broker.statePath).subscriptions, [threadId]);

  const thirdClient = await connectClient(broker.socketPath);
  assert.deepEqual(await thirdClient.request("thread/unsubscribe", { threadId }), { status: "notSubscribed" });
  assert.deepEqual(readState(broker.statePath).unsubscribeRequests, []);

  await firstClient.end();
  await thirdClient.end();
  await secondClient.end();
  await waitForUnsubscribes(broker.statePath, [threadId]);
  assert.deepEqual(readState(broker.statePath).subscriptions, []);
});

test("broker does not reclaim ownership from notifications during explicit unsubscribe", async (t) => {
  const broker = startBroker("unsubscribe-notifies");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const client = await connectClient(broker.socketPath);
  const threadId = (await client.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  assert.deepEqual(await client.request("thread/unsubscribe", { threadId }), { status: "unsubscribed" });
  await client.end();
  await delay(250);

  assert.deepEqual(readState(broker.statePath).unsubscribeRequests, [threadId]);
  assert.deepEqual(readState(broker.statePath).subscriptions, []);
});

test("broker logs upstream unsubscribe failures", async (t) => {
  const broker = startBroker("unsubscribe-fails");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const client = await connectClient(broker.socketPath);
  const threadId = (await client.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  await client.end();

  const requestObserved = await waitFor(() => readState(broker.statePath)?.unsubscribeRequests?.includes(threadId));
  assert.equal(requestObserved, true, "unsubscribe request was not observed");
  const warningObserved = await waitFor(
    () => broker.stderr().includes(`Failed to unsubscribe Codex thread ${threadId}: thread unsubscribe failed`)
  );
  assert.equal(warningObserved, true, "unsubscribe failure was not logged");
  const retryBoundReached = await waitFor(
    () => readState(broker.statePath)?.unsubscribeRequests?.length === 4,
    { timeoutMs: 6000 }
  );
  assert.equal(retryBoundReached, true, "unsubscribe retries did not reach the expected bound");
  await delay(500);
  assert.equal(readState(broker.statePath).unsubscribeRequests.length, 4);
  assert.deepEqual(readState(broker.statePath).subscriptions, [threadId]);
});

test("broker retries a transient upstream unsubscribe failure", async (t) => {
  const broker = startBroker("unsubscribe-fails-once");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const client = await connectClient(broker.socketPath);
  const threadId = (await client.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  await client.end();

  const retried = await waitFor(() => {
    const state = readState(broker.statePath);
    return state?.unsubscribeRequests?.length === 2 && state.subscriptions.length === 0;
  });
  assert.equal(retried, true, "the failed unsubscribe was not retried");
  assert.deepEqual(readState(broker.statePath).unsubscribeRequests, [threadId, threadId]);
  assert.match(broker.stderr(), new RegExp(`Failed to unsubscribe Codex thread ${threadId}`));
});

test("broker fails a resume when an in-flight unsubscribe outlives the bounded wait", async (t) => {
  const broker = startBroker("resume-fails-unsubscribe-hangs");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const firstClient = await connectClient(broker.socketPath);
  const threadId = (await firstClient.request("thread/start", { cwd: process.cwd(), ephemeral: false })).thread.id;
  await firstClient.end();
  const unsubscribeStarted = await waitFor(() =>
    readState(broker.statePath)?.unsubscribeRequests?.includes(threadId)
  );
  assert.equal(unsubscribeStarted, true, "unsubscribe request was not observed");

  const secondClient = await connectClient(broker.socketPath);
  const startedAt = Date.now();
  const resumed = await waitWithTimeout(
    secondClient.request("thread/resume", { threadId }).then(
      () => ({ status: "fulfilled" }),
      (error) => ({ status: "rejected", error })
    ),
    8000
  );
  assert.notEqual(resumed, null, "resume never settled while the upstream unsubscribe hung");
  assert.equal(resumed.status, "rejected");
  assert.match(resumed.error.message, /still being released upstream/);
  assert.ok(Date.now() - startedAt >= 4000, "resume did not wait for the in-flight unsubscribe");
  // The resume was never sent upstream, so the fake still lists only the original subscription.
  assert.deepEqual(readState(broker.statePath).subscriptions, [threadId]);

  const thirdClient = await connectClient(broker.socketPath);
  const thirdStarted = await waitWithTimeout(
    thirdClient.request("thread/start", { cwd: process.cwd(), ephemeral: false }),
    2000
  );
  assert.notEqual(thirdStarted, null, "broker remained busy after the bounded wait");
  await thirdClient.end();
  await secondClient.end();
});

test("broker keeps rejecting claims until a hung unsubscribe settles", async (t) => {
  const broker = startBroker("resume-fails-unsubscribe-hangs");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const firstClient = await connectClient(broker.socketPath);
  const threadId = (await firstClient.request("thread/start", { cwd: process.cwd(), ephemeral: false })).thread.id;
  await firstClient.end();
  const unsubscribeStarted = await waitFor(() =>
    readState(broker.statePath)?.unsubscribeRequests?.includes(threadId)
  );
  assert.equal(unsubscribeStarted, true, "unsubscribe request was not observed");

  const attempt = async () => {
    const client = await connectClient(broker.socketPath);
    const outcome = await waitWithTimeout(
      client.request("thread/resume", { threadId }).then(
        () => ({ status: "fulfilled" }),
        (error) => ({ status: "rejected", error })
      ),
      8000
    );
    await client.end();
    return outcome;
  };

  // The first claim times out on the hung unsubscribe. Its release installs a
  // follow-up cleanup that must stay pending; a retry must still be rejected.
  const first = await attempt();
  assert.equal(first?.status, "rejected");
  assert.match(first.error.message, /still being released upstream/);
  const retry = await attempt();
  assert.equal(retry?.status, "rejected", "a retry slipped past the still-outstanding unsubscribe");
  assert.match(retry.error.message, /still being released upstream/);
  assert.deepEqual(readState(broker.statePath).requestOrder, []);
  assert.deepEqual(readState(broker.statePath).subscriptions, [threadId]);
});

test("broker rejects an explicit unsubscribe that would queue behind a hung cleanup", async (t) => {
  const broker = startBroker("resume-fails-unsubscribe-hangs");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const firstClient = await connectClient(broker.socketPath);
  const threadId = (await firstClient.request("thread/start", { cwd: process.cwd(), ephemeral: false })).thread.id;
  await firstClient.end();
  const unsubscribeStarted = await waitFor(() =>
    readState(broker.statePath)?.unsubscribeRequests?.includes(threadId)
  );
  assert.equal(unsubscribeStarted, true, "unsubscribe request was not observed");

  const secondClient = await connectClient(broker.socketPath);
  const explicit = await waitWithTimeout(
    secondClient.request("thread/unsubscribe", { threadId }).then(
      () => ({ status: "fulfilled" }),
      (error) => ({ status: "rejected", error })
    ),
    8000
  );
  assert.notEqual(explicit, null, "explicit unsubscribe never settled behind the hung cleanup");
  assert.equal(explicit.status, "rejected");
  assert.match(explicit.error.message, /still being released upstream/);

  const thirdClient = await connectClient(broker.socketPath);
  const thirdStarted = await waitWithTimeout(
    thirdClient.request("thread/start", { cwd: process.cwd(), ephemeral: false }),
    2000
  );
  assert.notEqual(thirdStarted, null, "broker remained busy after the rejected explicit unsubscribe");
  // Only the original hung request reached upstream; nothing else was queued.
  assert.deepEqual(readState(broker.statePath).unsubscribeRequests, [threadId]);
  await thirdClient.end();
  await secondClient.end();
});

test("broker rolls back child threads inherited through a failed provisional claim", async (t) => {
  const broker = startBroker("with-delayed-subagent");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const firstClient = await connectClient(broker.socketPath);
  const threadId = (await firstClient.request("thread/start", { cwd: process.cwd(), ephemeral: false })).thread.id;
  await firstClient.request("turn/start", {
    threadId,
    input: [{ type: "text", text: "spawn a child while another client is resuming" }]
  });
  firstClient.destroy();
  await waitForUnsubscribes(broker.statePath, [threadId]);

  // The resume fails after 250 ms; the delayed child arrives at 100 ms while the
  // claim is still open, so the claiming socket inherits it.
  const secondClient = await connectClient(broker.socketPath);
  await assert.rejects(
    secondClient.request("thread/resume", { threadId, persistFullHistory: true }),
    /forced resume failure after child arrival/
  );
  const childThread = readState(broker.statePath).threads.find(
    (thread) => thread.name === "delayed-design-challenger"
  );
  assert.ok(childThread, "delayed child thread was not created");
  const grandchildCreated = await waitFor(() =>
    readState(broker.statePath)?.threads.some((thread) => thread.name === "delayed-design-grandchild")
  );
  assert.equal(grandchildCreated, true, "delayed grandchild thread was not created");
  const grandchildThread = readState(broker.statePath).threads.find(
    (thread) => thread.name === "delayed-design-grandchild"
  );

  // The parent, the inherited child, and the nested grandchild are all released
  // while the client stays connected.
  await waitForUnsubscribes(broker.statePath, [threadId, threadId, childThread.id, grandchildThread.id]);
  assert.deepEqual(readState(broker.statePath).subscriptions, []);
  await secondClient.end();
});

test("broker retries cleanup when a client disconnects during a failing explicit unsubscribe", async (t) => {
  const broker = startBroker("unsubscribe-fails-once-delayed");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const client = await connectClient(broker.socketPath);
  const threadId = (await client.request("thread/start", { cwd: process.cwd(), ephemeral: false })).thread.id;
  // Send the explicit unsubscribe and drop the socket before the upstream reply.
  void client.request("thread/unsubscribe", { threadId }).catch(() => {});
  await waitFor(() => readState(broker.statePath)?.unsubscribeRequests?.length === 1);
  client.destroy();

  // The first attempt fails 300 ms later, after the requester is gone; the broker must retry on its own.
  await waitForUnsubscribes(broker.statePath, [threadId, threadId]);
  assert.deepEqual(readState(broker.statePath).subscriptions, []);
});

test("broker interrupts an active turn before unsubscribing when its owner disconnects", async (t) => {
  const broker = startBroker("interruptible-slow-task");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const client = await connectClient(broker.socketPath);
  const threadId = (await client.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  const started = await client.request("turn/start", {
    threadId,
    input: [{ type: "text", text: "abandon this turn" }]
  });
  const turnId = started.turn.id;
  client.destroy();

  await waitForUnsubscribes(broker.statePath, [threadId]);
  const state = readState(broker.statePath);
  assert.deepEqual(state.lastInterrupt, { threadId, turnId });
  const order = state.requestOrder ?? [];
  const interruptIndex = order.indexOf(`interrupt:${turnId}`);
  assert.ok(
    interruptIndex !== -1 && interruptIndex < order.indexOf(`unsubscribe:${threadId}`),
    `expected interrupt before unsubscribe, got ${JSON.stringify(order)}`
  );
});

test("broker does not interrupt a turn that already completed", async (t) => {
  const broker = startBroker("review-ok");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const client = await connectClient(broker.socketPath);
  const threadId = (await client.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  await client.request("turn/start", { threadId, input: [{ type: "text", text: "finish normally" }] });
  assert.ok(await client.waitForNotification((message) => message.method === "turn/completed"));
  await client.end();

  await waitForUnsubscribes(broker.statePath, [threadId]);
  assert.equal(readState(broker.statePath).lastInterrupt, null);
});

test("broker interrupts before unsubscribing when the owner disconnects while its start is pending", async (t) => {
  const broker = startBroker("start-delayed-interruptible");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const client = await connectClient(broker.socketPath);
  const threadId = (await client.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  void client.request("turn/start", { threadId, input: [{ type: "text", text: "leave before the response" }] }).catch(() => {});
  assert.ok(await client.waitForNotification((message) => message.method === "turn/started"));
  client.destroy();

  await waitForUnsubscribes(broker.statePath, [threadId]);
  const state = readState(broker.statePath);
  assert.equal(state.lastInterrupt?.threadId, threadId);
  const order = state.requestOrder ?? [];
  const interruptIndex = order.indexOf(`interrupt:${state.lastInterrupt.turnId}`);
  assert.ok(
    interruptIndex !== -1 && interruptIndex < order.indexOf(`unsubscribe:${threadId}`),
    `expected interrupt before unsubscribe, got ${JSON.stringify(order)}`
  );
});

test("broker stops blocking other clients when an abandoned start never answers", async (t) => {
  const broker = startBroker("start-hangs", { CODEX_BROKER_PENDING_START_WAIT_MS: "800" });
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const owner = await connectClient(broker.socketPath);
  const threadId = (await owner.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  void owner.request("turn/start", { threadId, input: [{ type: "text", text: "never answered" }] }).catch(() => {});
  await delay(200);
  owner.destroy();

  const other = await connectClient(broker.socketPath);
  t.after(() => other.end().catch(() => {}));
  await assert.rejects(other.request("thread/start", { cwd: process.cwd(), ephemeral: true }), /busy/i);
  const recovered = await waitFor(async () => {
    try {
      await other.request("thread/start", { cwd: process.cwd(), ephemeral: true });
      return true;
    } catch {
      return false;
    }
  }, { timeoutMs: 5000, intervalMs: 200 });
  assert.equal(recovered, true, "broker stayed busy after the abandoned start");
  await waitForUnsubscribes(broker.statePath, [threadId]);
});

test("broker releases the thread when its owner left after turn/started and the start never answers", async (t) => {
  const broker = startBroker("start-hangs-after-started", { CODEX_BROKER_PENDING_START_WAIT_MS: "800" });
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const client = await connectClient(broker.socketPath);
  const threadId = (await client.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  void client.request("turn/start", { threadId, input: [{ type: "text", text: "started, never answered" }] }).catch(() => {});
  assert.ok(await client.waitForNotification((message) => message.method === "turn/started"));
  client.destroy();

  await waitForUnsubscribes(broker.statePath, [threadId]);
});

test("broker forwards an interrupt for a pending turn from the same client", async (t) => {
  const broker = startBroker("start-hangs-after-started");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const client = await connectClient(broker.socketPath);
  t.after(() => client.end().catch(() => {}));
  const threadId = (await client.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  void client.request("turn/start", { threadId, input: [{ type: "text", text: "hang" }] }).catch(() => {});
  const started = await client.waitForNotification((message) => message.method === "turn/started");
  assert.ok(started);

  const result = await waitWithTimeout(
    client.request("turn/interrupt", { threadId, turnId: started.params.turn.id }),
    3000
  );
  assert.deepEqual(result, {}, "interrupt was queued behind the pending start");
  assert.deepEqual(readState(broker.statePath).lastInterrupt, { threadId, turnId: started.params.turn.id });
});

test("broker forwards an interrupt for a pending turn from another client", async (t) => {
  const broker = startBroker("start-hangs-after-started");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const owner = await connectClient(broker.socketPath);
  t.after(() => owner.end().catch(() => {}));
  const threadId = (await owner.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  void owner.request("turn/start", { threadId, input: [{ type: "text", text: "hang" }] }).catch(() => {});
  const started = await owner.waitForNotification((message) => message.method === "turn/started");
  assert.ok(started);

  const other = await connectClient(broker.socketPath);
  t.after(() => other.end().catch(() => {}));
  assert.deepEqual(await other.request("turn/interrupt", { threadId, turnId: started.params.turn.id }), {});
  await assert.rejects(other.request("thread/start", { cwd: process.cwd(), ephemeral: true }), /busy/i);
});

test("broker does not attribute a late turn/started from an abandoned start to a newer start", async (t) => {
  const broker = startBroker("start-hangs-late-started", { CODEX_BROKER_PENDING_START_WAIT_MS: "300" });
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const first = await connectClient(broker.socketPath);
  const firstThreadId = (await first.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  void first.request("turn/start", { threadId: firstThreadId, input: [{ type: "text", text: "abandon" }] }).catch(() => {});
  await delay(100);
  first.destroy();
  await delay(500);

  const second = await connectClient(broker.socketPath);
  const secondThreadId = (await second.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  void second.request("turn/start", { threadId: secondThreadId, input: [{ type: "text", text: "newer" }] }).catch(() => {});
  // The first start's turn/started arrives now, while the second start is pending.
  await delay(1500);
  second.destroy();

  await waitForUnsubscribes(broker.statePath, [firstThreadId, secondThreadId]);
  // Cleanup waits PENDING_START_WAIT_MS before interrupting; leave time for a wrong interrupt to land.
  await delay(1000);
  const order = readState(broker.statePath).requestOrder ?? [];
  assert.equal(
    order.filter((entry) => entry.startsWith("interrupt:")).length,
    0,
    `the newer start's cleanup interrupted another start's turn: ${JSON.stringify(order)}`
  );
});

test("broker does not attribute a late turn/started to a retried start on the same thread", async (t) => {
  const broker = startBroker("start-hangs-late-started", { CODEX_BROKER_PENDING_START_WAIT_MS: "300" });
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const first = await connectClient(broker.socketPath);
  const threadId = (await first.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  void first.request("turn/start", { threadId, input: [{ type: "text", text: "abandon" }] }).catch(() => {});
  await delay(100);
  first.destroy();
  await delay(500);

  const second = await connectClient(broker.socketPath);
  await second.request("thread/resume", { threadId: threadId });
  void second.request("turn/start", { threadId, input: [{ type: "text", text: "retry on the same thread" }] }).catch(() => {});
  // The abandoned start's turn/started arrives on the same thread while the retry is pending.
  await delay(1500);
  second.destroy();

  await waitForUnsubscribes(broker.statePath, [threadId]);
  // Cleanup waits PENDING_START_WAIT_MS before interrupting; leave time for a wrong interrupt to land.
  await delay(1000);
  const order = readState(broker.statePath).requestOrder ?? [];
  assert.equal(
    order.filter((entry) => entry.startsWith("interrupt:")).length,
    0,
    `the retry's cleanup interrupted the abandoned start's turn: ${JSON.stringify(order)}`
  );
});

test("broker does not mark a stream active when its turn completed before the start response", async (t) => {
  const broker = startBroker("start-delayed-interruptible");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const owner = await connectClient(broker.socketPath);
  t.after(() => owner.end().catch(() => {}));
  const threadId = (await owner.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  const startResponse = owner.request("turn/start", { threadId, input: [{ type: "text", text: "interrupt early" }] });
  const started = await owner.waitForNotification((message) => message.method === "turn/started");
  assert.ok(started);
  await owner.request("turn/interrupt", { threadId, turnId: started.params.turn.id });
  assert.ok(await owner.waitForNotification((message) => message.method === "turn/completed"));
  await startResponse;

  const other = await connectClient(broker.socketPath);
  t.after(() => other.end().catch(() => {}));
  const result = await other.request("thread/start", { cwd: process.cwd(), ephemeral: true });
  assert.ok(result?.thread?.id, "broker stayed busy after the turn had already completed");
});

test("broker keeps the active stream when an abandoned turn on the same thread completes late", async (t) => {
  const broker = startBroker("start-hangs-late-completed", { CODEX_BROKER_PENDING_START_WAIT_MS: "300" });
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const first = await connectClient(broker.socketPath);
  const threadId = (await first.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  void first.request("turn/start", { threadId, input: [{ type: "text", text: "abandon" }] }).catch(() => {});
  await delay(100);
  first.destroy();
  await delay(500);

  const second = await connectClient(broker.socketPath);
  t.after(() => second.end().catch(() => {}));
  await second.request("thread/resume", { threadId: threadId });
  await second.request("turn/start", { threadId, input: [{ type: "text", text: "keep running" }] });
  // The abandoned turn's completion arrives on the same thread while the second turn is active.
  assert.ok(await second.waitForNotification((message) => message.method === "turn/completed", 4000));

  const other = await connectClient(broker.socketPath);
  t.after(() => other.end().catch(() => {}));
  await assert.rejects(
    other.request("thread/start", { cwd: process.cwd(), ephemeral: true }),
    /busy/i,
    "a late completion from another turn ended the active stream"
  );
});

test("broker does not interrupt a turn again after it was interrupted during its start", async (t) => {
  const broker = startBroker("start-delayed-interruptible");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const owner = await connectClient(broker.socketPath);
  const threadId = (await owner.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  void owner.request("turn/start", { threadId, input: [{ type: "text", text: "interrupt then leave" }] }).catch(() => {});
  const started = await owner.waitForNotification((message) => message.method === "turn/started");
  assert.ok(started);
  await owner.request("turn/interrupt", { threadId, turnId: started.params.turn.id });
  assert.ok(await owner.waitForNotification((message) => message.method === "turn/completed"));
  owner.destroy();

  await waitForUnsubscribes(broker.statePath, [threadId]);
  await delay(300);
  const order = readState(broker.statePath).requestOrder ?? [];
  assert.equal(
    order.filter((entry) => entry === `interrupt:${started.params.turn.id}`).length,
    1,
    `expected exactly one interrupt, got ${JSON.stringify(order)}`
  );
});

test("broker does not stay busy when a review completes before its start response", async (t) => {
  const broker = startBroker("review-completes-before-response");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const owner = await connectClient(broker.socketPath);
  t.after(() => owner.end().catch(() => {}));
  const threadId = (await owner.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  const result = await owner.request("review/start", { threadId, delivery: "detached", target: { type: "uncommittedChanges" } });
  assert.ok(result?.reviewThreadId);

  const other = await connectClient(broker.socketPath);
  t.after(() => other.end().catch(() => {}));
  const started = await other.request("thread/start", { cwd: process.cwd(), ephemeral: true });
  assert.ok(started?.thread?.id, "broker stayed busy after the review had already completed");
});

test("broker does not interrupt a steered turn from a late abandoned response after the retry took it over", async (t) => {
  const broker = startBroker("steer-late-a-first", { CODEX_BROKER_PENDING_START_WAIT_MS: "300" });
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const first = await connectClient(broker.socketPath);
  const threadId = (await first.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  void first.request("turn/start", { threadId, input: [{ type: "text", text: "abandon" }] }).catch(() => {});
  const started = await first.waitForNotification((message) => message.method === "turn/started");
  assert.ok(started);
  first.destroy();
  await delay(600);

  const second = await connectClient(broker.socketPath);
  t.after(() => second.end().catch(() => {}));
  await second.request("thread/resume", { threadId: threadId });
  const retry = second.request("turn/start", { threadId, input: [{ type: "text", text: "steer" }] });
  // The abandoned start's response returns the same turn id while the retry owns or awaits it.
  const result = await waitWithTimeout(retry, 4000);
  assert.equal(result.turn.id, started.params.turn.id);
  // Let the abandoned response land (the fixture answers it 1.2-1.5s after the first start) and any
  // wrong interrupt reach the app-server.
  await delay(1500);

  const order = readState(broker.statePath).requestOrder ?? [];
  assert.equal(
    order.filter((entry) => entry.startsWith("interrupt:")).length,
    0,
    `a late abandoned response interrupted the steered turn: ${JSON.stringify(order)}`
  );
  const other = await connectClient(broker.socketPath);
  t.after(() => other.end().catch(() => {}));
  await assert.rejects(other.request("thread/start", { cwd: process.cwd(), ephemeral: true }), /busy/i);
});

test("broker does not interrupt a steered turn from a late abandoned response while a retry on its thread is pending", async (t) => {
  const broker = startBroker("steer-late-b-pending", { CODEX_BROKER_PENDING_START_WAIT_MS: "300" });
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const first = await connectClient(broker.socketPath);
  const threadId = (await first.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  void first.request("turn/start", { threadId, input: [{ type: "text", text: "abandon" }] }).catch(() => {});
  const started = await first.waitForNotification((message) => message.method === "turn/started");
  assert.ok(started);
  first.destroy();
  await delay(600);

  const second = await connectClient(broker.socketPath);
  t.after(() => second.end().catch(() => {}));
  await second.request("thread/resume", { threadId: threadId });
  const retry = second.request("turn/start", { threadId, input: [{ type: "text", text: "steer" }] });
  // The abandoned start's response returns the same turn id while the retry owns or awaits it.
  const result = await waitWithTimeout(retry, 4000);
  assert.equal(result.turn.id, started.params.turn.id);
  // Let the abandoned response land (the fixture answers it 1.2-1.5s after the first start) and any
  // wrong interrupt reach the app-server.
  await delay(1500);

  const order = readState(broker.statePath).requestOrder ?? [];
  assert.equal(
    order.filter((entry) => entry.startsWith("interrupt:")).length,
    0,
    `a late abandoned response interrupted the steered turn: ${JSON.stringify(order)}`
  );
  const other = await connectClient(broker.socketPath);
  t.after(() => other.end().catch(() => {}));
  await assert.rejects(other.request("thread/start", { cwd: process.cwd(), ephemeral: true }), /busy/i);
});

test("broker keeps untargeted interrupts from other clients busy while a start is pending", async (t) => {
  const broker = startBroker("start-hangs-after-started");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const owner = await connectClient(broker.socketPath);
  t.after(() => owner.end().catch(() => {}));
  const threadId = (await owner.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  void owner.request("turn/start", { threadId, input: [{ type: "text", text: "hang" }] }).catch(() => {});
  assert.ok(await owner.waitForNotification((message) => message.method === "turn/started"));

  const other = await connectClient(broker.socketPath);
  t.after(() => other.end().catch(() => {}));
  await assert.rejects(other.request("turn/interrupt", { threadId, turnId: "" }), /busy/i);
  assert.equal(readState(broker.statePath).lastInterrupt ?? null, null);
});

test("broker does not interrupt a dead owner's active turn after another client steered into it (answered)", async (t) => {
  const broker = startBroker("orphan-steer-a");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const owner = await connectClient(broker.socketPath);
  const threadT = (await owner.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  const turnX = (await owner.request("turn/start", { threadId: threadT, input: [{ type: "text", text: "x" }] })).turn.id;
  const threadU = (await owner.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  void owner.request("turn/start", { threadId: threadU, input: [{ type: "text", text: "y" }] }).catch(() => {});
  await delay(100);
  owner.destroy();
  // The pending start answers at 800ms and the broker then interrupts it; that interrupt answers 1s later.
  await delay(900);

  const other = await connectClient(broker.socketPath);
  t.after(() => other.end().catch(() => {}));
  await other.request("thread/resume", { threadId: threadT });
  const steer = other.request("turn/start", { threadId: threadT, input: [{ type: "text", text: "steer" }] });
  // Let the dead owner's cleanup finish and any wrong interrupt land.
  await delay(2000);
  const order = readState(broker.statePath).requestOrder ?? [];
  assert.ok(order.some((entry) => entry.startsWith("interrupt:") && entry !== `interrupt:${turnX}`), `the pending turn was not interrupted: ${JSON.stringify(order)}`);
  assert.ok(!order.includes(`interrupt:${turnX}`), `the steered turn was interrupted: ${JSON.stringify(order)}`);
  assert.equal((await waitWithTimeout(steer, 4000)).turn.id, turnX);
});

test("broker does not interrupt a dead owner's active turn after another client steered into it (still pending)", async (t) => {
  const broker = startBroker("orphan-steer-b");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const owner = await connectClient(broker.socketPath);
  const threadT = (await owner.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  const turnX = (await owner.request("turn/start", { threadId: threadT, input: [{ type: "text", text: "x" }] })).turn.id;
  const threadU = (await owner.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  void owner.request("turn/start", { threadId: threadU, input: [{ type: "text", text: "y" }] }).catch(() => {});
  await delay(100);
  owner.destroy();
  // The pending start answers at 800ms and the broker then interrupts it; that interrupt answers 1s later.
  await delay(900);

  const other = await connectClient(broker.socketPath);
  t.after(() => other.end().catch(() => {}));
  await other.request("thread/resume", { threadId: threadT });
  const steer = other.request("turn/start", { threadId: threadT, input: [{ type: "text", text: "steer" }] });
  // Let the dead owner's cleanup finish and any wrong interrupt land.
  await delay(2000);
  const order = readState(broker.statePath).requestOrder ?? [];
  assert.ok(order.some((entry) => entry.startsWith("interrupt:") && entry !== `interrupt:${turnX}`), `the pending turn was not interrupted: ${JSON.stringify(order)}`);
  assert.ok(!order.includes(`interrupt:${turnX}`), `the steered turn was interrupted: ${JSON.stringify(order)}`);
  assert.equal((await waitWithTimeout(steer, 4000)).turn.id, turnX);
});

test("broker keeps a steered turn owned after its new owner starts another turn", async (t) => {
  const broker = startBroker("orphan-steer-a");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const owner = await connectClient(broker.socketPath);
  const threadT = (await owner.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  const turnX = (await owner.request("turn/start", { threadId: threadT, input: [{ type: "text", text: "x" }] })).turn.id;
  const threadU = (await owner.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  void owner.request("turn/start", { threadId: threadU, input: [{ type: "text", text: "y" }] }).catch(() => {});
  await delay(100);
  owner.destroy();
  await delay(900);

  const other = await connectClient(broker.socketPath);
  t.after(() => other.end().catch(() => {}));
  await other.request("thread/resume", { threadId: threadT });
  assert.equal((await other.request("turn/start", { threadId: threadT, input: [{ type: "text", text: "steer" }] })).turn.id, turnX);
  // A newer turn replaces the active stream; the steered turn is still the other client's.
  const threadV = (await other.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  await other.request("turn/start", { threadId: threadV, input: [{ type: "text", text: "z" }] });
  await delay(2000);
  const order = readState(broker.statePath).requestOrder ?? [];
  assert.ok(!order.includes(`interrupt:${turnX}`), `the steered turn was interrupted: ${JSON.stringify(order)}`);
});

test("broker still delivers a pending turn's completion after the same client interrupts an older turn", async (t) => {
  const broker = startBroker("start-delayed-interruptible");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const client = await connectClient(broker.socketPath);
  t.after(() => client.end().catch(() => {}));
  const threadX = (await client.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  const turnX = (await client.request("turn/start", { threadId: threadX, input: [{ type: "text", text: "x" }] })).turn.id;
  const threadY = (await client.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  const startY = client.request("turn/start", { threadId: threadY, input: [{ type: "text", text: "y" }] });
  const startedY = await client.waitForNotification(
    (message) => message.method === "turn/started" && message.params.threadId === threadY
  );
  assert.ok(startedY);
  const turnY = startedY.params.turn.id;
  await client.request("turn/interrupt", { threadId: threadX, turnId: turnX });
  await client.request("turn/interrupt", { threadId: threadY, turnId: turnY });
  assert.ok(
    await client.waitForNotification(
      (message) => message.method === "turn/completed" && message.params.turn.id === turnY,
      3000
    ),
    "the pending turn's completion was dropped"
  );
  await startY;
});

test("broker keeps a steered turn's thread subscribed after the old owner leaves", async (t) => {
  const broker = startBroker("orphan-steer-a");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const owner = await connectClient(broker.socketPath);
  const threadT = (await owner.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  const turnX = (await owner.request("turn/start", { threadId: threadT, input: [{ type: "text", text: "x" }] })).turn.id;
  const threadU = (await owner.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  void owner.request("turn/start", { threadId: threadU, input: [{ type: "text", text: "y" }] }).catch(() => {});
  await delay(100);
  owner.destroy();
  await delay(900);

  const other = await connectClient(broker.socketPath);
  t.after(() => other.end().catch(() => {}));
  await other.request("thread/resume", { threadId: threadT });
  assert.equal((await other.request("turn/start", { threadId: threadT, input: [{ type: "text", text: "steer" }] })).turn.id, turnX);
  // Let the old owner's cleanup (its pending start answers at 800ms, that interrupt 1s later) finish.
  await delay(2500);
  const state = readState(broker.statePath);
  assert.ok(!(state.requestOrder ?? []).includes(`unsubscribe:${threadT}`), `the steered turn's thread was unsubscribed: ${JSON.stringify(state.requestOrder)}`);
  assert.ok((state.subscriptions ?? []).includes(threadT));
});

test("broker routes an older turn's notifications to its owner after a newer turn of the same client completes", async (t) => {
  const broker = startBroker("interruptible-slow-task");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const owner = await connectClient(broker.socketPath);
  t.after(() => owner.end().catch(() => {}));
  const threadX = (await owner.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  const turnX = (await owner.request("turn/start", { threadId: threadX, input: [{ type: "text", text: "x" }] })).turn.id;
  const threadZ = (await owner.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  const turnZ = (await owner.request("turn/start", { threadId: threadZ, input: [{ type: "text", text: "z" }] })).turn.id;
  await owner.request("turn/interrupt", { threadId: threadZ, turnId: turnZ });
  assert.ok(await owner.waitForNotification((message) => message.method === "turn/completed" && message.params.turn.id === turnZ, 3000));

  const other = await connectClient(broker.socketPath);
  t.after(() => other.end().catch(() => {}));
  // The older turn still runs, so the other client may only interrupt it.
  await assert.rejects(other.request("thread/start", { cwd: process.cwd(), ephemeral: true }), /busy/i);
  await other.request("turn/interrupt", { threadId: threadX, turnId: turnX });
  assert.ok(
    await owner.waitForNotification((message) => message.method === "turn/completed" && message.params.turn.id === turnX, 3000),
    "the older turn's completion did not reach its owner"
  );
  assert.equal(
    await other.waitForNotification((message) => message.method === "turn/completed", 300),
    null,
    "the older turn's completion went to another client"
  );
});

test("broker interrupts every running turn of a disconnected owner", async (t) => {
  const broker = startBroker("interruptible-slow-task");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const owner = await connectClient(broker.socketPath);
  const threadX = (await owner.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  const turnX = (await owner.request("turn/start", { threadId: threadX, input: [{ type: "text", text: "x" }] })).turn.id;
  const threadZ = (await owner.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  const turnZ = (await owner.request("turn/start", { threadId: threadZ, input: [{ type: "text", text: "z" }] })).turn.id;
  owner.destroy();

  await waitForUnsubscribes(broker.statePath, [threadX, threadZ]);
  const order = readState(broker.statePath).requestOrder ?? [];
  for (const [threadId, turnId] of [[threadX, turnX], [threadZ, turnZ]]) {
    const interruptIndex = order.indexOf(`interrupt:${turnId}`);
    assert.ok(
      interruptIndex !== -1 && interruptIndex < order.indexOf(`unsubscribe:${threadId}`),
      `expected ${turnId} interrupted before ${threadId} was released, got ${JSON.stringify(order)}`
    );
  }
});

test("broker rejects a turn on a thread this client does not own", async (t) => {
  const broker = startBroker("interruptible-slow-task");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const owner = await connectClient(broker.socketPath);
  t.after(() => owner.end().catch(() => {}));
  const threadId = (await owner.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  assert.equal((await owner.request("thread/unsubscribe", { threadId })).status, "unsubscribed");
  // The app-server no longer sends this thread's events, so a turn started now could never finish.
  await assert.rejects(
    owner.request("turn/start", { threadId, input: [{ type: "text", text: "after unsubscribe" }] }),
    /not subscribed/i
  );
  const other = await connectClient(broker.socketPath);
  t.after(() => other.end().catch(() => {}));
  assert.ok((await other.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id);
});

test("broker releases a running turn's stream when its owner unsubscribes the thread", async (t) => {
  const broker = startBroker("interruptible-slow-task");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const owner = await connectClient(broker.socketPath);
  t.after(() => owner.end().catch(() => {}));
  const threadX = (await owner.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  await owner.request("turn/start", { threadId: threadX, input: [{ type: "text", text: "x" }] });
  await owner.request("thread/unsubscribe", { threadId: threadX });
  const threadY = (await owner.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  const turnY = (await owner.request("turn/start", { threadId: threadY, input: [{ type: "text", text: "y" }] })).turn.id;
  await owner.request("turn/interrupt", { threadId: threadY, turnId: turnY });
  assert.ok(await owner.waitForNotification((message) => message.method === "turn/completed" && message.params.turn.id === turnY, 3000));

  const other = await connectClient(broker.socketPath);
  t.after(() => other.end().catch(() => {}));
  const started = await other.request("thread/start", { cwd: process.cwd(), ephemeral: true });
  assert.ok(started?.thread?.id, "a stream on the unsubscribed thread kept the broker busy");
});

test("broker treats thread ids that differ only in letter case as the same thread", async (t) => {
  const broker = startBroker("uuid-threads");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const owner = await connectClient(broker.socketPath);
  t.after(() => owner.end().catch(() => {}));
  const threadId = (await owner.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  assert.equal(threadId, threadId.toLowerCase());

  const other = await connectClient(broker.socketPath);
  // Another client naming the owner's thread in upper case is still not its owner, and its failed
  // claim must not release the owner's subscription.
  await assert.rejects(
    other.request("turn/start", { threadId: threadId.toUpperCase(), input: [{ type: "text", text: "x" }] }),
    /not subscribed/i
  );
  await other.end();
  await delay(300);
  const state = readState(broker.statePath);
  assert.ok(!(state.requestOrder ?? []).includes(`unsubscribe:${threadId}`), JSON.stringify(state.requestOrder));

  // The owner may use either spelling.
  const result = await owner.request("turn/start", { threadId: threadId.toUpperCase(), input: [{ type: "text", text: "y" }] });
  assert.ok(result?.turn?.id);
});

test("broker rejects an inline review on a thread this client does not own", async (t) => {
  const broker = startBroker("interruptible-slow-task");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const owner = await connectClient(broker.socketPath);
  t.after(() => owner.end().catch(() => {}));
  const threadId = (await owner.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  await owner.request("thread/unsubscribe", { threadId });
  await assert.rejects(
    owner.request("review/start", { threadId, target: { type: "uncommittedChanges" } }),
    /not subscribed/i
  );
});

test("broker treats other UUID spellings of a thread id as the same thread", async (t) => {
  const broker = startBroker("uuid-threads");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const owner = await connectClient(broker.socketPath);
  t.after(() => owner.end().catch(() => {}));
  const threadId = (await owner.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;

  const other = await connectClient(broker.socketPath);
  t.after(() => other.end().catch(() => {}));
  for (const spelling of [threadId.replaceAll("-", ""), `{${threadId}}`, `urn:uuid:${threadId.toUpperCase()}`]) {
    // Another client releasing the owner's thread under another spelling must not unsubscribe it.
    assert.equal((await other.request("thread/unsubscribe", { threadId: spelling })).status, "notSubscribed");
  }
  const state = readState(broker.statePath);
  assert.ok(!(state.unsubscribeRequests ?? []).length, JSON.stringify(state.unsubscribeRequests));
  assert.ok((await owner.request("turn/start", { threadId: threadId.replaceAll("-", ""), input: [{ type: "text", text: "x" }] })).turn.id);
});

test("broker does not restore ownership of an unsubscribed child from a later collaboration item", async (t) => {
  const broker = startBroker("collab-after-unsubscribe");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const client = await connectClient(broker.socketPath);
  t.after(() => client.end().catch(() => {}));
  const threadId = (await client.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  await client.request("turn/start", { threadId, input: [{ type: "text", text: "delegate" }] });
  const childStarted = await client.waitForNotification(
    (message) => message.method === "thread/started" && message.params.thread.parentThreadId === threadId
  );
  assert.ok(childStarted);
  const childId = childStarted.params.thread.id;
  assert.equal((await client.request("thread/unsubscribe", { threadId: childId })).status, "unsubscribed");
  assert.ok(await client.waitForNotification((message) => message.method === "turn/completed" && message.params.threadId === threadId, 3000));

  // The collaboration item named the child after it was unsubscribed; that is not a new subscription.
  await assert.rejects(
    client.request("turn/start", { threadId: childId, input: [{ type: "text", text: "direct input" }] }),
    /not subscribed/i
  );
});

test("broker keeps a compaction running until its own thread completes, not a child's", async (t) => {
  const broker = startBroker("compact-with-child");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const owner = await connectClient(broker.socketPath);
  t.after(() => owner.end().catch(() => {}));
  const threadId = (await owner.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  await owner.request("thread/compact/start", { threadId });
  assert.ok(
    await owner.waitForNotification(
      (message) => message.method === "turn/completed" && message.params.threadId !== threadId,
      3000
    ),
    "the child turn never completed"
  );

  const other = await connectClient(broker.socketPath);
  t.after(() => other.end().catch(() => {}));
  await assert.rejects(
    other.request("thread/start", { cwd: process.cwd(), ephemeral: true }),
    /busy/i,
    "a child's completion ended the compaction"
  );
  assert.ok(
    await owner.waitForNotification((message) => message.method === "turn/completed" && message.params.threadId === threadId, 3000),
    "the compaction's completion did not reach its owner"
  );
});

test("broker keeps a running turn tracked after an unrelated request from its owner fails", async (t) => {
  const broker = startBroker("interruptible-slow-task");
  t.after(() => broker.stop());
  assert.equal(await broker.listening(), true, `broker never listened: ${broker.stderr()}`);

  const owner = await connectClient(broker.socketPath);
  t.after(() => owner.end().catch(() => {}));
  const threadId = (await owner.request("thread/start", { cwd: process.cwd(), ephemeral: true })).thread.id;
  const turnId = (await owner.request("turn/start", { threadId, input: [{ type: "text", text: "x" }] })).turn.id;
  await assert.rejects(owner.request("thread/resume", { threadId: "thr_missing" }));

  const other = await connectClient(broker.socketPath);
  t.after(() => other.end().catch(() => {}));
  await assert.rejects(other.request("thread/start", { cwd: process.cwd(), ephemeral: true }), /busy/i);
  await other.request("turn/interrupt", { threadId, turnId });
  assert.ok(
    await owner.waitForNotification((message) => message.method === "turn/completed" && message.params.turn.id === turnId, 3000),
    "the turn's completion did not reach its owner"
  );
});
