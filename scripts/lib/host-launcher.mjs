// 常驻宿主启动器：由长期存活的 MCP Server 托管派生后台 worker 与共享 broker，避免 Windows run_command 退出时连带杀死子进程。
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { parseBrokerEndpoint } from "./broker-endpoint.mjs";
import { terminateProcessTree } from "./process.mjs";
import { resolveStateRoot } from "./state.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const LAUNCHERS_DIR_NAME = "launchers";
const ALLOWED_WORKER_SUBCOMMANDS = new Set(["task-worker", "review-worker"]);
const JOB_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const DEFAULT_REQUEST_TIMEOUT_MS = 2000;
const MAX_LAUNCHER_REQUEST_BYTES = 64 * 1024;
const LAUNCHER_SOCKET_TIMEOUT_MS = 5000;
const FORWARDED_ENV_KEYS = [
  "CODEX_COMPANION_SESSION_ID",
  "CODEX_COMPANION_STATE_DIR",
  "CODEX_COMPANION_APP_SERVER_ENDPOINT",
  "CODEX_HOME",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL"
];

export const HOST_LAUNCHER_DISABLE_ENV = "CODEX_COMPANION_DISABLE_HOST_LAUNCHER";

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function safeUnlink(filePath) {
  if (!filePath) {
    return;
  }
  try {
    fs.unlinkSync(filePath);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      // 忽略清理期间的竞态错误。
    }
  }
}

export function resolveLaunchersDir() {
  return path.join(resolveStateRoot(), LAUNCHERS_DIR_NAME);
}

function createLauncherEndpoint(platform = process.platform) {
  const suffix = crypto.randomBytes(6).toString("hex");
  if (platform === "win32") {
    return `pipe:\\\\.\\pipe\\codex-agy-launcher-${process.pid}-${suffix}`;
  }
  return `unix:${path.join(os.tmpdir(), `cxa-l-${process.pid}-${suffix}.sock`)}`;
}

function isPathInside(targetPath, rootDir) {
  if (typeof targetPath !== "string" || !targetPath.trim()) {
    return false;
  }
  const resolvedTarget = path.resolve(targetPath);
  const resolvedRoot = path.resolve(rootDir);
  const normalizedTarget = process.platform === "win32" ? resolvedTarget.toLowerCase() : resolvedTarget;
  const normalizedRoot = process.platform === "win32" ? resolvedRoot.toLowerCase() : resolvedRoot;
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(`${normalizedRoot}${path.sep}`);
}

export function pickForwardedEnv(env = process.env) {
  const overrides = {};
  for (const key of FORWARDED_ENV_KEYS) {
    if (typeof env?.[key] === "string" && env[key].length > 0) {
      overrides[key] = env[key];
    }
  }
  return overrides;
}

function buildSafeChildEnv(envOverrides) {
  const nextEnv = { ...process.env };
  if (envOverrides && typeof envOverrides === "object") {
    for (const key of FORWARDED_ENV_KEYS) {
      if (typeof envOverrides[key] === "string" && envOverrides[key].length > 0) {
        nextEnv[key] = envOverrides[key];
      }
    }
  }
  return nextEnv;
}

export function listActiveLauncherRecords() {
  const dir = resolveLaunchersDir();
  if (!fs.existsSync(dir)) {
    return [];
  }
  const records = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.startsWith("launcher-") || !entry.name.endsWith(".json")) {
      continue;
    }
    const filePath = path.join(dir, entry.name);
    let parsed = null;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch {
      continue;
    }
    if (!parsed || !Number.isInteger(parsed.pid) || !parsed.endpoint || !parsed.token) {
      safeUnlink(filePath);
      continue;
    }
    if (!isPidAlive(parsed.pid)) {
      safeUnlink(filePath);
      continue;
    }
    records.push({ ...parsed, filePath });
  }
  records.sort((left, right) => String(right.createdAt ?? "").localeCompare(String(left.createdAt ?? "")));
  return records;
}

function sendLauncherRequest(record, payload, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let target;
    try {
      target = parseBrokerEndpoint(record.endpoint);
    } catch {
      resolve({ outcome: "unreachable", response: null });
      return;
    }
    const socket = net.createConnection({ path: target.path });
    let settled = false;
    let requestSent = false;
    let buffer = "";
    const finish = (outcome, response = null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve({ outcome, response });
    };
    const timer = setTimeout(() => finish(requestSent ? "uncertain" : "unreachable"), Math.max(200, timeoutMs));
    timer.unref?.();
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      requestSent = true;
      socket.write(`${JSON.stringify({ token: record.token, ...payload })}\n`);
    });
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex === -1) {
        return;
      }
      const line = buffer.slice(0, newlineIndex).trim();
      try {
        const parsed = JSON.parse(line);
        finish(parsed?.ok ? "ok" : "rejected", parsed);
      } catch {
        finish("uncertain", null);
      }
    });
    socket.on("error", () => finish(requestSent ? "uncertain" : "unreachable"));
    socket.on("close", () => finish(requestSent ? "uncertain" : "unreachable"));
  });
}

export async function requestHostLaunch(action, params, options = {}) {
  const env = options.env ?? process.env;
  if (env?.[HOST_LAUNCHER_DISABLE_ENV] === "1") {
    return null;
  }
  const records = listActiveLauncherRecords();
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  for (const record of records) {
    let attempt = await sendLauncherRequest(record, { action, params }, timeoutMs);
    if (attempt.outcome === "ok") {
      return { ...attempt.response, launcherPid: record.pid };
    }
    if (attempt.outcome === "uncertain") {
      // 请求已发出但回包丢失/超时：先向同一宿主幂等重试一次，仍不确定则中止回退以避免重复派生。
      attempt = await sendLauncherRequest(record, { action, params }, timeoutMs);
      if (attempt.outcome === "ok") {
        return { ...attempt.response, launcherPid: record.pid };
      }
      if (attempt.outcome === "uncertain") {
        return { ok: false, uncertain: true, launcherPid: record.pid };
      }
    }
  }
  return null;
}

export async function trySpawnWorkerViaHost({ workerSubcommand, cwd, jobId, logFile = null, env = process.env, timeoutMs } = {}) {
  const response = await requestHostLaunch(
    "spawn-worker",
    { workerSubcommand, cwd, jobId, logFile, envOverrides: pickForwardedEnv(env) },
    { env, timeoutMs }
  );
  if (response?.uncertain) {
    return { status: "uncertain", pid: null, pidStartedAt: null, launcherPid: response.launcherPid ?? null, delegated: true };
  }
  if (!response || !Number.isInteger(response.pid) || response.pid <= 0) {
    return null;
  }
  return {
    status: "spawned",
    pid: response.pid,
    pidStartedAt: Number.isFinite(response.pidStartedAt) ? response.pidStartedAt : null,
    launcherPid: response.launcherPid ?? null,
    delegated: true
  };
}

export async function trySpawnBrokerViaHost({ cwd, endpoint, pidFile, logFile, env = process.env, timeoutMs } = {}) {
  const response = await requestHostLaunch(
    "spawn-broker",
    { cwd, endpoint, pidFile, logFile, envOverrides: pickForwardedEnv(env) },
    { env, timeoutMs }
  );
  if (response?.uncertain) {
    return { status: "uncertain", pid: null, launcherPid: response.launcherPid ?? null, delegated: true };
  }
  if (!response || !Number.isInteger(response.pid) || response.pid <= 0) {
    return null;
  }
  return { status: "spawned", pid: response.pid, launcherPid: response.launcherPid ?? null, delegated: true };
}

export async function tryStopBrokerViaHost({ endpoint, env = process.env, timeoutMs } = {}) {
  if (!endpoint || env?.[HOST_LAUNCHER_DISABLE_ENV] === "1") {
    return null;
  }
  const records = listActiveLauncherRecords();
  const effectiveTimeoutMs = timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  let sawOk = false;
  for (const record of records) {
    const attempt = await sendLauncherRequest(record, { action: "stop-broker", params: { endpoint } }, effectiveTimeoutMs);
    if (attempt.outcome === "ok") {
      sawOk = true;
      if (attempt.response?.found || attempt.response?.stopped) {
        return {
          found: Boolean(attempt.response.found),
          stopped: Boolean(attempt.response.stopped),
          pid: Number.isInteger(attempt.response.pid) ? attempt.response.pid : null,
          launcherPid: record.pid
        };
      }
    }
  }
  return sawOk ? { found: false, stopped: false, pid: null, launcherPid: null } : null;
}

export async function tryQueryWorkerViaHost({ jobId, env = process.env, timeoutMs } = {}) {
  if (!jobId || env?.[HOST_LAUNCHER_DISABLE_ENV] === "1") {
    return null;
  }
  const records = listActiveLauncherRecords();
  const effectiveTimeoutMs = timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  let sawOk = false;
  for (const record of records) {
    const attempt = await sendLauncherRequest(record, { action: "query-worker", params: { jobId } }, effectiveTimeoutMs);
    if (attempt.outcome === "ok") {
      sawOk = true;
      if (attempt.response?.found) {
        return {
          found: true,
          pid: Number.isInteger(attempt.response.pid) ? attempt.response.pid : null,
          alive: Boolean(attempt.response.alive),
          launcherPid: record.pid
        };
      }
    }
  }
  return sawOk ? { found: false, pid: null, alive: false, launcherPid: null } : null;
}

function tokensEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") {
    return false;
  }
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

function openAppendLogFd(logFile, allowedRoots) {
  if (typeof logFile !== "string" || !logFile.trim()) {
    return null;
  }
  const allowed = allowedRoots.some((root) => root && isPathInside(logFile, root));
  if (!allowed) {
    return null;
  }
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  return fs.openSync(logFile, "a");
}

function spawnManagedWorker(params, managedWorkers, launchedWorkersByJobId) {
  const workerSubcommand = String(params?.workerSubcommand ?? "");
  if (!ALLOWED_WORKER_SUBCOMMANDS.has(workerSubcommand)) {
    throw new Error(`Disallowed worker subcommand: ${workerSubcommand}`);
  }
  const jobId = String(params?.jobId ?? "");
  if (!JOB_ID_PATTERN.test(jobId)) {
    throw new Error(`Invalid jobId: ${jobId}`);
  }
  const existing = launchedWorkersByJobId.get(jobId);
  if (existing) {
    return { ok: true, pid: existing.pid, pidStartedAt: null, deduplicated: true };
  }
  const cwd = typeof params?.cwd === "string" && params.cwd.trim() ? path.resolve(params.cwd) : "";
  if (!cwd || !fs.existsSync(cwd)) {
    throw new Error(`Invalid worker cwd: ${cwd}`);
  }
  const scriptPath = path.join(ROOT_DIR, "scripts", "codex-companion.mjs");
  const env = buildSafeChildEnv(params?.envOverrides);
  const logFd = openAppendLogFd(params?.logFile, [resolveStateRoot()]);
  let child;
  try {
    child = spawn(process.execPath, [scriptPath, workerSubcommand, "--cwd", cwd, "--job-id", jobId], {
      cwd,
      env,
      detached: process.platform !== "win32",
      stdio: logFd != null ? ["ignore", "ignore", logFd] : "ignore",
      windowsHide: true
    });
  } finally {
    if (logFd != null) {
      fs.closeSync(logFd);
    }
  }
  child.unref();
  if (child.pid) {
    const entry = { pid: child.pid, jobId };
    managedWorkers.add(entry);
    launchedWorkersByJobId.set(jobId, entry);
    if (launchedWorkersByJobId.size > 256) {
      const oldestKey = launchedWorkersByJobId.keys().next().value;
      if (oldestKey !== undefined) {
        launchedWorkersByJobId.delete(oldestKey);
      }
    }
    child.once("exit", () => managedWorkers.delete(entry));
  }
  return { ok: true, pid: child.pid ?? null, pidStartedAt: null };
}

function spawnManagedBroker(params, managedBrokers, launchedBrokersByEndpoint) {
  const cwd = typeof params?.cwd === "string" && params.cwd.trim() ? path.resolve(params.cwd) : "";
  if (!cwd || !fs.existsSync(cwd)) {
    throw new Error(`Invalid broker cwd: ${cwd}`);
  }
  const endpoint = String(params?.endpoint ?? "");
  parseBrokerEndpoint(endpoint);
  const existing = launchedBrokersByEndpoint.get(endpoint);
  if (existing) {
    return { ok: true, pid: existing.pid, deduplicated: true };
  }
  const pidFile = typeof params?.pidFile === "string" && params.pidFile.trim() ? path.resolve(params.pidFile) : "";
  const logFile = typeof params?.logFile === "string" && params.logFile.trim() ? path.resolve(params.logFile) : "";
  const allowedRoots = [os.tmpdir(), resolveStateRoot()];
  if (!pidFile || !allowedRoots.some((root) => isPathInside(pidFile, root))) {
    throw new Error("Invalid broker pidFile path.");
  }
  const logFd = openAppendLogFd(logFile, allowedRoots);
  const scriptPath = path.join(ROOT_DIR, "scripts", "app-server-broker.mjs");
  const env = buildSafeChildEnv(params?.envOverrides);
  let child;
  try {
    child = spawn(process.execPath, [scriptPath, "serve", "--endpoint", endpoint, "--cwd", cwd, "--pid-file", pidFile], {
      cwd,
      env,
      detached: process.platform !== "win32",
      stdio: logFd != null ? ["ignore", logFd, logFd] : "ignore",
      windowsHide: true
    });
  } finally {
    if (logFd != null) {
      fs.closeSync(logFd);
    }
  }
  child.unref();
  if (child.pid) {
    const entry = { pid: child.pid, endpoint, pidFile };
    managedBrokers.add(entry);
    launchedBrokersByEndpoint.set(endpoint, entry);
    if (launchedBrokersByEndpoint.size > 64) {
      const oldestKey = launchedBrokersByEndpoint.keys().next().value;
      if (oldestKey !== undefined) {
        launchedBrokersByEndpoint.delete(oldestKey);
      }
    }
    child.once("exit", () => managedBrokers.delete(entry));
  }
  return { ok: true, pid: child.pid ?? null };
}

function requestBrokerShutdown(endpoint, timeoutMs = 800) {
  return new Promise((resolve) => {
    let target;
    try {
      target = parseBrokerEndpoint(endpoint);
    } catch {
      resolve(false);
      return;
    }
    const socket = net.createConnection({ path: target.path });
    let settled = false;
    const finish = (value) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), Math.max(100, timeoutMs));
    timer.unref?.();
    socket.on("connect", () => socket.write(`${JSON.stringify({ id: 1, method: "broker/shutdown", params: {} })}\n`));
    socket.on("data", () => finish(true));
    socket.on("error", () => finish(false));
    socket.on("close", () => finish(false));
  });
}

async function stopManagedBroker(params, managedBrokers, launchedBrokersByEndpoint) {
  const endpoint = String(params?.endpoint ?? "");
  parseBrokerEndpoint(endpoint);
  const entry = launchedBrokersByEndpoint.get(endpoint) ?? null;
  if (!entry) {
    return { ok: true, found: false, stopped: false, pid: null };
  }
  let stopped = await requestBrokerShutdown(endpoint).catch(() => false);
  if (!stopped && managedBrokers.has(entry) && isPidAlive(entry.pid)) {
    try {
      terminateProcessTree(entry.pid);
      stopped = true;
    } catch {
      // 忽略已退出进程的清理错误。
    }
  } else if (!managedBrokers.has(entry) || !isPidAlive(entry.pid)) {
    stopped = true;
  }
  if (stopped) {
    managedBrokers.delete(entry);
    launchedBrokersByEndpoint.delete(endpoint);
  }
  return { ok: true, found: true, stopped, pid: entry.pid };
}

function queryManagedWorker(params, managedWorkers, launchedWorkersByJobId) {
  const jobId = String(params?.jobId ?? "");
  if (!JOB_ID_PATTERN.test(jobId)) {
    throw new Error(`Invalid jobId: ${jobId}`);
  }
  const entry = launchedWorkersByJobId.get(jobId) ?? null;
  if (!entry) {
    return { ok: true, found: false, pid: null, alive: false };
  }
  return {
    ok: true,
    found: true,
    pid: entry.pid,
    alive: managedWorkers.has(entry) && isPidAlive(entry.pid)
  };
}

export async function startHostLauncher(options = {}) {
  const endpoint = options.endpoint ?? createLauncherEndpoint(options.platform);
  const listenTarget = parseBrokerEndpoint(endpoint);
  const token = crypto.randomBytes(32).toString("hex");
  const managedWorkers = new Set();
  const managedBrokers = new Set();
  const launchedWorkersByJobId = new Map();
  const launchedBrokersByEndpoint = new Map();
  const activeSockets = new Set();
  const maxRequestBytes = Number.isInteger(options.maxRequestBytes) && options.maxRequestBytes > 0 ? options.maxRequestBytes : MAX_LAUNCHER_REQUEST_BYTES;
  const socketTimeoutMs = Number.isInteger(options.socketTimeoutMs) && options.socketTimeoutMs > 0 ? options.socketTimeoutMs : LAUNCHER_SOCKET_TIMEOUT_MS;

  if (listenTarget.kind === "unix") {
    safeUnlink(listenTarget.path);
  }

  const server = net.createServer((socket) => {
    activeSockets.add(socket);
    socket.once("close", () => activeSockets.delete(socket));
    socket.setEncoding("utf8");
    socket.setTimeout(socketTimeoutMs, () => {
      if (!socket.destroyed) {
        socket.destroy();
      }
    });
    let buffer = "";
    let receivedBytes = 0;
    let handled = false;
    socket.on("data", (chunk) => {
      if (handled) {
        return;
      }
      receivedBytes += Buffer.byteLength(chunk, "utf8");
      if (receivedBytes > maxRequestBytes) {
        handled = true;
        if (!socket.destroyed) {
          socket.end(`${JSON.stringify({ ok: false, error: "Launcher request exceeds maximum size." })}\n`, () => socket.destroy());
        }
        return;
      }
      buffer += chunk;
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex === -1) {
        return;
      }
      handled = true;
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = "";
      void (async () => {
        let reply;
        try {
          const req = JSON.parse(line);
          if (!tokensEqual(req?.token, token)) {
            reply = { ok: false, error: "Unauthorized launcher request." };
          } else if (req.action === "ping") {
            reply = { ok: true, pid: process.pid };
          } else if (req.action === "spawn-worker") {
            reply = spawnManagedWorker(req.params, managedWorkers, launchedWorkersByJobId);
          } else if (req.action === "spawn-broker") {
            reply = spawnManagedBroker(req.params, managedBrokers, launchedBrokersByEndpoint);
          } else if (req.action === "stop-broker") {
            reply = await stopManagedBroker(req.params, managedBrokers, launchedBrokersByEndpoint);
          } else if (req.action === "query-worker") {
            reply = queryManagedWorker(req.params, managedWorkers, launchedWorkersByJobId);
          } else {
            reply = { ok: false, error: `Unsupported launcher action: ${req?.action}` };
          }
        } catch (error) {
          reply = { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
        if (!socket.destroyed) {
          socket.end(`${JSON.stringify(reply)}\n`);
        }
      })();
    });
    socket.on("error", () => {});
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(listenTarget.path, () => {
      server.off("error", reject);
      resolve();
    });
  });
  server.unref();

  const dir = resolveLaunchersDir();
  fs.mkdirSync(dir, { recursive: true });
  const recordFile = path.join(dir, `launcher-${process.pid}.json`);
  const record = { version: 1, pid: process.pid, endpoint, token, createdAt: new Date().toISOString() };
  fs.writeFileSync(recordFile, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });

  let closed = false;
  async function close() {
    if (closed) {
      return;
    }
    closed = true;
    safeUnlink(recordFile);
    for (const socket of [...activeSockets]) {
      if (!socket.destroyed) {
        socket.destroy();
      }
    }
    activeSockets.clear();
    await new Promise((resolve) => {
      const closeTimer = setTimeout(resolve, 1000);
      closeTimer.unref?.();
      server.close(() => {
        clearTimeout(closeTimer);
        resolve();
      });
    });
    if (listenTarget.kind === "unix") {
      safeUnlink(listenTarget.path);
    }
    for (const broker of [...managedBrokers]) {
      const ack = await requestBrokerShutdown(broker.endpoint).catch(() => false);
      if (!ack && isPidAlive(broker.pid)) {
        try {
          terminateProcessTree(broker.pid);
        } catch {
          // 忽略已退出进程的清理错误。
        }
      }
    }
    for (const worker of [...managedWorkers]) {
      if (isPidAlive(worker.pid)) {
        try {
          terminateProcessTree(worker.pid);
        } catch {
          // 忽略已退出进程的清理错误。
        }
      }
    }
    managedBrokers.clear();
    managedWorkers.clear();
  }

  return { endpoint, pid: process.pid, recordFile, close };
}
