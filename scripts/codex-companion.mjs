#!/usr/bin/env node
// 源自 openai/codex-plugin-cc，已适配 Antigravity 插件体系，补齐后台 review worker 与 stop-broker 子命令。

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { parseArgs } from "./lib/args.mjs";
import {
  clearBrokerSession,
  isOwnedBrokerProcess,
  loadBrokerSession,
  sendBrokerShutdown,
  teardownBrokerSession
} from "./lib/broker-lifecycle.mjs";
import {
  buildPersistentTaskThreadName,
  DEFAULT_CONTINUE_PROMPT,
  findLatestTaskThread,
  getCodexAuthStatus,
  getCodexAvailability,
  getSessionRuntimeStatus,
  interruptAppServerTurn,
  parseStructuredOutput,
  readOutputSchema,
  runAppServerReview,
  runAppServerTurn
} from "./lib/codex.mjs";
import { readStdinIfPiped } from "./lib/fs.mjs";
import { collectReviewContext, ensureGitRepository, resolveReviewTarget } from "./lib/git.mjs";
import { tryQueryWorkerViaHost, trySpawnWorkerViaHost } from "./lib/host-launcher.mjs";
import { binaryAvailable, readProcessStartTimeMs, terminateProcessTree } from "./lib/process.mjs";
import { loadPromptTemplate, interpolateTemplate } from "./lib/prompts.mjs";
import {
  generateJobId,
  getConfig,
  listJobs,
  resolveEffectivePluginConfig,
  setConfig,
  updateState,
  upsertJob,
  writeJobFile
} from "./lib/state.mjs";
import {
  buildSingleJobSnapshot,
  buildStatusSnapshot,
  inspectJobProcessOwnership,
  isPidAlive,
  readStoredJob,
  reconcileDeadJobs,
  resolveCancelableJob,
  resolveResultJob,
  sortJobsNewestFirst
} from "./lib/job-control.mjs";
import {
  appendLogLine,
  createJobLogFile,
  createJobProgressUpdater,
  createJobRecord,
  createProgressReporter,
  nowIso,
  runTrackedJob,
  SESSION_ID_ENV
} from "./lib/tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";
import {
  renderNativeReviewResult,
  renderReviewResult,
  renderStoredJobResult,
  renderCancelReport,
  renderJobStatusReport,
  renderSetupReport,
  renderStatusReport,
  renderTaskResult
} from "./lib/render.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const REVIEW_SCHEMA = path.join(ROOT_DIR, "schemas", "review-output.schema.json");
const DEFAULT_STATUS_WAIT_TIMEOUT_MS = 240000;
const DEFAULT_STATUS_POLL_INTERVAL_MS = 2000;
const VALID_REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
const MODEL_ALIASES = new Map([["spark", "gpt-5.3-codex-spark"]]);
const STOP_REVIEW_TASK_MARKER = "Run a stop-gate review of the previous Antigravity turn.";

function printUsage() {
  console.log(
    [
      "Usage:",
      "  node scripts/codex-companion.mjs setup [--cwd <dir>] [--enable-review-gate|--disable-review-gate] [--json]",
      "  node scripts/codex-companion.mjs review [--cwd <dir>] [--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>] [--model <model>] [--effort <none|minimal|low|medium|high|xhigh|max|ultra>]",
      "  node scripts/codex-companion.mjs adversarial-review [--cwd <dir>] [--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>] [--model <model>] [--effort <none|minimal|low|medium|high|xhigh|max|ultra>] [focus text]",
      "  node scripts/codex-companion.mjs task [--cwd <dir>] [--background] [--write] [--add-dir <dir>]... [--resume-last|--resume|--fresh] [--model <model|spark>] [--effort <none|minimal|low|medium|high|xhigh|max|ultra>] [prompt]",
      "  node scripts/codex-companion.mjs status [job-id] [--cwd <dir>] [--wait] [--timeout-ms <ms>] [--all] [--json]",
      "  node scripts/codex-companion.mjs result [job-id] [--cwd <dir>] [--json]",
      "  node scripts/codex-companion.mjs cancel [job-id] [--cwd <dir>] [--json]",
      "  node scripts/codex-companion.mjs stop-broker [--cwd <dir>] [--json]"
    ].join("\n")
  );
}

function outputResult(value, asJson) {
  if (asJson) {
    console.log(JSON.stringify(value, null, 2));
  } else {
    process.stdout.write(value);
  }
}

function outputCommandResult(payload, rendered, asJson) {
  outputResult(asJson ? payload : rendered, asJson);
}

function normalizeRequestedModel(model) {
  if (model == null) {
    return null;
  }
  const normalized = String(model).trim();
  if (!normalized) {
    return null;
  }
  return MODEL_ALIASES.get(normalized.toLowerCase()) ?? normalized;
}

function normalizeReasoningEffort(effort) {
  if (effort == null) {
    return null;
  }
  const normalized = String(effort).trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  if (!VALID_REASONING_EFFORTS.has(normalized)) {
    throw new Error(
      `Unsupported reasoning effort "${effort}". Use one of: none, minimal, low, medium, high, xhigh, max, ultra.`
    );
  }
  return normalized;
}

function parseCommandInput(argv, config = {}) {
  return parseArgs(argv, {
    ...config,
    aliasMap: {
      C: "cwd",
      ...(config.aliasMap ?? {})
    }
  });
}

function resolveCommandCwd(options = {}) {
  return options.cwd ? path.resolve(process.cwd(), options.cwd) : process.cwd();
}

function resolveCommandWorkspace(options = {}) {
  return resolveWorkspaceRoot(resolveCommandCwd(options));
}

function resolveWritableRoots(cwd, rawAddDirs = []) {
  const roots = [];
  const seen = new Set();
  for (const entry of rawAddDirs) {
    const normalized = String(entry ?? "").trim();
    if (!normalized) {
      continue;
    }
    const resolved = path.resolve(cwd, normalized);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`--add-dir path does not exist or is not a directory: ${resolved}`);
    }
    if (!seen.has(resolved)) {
      seen.add(resolved);
      roots.push(resolved);
    }
  }
  return roots;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shorten(text, limit = 96) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) {
    return "";
  }
  if (normalized.length <= limit) {
    return normalized;
  }
  return `${normalized.slice(0, limit - 3)}...`;
}

function firstMeaningfulLine(text, fallback) {
  const line = String(text ?? "")
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find(Boolean);
  return line ?? fallback;
}

async function buildSetupReport(cwd, actionsTaken = []) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const nodeStatus = binaryAvailable("node", ["--version"], { cwd });
  const npmStatus = binaryAvailable("npm", ["--version"], { cwd });
  const codexStatus = getCodexAvailability(cwd);
  const authStatus = await getCodexAuthStatus(cwd);
  const config = getConfig(workspaceRoot);

  const nextSteps = [];
  if (!codexStatus.available) {
    nextSteps.push("Install Codex with `npm install -g @openai/codex`.");
  }
  if (codexStatus.available && !authStatus.loggedIn && authStatus.requiresOpenaiAuth) {
    nextSteps.push("Run `codex login`.");
    nextSteps.push("If browser login is blocked, retry with `codex login --device-auth` or `codex login --with-api-key`.");
  }

  return {
    ready: nodeStatus.available && codexStatus.available && authStatus.loggedIn,
    node: nodeStatus,
    npm: npmStatus,
    codex: codexStatus,
    auth: authStatus,
    sessionRuntime: getSessionRuntimeStatus(process.env, workspaceRoot),
    reviewGateEnabled: Boolean(config.stopReviewGate),
    actionsTaken,
    nextSteps
  };
}

async function handleSetup(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json", "enable-review-gate", "disable-review-gate"]
  });

  if (options["enable-review-gate"] && options["disable-review-gate"]) {
    throw new Error("Choose either --enable-review-gate or --disable-review-gate.");
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const actionsTaken = [];

  if (options["enable-review-gate"]) {
    setConfig(workspaceRoot, "stopReviewGate", true);
    actionsTaken.push(`Enabled the stop-time review gate for ${workspaceRoot}.`);
  } else if (options["disable-review-gate"]) {
    setConfig(workspaceRoot, "stopReviewGate", false);
    actionsTaken.push(`Disabled the stop-time review gate for ${workspaceRoot}.`);
  }

  const finalReport = await buildSetupReport(cwd, actionsTaken);
  outputResult(options.json ? finalReport : renderSetupReport(finalReport), options.json);
}

function buildAdversarialReviewPrompt(context, focusText) {
  const template = loadPromptTemplate(ROOT_DIR, "adversarial-review");
  return interpolateTemplate(template, {
    REVIEW_KIND: "Adversarial Review",
    TARGET_LABEL: context.target.label,
    USER_FOCUS: focusText || "No extra focus provided.",
    REVIEW_COLLECTION_GUIDANCE: context.collectionGuidance,
    REVIEW_INPUT: context.content
  });
}

function ensureCodexAvailable(cwd) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `codex-setup`.");
  }
}

function buildNativeReviewTarget(target) {
  if (target.mode === "working-tree") {
    return { type: "uncommittedChanges" };
  }

  if (target.mode === "branch") {
    return { type: "baseBranch", branch: target.baseRef };
  }

  return null;
}

function validateNativeReviewRequest(target, focusText) {
  if (focusText.trim()) {
    throw new Error(
      `\`codex-review\` maps directly to the built-in reviewer and does not support custom focus text. Retry with \`codex-adversarial-review ${focusText.trim()}\` for focused review instructions.`
    );
  }

  const nativeTarget = buildNativeReviewTarget(target);
  if (!nativeTarget) {
    throw new Error("This `codex-review` target is not supported by the built-in reviewer. Retry with `codex-adversarial-review` for custom targeting.");
  }

  return nativeTarget;
}

function renderStatusPayload(report, asJson) {
  return asJson ? report : renderStatusReport(report);
}

function isActiveJobStatus(status) {
  return status === "queued" || status === "running";
}

function getCurrentSessionId() {
  return process.env[SESSION_ID_ENV] ?? null;
}

function filterJobsForCurrentSession(jobs) {
  const sessionId = getCurrentSessionId();
  if (!sessionId) {
    return jobs;
  }
  return jobs.filter((job) => job.sessionId === sessionId);
}

function findLatestResumableTaskJob(jobs) {
  return (
    jobs.find(
      (job) =>
        job.jobClass === "task" &&
        job.threadId &&
        job.status !== "queued" &&
        job.status !== "running"
    ) ?? null
  );
}

async function waitForSingleJobSnapshot(cwd, reference, options = {}) {
  const timeoutMs = Math.max(0, Number(options.timeoutMs) || DEFAULT_STATUS_WAIT_TIMEOUT_MS);
  const pollIntervalMs = Math.max(100, Number(options.pollIntervalMs) || DEFAULT_STATUS_POLL_INTERVAL_MS);
  const deadline = Date.now() + timeoutMs;
  let snapshot = buildSingleJobSnapshot(cwd, reference);
  const resolvedJobId = snapshot.job.id;

  while (isActiveJobStatus(snapshot.job.status) && Date.now() < deadline) {
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
    snapshot = buildSingleJobSnapshot(snapshot.workspaceRoot, resolvedJobId);
  }

  return {
    ...snapshot,
    waitTimedOut: isActiveJobStatus(snapshot.job.status),
    timeoutMs
  };
}

async function resolveLatestTrackedTaskThread(cwd, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const sessionId = getCurrentSessionId();
  const jobs = sortJobsNewestFirst(reconcileDeadJobs(workspaceRoot)).filter((job) => job.id !== options.excludeJobId);
  const visibleJobs = filterJobsForCurrentSession(jobs);
  const activeTask = visibleJobs.find((job) => job.jobClass === "task" && (job.status === "queued" || job.status === "running"));
  if (activeTask) {
    throw new Error(`Task ${activeTask.id} is still running. Check codex-jobs (status) before continuing it.`);
  }

  const trackedTask = findLatestResumableTaskJob(visibleJobs);
  if (trackedTask) {
    return { id: trackedTask.threadId };
  }

  if (sessionId) {
    return null;
  }

  return findLatestTaskThread(workspaceRoot);
}

const NATIVE_PRIORITY_TO_SEVERITY = { "0": "critical", "1": "high", "2": "medium", "3": "low" };

export function parseNativeReviewFindings(reviewText) {
  const lines = String(reviewText ?? "").split(/\r?\n/);
  const findings = [];
  let current = null;

  for (const rawLine of lines) {
    const headerMatch = rawLine.match(/^\s*-\s*\[P([0-3])\]\s+(.+?)\s*$/);
    if (headerMatch) {
      if (current) {
        current.body = current.bodyLines.join("\n").trim();
        delete current.bodyLines;
        findings.push(current);
      }
      const severity = NATIVE_PRIORITY_TO_SEVERITY[headerMatch[1]] ?? "medium";
      const rest = headerMatch[2].trim();
      let title = rest;
      let file = "";
      let lineStart = null;
      let lineEnd = null;
      const locMatch = rest.match(/^(.+)\s+(?:—|--)\s+`?([^`]+?)`?$/);
      if (locMatch) {
        title = locMatch[1].trim();
        const rawLoc = locMatch[2].trim();
        const lineMatch = rawLoc.match(/^(.+?):(\d+)(?:-(\d+))?$/);
        if (lineMatch) {
          file = lineMatch[1].trim();
          lineStart = Number(lineMatch[2]);
          lineEnd = lineMatch[3] ? Number(lineMatch[3]) : lineStart;
        } else {
          file = rawLoc;
        }
      }
      current = { severity, title, file, line_start: lineStart, line_end: lineEnd, body: "", bodyLines: [] };
      continue;
    }
    if (current) {
      if (/^\s+\S/.test(rawLine)) {
        current.bodyLines.push(rawLine.trim());
      } else if (!rawLine.trim()) {
        if (current.bodyLines.length > 0) {
          current.bodyLines.push("");
        }
      } else {
        current.body = current.bodyLines.join("\n").trim();
        delete current.bodyLines;
        findings.push(current);
        current = null;
      }
    }
  }

  if (current) {
    current.body = current.bodyLines.join("\n").trim();
    delete current.bodyLines;
    findings.push(current);
  }
  return findings;
}

async function executeReviewRun(request) {
  ensureCodexAvailable(request.cwd);
  ensureGitRepository(request.cwd);

  const target = resolveReviewTarget(request.cwd, {
    base: request.base,
    scope: request.scope
  });
  const focusText = request.focusText?.trim() ?? "";
  const reviewName = request.reviewName ?? "Review";
  if (reviewName === "Review") {
    const reviewTarget = validateNativeReviewRequest(target, focusText);
    const result = await runAppServerReview(request.cwd, {
      target: reviewTarget,
      model: request.model,
      effort: request.effort ?? null,
      onProgress: request.onProgress
    });
    const nativeFindings = parseNativeReviewFindings(result.reviewText);
    const nativeVerdict =
      result.status !== 0 ? null : nativeFindings.length > 0 ? "needs-attention" : result.reviewText?.trim() ? "approve" : null;
    const summaryText = firstMeaningfulLine(result.reviewText, `${reviewName} completed.`);
    const payload = {
      review: reviewName,
      target,
      threadId: result.threadId,
      sourceThreadId: result.sourceThreadId,
      codex: {
        status: result.status,
        stderr: result.stderr,
        stdout: result.reviewText,
        reasoning: result.reasoningSummary
      },
      result: {
        verdict: nativeVerdict,
        summary: summaryText,
        findings: nativeFindings
      }
    };
    const rendered = renderNativeReviewResult(
      {
        status: result.status,
        stdout: result.reviewText,
        stderr: result.stderr
      },
      { reviewLabel: reviewName, targetLabel: target.label, reasoningSummary: result.reasoningSummary }
    );

    return {
      exitStatus: result.status,
      threadId: result.threadId,
      turnId: result.turnId,
      model: result.model ?? request.model ?? null,
      reasoningEffort: result.effort ?? request.effort ?? null,
      tokenUsage: result.tokenUsage ?? null,
      verdict: nativeVerdict,
      findingsCount: nativeFindings.length,
      payload,
      rendered,
      summary: summaryText,
      jobTitle: `Codex ${reviewName}`,
      jobClass: "review",
      targetLabel: target.label
    };
  }

  const context = collectReviewContext(request.cwd, target);
  const prompt = buildAdversarialReviewPrompt(context, focusText);
  const result = await runAppServerTurn(context.repoRoot, {
    prompt,
    model: request.model,
    effort: request.effort ?? null,
    sandbox: "read-only",
    outputSchema: readOutputSchema(REVIEW_SCHEMA),
    onProgress: request.onProgress
  });
  const parsed = parseStructuredOutput(result.finalMessage, {
    status: result.status,
    failureMessage: result.error?.message ?? result.stderr
  });
  const payload = {
    review: reviewName,
    target,
    threadId: result.threadId,
    context: {
      repoRoot: context.repoRoot,
      branch: context.branch,
      summary: context.summary
    },
    codex: {
      status: result.status,
      stderr: result.stderr,
      stdout: result.finalMessage,
      reasoning: result.reasoningSummary
    },
    result: parsed.parsed,
    rawOutput: parsed.rawOutput,
    parseError: parsed.parseError,
    reasoningSummary: result.reasoningSummary
  };

  const findings = Array.isArray(parsed.parsed?.findings) ? parsed.parsed.findings : [];
  return {
    exitStatus: result.status,
    threadId: result.threadId,
    turnId: result.turnId,
    model: result.model ?? request.model ?? null,
    reasoningEffort: result.effort ?? request.effort ?? null,
    tokenUsage: result.tokenUsage ?? null,
    verdict: parsed.parsed?.verdict ?? null,
    findingsCount: findings.length,
    payload,
    rendered: renderReviewResult(parsed, {
      reviewLabel: reviewName,
      targetLabel: context.target.label,
      reasoningSummary: result.reasoningSummary
    }),
    summary: parsed.parsed?.summary ?? parsed.parseError ?? firstMeaningfulLine(result.finalMessage, `${reviewName} finished.`),
    jobTitle: `Codex ${reviewName}`,
    jobClass: "review",
    targetLabel: context.target.label
  };
}


async function executeTaskRun(request) {
  const workspaceRoot = resolveWorkspaceRoot(request.cwd);
  ensureCodexAvailable(request.cwd);

  const taskMetadata = buildTaskRunMetadata({
    prompt: request.prompt,
    resumeLast: request.resumeLast
  });

  let resumeThreadId = null;
  if (request.resumeLast) {
    const latestThread = await resolveLatestTrackedTaskThread(workspaceRoot, {
      excludeJobId: request.jobId
    });
    if (!latestThread) {
      throw new Error("No previous Codex task thread was found for this repository.");
    }
    resumeThreadId = latestThread.id;
  }

  if (!request.prompt && !resumeThreadId) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
  }

  const result = await runAppServerTurn(workspaceRoot, {
    resumeThreadId,
    prompt: request.prompt,
    defaultPrompt: resumeThreadId ? DEFAULT_CONTINUE_PROMPT : "",
    model: request.model,
    effort: request.effort,
    sandbox: request.write ? "workspace-write" : "read-only",
    writableRoots: request.addDirs ?? [],
    onProgress: request.onProgress,
    persistThread: true,
    threadName: resumeThreadId ? null : buildPersistentTaskThreadName(request.prompt || DEFAULT_CONTINUE_PROMPT)
  });

  const rawOutput = typeof result.finalMessage === "string" ? result.finalMessage : "";
  const failureMessage = result.error?.message ?? result.stderr ?? "";
  const rendered = renderTaskResult(
    {
      status: result.status,
      rawOutput,
      failureMessage,
      reasoningSummary: result.reasoningSummary
    },
    {
      title: taskMetadata.title,
      jobId: request.jobId ?? null,
      write: Boolean(request.write)
    }
  );
  const payload = {
    status: result.status,
    threadId: result.threadId,
    rawOutput,
    failureMessage,
    touchedFiles: result.touchedFiles,
    reasoningSummary: result.reasoningSummary
  };

  return {
    exitStatus: result.status,
    threadId: result.threadId,
    turnId: result.turnId,
    model: result.model ?? request.model ?? null,
    reasoningEffort: result.effort ?? request.effort ?? null,
    tokenUsage: result.tokenUsage ?? null,
    payload,
    rendered,
    summary:
      result.status !== 0
        ? firstMeaningfulLine(failureMessage, firstMeaningfulLine(rawOutput, `${taskMetadata.title} failed.`))
        : firstMeaningfulLine(rawOutput, firstMeaningfulLine(failureMessage, `${taskMetadata.title} finished.`)),
    jobTitle: taskMetadata.title,
    jobClass: "task",
    write: Boolean(request.write)
  };
}

function buildReviewJobMetadata(reviewName, target) {
  return {
    kind: reviewName === "Adversarial Review" ? "adversarial-review" : "review",
    title: reviewName === "Review" ? "Codex Review" : `Codex ${reviewName}`,
    summary: `${reviewName} ${target.label}`
  };
}

function buildTaskRunMetadata({ prompt, resumeLast = false }) {
  if (!resumeLast && String(prompt ?? "").includes(STOP_REVIEW_TASK_MARKER)) {
    return {
      title: "Codex Stop Gate Review",
      summary: "Stop-gate review of previous Antigravity turn"
    };
  }

  const title = resumeLast ? "Codex Resume" : "Codex Task";
  const fallbackSummary = resumeLast ? DEFAULT_CONTINUE_PROMPT : "Task";
  return {
    title,
    summary: shorten(prompt || fallbackSummary)
  };
}

function renderQueuedJobLaunch(payload) {
  const currentWorkspace = resolveWorkspaceRoot(process.cwd());
  const workspaceSuffix = payload.workspaceRoot && payload.workspaceRoot !== currentWorkspace ? ` (workspace: ${payload.workspaceRoot})` : "";
  return `${payload.title} started in the background as ${payload.jobId}${workspaceSuffix}. Check progress via codex-jobs (status ${payload.jobId}).\n`;
}

function getJobKindLabel(kind, jobClass) {
  if (kind === "adversarial-review") {
    return "adversarial-review";
  }
  return jobClass === "review" ? "review" : "rescue";
}

export function createCompanionJob({ prefix, kind, title, workspaceRoot, jobClass, executionMode, model, reasoningEffort, summary, write = false }) {
  return createJobRecord({
    id: generateJobId(prefix),
    kind,
    kindLabel: getJobKindLabel(kind, jobClass),
    title,
    workspaceRoot,
    jobClass,
    ...(executionMode ? { executionMode } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    summary,
    write
  });
}

function createTrackedProgress(job, options = {}) {
  const logFile = options.logFile ?? createJobLogFile(job.workspaceRoot, job.id, job.title);
  return {
    logFile,
    progress: createProgressReporter({
      stderr: Boolean(options.stderr),
      logFile,
      onEvent: createJobProgressUpdater(job.workspaceRoot, job.id)
    })
  };
}

export function buildTaskJob(workspaceRoot, taskMetadata, write, extra = {}) {
  return createCompanionJob({
    prefix: "task",
    kind: "task",
    title: taskMetadata.title,
    workspaceRoot,
    jobClass: "task",
    summary: taskMetadata.summary,
    write,
    ...extra
  });
}

function buildTaskRequest({ cwd, model, effort, prompt, write, resumeLast, jobId, addDirs = [] }) {
  return {
    cwd,
    model,
    effort,
    prompt,
    write,
    resumeLast,
    jobId,
    addDirs
  };
}

function readTaskPrompt(cwd, options, positionals) {
  let raw = "";
  if (options["prompt-file"]) {
    raw = fs.readFileSync(path.resolve(cwd, options["prompt-file"]), "utf8");
  } else {
    const positionalPrompt = positionals.join(" ");
    raw = positionalPrompt || readStdinIfPiped();
  }
  return raw.replace(/^\uFEFF/, "");
}

function requireTaskRequest(prompt, resumeLast) {
  if (!prompt && !resumeLast) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
  }
}

async function runForegroundCommand(job, runner, options = {}) {
  const { logFile, progress } = createTrackedProgress(job, {
    logFile: options.logFile,
    stderr: !options.json
  });
  const execution = await runTrackedJob(job, () => runner(progress), { logFile, prompt: options.prompt ?? null });
  if (!execution) {
    return null;
  }
  outputResult(options.json ? execution.payload : execution.rendered, options.json);
  if (execution.exitStatus !== 0) {
    process.exitCode = execution.exitStatus;
  }
  return execution;
}

function spawnDetachedWorker(workerSubcommand, cwd, jobId, logFile = null) {
  const scriptPath = path.join(ROOT_DIR, "scripts", "codex-companion.mjs");
  const logFd = logFile ? fs.openSync(logFile, "a") : null;
  let child;
  try {
    child = spawn(process.execPath, [scriptPath, workerSubcommand, "--cwd", cwd, "--job-id", jobId], {
      cwd,
      env: process.env,
      detached: true,
      stdio: logFd != null ? ["ignore", "ignore", logFd] : "ignore",
      windowsHide: true
    });
  } finally {
    if (logFd != null) {
      fs.closeSync(logFd);
    }
  }
  child.unref();
  return child;
}

export async function enqueueBackgroundJob(workerSubcommand, cwd, job, request, options = {}) {
  const { logFile } = createTrackedProgress(job);
  appendLogLine(logFile, "Queued for background execution.");

  const promptText =
    typeof request?.prompt === "string" && request.prompt.trim()
      ? request.prompt
      : typeof request?.focusText === "string" && request.focusText.trim()
        ? request.focusText
        : request?.resumeLast
          ? DEFAULT_CONTINUE_PROMPT
          : null;
  const queuedRecord = {
    ...job,
    executionMode: "background",
    ...(promptText ? { prompt: promptText } : {}),
    status: "queued",
    phase: "queued",
    pid: null,
    logFile,
    request
  };
  const { prompt: _prompt, request: _request, ...indexedQueuedRecord } = queuedRecord;
  writeJobFile(job.workspaceRoot, job.id, queuedRecord);
  upsertJob(job.workspaceRoot, indexedQueuedRecord);

  let spawnedPid = null;
  let spawnedPidStartedAt = null;
  let uncertainHostLaunch = false;
  let uncertainLauncherPid = null;
  const trySpawnWorker = options.trySpawnWorker ?? trySpawnWorkerViaHost;
  const tryQueryWorker = options.tryQueryWorker ?? tryQueryWorkerViaHost;
  try {
    const delegated = await trySpawnWorker({ workerSubcommand, cwd, jobId: job.id, logFile, env: process.env });
    if (delegated?.status === "uncertain") {
      uncertainHostLaunch = true;
      uncertainLauncherPid = delegated.launcherPid ?? null;
    } else if (delegated?.pid) {
      spawnedPid = delegated.pid;
      spawnedPidStartedAt = delegated.pidStartedAt;
    } else {
      const child = spawnDetachedWorker(workerSubcommand, cwd, job.id, logFile);
      spawnedPid = child?.pid ?? null;
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const completedAt = nowIso();
    const failedRecord = {
      ...queuedRecord,
      status: "failed",
      phase: "failed",
      pid: null,
      errorMessage,
      completedAt
    };
    writeJobFile(job.workspaceRoot, job.id, failedRecord);
    upsertJob(job.workspaceRoot, {
      id: job.id,
      status: "failed",
      phase: "failed",
      pid: null,
      errorMessage,
      completedAt
    });
    throw error;
  }

  if (uncertainHostLaunch) {
    const currentEntry = listJobs(job.workspaceRoot).find((entry) => entry.id === job.id);
    if (!currentEntry || (currentEntry.status === "queued" && !currentEntry.pid)) {
      const queried = await tryQueryWorker({ jobId: job.id, env: process.env, timeoutMs: 1000 }).catch(() => null);
      if (queried?.found && queried.alive === true && Number.isInteger(queried.pid) && queried.pid > 0) {
        spawnedPid = queried.pid;
        uncertainHostLaunch = false;
      } else {
        const launchUncertainAt = nowIso();
        updateState(job.workspaceRoot, (state) => {
          const target = state.jobs.find((entry) => entry.id === job.id);
          if (target && target.status === "queued" && !target.pid) {
            target.launchUncertainAt = launchUncertainAt;
            if (Number.isInteger(uncertainLauncherPid) && uncertainLauncherPid > 0) {
              target.launcherPid = uncertainLauncherPid;
            }
          }
        });
        const stored = readStoredJob(job.workspaceRoot, job.id);
        if (stored && stored.status === "queued" && !stored.pid) {
          writeJobFile(job.workspaceRoot, job.id, {
            ...stored,
            launchUncertainAt,
            ...(Number.isInteger(uncertainLauncherPid) && uncertainLauncherPid > 0 ? { launcherPid: uncertainLauncherPid } : {})
          });
        }
        appendLogLine(logFile, "Host launcher acknowledgement timed out; awaiting startup or reconciliation.");
        throw new Error(
          `Host launcher acknowledgement timed out for ${job.id}; skipped local fallback to prevent duplicate execution. Check codex-jobs (status ${job.id}).`
        );
      }
    }
  }

  if (spawnedPid) {
    const pidStartedAt = Number.isFinite(spawnedPidStartedAt) ? spawnedPidStartedAt : readProcessStartTimeMs(spawnedPid);
    let cancelAlreadyRequested = false;
    updateState(job.workspaceRoot, (state) => {
      const target = state.jobs.find((entry) => entry.id === job.id);
      if (target && (target.status === "cancelled" || target.cancelRequestedAt)) {
        cancelAlreadyRequested = true;
        return;
      }
      if (target && target.status === "queued" && !target.pid) {
        target.pid = spawnedPid;
        if (Number.isFinite(pidStartedAt)) {
          target.pidStartedAt = pidStartedAt;
        }
      }
    });
    if (cancelAlreadyRequested) {
      try {
        terminateProcessTree(spawnedPid);
      } catch {
        // Ignore termination failure if the cancelled worker already exited.
      }
    }
  }

  return {
    payload: {
      jobId: job.id,
      status: "queued",
      title: job.title,
      summary: job.summary,
      workspaceRoot: job.workspaceRoot,
      logFile
    },
    logFile
  };
}

async function handleReviewCommand(argv, config) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["base", "scope", "model", "effort", "cwd"],
    booleanOptions: ["json", "background", "wait"],
    aliasMap: {
      m: "model"
    }
  });

  if (options.background && options.wait) {
    throw new Error("Choose either --background or --wait.");
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const effectiveConfig = resolveEffectivePluginConfig(workspaceRoot, {
    model: normalizeRequestedModel(options.model),
    effort: normalizeReasoningEffort(options.effort)
  });
  const model = effectiveConfig.model;
  const effort = effectiveConfig.reasoningEffort;
  const focusText = positionals.join(" ").trim();
  const target = resolveReviewTarget(cwd, {
    base: options.base,
    scope: options.scope
  });

  config.validateRequest?.(target, focusText);
  const metadata = buildReviewJobMetadata(config.reviewName, target);
  const executionMode = options.background ? "background" : "foreground";
  const job = createCompanionJob({
    prefix: "review",
    kind: metadata.kind,
    title: metadata.title,
    workspaceRoot,
    jobClass: "review",
    executionMode,
    model,
    reasoningEffort: effort,
    summary: metadata.summary
  });
  const reviewRequest = {
    cwd,
    base: options.base,
    scope: options.scope,
    model,
    effort,
    focusText,
    reviewName: config.reviewName
  };

  if (options.background) {
    ensureCodexAvailable(cwd);
    ensureGitRepository(cwd);
    const { payload } = await enqueueBackgroundJob("review-worker", cwd, job, reviewRequest);
    outputCommandResult(payload, renderQueuedJobLaunch(payload), options.json);
    return;
  }

  await runForegroundCommand(
    job,
    (progress) =>
      executeReviewRun({
        ...reviewRequest,
        onProgress: progress
      }),
    { json: options.json, prompt: focusText || null }
  );
}

async function handleReview(argv) {
  return handleReviewCommand(argv, {
    reviewName: "Review",
    validateRequest: validateNativeReviewRequest
  });
}

async function handleTask(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["model", "effort", "cwd", "prompt-file"],
    multiValueOptions: ["add-dir"],
    booleanOptions: ["json", "write", "resume-last", "resume", "fresh", "background"],
    aliasMap: {
      m: "model"
    }
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const effectiveConfig = resolveEffectivePluginConfig(workspaceRoot, {
    model: normalizeRequestedModel(options.model),
    effort: normalizeReasoningEffort(options.effort)
  });
  const model = effectiveConfig.model;
  const effort = effectiveConfig.reasoningEffort;
  const prompt = readTaskPrompt(cwd, options, positionals);

  const resumeLast = Boolean(options["resume-last"] || options.resume);
  const fresh = Boolean(options.fresh);
  if (resumeLast && fresh) {
    throw new Error("Choose either --resume/--resume-last or --fresh.");
  }
  const write = Boolean(options.write);
  const addDirs = resolveWritableRoots(cwd, options["add-dir"]);
  if (addDirs.length > 0 && !write) {
    throw new Error("--add-dir requires --write.");
  }
  const taskMetadata = buildTaskRunMetadata({
    prompt,
    resumeLast
  });

  if (options.background) {
    ensureCodexAvailable(cwd);
    requireTaskRequest(prompt, resumeLast);

    const job = buildTaskJob(workspaceRoot, taskMetadata, write, {
      executionMode: "background",
      model,
      reasoningEffort: effort
    });
    const request = buildTaskRequest({
      cwd,
      model,
      effort,
      prompt,
      write,
      resumeLast,
      jobId: job.id,
      addDirs
    });
    const { payload } = await enqueueBackgroundJob("task-worker", cwd, job, request);
    outputCommandResult(payload, renderQueuedJobLaunch(payload), options.json);
    return;
  }

  const job = buildTaskJob(workspaceRoot, taskMetadata, write, {
    executionMode: "foreground",
    model,
    reasoningEffort: effort
  });
  await runForegroundCommand(
    job,
    (progress) =>
      executeTaskRun({
        cwd,
        model,
        effort,
        prompt,
        write,
        resumeLast,
        jobId: job.id,
        addDirs,
        onProgress: progress
      }),
    { json: options.json, prompt: prompt || (resumeLast ? DEFAULT_CONTINUE_PROMPT : null) }
  );
}

async function handleWorker(argv, { label, runner }) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "job-id"]
  });

  if (!options["job-id"]) {
    throw new Error(`Missing required --job-id for ${label}.`);
  }

  const workspaceRoot = resolveCommandWorkspace(options);
  const storedJob = readStoredJob(workspaceRoot, options["job-id"]);
  if (!storedJob) {
    throw new Error(`No stored job found for ${options["job-id"]}.`);
  }

  const request = storedJob.request;
  if (!request || typeof request !== "object") {
    throw new Error(`Stored job ${options["job-id"]} is missing its request payload.`);
  }

  const { logFile, progress } = createTrackedProgress(
    {
      ...storedJob,
      workspaceRoot
    },
    {
      logFile: storedJob.logFile ?? null
    }
  );
  const promptText =
    typeof storedJob.prompt === "string" && storedJob.prompt.trim()
      ? storedJob.prompt
      : typeof request.prompt === "string" && request.prompt.trim()
        ? request.prompt
        : typeof request.focusText === "string" && request.focusText.trim()
          ? request.focusText
          : request.resumeLast
            ? DEFAULT_CONTINUE_PROMPT
            : null;
  await runTrackedJob(
    {
      ...storedJob,
      executionMode: storedJob.executionMode ?? "background",
      workspaceRoot,
      logFile
    },
    () => runner({ ...request, onProgress: progress }),
    { logFile, prompt: promptText }
  );
}

async function handleTaskWorker(argv) {
  await handleWorker(argv, { label: "task-worker", runner: executeTaskRun });
}

async function handleReviewWorker(argv) {
  await handleWorker(argv, { label: "review-worker", runner: executeReviewRun });
}

async function handleStopBroker(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const brokerSession = loadBrokerSession(workspaceRoot);
  if (!brokerSession) {
    const payload = { stopped: false, workspaceRoot, message: "No active shared broker session found." };
    outputCommandResult(payload, `${payload.message}\n`, options.json);
    return;
  }

  const shutdownAck = brokerSession.endpoint ? await sendBrokerShutdown(brokerSession.endpoint).catch(() => false) : false;
  const shouldKill =
    Number.isInteger(brokerSession.pid) &&
    brokerSession.pid > 0 &&
    isOwnedBrokerProcess(brokerSession.pid, brokerSession, { requireFiles: !shutdownAck });
  teardownBrokerSession({
    endpoint: brokerSession.endpoint ?? null,
    pidFile: brokerSession.pidFile ?? null,
    logFile: brokerSession.logFile ?? null,
    sessionDir: brokerSession.sessionDir ?? null,
    pid: brokerSession.pid ?? null,
    killProcess: shouldKill ? terminateProcessTree : null
  });
  clearBrokerSession(workspaceRoot);

  const payload = { stopped: true, workspaceRoot, message: `Stopped shared Codex broker for ${workspaceRoot}.` };
  outputCommandResult(payload, `${payload.message}\n`, options.json);
}

async function handleStatus(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", "timeout-ms", "poll-interval-ms"],
    booleanOptions: ["json", "all", "wait"]
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  if (reference) {
    const snapshot = options.wait
      ? await waitForSingleJobSnapshot(cwd, reference, {
          timeoutMs: options["timeout-ms"],
          pollIntervalMs: options["poll-interval-ms"]
        })
      : buildSingleJobSnapshot(cwd, reference);
    outputCommandResult(snapshot, renderJobStatusReport(snapshot.job), options.json);
    return;
  }

  if (options.wait) {
    throw new Error("`status --wait` requires a job id.");
  }

  const report = buildStatusSnapshot(cwd, { all: options.all });
  outputResult(renderStatusPayload(report, options.json), options.json);
}

function handleResult(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  const { workspaceRoot, job } = resolveResultJob(cwd, reference);
  const storedJob = readStoredJob(workspaceRoot, job.id);
  const payload = {
    job,
    storedJob
  };

  outputCommandResult(payload, renderStoredJobResult(job, storedJob), options.json);
}

function handleTaskResumeCandidate(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const sessionId = getCurrentSessionId();
  const jobs = filterJobsForCurrentSession(sortJobsNewestFirst(reconcileDeadJobs(workspaceRoot)));
  const activeTask = jobs.find((job) => job.jobClass === "task" && isActiveJobStatus(job.status)) ?? null;
  const candidate = activeTask ? null : findLatestResumableTaskJob(jobs);

  const payload = {
    available: Boolean(candidate),
    sessionId,
    blockedByActiveJobId: activeTask?.id ?? null,
    candidate:
      candidate == null
        ? null
        : {
            id: candidate.id,
            status: candidate.status,
            title: candidate.title ?? null,
            summary: candidate.summary ?? null,
            threadId: candidate.threadId,
            completedAt: candidate.completedAt ?? null,
            updatedAt: candidate.updatedAt ?? null
          }
  };

  const rendered = activeTask
    ? `Task ${activeTask.id} is still ${activeTask.status}. Check codex-jobs (status) before continuing it.\n`
    : candidate
      ? `Resumable task found: ${candidate.id} (${candidate.status}).\n`
      : "No resumable task found for this session.\n";
  outputCommandResult(payload, rendered, options.json);
}

async function handleCancel(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  const { workspaceRoot, job } = resolveCancelableJob(cwd, reference, { env: process.env });
  const existing = readStoredJob(workspaceRoot, job.id) ?? {};
  const threadId = existing.threadId ?? job.threadId ?? null;
  const turnId = existing.turnId ?? job.turnId ?? null;

  const interrupt = await interruptAppServerTurn(workspaceRoot, { threadId, turnId });
  if (interrupt.attempted) {
    appendLogLine(
      job.logFile,
      interrupt.interrupted
        ? `Requested Codex turn interrupt for ${turnId} on ${threadId}.`
        : `Codex turn interrupt failed${interrupt.detail ? `: ${interrupt.detail}` : "."}`
    );
  }

  const jobInfo = { ...existing, ...job, pid: job.pid ?? existing.pid ?? null, pidStartedAt: job.pidStartedAt ?? existing.pidStartedAt ?? null };
  if (Number.isInteger(jobInfo.pid) && jobInfo.pid > 0 && isPidAlive(jobInfo.pid)) {
    const ownership = inspectJobProcessOwnership(jobInfo.pid, jobInfo, { bypassCache: true });
    if (ownership === "owned") {
      terminateProcessTree(jobInfo.pid);
    } else if (ownership === "foreign") {
      appendLogLine(job.logFile, `Skipped terminating PID ${jobInfo.pid} because it now belongs to an unrelated process.`);
    } else {
      throw new Error(
        `Unable to verify that PID ${jobInfo.pid} belongs to job ${job.id}; skipped termination to avoid killing an unrelated process.`
      );
    }
  }
  appendLogLine(job.logFile, "Cancelled by user.");

  const completedAt = nowIso();
  const nextJob = {
    ...job,
    status: "cancelled",
    phase: "cancelled",
    pid: null,
    completedAt,
    errorMessage: "Cancelled by user."
  };

  writeJobFile(workspaceRoot, job.id, {
    ...existing,
    ...nextJob,
    cancelledAt: completedAt
  });
  upsertJob(workspaceRoot, {
    id: job.id,
    status: "cancelled",
    phase: "cancelled",
    pid: null,
    errorMessage: "Cancelled by user.",
    completedAt
  });

  const payload = {
    jobId: job.id,
    status: "cancelled",
    title: job.title,
    turnInterruptAttempted: interrupt.attempted,
    turnInterrupted: interrupt.interrupted
  };

  outputCommandResult(payload, renderCancelReport(nextJob), options.json);
}

function extractGlobalSessionId(rawArgv) {
  const remaining = [];
  let sessionId = null;
  let passthrough = false;

  for (let index = 0; index < rawArgv.length; index += 1) {
    const token = rawArgv[index];
    if (passthrough) {
      remaining.push(token);
      continue;
    }
    if (token === "--") {
      passthrough = true;
      remaining.push(token);
      continue;
    }
    if (token === "--session-id") {
      const nextValue = rawArgv[index + 1];
      if (nextValue === undefined) {
        throw new Error("Missing value for --session-id");
      }
      sessionId = nextValue.trim() || null;
      index += 1;
      continue;
    }
    if (token.startsWith("--session-id=")) {
      sessionId = token.slice("--session-id=".length).trim() || null;
      continue;
    }
    remaining.push(token);
  }

  return { sessionId, argv: remaining };
}

async function main() {
  const { sessionId, argv: normalizedArgv } = extractGlobalSessionId(process.argv.slice(2));
  if (sessionId) {
    process.env[SESSION_ID_ENV] = sessionId;
  }

  const [subcommand, ...argv] = normalizedArgv;
  if (!subcommand || subcommand === "help" || subcommand === "--help") {
    printUsage();
    return;
  }

  switch (subcommand) {
    case "setup":
      await handleSetup(argv);
      break;
    case "review":
      await handleReview(argv);
      break;
    case "adversarial-review":
      await handleReviewCommand(argv, {
        reviewName: "Adversarial Review"
      });
      break;
    case "task":
      await handleTask(argv);
      break;
    case "task-worker":
      await handleTaskWorker(argv);
      break;
    case "review-worker":
      await handleReviewWorker(argv);
      break;
    case "stop-broker":
      await handleStopBroker(argv);
      break;
    case "status":
      await handleStatus(argv);
      break;
    case "result":
      handleResult(argv);
      break;
    case "task-resume-candidate":
      handleTaskResumeCandidate(argv);
      break;
    case "cancel":
      await handleCancel(argv);
      break;
    default:
      throw new Error(`Unknown subcommand: ${subcommand}`);
  }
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
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
