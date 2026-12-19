import fs from "node:fs";
import process from "node:process";

import { readProcessStartTimeMs } from "./process.mjs";
import { readJobFile, resolveJobFile, resolveJobLogFile, updateState, writeJobFile } from "./state.mjs";

export const SESSION_ID_ENV = "CODEX_COMPANION_SESSION_ID";

export function nowIso() {
  return new Date().toISOString();
}

function normalizeProgressEvent(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return {
      message: String(value.message ?? "").trim(),
      phase: typeof value.phase === "string" && value.phase.trim() ? value.phase.trim() : null,
      threadId: typeof value.threadId === "string" && value.threadId.trim() ? value.threadId.trim() : null,
      turnId: typeof value.turnId === "string" && value.turnId.trim() ? value.turnId.trim() : null,
      transport: value.transport === "broker" || value.transport === "direct" ? value.transport : null,
      brokerEndpoint: typeof value.brokerEndpoint === "string" && value.brokerEndpoint.trim() ? value.brokerEndpoint.trim() : null,
      brokerPid: Number.isInteger(value.brokerPid) && value.brokerPid > 0 ? value.brokerPid : null,
      stderrMessage: value.stderrMessage == null ? null : String(value.stderrMessage).trim(),
      logTitle: typeof value.logTitle === "string" && value.logTitle.trim() ? value.logTitle.trim() : null,
      logBody: value.logBody == null ? null : String(value.logBody).trimEnd()
    };
  }

  return {
    message: String(value ?? "").trim(),
    phase: null,
    threadId: null,
    turnId: null,
    transport: null,
    brokerEndpoint: null,
    brokerPid: null,
    stderrMessage: String(value ?? "").trim(),
    logTitle: null,
    logBody: null
  };
}

export function appendLogLine(logFile, message) {
  const normalized = String(message ?? "").trim();
  if (!logFile || !normalized) {
    return;
  }
  fs.appendFileSync(logFile, `[${nowIso()}] ${normalized}\n`, "utf8");
}

export function appendLogBlock(logFile, title, body) {
  if (!logFile || !body) {
    return;
  }
  fs.appendFileSync(logFile, `\n[${nowIso()}] ${title}\n${String(body).trimEnd()}\n`, "utf8");
}

export function createJobLogFile(workspaceRoot, jobId, title) {
  const logFile = resolveJobLogFile(workspaceRoot, jobId);
  fs.writeFileSync(logFile, "", "utf8");
  if (title) {
    appendLogLine(logFile, `Starting ${title}.`);
  }
  return logFile;
}

export function createJobRecord(base, options = {}) {
  const env = options.env ?? process.env;
  const sessionId = env[options.sessionIdEnv ?? SESSION_ID_ENV];
  return {
    ...base,
    createdAt: nowIso(),
    ...(sessionId ? { sessionId } : {})
  };
}

export function createJobProgressUpdater(workspaceRoot, jobId) {
  let lastPhase = null;
  let lastThreadId = null;
  let lastTurnId = null;
  let lastTransport = null;
  let lastBrokerEndpoint = null;
  let lastBrokerPid = null;

  return (event) => {
    const normalized = normalizeProgressEvent(event);
    const patch = { id: jobId };
    const metadataPatch = { id: jobId };
    let changed = false;
    let metadataChanged = false;

    if (normalized.phase && normalized.phase !== lastPhase) {
      patch.phase = normalized.phase;
      changed = true;
    }

    if (normalized.threadId && normalized.threadId !== lastThreadId) {
      patch.threadId = normalized.threadId;
      metadataPatch.threadId = normalized.threadId;
      changed = true;
      metadataChanged = true;
    }

    if (normalized.turnId && normalized.turnId !== lastTurnId) {
      patch.turnId = normalized.turnId;
      metadataPatch.turnId = normalized.turnId;
      changed = true;
      metadataChanged = true;
    }

    if (normalized.transport && normalized.transport !== lastTransport) {
      patch.transport = normalized.transport;
      metadataPatch.transport = normalized.transport;
      changed = true;
      metadataChanged = true;
    }

    if (normalized.brokerEndpoint && normalized.brokerEndpoint !== lastBrokerEndpoint) {
      patch.brokerEndpoint = normalized.brokerEndpoint;
      metadataPatch.brokerEndpoint = normalized.brokerEndpoint;
      changed = true;
      metadataChanged = true;
    }

    if (normalized.brokerPid && normalized.brokerPid !== lastBrokerPid) {
      patch.brokerPid = normalized.brokerPid;
      metadataPatch.brokerPid = normalized.brokerPid;
      changed = true;
      metadataChanged = true;
    }

    if (!changed) {
      return;
    }

    let appliedPatch = null;
    updateState(workspaceRoot, (state) => {
      const idx = state.jobs.findIndex((entry) => entry.id === jobId);
      const existing = idx === -1 ? null : state.jobs[idx];
      if (existing && (existing.status === "cancelled" || existing.status === "completed" || existing.status === "failed")) {
        return;
      }
      const nextPatch = existing?.cancelRequestedAt ? (metadataChanged ? metadataPatch : null) : patch;
      if (!nextPatch) {
        return;
      }
      const timestamp = nowIso();
      if (idx === -1) {
        state.jobs.unshift({ createdAt: timestamp, updatedAt: timestamp, ...nextPatch });
      } else {
        state.jobs[idx] = { ...existing, ...nextPatch, updatedAt: timestamp };
      }
      appliedPatch = nextPatch;
    });
    if (!appliedPatch) {
      return;
    }
    if (appliedPatch.phase) {
      lastPhase = appliedPatch.phase;
    }
    if (appliedPatch.threadId) {
      lastThreadId = appliedPatch.threadId;
    }
    if (appliedPatch.turnId) {
      lastTurnId = appliedPatch.turnId;
    }
    if (appliedPatch.transport) {
      lastTransport = appliedPatch.transport;
    }
    if (appliedPatch.brokerEndpoint) {
      lastBrokerEndpoint = appliedPatch.brokerEndpoint;
    }
    if (appliedPatch.brokerPid) {
      lastBrokerPid = appliedPatch.brokerPid;
    }

    const jobFile = resolveJobFile(workspaceRoot, jobId);
    if (!fs.existsSync(jobFile)) {
      return;
    }

    const storedJob = readJobFile(jobFile);
    if (storedJob?.status === "cancelled" || storedJob?.status === "completed" || storedJob?.status === "failed") {
      return;
    }
    writeJobFile(workspaceRoot, jobId, {
      ...storedJob,
      ...appliedPatch
    });
  };
}

export function createProgressReporter({ stderr = false, logFile = null, onEvent = null } = {}) {
  if (!stderr && !logFile && !onEvent) {
    return null;
  }

  return (eventOrMessage) => {
    const event = normalizeProgressEvent(eventOrMessage);
    const stderrMessage = event.stderrMessage ?? event.message;
    if (stderr && stderrMessage) {
      process.stderr.write(`[codex] ${stderrMessage}\n`);
    }
    appendLogLine(logFile, event.message);
    appendLogBlock(logFile, event.logTitle, event.logBody);
    onEvent?.(event);
  };
}

function readStoredJobOrNull(workspaceRoot, jobId) {
  const jobFile = resolveJobFile(workspaceRoot, jobId);
  if (!fs.existsSync(jobFile)) {
    return null;
  }
  return readJobFile(jobFile);
}

export async function runTrackedJob(job, runner, options = {}) {
  const startedMs = Date.now();
  const promptText =
    typeof options.prompt === "string" && options.prompt.trim()
      ? options.prompt
      : typeof job.prompt === "string" && job.prompt.trim()
        ? job.prompt
        : null;
  const pidStartedAt = readProcessStartTimeMs(process.pid);
  const runningRecord = {
    ...job,
    ...(promptText ? { prompt: promptText } : {}),
    status: "running",
    startedAt: nowIso(),
    phase: "starting",
    pid: process.pid,
    ...(Number.isFinite(pidStartedAt) ? { pidStartedAt } : {}),
    logFile: options.logFile ?? job.logFile ?? null
  };
  const { prompt: _prompt, request: _request, ...indexedRunningRecord } = runningRecord;
  let cancelledBeforeStart = false;
  let alreadyClaimedByOtherWorker = false;
  updateState(job.workspaceRoot, (state) => {
    const idx = state.jobs.findIndex((entry) => entry.id === job.id);
    const existing = idx === -1 ? null : state.jobs[idx];
    if (existing && (existing.status === "running" || existing.status === "completed" || existing.status === "failed")) {
      if (existing.status !== "running" || (Number.isInteger(existing.pid) && existing.pid > 0 && existing.pid !== process.pid)) {
        alreadyClaimedByOtherWorker = true;
        return;
      }
    }
    if (existing && (existing.status === "cancelled" || existing.cancelRequestedAt)) {
      cancelledBeforeStart = true;
      const completedAt = existing.completedAt ?? nowIso();
      state.jobs[idx] = {
        ...existing,
        status: "cancelled",
        phase: "cancelled",
        pid: null,
        completedAt,
        updatedAt: nowIso()
      };
      const existingFile = readStoredJobOrNull(job.workspaceRoot, job.id);
      if (existingFile) {
        writeJobFile(job.workspaceRoot, job.id, {
          ...existingFile,
          status: "cancelled",
          phase: "cancelled",
          pid: null,
          completedAt
        });
      }
      return;
    }
    const timestamp = nowIso();
    if (idx === -1) {
      state.jobs.unshift({ createdAt: timestamp, updatedAt: timestamp, ...indexedRunningRecord });
    } else {
      state.jobs[idx] = { ...existing, ...indexedRunningRecord, updatedAt: timestamp };
    }
    writeJobFile(job.workspaceRoot, job.id, runningRecord);
  });
  if (alreadyClaimedByOtherWorker) {
    appendLogLine(runningRecord.logFile, `Skipped duplicate worker execution for PID ${process.pid} because job is already claimed.`);
    return null;
  }
  if (cancelledBeforeStart) {
    appendLogLine(runningRecord.logFile, "Skipped execution because job was cancelled before start.");
    return null;
  }

  try {
    const execution = await runner();
    const completionStatus = execution.exitStatus === 0 ? "completed" : "failed";
    const completedAt = nowIso();
    const durationMs = Math.max(0, Date.now() - startedMs);
    const metricsPatch = {
      ...(execution.model !== undefined ? { model: execution.model } : {}),
      ...(execution.reasoningEffort !== undefined ? { reasoningEffort: execution.reasoningEffort } : {}),
      ...(execution.tokenUsage ? { tokenUsage: execution.tokenUsage } : {}),
      ...(execution.verdict !== undefined ? { verdict: execution.verdict } : {}),
      ...(typeof execution.findingsCount === "number" ? { findingsCount: execution.findingsCount } : {}),
      durationMs
    };
    const finalIndexPatch = {
      id: job.id,
      ...metricsPatch,
      status: completionStatus,
      threadId: execution.threadId ?? null,
      turnId: execution.turnId ?? null,
      summary: execution.summary,
      phase: completionStatus === "completed" ? "done" : "failed",
      pid: null,
      completedAt
    };
    updateState(job.workspaceRoot, (state) => {
      const idx = state.jobs.findIndex((entry) => entry.id === job.id);
      const existing = idx === -1 ? null : state.jobs[idx];
      if (existing && (existing.status === "cancelled" || existing.cancelRequestedAt)) {
        const cancelAt = existing.completedAt ?? completedAt;
        state.jobs[idx] = { ...existing, status: "cancelled", phase: "cancelled", pid: null, completedAt: cancelAt, updatedAt: nowIso() };
        const existingFile = readStoredJobOrNull(job.workspaceRoot, job.id);
        if (existingFile) {
          writeJobFile(job.workspaceRoot, job.id, { ...existingFile, status: "cancelled", phase: "cancelled", pid: null, completedAt: cancelAt });
        }
        return;
      }
      const timestamp = nowIso();
      if (idx === -1) {
        state.jobs.unshift({ createdAt: timestamp, updatedAt: timestamp, ...finalIndexPatch });
      } else {
        state.jobs[idx] = { ...existing, ...finalIndexPatch, updatedAt: timestamp };
      }
      writeJobFile(job.workspaceRoot, job.id, {
        ...runningRecord,
        ...finalIndexPatch,
        result: execution.payload,
        rendered: execution.rendered
      });
    });
    appendLogBlock(options.logFile ?? job.logFile ?? null, "Final output", execution.rendered);
    return execution;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const existing = readStoredJobOrNull(job.workspaceRoot, job.id) ?? runningRecord;
    const completedAt = nowIso();
    const durationMs = Math.max(0, Date.now() - startedMs);
    updateState(job.workspaceRoot, (state) => {
      const idx = state.jobs.findIndex((entry) => entry.id === job.id);
      const current = idx === -1 ? null : state.jobs[idx];
      if (current && (current.status === "cancelled" || current.cancelRequestedAt)) {
        const cancelAt = current.completedAt ?? completedAt;
        state.jobs[idx] = { ...current, status: "cancelled", phase: "cancelled", pid: null, completedAt: cancelAt, updatedAt: nowIso() };
        writeJobFile(job.workspaceRoot, job.id, { ...existing, status: "cancelled", phase: "cancelled", pid: null, completedAt: cancelAt });
        return;
      }
      const failPatch = { id: job.id, status: "failed", phase: "failed", durationMs, pid: null, errorMessage, completedAt };
      const timestamp = nowIso();
      if (idx === -1) {
        state.jobs.unshift({ createdAt: timestamp, updatedAt: timestamp, ...failPatch });
      } else {
        state.jobs[idx] = { ...current, ...failPatch, updatedAt: timestamp };
      }
      writeJobFile(job.workspaceRoot, job.id, {
        ...existing,
        ...failPatch,
        logFile: options.logFile ?? job.logFile ?? existing.logFile ?? null
      });
    });
    throw error;
  }
}
