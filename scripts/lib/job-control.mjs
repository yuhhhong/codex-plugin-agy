// 源自 openai/codex-plugin-cc，已适配 Antigravity 任务提示文案。
import fs from "node:fs";

import { getSessionRuntimeStatus } from "./codex.mjs";
import { readFileTailUtf8 } from "./fs.mjs";
import { invalidateProcessInfoCache, readProcessCommandLine, readProcessInfo, readProcessStartTimeMs } from "./process.mjs";
import { getConfig, listAllTrackedJobs, listJobs, readJobFile, resolveJobFile, updateState, writeJobFile } from "./state.mjs";
import { SESSION_ID_ENV } from "./tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

export const DEFAULT_MAX_STATUS_JOBS = 8;
export const DEFAULT_MAX_PROGRESS_LINES = 4;
export const DEFAULT_UNCERTAIN_LAUNCH_TIMEOUT_MS = 15_000;
export const DEFAULT_QUEUED_NO_PID_TIMEOUT_MS = 60_000;

export function isPidAlive(pid) {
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

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeExecutionMode(job) {
  if (job?.executionMode === "foreground" || job?.executionMode === "background" || job?.executionMode === "stop-gate") {
    return job.executionMode;
  }
  if (job?.kind === "stop-gate") {
    return "stop-gate";
  }
  return "foreground";
}

export function inspectJobProcessOwnership(pid, job, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0 || !job || typeof job.id !== "string" || !job.id.trim()) {
    return "unknown";
  }
  const hasCustomReaders = typeof options.readCommandLine === "function" || typeof options.readStartTimeMs === "function";
  const singleShotInfo = !hasCustomReaders && (options.platform ?? process.platform) === "win32" ? readProcessInfo(pid, options) : null;
  const cmdline = singleShotInfo ? singleShotInfo.commandLine : readProcessCommandLine(pid, options);
  if (!cmdline) {
    return "unknown";
  }
  const mode = normalizeExecutionMode(job);
  let cmdMatches = false;
  if (mode === "background") {
    const jobIdPattern = new RegExp(`--job-id(?:=|\\s+["']?)${escapeRegExp(job.id.trim())}(?:["']?(?:\\s|$))`);
    cmdMatches = cmdline.includes("codex-companion.mjs") && /\b(?:task-worker|review-worker)\b/.test(cmdline) && jobIdPattern.test(cmdline);
  } else if (mode === "stop-gate") {
    cmdMatches = cmdline.includes("stop-review-gate-hook.mjs");
  } else {
    cmdMatches = cmdline.includes("codex-companion.mjs") && /\b(?:task|review|adversarial-review)\b/.test(cmdline);
  }
  if (!cmdMatches) {
    return "foreign";
  }
  const procStartMs = singleShotInfo ? singleShotInfo.startTimeMs : readProcessStartTimeMs(pid, options);
  if (!Number.isFinite(procStartMs)) {
    return "unknown";
  }
  if (Number.isFinite(job.pidStartedAt)) {
    return Math.abs(procStartMs - job.pidStartedAt) <= 2000 ? "owned" : "foreign";
  }
  const createdMs = Date.parse(job.createdAt ?? "");
  const startedMs = Date.parse(job.startedAt ?? "");
  if (!Number.isFinite(createdMs) && !Number.isFinite(startedMs)) {
    return "unknown";
  }
  const minRef = Math.min(Number.isFinite(createdMs) ? createdMs : startedMs, Number.isFinite(startedMs) ? startedMs : createdMs);
  const maxRef = Math.max(Number.isFinite(createdMs) ? createdMs : startedMs, Number.isFinite(startedMs) ? startedMs : createdMs);
  if (mode === "background") {
    return procStartMs >= minRef - 5000 && procStartMs <= maxRef + 60_000 ? "owned" : "foreign";
  }
  return procStartMs >= minRef - 30_000 && procStartMs <= maxRef + 5000 ? "owned" : "foreign";
}

function buildDeadWorkerErrorMessage(job, reason = "dead") {
  if (typeof job?.errorMessage === "string" && job.errorMessage.trim()) {
    return job.errorMessage.trim();
  }
  if (reason === "launch-timeout") {
    if (job?.launchUncertainAt) {
      return "Background worker launch acknowledgement timed out and the worker never started.";
    }
    return "Background worker never started (remained queued without a worker PID).";
  }
  if (reason === "foreign") {
    return `Worker process exited unexpectedly before completion (PID ${job.pid} has been reused by another process).`;
  }
  if (job?.status === "queued") {
    return `Background worker exited unexpectedly before starting (PID ${job.pid} is no longer running).`;
  }
  return `Worker process exited unexpectedly before completion (PID ${job.pid} is no longer running).`;
}

function getDeadJobReason(job, isAliveFn, verifyFn, nowMs = Date.now(), options = {}) {
  if (!job || (job.status !== "queued" && job.status !== "running")) {
    return null;
  }
  if (job.cancelRequestedAt || job.remoteInterruptPending) {
    return null;
  }
  if (!Number.isInteger(job.pid) || job.pid <= 0) {
    if (job.status !== "queued") {
      return null;
    }
    const uncertainMs = Date.parse(job.launchUncertainAt ?? "");
    if (Number.isFinite(uncertainMs)) {
      const uncertainLimit = options.uncertainLaunchTimeoutMs ?? DEFAULT_UNCERTAIN_LAUNCH_TIMEOUT_MS;
      const launcherDead = Number.isInteger(job.launcherPid) && job.launcherPid > 0 && !isAliveFn(job.launcherPid);
      const effectiveLimit = launcherDead ? Math.min(uncertainLimit, 3000) : uncertainLimit;
      if (nowMs - uncertainMs >= effectiveLimit) {
        return "launch-timeout";
      }
      return null;
    }
    const refMs = Date.parse(job.updatedAt ?? job.createdAt ?? "");
    const queuedLimit = options.queuedNoPidTimeoutMs ?? DEFAULT_QUEUED_NO_PID_TIMEOUT_MS;
    if (Number.isFinite(refMs) && nowMs - refMs >= queuedLimit) {
      return "launch-timeout";
    }
    return null;
  }
  if (!isAliveFn(job.pid)) {
    invalidateProcessInfoCache(job.pid);
    return "dead";
  }
  if (typeof verifyFn === "function" && verifyFn(job.pid, job) === "foreign") {
    invalidateProcessInfoCache(job.pid);
    return "foreign";
  }
  return null;
}

export function reconcileDeadJobs(cwd, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const isAliveFn = options.isAlive ?? isPidAlive;
  const verifyFn = options.verifyOwnership !== undefined ? options.verifyOwnership : options.isAlive ? null : inspectJobProcessOwnership;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const jobs = listJobs(workspaceRoot);
  const hasDeadCandidate = jobs.some((job) => getDeadJobReason(job, isAliveFn, verifyFn, nowMs, options) !== null);
  if (!hasDeadCandidate) {
    return jobs;
  }

  const nextState = updateState(workspaceRoot, (state) => {
    for (let index = 0; index < state.jobs.length; index += 1) {
      const entry = state.jobs[index];
      const reason = getDeadJobReason(entry, isAliveFn, verifyFn, nowMs, options);
      if (!reason) {
        continue;
      }
      const errorMessage = buildDeadWorkerErrorMessage(entry, reason);
      const completedAt =
        reason === "launch-timeout"
          ? entry.completedAt ?? new Date(nowMs).toISOString()
          : entry.completedAt ?? entry.updatedAt ?? entry.startedAt ?? entry.createdAt ?? new Date(nowMs).toISOString();
      state.jobs[index] = {
        ...entry,
        status: "failed",
        phase: "failed",
        pid: null,
        errorMessage,
        completedAt,
        updatedAt: entry.updatedAt ?? completedAt
      };
      try {
        const jobFile = resolveJobFile(workspaceRoot, entry.id);
        if (fs.existsSync(jobFile)) {
          const stored = readJobFile(jobFile);
          if (stored && (stored.status === "queued" || stored.status === "running")) {
            writeJobFile(workspaceRoot, entry.id, {
              ...stored,
              status: "failed",
              phase: "failed",
              pid: null,
              errorMessage,
              completedAt
            });
          }
        }
      } catch {
        // 忽略单个任务详情文件同步失败，确保状态索引仍被纠偏。
      }
      try {
        if (entry.logFile && fs.existsSync(entry.logFile)) {
          fs.appendFileSync(entry.logFile, `[${new Date().toISOString()}] ${errorMessage}\n`, "utf8");
        }
      } catch {
        // 忽略日志文件追加失败。
      }
    }
  });
  return nextState.jobs;
}

export function sortJobsNewestFirst(jobs) {
  return [...jobs].sort((left, right) => String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")));
}

function getCurrentSessionId(options = {}) {
  return options.env?.[SESSION_ID_ENV] ?? process.env[SESSION_ID_ENV] ?? null;
}

function filterJobsForCurrentSession(jobs, options = {}) {
  const sessionId = getCurrentSessionId(options);
  if (!sessionId) {
    return jobs;
  }
  return jobs.filter((job) => job.sessionId === sessionId);
}

function getJobTypeLabel(job) {
  if (typeof job.kindLabel === "string" && job.kindLabel) {
    return job.kindLabel;
  }
  if (job.kind === "adversarial-review") {
    return "adversarial-review";
  }
  if (job.jobClass === "review") {
    return "review";
  }
  if (job.jobClass === "task") {
    return "rescue";
  }
  if (job.kind === "review") {
    return "review";
  }
  if (job.kind === "task") {
    return "rescue";
  }
  return "job";
}

function stripLogPrefix(line) {
  return line.replace(/^\[[^\]]+\]\s*/, "").trim();
}

function isProgressBlockTitle(line) {
  return (
    ["Final output", "Assistant message", "Reasoning summary", "Review output"].includes(line) ||
    /^Subagent .+ message$/.test(line) ||
    /^Subagent .+ reasoning summary$/.test(line)
  );
}

const MAX_PROGRESS_TAIL_BYTES = 64 * 1024;

export function readJobProgressPreview(logFile, maxLines = DEFAULT_MAX_PROGRESS_LINES) {
  if (!logFile || !fs.existsSync(logFile)) {
    return [];
  }

  const tail = readFileTailUtf8(logFile, MAX_PROGRESS_TAIL_BYTES);
  const rawLines = tail.text.split(/\r?\n/);
  if (tail.truncated && rawLines.length > 1) {
    rawLines.shift();
  }
  const lines = rawLines
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .filter((line) => line.startsWith("["))
    .map(stripLogPrefix)
    .filter((line) => line && !isProgressBlockTitle(line));

  return lines.slice(-maxLines);
}

function formatElapsedDuration(startValue, endValue = null) {
  const start = Date.parse(startValue ?? "");
  if (!Number.isFinite(start)) {
    return null;
  }

  const end = endValue ? Date.parse(endValue) : Date.now();
  if (!Number.isFinite(end) || end < start) {
    return null;
  }

  const totalSeconds = Math.max(0, Math.round((end - start) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}

function looksLikeVerificationCommand(line) {
  return /\b(test|tests|lint|build|typecheck|type-check|check|verify|validate|pytest|jest|vitest|cargo test|npm test|pnpm test|yarn test|go test|mvn test|gradle test|tsc|eslint|ruff)\b/i.test(
    line
  );
}

function inferLegacyJobPhase(job, progressPreview = []) {
  switch (job.status) {
    case "queued":
      return "queued";
    case "cancelled":
      return "cancelled";
    case "failed":
      return "failed";
    case "completed":
      return "done";
    default:
      break;
  }

  for (let index = progressPreview.length - 1; index >= 0; index -= 1) {
    const line = progressPreview[index].toLowerCase();
    if (line.startsWith("starting codex") || line.startsWith("thread ready") || line.startsWith("turn started")) {
      return "starting";
    }
    if (line.startsWith("reviewer started") || line.includes("review mode")) {
      return "reviewing";
    }
    if (line.startsWith("searching:") || line.startsWith("calling ") || line.startsWith("running tool:")) {
      return "investigating";
    }
    if (line.startsWith("starting collaboration tool:")) {
      return "investigating";
    }
    if (line.startsWith("running command:")) {
      return looksLikeVerificationCommand(line)
        ? "verifying"
        : job.jobClass === "review"
          ? "reviewing"
          : "investigating";
    }
    if (line.startsWith("command completed:")) {
      return looksLikeVerificationCommand(line) ? "verifying" : "running";
    }
    if (line.startsWith("applying ") || line.startsWith("file changes ")) {
      return "editing";
    }
    if (line.startsWith("turn completed")) {
      return "finalizing";
    }
    if (line.startsWith("codex error:") || line.startsWith("failed:")) {
      return "failed";
    }
  }

  return job.jobClass === "review" ? "reviewing" : "running";
}

export function enrichJob(job, options = {}) {
  const maxProgressLines = options.maxProgressLines ?? DEFAULT_MAX_PROGRESS_LINES;
  const enriched = {
    ...job,
    kindLabel: getJobTypeLabel(job),
    progressPreview:
      job.status === "queued" || job.status === "running" || job.status === "failed"
        ? readJobProgressPreview(job.logFile, maxProgressLines)
        : [],
    elapsed: formatElapsedDuration(job.startedAt ?? job.createdAt, job.completedAt ?? null),
    duration:
      job.status === "completed" || job.status === "failed" || job.status === "cancelled"
        ? formatElapsedDuration(job.startedAt ?? job.createdAt, job.completedAt ?? job.updatedAt)
        : null
  };

  return {
    ...enriched,
    phase: enriched.phase ?? inferLegacyJobPhase(enriched, enriched.progressPreview)
  };
}

export function readStoredJob(workspaceRoot, jobId) {
  const jobFile = resolveJobFile(workspaceRoot, jobId);
  if (!fs.existsSync(jobFile)) {
    return null;
  }
  return readJobFile(jobFile);
}

function findJobReference(jobs, reference, predicate = () => true) {
  const filtered = jobs.filter(predicate);
  if (!reference) {
    return filtered[0] ?? null;
  }

  const exact = filtered.find((job) => job.id === reference);
  if (exact) {
    return exact;
  }

  const prefixMatches = filtered.filter((job) => job.id.startsWith(reference));
  if (prefixMatches.length === 1) {
    return prefixMatches[0];
  }
  if (prefixMatches.length > 1) {
    throw new Error(`Job reference "${reference}" is ambiguous. Use a longer job id.`);
  }

  return null;
}

export function buildStatusSnapshot(cwd, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const config = getConfig(workspaceRoot);
  const jobs = sortJobsNewestFirst(filterJobsForCurrentSession(reconcileDeadJobs(workspaceRoot, options), options));
  const maxJobs = options.maxJobs ?? DEFAULT_MAX_STATUS_JOBS;
  const maxProgressLines = options.maxProgressLines ?? DEFAULT_MAX_PROGRESS_LINES;

  const running = jobs
    .filter((job) => job.status === "queued" || job.status === "running")
    .map((job) => enrichJob(job, { maxProgressLines }));

  const latestFinishedRaw = jobs.find((job) => job.status !== "queued" && job.status !== "running") ?? null;
  const latestFinished = latestFinishedRaw ? enrichJob(latestFinishedRaw, { maxProgressLines }) : null;

  const recent = (options.all ? jobs : jobs.slice(0, maxJobs))
    .filter((job) => job.status !== "queued" && job.status !== "running" && job.id !== latestFinished?.id)
    .map((job) => enrichJob(job, { maxProgressLines }));

  return {
    workspaceRoot,
    config,
    sessionRuntime: getSessionRuntimeStatus(options.env, workspaceRoot),
    running,
    latestFinished,
    recent,
    needsReview: Boolean(config.stopReviewGate)
  };
}

function findExactJobReference(jobs, reference) {
  if (!reference) {
    return null;
  }

  const exactMatches = jobs.filter((job) => job.id === reference);
  if (exactMatches.length === 1) {
    return exactMatches[0];
  }
  if (exactMatches.length > 1) {
    throw new Error(`Job reference "${reference}" is ambiguous across workspaces. Pass --cwd <dir> to disambiguate.`);
  }

  return null;
}

function findJobReferenceInScope(allJobs, reference, options = {}, predicate = () => true) {
  const scopedJobs = filterJobsForCurrentSession(allJobs, options);
  const scopedMatch = findJobReference(scopedJobs, reference, predicate);
  if (scopedMatch || !reference || !getCurrentSessionId(options)) {
    return scopedMatch;
  }
  return findExactJobReference(allJobs.filter(predicate), reference);
}

export function buildSingleJobSnapshot(cwd, reference, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const jobs = sortJobsNewestFirst(reconcileDeadJobs(workspaceRoot, options));
  let selected = findJobReferenceInScope(jobs, reference, options);
  let resolvedWorkspaceRoot = workspaceRoot;

  if (!selected && reference) {
    selected = findExactJobReference(sortJobsNewestFirst(listAllTrackedJobs()), reference);
    if (selected?.workspaceRoot) {
      resolvedWorkspaceRoot = selected.workspaceRoot;
    }
  }

  if (!selected) {
    throw new Error(`No job found for "${reference}". Check codex-jobs (status) to inspect known jobs.`);
  }

  return {
    workspaceRoot: resolvedWorkspaceRoot,
    job: enrichJob(selected, { maxProgressLines: options.maxProgressLines })
  };
}

export function resolveResultJob(cwd, reference, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const allLocalJobs = sortJobsNewestFirst(reconcileDeadJobs(workspaceRoot, options));
  const localJobs = reference ? allLocalJobs : filterJobsForCurrentSession(allLocalJobs, options);
  const isFinished = (job) => job.status === "completed" || job.status === "failed" || job.status === "cancelled";
  const isActive = (job) => job.status === "queued" || job.status === "running";

  if (reference) {
    const localMatch = findJobReferenceInScope(allLocalJobs, reference, options);
    if (localMatch) {
      if (isFinished(localMatch)) {
        return { workspaceRoot, job: localMatch };
      }
      if (isActive(localMatch)) {
        throw new Error(`Job ${localMatch.id} is still ${localMatch.status}. Check codex-jobs (status) and try again once it finishes.`);
      }
    }

    const crossWorkspaceMatch = findExactJobReference(sortJobsNewestFirst(listAllTrackedJobs()), reference);
    if (crossWorkspaceMatch) {
      if (isFinished(crossWorkspaceMatch)) {
        return { workspaceRoot: crossWorkspaceMatch.workspaceRoot, job: crossWorkspaceMatch };
      }
      if (isActive(crossWorkspaceMatch)) {
        throw new Error(
          `Job ${crossWorkspaceMatch.id} is still ${crossWorkspaceMatch.status}. Check codex-jobs (status) and try again once it finishes.`
        );
      }
    }

    throw new Error(`No finished job found for "${reference}". Check codex-jobs (status) to inspect active jobs.`);
  }

  const selected = findJobReference(localJobs, "", isFinished);
  if (selected) {
    return { workspaceRoot, job: selected };
  }

  const active = findJobReference(localJobs, "", isActive);
  if (active) {
    throw new Error(`Job ${active.id} is still ${active.status}. Check codex-jobs (status) and try again once it finishes.`);
  }

  throw new Error("No finished Codex jobs found for this repository yet.");
}

export function resolveCancelableJob(cwd, reference, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const jobs = sortJobsNewestFirst(reconcileDeadJobs(workspaceRoot, options));
  const isActive = (job) => job.status === "queued" || job.status === "running";

  if (reference) {
    const localMatch = findJobReferenceInScope(jobs, reference, options);
    if (localMatch) {
      if (isActive(localMatch)) {
        return { workspaceRoot, job: localMatch };
      }
      throw new Error(`Job ${localMatch.id} is already ${localMatch.status} and cannot be cancelled.`);
    }

    const crossWorkspaceMatch = findExactJobReference(sortJobsNewestFirst(listAllTrackedJobs()), reference);
    if (crossWorkspaceMatch) {
      if (isActive(crossWorkspaceMatch)) {
        return { workspaceRoot: crossWorkspaceMatch.workspaceRoot, job: crossWorkspaceMatch };
      }
      throw new Error(`Job ${crossWorkspaceMatch.id} is already ${crossWorkspaceMatch.status} and cannot be cancelled.`);
    }

    throw new Error(`No active job found for "${reference}".`);
  }

  const activeJobs = jobs.filter(isActive);

  const sessionScopedActiveJobs = filterJobsForCurrentSession(activeJobs, options);

  if (sessionScopedActiveJobs.length === 1) {
    return { workspaceRoot, job: sessionScopedActiveJobs[0] };
  }
  if (sessionScopedActiveJobs.length > 1) {
    throw new Error("Multiple Codex jobs are active. Pass a job id to cancel.");
  }

  if (getCurrentSessionId(options)) {
    throw new Error("No active Codex jobs to cancel for this session.");
  }

  throw new Error("No active Codex jobs to cancel.");
}
