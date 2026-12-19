// 源自 openai/codex-plugin-cc，已适配 Antigravity 状态目录解析。
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readProcessStartTimeMs } from "./process.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

const STATE_VERSION = 1;
const STATE_DIR_ENV = "CODEX_COMPANION_STATE_DIR";
const DEFAULT_STATE_ROOT_DIR = path.join(os.homedir(), ".gemini", "config", "plugin-data", "codex-plugin-agy", "state");
const STATE_FILE_NAME = "state.json";
const ANALYTICS_LEDGER_FILE_NAME = "analytics-ledger.jsonl";
const GLOBAL_CONFIG_FILE_NAME = "global-config.json";
const STATE_LOCK_DIR_NAME = ".state.lock";
const GLOBAL_LOCK_DIR_NAME = ".global-config.lock";
const LOCK_OWNER_FILE_NAME = "owner.json";
const STATE_LOCK_TIMEOUT_MS = 3000;
const STATE_LOCK_STALE_MS = 15000;
const STATE_LOCK_HARD_STALE_MS = 60000;
const LOCK_DEAD_OWNER_GRACE_MS = 500;
const LOCK_PID_START_TOLERANCE_MS = 5000;
const JOBS_DIR_NAME = "jobs";
const MAX_JOBS = 50;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function isActiveJobStatus(status) {
  return status === "queued" || status === "running";
}

const TRANSIENT_FS_ERROR_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

function retryFsSync(fn, maxAttempts = 5) {
  let delayMs = 10;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return fn();
    } catch (error) {
      if (attempt >= maxAttempts || !TRANSIENT_FS_ERROR_CODES.has(error?.code)) {
        throw error;
      }
      sleepSync(delayMs);
      delayMs *= 2;
    }
  }
}

function writeJsonAtomic(filePath, payload) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpFile = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmpFile, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  try {
    retryFsSync(() => fs.renameSync(tmpFile, filePath));
  } catch (error) {
    try {
      fs.unlinkSync(tmpFile);
    } catch {
      // 忽略清理临时文件失败。
    }
    throw error;
  }
}

function isLockOwnerAlive(pid) {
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

function readLockOwner(lockDir) {
  const ownerFile = path.join(lockDir, LOCK_OWNER_FILE_NAME);
  if (!fs.existsSync(ownerFile)) {
    return null;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(ownerFile, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function canReclaimLock(lockDir, stat) {
  const owner = readLockOwner(lockDir);
  if (owner && Number.isInteger(owner.pid) && owner.pid > 0) {
    const acquiredAt = Number.isFinite(owner.acquiredAt) ? owner.acquiredAt : stat.mtimeMs;
    const ageMs = Date.now() - acquiredAt;
    if (!isLockOwnerAlive(owner.pid)) {
      return ageMs >= LOCK_DEAD_OWNER_GRACE_MS;
    }
    if (ageMs <= STATE_LOCK_STALE_MS) {
      return false;
    }
    const procStartMs = readProcessStartTimeMs(owner.pid);
    if (Number.isFinite(procStartMs)) {
      if (Number.isFinite(owner.pidStartedAt)) {
        return Math.abs(procStartMs - owner.pidStartedAt) > LOCK_PID_START_TOLERANCE_MS;
      }
      return procStartMs > acquiredAt + 2000;
    }
    return ageMs > STATE_LOCK_HARD_STALE_MS;
  }
  return Date.now() - stat.mtimeMs > STATE_LOCK_STALE_MS;
}

function withLockDir(lockDir, fn) {
  fs.mkdirSync(path.dirname(lockDir), { recursive: true });
  const deadline = Date.now() + STATE_LOCK_TIMEOUT_MS;
  const ownerToken = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const ownerFile = path.join(lockDir, LOCK_OWNER_FILE_NAME);
  let acquired = false;

  while (Date.now() < deadline) {
    try {
      fs.mkdirSync(lockDir);
      acquired = true;
      try {
        const now = Date.now();
        const pidStartedAt = Math.round(now - process.uptime() * 1000);
        fs.writeFileSync(ownerFile, `${JSON.stringify({ pid: process.pid, token: ownerToken, acquiredAt: now, pidStartedAt })}\n`, "utf8");
      } catch {
        // 锁目录已成功独占，owner 写入失败不中断流程。
      }
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") {
        throw error;
      }
      try {
        const stat = fs.statSync(lockDir);
        if (canReclaimLock(lockDir, stat)) {
          fs.rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      sleepSync(15);
    }
  }

  if (!acquired) {
    throw new Error(`Timed out waiting for state lock: ${lockDir}`);
  }

  try {
    return fn();
  } finally {
    try {
      const currentOwner = readLockOwner(lockDir);
      if (!currentOwner || currentOwner.token === ownerToken) {
        retryFsSync(() => fs.rmSync(lockDir, { recursive: true, force: true }), 3);
      }
    } catch {
      // Ignore already-removed lock directory.
    }
  }
}

function withStateLock(cwd, fn) {
  ensureStateDir(cwd);
  return withLockDir(path.join(resolveStateDir(cwd), STATE_LOCK_DIR_NAME), fn);
}

function nowIso() {
  return new Date().toISOString();
}

function normalizeOptionalString(value) {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function normalizeLanguage(value) {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (normalized === "zh" || normalized === "zh-cn") {
    return "zh";
  }
  return "en";
}

function defaultGlobalConfig() {
  return {
    version: STATE_VERSION,
    language: "en",
    defaultModel: null,
    defaultReasoningEffort: null
  };
}

function defaultWorkspaceConfig() {
  return {
    stopReviewGate: false,
    defaultModel: null,
    defaultReasoningEffort: null
  };
}

function defaultState(workspaceRoot = null) {
  return {
    version: STATE_VERSION,
    ...(workspaceRoot ? { workspaceRoot } : {}),
    config: defaultWorkspaceConfig(),
    jobs: []
  };
}

export function resolveStateRoot() {
  const customStateDir = process.env[STATE_DIR_ENV];
  return customStateDir || DEFAULT_STATE_ROOT_DIR;
}

export function resolveStateDir(cwd) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  let canonicalWorkspaceRoot = workspaceRoot;
  try {
    canonicalWorkspaceRoot = fs.realpathSync.native(workspaceRoot);
  } catch {
    canonicalWorkspaceRoot = path.resolve(workspaceRoot);
  }
  if (process.platform === "win32") {
    canonicalWorkspaceRoot = canonicalWorkspaceRoot.replace(/^([a-z]):/, (_, drive) => `${drive.toUpperCase()}:`);
  }

  const slugSource = path.basename(workspaceRoot) || "workspace";
  const slug = slugSource.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";
  const hash = createHash("sha256").update(canonicalWorkspaceRoot).digest("hex").slice(0, 16);
  return path.join(resolveStateRoot(), `${slug}-${hash}`);
}

export function resolveStateFile(cwd) {
  return path.join(resolveStateDir(cwd), STATE_FILE_NAME);
}

export function resolveAnalyticsLedgerFile(cwd) {
  return path.join(resolveStateDir(cwd), ANALYTICS_LEDGER_FILE_NAME);
}

export function resolveJobsDir(cwd) {
  return path.join(resolveStateDir(cwd), JOBS_DIR_NAME);
}

export function ensureStateDir(cwd) {
  fs.mkdirSync(resolveJobsDir(cwd), { recursive: true });
}

export function loadState(cwd) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const stateFile = resolveStateFile(cwd);
  const parsed = readStateFileParsed(stateFile);
  if (!parsed || typeof parsed !== "object") {
    return defaultState(workspaceRoot);
  }
  const jobs = Array.isArray(parsed.jobs) ? parsed.jobs.map((job) => (job && typeof job === "object" ? { ...job } : job)) : [];
  return {
    ...defaultState(workspaceRoot),
    ...parsed,
    workspaceRoot: normalizeOptionalString(parsed.workspaceRoot) ?? workspaceRoot,
    config: {
      ...defaultWorkspaceConfig(),
      ...(parsed.config ?? {})
    },
    jobs
  };
}

function pruneJobs(jobs) {
  const sorted = [...jobs].sort((left, right) => String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")));
  const active = [];
  const terminal = [];
  for (const job of sorted) {
    if (isActiveJobStatus(job?.status)) {
      active.push(job);
    } else {
      terminal.push(job);
    }
  }

  const keptTerminal = terminal.slice(0, MAX_JOBS);
  const prunedJobs = terminal.slice(MAX_JOBS);
  const retainedJobs = [...active, ...keptTerminal].sort((left, right) =>
    String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? ""))
  );
  return { retainedJobs, prunedJobs };
}

function removeFileIfExists(filePath) {
  if (filePath && fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
}

function isTerminalJobStatus(status) {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function normalizeLedgerTokenUsage(raw) {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const inputRaw = Number(raw.inputTokens ?? raw.input_tokens ?? 0);
  const cachedRaw = Number(raw.cachedInputTokens ?? raw.cached_input_tokens ?? 0);
  const outputRaw = Number(raw.outputTokens ?? raw.output_tokens ?? 0);
  const reasoningRaw = Number(raw.reasoningOutputTokens ?? raw.reasoning_output_tokens ?? 0);
  const totalRaw = Number(raw.totalTokens ?? raw.total_tokens ?? 0);
  const inputTokens = Number.isFinite(inputRaw) && inputRaw > 0 ? Math.round(inputRaw) : 0;
  const cachedInputTokens = Number.isFinite(cachedRaw) && cachedRaw > 0 ? Math.round(cachedRaw) : 0;
  const outputTokens = Number.isFinite(outputRaw) && outputRaw > 0 ? Math.round(outputRaw) : 0;
  const reasoningOutputTokens = Number.isFinite(reasoningRaw) && reasoningRaw > 0 ? Math.round(reasoningRaw) : 0;
  const totalTokens = Number.isFinite(totalRaw) && totalRaw > 0 ? Math.round(totalRaw) : inputTokens + outputTokens;
  if (totalTokens <= 0) {
    return null;
  }
  return { inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens, totalTokens };
}

function resolveLedgerFinalDurationMs(job) {
  if (job?.durationMs !== null && job?.durationMs !== undefined && job?.durationMs !== "") {
    const raw = Number(job.durationMs);
    if (Number.isFinite(raw) && raw >= 0) {
      return Math.round(raw);
    }
  }
  const start = Date.parse(job?.startedAt ?? job?.createdAt ?? "");
  const end = Date.parse(job?.completedAt ?? "");
  if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
    return Math.round(end - start);
  }
  return null;
}

export function buildAnalyticsLedgerRecord(job, fallbackWorkspaceRoot = null) {
  if (!job || typeof job !== "object" || typeof job.id !== "string" || !job.id.trim()) {
    return null;
  }
  const kind = normalizeOptionalString(job.kind) ?? normalizeOptionalString(job.jobClass) ?? "task";
  const jobClass = normalizeOptionalString(job.jobClass) ?? (kind === "task" ? "task" : "review");
  const executionMode =
    job.executionMode === "foreground" || job.executionMode === "background" || job.executionMode === "stop-gate"
      ? job.executionMode
      : kind === "stop-gate"
        ? "stop-gate"
        : "foreground";
  const rawFindings = job.findingsCount;
  const findingsCount =
    rawFindings !== null && rawFindings !== undefined && rawFindings !== "" && Number.isFinite(Number(rawFindings)) && Number(rawFindings) >= 0
      ? Math.floor(Number(rawFindings))
      : null;
  return {
    id: job.id.trim(),
    workspaceRoot: normalizeOptionalString(job.workspaceRoot) ?? normalizeOptionalString(fallbackWorkspaceRoot),
    kind,
    jobClass,
    executionMode,
    status: normalizeOptionalString(job.status) ?? "unknown",
    blocked: job.blocked === true,
    verdict: normalizeOptionalString(job.verdict),
    findingsCount,
    model: normalizeOptionalString(job.model),
    reasoningEffort: normalizeOptionalString(job.reasoningEffort),
    durationMs: resolveLedgerFinalDurationMs(job),
    tokenUsage: normalizeLedgerTokenUsage(job.tokenUsage),
    createdAt: normalizeOptionalString(job.createdAt),
    startedAt: normalizeOptionalString(job.startedAt),
    completedAt: normalizeOptionalString(job.completedAt),
    updatedAt: normalizeOptionalString(job.updatedAt) ?? normalizeOptionalString(job.completedAt) ?? normalizeOptionalString(job.createdAt)
  };
}

const LEDGER_CACHE = new Map();
const MAX_LEDGER_CACHE_ENTRIES = 64;
const STATE_FILE_CACHE = new Map();
const MAX_STATE_FILE_CACHE_ENTRIES = 128;
const GLOBAL_CONFIG_CACHE = { filePath: null, mtimeMs: -1, size: -1, data: null };

function writeStateFileCache(stateFile, stat, parsed) {
  STATE_FILE_CACHE.delete(stateFile);
  STATE_FILE_CACHE.set(stateFile, { mtimeMs: stat.mtimeMs, size: stat.size, parsed });
  if (STATE_FILE_CACHE.size > MAX_STATE_FILE_CACHE_ENTRIES) {
    const oldest = STATE_FILE_CACHE.keys().next().value;
    if (oldest !== undefined) {
      STATE_FILE_CACHE.delete(oldest);
    }
  }
}

function readStateFileParsed(stateFile) {
  if (!stateFile) {
    return null;
  }
  let stat;
  try {
    stat = fs.statSync(stateFile);
  } catch {
    STATE_FILE_CACHE.delete(stateFile);
    return null;
  }
  const cached = STATE_FILE_CACHE.get(stateFile);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.parsed;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    writeStateFileCache(stateFile, stat, parsed);
    return parsed;
  } catch {
    STATE_FILE_CACHE.delete(stateFile);
    return null;
  }
}

function writeLedgerCache(ledgerFile, stat, records) {
  LEDGER_CACHE.delete(ledgerFile);
  LEDGER_CACHE.set(ledgerFile, { mtimeMs: stat.mtimeMs, size: stat.size, records });
  if (LEDGER_CACHE.size > MAX_LEDGER_CACHE_ENTRIES) {
    const oldest = LEDGER_CACHE.keys().next().value;
    if (oldest !== undefined) {
      LEDGER_CACHE.delete(oldest);
    }
  }
}

function readLedgerMapFromFile(ledgerFile) {
  if (!ledgerFile || !fs.existsSync(ledgerFile)) {
    LEDGER_CACHE.delete(ledgerFile);
    return new Map();
  }
  let stat;
  try {
    stat = fs.statSync(ledgerFile);
  } catch {
    LEDGER_CACHE.delete(ledgerFile);
    return new Map();
  }
  const cached = LEDGER_CACHE.get(ledgerFile);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return new Map(cached.records);
  }
  const records = new Map();
  let raw = "";
  try {
    raw = fs.readFileSync(ledgerFile, "utf8");
  } catch {
    return records;
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed.id === "string" && parsed.id.trim()) {
        records.set(parsed.id.trim(), parsed);
      }
    } catch {
      // Ignore malformed trailing/corrupted JSONL line.
    }
  }
  writeLedgerCache(ledgerFile, stat, new Map(records));
  return records;
}

function syncAnalyticsLedgerUnlocked(cwd, jobs, workspaceRoot) {
  const terminalRecords = [];
  for (const job of jobs ?? []) {
    if (!isTerminalJobStatus(job?.status)) {
      continue;
    }
    const record = buildAnalyticsLedgerRecord(job, workspaceRoot);
    if (record) {
      terminalRecords.push(record);
    }
  }
  if (terminalRecords.length === 0) {
    return;
  }
  const ledgerFile = resolveAnalyticsLedgerFile(cwd);
  const existing = readLedgerMapFromFile(ledgerFile);
  const toAppend = [];
  for (const record of terminalRecords) {
    const prev = existing.get(record.id);
    if (!prev || JSON.stringify(prev) !== JSON.stringify(record)) {
      toAppend.push(`${JSON.stringify(record)}\n`);
      existing.set(record.id, record);
    }
  }
  if (toAppend.length > 0) {
    fs.appendFileSync(ledgerFile, toAppend.join(""), "utf8");
    try {
      const stat = fs.statSync(ledgerFile);
      writeLedgerCache(ledgerFile, stat, new Map(existing));
    } catch {
      LEDGER_CACHE.delete(ledgerFile);
    }
  }
}

function saveStateUnlocked(cwd, state) {
  ensureStateDir(cwd);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const allJobsBeforePrune = Array.isArray(state.jobs) ? state.jobs : [];
  syncAnalyticsLedgerUnlocked(cwd, allJobsBeforePrune, normalizeOptionalString(state.workspaceRoot) ?? workspaceRoot);
  const { retainedJobs, prunedJobs } = pruneJobs(allJobsBeforePrune);
  const nextState = {
    version: STATE_VERSION,
    workspaceRoot: normalizeOptionalString(state.workspaceRoot) ?? workspaceRoot,
    config: {
      ...defaultWorkspaceConfig(),
      ...(state.config ?? {})
    },
    jobs: retainedJobs
  };

  for (const job of prunedJobs) {
    removeJobFile(resolveJobFile(cwd, job.id));
    removeFileIfExists(job.logFile);
  }

  const stateFile = resolveStateFile(cwd);
  writeJsonAtomic(stateFile, nextState);
  STATE_FILE_CACHE.delete(stateFile);
  return nextState;
}

export function saveState(cwd, state) {
  return withStateLock(cwd, () => saveStateUnlocked(cwd, state));
}

export function updateState(cwd, mutate) {
  return withStateLock(cwd, () => {
    const state = loadState(cwd);
    mutate(state);
    return saveStateUnlocked(cwd, state);
  });
}

export function generateJobId(prefix = "job") {
  const random = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now().toString(36)}-${random}`;
}

export function upsertJob(cwd, jobPatch) {
  return updateState(cwd, (state) => {
    const timestamp = nowIso();
    const existingIndex = state.jobs.findIndex((job) => job.id === jobPatch.id);
    if (existingIndex === -1) {
      state.jobs.unshift({
        createdAt: timestamp,
        updatedAt: timestamp,
        ...jobPatch
      });
      return;
    }
    state.jobs[existingIndex] = {
      ...state.jobs[existingIndex],
      ...jobPatch,
      updatedAt: timestamp
    };
  });
}

export function listJobs(cwd) {
  return loadState(cwd).jobs;
}

export function listAllTrackedJobs() {
  return scanTrackedStateSnapshot({ includeWorkspaces: false }).jobs;
}

export function listAllAnalyticsRecords() {
  const stateRoot = resolveStateRoot();
  if (!fs.existsSync(stateRoot)) {
    return [];
  }

  const merged = new Map();
  for (const entry of fs.readdirSync(stateRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    const dirPath = path.join(stateRoot, entry.name);
    const ledgerFile = path.join(dirPath, ANALYTICS_LEDGER_FILE_NAME);
    const stateFile = path.join(dirPath, STATE_FILE_NAME);

    for (const [id, record] of readLedgerMapFromFile(ledgerFile)) {
      merged.set(id, record);
    }

    const parsed = readStateFileParsed(stateFile);
    if (!parsed || typeof parsed !== "object") {
      continue;
    }
    const wsFallback = normalizeOptionalString(parsed.workspaceRoot);
    if (Array.isArray(parsed.jobs)) {
      for (const job of parsed.jobs) {
        if (!job || typeof job.id !== "string" || !job.id.trim()) {
          continue;
        }
        const wsRoot = normalizeOptionalString(job.workspaceRoot) ?? wsFallback;
        if (!wsRoot) {
          continue;
        }
        // state.json 中的记录保留最新状态（含运行中任务与历史未回填任务），按 id 覆盖台账旧值。
        merged.set(job.id.trim(), { ...job, workspaceRoot: wsRoot });
      }
    }
  }
  return [...merged.values()];
}

export function setConfig(cwd, key, value) {
  return updateState(cwd, (state) => {
    state.config = {
      ...state.config,
      [key]: value
    };
  });
}

export function getConfig(cwd) {
  return loadState(cwd).config;
}

export function writeJobFile(cwd, jobId, payload) {
  ensureStateDir(cwd);
  const jobFile = resolveJobFile(cwd, jobId);
  writeJsonAtomic(jobFile, payload);
  return jobFile;
}

export function readJobFile(jobFile) {
  return JSON.parse(fs.readFileSync(jobFile, "utf8"));
}

function removeJobFile(jobFile) {
  if (fs.existsSync(jobFile)) {
    fs.unlinkSync(jobFile);
  }
}

export function resolveJobLogFile(cwd, jobId) {
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.log`);
}

export function resolveJobFile(cwd, jobId) {
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.json`);
}

export function resolveGlobalConfigFile() {
  return path.join(resolveStateRoot(), GLOBAL_CONFIG_FILE_NAME);
}

export function loadGlobalConfig() {
  const filePath = resolveGlobalConfigFile();
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    GLOBAL_CONFIG_CACHE.filePath = null;
    GLOBAL_CONFIG_CACHE.mtimeMs = -1;
    GLOBAL_CONFIG_CACHE.size = -1;
    GLOBAL_CONFIG_CACHE.data = null;
    return defaultGlobalConfig();
  }
  if (
    GLOBAL_CONFIG_CACHE.filePath === filePath &&
    GLOBAL_CONFIG_CACHE.mtimeMs === stat.mtimeMs &&
    GLOBAL_CONFIG_CACHE.size === stat.size &&
    GLOBAL_CONFIG_CACHE.data
  ) {
    return { ...GLOBAL_CONFIG_CACHE.data };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const data = {
      ...defaultGlobalConfig(),
      language: normalizeLanguage(parsed?.language),
      defaultModel: normalizeOptionalString(parsed?.defaultModel),
      defaultReasoningEffort: normalizeOptionalString(parsed?.defaultReasoningEffort)
    };
    GLOBAL_CONFIG_CACHE.filePath = filePath;
    GLOBAL_CONFIG_CACHE.mtimeMs = stat.mtimeMs;
    GLOBAL_CONFIG_CACHE.size = stat.size;
    GLOBAL_CONFIG_CACHE.data = data;
    return { ...data };
  } catch {
    return defaultGlobalConfig();
  }
}

export function updateGlobalConfig(patch = {}) {
  const lockDir = path.join(resolveStateRoot(), GLOBAL_LOCK_DIR_NAME);
  return withLockDir(lockDir, () => {
    const current = loadGlobalConfig();
    const next = {
      ...current,
      ...(Object.prototype.hasOwnProperty.call(patch, "language") ? { language: normalizeLanguage(patch.language) } : {}),
      ...(Object.prototype.hasOwnProperty.call(patch, "defaultModel") ? { defaultModel: normalizeOptionalString(patch.defaultModel) } : {}),
      ...(Object.prototype.hasOwnProperty.call(patch, "defaultReasoningEffort")
        ? { defaultReasoningEffort: normalizeOptionalString(patch.defaultReasoningEffort) }
        : {})
    };
    writeJsonAtomic(resolveGlobalConfigFile(), next);
    GLOBAL_CONFIG_CACHE.filePath = null;
    GLOBAL_CONFIG_CACHE.data = null;
    return next;
  });
}

export function updateWorkspaceConfig(cwd, patch = {}) {
  return updateState(cwd, (state) => {
    const current = { ...defaultWorkspaceConfig(), ...(state.config ?? {}) };
    state.config = {
      ...current,
      ...(Object.prototype.hasOwnProperty.call(patch, "stopReviewGate") ? { stopReviewGate: Boolean(patch.stopReviewGate) } : {}),
      ...(Object.prototype.hasOwnProperty.call(patch, "defaultModel") ? { defaultModel: normalizeOptionalString(patch.defaultModel) } : {}),
      ...(Object.prototype.hasOwnProperty.call(patch, "defaultReasoningEffort")
        ? { defaultReasoningEffort: normalizeOptionalString(patch.defaultReasoningEffort) }
        : {})
    };
  }).config;
}

export function resolveEffectivePluginConfig(cwd, overrides = {}) {
  const workspaceConfig = getConfig(cwd);
  const globalConfig = loadGlobalConfig();
  const requestedModel = normalizeOptionalString(overrides.model);
  const requestedEffort = normalizeOptionalString(overrides.effort);

  const model = requestedModel ?? workspaceConfig.defaultModel ?? globalConfig.defaultModel ?? null;
  const modelSource = requestedModel
    ? "cli"
    : workspaceConfig.defaultModel
      ? "workspace"
      : globalConfig.defaultModel
        ? "global"
        : "codex";

  const reasoningEffort = requestedEffort ?? workspaceConfig.defaultReasoningEffort ?? globalConfig.defaultReasoningEffort ?? null;
  const reasoningEffortSource = requestedEffort
    ? "cli"
    : workspaceConfig.defaultReasoningEffort
      ? "workspace"
      : globalConfig.defaultReasoningEffort
        ? "global"
        : "codex";

  return {
    stopReviewGate: Boolean(workspaceConfig.stopReviewGate),
    model,
    modelSource,
    reasoningEffort,
    reasoningEffortSource,
    workspaceConfig,
    globalConfig
  };
}

export function scanTrackedStateSnapshot(options = {}) {
  const includeWorkspaces = options.includeWorkspaces !== false;
  const includeJobs = options.includeJobs !== false;
  const stateRoot = resolveStateRoot();
  if (!fs.existsSync(stateRoot)) {
    return { workspaces: [], jobs: [] };
  }

  const workspaces = [];
  const jobs = [];
  for (const entry of fs.readdirSync(stateRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    const dirPath = path.join(stateRoot, entry.name);
    const stateFile = path.join(dirPath, STATE_FILE_NAME);
    const parsed = readStateFileParsed(stateFile);
    if (!parsed || typeof parsed !== "object") {
      continue;
    }
    const parsedJobs = Array.isArray(parsed.jobs) ? parsed.jobs : [];
    if (includeJobs) {
      for (const job of parsedJobs) {
        if (job && typeof job.workspaceRoot === "string" && job.workspaceRoot) {
          jobs.push(job);
        }
      }
    }
    if (includeWorkspaces) {
      const fallbackRoot = parsedJobs.find((job) => typeof job?.workspaceRoot === "string" && job.workspaceRoot)?.workspaceRoot ?? null;
      const workspaceRoot = normalizeOptionalString(parsed.workspaceRoot) ?? fallbackRoot;
      if (!workspaceRoot) {
        continue;
      }
      workspaces.push({
        stateDir: dirPath,
        workspaceRoot,
        name: path.basename(workspaceRoot) || workspaceRoot,
        exists: fs.existsSync(workspaceRoot),
        config: {
          ...defaultWorkspaceConfig(),
          ...(parsed.config ?? {})
        },
        jobCount: parsedJobs.length,
        activeJobCount: parsedJobs.filter((job) => isActiveJobStatus(job?.status)).length,
        lastUpdatedAt: parsedJobs[0]?.updatedAt ?? null
      });
    }
  }

  if (includeWorkspaces) {
    workspaces.sort((left, right) => String(right.lastUpdatedAt ?? "").localeCompare(String(left.lastUpdatedAt ?? "")));
  }
  return { workspaces, jobs };
}

export function listTrackedWorkspaces() {
  return scanTrackedStateSnapshot({ includeJobs: false }).workspaces;
}
