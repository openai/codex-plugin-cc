#!/usr/bin/env node

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import process from "node:process";

import { parseArgs } from "./lib/args.mjs";
import { CodexAppServerClient } from "./lib/app-server.mjs";
import { parseBrokerEndpoint } from "./lib/broker-endpoint.mjs";
import { clearBrokerSession, loadBrokerSession, teardownBrokerSession } from "./lib/broker-lifecycle.mjs";

const IDLE_TIMEOUT_ENV = "CODEX_COMPANION_BROKER_IDLE_TIMEOUT_MS";
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;

const REQUEST_THREAD_OWNING_METHODS = new Set([
  "turn/start",
  "review/start",
  "thread/compact/start",
  "thread/resume"
]);

const RESPONSE_THREAD_OWNING_METHODS = new Set([
  "thread/start",
  "thread/resume",
  "thread/fork"
]);

function buildJsonRpcError(code, message, data) {
  return data === undefined ? { code, message } : { code, message, data };
}

function send(socket, message) {
  if (socket.destroyed) {
    return;
  }
  socket.write(`${JSON.stringify(message)}\n`);
}

function parseIdleTimeoutMs(rawValue) {
  if (rawValue === undefined || rawValue === null || rawValue === "") {
    return DEFAULT_IDLE_TIMEOUT_MS;
  }
  const parsed = Number(rawValue);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_IDLE_TIMEOUT_MS;
  }
  return parsed;
}

function extractNotificationThreadId(message) {
  const params = message?.params;
  if (!params || typeof params !== "object") {
    return null;
  }
  if (typeof params.threadId === "string" && params.threadId) {
    return params.threadId;
  }
  if (typeof params.thread?.id === "string" && params.thread.id) {
    return params.thread.id;
  }
  return null;
}

function extractParentThreadId(thread) {
  if (!thread || typeof thread !== "object") {
    return null;
  }
  if (typeof thread.parentThreadId === "string" && thread.parentThreadId) {
    return thread.parentThreadId;
  }
  const spawnParentId = thread.source?.subAgent?.thread_spawn?.parent_thread_id;
  if (typeof spawnParentId === "string" && spawnParentId) {
    return spawnParentId;
  }
  return null;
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
    throw new Error(
      "Usage: node scripts/app-server-broker.mjs serve --endpoint <value> [--cwd <path>] [--pid-file <path>] [--idle-timeout-ms <ms>]"
    );
  }

  const { options } = parseArgs(argv, {
    valueOptions: ["cwd", "pid-file", "endpoint", "idle-timeout-ms"]
  });

  if (!options.endpoint) {
    throw new Error("Missing required --endpoint.");
  }

  const cwd = options.cwd ? path.resolve(process.cwd(), options.cwd) : process.cwd();
  const endpoint = String(options.endpoint);
  const listenTarget = parseBrokerEndpoint(endpoint);
  const pidFile = options["pid-file"] ? path.resolve(options["pid-file"]) : null;
  const idleTimeoutMs = parseIdleTimeoutMs(options["idle-timeout-ms"] ?? process.env[IDLE_TIMEOUT_ENV]);
  writePidFile(pidFile);

  const appClient = await CodexAppServerClient.connect(cwd, { disableBroker: true });
  const sockets = new Set();
  const threadOwners = new Map();
  // A start reply can arrive before the worker sees turn/started.
  const activeTurns = new Map();
  const socketThreads = new Map();
  let draining = false;
  let idleTimer = null;
  let shutdownPromise = null;

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function claimThread(threadId, socket) {
    if (typeof threadId !== "string" || !threadId || !sockets.has(socket) || socket.destroyed) {
      return;
    }
    const previousOwner = threadOwners.get(threadId);
    if (previousOwner && previousOwner !== socket) {
      socketThreads.get(previousOwner)?.delete(threadId);
    }
    threadOwners.set(threadId, socket);
    let owned = socketThreads.get(socket);
    if (!owned) {
      owned = new Set();
      socketThreads.set(socket, owned);
    }
    owned.add(threadId);
  }

  function releaseSocket(socket) {
    const owned = socketThreads.get(socket);
    if (owned) {
      for (const threadId of owned) {
        if (threadOwners.get(threadId) === socket) {
          // Keep a tombstone so late descendants never become broadcasts.
          threadOwners.set(threadId, null);
          const turnId = activeTurns.get(threadId);
          if (turnId) {
            activeTurns.delete(threadId);
            void appClient.request("turn/interrupt", { threadId, turnId }).catch(() => {});
          }
        }
      }
      socketThreads.delete(socket);
    }
  }

  function claimRequestThreads(method, params, socket) {
    if (REQUEST_THREAD_OWNING_METHODS.has(method) && typeof params?.threadId === "string" && params.threadId) {
      claimThread(params.threadId, socket);
    }
  }

  function claimResponseThreads(method, result, socket) {
    if (RESPONSE_THREAD_OWNING_METHODS.has(method) && typeof result?.thread?.id === "string" && result.thread.id) {
      claimThread(result.thread.id, socket);
    }
    if (method === "review/start" && typeof result?.reviewThreadId === "string" && result.reviewThreadId) {
      claimThread(result.reviewThreadId, socket);
    }
  }

  function inheritThread(threadId, parentThreadId) {
    const parent = threadOwners.get(parentThreadId);
    if (parent && sockets.has(parent) && !parent.destroyed) {
      claimThread(threadId, parent);
    } else if (threadOwners.has(parentThreadId) && !threadOwners.has(threadId)) {
      threadOwners.set(threadId, null);
    }
  }

  function routeNotification(message) {
    if (message.method === "thread/started") {
      const thread = message.params?.thread;
      const threadId = typeof thread?.id === "string" ? thread.id : null;
      const parentThreadId = extractParentThreadId(thread);
      if (threadId && parentThreadId) {
        inheritThread(threadId, parentThreadId);
      }
    } else if (message.method === "item/started" || message.method === "item/completed") {
      const item = message.params?.item;
      if (item?.type === "collabAgentToolCall" && Array.isArray(item.receiverThreadIds)) {
        const parentThreadId =
          (typeof message.params?.threadId === "string" && message.params.threadId) ||
          (typeof item.senderThreadId === "string" && item.senderThreadId) ||
          null;
        if (parentThreadId) {
          for (const receiverThreadId of item.receiverThreadIds) {
            if (typeof receiverThreadId === "string" && receiverThreadId) {
              inheritThread(receiverThreadId, parentThreadId);
            }
          }
        }
      }
    }

    const threadId = extractNotificationThreadId(message);
    if (threadId) {
      if (message.method === "turn/completed" && activeTurns.get(threadId) === message.params.turn?.id) {
        activeTurns.delete(threadId);
      }
      const owner = threadOwners.get(threadId);
      if (owner && sockets.has(owner) && !owner.destroyed) {
        send(owner, message);
      }
      if (threadOwners.has(threadId)) return;
    }

    for (const socket of sockets) {
      send(socket, message);
    }
  }

  function shutdown(server) {
    if (shutdownPromise) {
      return shutdownPromise;
    }
    shutdownPromise = (async () => {
      clearIdleTimer();
      // Retire only our registration, before a replacement can see a closed listener.
      const registered = loadBrokerSession(cwd);
      const session = registered?.endpoint === endpoint && registered.pid === process.pid ? registered : null;
      if (session) {
        clearBrokerSession(cwd);
      }
      for (const socket of sockets) {
        socket.end();
      }
      await appClient.close().catch(() => {});
      if (server.listening) {
        await new Promise((resolve) => server.close(resolve));
      }
      if (session) {
        teardownBrokerSession(session);
        return;
      }
      if (listenTarget.kind === "unix" && fs.existsSync(listenTarget.path)) {
        try {
          fs.unlinkSync(listenTarget.path);
        } catch {
          // Ignore already-removed socket paths.
        }
      }
      if (pidFile && fs.existsSync(pidFile)) {
        try {
          fs.unlinkSync(pidFile);
        } catch {
          // Ignore already-removed pid files.
        }
      }
    })();
    return shutdownPromise;
  }

  async function shutdownAndExit(code) {
    await shutdown(server);
    process.exit(code);
  }

  function scheduleIdleShutdown() {
    clearIdleTimer();
    if (idleTimeoutMs <= 0 || draining || shutdownPromise || sockets.size > 0) {
      return;
    }
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (sockets.size === 0) {
        void shutdownAndExit(0);
      }
    }, idleTimeoutMs);
  }

  async function requestShutdown(requesterSocket) {
    const hasOtherClients = [...sockets].some((candidate) => candidate !== requesterSocket && !candidate.destroyed);
    if (!hasOtherClients) {
      await shutdownAndExit(0);
      return;
    }

    draining = true;
    clearIdleTimer();
    // Cancellation uses a separate connection to the same app-server.
    // Keep the listener and its registration until the last client leaves.
    requesterSocket.end();
  }

  async function handleClientMessage(socket, message) {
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
      await requestShutdown(socket);
      return;
    }

    if (message.id === undefined) {
      return;
    }

    const params = message.params ?? {};
    claimRequestThreads(message.method, params, socket);

    try {
      const result = await appClient.request(message.method, params);
      if (message.method === "turn/interrupt" && activeTurns.get(params.threadId) === params.turnId) {
        activeTurns.delete(params.threadId);
      }
      if (socket.destroyed || socket.readableEnded || !sockets.has(socket)) {
        // The worker exited before it could persist the turn ID for SessionEnd.
        // Other clients may still need the shared app-server.
        if (message.method === "turn/start" || message.method === "review/start") {
          const threadId = message.method === "review/start" ? result?.reviewThreadId || params.threadId : params.threadId;
          const turnId = result?.turn?.id;
          if (threadId && turnId) {
            if (!threadOwners.has(threadId)) threadOwners.set(threadId, null);
            await appClient.request("turn/interrupt", { threadId, turnId });
          }
        }
        return;
      }
      claimResponseThreads(message.method, result, socket);
      if (message.method === "turn/start" || message.method === "review/start") {
        const threadId = result?.reviewThreadId || params.threadId;
        if (threadId && result?.turn?.id && result.turn.status === "inProgress") {
          activeTurns.set(threadId, result.turn.id);
        }
      }
      send(socket, { id: message.id, result });
    } catch (error) {
      send(socket, {
        id: message.id,
        error: buildJsonRpcError(error.rpcCode ?? -32000, error.message)
      });
    }
  }

  function handleSocketClosed(socket) {
    if (!sockets.delete(socket)) {
      return;
    }
    releaseSocket(socket);
    if (sockets.size === 0) {
      if (draining) {
        void shutdownAndExit(0);
      } else {
        scheduleIdleShutdown();
      }
    }
  }

  // Let preceding response continuations claim their threads before routing the
  // next line, even if readline emits the entire batch in one synchronous call.
  appClient.setNotificationHandler((message) => queueMicrotask(() => routeNotification(message)));

  const server = net.createServer((socket) => {
    sockets.add(socket);
    clearIdleTimer();
    socket.setEncoding("utf8");
    let buffer = "";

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

        let message;
        try {
          message = JSON.parse(line);
        } catch (error) {
          send(socket, {
            id: null,
            error: buildJsonRpcError(-32700, `Invalid JSON: ${error.message}`)
          });
          continue;
        }

        void handleClientMessage(socket, message);
      }
    });

    socket.on("close", () => {
      handleSocketClosed(socket);
    });

    socket.on("error", () => {
      handleSocketClosed(socket);
    });
  });

  appClient.exitPromise.then(() => {
    if (!shutdownPromise) {
      void shutdownAndExit(1);
    }
  });

  process.on("SIGTERM", () => {
    void shutdownAndExit(0);
  });

  process.on("SIGINT", () => {
    void shutdownAndExit(0);
  });

  server.on("listening", () => {
    if (sockets.size === 0) {
      scheduleIdleShutdown();
    }
  });

  server.listen(listenTarget.path);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
