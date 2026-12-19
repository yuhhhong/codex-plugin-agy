// Codex Monitor 数据聚合与动作处理模块：统一服务于 MCP App 面板与自动化测试。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseBrokerEndpoint } from "./broker-endpoint.mjs";
import { clearBrokerSession, isOwnedBrokerProcess, loadBrokerSession, sendBrokerShutdown, teardownBrokerSession, waitForBrokerEndpoint } from "./broker-lifecycle.mjs";
import { interruptAppServerTurn } from "./codex.mjs";
import { clearRuntimeCache, probeCodexRuntime } from "./codex-runtime.mjs";
import { readFileTailUtf8 } from "./fs.mjs";
import { inspectJobProcessOwnership, isPidAlive, readJobProgressPreview, sortJobsNewestFirst } from "./job-control.mjs";
import { terminateProcessTree } from "./process.mjs";
import {
  listAllAnalyticsRecords,
  listAllTrackedJobs,
  loadGlobalConfig,
  readJobFile,
  resolveEffectivePluginConfig,
  resolveJobFile,
  resolveStateRoot,
  scanTrackedStateSnapshot,
  updateGlobalConfig,
  updateState,
  updateWorkspaceConfig,
  writeJobFile
} from "./state.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3 };
const MAX_LOG_TAIL_CHARS = 32_000;

function normalizeWorkspacePath(dir) {
  const resolved = path.resolve(resolveWorkspaceRoot(dir));
  let canonical = resolved;
  try {
    canonical = fs.realpathSync.native(resolved);
  } catch {
    canonical = resolved;
  }
  return process.platform === "win32" ? canonical.replace(/^([a-z]):/, (_, drive) => `${drive.toUpperCase()}:`) : canonical;
}

export { inspectJobProcessOwnership };

function normalizeExecutionMode(job) {
  if (job?.executionMode === "foreground" || job?.executionMode === "background" || job?.executionMode === "stop-gate") {
    return job.executionMode;
  }
  if (job?.kind === "stop-gate") {
    return "stop-gate";
  }
  return "foreground";
}

function isTerminalStatus(status) {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function computeFinalDurationMs(job) {
  if (!isTerminalStatus(job?.status)) {
    return null;
  }
  if (job?.finalDurationMs !== undefined) {
    return Number.isFinite(job.finalDurationMs) && job.finalDurationMs >= 0 ? Math.round(job.finalDurationMs) : null;
  }
  if (job?.durationMs !== null && job?.durationMs !== undefined && job?.durationMs !== "") {
    const raw = Number(job.durationMs);
    if (Number.isFinite(raw) && raw >= 0) {
      return Math.round(raw);
    }
  }
  const start = Date.parse(job?.startedAt ?? job?.createdAt ?? "");
  const end = Date.parse(job?.completedAt ?? "");
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    return null;
  }
  return Math.round(end - start);
}

function computeDurationMs(job) {
  if (job?.durationMs !== null && job?.durationMs !== undefined && job?.durationMs !== "") {
    const raw = Number(job.durationMs);
    if (Number.isFinite(raw) && raw >= 0) {
      return Math.round(raw);
    }
  }
  const start = Date.parse(job?.startedAt ?? job?.createdAt ?? "");
  if (!Number.isFinite(start)) {
    return null;
  }
  const end = job?.completedAt ? Date.parse(job.completedAt) : Date.now();
  if (!Number.isFinite(end) || end < start) {
    return null;
  }
  return Math.round(end - start);
}

function parseJobTokenUsage(job) {
  const raw = job?.tokenUsage;
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const inputRaw = Number(raw.inputTokens ?? raw.input_tokens ?? 0);
  const cachedRaw = Number(raw.cachedInputTokens ?? raw.cached_input_tokens ?? 0);
  const outputRaw = Number(raw.outputTokens ?? raw.output_tokens ?? 0);
  const totalRaw = Number(raw.totalTokens ?? raw.total_tokens ?? 0);
  const inputTokens = Number.isFinite(inputRaw) && inputRaw > 0 ? Math.round(inputRaw) : 0;
  const cachedInputTokens = Number.isFinite(cachedRaw) && cachedRaw > 0 ? Math.round(cachedRaw) : 0;
  const outputTokens = Number.isFinite(outputRaw) && outputRaw > 0 ? Math.round(outputRaw) : 0;
  const totalTokens = Number.isFinite(totalRaw) && totalRaw > 0 ? Math.round(totalRaw) : inputTokens + outputTokens;
  if (totalTokens <= 0) {
    return null;
  }
  return { inputTokens, cachedInputTokens, outputTokens, totalTokens };
}

function resolveAnalyticsCategory(job) {
  const mode = normalizeExecutionMode(job);
  if (mode === "stop-gate" || job?.kind === "stop-gate") {
    return "stop-gate";
  }
  if (job?.kind === "task" || job?.jobClass === "task") {
    return "task";
  }
  return "review";
}

function formatLocalDateKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function getLocalDayStartMs(ms, offsetDays = 0) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + offsetDays).getTime();
}

function resolveJobTimestampMs(job) {
  const candidates = [job?.completedAt, job?.startedAt, job?.createdAt, job?.updatedAt];
  for (const raw of candidates) {
    const ts = Date.parse(raw ?? "");
    if (Number.isFinite(ts)) {
      return ts;
    }
  }
  return null;
}

function computeStaleDurationMs(job) {
  if (job?.durationMs !== null && job?.durationMs !== undefined && job?.durationMs !== "") {
    const raw = Number(job.durationMs);
    if (Number.isFinite(raw) && raw >= 0) {
      return Math.round(raw);
    }
  }
  const start = Date.parse(job?.startedAt ?? job?.createdAt ?? "");
  const end = Date.parse(job?.completedAt ?? job?.updatedAt ?? "");
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    return null;
  }
  return Math.round(end - start);
}

function summarizeJobForPanel(job, options = {}) {
  const active = job?.status === "queued" || job?.status === "running";
  const alive = active ? (job?.pid ? isPidAlive(job.pid) && inspectJobProcessOwnership(job.pid, job) !== "foreign" : true) : false;
  const keepActive = active && (alive || job?.remoteInterruptPending === true);
  const executionMode = normalizeExecutionMode(job);
  const includeProgress = options.includeProgress !== false;
  const progressPreview = active && includeProgress ? readJobProgressPreview(job.logFile, 3) : [];
  const staleDead = active && !keepActive;
  const fallbackDeadError =
    staleDead && !job.errorMessage
      ? job.status === "queued"
        ? `Background worker exited unexpectedly before starting (PID ${job.pid} is no longer running).`
        : `Worker process exited unexpectedly before completion (PID ${job.pid} is no longer running).`
      : null;
  return {
    id: job.id,
    title: job.title ?? "Codex Job",
    kind: job.kind ?? job.jobClass ?? "task",
    jobClass: job.jobClass ?? (job.kind === "task" ? "task" : "review"),
    executionMode,
    status: staleDead ? "failed" : job.status ?? "unknown",
    alive,
    phase: staleDead ? "failed" : job.phase ?? (job.status === "completed" ? "done" : job.status ?? "unknown"),
    workspaceRoot: job.workspaceRoot ?? null,
    workspaceName: job.workspaceRoot ? path.basename(job.workspaceRoot) || job.workspaceRoot : "unknown",
    sessionId: job.sessionId ?? null,
    write: Boolean(job.write),
    model: job.model ?? null,
    reasoningEffort: job.reasoningEffort ?? null,
    summary: job.summary ?? "",
    errorMessage: job.errorMessage ?? fallbackDeadError,
    verdict: job.verdict ?? null,
    blocked: job.blocked === true,
    findingsCount: typeof job.findingsCount === "number" ? job.findingsCount : null,
    tokenUsage: job.tokenUsage ?? null,
    durationMs: active && !keepActive ? computeStaleDurationMs(job) : computeDurationMs(job),
    finalDurationMs: active && !keepActive ? null : computeFinalDurationMs(job),
    threadId: job.threadId ?? null,
    turnId: job.turnId ?? null,
    transport: job.transport ?? null,
    canResume: Boolean(job.threadId && (job.jobClass === "task" || job.kind === "task")),
    createdAt: job.createdAt ?? null,
    startedAt: job.startedAt ?? null,
    completedAt: job.completedAt ?? null,
    updatedAt: job.updatedAt ?? job.completedAt ?? job.createdAt ?? null,
    progressPreview
  };
}

function extractFindingsFromStoredJob(stored) {
  const candidates = [
    stored?.result?.result?.findings,
    stored?.result?.findings
  ];
  const rawList = candidates.find((item) => Array.isArray(item)) ?? [];
  return rawList
    .filter((item) => item && typeof item === "object")
    .map((item, index) => ({
      index,
      severity: String(item.severity ?? "medium").toLowerCase(),
      title: String(item.title ?? "Untitled finding"),
      body: String(item.body ?? ""),
      file: String(item.file ?? ""),
      lineStart: Number.isFinite(Number(item.line_start)) ? Number(item.line_start) : null,
      lineEnd: Number.isFinite(Number(item.line_end)) ? Number(item.line_end) : null,
      confidence: Number.isFinite(Number(item.confidence)) ? Number(item.confidence) : null,
      recommendation: typeof item.recommendation === "string" ? item.recommendation : ""
    }))
    .sort((left, right) => (SEVERITY_ORDER[left.severity] ?? 99) - (SEVERITY_ORDER[right.severity] ?? 99));
}

function createCategoryAccumulator(key) {
  return {
    key,
    count: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    durationSum: 0,
    durationCount: 0,
    totalTokens: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    tokenTrackedJobs: 0,
    totalFindings: 0,
    blockedRuns: 0
  };
}

function finalizeCategoryAccumulator(acc) {
  const settled = acc.completed + acc.failed;
  return {
    key: acc.key,
    count: acc.count,
    completed: acc.completed,
    failed: acc.failed,
    cancelled: acc.cancelled,
    successRate: settled > 0 ? Math.round((acc.completed / settled) * 100) : null,
    avgDurationMs: acc.durationCount > 0 ? Math.round(acc.durationSum / acc.durationCount) : null,
    totalDurationMs: acc.durationSum,
    totalTokens: acc.totalTokens,
    inputTokens: acc.inputTokens,
    cachedInputTokens: acc.cachedInputTokens,
    outputTokens: acc.outputTokens,
    cacheHitRate: acc.inputTokens > 0 ? Math.min(100, Math.round((acc.cachedInputTokens / acc.inputTokens) * 100)) : null,
    tokenTrackedJobs: acc.tokenTrackedJobs,
    avgTokens: acc.tokenTrackedJobs > 0 ? Math.round(acc.totalTokens / acc.tokenTrackedJobs) : null,
    totalFindings: acc.totalFindings,
    blockedRuns: acc.blockedRuns,
    blockRate: acc.key === "stop-gate" && acc.completed > 0 ? Math.round((acc.blockedRuns / acc.completed) * 100) : null
  };
}

function buildDailyAnalyticsSeries(jobs, nowMs, days = 84) {
  const buckets = new Map();
  for (let i = 0; i < days; i += 1) {
    const key = formatLocalDateKey(getLocalDayStartMs(nowMs, i - (days - 1)));
    buckets.set(key, {
      date: key,
      count: 0,
      taskCount: 0,
      reviewCount: 0,
      gateCount: 0,
      totalTokens: 0,
      taskTokens: 0,
      reviewTokens: 0,
      gateTokens: 0,
      tokenTrackedJobs: 0,
      durationSum: 0,
      durationCount: 0
    });
  }
  for (const job of jobs) {
    const ts = resolveJobTimestampMs(job);
    if (!Number.isFinite(ts)) {
      continue;
    }
    const dayBucket = buckets.get(formatLocalDateKey(ts));
    if (!dayBucket) {
      continue;
    }
    const category = resolveAnalyticsCategory(job);
    const usage = parseJobTokenUsage(job);
    const finalDur = computeFinalDurationMs(job);
    dayBucket.count += 1;
    if (category === "task") {
      dayBucket.taskCount += 1;
    } else if (category === "stop-gate") {
      dayBucket.gateCount += 1;
    } else {
      dayBucket.reviewCount += 1;
    }
    if (usage) {
      dayBucket.totalTokens += usage.totalTokens;
      dayBucket.tokenTrackedJobs += 1;
      if (category === "task") {
        dayBucket.taskTokens += usage.totalTokens;
      } else if (category === "stop-gate") {
        dayBucket.gateTokens += usage.totalTokens;
      } else {
        dayBucket.reviewTokens += usage.totalTokens;
      }
    }
    if (finalDur !== null) {
      dayBucket.durationSum += finalDur;
      dayBucket.durationCount += 1;
    }
  }
  return [...buckets.values()].map((entry) => ({
    date: entry.date,
    count: entry.count,
    taskCount: entry.taskCount,
    reviewCount: entry.reviewCount,
    gateCount: entry.gateCount,
    totalTokens: entry.totalTokens,
    taskTokens: entry.taskTokens,
    reviewTokens: entry.reviewTokens,
    gateTokens: entry.gateTokens,
    tokenTrackedJobs: entry.tokenTrackedJobs,
    avgDurationMs: entry.durationCount > 0 ? Math.round(entry.durationSum / entry.durationCount) : null
  }));
}

function computeAnalyticsCore(jobs, nowMs, options = {}) {
  const totalJobs = jobs.length;
  const activeJobs = jobs.filter((job) => job.status === "running" || job.status === "queued").length;
  const completedJobs = jobs.filter((job) => job.status === "completed").length;
  const failedJobs = jobs.filter((job) => job.status === "failed").length;
  const cancelledJobs = jobs.filter((job) => job.status === "cancelled").length;
  const settledCount = completedJobs + failedJobs;
  const successRate = settledCount > 0 ? Math.round((completedJobs / settledCount) * 100) : null;

  let durationSum = 0;
  let durationCount = 0;
  let totalTokens = 0;
  let totalInputTokens = 0;
  let totalCachedInputTokens = 0;
  let totalOutputTokens = 0;
  let tokenTrackedJobs = 0;
  let totalFindings = 0;

  const byMode = { foreground: 0, background: 0, "stop-gate": 0 };
  const byKind = { review: 0, "adversarial-review": 0, "stop-gate": 0, task: 0 };
  const categoryAccs = {
    task: createCategoryAccumulator("task"),
    review: createCategoryAccumulator("review"),
    "stop-gate": createCategoryAccumulator("stop-gate")
  };
  const workspaceMap = new Map();
  const matrixMap = new Map();

  for (const job of jobs) {
    const mode = normalizeExecutionMode(job);
    const category = resolveAnalyticsCategory(job);
    const finalDur = computeFinalDurationMs(job);
    const usage = parseJobTokenUsage(job);
    const rawFindings = job?.findingsCount;
    const findings =
      rawFindings !== null && rawFindings !== undefined && rawFindings !== "" && Number.isFinite(Number(rawFindings)) && Number(rawFindings) > 0
        ? Math.floor(Number(rawFindings))
        : 0;

    byMode[mode] = (byMode[mode] ?? 0) + 1;
    const kindKey = byKind[job.kind] !== undefined ? job.kind : job.jobClass === "task" ? "task" : "review";
    byKind[kindKey] += 1;

    if (finalDur !== null) {
      durationSum += finalDur;
      durationCount += 1;
    }
    if (usage) {
      totalTokens += usage.totalTokens;
      totalInputTokens += usage.inputTokens;
      totalCachedInputTokens += usage.cachedInputTokens;
      totalOutputTokens += usage.outputTokens;
      tokenTrackedJobs += 1;
    }
    totalFindings += findings;

    const cat = categoryAccs[category];
    cat.count += 1;
    if (job.status === "completed") {
      cat.completed += 1;
    } else if (job.status === "failed") {
      cat.failed += 1;
    } else if (job.status === "cancelled") {
      cat.cancelled += 1;
    }
    if (finalDur !== null) {
      cat.durationSum += finalDur;
      cat.durationCount += 1;
    }
    if (usage) {
      cat.totalTokens += usage.totalTokens;
      cat.inputTokens += usage.inputTokens;
      cat.cachedInputTokens += usage.cachedInputTokens;
      cat.outputTokens += usage.outputTokens;
      cat.tokenTrackedJobs += 1;
    }
    cat.totalFindings += findings;
    if (category === "stop-gate" && job.status === "completed" && job.blocked) {
      cat.blockedRuns += 1;
    }

    const wsKey = job.workspaceRoot
      ? (options.cachedWorkspaceKey ? options.cachedWorkspaceKey(job.workspaceRoot) : normalizeWorkspacePath(job.workspaceRoot))
      : "(unknown)";
    const wsName = job.workspaceName || (job.workspaceRoot ? path.basename(job.workspaceRoot) || job.workspaceRoot : "unknown");
    const wsBucket = workspaceMap.get(wsKey) ?? {
      workspaceRoot: job.workspaceRoot ?? null,
      workspaceName: wsName,
      count: 0,
      completed: 0,
      failed: 0,
      byCategory: { task: 0, review: 0, "stop-gate": 0 },
      durationSum: 0,
      durationCount: 0,
      totalTokens: 0,
      tokenTrackedJobs: 0,
      totalFindings: 0,
      gateTotalRuns: 0,
      gateBlockedRuns: 0
    };
    wsBucket.count += 1;
    wsBucket.byCategory[category] += 1;
    if (job.status === "completed") {
      wsBucket.completed += 1;
    } else if (job.status === "failed") {
      wsBucket.failed += 1;
    }
    if (finalDur !== null) {
      wsBucket.durationSum += finalDur;
      wsBucket.durationCount += 1;
    }
    if (usage) {
      wsBucket.totalTokens += usage.totalTokens;
      wsBucket.tokenTrackedJobs += 1;
    }
    wsBucket.totalFindings += findings;
    if (category === "stop-gate" && job.status === "completed") {
      wsBucket.gateTotalRuns += 1;
      if (job.blocked) {
        wsBucket.gateBlockedRuns += 1;
      }
    }
    workspaceMap.set(wsKey, wsBucket);

    const modelKey = job.model || "(Codex Default)";
    const effortKey = job.reasoningEffort || "(Default)";
    const composite = `${modelKey}\0${effortKey}`;
    const bucket = matrixMap.get(composite) ?? {
      model: modelKey,
      effort: effortKey,
      count: 0,
      completed: 0,
      failed: 0,
      durationSum: 0,
      durationCount: 0,
      tokensSum: 0,
      tokenTrackedJobs: 0,
      findingsSum: 0
    };
    bucket.count += 1;
    if (job.status === "completed") {
      bucket.completed += 1;
    } else if (job.status === "failed") {
      bucket.failed += 1;
    }
    if (finalDur !== null) {
      bucket.durationSum += finalDur;
      bucket.durationCount += 1;
    }
    if (usage) {
      bucket.tokensSum += usage.totalTokens;
      bucket.tokenTrackedJobs += 1;
    }
    bucket.findingsSum += findings;
    matrixMap.set(composite, bucket);
  }

  const byCategory = {
    task: finalizeCategoryAccumulator(categoryAccs.task),
    review: finalizeCategoryAccumulator(categoryAccs.review),
    "stop-gate": finalizeCategoryAccumulator(categoryAccs["stop-gate"])
  };

  const byWorkspace = [...workspaceMap.values()]
    .map((entry) => ({
      workspaceRoot: entry.workspaceRoot,
      workspaceName: entry.workspaceName,
      count: entry.count,
      completed: entry.completed,
      failed: entry.failed,
      successRate: entry.completed + entry.failed > 0 ? Math.round((entry.completed / (entry.completed + entry.failed)) * 100) : null,
      byCategory: entry.byCategory,
      totalTokens: entry.totalTokens,
      tokenTrackedJobs: entry.tokenTrackedJobs,
      avgTokens: entry.tokenTrackedJobs > 0 ? Math.round(entry.totalTokens / entry.tokenTrackedJobs) : null,
      avgDurationMs: entry.durationCount > 0 ? Math.round(entry.durationSum / entry.durationCount) : null,
      totalFindings: entry.totalFindings,
      gateTotalRuns: entry.gateTotalRuns,
      gateBlockedRuns: entry.gateBlockedRuns
    }))
    .sort((left, right) => right.totalTokens - left.totalTokens || right.count - left.count);

  const modelEffortMatrix = [...matrixMap.values()]
    .map((entry) => ({
      model: entry.model,
      effort: entry.effort,
      count: entry.count,
      successRate: entry.completed + entry.failed > 0 ? Math.round((entry.completed / (entry.completed + entry.failed)) * 100) : null,
      avgDurationMs: entry.durationCount > 0 ? Math.round(entry.durationSum / entry.durationCount) : null,
      totalTokens: entry.tokensSum,
      tokenTrackedJobs: entry.tokenTrackedJobs,
      avgTokens: entry.tokenTrackedJobs > 0 ? Math.round(entry.tokensSum / entry.tokenTrackedJobs) : null,
      totalFindings: entry.findingsSum
    }))
    .sort((left, right) => right.count - left.count);

  const gateJobs = jobs.filter((job) => resolveAnalyticsCategory(job) === "stop-gate");
  const gateCompletedJobs = gateJobs.filter((job) => job.status === "completed");
  const gateBlockedCount = gateCompletedJobs.filter((job) => job.blocked).length;
  const gateBlockRate = gateCompletedJobs.length > 0 ? Math.round((gateBlockedCount / gateCompletedJobs.length) * 100) : null;

  return {
    totalJobs,
    activeJobs,
    completedJobs,
    failedJobs,
    cancelledJobs,
    successRate,
    avgDurationMs: durationCount > 0 ? Math.round(durationSum / durationCount) : null,
    totalTokens,
    totalInputTokens,
    totalCachedInputTokens,
    totalOutputTokens,
    cacheHitRate: totalInputTokens > 0 ? Math.min(100, Math.round((totalCachedInputTokens / totalInputTokens) * 100)) : null,
    tokenTrackedJobs,
    avgTokens: tokenTrackedJobs > 0 ? Math.round(totalTokens / tokenTrackedJobs) : null,
    totalFindings,
    byMode,
    byKind,
    byCategory,
    byWorkspace,
    modelEffortMatrix,
    stopGate: {
      totalRuns: gateCompletedJobs.length,
      blockedRuns: gateBlockedCount,
      approvedRuns: Math.max(0, gateCompletedJobs.length - gateBlockedCount),
      blockRate: gateBlockRate,
      recentRuns: options.includeRecentGate === false ? [] : gateJobs.slice(0, 12)
    }
  };
}

function filterJobsByDays(jobs, nowMs, days) {
  const cutoffMs = getLocalDayStartMs(nowMs, -(days - 1));
  return jobs.filter((job) => {
    const ts = resolveJobTimestampMs(job);
    return Number.isFinite(ts) && ts >= cutoffMs;
  });
}

function toCompactAnalyticsRecord(job, cachedWorkspaceKey = null) {
  const ts = resolveJobTimestampMs(job);
  const usage = parseJobTokenUsage(job);
  const rawFindings = job?.findingsCount;
  const findings =
    rawFindings !== null && rawFindings !== undefined && rawFindings !== "" && Number.isFinite(Number(rawFindings)) && Number(rawFindings) > 0
      ? Math.floor(Number(rawFindings))
      : 0;
  const workspaceKey = job?.workspaceRoot ? (cachedWorkspaceKey ? cachedWorkspaceKey(job.workspaceRoot) : normalizeWorkspacePath(job.workspaceRoot)) : null;
  return {
    ts: Number.isFinite(ts) ? ts : null,
    date: Number.isFinite(ts) ? formatLocalDateKey(ts) : null,
    category: resolveAnalyticsCategory(job),
    status: job?.status ?? "unknown",
    blocked: job?.status === "completed" && job?.blocked === true,
    findings,
    workspaceKey,
    workspaceRoot: job?.workspaceRoot ?? null,
    workspaceName: job?.workspaceName || (job?.workspaceRoot ? path.basename(job.workspaceRoot) || job.workspaceRoot : "unknown"),
    durationMs: computeFinalDurationMs(job),
    totalTokens: usage ? usage.totalTokens : 0,
    inputTokens: usage ? usage.inputTokens : 0,
    cachedInputTokens: usage ? usage.cachedInputTokens : 0,
    outputTokens: usage ? usage.outputTokens : 0
  };
}

export function buildAnalyticsSummary(jobs, options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const list = Array.isArray(jobs) ? jobs : [];
  const mode = options.mode ?? "full";
  if (mode === "records") {
    return {
      nowMs,
      totalJobs: list.length,
      activeJobs: list.filter((job) => job.status === "running" || job.status === "queued").length,
      records: list.map((job) => toCompactAnalyticsRecord(job, options.cachedWorkspaceKey))
    };
  }
  if (mode === "summary") {
    return {
      nowMs,
      totalJobs: list.length,
      activeJobs: list.filter((job) => job.status === "running" || job.status === "queued").length
    };
  }
  const wsKeyCache = new Map();
  const cachedWorkspaceKey =
    options.cachedWorkspaceKey ??
    ((dir) => {
      if (!dir) {
        return null;
      }
      if (!wsKeyCache.has(dir)) {
        wsKeyCache.set(dir, normalizeWorkspacePath(dir));
      }
      return wsKeyCache.get(dir);
    });
  const allCore = computeAnalyticsCore(list, nowMs, { cachedWorkspaceKey });
  const last7Core = computeAnalyticsCore(filterJobsByDays(list, nowMs, 7), nowMs, { cachedWorkspaceKey });
  const last30Core = computeAnalyticsCore(filterJobsByDays(list, nowMs, 30), nowMs, { cachedWorkspaceKey });
  const daily = buildDailyAnalyticsSeries(list, nowMs, Number.isFinite(options.dailyDays) ? options.dailyDays : 84);
  const records = list.map((job) => toCompactAnalyticsRecord(job, cachedWorkspaceKey));

  return {
    ...allCore,
    nowMs,
    records,
    daily,
    ranges: {
      "7d": last7Core,
      "30d": last30Core,
      all: allCore
    }
  };
}

function isUnixEndpointMissing(endpoint) {
  if (typeof endpoint !== "string" || !endpoint.trim()) {
    return false;
  }
  try {
    const target = parseBrokerEndpoint(endpoint.trim());
    return target.kind === "unix" && !fs.existsSync(target.path);
  } catch {
    return false;
  }
}

export async function listWorkspaceBrokers(workspaces) {
  const results = await Promise.all(
    workspaces.map(async (ws) => {
      const session = loadBrokerSession(ws.workspaceRoot);
      if (!session) {
        return null;
      }
      const endpointReady =
        session.endpoint && !isUnixEndpointMissing(session.endpoint)
          ? await waitForBrokerEndpoint(session.endpoint, 120).catch(() => false)
          : false;
      const pid = Number.isInteger(session.pid) && session.pid > 0 ? session.pid : null;
      const rawPidAlive = pid ? isPidAlive(pid) : false;
      const pidAlive = rawPidAlive ? (endpointReady || isOwnedBrokerProcess(pid, session)) : false;
      return {
        workspaceRoot: ws.workspaceRoot,
        workspaceName: ws.name,
        pid,
        endpoint: session.endpoint ?? null,
        alive: Boolean(endpointReady || pidAlive),
        endpointReady: Boolean(endpointReady),
        stale: !endpointReady && !pidAlive
      };
    })
  );
  return results.filter(Boolean);
}

function buildSessionList(jobs) {
  const sessionMap = new Map();
  for (const job of jobs) {
    const sid = typeof job.sessionId === "string" && job.sessionId.trim() ? job.sessionId.trim() : null;
    if (!sid) {
      continue;
    }
    const existing = sessionMap.get(sid);
    const isLive = job.status === "running" || job.status === "queued";
    if (!existing) {
      sessionMap.set(sid, {
        sessionId: sid,
        shortId: sid.slice(0, 8),
        workspaceRoot: job.workspaceRoot,
        workspaceName: job.workspaceName,
        latestTitle: job.title,
        latestSummary: job.summary || "",
        jobCount: 1,
        activeCount: isLive ? 1 : 0,
        lastUpdatedAt: job.updatedAt ?? null
      });
    } else {
      existing.jobCount += 1;
      if (isLive) {
        existing.activeCount += 1;
      }
    }
  }
  return [...sessionMap.values()].sort((left, right) => {
    if (right.activeCount !== left.activeCount) {
      return right.activeCount - left.activeCount;
    }
    return String(right.lastUpdatedAt ?? "").localeCompare(String(left.lastUpdatedAt ?? ""));
  });
}

let sqliteModulePromise = null;
const CONVERSATION_CTX_CACHE = new Map();
const CONVERSATION_CTX_TTL_MS = 30_000;
const MAX_CONVERSATION_CTX_CACHE = 64;

async function loadNodeSqlite() {
  if (!sqliteModulePromise) {
    sqliteModulePromise = import("node:sqlite").catch(() => null);
  }
  return sqliteModulePromise;
}

function writeConversationCtxCache(cacheKey, entry) {
  CONVERSATION_CTX_CACHE.delete(cacheKey);
  CONVERSATION_CTX_CACHE.set(cacheKey, entry);
  if (CONVERSATION_CTX_CACHE.size > MAX_CONVERSATION_CTX_CACHE) {
    const oldest = CONVERSATION_CTX_CACHE.keys().next().value;
    if (oldest !== undefined) {
      CONVERSATION_CTX_CACHE.delete(oldest);
    }
  }
}

export function parseWorkspaceUris(rawUris) {
  let list = [];
  if (Array.isArray(rawUris)) {
    list = rawUris;
  } else if (typeof rawUris === "string" && rawUris.trim()) {
    try {
      const parsed = JSON.parse(rawUris);
      if (Array.isArray(parsed)) {
        list = parsed;
      }
    } catch {
      list = [rawUris];
    }
  }
  const paths = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== "string" || !item.trim()) {
      continue;
    }
    let localPath = item.trim();
    if (localPath.startsWith("file://")) {
      try {
        localPath = fileURLToPath(localPath);
      } catch {
        continue;
      }
    }
    const resolved = path.resolve(localPath);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      paths.push(resolved);
    }
  }
  return paths;
}

export async function resolveConversationContext(conversationId, env = process.env) {
  const sid = typeof conversationId === "string" ? conversationId.trim() : "";
  if (!sid) {
    return null;
  }
  const appDataDir =
    (typeof env?.ANTIGRAVITY_APP_DATA_DIR === "string" && env.ANTIGRAVITY_APP_DATA_DIR.trim()) ||
    path.join(os.homedir(), ".gemini", "antigravity");
  const dbPath = path.join(appDataDir, "conversation_summaries.db");
  let stat;
  try {
    stat = fs.statSync(dbPath);
  } catch {
    return null;
  }
  const cacheKey = `${dbPath}\0${sid}`;
  const now = Date.now();
  const cached = CONVERSATION_CTX_CACHE.get(cacheKey);
  if (cached && cached.expiresAt > now && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.value;
  }
  const sqlite = await loadNodeSqlite();
  if (!sqlite?.DatabaseSync) {
    return null;
  }
  let db = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const row = db
      .prepare("SELECT title, workspace_uris FROM conversation_summaries WHERE conversation_id = ?")
      .get(sid);
    if (!row) {
      writeConversationCtxCache(cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, expiresAt: now + CONVERSATION_CTX_TTL_MS, value: null });
      return null;
    }
    const workspaceRoots = parseWorkspaceUris(row.workspace_uris)
      .filter((dir) => fs.existsSync(dir))
      .map((dir) => resolveWorkspaceRoot(dir));
    const value = {
      conversationId: sid,
      title: typeof row.title === "string" && row.title.trim() ? row.title.trim() : null,
      workspaceRoots: [...new Set(workspaceRoots)]
    };
    writeConversationCtxCache(cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, expiresAt: now + CONVERSATION_CTX_TTL_MS, value });
    return value;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error.
    }
  }
}

export async function buildMonitorSnapshot(options = {}) {
  const surface = options.surface === "tasks" ? "tasks" : "console";
  const defaultCwd = options.cwd ? resolveWorkspaceRoot(options.cwd) : resolveWorkspaceRoot(process.cwd());
  const scanned = scanTrackedStateSnapshot({ includeWorkspaces: surface === "console", includeJobs: true });
  const trackedWorkspaces = surface === "console" ? scanned.workspaces.filter((ws) => ws.exists !== false) : [];

  const rawTrackedJobs = sortJobsNewestFirst(scanned.jobs);
  const requestedSessionId = typeof options.sessionId === "string" && options.sessionId.trim() ? options.sessionId.trim() : null;
  let activeSessionId = null;
  let sessionMode = "all";

  if (surface === "tasks") {
    if (requestedSessionId && requestedSessionId !== "__all__") {
      sessionMode = "pinned";
      activeSessionId = requestedSessionId;
    } else {
      sessionMode = "unscoped";
      activeSessionId = null;
    }
  }

  const rawScopedJobs =
    surface === "tasks" ? (activeSessionId ? rawTrackedJobs.filter((job) => job.sessionId === activeSessionId) : []) : rawTrackedJobs;
  const summarizedById = new Map();
  const summarizeTracked = (job, includeProgress) => {
    const existing = summarizedById.get(job.id);
    if (existing) {
      return existing;
    }
    const summary = summarizeJobForPanel(job, { includeProgress });
    summarizedById.set(job.id, summary);
    return summary;
  };
  const sessionScopedJobs = rawScopedJobs.map((job) => summarizeTracked(job, surface === "tasks"));
  const sessions = buildSessionList(sessionScopedJobs);

  const conversationCtx =
    surface === "tasks" && activeSessionId
      ? await (options.resolveConversationContext ?? resolveConversationContext)(activeSessionId, options.env ?? process.env)
      : null;

  const activeSessionObj = activeSessionId ? sessions.find((s) => s.sessionId === activeSessionId) : null;
  const inferredWorkspace =
    surface === "tasks" && conversationCtx?.workspaceRoots?.length > 0
      ? conversationCtx.workspaceRoots[0]
      : surface === "tasks" && activeSessionObj?.workspaceRoot && fs.existsSync(activeSessionObj.workspaceRoot)
        ? activeSessionObj.workspaceRoot
        : defaultCwd;

  const selectedWorkspace =
    typeof options.workspaceRoot === "string" && options.workspaceRoot.trim()
      ? resolveWorkspaceRoot(options.workspaceRoot.trim())
      : inferredWorkspace;

  const wsKeyCache = new Map();
  const cachedWorkspaceKey = (dir) => {
    if (!dir) {
      return null;
    }
    if (!wsKeyCache.has(dir)) {
      wsKeyCache.set(dir, normalizeWorkspacePath(dir));
    }
    return wsKeyCache.get(dir);
  };

  const workspaces = [...trackedWorkspaces];
  const seenWorkspaceKeys = new Set(workspaces.map((ws) => cachedWorkspaceKey(ws.workspaceRoot)));
  const extraRoots = [
    ...new Set(
      (surface === "tasks"
        ? [selectedWorkspace, ...(conversationCtx?.workspaceRoots ?? []), ...sessionScopedJobs.map((job) => job.workspaceRoot)]
        : [selectedWorkspace, defaultCwd]
      ).filter(Boolean)
    )
  ];
  const effectiveByKey = new Map();
  const getEffectiveConfig = (dir) => {
    const key = cachedWorkspaceKey(dir);
    if (key && effectiveByKey.has(key)) {
      return effectiveByKey.get(key);
    }
    const cfg = resolveEffectivePluginConfig(dir);
    if (key) {
      effectiveByKey.set(key, cfg);
    }
    return cfg;
  };
  for (const root of extraRoots) {
    const key = cachedWorkspaceKey(root);
    if (seenWorkspaceKeys.has(key)) {
      continue;
    }
    const rootExists = fs.existsSync(root);
    if (!rootExists && root !== selectedWorkspace) {
      continue;
    }
    seenWorkspaceKeys.add(key);
    const wsJobs = surface === "tasks" ? sessionScopedJobs.filter((job) => job.workspaceRoot && cachedWorkspaceKey(job.workspaceRoot) === key) : [];
    const activeJobCount = wsJobs.filter((job) => job.status === "queued" || job.status === "running").length;
    workspaces.push({
      stateDir: null,
      workspaceRoot: root,
      name: path.basename(root) || root,
      exists: rootExists,
      config: getEffectiveConfig(root).workspaceConfig,
      jobCount: wsJobs.length,
      activeJobCount,
      lastUpdatedAt: wsJobs[0]?.updatedAt ?? null
    });
  }

  const selectedWorkspaceKey = selectedWorkspace ? cachedWorkspaceKey(selectedWorkspace) : null;
  const visibleJobs =
    options.filterWorkspace && selectedWorkspaceKey
      ? sessionScopedJobs.filter((job) => job.workspaceRoot && cachedWorkspaceKey(job.workspaceRoot) === selectedWorkspaceKey)
      : sessionScopedJobs;

  const analyticsMode = options.analyticsMode ?? "full";
  const analyticsSourceJobs =
    analyticsMode === "none"
      ? []
      : surface === "console"
        ? (() => {
            const allRecords = sortJobsNewestFirst(listAllAnalyticsRecords()).map((job) => summarizeTracked(job, false));
            return options.filterWorkspace && selectedWorkspaceKey
              ? allRecords.filter((job) => job.workspaceRoot && cachedWorkspaceKey(job.workspaceRoot) === selectedWorkspaceKey)
              : allRecords;
          })()
        : visibleJobs;

  const globalConfig = loadGlobalConfig();
  const effectiveConfig = getEffectiveConfig(selectedWorkspace);
  const probeRuntimeFn = options.probeCodexRuntime ?? probeCodexRuntime;
  const includeBrokers = options.includeBrokers !== undefined ? Boolean(options.includeBrokers) : surface === "console";
  const [runtime, brokers] = await Promise.all([
    probeRuntimeFn(selectedWorkspace, {
      forceRefresh: Boolean(options.refreshRuntime),
      allowStaleRuntime: Boolean(options.allowStaleRuntime),
      backgroundRefresh: Boolean(options.backgroundRefreshRuntime),
      includeQuota: surface !== "tasks",
      env: options.env
    }),
    includeBrokers ? listWorkspaceBrokers(workspaces) : Promise.resolve([])
  ]);

  return {
    generatedAt: new Date().toISOString(),
    surface,
    stateRoot: resolveStateRoot(),
    currentWorkspace: surface === "tasks" ? selectedWorkspace : defaultCwd,
    selectedWorkspace,
    workspaces,
    sessions,
    activeSessionId,
    activeSessionTitle: conversationCtx?.title ?? null,
    sessionMode,
    jobs: visibleJobs.slice(0, Number.isFinite(options.limit) ? options.limit : 120),
    totalJobs: visibleJobs.length,
    ...(analyticsMode === "none" ? {} : { analytics: buildAnalyticsSummary(analyticsSourceJobs, { mode: analyticsMode, cachedWorkspaceKey }) }),
    pluginConfig: {
      language: globalConfig.language,
      global: globalConfig,
      workspace: effectiveConfig.workspaceConfig,
      effective: {
        stopReviewGate: effectiveConfig.stopReviewGate,
        model: effectiveConfig.model,
        modelSource: effectiveConfig.modelSource,
        reasoningEffort: effectiveConfig.reasoningEffort,
        reasoningEffortSource: effectiveConfig.reasoningEffortSource
      }
    },
    runtime,
    brokers
  };
}

function extractPromptFromStoredJob(stored) {
  const candidates = [stored?.prompt, stored?.request?.prompt, stored?.request?.focusText];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate;
    }
  }
  return "";
}

export function getJobDetail(jobId, options = {}) {
  const normalizedId = String(jobId ?? "").trim();
  if (!normalizedId) {
    throw new Error("Missing jobId.");
  }

  const hasWorkspaceFilter = typeof options.workspaceRoot === "string" && options.workspaceRoot.trim().length > 0;
  const normalizedWorkspace = hasWorkspaceFilter ? normalizeWorkspacePath(options.workspaceRoot.trim()) : null;
  const normalizedSessionId = typeof options.sessionId === "string" && options.sessionId.trim() ? options.sessionId.trim() : null;
  const enforceSession = Boolean(options.requireSession || normalizedSessionId);
  if (enforceSession && !normalizedSessionId) {
    throw new Error("A session ID is required to access this job.");
  }

  const allJobs = listAllTrackedJobs();
  const matched = allJobs.find((job) => {
    if (job.id !== normalizedId) {
      return false;
    }
    if (normalizedWorkspace && (!job.workspaceRoot || normalizeWorkspacePath(job.workspaceRoot) !== normalizedWorkspace)) {
      return false;
    }
    if (enforceSession && job.sessionId !== normalizedSessionId) {
      return false;
    }
    return true;
  });
  if (!matched || !matched.workspaceRoot) {
    throw new Error(`No tracked job found for id "${normalizedId}".`);
  }

  const summary = summarizeJobForPanel(matched);
  const jobFile = resolveJobFile(matched.workspaceRoot, matched.id);
  const stored = fs.existsSync(jobFile) ? readJobFile(jobFile) : matched;
  const findings = extractFindingsFromStoredJob(stored);
  const rendered = typeof stored?.rendered === "string" ? stored.rendered : "";
  const prompt = extractPromptFromStoredJob(stored);
  const reviewSummary = typeof stored?.result?.result?.summary === "string" ? stored.result.result.summary : "";

  let logText = "";
  let logTruncated = false;
  if (stored?.logFile && fs.existsSync(stored.logFile)) {
    const tail = readFileTailUtf8(stored.logFile, MAX_LOG_TAIL_CHARS * 4);
    if (tail.text.length > MAX_LOG_TAIL_CHARS) {
      logText = tail.text.slice(-MAX_LOG_TAIL_CHARS);
      logTruncated = true;
    } else {
      logText = tail.text;
      logTruncated = tail.truncated;
    }
  }

  return {
    job: summary,
    findings,
    verdict: stored?.result?.result?.verdict ?? summary.verdict ?? null,
    reviewSummary,
    prompt,
    rendered,
    logText,
    logTruncated,
    touchedFiles: Array.isArray(stored?.result?.touchedFiles) ? stored.result.touchedFiles : []
  };
}

export function savePluginConfigAction(args = {}) {
  const scope = args.scope === "global" ? "global" : "workspace";
  if (scope === "global") {
    const updated = updateGlobalConfig({
      ...(Object.prototype.hasOwnProperty.call(args, "language") ? { language: args.language } : {}),
      ...(Object.prototype.hasOwnProperty.call(args, "defaultModel") ? { defaultModel: args.defaultModel } : {}),
      ...(Object.prototype.hasOwnProperty.call(args, "defaultReasoningEffort")
        ? { defaultReasoningEffort: args.defaultReasoningEffort }
        : {})
    });
    return { scope: "global", config: updated };
  }

  const workspaceRoot = resolveWorkspaceRoot(args.workspaceRoot || process.cwd());
  const updated = updateWorkspaceConfig(workspaceRoot, {
    ...(Object.prototype.hasOwnProperty.call(args, "stopReviewGate") ? { stopReviewGate: Boolean(args.stopReviewGate) } : {}),
    ...(Object.prototype.hasOwnProperty.call(args, "defaultModel") ? { defaultModel: args.defaultModel } : {}),
    ...(Object.prototype.hasOwnProperty.call(args, "defaultReasoningEffort")
      ? { defaultReasoningEffort: args.defaultReasoningEffort }
      : {})
  });
  return { scope: "workspace", workspaceRoot, config: updated };
}

async function stopProcessByPid(pid, jobInfo, { terminateFn, isAliveFn, verifyFn, waitMs }) {
  if (!Number.isInteger(pid) || pid <= 0 || !isAliveFn(pid)) {
    return { ok: true, attempted: false, delivered: false, error: null };
  }
  const ownership = verifyFn(pid, jobInfo, { bypassCache: true });
  if (ownership === "foreign") {
    return { ok: true, attempted: false, delivered: false, foreignPid: true, error: null };
  }
  if (ownership !== "owned") {
    return {
      ok: false,
      attempted: false,
      delivered: false,
      error: new Error(`Unable to verify that PID ${pid} belongs to job ${jobInfo.id}; skipped termination to avoid killing an unrelated process.`)
    };
  }
  let res;
  try {
    res = terminateFn(pid);
  } catch (error) {
    return { ok: false, attempted: true, delivered: false, error };
  }
  const deadline = Date.now() + Math.max(0, waitMs);
  while (isAliveFn(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  if (isAliveFn(pid)) {
    return {
      ok: false,
      attempted: true,
      delivered: Boolean(res?.delivered),
      error: new Error(`Process ${pid} is still running after termination signal.`)
    };
  }
  return { ok: true, attempted: true, delivered: Boolean(res?.delivered), error: null };
}

export async function cancelJobAction(jobId, options = {}) {
  const detail = getJobDetail(jobId, options);
  const job = detail.job;
  const workspaceRoot = job.workspaceRoot;
  const jobFile = resolveJobFile(workspaceRoot, job.id);
  const interruptFn = options.interruptTurn ?? interruptAppServerTurn;
  const terminateFn = options.terminateProcess ?? terminateProcessTree;
  const isAliveFn = options.isAlive ?? isPidAlive;
  const verifyFn = options.verifyProcess ?? inspectJobProcessOwnership;
  const waitMs = Number.isFinite(options.waitMs) ? options.waitMs : 300;
  const cancelRequestedAt = new Date().toISOString();

  let claim = null;
  updateState(workspaceRoot, (state) => {
    const entry = state.jobs.find((item) => item.id === job.id);
    if (!entry || (entry.status !== "running" && entry.status !== "queued")) {
      claim = { alreadyTerminal: true, entry: entry ? { ...entry } : null };
      return;
    }
    const stored = fs.existsSync(jobFile) ? readJobFile(jobFile) : {};
    entry.cancelRequestedAt = entry.cancelRequestedAt ?? cancelRequestedAt;
    claim = {
      alreadyTerminal: false,
      pid: entry.pid ?? stored?.pid ?? null,
      pidStartedAt: entry.pidStartedAt ?? stored?.pidStartedAt ?? null,
      executionMode: entry.executionMode ?? stored?.executionMode ?? job.executionMode ?? null,
      kind: entry.kind ?? stored?.kind ?? job.kind ?? null,
      createdAt: entry.createdAt ?? stored?.createdAt ?? job.createdAt ?? null,
      startedAt: entry.startedAt ?? stored?.startedAt ?? job.startedAt ?? null,
      threadId: entry.threadId ?? stored?.threadId ?? job.threadId ?? null,
      turnId: entry.turnId ?? stored?.turnId ?? job.turnId ?? null,
      transport: entry.transport ?? stored?.transport ?? job.transport ?? null,
      brokerEndpoint: entry.brokerEndpoint ?? stored?.brokerEndpoint ?? null,
      brokerPid: entry.brokerPid ?? stored?.brokerPid ?? null
    };
  });

  if (claim?.alreadyTerminal) {
    const terminalJob = claim.entry ? summarizeJobForPanel(claim.entry) : job;
    return {
      cancelled: false,
      messageKey: "jobAlreadyTerminal",
      messageParams: { jobId: job.id, status: terminalJob.status },
      message: `Job ${job.id} is already in terminal state (${terminalJob.status}).`,
      job: terminalJob
    };
  }

  let interrupted = false;
  let brokerGone = false;
  let interruptTransport = null;
  let interruptError = null;
  let interruptAttemptedKey = null;

  async function attemptRemoteInterrupt(meta) {
    const tId = meta.threadId;
    const uId = meta.turnId;
    if (!tId || !uId || meta.transport === "direct") {
      return;
    }
    const key = `${tId}:${uId}:${meta.transport ?? ""}:${meta.brokerEndpoint ?? ""}`;
    if (interruptAttemptedKey === key && (interrupted || brokerGone)) {
      return;
    }
    interruptAttemptedKey = key;
    try {
      const res = await interruptFn(workspaceRoot, {
        threadId: tId,
        turnId: uId,
        brokerOnly: meta.transport === "broker",
        brokerEndpoint: meta.brokerEndpoint,
        brokerPid: meta.brokerPid ?? null
      });
      interrupted = Boolean(res?.interrupted);
      brokerGone = Boolean(res?.brokerGone);
      if (res?.transport === "broker" || res?.transport === "direct") {
        interruptTransport = res.transport;
      }
      if (!interrupted && res?.detail) {
        interruptError = res.detail;
      }
    } catch (error) {
      interruptError = error instanceof Error ? error.message : String(error);
    }
  }

  await attemptRemoteInterrupt(claim);

  const usesBroker = claim.transport === "broker" || interruptTransport === "broker";
  if (usesBroker && claim.threadId && claim.turnId && !interrupted && !brokerGone) {
    let earlyOutcome = null;
    updateState(workspaceRoot, (state) => {
      const entry = state.jobs.find((item) => item.id === job.id);
      if (!entry) {
        earlyOutcome = {
          cancelled: false,
          messageKey: "jobNotFound",
          messageParams: { jobId: job.id },
          message: `Job ${job.id} no longer exists.`,
          job
        };
        return;
      }
      if (entry.status === "cancelled") {
        earlyOutcome = {
          cancelled: true,
          interrupted: false,
          messageKey: "jobCancelled",
          messageParams: { jobId: job.id },
          message: `Cancelled job ${job.id}.`,
          job: summarizeJobForPanel(entry)
        };
        return;
      }
      if (entry.status !== "running" && entry.status !== "queued") {
        const terminalJob = summarizeJobForPanel(entry);
        earlyOutcome = {
          cancelled: false,
          messageKey: "jobAlreadyTerminal",
          messageParams: { jobId: job.id, status: terminalJob.status },
          message: `Job ${job.id} is already in terminal state (${terminalJob.status}).`,
          job: terminalJob
        };
        return;
      }
      if (entry.status === "running") {
        delete entry.cancelRequestedAt;
      }
      if (Number.isInteger(entry.pid) && (!isAliveFn(entry.pid) || verifyFn(entry.pid, entry) === "foreign")) {
        entry.remoteInterruptPending = true;
      }
      if (interruptTransport === "broker" && !entry.transport) {
        entry.transport = "broker";
      }
      entry.updatedAt = new Date().toISOString();
      const reason = interruptError || "shared broker did not confirm interrupt";
      earlyOutcome = {
        cancelled: false,
        failed: true,
        interrupted: false,
        messageKey: "jobCancelBrokerFailed",
        messageParams: { jobId: job.id, reason },
        message: `Failed to cancel job ${job.id}: shared broker failed to interrupt remote turn (${reason}); the job may still be running.`,
        job: summarizeJobForPanel(entry)
      };
    });
    return earlyOutcome;
  }

  let jobProcessInfo = {
    id: job.id,
    executionMode: claim.executionMode,
    kind: claim.kind,
    createdAt: claim.createdAt,
    startedAt: claim.startedAt,
    pidStartedAt: claim.pidStartedAt
  };
  let attemptedPid = claim.pid;
  let stopResult = await stopProcessByPid(attemptedPid, jobProcessInfo, { terminateFn, isAliveFn, verifyFn, waitMs });

  for (let round = 0; round < 3; round += 1) {
    let outcome = null;
    updateState(workspaceRoot, (state) => {
      const idx = state.jobs.findIndex((item) => item.id === job.id);
      const entry = idx === -1 ? null : state.jobs[idx];
      if (!entry) {
        outcome = {
          done: true,
          result: { cancelled: false, messageKey: "jobNotFound", messageParams: { jobId: job.id }, message: `Job ${job.id} no longer exists.`, job }
        };
        return;
      }
      if (entry.status === "cancelled") {
        outcome = {
          done: true,
          result: {
            cancelled: true,
            interrupted,
            messageKey: "jobCancelled",
            messageParams: { jobId: job.id },
            message: `Cancelled job ${job.id}.`,
            job: summarizeJobForPanel(entry)
          }
        };
        return;
      }
      if (entry.status !== "running" && entry.status !== "queued") {
        const terminalJob = summarizeJobForPanel(entry);
        outcome = {
          done: true,
          result: {
            cancelled: false,
            messageKey: "jobAlreadyTerminal",
            messageParams: { jobId: job.id, status: terminalJob.status },
            message: `Job ${job.id} is already in terminal state (${terminalJob.status}).`,
            job: terminalJob
          }
        };
        return;
      }
      const latestThreadId = entry.threadId ?? claim.threadId ?? null;
      const latestTurnId = entry.turnId ?? claim.turnId ?? null;
      const latestTransport = entry.transport ?? claim.transport ?? interruptTransport ?? null;
      const latestEndpoint = entry.brokerEndpoint ?? claim.brokerEndpoint ?? null;
      const latestBrokerPid = entry.brokerPid ?? claim.brokerPid ?? null;
      const turnKey = `${latestThreadId ?? ""}:${latestTurnId ?? ""}:${latestTransport ?? ""}:${latestEndpoint ?? ""}`;
      if (round < 2 && latestThreadId && latestTurnId && latestTransport !== "direct" && !interrupted && !brokerGone && interruptAttemptedKey !== turnKey) {
        outcome = {
          done: false,
          retryInterrupt: {
            threadId: latestThreadId,
            turnId: latestTurnId,
            transport: latestTransport,
            brokerEndpoint: latestEndpoint,
            brokerPid: latestBrokerPid
          }
        };
        return;
      }
      const latestPid = entry.pid ?? null;
      if (round < 2 && Number.isInteger(latestPid) && latestPid > 0 && latestPid !== attemptedPid && isAliveFn(latestPid)) {
        outcome = {
          done: false,
          retryPid: latestPid,
          retryPidStartedAt: entry.pidStartedAt ?? jobProcessInfo.pidStartedAt ?? null
        };
        return;
      }
      const latestHasTurn = Boolean(latestThreadId && latestTurnId);
      const latestUsesBroker = usesBroker || latestTransport === "broker";
      const brokerInterruptFailed = latestUsesBroker && latestHasTurn && !interrupted && !brokerGone;
      const noPidInterruptFailed = !attemptedPid && !latestPid && entry.status === "running" && latestHasTurn && !interrupted;
      if (!stopResult.ok || brokerInterruptFailed || noPidInterruptFailed) {
        if (entry.status === "running") {
          delete entry.cancelRequestedAt;
        }
        if (brokerInterruptFailed && Number.isInteger(entry.pid) && (!isAliveFn(entry.pid) || verifyFn(entry.pid, entry) === "foreign")) {
          entry.remoteInterruptPending = true;
        }
        const reason = brokerInterruptFailed
          ? interruptError || "shared broker did not confirm interrupt"
          : stopResult.error?.message || interruptError || "unable to terminate running job process";
        outcome = {
          done: true,
          result: {
            cancelled: false,
            failed: true,
            interrupted,
            messageKey: brokerInterruptFailed ? "jobCancelBrokerFailed" : "jobCancelFailed",
            messageParams: { jobId: job.id, reason },
            message: brokerInterruptFailed
              ? `Failed to cancel job ${job.id}: shared broker failed to interrupt remote turn (${reason}); the job may still be running.`
              : `Failed to cancel job ${job.id}: ${reason}`,
            job: summarizeJobForPanel(entry)
          }
        };
        return;
      }
      delete entry.remoteInterruptPending;
      const completedAt = new Date().toISOString();
      const patch = {
        id: job.id,
        status: "cancelled",
        phase: "cancelled",
        pid: null,
        completedAt,
        summary: "Cancelled from Codex Monitor.",
        errorMessage: "Cancelled from Codex Monitor."
      };
      state.jobs[idx] = { ...entry, ...patch, updatedAt: completedAt };
      if (fs.existsSync(jobFile)) {
        const freshStored = readJobFile(jobFile);
        writeJobFile(workspaceRoot, job.id, { ...freshStored, ...patch, cancelledAt: completedAt });
      }
      outcome = {
        done: true,
        result: {
          cancelled: true,
          interrupted,
          messageKey: "jobCancelled",
          messageParams: { jobId: job.id },
          message: `Cancelled job ${job.id}.`,
          job: summarizeJobForPanel(state.jobs[idx])
        }
      };
    });

    if (outcome.done) {
      return outcome.result;
    }
    if (outcome.retryInterrupt) {
      await attemptRemoteInterrupt(outcome.retryInterrupt);
      continue;
    }
    attemptedPid = outcome.retryPid;
    jobProcessInfo = { ...jobProcessInfo, pidStartedAt: outcome.retryPidStartedAt };
    stopResult = await stopProcessByPid(attemptedPid, jobProcessInfo, { terminateFn, isAliveFn, verifyFn, waitMs });
  }

  return {
    cancelled: false,
    failed: true,
    interrupted,
    messageKey: "jobCancelStillRunning",
    messageParams: { jobId: job.id },
    message: `Failed to cancel job ${job.id}: job process is still running.`,
    job
  };
}

export async function stopBrokerAction(workspaceRoot, options = {}) {
  const resolved = resolveWorkspaceRoot(workspaceRoot || process.cwd());
  const loadSessionFn = options.loadSession ?? loadBrokerSession;
  const shutdownFn = options.shutdownBroker ?? sendBrokerShutdown;
  const teardownFn = options.teardownSession ?? teardownBrokerSession;
  const clearSessionFn = options.clearSession ?? clearBrokerSession;
  const killFn = options.killProcess ?? terminateProcessTree;
  const verifyFn = options.verifyBrokerProcess ?? isOwnedBrokerProcess;
  const isAliveFn = options.isAlive ?? isPidAlive;
  const clearCacheFn = options.clearCache ?? clearRuntimeCache;
  const waitMs = Number.isFinite(options.waitMs) ? options.waitMs : 500;

  const session = loadSessionFn(resolved);
  if (!session) {
    return {
      stopped: false,
      workspaceRoot: resolved,
      messageKey: "brokerNone",
      messageParams: {},
      message: "No registered broker found for this workspace."
    };
  }
  const shutdownAck = session.endpoint ? Boolean(await shutdownFn(session.endpoint).catch(() => false)) : false;
  if (shutdownAck && Number.isInteger(session.pid) && session.pid > 0) {
    const deadline = Date.now() + Math.max(0, waitMs);
    while (isAliveFn(session.pid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  const shouldKill =
    Number.isInteger(session.pid) &&
    session.pid > 0 &&
    isAliveFn(session.pid) &&
    Boolean(verifyFn(session.pid, session, { requireFiles: !shutdownAck }));
  teardownFn({
    endpoint: session.endpoint ?? null,
    pidFile: session.pidFile ?? null,
    logFile: session.logFile ?? null,
    sessionDir: session.sessionDir ?? null,
    pid: session.pid ?? null,
    killProcess: shouldKill ? killFn : null
  });
  clearSessionFn(resolved);
  clearCacheFn();
  const label = path.basename(resolved) || resolved;
  const cleanedStale = !shutdownAck && !shouldKill;
  const message = cleanedStale
    ? `Cleaned stale broker record for ${label}.`
    : `Stopped shared broker for ${label}.`;
  return {
    stopped: true,
    cleanedStale,
    workspaceRoot: resolved,
    messageKey: cleanedStale ? "brokerCleanedStale" : "brokerStopped",
    messageParams: { workspace: label },
    message
  };
}
