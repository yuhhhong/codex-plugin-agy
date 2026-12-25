/**
 * 源自 openai/codex-plugin-cc，已适配 Antigravity 服务标识与提示文案，首期移除 Claude 会话导入逻辑。
 *
 * @typedef {import("./app-server-protocol").AppServerNotification} AppServerNotification
 * @typedef {import("./app-server-protocol").ReviewTarget} ReviewTarget
 * @typedef {import("./app-server-protocol").ThreadItem} ThreadItem
 * @typedef {import("./app-server-protocol").ThreadResumeParams} ThreadResumeParams
 * @typedef {import("./app-server-protocol").ThreadStartParams} ThreadStartParams
 * @typedef {import("./app-server-protocol").Turn} Turn
 * @typedef {import("./app-server-protocol").UserInput} UserInput
 * @typedef {((update: string | { message: string, phase: string | null, threadId?: string | null, turnId?: string | null, stderrMessage?: string | null, logTitle?: string | null, logBody?: string | null }) => void)} ProgressReporter
 * @typedef {{
 *   threadId: string,
 *   rootThreadId: string,
 *   threadIds: Set<string>,
 *   threadTurnIds: Map<string, Set<string>>,
 *   nestedMainTurnIds: Set<string>,
 *   threadLabels: Map<string, string>,
 *   turnId: string | null,
 *   bufferedNotifications: AppServerNotification[],
 *   completion: Promise<TurnCaptureState>,
 *   resolveCompletion: (state: TurnCaptureState) => void,
 *   rejectCompletion: (error: unknown) => void,
 *   finalTurn: Turn | null,
 *   completed: boolean,
 *   finalAnswerSeen: boolean,
 *   pendingCollaborations: Set<string>,
 *   activeSubagentTurns: Map<string, Set<string>>,
 *   completionTimer: ReturnType<typeof setTimeout> | null,
 *   lastAgentMessage: string,
 *   finalAnswerMessage: string,
 *   reviewText: string,
 *   reasoningSummary: string[],
 *   error: unknown,
 *   messages: Array<{ lifecycle: string, phase: string | null, text: string }>,
 *   fileChanges: ThreadItem[],
 *   commandExecutions: ThreadItem[],
 *   onProgress: ProgressReporter | null
 * }} TurnCaptureState
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readJsonFile } from "./fs.mjs";
import { BROKER_BUSY_RPC_CODE, BROKER_ENDPOINT_ENV, CodexAppServerClient } from "./app-server.mjs";
import { parseBrokerEndpoint } from "./broker-endpoint.mjs";
import { isOwnedBrokerProcess, loadBrokerSession } from "./broker-lifecycle.mjs";
import { binaryAvailable } from "./process.mjs";

const SERVICE_NAME = "antigravity_codex_plugin";
const TASK_THREAD_PREFIX = "Codex Companion Task";
const DEFAULT_CONTINUE_PROMPT =
  "Continue from the current thread state. Pick the next highest-value step and follow through until the task is resolved.";

function cleanCodexStderr(stderr) {
  return stderr
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line && !line.startsWith("WARNING: proceeding, even though we could not update PATH:"))
    .join("\n");
}

/** @returns {ThreadStartParams} */
export function buildThreadParams(cwd, options = {}) {
  const config = {
    ...(options.config && typeof options.config === "object" ? options.config : {}),
    ...(options.effort ? { model_reasoning_effort: options.effort } : {})
  };
  return {
    cwd,
    model: options.model ?? null,
    approvalPolicy: options.approvalPolicy ?? "never",
    sandbox: options.sandbox ?? "read-only",
    serviceName: SERVICE_NAME,
    ephemeral: options.ephemeral ?? true,
    ...(Object.keys(config).length > 0 ? { config } : {})
  };
}

/** @returns {ThreadResumeParams} */
function buildResumeParams(threadId, cwd, options = {}) {
  return {
    threadId,
    cwd,
    model: options.model ?? null,
    approvalPolicy: options.approvalPolicy ?? "never",
    sandbox: options.sandbox ?? "read-only"
  };
}

/** @returns {UserInput[]} */
function buildTurnInput(prompt) {
  return [{ type: "text", text: prompt, text_elements: [] }];
}

async function resolveTurnSandboxPolicy(client, cwd, options = {}) {
  const extraRoots = Array.isArray(options.writableRoots) ? options.writableRoots.filter(Boolean) : [];
  if (options.sandbox !== "workspace-write" || extraRoots.length === 0) {
    return null;
  }

  // 继承用户 config.toml 中已有的 sandbox_workspace_write 配置，仅扩展 writableRoots。
  const configResponse = await client.request("config/read", { includeLayers: false, cwd });
  const workspaceWriteConfig = configResponse?.config?.sandbox_workspace_write ?? null;
  const configuredRoots = Array.isArray(workspaceWriteConfig?.writable_roots) ? workspaceWriteConfig.writable_roots : [];
  const mergedRoots = [...new Set([...configuredRoots, ...extraRoots].map((root) => path.resolve(cwd, String(root))))];

  return {
    type: "workspaceWrite",
    writableRoots: mergedRoots,
    networkAccess: Boolean(workspaceWriteConfig?.network_access),
    excludeTmpdirEnvVar: Boolean(workspaceWriteConfig?.exclude_tmpdir_env_var),
    excludeSlashTmp: Boolean(workspaceWriteConfig?.exclude_slash_tmp)
  };
}

function shorten(text, limit = 72) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) {
    return "";
  }
  if (normalized.length <= limit) {
    return normalized;
  }
  return `${normalized.slice(0, limit - 3)}...`;
}

function looksLikeVerificationCommand(command) {
  return /\b(test|tests|lint|build|typecheck|type-check|check|verify|validate|pytest|jest|vitest|cargo test|npm test|pnpm test|yarn test|go test|mvn test|gradle test|tsc|eslint|ruff)\b/i.test(
    command
  );
}

function buildTaskThreadName(prompt) {
  const excerpt = shorten(prompt, 56);
  return excerpt ? `${TASK_THREAD_PREFIX}: ${excerpt}` : TASK_THREAD_PREFIX;
}

function extractThreadId(message) {
  return message?.params?.threadId ?? null;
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

function extractRootTurnId(message) {
  if (message?.params?.turn?.rootTurnId) {
    return message.params.turn.rootTurnId;
  }
  if (message?.params?.rootTurnId) {
    return message.params.rootTurnId;
  }
  return null;
}

function trackThreadTurnId(state, threadId, turnId) {
  if (!threadId || !turnId) {
    return;
  }
  let turnIds = state.threadTurnIds.get(threadId);
  if (!turnIds) {
    turnIds = new Set();
    state.threadTurnIds.set(threadId, turnIds);
  }
  turnIds.add(turnId);
}

function collectTouchedFiles(fileChanges) {
  const paths = new Set();
  for (const fileChange of fileChanges) {
    for (const change of fileChange.changes ?? []) {
      if (change.path) {
        paths.add(change.path);
      }
    }
  }
  return [...paths];
}

function normalizeReasoningText(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

function extractReasoningSections(value) {
  if (!value) {
    return [];
  }

  if (typeof value === "string") {
    const normalized = normalizeReasoningText(value);
    return normalized ? [normalized] : [];
  }

  if (Array.isArray(value)) {
    return value.flatMap((entry) => extractReasoningSections(entry));
  }

  if (typeof value === "object") {
    if (typeof value.text === "string") {
      return extractReasoningSections(value.text);
    }
    if ("summary" in value) {
      return extractReasoningSections(value.summary);
    }
    if ("content" in value) {
      return extractReasoningSections(value.content);
    }
    if ("parts" in value) {
      return extractReasoningSections(value.parts);
    }
  }

  return [];
}

function mergeReasoningSections(existingSections, nextSections) {
  const merged = [];
  for (const section of [...existingSections, ...nextSections]) {
    const normalized = normalizeReasoningText(section);
    if (!normalized || merged.includes(normalized)) {
      continue;
    }
    merged.push(normalized);
  }
  return merged;
}

/**
 * @param {ProgressReporter | null | undefined} onProgress
 * @param {string | null | undefined} message
 * @param {string | null | undefined} [phase]
 */
function emitProgress(onProgress, message, phase = null, extra = {}) {
  if (!onProgress || !message) {
    return;
  }
  if (!phase && Object.keys(extra).length === 0) {
    onProgress(message);
    return;
  }
  onProgress({ message, phase, ...extra });
}

function emitLogEvent(onProgress, options = {}) {
  if (!onProgress) {
    return;
  }

  onProgress({
    message: options.message ?? "",
    phase: options.phase ?? null,
    stderrMessage: options.stderrMessage ?? null,
    logTitle: options.logTitle ?? null,
    logBody: options.logBody ?? null
  });
}

function labelForThread(state, threadId) {
  if (!threadId || threadId === state.rootThreadId || threadId === state.threadId) {
    return null;
  }
  return state.threadLabels.get(threadId) ?? threadId;
}

function registerThread(state, threadId, options = {}) {
  if (!threadId) {
    return;
  }

  state.threadIds.add(threadId);
  const label =
    options.threadName ??
    options.name ??
    options.agentNickname ??
    options.agentRole ??
    state.threadLabels.get(threadId) ??
    null;
  if (label) {
    state.threadLabels.set(threadId, label);
  }
}

function describeStartedItem(state, item) {
  switch (item.type) {
    case "enteredReviewMode":
      return { message: `Reviewer started: ${item.review}`, phase: "reviewing" };
    case "commandExecution":
      return {
        message: `Running command: ${shorten(item.command, 96)}`,
        phase: looksLikeVerificationCommand(item.command) ? "verifying" : "running"
      };
    case "fileChange":
      return { message: `Applying ${item.changes.length} file change(s).`, phase: "editing" };
    case "mcpToolCall":
      return { message: `Calling ${item.server}/${item.tool}.`, phase: "investigating" };
    case "dynamicToolCall":
      return { message: `Running tool: ${item.tool}.`, phase: "investigating" };
    case "collabAgentToolCall": {
      const subagents = (item.receiverThreadIds ?? []).map((threadId) => labelForThread(state, threadId) ?? threadId);
      const summary =
        subagents.length > 0
          ? `Starting subagent ${subagents.join(", ")} via collaboration tool: ${item.tool}.`
          : `Starting collaboration tool: ${item.tool}.`;
      return { message: summary, phase: "investigating" };
    }
    case "webSearch":
      return { message: `Searching: ${shorten(item.query, 96)}`, phase: "investigating" };
    default:
      return null;
  }
}

function describeCompletedItem(state, item) {
  switch (item.type) {
    case "commandExecution": {
      const exitCode = item.exitCode ?? "?";
      const statusLabel = item.status === "completed" ? "completed" : item.status;
      return {
        message: `Command ${statusLabel}: ${shorten(item.command, 96)} (exit ${exitCode})`,
        phase: looksLikeVerificationCommand(item.command) ? "verifying" : "running"
      };
    }
    case "fileChange":
      return { message: `File changes ${item.status}.`, phase: "editing" };
    case "mcpToolCall":
      return { message: `Tool ${item.server}/${item.tool} ${item.status}.`, phase: "investigating" };
    case "dynamicToolCall":
      return { message: `Tool ${item.tool} ${item.status}.`, phase: "investigating" };
    case "collabAgentToolCall": {
      const subagents = (item.receiverThreadIds ?? []).map((threadId) => labelForThread(state, threadId) ?? threadId);
      const summary =
        subagents.length > 0
          ? `Subagent ${subagents.join(", ")} ${item.status}.`
          : `Collaboration tool ${item.tool} ${item.status}.`;
      return { message: summary, phase: "investigating" };
    }
    case "exitedReviewMode":
      return { message: "Reviewer finished.", phase: "finalizing" };
    default:
      return null;
  }
}

/** @returns {TurnCaptureState} */
export function createTurnCaptureState(threadId, options = {}) {
  let resolveCompletion;
  let rejectCompletion;
  const completion = new Promise((resolve, reject) => {
    resolveCompletion = resolve;
    rejectCompletion = reject;
  });

  return {
    threadId,
    rootThreadId: threadId,
    threadIds: new Set([threadId]),
    threadTurnIds: new Map(),
    nestedMainTurnIds: new Set(),
    threadLabels: new Map(),
    turnId: null,
    bufferedNotifications: [],
    completion,
    resolveCompletion,
    rejectCompletion,
    finalTurn: null,
    completed: false,
    finalAnswerSeen: false,
    pendingCollaborations: new Set(),
    activeSubagentTurns: new Map(),
    completionTimer: null,
    lastAgentMessage: "",
    finalAnswerMessage: "",
    reviewText: "",
    reasoningSummary: [],
    error: null,
    messages: [],
    fileChanges: [],
    commandExecutions: [],
    isResumed: Boolean(options.isResumed),
    resumedBaselineUsage: options.resumedBaselineUsage ?? null,
    tokenUsageByThread: new Map(),
    tokenUsage: null,
    onProgress: options.onProgress ?? null
  };
}

function zeroUsage() {
  return { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 };
}

function normalizeUsageBreakdown(source, { allowZero = false } = {}) {
  if (!source || typeof source !== "object") {
    return null;
  }
  const hasAnyField =
    source.inputTokens !== undefined ||
    source.input_tokens !== undefined ||
    source.cachedInputTokens !== undefined ||
    source.cached_input_tokens !== undefined ||
    source.outputTokens !== undefined ||
    source.output_tokens !== undefined ||
    source.totalTokens !== undefined ||
    source.total_tokens !== undefined;
  if (!hasAnyField) {
    return null;
  }
  const inputTokens = Math.max(0, Number(source.inputTokens ?? source.input_tokens ?? 0) || 0);
  const cachedInputTokens = Math.max(0, Number(source.cachedInputTokens ?? source.cached_input_tokens ?? 0) || 0);
  const outputTokens = Math.max(0, Number(source.outputTokens ?? source.output_tokens ?? 0) || 0);
  const reasoningOutputTokens = Math.max(0, Number(source.reasoningOutputTokens ?? source.reasoning_output_tokens ?? 0) || 0);
  const totalTokensRaw = Number(source.totalTokens ?? source.total_tokens ?? 0);
  const totalTokens = Number.isFinite(totalTokensRaw) && totalTokensRaw > 0 ? totalTokensRaw : inputTokens + outputTokens;
  if (!allowZero && totalTokens <= 0) {
    return null;
  }
  return { inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens, totalTokens };
}

function subtractUsage(current, baseline) {
  return {
    inputTokens: Math.max(0, current.inputTokens - baseline.inputTokens),
    cachedInputTokens: Math.max(0, current.cachedInputTokens - baseline.cachedInputTokens),
    outputTokens: Math.max(0, current.outputTokens - baseline.outputTokens),
    reasoningOutputTokens: Math.max(0, current.reasoningOutputTokens - baseline.reasoningOutputTokens),
    totalTokens: Math.max(0, current.totalTokens - baseline.totalTokens)
  };
}

function recomputeTurnTokenUsage(state) {
  const combined = zeroUsage();
  for (const entry of state.tokenUsageByThread.values()) {
    const part = entry.delta ?? entry.fallback ?? null;
    if (!part) {
      continue;
    }
    combined.inputTokens += part.inputTokens;
    combined.cachedInputTokens += part.cachedInputTokens;
    combined.outputTokens += part.outputTokens;
    combined.reasoningOutputTokens += part.reasoningOutputTokens;
    combined.totalTokens += part.totalTokens;
  }
  state.tokenUsage = combined.totalTokens > 0 ? combined : null;
  return state.tokenUsage;
}

export function recordTurnTokenUsage(state, raw, threadId = state.threadId) {
  if (!raw || typeof raw !== "object") {
    return state.tokenUsage;
  }
  const key = threadId || state.threadId || "__default__";
  let entry = state.tokenUsageByThread.get(key);
  if (!entry) {
    entry = { baseline: null, latestTotal: null, delta: null, fallback: null };
    state.tokenUsageByThread.set(key, entry);
  }
  const total = normalizeUsageBreakdown(raw.total, { allowZero: true });
  const last = normalizeUsageBreakdown(raw.last, { allowZero: true });
  if (total) {
    if (!entry.baseline) {
      const isResumedRoot = Boolean(state.isResumed && key === state.rootThreadId);
      if (isResumedRoot && state.resumedBaselineUsage) {
        entry.baseline = state.resumedBaselineUsage;
      } else if (isResumedRoot && last) {
        entry.baseline = subtractUsage(total, last);
      } else if (isResumedRoot) {
        entry.baseline = total;
      } else {
        entry.baseline = zeroUsage();
      }
    }
    if (!entry.latestTotal || total.totalTokens >= entry.latestTotal.totalTokens) {
      entry.latestTotal = total;
      entry.delta = subtractUsage(total, entry.baseline);
      entry.fallback = null;
    }
    return recomputeTurnTokenUsage(state);
  }
  const flat = normalizeUsageBreakdown(raw.last ?? raw);
  if (flat && !entry.latestTotal && (!entry.fallback || flat.totalTokens >= entry.fallback.totalTokens)) {
    entry.fallback = flat;
    return recomputeTurnTokenUsage(state);
  }
  return state.tokenUsage;
}

function clearCompletionTimer(state) {
  if (state.completionTimer) {
    clearTimeout(state.completionTimer);
    state.completionTimer = null;
  }
}

function completeTurn(state, turn = null, options = {}) {
  if (state.completed) {
    return;
  }

  clearCompletionTimer(state);
  state.completed = true;

  if (turn) {
    state.finalTurn = turn;
    if (!state.turnId) {
      state.turnId = turn.id;
    }
  } else if (!state.finalTurn) {
    state.finalTurn = {
      id: state.turnId ?? "inferred-turn",
      status: "completed"
    };
  }

  if (options.inferred) {
    emitProgress(state.onProgress, "Turn completion inferred after the main thread finished and subagent work drained.", "finalizing");
  }

  state.resolveCompletion(state);
}

function scheduleInferredCompletion(state) {
  if (state.completed || state.finalTurn || !state.finalAnswerSeen) {
    return;
  }

  if (state.pendingCollaborations.size > 0 || state.activeSubagentTurns.size > 0) {
    return;
  }

  clearCompletionTimer(state);
  state.completionTimer = setTimeout(() => {
    state.completionTimer = null;
    if (state.completed || state.finalTurn || !state.finalAnswerSeen) {
      return;
    }
    if (state.pendingCollaborations.size > 0 || state.activeSubagentTurns.size > 0) {
      return;
    }
    completeTurn(state, null, { inferred: true });
  }, 250);
  state.completionTimer.unref?.();
}

function belongsToTurn(state, message) {
  const messageThreadId = extractThreadId(message);
  if (!messageThreadId || !state.threadIds.has(messageThreadId)) {
    return false;
  }
  if (message?.method === "thread/tokenUsage/updated") {
    return true;
  }
  if (message?.method === "turn/started") {
    if (messageThreadId === state.threadId && state.turnId) {
      const startedTurnId = extractTurnId(message);
      const startedRootTurnId = extractRootTurnId(message);
      if (startedTurnId && startedTurnId !== state.turnId && startedRootTurnId && startedRootTurnId !== state.turnId) {
        return false;
      }
    }
    return true;
  }
  const trackedTurnIds = state.threadTurnIds.get(messageThreadId);
  if (!trackedTurnIds || trackedTurnIds.size === 0) {
    return true;
  }
  const messageTurnId = extractTurnId(message);
  const messageRootTurnId = extractRootTurnId(message);
  if (messageTurnId === null && messageRootTurnId === null) {
    return true;
  }
  return Boolean(
    (messageTurnId && trackedTurnIds.has(messageTurnId)) ||
      (messageRootTurnId && trackedTurnIds.has(messageRootTurnId))
  );
}

function recordItem(state, item, lifecycle, threadId = null, turnId = null, rootTurnId = null) {
  const isNestedMainTurnItem = Boolean(
    (!threadId || threadId === state.threadId) &&
      turnId &&
      state.turnId &&
      turnId !== state.turnId &&
      (state.nestedMainTurnIds.has(turnId) || rootTurnId === state.turnId)
  );

  if (item.type === "collabAgentToolCall") {
    if ((!threadId || threadId === state.threadId) && !isNestedMainTurnItem) {
      if (lifecycle === "started" || item.status === "inProgress") {
        state.pendingCollaborations.add(item.id);
      } else if (lifecycle === "completed") {
        state.pendingCollaborations.delete(item.id);
        scheduleInferredCompletion(state);
      }
    }
    for (const receiverThreadId of item.receiverThreadIds ?? []) {
      registerThread(state, receiverThreadId);
    }
  }

  if (item.type === "agentMessage") {
    state.messages.push({
      lifecycle,
      phase: item.phase ?? null,
      text: item.text ?? ""
    });
    if (item.text) {
      if ((!threadId || threadId === state.threadId) && !isNestedMainTurnItem) {
        state.lastAgentMessage = item.text;
        if (item.phase !== "commentary") {
          state.finalAnswerMessage = item.text;
        }
        if (lifecycle === "completed" && item.phase === "final_answer") {
          state.finalAnswerSeen = true;
          scheduleInferredCompletion(state);
        }
      }
      if (lifecycle === "completed") {
        const sourceLabel = labelForThread(state, threadId);
        emitLogEvent(state.onProgress, {
          message: sourceLabel ? `Subagent ${sourceLabel}: ${shorten(item.text, 96)}` : `Assistant message captured: ${shorten(item.text, 96)}`,
          stderrMessage: null,
          phase: item.phase === "final_answer" ? "finalizing" : null,
          logTitle: sourceLabel ? `Subagent ${sourceLabel} message` : "Assistant message",
          logBody: item.text
        });
      }
    }
    return;
  }

  if (item.type === "exitedReviewMode") {
    state.reviewText = item.review ?? "";
    if (lifecycle === "completed" && item.review) {
      emitLogEvent(state.onProgress, {
        message: "Review output captured.",
        stderrMessage: null,
        phase: "finalizing",
        logTitle: "Review output",
        logBody: item.review
      });
    }
    return;
  }

  if (item.type === "reasoning" && lifecycle === "completed") {
    const nextSections = extractReasoningSections(item.summary);
    state.reasoningSummary = mergeReasoningSections(state.reasoningSummary, nextSections);
    if (nextSections.length > 0) {
      const sourceLabel = labelForThread(state, threadId);
      emitLogEvent(state.onProgress, {
        message: sourceLabel
          ? `Subagent ${sourceLabel} reasoning: ${shorten(nextSections[0], 96)}`
          : `Reasoning summary captured: ${shorten(nextSections[0], 96)}`,
        stderrMessage: null,
        logTitle: sourceLabel ? `Subagent ${sourceLabel} reasoning summary` : "Reasoning summary",
        logBody: nextSections.map((section) => `- ${section}`).join("\n")
      });
    }
    return;
  }

  if (item.type === "fileChange" && lifecycle === "completed") {
    state.fileChanges.push(item);
    return;
  }

  if (item.type === "commandExecution" && lifecycle === "completed") {
    state.commandExecutions.push(item);
  }
}

function applyTurnNotification(state, message) {
  switch (message.method) {
    case "thread/started":
      registerThread(state, message.params.thread.id, {
        threadName: message.params.thread.name,
        name: message.params.thread.name,
        agentNickname: message.params.thread.agentNickname,
        agentRole: message.params.thread.agentRole
      });
      break;
    case "thread/name/updated":
      registerThread(state, message.params.threadId, {
        threadName: message.params.threadName ?? null
      });
      break;
    case "turn/started": {
      const notifThreadId = message.params.threadId ?? null;
      const startedTurnId = message.params.turn?.id ?? null;
      const startedRootTurnId = extractRootTurnId(message);
      const isUnrelatedMainTurn = Boolean(
        notifThreadId === state.threadId &&
          state.turnId &&
          startedTurnId &&
          startedTurnId !== state.turnId &&
          startedRootTurnId &&
          startedRootTurnId !== state.turnId
      );
      if (isUnrelatedMainTurn) {
        break;
      }
      registerThread(state, notifThreadId);
      trackThreadTurnId(state, notifThreadId, startedTurnId);
      if (!startedRootTurnId || notifThreadId !== state.threadId || !state.turnId || startedRootTurnId === state.turnId) {
        trackThreadTurnId(state, notifThreadId, startedRootTurnId);
      }
      // review/start 在新版 codex-cli 下会通过内部子会话发出嵌套 turn/started（turn.id 与主 turnId 不同，rootTurnId 指向主 turnId）；
      // 此时保留主 state.turnId，避免覆盖后丢失后续仍以主 turnId 上报的 item/* 与 turn/completed 事件。
      const isNestedMainTurn = Boolean(
        notifThreadId === state.threadId &&
          state.turnId &&
          startedTurnId &&
          startedTurnId !== state.turnId &&
          (!startedRootTurnId || startedRootTurnId === state.turnId)
      );
      if (notifThreadId === state.threadId) {
        if (isNestedMainTurn) {
          state.nestedMainTurnIds.add(startedTurnId);
        } else if (!state.turnId && startedTurnId) {
          state.turnId = startedTurnId;
        }
      } else if (notifThreadId) {
        let activeTurns = state.activeSubagentTurns.get(notifThreadId);
        if (!activeTurns) {
          activeTurns = new Set();
          state.activeSubagentTurns.set(notifThreadId, activeTurns);
        }
        activeTurns.add(startedTurnId ?? "__default__");
      }
      emitProgress(
        state.onProgress,
        `Turn started (${startedTurnId}).`,
        "starting",
        notifThreadId === state.threadId
          ? {
              threadId: notifThreadId,
              turnId: isNestedMainTurn ? state.turnId : startedTurnId
            }
          : {}
      );
      break;
    }
    case "item/started":
      recordItem(state, message.params.item, "started", message.params.threadId ?? null, extractTurnId(message), extractRootTurnId(message));
      {
        const update = describeStartedItem(state, message.params.item);
        emitProgress(state.onProgress, update?.message, update?.phase ?? null);
      }
      break;
    case "item/completed":
      recordItem(state, message.params.item, "completed", message.params.threadId ?? null, extractTurnId(message), extractRootTurnId(message));
      {
        const update = describeCompletedItem(state, message.params.item);
        emitProgress(state.onProgress, update?.message, update?.phase ?? null);
      }
      break;
    case "error":
      state.error = message.params.error;
      emitProgress(state.onProgress, `Codex error: ${message.params.error.message}`, "failed");
      break;
    case "thread/tokenUsage/updated":
      recordTurnTokenUsage(state, message.params?.tokenUsage ?? message.params?.usage ?? message.params, extractThreadId(message) ?? state.threadId);
      break;
    case "turn/completed": {
      const completedThreadId = message.params.threadId ?? null;
      const completedTurnId = message.params?.turn?.id ?? null;
      if (completedThreadId !== state.threadId) {
        if (completedThreadId) {
          const activeTurns = state.activeSubagentTurns.get(completedThreadId);
          if (activeTurns) {
            if (completedTurnId) {
              activeTurns.delete(completedTurnId);
            } else {
              activeTurns.clear();
            }
            if (activeTurns.size === 0) {
              state.activeSubagentTurns.delete(completedThreadId);
            }
          }
        }
        scheduleInferredCompletion(state);
        break;
      }
      const completedRootTurnId = extractRootTurnId(message);
      const isNestedTurnCompletion = Boolean(
        state.turnId &&
          completedTurnId &&
          completedTurnId !== state.turnId &&
          (state.nestedMainTurnIds.has(completedTurnId) || completedRootTurnId === state.turnId)
      );
      if (isNestedTurnCompletion) {
        break;
      }
      recordTurnTokenUsage(state, message.params?.turn?.usage ?? message.params?.tokenUsage, extractThreadId(message) ?? state.threadId);
      emitProgress(
        state.onProgress,
        `Turn ${message.params.turn.status === "completed" ? "completed" : message.params.turn.status}.`,
        "finalizing"
      );
      completeTurn(state, message.params.turn);
      break;
    }
    default:
      break;
  }
}

export async function captureTurn(client, threadId, startRequest, options = {}) {
  const state = createTurnCaptureState(threadId, options);
  const previousHandler = client.notificationHandler;

  client.setNotificationHandler((message) => {
    if (!state.turnId) {
      state.bufferedNotifications.push(message);
      return;
    }

    if (message.method === "thread/started" || message.method === "thread/name/updated") {
      applyTurnNotification(state, message);
      return;
    }

    if (!belongsToTurn(state, message)) {
        if (previousHandler) {
          previousHandler(message);
        }
        return;
    }

    applyTurnNotification(state, message);
  });

  try {
    const response = await startRequest();
    options.onResponse?.(response, state);
    state.turnId = response.turn?.id ?? null;
    if (state.turnId) {
      trackThreadTurnId(state, state.threadId, state.turnId);
      if (state.rootThreadId !== state.threadId) {
        trackThreadTurnId(state, state.rootThreadId, state.turnId);
      }
      state.onProgress?.({
        message: "",
        phase: null,
        threadId: state.threadId,
        turnId: state.turnId,
        stderrMessage: null
      });
    }
    for (const message of state.bufferedNotifications) {
      if (belongsToTurn(state, message)) {
        applyTurnNotification(state, message);
      } else {
        if (previousHandler) {
          previousHandler(message);
        }
      }
    }
    state.bufferedNotifications.length = 0;

    if (response.turn?.status && response.turn.status !== "inProgress") {
      completeTurn(state, response.turn);
    }

    return await state.completion;
  } finally {
    clearCompletionTimer(state);
    client.setNotificationHandler(previousHandler ?? null);
  }
}

async function withAppServer(cwd, fn) {
  let client = null;
  try {
    client = await CodexAppServerClient.connect(cwd);
    const result = await fn(client);
    await client.close();
    return result;
  } catch (error) {
    const brokerRequested = client?.transport === "broker" || Boolean(process.env[BROKER_ENDPOINT_ENV]);
    const shouldRetryDirect =
      (client?.transport === "broker" && error?.rpcCode === BROKER_BUSY_RPC_CODE) ||
      (brokerRequested && (error?.code === "ENOENT" || error?.code === "ECONNREFUSED"));

    if (client) {
      await client.close().catch(() => {});
      client = null;
    }

    if (!shouldRetryDirect) {
      throw error;
    }

    const directClient = await CodexAppServerClient.connect(cwd, { disableBroker: true });
    try {
      return await fn(directClient);
    } finally {
      await directClient.close();
    }
  }
}

async function withDirectAppServer(cwd, fn) {
  const client = await CodexAppServerClient.connect(cwd, { disableBroker: true });
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

async function startThread(client, cwd, options = {}) {
  const response = await client.request("thread/start", buildThreadParams(cwd, options));
  const threadId = response.thread.id;
  if (options.threadName) {
    try {
      await client.request("thread/name/set", { threadId, name: options.threadName });
    } catch (err) {
      // Only suppress "unknown variant/method" errors from older CLI versions
      // that don't support thread/name/set. Rethrow auth, network, or server errors.
      const msg = String(err?.message ?? err ?? "");
      if (!msg.includes("unknown variant") && !msg.includes("unknown method")) {
        throw err;
      }
    }
  }
  return response;
}

async function resumeThread(client, threadId, cwd, options = {}) {
  return client.request("thread/resume", buildResumeParams(threadId, cwd, options));
}

function buildResultStatus(turnState) {
  return turnState.finalTurn?.status === "completed" ? 0 : 1;
}

const BUILTIN_PROVIDER_LABELS = new Map([
  ["openai", "OpenAI"],
  ["ollama", "Ollama"],
  ["lmstudio", "LM Studio"]
]);

function normalizeProviderId(value) {
  const providerId = typeof value === "string" ? value.trim() : "";
  return providerId || null;
}

function formatProviderLabel(providerId, providerConfig = null) {
  const configuredName = typeof providerConfig?.name === "string" ? providerConfig.name.trim() : "";
  if (configuredName) {
    return configuredName;
  }
  if (!providerId) {
    return "The active provider";
  }
  return BUILTIN_PROVIDER_LABELS.get(providerId) ?? providerId;
}

function buildAuthStatus(fields = {}) {
  return {
    available: true,
    loggedIn: false,
    detail: "not authenticated",
    source: "unknown",
    authMethod: null,
    verified: null,
    requiresOpenaiAuth: null,
    provider: null,
    ...fields
  };
}

function resolveProviderConfig(configResponse) {
  const config = configResponse?.config;
  if (!config || typeof config !== "object") {
    return {
      providerId: null,
      providerConfig: null
    };
  }

  const providerId = normalizeProviderId(config.model_provider);
  const providers =
    config.model_providers && typeof config.model_providers === "object" && !Array.isArray(config.model_providers)
      ? config.model_providers
      : null;
  const providerConfig =
    providerId && providers?.[providerId] && typeof providers[providerId] === "object" ? providers[providerId] : null;

  return {
    providerId,
    providerConfig
  };
}

function buildAppServerAuthStatus(accountResponse, configResponse) {
  const account = accountResponse?.account ?? null;
  const requiresOpenaiAuth =
    typeof accountResponse?.requiresOpenaiAuth === "boolean" ? accountResponse.requiresOpenaiAuth : null;
  const { providerId, providerConfig } = resolveProviderConfig(configResponse);
  const providerLabel = formatProviderLabel(providerId, providerConfig);

  if (account?.type === "chatgpt") {
    const email = typeof account.email === "string" && account.email.trim() ? account.email.trim() : null;
    return buildAuthStatus({
      loggedIn: true,
      detail: email ? `ChatGPT login active for ${email}` : "ChatGPT login active",
      source: "app-server",
      authMethod: "chatgpt",
      verified: true,
      requiresOpenaiAuth,
      provider: providerId
    });
  }

  if (account?.type === "apiKey") {
    return buildAuthStatus({
      loggedIn: true,
      detail: "API key configured (unverified)",
      source: "app-server",
      authMethod: "apiKey",
      verified: false,
      requiresOpenaiAuth,
      provider: providerId
    });
  }

  if (requiresOpenaiAuth === false) {
    return buildAuthStatus({
      loggedIn: true,
      detail: `${providerLabel} is configured and does not require OpenAI authentication`,
      source: "app-server",
      requiresOpenaiAuth,
      provider: providerId
    });
  }

  return buildAuthStatus({
    loggedIn: false,
    detail: `${providerLabel} requires OpenAI authentication`,
    source: "app-server",
    requiresOpenaiAuth,
    provider: providerId
  });
}

async function requestCodexAuthStatusFromClient(client, cwd) {
  const accountResponse = await client.request("account/read", { refreshToken: false });
  const configResponse = await client.request("config/read", { includeLayers: false, cwd });
  return buildAppServerAuthStatus(accountResponse, configResponse);
}

const CODEX_AVAILABILITY_CACHE = new Map();
const CODEX_AVAILABILITY_OK_TTL_MS = 5 * 60_000;
const CODEX_AVAILABILITY_FAIL_TTL_MS = 5_000;

function buildAvailabilityCacheKey(env = process.env) {
  const pathVal = typeof env?.PATH === "string" ? env.PATH : typeof env?.Path === "string" ? env.Path : "";
  const pathext = typeof env?.PATHEXT === "string" ? env.PATHEXT : "";
  const comspec = typeof env?.ComSpec === "string" ? env.ComSpec : typeof env?.COMSPEC === "string" ? env.COMSPEC : "";
  return `${pathVal}\0${pathext}\0${comspec}`;
}

export function clearCodexAvailabilityCache() {
  CODEX_AVAILABILITY_CACHE.clear();
}

export function getCachedCodexAvailability(env = process.env) {
  const key = buildAvailabilityCacheKey(env);
  const entry = CODEX_AVAILABILITY_CACHE.get(key);
  if (!entry) {
    return null;
  }
  if (entry.expiresAt <= Date.now()) {
    CODEX_AVAILABILITY_CACHE.delete(key);
    return null;
  }
  return entry.value;
}

export function getCodexAvailability(cwd, options = {}) {
  const env = options.env ?? process.env;
  const forceRefresh = Boolean(options.forceRefresh);
  const cacheKey = buildAvailabilityCacheKey(env);
  if (!forceRefresh) {
    const cached = getCachedCodexAvailability(env);
    if (cached) {
      return cached;
    }
  }

  const runOpts = options.env ? { cwd, env } : { cwd };
  const versionStatus = binaryAvailable("codex", ["--version"], runOpts);
  let result;
  if (!versionStatus.available) {
    result = versionStatus;
  } else {
    const appServerStatus = binaryAvailable("codex", ["app-server", "--help"], runOpts);
    if (!appServerStatus.available) {
      result = {
        available: false,
        detail: `${versionStatus.detail}; advanced runtime unavailable: ${appServerStatus.detail}`
      };
    } else {
      result = {
        available: true,
        detail: `${versionStatus.detail}; advanced runtime available`
      };
    }
  }

  const ttlMs = result.available ? CODEX_AVAILABILITY_OK_TTL_MS : CODEX_AVAILABILITY_FAIL_TTL_MS;
  CODEX_AVAILABILITY_CACHE.delete(cacheKey);
  CODEX_AVAILABILITY_CACHE.set(cacheKey, { expiresAt: Date.now() + ttlMs, value: result });
  if (CODEX_AVAILABILITY_CACHE.size > 16) {
    const oldest = CODEX_AVAILABILITY_CACHE.keys().next().value;
    if (oldest !== undefined) {
      CODEX_AVAILABILITY_CACHE.delete(oldest);
    }
  }
  return result;
}

export function getSessionRuntimeStatus(env = process.env, cwd = process.cwd()) {
  const endpoint = env?.[BROKER_ENDPOINT_ENV] ?? loadBrokerSession(cwd)?.endpoint ?? null;
  if (endpoint) {
    return {
      mode: "shared",
      label: "shared session",
      detail: "This Antigravity session is configured to reuse one shared Codex runtime.",
      endpoint
    };
  }

  return {
    mode: "direct",
    label: "direct startup",
    detail: "No shared Codex runtime is active yet. The first review or task command will start one on demand.",
    endpoint: null
  };
}

export async function getCodexAuthStatus(cwd, options = {}) {
  const availability = options.codexAvailability ?? getCodexAvailability(cwd);
  if (!availability.available) {
    return {
      available: false,
      loggedIn: false,
      detail: availability.detail,
      source: "availability",
      authMethod: null,
      verified: null,
      requiresOpenaiAuth: null,
      provider: null
    };
  }

  const env = options.env ?? process.env;
  const connectClient = options.connectClient ?? CodexAppServerClient.connect;
  let client = null;
  try {
    try {
      client = await connectClient(cwd, { env: options.env, reuseExistingBroker: true });
      return await requestCodexAuthStatusFromClient(client, cwd);
    } catch (error) {
      const brokerRequested = client?.transport === "broker" || Boolean(env?.[BROKER_ENDPOINT_ENV]);
      const shouldRetryDirect =
        (client?.transport === "broker" && error?.rpcCode === BROKER_BUSY_RPC_CODE) ||
        (brokerRequested && (error?.code === "ENOENT" || error?.code === "ECONNREFUSED"));
      if (client) {
        await client.close().catch(() => {});
        client = null;
      }
      if (!shouldRetryDirect) {
        throw error;
      }
      client = await connectClient(cwd, { env: options.env, disableBroker: true });
      return await requestCodexAuthStatusFromClient(client, cwd);
    }
  } catch (error) {
    return buildAuthStatus({
      loggedIn: false,
      detail: error instanceof Error ? error.message : String(error),
      source: "app-server"
    });
  } finally {
    if (client) {
      await client.close().catch(() => {});
    }
  }
}

function isBrokerProcessAlive(pid) {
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

function isUnixSocketMissing(endpoint) {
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

function resolveBrokerPidForEndpoint(cwd, endpoint) {
  if (!endpoint) {
    return null;
  }
  const session = loadBrokerSession(cwd);
  if (session && session.endpoint === endpoint && Number.isInteger(session.pid) && session.pid > 0) {
    return session.pid;
  }
  return null;
}

const DEFAULT_INTERRUPT_TIMEOUT_MS = 6000;

function extractExpectedActiveTurnId(error) {
  const text = error instanceof Error ? error.message : String(error ?? "");
  const match = text.match(/expected active turn id\s+\S+\s+but found\s+([^\s),;:"']+)/i);
  return match?.[1] ? match[1].trim() : null;
}

function looksLikeNoActiveTurnError(error) {
  const text = error instanceof Error ? error.message : String(error ?? "");
  return /no active turn|turn not found|turn already completed|not currently running/i.test(text);
}

function withPromiseTimeout(promise, timeoutMs, label) {
  const limit = Math.max(100, Number(timeoutMs) || DEFAULT_INTERRUPT_TIMEOUT_MS);
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      reject(new Error(`Timed out after ${limit}ms waiting for ${label}.`));
    }, limit);
    timer.unref?.();
    Promise.resolve(promise).then(
      (value) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

async function sendTurnInterruptWithRecovery(client, { threadId, turnId, timeoutMs = DEFAULT_INTERRUPT_TIMEOUT_MS }) {
  const deadline = Date.now() + Math.max(200, Number(timeoutMs) || DEFAULT_INTERRUPT_TIMEOUT_MS);
  const remainingMs = () => Math.max(200, deadline - Date.now());
  try {
    await withPromiseTimeout(client.request("turn/interrupt", { threadId, turnId }), remainingMs(), "turn/interrupt");
    return { interrupted: true, turnId, detail: `Interrupted ${turnId} on ${threadId}.` };
  } catch (error) {
    if (looksLikeNoActiveTurnError(error)) {
      return { interrupted: true, turnId, detail: `No active turn remained on ${threadId}.` };
    }
    const actualTurnId = extractExpectedActiveTurnId(error);
    if (actualTurnId && actualTurnId !== turnId) {
      try {
        await withPromiseTimeout(
          client.request("turn/interrupt", { threadId, turnId: actualTurnId }),
          Math.max(1000, remainingMs()),
          "turn/interrupt retry"
        );
        return {
          interrupted: true,
          turnId: actualTurnId,
          detail: `Interrupted active turn ${actualTurnId} on ${threadId} (replaced stale ${turnId}).`
        };
      } catch (retryError) {
        if (looksLikeNoActiveTurnError(retryError)) {
          return { interrupted: true, turnId: actualTurnId, detail: `No active turn remained on ${threadId}.` };
        }
        throw retryError;
      }
    }
    throw error;
  }
}

export async function interruptAppServerTurn(
  cwd,
  { threadId, turnId, brokerOnly = false, brokerEndpoint = null, brokerPid = null, timeoutMs = DEFAULT_INTERRUPT_TIMEOUT_MS, connectClient = null }
) {
  if (!threadId || !turnId) {
    return {
      attempted: false,
      interrupted: false,
      brokerGone: false,
      transport: null,
      detail: "missing threadId or turnId"
    };
  }

  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    return {
      attempted: false,
      interrupted: false,
      brokerGone: false,
      transport: null,
      detail: availability.detail
    };
  }

  const connectFn = connectClient ?? CodexAppServerClient.connect;
  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_INTERRUPT_TIMEOUT_MS;
  const requestedEndpoint = typeof brokerEndpoint === "string" && brokerEndpoint.trim() ? brokerEndpoint.trim() : null;
  let client = null;
  if (brokerOnly) {
    const session = loadBrokerSession(cwd);
    const endpoint = requestedEndpoint ?? process.env[BROKER_ENDPOINT_ENV] ?? session?.endpoint ?? null;
    if (!endpoint) {
      return {
        attempted: false,
        interrupted: false,
        brokerGone: false,
        transport: "broker",
        detail: "Shared broker endpoint is unavailable; cannot confirm remote turn interruption."
      };
    }
    try {
      client = await withPromiseTimeout(connectFn(cwd, { brokerEndpoint: endpoint }), effectiveTimeoutMs, "broker connect");
      const outcome = await sendTurnInterruptWithRecovery(client, { threadId, turnId, timeoutMs: effectiveTimeoutMs });
      return {
        attempted: true,
        interrupted: outcome.interrupted,
        brokerGone: false,
        transport: "broker",
        turnId: outcome.turnId,
        detail: outcome.detail
      };
    } catch (error) {
      const connRefused = error?.code === "ENOENT" || error?.code === "ECONNREFUSED";
      const matchingSession = session && session.endpoint === endpoint ? session : null;
      const sessionPidGone = Boolean(
        matchingSession &&
          Number.isInteger(matchingSession.pid) &&
          matchingSession.pid > 0 &&
          (!isBrokerProcessAlive(matchingSession.pid) || !isOwnedBrokerProcess(matchingSession.pid, matchingSession, { requireFiles: false }))
      );
      const recordedPid = Number.isInteger(brokerPid) && brokerPid > 0 ? brokerPid : null;
      const recordedPidGone = Boolean(
        !matchingSession &&
          recordedPid &&
          isUnixSocketMissing(endpoint) &&
          (!isBrokerProcessAlive(recordedPid) || !isOwnedBrokerProcess(recordedPid, { endpoint }, { requireFiles: false }))
      );
      return {
        attempted: true,
        interrupted: false,
        brokerGone: Boolean(connRefused && (sessionPidGone || recordedPidGone)),
        transport: "broker",
        detail: error instanceof Error ? error.message : String(error)
      };
    } finally {
      await client?.close().catch(() => {});
    }
  }

  try {
    client = await withPromiseTimeout(
      connectFn(cwd, requestedEndpoint ? { brokerEndpoint: requestedEndpoint } : { reuseExistingBroker: true }),
      effectiveTimeoutMs,
      "app-server connect"
    );
    const outcome = await sendTurnInterruptWithRecovery(client, { threadId, turnId, timeoutMs: effectiveTimeoutMs });
    return {
      attempted: true,
      interrupted: outcome.interrupted,
      brokerGone: false,
      transport: client.transport,
      turnId: outcome.turnId,
      detail: outcome.detail
    };
  } catch (error) {
    return {
      attempted: true,
      interrupted: false,
      brokerGone: false,
      transport: client?.transport ?? null,
      detail: error instanceof Error ? error.message : String(error)
    };
  } finally {
    await client?.close().catch(() => {});
  }
}

export async function runAppServerReview(cwd, options = {}) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `codex-setup`.");
  }

  return withAppServer(cwd, async (client) => {
    emitProgress(options.onProgress, "Starting Codex review thread.", "starting");
    const thread = await startThread(client, cwd, {
      model: options.model,
      effort: options.effort ?? null,
      sandbox: "read-only",
      ephemeral: true,
      threadName: options.threadName
    });
    const sourceThreadId = thread.thread.id;
    const reviewTransport = client.transport === "broker" || client.transport === "direct" ? client.transport : null;
    const reviewEndpoint = reviewTransport === "broker" && typeof client.endpoint === "string" ? client.endpoint : null;
    emitProgress(options.onProgress, `Thread ready (${sourceThreadId}).`, "starting", {
      threadId: sourceThreadId,
      transport: reviewTransport,
      brokerEndpoint: reviewEndpoint,
      brokerPid: resolveBrokerPidForEndpoint(cwd, reviewEndpoint)
    });
    const delivery = options.delivery ?? "inline";

    const turnState = await captureTurn(
      client,
      sourceThreadId,
      () =>
        client.request("review/start", {
          threadId: sourceThreadId,
          delivery,
          target: options.target
        }),
      {
        onProgress: options.onProgress,
        onResponse(response, state) {
          if (response.reviewThreadId) {
            state.threadIds.add(response.reviewThreadId);
            if (delivery === "detached") {
              state.threadId = response.reviewThreadId;
            }
          }
        }
      }
    );

    const effectiveEffort = options.effort ?? thread?.reasoningEffort ?? thread?.thread?.reasoningEffort ?? null;

    return {
      status: buildResultStatus(turnState),
      threadId: turnState.threadId,
      sourceThreadId,
      turnId: turnState.turnId,
      model: thread?.model ?? options.model ?? null,
      effort: effectiveEffort,
      tokenUsage: turnState.tokenUsage,
      reviewText: turnState.reviewText,
      reasoningSummary: turnState.reasoningSummary,
      turn: turnState.finalTurn,
      error: turnState.error,
      stderr: cleanCodexStderr(client.stderr)
    };
  });
}

export async function runAppServerTurn(cwd, options = {}) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `codex-setup`.");
  }

  return withAppServer(cwd, async (client) => {
    let threadId;
    let threadResponse = null;
    let resumedBaselineUsage = null;

    if (options.resumeThreadId) {
      emitProgress(options.onProgress, `Resuming thread ${options.resumeThreadId}.`, "starting");
      const previousHandler = client.notificationHandler;
      client.setNotificationHandler((message) => {
        if (message.method === "thread/tokenUsage/updated" && extractThreadId(message) === options.resumeThreadId) {
          const total = normalizeUsageBreakdown(message.params?.tokenUsage?.total ?? message.params?.usage?.total, { allowZero: true });
          if (total) {
            resumedBaselineUsage = total;
          }
        }
        if (previousHandler) {
          previousHandler(message);
        }
      });
      try {
        const response = await resumeThread(client, options.resumeThreadId, cwd, {
          model: options.model,
          sandbox: options.sandbox,
          ephemeral: false
        });
        threadResponse = response;
        threadId = response.thread.id;
      } finally {
        client.setNotificationHandler(previousHandler ?? null);
      }
    } else {
      emitProgress(options.onProgress, "Starting Codex task thread.", "starting");
      const response = await startThread(client, cwd, {
        model: options.model,
        sandbox: options.sandbox,
        ephemeral: options.persistThread ? false : true,
        threadName: options.persistThread ? options.threadName : options.threadName ?? null
      });
      threadResponse = response;
      threadId = response.thread.id;
    }

    const turnTransport = client.transport === "broker" || client.transport === "direct" ? client.transport : null;
    const turnEndpoint = turnTransport === "broker" && typeof client.endpoint === "string" ? client.endpoint : null;
    emitProgress(options.onProgress, `Thread ready (${threadId}).`, "starting", {
      threadId,
      transport: turnTransport,
      brokerEndpoint: turnEndpoint,
      brokerPid: resolveBrokerPidForEndpoint(cwd, turnEndpoint)
    });

    const prompt = options.prompt?.trim() || options.defaultPrompt || "";
    if (!prompt) {
      throw new Error("A prompt is required for this Codex run.");
    }

    const sandboxPolicy = await resolveTurnSandboxPolicy(client, cwd, options);
    const turnParams = {
      threadId,
      input: buildTurnInput(prompt),
      model: options.model ?? null,
      effort: options.effort ?? null,
      outputSchema: options.outputSchema ?? null,
      ...(sandboxPolicy ? { sandboxPolicy } : {})
    };

    const turnState = await captureTurn(
      client,
      threadId,
      () => client.request("turn/start", turnParams),
      {
        onProgress: options.onProgress,
        isResumed: Boolean(options.resumeThreadId),
        resumedBaselineUsage
      }
    );

    const status = buildResultStatus(turnState);
    const finalMessage =
      status === 0
        ? turnState.finalAnswerMessage || turnState.lastAgentMessage
        : turnState.finalAnswerMessage || "";

    const resolvedModel = options.model ?? threadResponse?.model ?? threadResponse?.thread?.model ?? null;
    const resolvedEffort = options.effort ?? threadResponse?.reasoningEffort ?? threadResponse?.thread?.reasoningEffort ?? null;

    return {
      status,
      threadId,
      turnId: turnState.turnId,
      model: resolvedModel,
      effort: resolvedEffort,
      tokenUsage: turnState.tokenUsage,
      finalMessage,
      reasoningSummary: turnState.reasoningSummary,
      turn: turnState.finalTurn,
      error: turnState.error,
      stderr: cleanCodexStderr(client.stderr),
      fileChanges: turnState.fileChanges,
      touchedFiles: collectTouchedFiles(turnState.fileChanges),
      commandExecutions: turnState.commandExecutions
    };
  });
}

export async function findLatestTaskThread(cwd) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `codex-setup`.");
  }

  return withAppServer(cwd, async (client) => {
    const response = await client.request("thread/list", {
      cwd,
      limit: 20,
      sortKey: "updated_at",
      sourceKinds: ["appServer"],
      searchTerm: TASK_THREAD_PREFIX
    });

    return (
      response.data.find((thread) => typeof thread.name === "string" && thread.name.startsWith(TASK_THREAD_PREFIX)) ??
      null
    );
  });
}

export function buildPersistentTaskThreadName(prompt) {
  return buildTaskThreadName(prompt);
}

export function parseStructuredOutput(rawOutput, fallback = {}) {
  if (!rawOutput) {
    return {
      parsed: null,
      parseError: fallback.failureMessage ?? "Codex did not return a final structured message.",
      rawOutput: rawOutput ?? "",
      ...fallback
    };
  }

  try {
    return {
      parsed: JSON.parse(rawOutput),
      parseError: null,
      rawOutput,
      ...fallback
    };
  } catch (error) {
    return {
      parsed: null,
      parseError: error.message,
      rawOutput,
      ...fallback
    };
  }
}

export function readOutputSchema(schemaPath) {
  return readJsonFile(schemaPath);
}

export { DEFAULT_CONTINUE_PROMPT, TASK_THREAD_PREFIX };
