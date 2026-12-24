#!/usr/bin/env node

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import process from "node:process";

import { parseArgs } from "./lib/args.mjs";
import { BROKER_BUSY_RPC_CODE, CodexAppServerClient } from "./lib/app-server.mjs";
import { parseBrokerEndpoint } from "./lib/broker-endpoint.mjs";

const STREAMING_METHODS = new Set(["turn/start", "review/start", "thread/compact/start"]);
const SUBSCRIBING_METHODS = new Set(["thread/start", "thread/resume", "thread/fork"]);
const UNSUBSCRIBE_RETRY_DELAYS_MS = [100, 500, 2000];
// Upper bound on how long a request waits for an in-flight thread/unsubscribe of
// the same thread. A hung cleanup request must not wedge the shared broker.
const UNSUBSCRIBE_WAIT_TIMEOUT_MS = 5000;

// Resolves true once the promise settles, or false if the timeout expires first.
function settleWithin(promise, timeoutMs) {
  let timer;
  return Promise.race([
    promise.then(
      () => true,
      () => true
    ),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    })
  ]).finally(() => clearTimeout(timer));
}

function buildSubscriptionThreadIds(method, result) {
  const threadIds = new Set();
  if (SUBSCRIBING_METHODS.has(method) && result?.thread?.id) {
    threadIds.add(result.thread.id);
  }
  if (method === "review/start" && result?.reviewThreadId) {
    threadIds.add(result.reviewThreadId);
  }
  return threadIds;
}

function buildProvisionalSubscriptionThreadIds(method, params) {
  const threadIds = new Set();
  if (method === "thread/resume" && params?.threadId) {
    threadIds.add(params.threadId);
  }
  if (method === "review/start" && params?.threadId) {
    threadIds.add(params.threadId);
  }
  return threadIds;
}

function buildNotificationSubscriptionRelationships(message) {
  const relationships = [];
  const thread = message?.method === "thread/started" ? message.params?.thread : null;
  if (thread?.id && thread?.parentThreadId) {
    relationships.push({ sourceThreadId: thread.parentThreadId, subscribedThreadId: thread.id });
  }

  const item = message?.params?.item;
  if (item?.type === "collabAgentToolCall" && item?.senderThreadId && Array.isArray(item.receiverThreadIds)) {
    for (const threadId of item.receiverThreadIds) {
      if (threadId) {
        relationships.push({ sourceThreadId: item.senderThreadId, subscribedThreadId: threadId });
      }
    }
  }
  return relationships;
}

function buildStreamThreadIds(method, params, result) {
  const threadIds = new Set();
  if (params?.threadId) {
    threadIds.add(params.threadId);
  }
  if (method === "review/start" && result?.reviewThreadId) {
    threadIds.add(result.reviewThreadId);
  }
  return threadIds;
}

function buildJsonRpcError(code, message, data) {
  return data === undefined ? { code, message } : { code, message, data };
}

function send(socket, message) {
  if (socket.destroyed) {
    return;
  }
  socket.write(`${JSON.stringify(message)}\n`);
}

const HYPHENATED_UUID = /^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})$/i;
const SIMPLE_UUID = /^([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/i;

// The app-server parses thread ids as UUIDs, which accepts several spellings of one id (any letter
// case; simple, braced and urn:uuid: forms), and reports them hyphenated in lowercase. Ownership and
// stream tracking compare strings, so requests are normalized to that spelling.
function canonicalThreadId(threadId) {
  let body = threadId;
  if (/^urn:uuid:/i.test(body)) {
    body = body.slice("urn:uuid:".length);
    return HYPHENATED_UUID.test(body) ? body.toLowerCase() : threadId;
  }
  if (body.startsWith("{") && body.endsWith("}")) {
    body = body.slice(1, -1);
    return HYPHENATED_UUID.test(body) ? body.toLowerCase() : threadId;
  }
  if (HYPHENATED_UUID.test(body)) {
    return body.toLowerCase();
  }
  const simple = SIMPLE_UUID.exec(body);
  return simple ? simple.slice(1).join("-").toLowerCase() : threadId;
}

function canonicalizeThreadId(message) {
  const threadId = message?.params?.threadId;
  if (typeof threadId === "string") {
    const canonical = canonicalThreadId(threadId);
    if (canonical !== threadId) {
      message.params = { ...message.params, threadId: canonical };
    }
  }
  return message;
}

// Starting a turn, a compaction or an inline review does not subscribe the app-server connection to
// the thread; thread/start, thread/resume and thread/fork do (a detached review subscribes its new
// review thread). A start on a thread this client does not own could therefore run with nobody
// receiving its events.
function isThreadBoundStart(message) {
  if (message.method === "turn/start" || message.method === "thread/compact/start") {
    return true;
  }
  return message.method === "review/start" && message.params?.delivery !== "detached";
}

function isInterruptRequest(message) {
  return message?.method === "turn/interrupt";
}

function writePidFile(pidFile) {
  if (!pidFile) {
    return;
  }
  fs.mkdirSync(path.dirname(pidFile), { recursive: true });
  fs.writeFileSync(pidFile, `${process.pid}\n`, "utf8");
}

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  if (subcommand !== "serve") {
    throw new Error("Usage: node scripts/app-server-broker.mjs serve --endpoint <value> [--cwd <path>] [--pid-file <path>]");
  }

  const { options } = parseArgs(argv, {
    valueOptions: ["cwd", "pid-file", "endpoint"]
  });

  if (!options.endpoint) {
    throw new Error("Missing required --endpoint.");
  }

  const cwd = options.cwd ? path.resolve(process.cwd(), options.cwd) : process.cwd();
  const endpoint = String(options.endpoint);
  const listenTarget = parseBrokerEndpoint(endpoint);
  const pidFile = options["pid-file"] ? path.resolve(options["pid-file"]) : null;
  writePidFile(pidFile);

  const appClient = await CodexAppServerClient.connect(cwd, { disableBroker: true });
  let activeRequestSocket = null;
  // Running streams, one per started turn: { socket, threadId, turnId, threadIds }. A socket may run
  // several turns at once. turnId is null when the start response carries none (compaction); such a
  // stream ends on the next turn/completed for its threads. Notifications go to the stream they
  // belong to; when its owner disconnects, each of its turns is interrupted.
  const streams = new Set();
  // The streaming start whose response has not arrived: { socket, threadId, completedTurns, settled, settle }.
  // Notifications carry no request id, so the turn id is taken only from the start response.
  // completedTurns holds turns that finished while it was pending (a turn can be interrupted before
  // its start response arrives), so the response is not mistaken for a running turn.
  let pendingStart = null;
  const ORPHAN_INTERRUPT_WAIT_MS = 3000;
  // Turns the broker already interrupted for a departed owner. Bounded; forgetting one only risks a
  // redundant interrupt.
  const orphanInterrupts = new Set();
  const ORPHAN_INTERRUPTS_LIMIT = 256;
  const PENDING_START_WAIT_MS =
    Number(process.env.CODEX_BROKER_PENDING_START_WAIT_MS) > 0 ? Number(process.env.CODEX_BROKER_PENDING_START_WAIT_MS) : 10_000;
  const sockets = new Set();
  // App-server subscriptions belong to the broker's single upstream connection.
  // Mirror downstream ownership so one client cannot release another client's thread.
  const socketThreadIds = new Map();
  const threadSockets = new Map();
  const pendingUnsubscribes = new Map();
  const unsubscribeRetryTimers = new Map();
  // Threads a socket claimed for a request that has not succeeded yet, plus any
  // child threads it inherited through those claims while the request was open.
  const provisionalClaims = new Map();
  // Threads the upstream connection is known to be subscribed to: added by a subscribing response
  // (thread/start, resume, fork, a review's thread) or a thread/started notification, removed when an
  // unsubscribe succeeds or the thread closes. Ownership inferred from other references (such as a
  // collabAgentToolCall naming a receiver) still drives cleanup, but starting a turn needs this.
  const subscribedUpstream = new Set();

  function cancelUnsubscribeRetry(threadId) {
    const retry = unsubscribeRetryTimers.get(threadId);
    if (!retry) {
      return;
    }
    clearTimeout(retry.timer);
    unsubscribeRetryTimers.delete(threadId);
  }

  function addThreadOwner(socket, threadId) {
    cancelUnsubscribeRetry(threadId);
    let ownedThreadIds = socketThreadIds.get(socket);
    if (!ownedThreadIds) {
      ownedThreadIds = new Set();
      socketThreadIds.set(socket, ownedThreadIds);
    }
    if (ownedThreadIds.has(threadId)) {
      return false;
    }
    ownedThreadIds.add(threadId);

    let owners = threadSockets.get(threadId);
    if (!owners) {
      owners = new Set();
      threadSockets.set(threadId, owners);
    }
    owners.add(socket);
    return true;
  }

  function removeThreadOwner(socket, threadId) {
    const ownedThreadIds = socketThreadIds.get(socket);
    if (!ownedThreadIds?.delete(threadId)) {
      return false;
    }
    if (ownedThreadIds.size === 0) {
      socketThreadIds.delete(socket);
    }

    const owners = threadSockets.get(threadId);
    owners?.delete(socket);
    if (owners?.size === 0) {
      threadSockets.delete(threadId);
    }
    return true;
  }

  function requestThreadUnsubscribe(threadId) {
    // A request that has already been sent is never reused: the thread may have
    // been reacquired and released again while it was in flight. A request that
    // is still queued behind an earlier one re-checks ownership when it sends, so
    // every release until then can share it instead of growing the chain.
    const previous = pendingUnsubscribes.get(threadId);
    if (previous && !previous.sent) {
      return previous.request;
    }
    const entry = { request: null, sent: false };
    const execute = async () => {
      if (previous) {
        // Wait without a bound. The pending entry must not settle while any
        // earlier upstream unsubscribe for this thread is still outstanding,
        // otherwise a retried claim could slip past a hung cleanup request.
        await previous.request.then(
          () => {},
          () => {}
        );
      }
      if (threadSockets.has(threadId)) {
        return { result: null, error: null, skipped: true };
      }
      entry.sent = true;
      const result = await appClient.request("thread/unsubscribe", { threadId });
      subscribedUpstream.delete(threadId);
      return { result, error: null };
    };
    entry.request = execute().then(
      (outcome) => {
        if (pendingUnsubscribes.get(threadId) === entry) {
          pendingUnsubscribes.delete(threadId);
        }
        return outcome;
      },
      (error) => {
        if (pendingUnsubscribes.get(threadId) === entry) {
          pendingUnsubscribes.delete(threadId);
        }
        process.stderr.write(
          `Failed to unsubscribe Codex thread ${threadId}: ${error instanceof Error ? error.message : String(error)}\n`
        );
        return { result: null, error };
      }
    );
    pendingUnsubscribes.set(threadId, entry);
    return entry.request;
  }

  function scheduleUnsubscribeRetry(threadId, retryIndex) {
    if (
      retryIndex >= UNSUBSCRIBE_RETRY_DELAYS_MS.length ||
      unsubscribeRetryTimers.has(threadId) ||
      threadSockets.has(threadId) ||
      appClient.closed
    ) {
      return;
    }
    const timer = setTimeout(() => {
      unsubscribeRetryTimers.delete(threadId);
      void unsubscribeIfUnowned(threadId, { retryOnFailure: true, retryIndex: retryIndex + 1 });
    }, UNSUBSCRIBE_RETRY_DELAYS_MS[retryIndex]);
    timer.unref?.();
    unsubscribeRetryTimers.set(threadId, { timer, retryIndex });
  }

  async function unsubscribeIfUnowned(threadId, { retryOnFailure = false, retryIndex = 0 } = {}) {
    if (threadSockets.has(threadId) || appClient.closed) {
      cancelUnsubscribeRetry(threadId);
      return null;
    }
    const outcome = await requestThreadUnsubscribe(threadId);
    if (outcome.error && retryOnFailure) {
      scheduleUnsubscribeRetry(threadId, retryIndex);
    } else if (!outcome.error) {
      cancelUnsubscribeRetry(threadId);
    }
    return outcome;
  }

  async function releaseThreadOwners(socket, threadIds = socketThreadIds.get(socket) ?? new Set()) {
    const releasedThreadIds = [];
    for (const threadId of [...threadIds]) {
      if (removeThreadOwner(socket, threadId) && !threadSockets.has(threadId)) {
        releasedThreadIds.push(threadId);
      }
    }
    await Promise.all(
      releasedThreadIds.map((threadId) => unsubscribeIfUnowned(threadId, { retryOnFailure: true }))
    );
  }

  function trackSubscriptionResults(socket, method, result, { closedThreadIds = null, params = null } = {}) {
    for (const threadId of buildSubscriptionThreadIds(method, result)) {
      if (closedThreadIds?.has(threadId)) {
        // The thread closed while this request was pending.
        continue;
      }
      // An inline review runs on the given thread and subscribes nothing new; only a detached review's
      // separate thread is a fresh subscription.
      if (!(method === "review/start" && threadId === params?.threadId)) {
        subscribedUpstream.add(threadId);
      }
      if (socket.destroyed || !sockets.has(socket)) {
        void unsubscribeIfUnowned(threadId, { retryOnFailure: true });
        continue;
      }
      addThreadOwner(socket, threadId);
    }
  }

  function trackNotificationSubscriptions(message) {
    // App-server can auto-subscribe its connection to subagent threads. Attribute
    // each child to the downstream owners of its causal parent, not the client
    // that happens to be active when a delayed notification arrives.
    for (const { sourceThreadId, subscribedThreadId } of buildNotificationSubscriptionRelationships(message)) {
      if (message.method === "thread/started") {
        subscribedUpstream.add(subscribedThreadId);
      }
      const sourceOwners = [...(threadSockets.get(sourceThreadId) ?? [])].filter(
        (socket) => !socket.destroyed && sockets.has(socket)
      );
      if (sourceOwners.length === 0) {
        void unsubscribeIfUnowned(subscribedThreadId, { retryOnFailure: true });
        continue;
      }
      if (pendingUnsubscribes.has(subscribedThreadId)) {
        // A cleanup request for this child is still outstanding, so its upstream
        // subscription is going away. Do not hand it to new owners.
        continue;
      }
      for (const socket of sourceOwners) {
        if (addThreadOwner(socket, subscribedThreadId)) {
          // Ownership inherited through a claim that has not succeeded yet is
          // rolled back with that claim. The source may itself be an inherited
          // child, so nested descendants are recorded too.
          const claim = provisionalClaims.get(socket);
          if (claim && (claim.threadIds.has(sourceThreadId) || claim.inheritedThreadIds.has(sourceThreadId))) {
            claim.inheritedThreadIds.add(subscribedThreadId);
          }
        }
      }
    }
  }

  async function handleThreadUnsubscribe(socket, params) {
    const threadId = params?.threadId;
    if (typeof threadId !== "string") {
      return appClient.request("thread/unsubscribe", params ?? {});
    }

    const ownedThreadIds = socketThreadIds.get(socket);
    if (!ownedThreadIds?.has(threadId)) {
      if (threadSockets.has(threadId)) {
        return { status: "notSubscribed" };
      }
      const outcome = await unsubscribeIfUnowned(threadId);
      if (outcome?.error) {
        throw outcome.error;
      }
      return outcome?.result ?? { status: "notSubscribed" };
    }

    removeThreadOwner(socket, threadId);
    if (threadSockets.has(threadId)) {
      return { status: "unsubscribed" };
    }

    const outcome = await unsubscribeIfUnowned(threadId);
    if (outcome?.error) {
      if (!socket.destroyed && sockets.has(socket)) {
        addThreadOwner(socket, threadId);
      } else {
        // The requester is gone, so nobody will retry on its behalf. Fall back
        // to the automatic cleanup path for the now-unowned thread.
        scheduleUnsubscribeRetry(threadId, 0);
      }
      throw outcome.error;
    }
    return outcome?.result ?? { status: "unsubscribed" };
  }

  function streamOwnedByOther(socket) {
    for (const stream of streams) {
      if (stream.socket !== socket) {
        return true;
      }
    }
    return false;
  }

  function socketHasStream(socket) {
    for (const stream of streams) {
      if (stream.socket === socket) {
        return true;
      }
    }
    return false;
  }

  function firstStreamOwner() {
    for (const stream of streams) {
      return stream.socket;
    }
    return null;
  }

  function findStreamByTurn(threadId, turnId) {
    for (const stream of streams) {
      if (stream.turnId === turnId && (!threadId || stream.threadId === threadId)) {
        return stream;
      }
    }
    return null;
  }

  function findStreamByThread(threadId) {
    for (const stream of streams) {
      if (threadId && stream.threadIds.has(threadId)) {
        return stream;
      }
    }
    return null;
  }

  function dropSocketStreams(socket) {
    const turns = [];
    for (const stream of [...streams]) {
      if (stream.socket === socket) {
        streams.delete(stream);
        if (stream.turnId) {
          turns.push({ threadId: stream.threadId, turnId: stream.turnId });
        }
      }
    }
    return turns;
  }

  // The app-server stops sending a thread's events once it is unsubscribed or closed, so its streams
  // would never end. socket limits this to one client's streams; null drops every stream on the thread.
  function dropThreadStreams(socket, threadId) {
    for (const stream of [...streams]) {
      if ((socket === null || stream.socket === socket) && stream.threadId === threadId) {
        streams.delete(stream);
      }
    }
  }

  function forgetClosedThread(threadId) {
    dropThreadStreams(null, threadId);
    subscribedUpstream.delete(threadId);
    // A start still waiting for its response must not install a stream on the closed thread.
    pendingStart?.closedThreadIds.add(threadId);
    cancelUnsubscribeRetry(threadId);
    for (const owner of [...(threadSockets.get(threadId) ?? [])]) {
      removeThreadOwner(owner, threadId);
    }
  }

  function clearSocketOwnership(socket) {
    if (activeRequestSocket === socket) {
      activeRequestSocket = null;
    }
    return dropSocketStreams(socket);
  }

  async function interruptOrphanTurn(turn) {
    if (!turn?.threadId || !turn?.turnId || appClient.closed) {
      return;
    }
    // Two cleanup paths can reach the same turn (for example, a pending start that steered into a
    // turn its owner also ran). Interrupt it once.
    const key = turnKey(turn.threadId, turn.turnId);
    if (orphanInterrupts.has(key)) {
      return;
    }
    orphanInterrupts.add(key);
    if (orphanInterrupts.size > ORPHAN_INTERRUPTS_LIMIT) {
      orphanInterrupts.delete(orphanInterrupts.values().next().value);
    }
    const request = appClient.request("turn/interrupt", { threadId: turn.threadId, turnId: turn.turnId }).catch((error) => {
      // A failed interrupt may be retried by a later cleanup.
      orphanInterrupts.delete(key);
      process.stderr.write(
        `Failed to interrupt orphaned Codex turn ${turn.turnId}: ${error instanceof Error ? error.message : String(error)}\n`
      );
    });
    // Interrupt before the subscription is released, but never let a hung interrupt block cleanup.
    await settleWithin(request, ORPHAN_INTERRUPT_WAIT_MS);
  }

  function releaseDisconnectedSocket(socket) {
    sockets.delete(socket);
    const orphanTurns = clearSocketOwnership(socket);
    const ownPending = pendingStart?.socket === socket ? pendingStart : null;
    void (async () => {
      if (ownPending) {
        // The start is still in flight and its response path interrupts the turn. Wait for it
        // (bounded) so the interrupt precedes releasing this socket's claims. If it never answers,
        // stop blocking other clients and release anyway; a late response still interrupts its turn.
        const answered = await settleWithin(ownPending.settled, PENDING_START_WAIT_MS);
        if (!answered && pendingStart === ownPending) {
          pendingStart = null;
          ownPending.completedTurns.clear();
        }
      }
      // Waiting on the pending start can take a while; another client may have steered into one of
      // these turns meanwhile.
      await Promise.all(
        orphanTurns
          .filter((turn) => !turnHasAnotherOwner(null, turn, socket))
          .map((turn) => interruptOrphanTurn(turn))
      );
      await releaseThreadOwners(socket);
    })();
  }

  function turnKey(threadId, turnId) {
    return `${threadId ?? ""}\u0000${turnId}`;
  }

  function completedDuringStart(record, turn) {
    return Boolean(turn?.turnId) && record.completedTurns.has(turnKey(turn.threadId, turn.turnId));
  }

  function turnHasAnotherOwner(record, turn, deadSocket) {
    // A later turn/start on the same thread can steer into the running turn and get the same turn id,
    // so a dead owner's turn may now belong to someone else. A newer start on that thread whose
    // response has not arrived may be such a start; leave the turn alone rather than guess.
    const stream = findStreamByTurn(turn.threadId, turn.turnId);
    if (stream && stream.socket !== deadSocket && sockets.has(stream.socket)) {
      return true;
    }
    return Boolean(pendingStart && pendingStart !== record && pendingStart.threadId === turn.threadId);
  }

  function isTargetedInterrupt(message) {
    // The app-server treats an empty turnId as an untargeted interrupt.
    return (
      typeof message.params?.threadId === "string" &&
      message.params.threadId !== "" &&
      typeof message.params?.turnId === "string" &&
      message.params.turnId !== ""
    );
  }

  async function forwardInterrupt(socket, message) {
    try {
      const result = await appClient.request(message.method, message.params ?? {});
      send(socket, { id: message.id, result });
    } catch (error) {
      send(socket, {
        id: message.id,
        error: buildJsonRpcError(error.rpcCode ?? -32000, error.message)
      });
    }
  }

  function endStreamFor(message) {
    const threadId = message.params?.threadId ?? null;
    const turnId = message.params?.turn?.id ?? null;
    if (turnId) {
      const stream = findStreamByTurn(threadId, turnId);
      if (stream) {
        return stream;
      }
    }
    // A stream without a turn id ends on a completion for its own thread; its child threads (subagents)
    // only share its notifications. A completion with a turn id that matches no stream belongs to
    // another turn and ends nothing that has its own id.
    for (const stream of streams) {
      if (!stream.turnId && (!threadId || stream.threadId === threadId)) {
        return stream;
      }
    }
    if (!turnId) {
      for (const stream of streams) {
        if (!threadId || stream.threadId === threadId) {
          return stream;
        }
      }
    }
    return null;
  }

  function routeNotification(message) {
    if (message.method === "turn/completed" && message.params?.turn?.id) {
      pendingStart?.completedTurns.add(turnKey(message.params.threadId ?? null, message.params.turn.id));
    }
    // Child threads of a stream (subagents) belong to that stream.
    for (const { sourceThreadId, subscribedThreadId } of buildNotificationSubscriptionRelationships(message)) {
      for (const stream of streams) {
        if (stream.threadIds.has(sourceThreadId)) {
          stream.threadIds.add(subscribedThreadId);
        }
      }
    }
    const threadId = message.params?.threadId ?? null;
    const turnId = message.params?.turn?.id ?? message.params?.turnId ?? null;
    const owned = (turnId && findStreamByTurn(threadId, turnId)) || findStreamByThread(threadId);
    const target = owned?.socket ?? activeRequestSocket ?? firstStreamOwner();
    trackNotificationSubscriptions(message);
    if (message.method === "thread/closed" && threadId) {
      // A closed thread has no subscription left to release; forget it once the notice is routed.
      queueMicrotask(() => forgetClosedThread(threadId));
    }
    if (!target) {
      if (message.method === "turn/completed") {
        const ended = endStreamFor(message);
        if (ended) {
          streams.delete(ended);
        }
      }
      return;
    }
    send(target, message);
    if (message.method === "turn/completed") {
      const ended = endStreamFor(message);
      if (ended) {
        streams.delete(ended);
        // A socket whose own start is still pending keeps the request slot; its turn's notifications
        // must still reach it.
        if (
          !socketHasStream(ended.socket) &&
          activeRequestSocket === ended.socket &&
          pendingStart?.socket !== ended.socket
        ) {
          activeRequestSocket = null;
        }
      }
    }
  }

  async function shutdown(server) {
    for (const { timer } of unsubscribeRetryTimers.values()) {
      clearTimeout(timer);
    }
    unsubscribeRetryTimers.clear();
    for (const socket of sockets) {
      socket.end();
    }
    await appClient.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    if (listenTarget.kind === "unix" && fs.existsSync(listenTarget.path)) {
      fs.unlinkSync(listenTarget.path);
    }
    if (pidFile && fs.existsSync(pidFile)) {
      fs.unlinkSync(pidFile);
    }
  }

  appClient.setNotificationHandler(routeNotification);

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";
    let processing = Promise.resolve();

    async function handleLine(line) {
      if (!line.trim() || socket.destroyed || !sockets.has(socket)) {
        return;
      }

      let message;
      try {
        message = canonicalizeThreadId(JSON.parse(line));
      } catch (error) {
        send(socket, {
          id: null,
          error: buildJsonRpcError(-32700, `Invalid JSON: ${error.message}`)
        });
        return;
      }

      if (message.id !== undefined && message.method === "initialize") {
        send(socket, {
          id: message.id,
          result: {
            userAgent: "codex-companion-broker"
          }
        });
        return;
      }

      if (message.method === "initialized" && message.id === undefined) {
        return;
      }

      if (message.id !== undefined && message.method === "broker/shutdown") {
        send(socket, { id: message.id, result: {} });
        await shutdown(server);
        process.exit(0);
      }

      if (message.id === undefined) {
        return;
      }

      // While a start is pending, its turn id is known only to clients that saw turn/started, so an
      // interrupt from another client is forwarded as is: the app-server validates threadId and turnId.
      const allowInterruptDuringActiveStream =
        isInterruptRequest(message) &&
        ((streamOwnedByOther(socket) && !activeRequestSocket && !pendingStart) ||
          (pendingStart && pendingStart.socket !== socket && isTargetedInterrupt(message)));

      if (
        ((activeRequestSocket && activeRequestSocket !== socket) ||
          streamOwnedByOther(socket) ||
          (pendingStart && pendingStart.socket !== socket)) &&
        !allowInterruptDuringActiveStream
      ) {
        send(socket, {
          id: message.id,
          error: buildJsonRpcError(BROKER_BUSY_RPC_CODE, "Shared Codex broker is busy.")
        });
        return;
      }

      if (allowInterruptDuringActiveStream) {
        try {
          const result = await appClient.request(message.method, message.params ?? {});
          send(socket, { id: message.id, result });
        } catch (error) {
          send(socket, {
            id: message.id,
            error: buildJsonRpcError(error.rpcCode ?? -32000, error.message)
          });
        }
        return;
      }

      if (
        isThreadBoundStart(message) &&
        typeof message.params?.threadId === "string" &&
        (!socketThreadIds.get(socket)?.has(message.params.threadId) || !subscribedUpstream.has(message.params.threadId))
      ) {
        send(socket, {
          id: message.id,
          error: buildJsonRpcError(
            -32000,
            "This client is not subscribed to the Codex thread; start or resume it on this connection first."
          )
        });
        return;
      }

      const isStreaming = STREAMING_METHODS.has(message.method);
      // Claim known thread ids before awaiting app-server. This prevents another
      // client's close handler from unsubscribing a concurrently resumed thread.
      const provisionalThreadIds = buildProvisionalSubscriptionThreadIds(message.method, message.params ?? {});
      const addedProvisionalThreadIds = new Set();
      for (const threadId of provisionalThreadIds) {
        if (addThreadOwner(socket, threadId)) {
          addedProvisionalThreadIds.add(threadId);
        }
      }
      const claim = { threadIds: addedProvisionalThreadIds, inheritedThreadIds: new Set() };
      if (addedProvisionalThreadIds.size > 0) {
        provisionalClaims.set(socket, claim);
      }
      const rollBackClaim = () => {
        if (provisionalClaims.get(socket) === claim) {
          provisionalClaims.delete(socket);
        }
        void releaseThreadOwners(socket, new Set([...claim.threadIds, ...claim.inheritedThreadIds]));
      };
      activeRequestSocket = socket;
      let myPending = null;
      if (isStreaming) {
        let settle;
        const settled = new Promise((resolve) => {
          settle = resolve;
        });
        myPending = {
          socket,
          threadId: message.params?.threadId ?? null,
          completedTurns: new Set(),
          closedThreadIds: new Set(),
          settled,
          settle
        };
        pendingStart = myPending;
      }
      const clearPendingStart = () => {
        if (myPending && pendingStart === myPending) {
          pendingStart = null;
        }
      };
      // Let an in-flight unsubscribe for the same thread settle first so it cannot
      // overtake the new subscription, and so an explicit unsubscribe does not
      // queue behind it while this socket holds the busy slot. The wait is
      // bounded: a hung cleanup request must not block this client or keep the
      // broker busy for everyone else. If it expires, fail the request instead of
      // racing or waiting on the outstanding unsubscribe.
      const gatedThreadIds = new Set(provisionalThreadIds);
      if (message.method === "thread/unsubscribe" && typeof message.params?.threadId === "string") {
        gatedThreadIds.add(message.params.threadId);
      }
      const settled = await Promise.all(
        [...gatedThreadIds].map((threadId) => {
          const pending = pendingUnsubscribes.get(threadId);
          return pending ? settleWithin(pending.request, UNSUBSCRIBE_WAIT_TIMEOUT_MS) : true;
        })
      );
      if (settled.includes(false)) {
        send(socket, {
          id: message.id,
          error: buildJsonRpcError(
            -32000,
            "Codex thread is still being released upstream; retry the request shortly."
          )
        });
        if (activeRequestSocket === socket) {
          activeRequestSocket = null;
        }
        clearPendingStart();
        myPending?.settle(false);
        rollBackClaim();
        return;
      }

      try {
        const result =
          message.method === "thread/unsubscribe"
            ? await handleThreadUnsubscribe(socket, message.params ?? {})
            : await appClient.request(message.method, message.params ?? {});
        let startedTurn = null;
        let completed = false;
        if (isStreaming) {
          // The start response is authoritative for the turn id; reviews run on reviewThreadId.
          startedTurn = result?.turn?.id
            ? { threadId: result?.reviewThreadId ?? message.params?.threadId ?? null, turnId: result.turn.id }
            : null;
          clearPendingStart();
          completed =
            completedDuringStart(myPending, startedTurn) ||
            myPending.closedThreadIds.has(startedTurn?.threadId ?? message.params?.threadId ?? null);
          myPending.completedTurns.clear();
          if ((socket.destroyed || !sockets.has(socket)) && startedTurn && !completed && !turnHasAnotherOwner(myPending, startedTurn, socket)) {
            // The owner left while the start was pending: stop the turn before its subscription is released.
            await interruptOrphanTurn(startedTurn);
          }
          myPending.settle(true);
        }
        if (message.method === "thread/unsubscribe" && typeof message.params?.threadId === "string") {
          dropThreadStreams(socket, message.params.threadId);
        }
        trackSubscriptionResults(socket, message.method, result, {
          closedThreadIds: myPending?.closedThreadIds,
          params: message.params
        });
        if (provisionalClaims.get(socket) === claim) {
          provisionalClaims.delete(socket);
        }
        send(socket, { id: message.id, result });
        if (isStreaming && !completed && !socket.destroyed && sockets.has(socket)) {
          // A start that steered into a running turn returns that turn's id and takes it over.
          const existing = startedTurn ? findStreamByTurn(startedTurn.threadId, startedTurn.turnId) : null;
          if (existing) {
            streams.delete(existing);
          }
          streams.add({
            socket,
            threadId: startedTurn?.threadId ?? message.params?.threadId ?? null,
            turnId: startedTurn?.turnId ?? null,
            threadIds: new Set([...buildStreamThreadIds(message.method, message.params ?? {}, result), ...(existing?.threadIds ?? [])])
          });
        }
        if (activeRequestSocket === socket) {
          activeRequestSocket = null;
        }
      } catch (error) {
        clearPendingStart();
        myPending?.settle(false);
        send(socket, {
          id: message.id,
          error: buildJsonRpcError(error.rpcCode ?? -32000, error.message)
        });
        if (activeRequestSocket === socket) {
          activeRequestSocket = null;
        }
        // A failed follow-up request from a stream owner releases its streams that have no turn id, so
        // one whose completion never arrives cannot keep the broker busy for good. Streams with a turn
        // id end on that turn's completion.
        if (!isStreaming) {
          for (const stream of [...streams]) {
            if (stream.socket === socket && !stream.turnId) {
              streams.delete(stream);
            }
          }
        }
        // Release after replying: a hung upstream unsubscribe must not withhold
        // the error or leave the broker busy for other clients.
        rollBackClaim();
      }
    }

    socket.on("data", (chunk) => {
      buffer += chunk;
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf("\n");
        // An interrupt from the socket whose start is pending would otherwise queue behind the start
        // request it is meant to stop.
        let fastInterrupt = null;
        if (pendingStart?.socket === socket) {
          try {
            const message = canonicalizeThreadId(JSON.parse(line));
            if (message.id !== undefined && isInterruptRequest(message)) {
              fastInterrupt = message;
            }
          } catch {
            // Malformed lines go through the normal path, which reports the parse error.
          }
        }
        if (fastInterrupt) {
          void forwardInterrupt(socket, fastInterrupt);
          continue;
        }
        processing = processing.then(() => handleLine(line)).catch((error) => {
          process.stderr.write(
            `Failed to process broker request: ${error instanceof Error ? error.message : String(error)}\n`
          );
        });
      }
    });

    let released = false;
    const onGone = () => {
      if (released) {
        return;
      }
      released = true;
      releaseDisconnectedSocket(socket);
    };
    socket.on("close", onGone);
    socket.on("error", onGone);
  });

  process.on("SIGTERM", async () => {
    await shutdown(server);
    process.exit(0);
  });

  process.on("SIGINT", async () => {
    await shutdown(server);
    process.exit(0);
  });

  server.listen(listenTarget.path);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
