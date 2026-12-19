#!/usr/bin/env node
// Antigravity Stop Hook：当项目开启 stopReviewGate 时，自动调用 Codex 审查未提交改动，存在实质缺陷则拦截并要求修复。

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { getCodexAvailability, parseStructuredOutput, readOutputSchema, runAppServerTurn } from "./lib/codex.mjs";
import { collectReviewContext, ensureGitRepository, getWorkingTreeState } from "./lib/git.mjs";
import { readProcessStartTimeMs } from "./lib/process.mjs";
import { interpolateTemplate, loadPromptTemplate } from "./lib/prompts.mjs";
import { generateJobId, getConfig, listJobs, readJobFile, resolveEffectivePluginConfig, resolveJobFile, updateState, upsertJob, writeJobFile } from "./lib/state.mjs";
import { createJobProgressUpdater } from "./lib/tracked-jobs.mjs";
import {
  computeWorkingTreeFingerprint,
  formatStopGateReason,
  inspectCurrentTurnTranscript,
  loadConversationStopGateState,
  saveConversationStopGateState
} from "./lib/stop-gate.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const REVIEW_SCHEMA = path.join(ROOT_DIR, "schemas", "review-output.schema.json");
const DEFAULT_MAX_BLOCKS = 2;
const QUEUED_NO_PID_GRACE_MS = 60_000;
const ALLOW_RESULT = { decision: "allow" };

function resolveMaxBlocks(env = process.env) {
  const parsed = Number(env.CODEX_COMPANION_STOP_GATE_MAX_BLOCKS);
  if (Number.isFinite(parsed) && parsed >= 1) {
    return Math.floor(parsed);
  }
  return DEFAULT_MAX_BLOCKS;
}

function resolveHookCwd(payload) {
  if (typeof payload?.cwd === "string" && payload.cwd.trim()) {
    return payload.cwd.trim();
  }
  if (Array.isArray(payload?.workspacePaths) && typeof payload.workspacePaths[0] === "string" && payload.workspacePaths[0].trim()) {
    return payload.workspacePaths[0].trim();
  }
  return process.cwd();
}

function isProcessAlive(pid) {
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

function resolveDirectoryForPath(targetPath, baseCwd) {
  const resolved = path.resolve(baseCwd, targetPath);
  try {
    const stat = fs.lstatSync(resolved);
    return stat.isDirectory() ? resolved : path.dirname(resolved);
  } catch {
    return path.extname(resolved) ? path.dirname(resolved) : resolved;
  }
}

function collectCandidateDirs(payload, editedPaths = []) {
  const baseCwd = resolveHookCwd(payload);
  const dirs = [];
  const seen = new Set();

  function addDir(candidate) {
    if (typeof candidate !== "string" || !candidate.trim()) {
      return;
    }
    const normalized = path.resolve(baseCwd, candidate.trim());
    if (!seen.has(normalized)) {
      seen.add(normalized);
      dirs.push(normalized);
    }
  }

  for (const editedPath of editedPaths) {
    if (typeof editedPath === "string" && editedPath.trim()) {
      addDir(resolveDirectoryForPath(editedPath.trim(), baseCwd));
    }
  }
  addDir(baseCwd);
  if (Array.isArray(payload?.workspacePaths)) {
    for (const workspacePath of payload.workspacePaths) {
      addDir(workspacePath);
    }
  }
  return dirs;
}

function hasBlockingActiveJob(workspaceRoot, conversationId, listJobsFn, isProcessAliveFn) {
  const jobs = listJobsFn(workspaceRoot);
  const nowMs = Date.now();
  return jobs.some((job) => {
    if (job?.status !== "queued" && job?.status !== "running") {
      return false;
    }
    const matchesScope = job.write === true || Boolean(conversationId && job.sessionId === conversationId);
    if (!matchesScope) {
      return false;
    }
    if (job.status === "queued" && (!Number.isInteger(job.pid) || job.pid <= 0)) {
      const refMs = Date.parse(job.updatedAt ?? job.createdAt ?? "");
      return !Number.isFinite(refMs) || nowMs - refMs <= QUEUED_NO_PID_GRACE_MS;
    }
    return isProcessAliveFn(job.pid);
  });
}

function buildStopGatePrompt(context, lastUserInput) {
  const template = loadPromptTemplate(ROOT_DIR, "stop-review-gate");
  return interpolateTemplate(template, {
    TARGET_LABEL: context.target.label,
    USER_REQUEST: String(lastUserInput ?? "").trim() || "(not provided)",
    REVIEW_COLLECTION_GUIDANCE: context.collectionGuidance,
    REVIEW_INPUT: context.content
  });
}

function startStopGateJob(entry) {
  const jobId = generateJobId("gate");
  const pidStartedAt = readProcessStartTimeMs(process.pid);
  const runningRecord = {
    id: jobId,
    kind: "stop-gate",
    kindLabel: "stop-gate",
    jobClass: "review",
    executionMode: "stop-gate",
    title: "Codex Stop Review Gate",
    workspaceRoot: entry.workspaceRoot,
    ...(entry.conversationId ? { sessionId: entry.conversationId } : {}),
    status: "running",
    phase: "starting",
    pid: process.pid,
    ...(Number.isFinite(pidStartedAt) ? { pidStartedAt } : {}),
    summary: "Running Stop Review Gate...",
    model: entry.model ?? null,
    reasoningEffort: entry.reasoningEffort ?? null,
    fingerprint: entry.fingerprint ?? null,
    createdAt: entry.startedAt,
    startedAt: entry.startedAt
  };
  writeJobFile(entry.workspaceRoot, jobId, runningRecord);
  upsertJob(entry.workspaceRoot, runningRecord);
  return { jobId, onProgress: createJobProgressUpdater(entry.workspaceRoot, jobId) };
}

function recordStopGateJob(entry) {
  const jobId = entry.jobId || generateJobId("gate");
  const isFailed = entry.status === "failed";
  const summary = isFailed
    ? String(entry.errorMessage || "Stop gate review failed.").trim()
    : String(entry.review?.summary ?? (entry.blocked ? "Stop gate blocked turn completion." : "Stop gate approved changes.")).trim();
  const rendered = isFailed
    ? `Stop Review Gate failed.\n\nError: ${summary}\n`
    : entry.blocked
      ? formatStopGateReason(entry.review)
      : `Stop Review Gate approved working tree changes.\n\nSummary: ${summary}\n`;
  const jobRecord = {
    id: jobId,
    kind: "stop-gate",
    kindLabel: "stop-gate",
    jobClass: "review",
    executionMode: "stop-gate",
    title: "Codex Stop Review Gate",
    workspaceRoot: entry.workspaceRoot,
    ...(entry.conversationId ? { sessionId: entry.conversationId } : {}),
    status: isFailed ? "failed" : "completed",
    phase: isFailed ? "failed" : "done",
    pid: null,
    summary,
    ...(isFailed ? { errorMessage: summary } : {}),
    verdict: isFailed ? null : entry.review?.verdict ?? (entry.blocked ? "needs-attention" : "approve"),
    blocked: isFailed ? false : Boolean(entry.blocked),
    findingsCount: isFailed ? null : entry.findingsCount ?? 0,
    fingerprint: entry.fingerprint ?? null,
    model: entry.model ?? null,
    reasoningEffort: entry.reasoningEffort ?? null,
    tokenUsage: entry.tokenUsage ?? null,
    durationMs: entry.durationMs ?? 0,
    threadId: entry.threadId ?? null,
    turnId: entry.turnId ?? null,
    createdAt: entry.startedAt,
    startedAt: entry.startedAt,
    completedAt: entry.completedAt
  };
  const jobFile = resolveJobFile(entry.workspaceRoot, jobId);
  updateState(entry.workspaceRoot, (state) => {
    const idx = state.jobs.findIndex((item) => item.id === jobId);
    const existing = idx === -1 ? null : state.jobs[idx];
    if (existing && (existing.status === "cancelled" || existing.cancelRequestedAt)) {
      const cancelAt = existing.completedAt ?? entry.completedAt;
      state.jobs[idx] = { ...existing, status: "cancelled", phase: "cancelled", pid: null, completedAt: cancelAt, updatedAt: entry.completedAt };
      if (fs.existsSync(jobFile)) {
        writeJobFile(entry.workspaceRoot, jobId, { ...readJobFile(jobFile), status: "cancelled", phase: "cancelled", pid: null, completedAt: cancelAt });
      }
      return;
    }
    if (idx === -1) {
      state.jobs.unshift({ ...jobRecord, updatedAt: entry.completedAt });
    } else {
      state.jobs[idx] = { ...existing, ...jobRecord, updatedAt: entry.completedAt };
    }
    writeJobFile(entry.workspaceRoot, jobId, {
      ...jobRecord,
      result: isFailed
        ? { review: "Stop Review Gate", target: { mode: "working-tree", label: "working tree diff" }, error: summary }
        : { review: "Stop Review Gate", target: { mode: "working-tree", label: "working tree diff" }, blocked: Boolean(entry.blocked), result: entry.review },
      rendered
    });
  });
}

export async function evaluateStopReviewGateHook(payload, deps = {}) {
  if (!payload || typeof payload !== "object") {
    return ALLOW_RESULT;
  }

  const env = deps.env ?? process.env;
  const getConfigFn = deps.getConfig ?? getConfig;
  const listJobsFn = deps.listJobs ?? listJobs;
  const isProcessAliveFn = deps.isProcessAlive ?? isProcessAlive;
  const resolveWorkspaceRootFn = deps.resolveWorkspaceRoot ?? resolveWorkspaceRoot;
  const ensureGitRepositoryFn = deps.ensureGitRepository ?? ensureGitRepository;
  const getWorkingTreeStateFn = deps.getWorkingTreeState ?? getWorkingTreeState;
  const inspectTranscriptFn = deps.inspectCurrentTurnTranscript ?? inspectCurrentTurnTranscript;
  const computeFingerprintFn = deps.computeWorkingTreeFingerprint ?? computeWorkingTreeFingerprint;
  const loadConversationStateFn = deps.loadConversationStopGateState ?? loadConversationStopGateState;
  const saveConversationStateFn = deps.saveConversationStopGateState ?? saveConversationStopGateState;
  const getCodexAvailabilityFn = deps.getCodexAvailability ?? getCodexAvailability;
  const collectReviewContextFn = deps.collectReviewContext ?? collectReviewContext;
  const runReviewTurnFn = deps.runAppServerTurn ?? runAppServerTurn;
  const resolveEffectiveConfigFn = deps.resolveEffectivePluginConfig ?? (deps.getConfig ? null : resolveEffectivePluginConfig);
  const startStopGateJobFn = deps.startStopGateJob ?? (deps.getConfig ? null : startStopGateJob);
  const recordStopGateJobFn = deps.recordStopGateJob ?? (deps.getConfig ? null : recordStopGateJob);

  if (payload.terminationReason && payload.terminationReason !== "NO_TOOL_CALL") {
    return ALLOW_RESULT;
  }
  if (payload.fullyIdle === false) {
    return ALLOW_RESULT;
  }

  const baseCwd = resolveHookCwd(payload);
  const turnOverview = inspectTranscriptFn(payload.transcriptPath, null, { defaultCwd: baseCwd });
  if (!turnOverview?.available || !turnOverview.hasWorkspaceEdits) {
    return ALLOW_RESULT;
  }

  const candidateDirs = collectCandidateDirs(payload, turnOverview.editedPaths);
  const visitedWorkspaces = new Set();
  const targets = [];

  for (const dir of candidateDirs) {
    const workspaceRoot = resolveWorkspaceRootFn(dir);
    if (visitedWorkspaces.has(workspaceRoot)) {
      continue;
    }
    visitedWorkspaces.add(workspaceRoot);

    if (!getConfigFn(workspaceRoot)?.stopReviewGate) {
      continue;
    }

    let repoRoot;
    try {
      repoRoot = ensureGitRepositoryFn(workspaceRoot);
    } catch {
      continue;
    }

    const workingTreeState = getWorkingTreeStateFn(repoRoot);
    if (!workingTreeState?.isDirty) {
      continue;
    }

    const repoTurnSummary = inspectTranscriptFn(payload.transcriptPath, repoRoot, { defaultCwd: baseCwd });
    if (!repoTurnSummary?.available || repoTurnSummary.endedWithManualReview || !repoTurnSummary.hasWorkspaceEdits) {
      continue;
    }

    targets.push({ workspaceRoot, repoRoot, workingTreeState });
  }

  if (targets.length === 0) {
    return ALLOW_RESULT;
  }

  const conversationId = String(payload.conversationId ?? "").trim();
  const conversationKey = conversationId || "default";
  const continuationActive = payload.continuationActive === true;
  const maxBlocks = resolveMaxBlocks(env);
  const blockingReasons = [];

  for (const { workspaceRoot, repoRoot, workingTreeState } of targets) {
    const fingerprint = computeFingerprintFn(repoRoot, workingTreeState);
    const previous = loadConversationStateFn(workspaceRoot, conversationKey) ?? {};
    const currentBlocks = continuationActive ? Number(previous.consecutiveBlocks ?? 0) : 0;

    if (fingerprint !== null && previous.lastReviewedFingerprint === fingerprint) {
      continue;
    }
    if (continuationActive && currentBlocks >= maxBlocks) {
      continue;
    }
    if (hasBlockingActiveJob(workspaceRoot, conversationId, listJobsFn, isProcessAliveFn)) {
      continue;
    }
    if (!getCodexAvailabilityFn(repoRoot)?.available) {
      continue;
    }

    const effectiveConfig = resolveEffectiveConfigFn ? resolveEffectiveConfigFn(workspaceRoot) : null;
    const startedAt = new Date().toISOString();
    const startedMs = Date.now();
    let activeGate = null;
    if (startStopGateJobFn) {
      try {
        activeGate = startStopGateJobFn({
          workspaceRoot,
          conversationId,
          startedAt,
          fingerprint,
          model: effectiveConfig?.model ?? null,
          reasoningEffort: effectiveConfig?.reasoningEffort ?? null
        });
      } catch {
        // Ignore non-fatal telemetry write errors inside Stop hook.
      }
    }
    const writeGateOutcome = (entry) => {
      if (!recordStopGateJobFn) {
        return;
      }
      try {
        recordStopGateJobFn({ ...entry, jobId: activeGate?.jobId ?? null });
      } catch {
        // Ignore non-fatal telemetry write errors inside Stop hook.
      }
    };

    let result;
    try {
      const target = { mode: "working-tree", label: "working tree diff", explicit: true };
      const context = collectReviewContextFn(repoRoot, target);
      const prompt = buildStopGatePrompt(context, payload.lastUserInput);
      result = await runReviewTurnFn(repoRoot, {
        prompt,
        model: effectiveConfig?.model ?? null,
        effort: effectiveConfig?.reasoningEffort ?? null,
        sandbox: "read-only",
        outputSchema: readOutputSchema(REVIEW_SCHEMA),
        ...(activeGate?.onProgress ? { onProgress: activeGate.onProgress } : {})
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[codex-stop-gate] ${repoRoot}: ${errorMessage}\n`);
      writeGateOutcome({
        workspaceRoot,
        conversationId,
        status: "failed",
        errorMessage,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: Math.max(0, Date.now() - startedMs),
        fingerprint,
        blocked: false,
        findingsCount: null,
        model: effectiveConfig?.model ?? null,
        reasoningEffort: effectiveConfig?.reasoningEffort ?? null,
        tokenUsage: null,
        threadId: null,
        turnId: null
      });
      continue;
    }

    const parsed = parseStructuredOutput(result?.finalMessage ?? "", {
      status: result?.status ?? 1,
      failureMessage: result?.error?.message ?? result?.stderr ?? ""
    });
    if ((result?.status ?? 1) !== 0 || !parsed.parsed) {
      const errorMessage = parsed.parseError || result?.error?.message || result?.stderr || `Codex exited with status ${result?.status ?? 1}.`;
      writeGateOutcome({
        workspaceRoot,
        conversationId,
        status: "failed",
        errorMessage,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: Math.max(0, Date.now() - startedMs),
        fingerprint,
        blocked: false,
        findingsCount: null,
        model: result?.model ?? effectiveConfig?.model ?? null,
        reasoningEffort: result?.effort ?? effectiveConfig?.reasoningEffort ?? null,
        tokenUsage: result?.tokenUsage ?? null,
        threadId: result?.threadId ?? null,
        turnId: result?.turnId ?? null
      });
      continue;
    }

    const review = parsed.parsed;
    const findings = Array.isArray(review.findings) ? review.findings : [];
    const shouldBlock = review.verdict === "needs-attention" && findings.length > 0;
    const completedAt = new Date().toISOString();
    const durationMs = Math.max(0, Date.now() - startedMs);

    saveConversationStateFn(workspaceRoot, conversationKey, {
      lastReviewedFingerprint: fingerprint,
      consecutiveBlocks: shouldBlock ? currentBlocks + 1 : 0,
      updatedAt: completedAt
    });

    writeGateOutcome({
      workspaceRoot,
      conversationId,
      status: "completed",
      startedAt,
      completedAt,
      durationMs,
      fingerprint,
      blocked: shouldBlock,
      review,
      findingsCount: findings.length,
      model: result?.model ?? effectiveConfig?.model ?? null,
      reasoningEffort: result?.effort ?? effectiveConfig?.reasoningEffort ?? null,
      tokenUsage: result?.tokenUsage ?? null,
      threadId: result?.threadId ?? null,
      turnId: result?.turnId ?? null
    });

    if (shouldBlock) {
      const reason = formatStopGateReason(review);
      blockingReasons.push(targets.length > 1 ? `[Workspace: ${repoRoot}]\n${reason}` : reason);
    }
  }

  if (blockingReasons.length > 0) {
    return {
      decision: "continue",
      reason: blockingReasons.join("\n\n---\n\n")
    };
  }

  return ALLOW_RESULT;
}

async function main() {
  const rawInput = fs.readFileSync(0, "utf8").trim();
  if (!rawInput) {
    process.stdout.write(`${JSON.stringify(ALLOW_RESULT)}\n`);
    return;
  }

  let payload;
  try {
    payload = JSON.parse(rawInput);
  } catch {
    process.stdout.write(`${JSON.stringify(ALLOW_RESULT)}\n`);
    return;
  }

  const result = await evaluateStopReviewGateHook(payload);
  process.stdout.write(`${JSON.stringify(result)}\n`);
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
    process.stderr.write(`[codex-stop-gate] ${error instanceof Error ? error.message : String(error)}\n`);
    process.stdout.write(`${JSON.stringify(ALLOW_RESULT)}\n`);
  });
}
