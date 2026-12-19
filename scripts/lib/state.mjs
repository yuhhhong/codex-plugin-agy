// 源自 openai/codex-plugin-cc，已适配 Antigravity 状态目录解析。
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveWorkspaceRoot } from "./workspace.mjs";

const STATE_VERSION = 1;
const STATE_DIR_ENV = "CODEX_COMPANION_STATE_DIR";
const DEFAULT_STATE_ROOT_DIR = path.join(os.homedir(), ".gemini", "config", "plugin-data", "codex-plugin-agy", "state");
const STATE_FILE_NAME = "state.json";
const ANALYTICS_LEDGER_FILE_NAME = "analytics-ledger.jsonl";
const GLOBAL_CONFIG_FILE_NAME = "global-config.json";
const STATE_LOCK_DIR_NAME = ".state.lock";
const GLOBAL_LOCK_DIR_NAME = ".global-config.lock";
const STATE_LOCK_TIMEOUT_MS = 3000;
const STATE_LOCK_STALE_MS = 15000;
const JOBS_DIR_NAME = "jobs";
const MAX_JOBS = 50;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function isActiveJobStatus(status) {
  return status === "queued" || status === "running";
}

function writeJsonAtomic(filePath, payload) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpFile = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmpFile, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  fs.renameSync(tmpFile, filePath);
}

function withLockDir(lockDir, fn) {
  fs.mkdirSync(path.dirname(lockDir), { recursive: true });
  const deadline = Date.now() + STATE_LOCK_TIMEOUT_MS;
  let acquired = false;

  while (Date.now() < deadline) {
    try {
      fs.mkdirSync(lockDir);
      acquired = true;
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") {
        throw error;
      }
      try {
        const stat = fs.statSync(lockDir);
        if (Date.now() - stat.mtimeMs > STATE_LOCK_STALE_MS) {
          fs.rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      sleepSync(15);
    }
  }

  try {
    return fn();
  } finally {
    if (acquired) {
      try {
        fs.rmdirSync(lockDir);
      } catch {
        // Ignore already-removed lock directory.
      }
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
    canonicalWorkspaceRoot = workspaceRoot;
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
  if (!fs.existsSync(stateFile)) {
    return defaultState(workspaceRoot);
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    return {
      ...defaultState(workspaceRoot),
      ...parsed,
      workspaceRoot: normalizeOptionalString(parsed.workspaceRoot) ?? workspaceRoot,
      config: {
        ...defaultWorkspaceConfig(),
        ...(parsed.config ?? {})
      },
      jobs: Array.isArray(parsed.jobs) ? parsed.jobs : []
    };
  } catch {
    return defaultState(workspaceRoot);
  }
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

  writeJsonAtomic(resolveStateFile(cwd), nextState);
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
  const stateRoot = resolveStateRoot();
  if (!fs.existsSync(stateRoot)) {
    return [];
  }

  const jobs = [];
  for (const entry of fs.readdirSync(stateRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    const stateFile = path.join(stateRoot, entry.name, STATE_FILE_NAME);
    if (!fs.existsSync(stateFile)) {
      continue;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      if (Array.isArray(parsed.jobs)) {
        for (const job of parsed.jobs) {
          if (job && typeof job.workspaceRoot === "string" && job.workspaceRoot) {
            jobs.push(job);
          }
        }
      }
    } catch {
      continue;
    }
  }
  return jobs;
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

    if (!fs.existsSync(stateFile)) {
      continue;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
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
    } catch {
      continue;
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
  if (!fs.existsSync(filePath)) {
    return defaultGlobalConfig();
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return {
      ...defaultGlobalConfig(),
      language: normalizeLanguage(parsed?.language),
      defaultModel: normalizeOptionalString(parsed?.defaultModel),
      defaultReasoningEffort: normalizeOptionalString(parsed?.defaultReasoningEffort)
    };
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

export function listTrackedWorkspaces() {
  const stateRoot = resolveStateRoot();
  if (!fs.existsSync(stateRoot)) {
    return [];
  }

  const workspaces = [];
  for (const entry of fs.readdirSync(stateRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    const dirPath = path.join(stateRoot, entry.name);
    const stateFile = path.join(dirPath, STATE_FILE_NAME);
    if (!fs.existsSync(stateFile)) {
      continue;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      const jobs = Array.isArray(parsed.jobs) ? parsed.jobs : [];
      const fallbackRoot = jobs.find((job) => typeof job?.workspaceRoot === "string" && job.workspaceRoot)?.workspaceRoot ?? null;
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
        jobCount: jobs.length,
        activeJobCount: jobs.filter((job) => isActiveJobStatus(job?.status)).length,
        lastUpdatedAt: jobs[0]?.updatedAt ?? null
      });
    } catch {
      continue;
    }
  }

  workspaces.sort((left, right) => String(right.lastUpdatedAt ?? "").localeCompare(String(left.lastUpdatedAt ?? "")));
  return workspaces;
}
