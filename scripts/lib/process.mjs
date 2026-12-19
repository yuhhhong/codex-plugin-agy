import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const WINDOWS_CMD_EXT = /\.(?:cmd|bat)$/i;
const WINDOWS_EXE_EXT = /\.(?:exe|com)$/i;
const WINDOWS_RESOLVE_CACHE = new Map();
const MAX_RESOLVE_CACHE = 64;
const PROCESS_INFO_CACHE = new Map();
const PROCESS_INFO_CACHE_TTL_MS = 10_000;
const MAX_PROCESS_INFO_CACHE = 128;

function readCachedProcessInfo(pid) {
  const entry = PROCESS_INFO_CACHE.get(pid);
  if (!entry) {
    return null;
  }
  if (entry.expiresAt <= Date.now()) {
    PROCESS_INFO_CACHE.delete(pid);
    return null;
  }
  return entry.info;
}

function writeCachedProcessInfo(pid, info) {
  PROCESS_INFO_CACHE.delete(pid);
  PROCESS_INFO_CACHE.set(pid, { expiresAt: Date.now() + PROCESS_INFO_CACHE_TTL_MS, info });
  if (PROCESS_INFO_CACHE.size > MAX_PROCESS_INFO_CACHE) {
    const oldest = PROCESS_INFO_CACHE.keys().next().value;
    if (oldest !== undefined) {
      PROCESS_INFO_CACHE.delete(oldest);
    }
  }
}

export function invalidateProcessInfoCache(pid) {
  if (pid === undefined || pid === null) {
    PROCESS_INFO_CACHE.clear();
    return;
  }
  if (Number.isInteger(pid) && pid > 0) {
    PROCESS_INFO_CACHE.delete(pid);
  }
}

function quoteCmdArg(arg) {
  const value = String(arg ?? "");
  if (!value) {
    return '""';
  }
  if (!/[\s"&|<>^()%!]/.test(value)) {
    return value;
  }
  return `"${value.replace(/"/g, '""')}"`;
}

function buildCmdInvocationLine(executable, args) {
  const parts = [quoteCmdArg(executable), ...args.map(quoteCmdArg)];
  return `"${parts.join(" ")}"`;
}

function lookupWindowsExecutable(command, env = process.env) {
  if (typeof command !== "string" || !command.trim()) {
    return null;
  }
  const trimmed = command.trim();
  if (trimmed.includes("\\") || trimmed.includes("/")) {
    return trimmed;
  }
  const pathKey = typeof env?.PATH === "string" ? env.PATH : typeof env?.Path === "string" ? env.Path : "";
  const cacheKey = `${trimmed.toLowerCase()}\0${pathKey}`;
  if (WINDOWS_RESOLVE_CACHE.has(cacheKey)) {
    const cached = WINDOWS_RESOLVE_CACHE.get(cacheKey);
    if (cached && fs.existsSync(cached)) {
      return cached;
    }
    WINDOWS_RESOLVE_CACHE.delete(cacheKey);
  }
  const res = spawnSync("where.exe", [trimmed], {
    env,
    encoding: "utf8",
    stdio: "pipe",
    shell: false,
    windowsHide: true
  });
  let chosen = null;
  if (!res.error && res.status === 0 && res.stdout) {
    const candidates = res.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    chosen =
      candidates.find((item) => WINDOWS_EXE_EXT.test(item)) ??
      candidates.find((item) => WINDOWS_CMD_EXT.test(item)) ??
      candidates[0] ??
      null;
  }
  if (chosen) {
    if (WINDOWS_RESOLVE_CACHE.size >= MAX_RESOLVE_CACHE) {
      const oldest = WINDOWS_RESOLVE_CACHE.keys().next().value;
      if (oldest !== undefined) {
        WINDOWS_RESOLVE_CACHE.delete(oldest);
      }
    }
    WINDOWS_RESOLVE_CACHE.set(cacheKey, chosen);
  }
  return chosen;
}

export function resolveWindowsSpawnSpec(command, args = [], options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return { command, args, shell: false, windowsVerbatimArguments: false };
  }
  if (options.shell !== undefined) {
    return { command, args, shell: options.shell, windowsVerbatimArguments: false };
  }
  const env = options.env ?? process.env;
  const resolved = lookupWindowsExecutable(command, env) ?? command;
  if (WINDOWS_CMD_EXT.test(resolved)) {
    const comspec = env?.ComSpec || env?.COMSPEC || process.env.ComSpec || "cmd.exe";
    return {
      command: comspec,
      args: ["/d", "/s", "/c", buildCmdInvocationLine(resolved, args)],
      shell: false,
      windowsVerbatimArguments: true
    };
  }
  return { command: resolved, args, shell: false, windowsVerbatimArguments: false };
}

export function runCommand(command, args = [], options = {}) {
  const spec = resolveWindowsSpawnSpec(command, args, {
    env: options.env,
    shell: options.shell
  });
  const result = spawnSync(spec.command, spec.args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    input: options.input,
    maxBuffer: options.maxBuffer,
    stdio: options.stdio ?? "pipe",
    shell: spec.shell,
    windowsHide: true,
    ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {})
  });

  return {
    command,
    args,
    status: result.status ?? null,
    signal: result.signal ?? null,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error ?? null
  };
}

export function runCommandChecked(command, args = [], options = {}) {
  const result = runCommand(command, args, options);
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0 || result.signal) {
    throw new Error(formatCommandFailure(result));
  }
  return result;
}

export function binaryAvailable(command, versionArgs = ["--version"], options = {}) {
  const result = runCommand(command, versionArgs, options);
  if (result.error && /** @type {NodeJS.ErrnoException} */ (result.error).code === "ENOENT") {
    return { available: false, detail: "not found" };
  }
  if (result.error) {
    return { available: false, detail: result.error.message };
  }
  if (result.status !== 0 || result.signal) {
    const fallback = result.signal ? `signal ${result.signal}` : `exit ${result.status}`;
    const detail = result.stderr.trim() || result.stdout.trim() || fallback;
    return { available: false, detail };
  }
  return { available: true, detail: result.stdout.trim() || result.stderr.trim() || "ok" };
}

function looksLikeMissingProcessMessage(text) {
  return /not found|no running instance|cannot find|does not exist|no such process/i.test(text);
}

function isProcessAliveSignal(pid, killImpl = process.kill.bind(process)) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    killImpl(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export function terminateProcessTree(pid, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { attempted: false, delivered: false, method: null };
  }
  invalidateProcessInfoCache(pid);

  const platform = options.platform ?? process.platform;
  const runCommandImpl = options.runCommandImpl ?? runCommand;
  const killImpl = options.killImpl ?? process.kill.bind(process);
  const isAliveImpl = options.isAliveImpl ?? ((targetPid) => isProcessAliveSignal(targetPid, killImpl));

  if (platform === "win32") {
    const result = runCommandImpl("taskkill", ["/PID", String(pid), "/T", "/F"], {
      cwd: options.cwd,
      env: options.env,
      shell: false
    });

    if (!result.error && result.status === 0) {
      return { attempted: true, delivered: true, method: "taskkill", result };
    }

    const combinedOutput = `${result.stderr}\n${result.stdout}`.trim();
    if (!result.error && (looksLikeMissingProcessMessage(combinedOutput) || (result.status === 128 && !isAliveImpl(pid)))) {
      return { attempted: true, delivered: false, method: "taskkill", result };
    }

    if (result.error?.code === "ENOENT") {
      try {
        killImpl(pid);
        return { attempted: true, delivered: true, method: "kill" };
      } catch (error) {
        if (error?.code === "ESRCH") {
          return { attempted: true, delivered: false, method: "kill" };
        }
        throw error;
      }
    }

    if (result.error) {
      throw result.error;
    }

    throw new Error(formatCommandFailure(result));
  }

  try {
    killImpl(-pid, "SIGTERM");
    return { attempted: true, delivered: true, method: "process-group" };
  } catch {
    try {
      killImpl(pid, "SIGTERM");
      return { attempted: true, delivered: true, method: "process" };
    } catch (innerError) {
      if (innerError?.code === "ESRCH") {
        return { attempted: true, delivered: false, method: "process" };
      }
      throw innerError;
    }
  }
}

export function readProcessCommandLine(pid, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  if (typeof options.readCommandLine === "function") {
    return options.readCommandLine(pid);
  }
  const platform = options.platform ?? process.platform;
  const runCommandImpl = options.runCommandImpl ?? runCommand;
  if (platform === "linux") {
    try {
      const raw = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
      const text = raw.replace(/\0+/g, " ").trim();
      if (text) {
        return text;
      }
    } catch {
      return null;
    }
  }
  if (platform !== "win32") {
    const res = runCommandImpl("ps", ["-p", String(pid), "-o", "command="]);
    if (res.error || res.status !== 0) {
      return null;
    }
    return res.stdout.trim() || null;
  }
  if (!options.runCommandImpl && !options.platform) {
    const cached = readCachedProcessInfo(pid);
    if (cached) {
      return cached.commandLine;
    }
    return readProcessInfo(pid, options).commandLine;
  }
  const res = runCommandImpl("powershell", [
    "-NoProfile",
    "-Command",
    `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`
  ], { shell: false });
  if (res.error || res.status !== 0) {
    return null;
  }
  return res.stdout.trim() || null;
}

export function readProcessStartTimeMs(pid, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  if (typeof options.readStartTimeMs === "function") {
    return options.readStartTimeMs(pid);
  }
  const platform = options.platform ?? process.platform;
  const runCommandImpl = options.runCommandImpl ?? runCommand;
  if (platform !== "win32") {
    const res = runCommandImpl("ps", ["-p", String(pid), "-o", "lstart="], {
      env: { ...process.env, LC_ALL: "C", LANG: "C" }
    });
    if (res.error || res.status !== 0) {
      return null;
    }
    const parsed = Date.parse(res.stdout.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  const res = runCommandImpl("powershell", [
    "-NoProfile",
    "-Command",
    `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CreationDate.ToUniversalTime().ToString("o")`
  ], { shell: false });
  if (res.error || res.status !== 0) {
    return null;
  }
  const parsed = Date.parse(res.stdout.trim());
  return Number.isFinite(parsed) ? parsed : null;
}

export function readProcessInfo(pid, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { commandLine: null, startTimeMs: null };
  }
  const platform = options.platform ?? process.platform;
  const hasCustomReaders = typeof options.readCommandLine === "function" || typeof options.readStartTimeMs === "function";
  if (platform !== "win32" || hasCustomReaders) {
    return {
      commandLine: readProcessCommandLine(pid, options),
      startTimeMs: readProcessStartTimeMs(pid, options)
    };
  }
  const bypassCache = Boolean(options.bypassCache);
  const canCache = options.useCache === true || (!options.runCommandImpl && !options.platform);
  if (canCache && !bypassCache) {
    const cached = readCachedProcessInfo(pid);
    if (cached) {
      return cached;
    }
  }
  const runCommandImpl = options.runCommandImpl ?? runCommand;
  const psScript = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($p) { [pscustomobject]@{ commandLine = $p.CommandLine; startTime = if ($p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString("o") } else { $null } } | ConvertTo-Json -Compress }`;
  const res = runCommandImpl("powershell", ["-NoProfile", "-Command", psScript], { shell: false });
  if (res.error || res.status !== 0 || !res.stdout.trim()) {
    if (canCache) {
      PROCESS_INFO_CACHE.delete(pid);
    }
    return { commandLine: null, startTimeMs: null };
  }
  try {
    const parsed = JSON.parse(res.stdout.trim());
    const commandLine = typeof parsed?.commandLine === "string" && parsed.commandLine.trim() ? parsed.commandLine.trim() : null;
    const startMs = Date.parse(parsed?.startTime ?? "");
    const info = { commandLine, startTimeMs: Number.isFinite(startMs) ? startMs : null };
    if (canCache) {
      if (commandLine) {
        writeCachedProcessInfo(pid, info);
      } else {
        PROCESS_INFO_CACHE.delete(pid);
      }
    }
    return info;
  } catch {
    if (canCache) {
      PROCESS_INFO_CACHE.delete(pid);
    }
    return { commandLine: null, startTimeMs: null };
  }
}

export function formatCommandFailure(result) {
  const parts = [`${result.command} ${result.args.join(" ")}`.trim()];
  if (result.signal) {
    parts.push(`signal=${result.signal}`);
  } else {
    parts.push(`exit=${result.status}`);
  }
  const stderr = (result.stderr || "").trim();
  const stdout = (result.stdout || "").trim();
  if (stderr) {
    parts.push(stderr);
  } else if (stdout) {
    parts.push(stdout);
  }
  return parts.join(": ");
}
