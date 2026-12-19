import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createBrokerEndpoint, parseBrokerEndpoint } from "./broker-endpoint.mjs";
import { trySpawnBrokerViaHost, tryStopBrokerViaHost } from "./host-launcher.mjs";
import { readProcessCommandLine, terminateProcessTree } from "./process.mjs";
import { resolveStateDir } from "./state.mjs";

export const PID_FILE_ENV = "CODEX_COMPANION_APP_SERVER_PID_FILE";
export const LOG_FILE_ENV = "CODEX_COMPANION_APP_SERVER_LOG_FILE";
const BROKER_STATE_FILE = "broker.json";

export function createBrokerSessionDir(prefix = "cxc-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function connectToEndpoint(endpoint) {
  const target = parseBrokerEndpoint(endpoint);
  return net.createConnection({ path: target.path });
}

export async function waitForBrokerEndpoint(endpoint, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const ready = await new Promise((resolve) => {
      const socket = connectToEndpoint(endpoint);
      socket.on("connect", () => {
        socket.end();
        resolve(true);
      });
      socket.on("error", () => resolve(false));
    });
    if (ready) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

export async function sendBrokerShutdown(endpoint, timeoutMs = 1000) {
  return new Promise((resolve) => {
    let socket;
    try {
      socket = connectToEndpoint(endpoint);
    } catch {
      resolve(false);
      return;
    }
    let settled = false;
    let acknowledged = false;
    const finish = (value) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      socket.destroy();
      finish(false);
    }, Math.max(50, timeoutMs));
    timer.unref?.();
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ id: 1, method: "broker/shutdown", params: {} })}\n`);
    });
    socket.on("data", () => {
      acknowledged = true;
      socket.end();
      finish(true);
    });
    socket.on("error", () => finish(acknowledged));
    socket.on("close", () => finish(acknowledged));
  });
}

export function isOwnedBrokerProcess(pid, session, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0 || !session || typeof session !== "object") {
    return false;
  }
  const requireFiles = options.requireFiles !== false;
  if (session.pidFile) {
    if (!fs.existsSync(session.pidFile)) {
      if (requireFiles) {
        return false;
      }
    } else {
      try {
        const recordedPid = fs.readFileSync(session.pidFile, "utf8").trim();
        if (recordedPid !== String(pid)) {
          return false;
        }
      } catch {
        return false;
      }
    }
  }
  if (requireFiles && session.endpoint) {
    try {
      const target = parseBrokerEndpoint(session.endpoint);
      if (target.kind === "unix" && !fs.existsSync(target.path)) {
        return false;
      }
    } catch {
      return false;
    }
  }
  const cmdline = readProcessCommandLine(pid, options);
  if (!cmdline || !cmdline.includes("app-server-broker.mjs") || !/\bserve\b/.test(cmdline)) {
    return false;
  }
  if (typeof session.endpoint === "string" && session.endpoint.trim()) {
    return cmdline.includes(session.endpoint.trim());
  }
  return false;
}

export function spawnBrokerProcess({ scriptPath, cwd, endpoint, pidFile, logFile, env = process.env }) {
  const logFd = fs.openSync(logFile, "a");
  let child;
  try {
    child = spawn(process.execPath, [scriptPath, "serve", "--endpoint", endpoint, "--cwd", cwd, "--pid-file", pidFile], {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", logFd, logFd],
      windowsHide: true
    });
  } finally {
    fs.closeSync(logFd);
  }
  child.unref();
  return child;
}

function resolveBrokerStateFile(cwd) {
  return path.join(resolveStateDir(cwd), BROKER_STATE_FILE);
}

export function loadBrokerSession(cwd) {
  const stateFile = resolveBrokerStateFile(cwd);
  if (!fs.existsSync(stateFile)) {
    return null;
  }

  try {
    return JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch {
    return null;
  }
}

export function saveBrokerSession(cwd, session) {
  const stateDir = resolveStateDir(cwd);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(resolveBrokerStateFile(cwd), `${JSON.stringify(session, null, 2)}\n`, "utf8");
}

function safeUnlink(filePath) {
  if (!filePath) {
    return;
  }
  try {
    fs.unlinkSync(filePath);
  } catch (error) {
    if (error?.code !== "ENOENT" && error?.code !== "EBUSY" && error?.code !== "EPERM") {
      throw error;
    }
  }
}

export function clearBrokerSession(cwd) {
  safeUnlink(resolveBrokerStateFile(cwd));
}

function readBrokerPidFile(pidFile) {
  if (!pidFile || !fs.existsSync(pidFile)) {
    return null;
  }
  try {
    const parsedPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    return Number.isInteger(parsedPid) && parsedPid > 0 ? parsedPid : null;
  } catch {
    return null;
  }
}

async function isBrokerEndpointReady(endpoint) {
  if (!endpoint) {
    return false;
  }
  try {
    return await waitForBrokerEndpoint(endpoint, 150);
  } catch {
    return false;
  }
}

export async function ensureBrokerSession(cwd, options = {}) {
  const existing = loadBrokerSession(cwd);
  if (existing && (await isBrokerEndpointReady(existing.endpoint))) {
    return existing;
  }

  if (existing) {
    teardownBrokerSession({
      endpoint: existing.endpoint ?? null,
      pidFile: existing.pidFile ?? null,
      logFile: existing.logFile ?? null,
      sessionDir: existing.sessionDir ?? null,
      pid: existing.pid ?? null,
      killProcess: options.killProcess ?? null
    });
    clearBrokerSession(cwd);
  }

  const sessionDir = createBrokerSessionDir();
  const endpointFactory = options.createBrokerEndpoint ?? createBrokerEndpoint;
  const endpoint = endpointFactory(sessionDir, options.platform);
  const pidFile = path.join(sessionDir, "broker.pid");
  const logFile = path.join(sessionDir, "broker.log");
  const scriptPath =
    options.scriptPath ??
    fileURLToPath(new URL("../app-server-broker.mjs", import.meta.url));

  const spawnEnv = options.env ?? process.env;
  const trySpawnBroker = options.trySpawnBroker ?? trySpawnBrokerViaHost;
  const tryStopBroker = options.tryStopBroker ?? tryStopBrokerViaHost;
  const delegated = options.scriptPath
    ? null
    : await trySpawnBroker({ cwd, endpoint, pidFile, logFile, env: spawnEnv });
  const child =
    delegated?.status === "uncertain"
      ? { pid: null }
      : delegated?.pid
        ? { pid: delegated.pid }
        : spawnBrokerProcess({
            scriptPath,
            cwd,
            endpoint,
            pidFile,
            logFile,
            env: spawnEnv
          });

  const defaultTimeoutMs = (options.platform ?? process.platform) === "win32" ? 3500 : 2000;
  const ready = await waitForBrokerEndpoint(endpoint, options.timeoutMs ?? defaultTimeoutMs);
  if (!ready) {
    let cleanupPid = child.pid ?? readBrokerPidFile(pidFile);
    let stopped = await sendBrokerShutdown(endpoint, 500).catch(() => false);
    if (!stopped && delegated?.delegated) {
      const hostStop = await tryStopBroker({ endpoint, env: spawnEnv, timeoutMs: 1200 }).catch(() => null);
      if (hostStop?.pid && !cleanupPid) {
        cleanupPid = hostStop.pid;
      }
      if (hostStop?.stopped) {
        stopped = true;
      }
    }
    if (!cleanupPid) {
      cleanupPid = readBrokerPidFile(pidFile);
    }
    const killProcess =
      options.killProcess ??
      ((targetPid) => {
        if (isOwnedBrokerProcess(targetPid, { endpoint, pidFile }, { requireFiles: false })) {
          terminateProcessTree(targetPid);
        }
      });
    teardownBrokerSession({
      endpoint,
      pidFile,
      logFile,
      sessionDir,
      pid: stopped ? null : cleanupPid,
      killProcess
    });
    return null;
  }

  const resolvedPid = child.pid ?? readBrokerPidFile(pidFile);
  const session = {
    endpoint,
    pidFile,
    logFile,
    sessionDir,
    pid: resolvedPid
  };
  saveBrokerSession(cwd, session);
  return session;
}

export function teardownBrokerSession({ endpoint = null, pidFile, logFile, sessionDir = null, pid = null, killProcess = null }) {
  if (Number.isFinite(pid) && killProcess) {
    try {
      killProcess(pid);
    } catch {
      // Ignore missing or already-exited broker processes.
    }
  }

  safeUnlink(pidFile);
  safeUnlink(logFile);

  if (endpoint) {
    try {
      const target = parseBrokerEndpoint(endpoint);
      if (target.kind === "unix") {
        safeUnlink(target.path);
      }
    } catch {
      // Ignore malformed or already-removed broker endpoints during teardown.
    }
  }

  const resolvedSessionDir = sessionDir ?? (pidFile ? path.dirname(pidFile) : logFile ? path.dirname(logFile) : null);
  if (resolvedSessionDir && fs.existsSync(resolvedSessionDir)) {
    try {
      fs.rmdirSync(resolvedSessionDir);
    } catch {
      // Ignore non-empty or missing directories.
    }
  }
}
