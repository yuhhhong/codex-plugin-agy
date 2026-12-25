#!/usr/bin/env node
// 源自 openai/codex-plugin-cc，补充闲置超时自动退出以适配无 SessionEnd Hook 的环境。

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { parseArgs } from "./lib/args.mjs";
import { BROKER_BUSY_RPC_CODE, CodexAppServerClient } from "./lib/app-server.mjs";
import { parseBrokerEndpoint } from "./lib/broker-endpoint.mjs";

const STREAMING_METHODS = new Set(["turn/start", "review/start", "thread/compact/start"]);
const IDLE_EXEMPT_METHODS = new Set(["initialize", "initialized", "broker/ping", "account/read", "account/rateLimits/read", "config/read", "model/list"]);
const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const ACTIVE_SOCKET_IDLE_GRACE_MS = 2000;

function safeUnlink(filePath) {
  if (!filePath) {
    return;
  }
  try {
    fs.unlinkSync(filePath);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw error;
    }
  }
}

function extractTurnId(message) {
  if (message?.params?.turnId) {
    return message.params.turnId;
  }
  if (message?.params?.turn?.id) {
    return message.params.turn.id;
  }
  return null;
}

export function buildStreamThreadIds(method, params, result) {
  const threadIds = new Set();
  if (params?.threadId) {
    threadIds.add(params.threadId);
  }
  if (method === "review/start" && result?.reviewThreadId) {
    threadIds.add(result.reviewThreadId);
  }
  return threadIds;
}

export function createBrokerStreamTracker() {
  let activeRequestSocket = null;
  let activeBusinessRequest = false;
  let activeStreamSocket = null;
  let activeStreamThreadIds = null;
  let activeStreamTurnId = null;

  function resetStream() {
    activeStreamSocket = null;
    activeStreamThreadIds = null;
    activeStreamTurnId = null;
  }

  return {
    get activeRequestSocket() {
      return activeRequestSocket;
    },
    get activeStreamSocket() {
      return activeStreamSocket;
    },
    beginRequest(socket, countsAsActivity) {
      activeRequestSocket = socket;
      activeBusinessRequest = countsAsActivity;
    },
    beginStream(socket, method, params, result) {
      activeStreamSocket = socket;
      activeStreamThreadIds = buildStreamThreadIds(method, params, result);
      activeStreamTurnId = result?.turn?.id ?? null;
    },
    endRequest(socket) {
      if (activeRequestSocket === socket) {
        activeRequestSocket = null;
        activeBusinessRequest = false;
      }
    },
    clearNonStreamingError(socket) {
      if (activeStreamSocket === socket) {
        resetStream();
      }
    },
    clearSocketOwnership(socket) {
      let hadBusinessActivity = false;
      if (activeRequestSocket === socket) {
        hadBusinessActivity = hadBusinessActivity || activeBusinessRequest;
        activeRequestSocket = null;
        activeBusinessRequest = false;
      }
      if (activeStreamSocket === socket) {
        hadBusinessActivity = true;
        resetStream();
      }
      return hadBusinessActivity;
    },
    routeNotification(message, deliver) {
      const target = activeRequestSocket ?? activeStreamSocket;
      if (!target) {
        return { delivered: false, streamCompleted: false };
      }
      deliver(target, message);
      if (message.method === "turn/started" && activeStreamSocket === target && !activeStreamTurnId) {
        const threadId = message.params?.threadId ?? null;
        if (!threadId || !activeStreamThreadIds || activeStreamThreadIds.has(threadId)) {
          activeStreamTurnId = extractTurnId(message);
        }
      }
      if (message.method === "turn/completed" && activeStreamSocket === target) {
        const threadId = message.params?.threadId ?? null;
        if (!threadId || !activeStreamThreadIds || activeStreamThreadIds.has(threadId)) {
          const completedTurnId = extractTurnId(message);
          // 已知主 turnId 时，仅当匹配主 turnId 的完成通知才释放流；忽略子 turn 或其他无关 turn 的完成事件。
          const matchesMainTurn = !activeStreamTurnId || !completedTurnId || completedTurnId === activeStreamTurnId;
          if (matchesMainTurn) {
            resetStream();
            if (activeRequestSocket === target) {
              activeRequestSocket = null;
              activeBusinessRequest = false;
            }
            return { delivered: true, streamCompleted: true };
          }
        }
      }
      return { delivered: true, streamCompleted: false };
    }
  };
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
    valueOptions: ["cwd", "pid-file", "endpoint", "idle-timeout-ms"]
  });

  if (!options.endpoint) {
    throw new Error("Missing required --endpoint.");
  }

  const cwd = options.cwd ? path.resolve(process.cwd(), options.cwd) : process.cwd();
  const endpoint = String(options.endpoint);
  const listenTarget = parseBrokerEndpoint(endpoint);
  const pidFile = options["pid-file"] ? path.resolve(options["pid-file"]) : null;
  const idleTimeoutMs = options["idle-timeout-ms"] !== undefined ? Number(options["idle-timeout-ms"]) : DEFAULT_IDLE_TIMEOUT_MS;
  writePidFile(pidFile);

  const appClient = await CodexAppServerClient.connect(cwd, { disableBroker: true });
  const streamTracker = createBrokerStreamTracker();
  let shuttingDown = false;
  let idleTimer = null;
  let lastActivityAt = Date.now();
  const sockets = new Set();

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleShutdown(server) {
    clearIdleTimer();
    if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0 || shuttingDown) {
      return;
    }
    if (streamTracker.activeRequestSocket || streamTracker.activeStreamSocket) {
      return;
    }
    const baseRemaining = Math.max(0, idleTimeoutMs - (Date.now() - lastActivityAt));
    const delayMs = baseRemaining === 0 && sockets.size > 0 ? Math.min(ACTIVE_SOCKET_IDLE_GRACE_MS, idleTimeoutMs) : baseRemaining;
    idleTimer = setTimeout(async () => {
      if (streamTracker.activeRequestSocket || streamTracker.activeStreamSocket || shuttingDown) {
        return;
      }
      if (Date.now() - lastActivityAt < idleTimeoutMs) {
        scheduleIdleShutdown(server);
        return;
      }
      await shutdown(server);
      process.exit(0);
    }, delayMs);
    idleTimer.unref?.();
  }

  function routeNotification(message) {
    const outcome = streamTracker.routeNotification(message, send);
    if (outcome.streamCompleted) {
      lastActivityAt = Date.now();
      scheduleIdleShutdown(server);
    }
  }

  async function shutdown(server) {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    clearIdleTimer();
    for (const socket of sockets) {
      socket.end();
    }
    await appClient.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    if (listenTarget.kind === "unix") {
      safeUnlink(listenTarget.path);
    }
    safeUnlink(pidFile);
  }

  appClient.setNotificationHandler(routeNotification);

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";
    let messageQueue = Promise.resolve();

    async function handleLine(line) {
      if (!line.trim()) {
        return;
      }

      let message;
      try {
        message = JSON.parse(line);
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

      if (message.id !== undefined && message.method === "broker/ping") {
        send(socket, { id: message.id, result: { ok: true } });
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

      const allowInterruptDuringActiveStream =
        isInterruptRequest(message) &&
        streamTracker.activeStreamSocket &&
        streamTracker.activeStreamSocket !== socket &&
        !streamTracker.activeRequestSocket;

      if (
        ((streamTracker.activeRequestSocket && streamTracker.activeRequestSocket !== socket) ||
          (streamTracker.activeStreamSocket && streamTracker.activeStreamSocket !== socket)) &&
        !allowInterruptDuringActiveStream
      ) {
        send(socket, {
          id: message.id,
          error: buildJsonRpcError(BROKER_BUSY_RPC_CODE, "Shared Codex broker is busy.")
        });
        return;
      }

      if (allowInterruptDuringActiveStream) {
        lastActivityAt = Date.now();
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

      const isStreaming = STREAMING_METHODS.has(message.method);
      const countsAsActivity = !IDLE_EXEMPT_METHODS.has(message.method);
      streamTracker.beginRequest(socket, countsAsActivity);
      if (countsAsActivity) {
        lastActivityAt = Date.now();
      }
      clearIdleTimer();

      try {
        const result = await appClient.request(message.method, message.params ?? {});
        send(socket, { id: message.id, result });
        if (isStreaming) {
          streamTracker.beginStream(socket, message.method, message.params ?? {}, result);
        }
      } catch (error) {
        send(socket, {
          id: message.id,
          error: buildJsonRpcError(error.rpcCode ?? -32000, error.message)
        });
        if (!isStreaming) {
          streamTracker.clearNonStreamingError(socket);
        }
      } finally {
        streamTracker.endRequest(socket);
        if (countsAsActivity) {
          lastActivityAt = Date.now();
        }
        if (!streamTracker.activeStreamSocket) {
          scheduleIdleShutdown(server);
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
        messageQueue = messageQueue.then(() => handleLine(line)).catch(() => {});
      }
    });

    function handleSocketDisconnect() {
      sockets.delete(socket);
      if (streamTracker.clearSocketOwnership(socket)) {
        lastActivityAt = Date.now();
      }
      scheduleIdleShutdown(server);
    }

    socket.on("close", handleSocketDisconnect);
    socket.on("error", handleSocketDisconnect);
  });

  process.on("SIGTERM", async () => {
    await shutdown(server);
    process.exit(0);
  });

  process.on("SIGINT", async () => {
    await shutdown(server);
    process.exit(0);
  });

  server.listen(listenTarget.path, () => {
    scheduleIdleShutdown(server);
  });
}

function resolveEntryPath(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

if (process.argv[1] && resolveEntryPath(process.argv[1]) === resolveEntryPath(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
