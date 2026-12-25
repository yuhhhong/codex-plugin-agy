import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import vm from "node:vm";

import { readProcessCommandLine, readProcessStartTimeMs } from "../scripts/lib/process.mjs";
import { BROKER_BUSY_RPC_CODE, CodexAppServerClient } from "../scripts/lib/app-server.mjs";
import { isOwnedBrokerProcess, saveBrokerSession } from "../scripts/lib/broker-lifecycle.mjs";
import { buildThreadParams, createTurnCaptureState, getCodexAuthStatus, interruptAppServerTurn, recordTurnTokenUsage } from "../scripts/lib/codex.mjs";
import {
  buildAuthModeInfo,
  buildNonAccountQuota,
  clearRuntimeCache,
  normalizeQuotaResponse,
  probeCodexRuntime
} from "../scripts/lib/codex-runtime.mjs";
import {
  buildAnalyticsSummary,
  buildMonitorSnapshot,
  cancelJobAction,
  getJobDetail,
  inspectJobProcessOwnership,
  savePluginConfigAction,
  stopBrokerAction
} from "../scripts/lib/monitor-data.mjs";
import {
  listAllAnalyticsRecords,
  listJobs,
  loadGlobalConfig,
  resolveAnalyticsLedgerFile,
  resolveEffectivePluginConfig,
  updateGlobalConfig,
  updateState,
  updateWorkspaceConfig,
  upsertJob,
  writeJobFile
} from "../scripts/lib/state.mjs";
import { createJobProgressUpdater, runTrackedJob } from "../scripts/lib/tracked-jobs.mjs";
import { buildTaskJob, createCompanionJob, parseNativeReviewFindings } from "../scripts/codex-companion.mjs";
import { handleMcpMessage, MCP_TOOLS, MONITOR_MIME, MONITOR_URI, PLUGIN_DISPLAY_NAME } from "../scripts/mcp-server.mjs";
import { evaluateStopReviewGateHook } from "../scripts/stop-review-gate-hook.mjs";

async function withTempStateRoot(fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cxc-monitor-test-"));
  const previous = process.env.CODEX_COMPANION_STATE_DIR;
  process.env.CODEX_COMPANION_STATE_DIR = tmpDir;
  try {
    return await fn(tmpDir);
  } finally {
    if (previous === undefined) {
      delete process.env.CODEX_COMPANION_STATE_DIR;
    } else {
      process.env.CODEX_COMPANION_STATE_DIR = previous;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test("plugin config resolves CLI > workspace > global > codex priority", async () => {
  await withTempStateRoot((tmpDir) => {
    const ws = path.join(tmpDir, "repo-a");
    fs.mkdirSync(ws, { recursive: true });

    let eff = resolveEffectivePluginConfig(ws);
    assert.equal(eff.model, null);
    assert.equal(eff.modelSource, "codex");
    assert.equal(eff.reasoningEffort, null);
    assert.equal(eff.reasoningEffortSource, "codex");

    updateGlobalConfig({ defaultModel: "gpt-global", defaultReasoningEffort: "medium" });
    eff = resolveEffectivePluginConfig(ws);
    assert.equal(eff.model, "gpt-global");
    assert.equal(eff.modelSource, "global");
    assert.equal(eff.reasoningEffort, "medium");
    assert.equal(eff.reasoningEffortSource, "global");

    updateWorkspaceConfig(ws, { stopReviewGate: true, defaultModel: "gpt-ws", defaultReasoningEffort: "high" });
    eff = resolveEffectivePluginConfig(ws);
    assert.equal(eff.stopReviewGate, true);
    assert.equal(eff.model, "gpt-ws");
    assert.equal(eff.modelSource, "workspace");
    assert.equal(eff.reasoningEffort, "high");
    assert.equal(eff.reasoningEffortSource, "workspace");

    eff = resolveEffectivePluginConfig(ws, { model: "gpt-cli", effort: "xhigh" });
    assert.equal(eff.model, "gpt-cli");
    assert.equal(eff.modelSource, "cli");
    assert.equal(eff.reasoningEffort, "xhigh");
    assert.equal(eff.reasoningEffortSource, "cli");

    updateWorkspaceConfig(ws, { defaultModel: null, defaultReasoningEffort: null });
    eff = resolveEffectivePluginConfig(ws);
    assert.equal(eff.model, "gpt-global");
    assert.equal(eff.modelSource, "global");
  });
});

test("auth & quota normalization handles ChatGPT, API Key, custom provider, and unauthenticated modes", () => {
  const chatgptAuth = buildAuthModeInfo(
    { account: { type: "chatgpt", planType: "team", workspaceName: "Acme" }, requiresOpenaiAuth: true },
    { config: {} }
  );
  assert.equal(chatgptAuth.mode, "chatgpt");
  assert.equal(chatgptAuth.loggedIn, true);
  assert.equal(chatgptAuth.label, "ChatGPT · team");

  const quota = normalizeQuotaResponse({
    ordinaryUsageAllowed: true,
    rateLimits: {
      limitId: "codex",
      planType: "team",
      primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1800000000 },
      secondary: { usedPercent: 60, windowDurationMins: 10080, resetsAt: 1800500000 }
    }
  });
  assert.equal(quota.supported, true);
  assert.equal(quota.windows.length, 2);
  assert.equal(quota.windows[0].label, "5h");
  assert.equal(quota.windows[0].remainingPercent, 75);
  assert.equal(quota.windows[1].label, "7d");
  assert.equal(quota.windows[1].remainingPercent, 40);

  const apiAuth = buildAuthModeInfo(
    { account: { type: "apiKey" }, requiresOpenaiAuth: true },
    { config: { model_provider: "mygw", model_providers: { mygw: { name: "Corp Gateway", base_url: "https://gw.example.com/v1?key=secret" } } } }
  );
  assert.equal(apiAuth.mode, "api_key");
  assert.equal(apiAuth.loggedIn, true);
  assert.equal(apiAuth.baseUrlHost, "gw.example.com");
  const apiQuota = buildNonAccountQuota(apiAuth);
  assert.equal(apiQuota.supported, false);
  assert.equal(apiQuota.mode, "api_key");
  assert.equal(apiQuota.error, null);

  const customAuth = buildAuthModeInfo(
    { account: null, requiresOpenaiAuth: false },
    { config: { model_provider: "ollama" } }
  );
  assert.equal(customAuth.mode, "custom_provider");
  assert.equal(customAuth.loggedIn, true);
  const customQuota = buildNonAccountQuota(customAuth);
  assert.equal(customQuota.supported, false);
  assert.equal(customQuota.mode, "custom_provider");
});

test("analytics summary and job detail extract sorted findings and stop-gate block rate", async () => {
  await withTempStateRoot((tmpDir) => {
    const ws = path.join(tmpDir, "repo-b");
    fs.mkdirSync(ws, { recursive: true });
    const job = {
      id: "gate-test-1",
      title: "Codex Stop Review Gate",
      kind: "stop-gate",
      jobClass: "review",
      executionMode: "stop-gate",
      workspaceRoot: ws,
      status: "completed",
      blocked: true,
      findingsCount: 2,
      model: "gpt-6.2-sol",
      reasoningEffort: "high",
      durationMs: 12000,
      tokenUsage: { totalTokens: 4500 },
      summary: "Blocked with 2 findings"
    };
    upsertJob(ws, job);
    writeJobFile(ws, job.id, {
      ...job,
      result: {
        review: "Stop Review Gate",
        result: {
          verdict: "needs-attention",
          summary: "Found 2 issues",
          findings: [
            { severity: "low", title: "Minor nit", body: "Low issue", file: "a.js", line_start: 10 },
            { severity: "critical", title: "Race condition", body: "Critical issue", file: "b.js", line_start: 20, recommendation: "Add lock" }
          ]
        }
      },
      rendered: "Gate blocked"
    });

    const detail = getJobDetail(job.id);
    assert.equal(detail.findings.length, 2);
    assert.equal(detail.findings[0].severity, "critical");
    assert.equal(detail.findings[1].severity, "low");

    const fullPrompt = "请对本次跨仓库改动执行严格只读的代码与文档审阅（不要修改任何文件）。".repeat(4);
    const runningTask = {
      id: "task-running-prompt-1",
      title: "Codex Task",
      kind: "task",
      jobClass: "task",
      executionMode: "background",
      workspaceRoot: ws,
      status: "running",
      summary: `${fullPrompt.slice(0, 93)}...`
    };
    upsertJob(ws, runningTask);
    writeJobFile(ws, runningTask.id, {
      ...runningTask,
      request: { prompt: fullPrompt }
    });
    const runningDetail = getJobDetail(runningTask.id);
    assert.equal(runningDetail.prompt, fullPrompt);
    assert.equal(runningDetail.rendered, "");
    assert.equal(runningDetail.reviewSummary, "");

    const analytics = buildAnalyticsSummary([
      job,
      { ...job, id: "gate-test-2", blocked: false, findingsCount: 0, durationMs: 8000, tokenUsage: { totalTokens: 1500 } }
    ]);
    assert.equal(analytics.totalJobs, 2);
    assert.equal(analytics.totalTokens, 6000);
    assert.equal(analytics.stopGate.totalRuns, 2);
    assert.equal(analytics.stopGate.blockedRuns, 1);
    assert.equal(analytics.stopGate.blockRate, 50);
    assert.equal(analytics.modelEffortMatrix[0].model, "gpt-6.2-sol");
    assert.equal(analytics.modelEffortMatrix[0].avgDurationMs, 10000);
  });
});

test("MCP server exposes dual global/aux_pane tools, language default en, and session-scoped tasks", async () => {
  const initRes = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } });
  assert.equal(initRes.result.protocolVersion, "2025-11-25");
  assert.ok(initRes.result.capabilities.extensions["io.modelcontextprotocol/ui"]);

  const toolsRes = await handleMcpMessage({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  const modelVisible = toolsRes.result.tools.filter((t) => !t._meta?.ui?.visibility || t._meta.ui.visibility.includes("model"));
  assert.deepEqual(modelVisible.map((t) => t.name), ["codex_console", "codex_tasks"]);
  assert.equal(modelVisible[0].title, PLUGIN_DISPLAY_NAME);
  assert.equal(modelVisible[1].title, PLUGIN_DISPLAY_NAME);
  assert.deepEqual(modelVisible[0]._meta["com.google.antigravity/ui"].entrypoints, [{ type: "global", title: PLUGIN_DISPLAY_NAME }]);
  assert.deepEqual(modelVisible[1]._meta["com.google.antigravity/ui"].entrypoints, [{ type: "aux_pane", title: PLUGIN_DISPLAY_NAME }]);
  assert.equal(modelVisible[0]._meta.ui.resourceUri, MONITOR_URI);
  assert.equal(modelVisible[1]._meta.ui.resourceUri, MONITOR_URI);
  assert.equal(toolsRes.result.tools.length, MCP_TOOLS.length);

  const readRes = await handleMcpMessage({ jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: MONITOR_URI } });
  assert.equal(readRes.result.contents[0].mimeType, MONITOR_MIME);
  assert.ok(readRes.result.contents[0].text.includes("ui/initialize"));
  assert.ok(readRes.result.contents[0].text.includes("ui/message"));

  await withTempStateRoot(async (tmpDir) => {
    assert.equal(loadGlobalConfig().language, "en");
    savePluginConfigAction({ scope: "global", language: "zh" });
    assert.equal(loadGlobalConfig().language, "zh");

    const ws = path.join(tmpDir, "repo-c");
    fs.mkdirSync(ws, { recursive: true });
    upsertJob(ws, { id: "job-s1", title: "Task S1", kind: "task", jobClass: "task", sessionId: "session-aaa", workspaceRoot: ws, status: "running" });
    upsertJob(ws, { id: "job-s2", title: "Task S2", kind: "task", jobClass: "task", sessionId: "session-bbb", workspaceRoot: ws, status: "completed" });

    const scoped = await buildMonitorSnapshot({ surface: "tasks", sessionId: "session-aaa", cwd: ws });
    assert.equal(scoped.surface, "tasks");
    assert.equal(scoped.activeSessionId, "session-aaa");
    assert.equal(scoped.sessionMode, "pinned");
    assert.deepEqual(scoped.jobs.map((j) => j.id), ["job-s1"]);

    const saved = savePluginConfigAction({ scope: "workspace", workspaceRoot: ws, stopReviewGate: true, defaultModel: "custom-api-model" });
    assert.equal(saved.config.stopReviewGate, true);
    assert.equal(saved.config.defaultModel, "custom-api-model");

    const ghostWs = path.join(tmpDir, "deleted-repo");
    fs.mkdirSync(ghostWs, { recursive: true });
    savePluginConfigAction({ scope: "workspace", workspaceRoot: ghostWs, stopReviewGate: true });
    fs.rmSync(ghostWs, { recursive: true, force: true });
    const afterDelete = await buildMonitorSnapshot({ surface: "console", cwd: ws });
    assert.equal(afterDelete.workspaces.some((item) => item.workspaceRoot === ghostWs), false);

    const freshProject = path.join(tmpDir, "brand-new-project");
    fs.mkdirSync(freshProject, { recursive: true });
    const metaCallRes = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "codex_tasks",
          arguments: {},
          _meta: { "antigravity.google/conversation_id": "conv-fresh-123" }
        }
      },
      {
        buildMonitorSnapshot: (opts) =>
          buildMonitorSnapshot({
            ...opts,
            cwd: ws,
            resolveConversationContext: async (sid) =>
              sid === "conv-fresh-123" ? { conversationId: sid, title: "New Chat", workspaceRoots: [freshProject] } : null
          })
      }
    );
    const sc = metaCallRes.result.structuredContent;
    assert.equal(sc.activeSessionId, "conv-fresh-123");
    assert.equal(sc.activeSessionTitle, "New Chat");
    assert.equal(sc.selectedWorkspace, freshProject);
    assert.equal(sc.workspaces.some((item) => item.workspaceRoot === freshProject), true);
  });
});

test("MCP server stdio process completes real handshake and resources/list", async () => {
  const serverScript = path.resolve("scripts/mcp-server.mjs");
  const child = spawn(process.execPath, [serverScript], { stdio: ["pipe", "pipe", "pipe"] });
  const lines = [];
  let buffer = "";

  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("MCP stdio timeout")), 5000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) {
          lines.push(JSON.parse(line));
          if (lines.length === 2) {
            clearTimeout(timer);
            resolve();
          }
        }
      }
    });
    child.on("error", reject);
  });

  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "resources/list", params: {} })}\n`);
  await done;
  child.stdin.end();
  child.kill();

  assert.equal(lines[0].id, 1);
  assert.equal(lines[1].id, 2);
  assert.equal(lines[1].result.resources[0].uri, MONITOR_URI);
});

test("probeCodexRuntime falls back to direct app-server when shared broker is busy and does not cache RPC errors", async () => {
  clearRuntimeCache();
  const busyError = Object.assign(new Error("Shared Codex broker is busy."), { rpcCode: BROKER_BUSY_RPC_CODE });
  const connectModes = [];

  const runtime = await probeCodexRuntime(process.cwd(), {
    forceRefresh: true,
    codexAvailability: { available: true, detail: "codex-cli test" },
    connectClient: async (_cwd, opts) => {
      connectModes.push(opts.disableBroker ? "direct" : "broker");
      if (!opts.disableBroker) {
        return {
          transport: "broker",
          request: async () => {
            throw busyError;
          },
          close: async () => {}
        };
      }
      return {
        transport: "direct",
        request: async (method) => {
          if (method === "account/read") {
            return { account: { type: "apiKey" }, requiresOpenaiAuth: true };
          }
          if (method === "config/read") {
            return {
              config: {
                model: "gpt-6.3-astra",
                model_provider: "api",
                model_providers: { api: { name: "API Gateway", base_url: "https://api.example.com/v1" } }
              }
            };
          }
          return { data: [] };
        },
        close: async () => {}
      };
    }
  });

  assert.deepEqual(connectModes, ["broker", "direct"]);
  assert.equal(runtime.auth.mode, "api_key");
  assert.equal(runtime.auth.loggedIn, true);
  assert.equal(runtime.auth.baseUrlHost, "api.example.com");
  assert.equal(runtime.codexConfig.model, "gpt-6.3-astra");

  // account/read 失败时返回 error 而非伪装成 unauthenticated，且不缓存错误结果。
  clearRuntimeCache();
  let attempts = 0;
  const failingConnect = async () => {
    attempts += 1;
    return {
      transport: "direct",
      request: async (method) => {
        if (method === "account/read") {
          throw new Error("RPC timeout");
        }
        return { config: {} };
      },
      close: async () => {}
    };
  };

  const failedFirst = await probeCodexRuntime(process.cwd(), {
    codexAvailability: { available: true, detail: "codex-cli test" },
    connectClient: failingConnect
  });
  assert.equal(failedFirst.auth.mode, "error");
  assert.equal(failedFirst.auth.loggedIn, false);
  assert.equal(failedFirst.quota.error, "RPC timeout");

  const failedSecond = await probeCodexRuntime(process.cwd(), {
    codexAvailability: { available: true, detail: "codex-cli test" },
    connectClient: failingConnect
  });
  assert.equal(failedSecond.auth.mode, "error");
  assert.equal(attempts, 2);
  clearRuntimeCache();
});

test("getCodexAuthStatus falls back to direct app-server when shared broker is busy", async () => {
  const busyError = Object.assign(new Error("Shared Codex broker is busy."), { rpcCode: BROKER_BUSY_RPC_CODE });
  const connectModes = [];

  const status = await getCodexAuthStatus(process.cwd(), {
    codexAvailability: { available: true, detail: "codex-cli test" },
    connectClient: async (_cwd, opts) => {
      connectModes.push(opts.disableBroker ? "direct" : "broker");
      if (!opts.disableBroker) {
        return {
          transport: "broker",
          request: async () => {
            throw busyError;
          },
          close: async () => {}
        };
      }
      return {
        transport: "direct",
        request: async (method) => {
          if (method === "account/read") {
            return { account: { type: "apiKey" }, requiresOpenaiAuth: true };
          }
          return { config: { model_provider: "api" } };
        },
        close: async () => {}
      };
    }
  });

  assert.deepEqual(connectModes, ["broker", "direct"]);
  assert.equal(status.loggedIn, true);
  assert.equal(status.authMethod, "apiKey");
});

test("createCompanionJob and buildTaskJob preserve executionMode, model, and reasoningEffort for monitor snapshot", async () => {
  await withTempStateRoot(async (tmpDir) => {
    const repoDir = path.join(tmpDir, "repo-bg");
    fs.mkdirSync(repoDir, { recursive: true });

    const bgTask = buildTaskJob(
      repoDir,
      { title: "Codex Task", summary: "Background audit" },
      false,
      { executionMode: "background", model: "gpt-6.3-astra", reasoningEffort: "high" }
    );
    const fgReview = createCompanionJob({
      prefix: "review",
      kind: "review",
      title: "Codex Review",
      workspaceRoot: repoDir,
      jobClass: "review",
      executionMode: "foreground",
      model: "gpt-6.2-sol",
      reasoningEffort: "medium",
      summary: "Foreground review"
    });

    assert.equal(bgTask.executionMode, "background");
    assert.equal(bgTask.model, "gpt-6.3-astra");
    assert.equal(bgTask.reasoningEffort, "high");
    assert.equal(fgReview.executionMode, "foreground");
    assert.equal(fgReview.model, "gpt-6.2-sol");
    assert.equal(fgReview.reasoningEffort, "medium");

    upsertJob(repoDir, { ...bgTask, status: "completed", phase: "done" });
    upsertJob(repoDir, { ...fgReview, status: "completed", phase: "done" });

    const snapshot = await buildMonitorSnapshot({ workspaceRoot: repoDir, includeRuntime: false });
    const bgItem = snapshot.jobs.find((job) => job.id === bgTask.id);
    const fgItem = snapshot.jobs.find((job) => job.id === fgReview.id);

    assert.equal(bgItem?.executionMode, "background");
    assert.equal(bgItem?.model, "gpt-6.3-astra");
    assert.equal(bgItem?.reasoningEffort, "high");
    assert.equal(fgItem?.executionMode, "foreground");
    assert.equal(snapshot.analytics.byMode.background, 1);
    assert.equal(snapshot.analytics.byMode.foreground, 1);
  });
});

test("tasks snapshot, job detail, and cancel enforce strict session and workspace isolation", async () => {
  await withTempStateRoot(async (tmpDir) => {
    const wsA = path.join(tmpDir, "iso-a");
    const wsB = path.join(tmpDir, "iso-b");
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });

    upsertJob(wsA, { id: "job-a", title: "A", kind: "stop-gate", jobClass: "review", executionMode: "stop-gate", sessionId: "sess-a", workspaceRoot: wsA, status: "completed", blocked: true });
    upsertJob(wsB, { id: "job-b", title: "B", kind: "stop-gate", jobClass: "review", executionMode: "stop-gate", sessionId: "sess-b", workspaceRoot: wsB, status: "running" });

    const unscoped = await buildMonitorSnapshot({ surface: "tasks", cwd: wsA });
    assert.equal(unscoped.sessionMode, "unscoped");
    assert.equal(unscoped.activeSessionId, null);
    assert.deepEqual(unscoped.jobs, []);
    assert.deepEqual(unscoped.sessions, []);
    assert.equal(unscoped.analytics.totalJobs, 0);
    assert.deepEqual(unscoped.analytics.stopGate.recentRuns, []);
    assert.equal(unscoped.workspaces.some((item) => item.workspaceRoot === wsB), false);

    const allBypass = await buildMonitorSnapshot({ surface: "tasks", sessionId: "__all__", cwd: wsA });
    assert.equal(allBypass.sessionMode, "unscoped");
    assert.deepEqual(allBypass.jobs, []);

    const scoped = await buildMonitorSnapshot({ surface: "tasks", sessionId: "sess-a", cwd: wsA });
    assert.deepEqual(scoped.jobs.map((j) => j.id), ["job-a"]);
    assert.deepEqual(scoped.sessions.map((s) => s.sessionId), ["sess-a"]);
    assert.deepEqual(scoped.analytics.stopGate.recentRuns.map((r) => r.id), ["job-a"]);
    assert.equal(scoped.workspaces.some((item) => item.workspaceRoot === wsB), false);

    assert.throws(() => getJobDetail("job-b", { sessionId: "sess-a", requireSession: true }));
    assert.throws(() => getJobDetail("job-b", { requireSession: true }));
    assert.throws(() => getJobDetail("job-b", { workspaceRoot: wsA }));

    const crossInitial = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: { name: "codex_tasks", arguments: { session_id: "sess-b", job_id: "job-b" }, _meta: { "antigravity.google/conversation_id": "sess-a" } }
    });
    assert.ok(crossInitial.error || crossInitial.result?.isError);

    const crossDetail = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name: "codex_panel_job_detail", arguments: { job_id: "job-b", surface: "tasks", session_id: "sess-a" } }
    });
    assert.ok(crossDetail.error || crossDetail.result?.isError);

    const consoleDetail = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 22,
      method: "tools/call",
      params: { name: "codex_panel_job_detail", arguments: { job_id: "job-b", surface: "console", workspace_root: wsB } }
    });
    assert.equal(consoleDetail.result.structuredContent.job.id, "job-b");

    const crossCancel = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 23,
      method: "tools/call",
      params: { name: "codex_panel_cancel_job", arguments: { job_id: "job-b", surface: "tasks", session_id: "sess-a" } }
    });
    assert.ok(crossCancel.error || crossCancel.result?.isError);
  });
});

test("cancelJobAction uses indexed PID, reports termination failure, and prevents cancelled worker execution", async () => {
  await withTempStateRoot(async (tmpDir) => {
    const ws = path.join(tmpDir, "repo-cancel");
    fs.mkdirSync(ws, { recursive: true });

    const queuedJob = { id: "job-q1", title: "Queued", kind: "task", jobClass: "task", sessionId: "sess-1", workspaceRoot: ws, status: "queued", phase: "queued", pid: null };
    writeJobFile(ws, queuedJob.id, queuedJob);
    upsertJob(ws, { ...queuedJob, pid: 424242 });

    let alive = true;
    const killed = [];
    const okRes = await cancelJobAction("job-q1", {
      sessionId: "sess-1",
      requireSession: true,
      isAlive: (pid) => pid === 424242 && alive,
      verifyProcess: () => "owned",
      terminateProcess: (pid) => {
        killed.push(pid);
        alive = false;
        return { attempted: true, delivered: true, method: "process-group" };
      },
      waitMs: 50
    });
    assert.equal(okRes.cancelled, true);
    assert.deepEqual(killed, [424242]);
    assert.equal(listJobs(ws).find((j) => j.id === "job-q1")?.status, "cancelled");

    let runnerCalled = false;
    const skipped = await runTrackedJob(queuedJob, async () => {
      runnerCalled = true;
      return { exitStatus: 0, payload: {}, rendered: "" };
    });
    assert.equal(skipped, null);
    assert.equal(runnerCalled, false);
    assert.equal(listJobs(ws).find((j) => j.id === "job-q1")?.status, "cancelled");

    const stuckJob = { id: "job-r1", title: "Stuck", kind: "task", jobClass: "task", sessionId: "sess-1", workspaceRoot: ws, status: "running", phase: "running", pid: 515151 };
    writeJobFile(ws, stuckJob.id, stuckJob);
    upsertJob(ws, stuckJob);
    updateState(ws, () => {});

    const failRes = await cancelJobAction("job-r1", {
      sessionId: "sess-1",
      requireSession: true,
      isAlive: (pid) => pid === 515151,
      verifyProcess: () => "owned",
      terminateProcess: () => {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      },
      waitMs: 20
    });
    assert.equal(failRes.cancelled, false);
    assert.equal(failRes.failed, true);
    assert.equal(listJobs(ws).find((j) => j.id === "job-r1")?.status, "running");
  });
});

test("probeCodexRuntime isolates cache by cwd and CODEX_HOME", async () => {
  clearRuntimeCache();
  await withTempStateRoot(async (tmpDir) => {
    const wsA = path.join(tmpDir, "cache-a");
    const wsB = path.join(tmpDir, "cache-b");
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });

    const seen = [];
    const connectClient = async (cwd, opts) => {
      seen.push(`${path.basename(cwd)}:${opts.env?.CODEX_HOME ?? ""}`);
      const model = path.basename(cwd) === "cache-a" ? "model-a" : "model-b";
      return {
        transport: "direct",
        request: async (method) => {
          if (method === "account/read") {
            return { account: { type: "apiKey" }, requiresOpenaiAuth: true };
          }
          if (method === "config/read") {
            return { config: { model } };
          }
          return { data: [] };
        },
        close: async () => {}
      };
    };

    const resA1 = await probeCodexRuntime(wsA, { env: { CODEX_HOME: "/tmp/h1" }, codexAvailability: { available: true, detail: "ok" }, connectClient });
    const resA2 = await probeCodexRuntime(wsA, { env: { CODEX_HOME: "/tmp/h1" }, codexAvailability: { available: true, detail: "ok" }, connectClient });
    const resB = await probeCodexRuntime(wsB, { env: { CODEX_HOME: "/tmp/h1" }, codexAvailability: { available: true, detail: "ok" }, connectClient });
    await probeCodexRuntime(wsA, { env: { CODEX_HOME: "/tmp/h2" }, codexAvailability: { available: true, detail: "ok" }, connectClient });

    assert.equal(resA1.codexConfig.model, "model-a");
    assert.equal(resA2.codexConfig.model, "model-a");
    assert.equal(resB.codexConfig.model, "model-b");
    assert.deepEqual(seen, ["cache-a:/tmp/h1", "cache-b:/tmp/h1", "cache-a:/tmp/h2"]);
  });
  clearRuntimeCache();
});

test("buildThreadParams forwards effort config, recordTurnTokenUsage tracks cumulative deltas, and detail click selector is scoped", () => {
  const withEffort = buildThreadParams("/tmp/repo", { model: "gpt-6.3-astra", effort: "low" });
  assert.deepEqual(withEffort.config, { model_reasoning_effort: "low" });
  const withoutEffort = buildThreadParams("/tmp/repo", { model: "gpt-6.3-astra" });
  assert.equal("config" in withoutEffort, false);

  const fresh = createTurnCaptureState("t-1");
  recordTurnTokenUsage(fresh, { total: { inputTokens: 100, outputTokens: 20, totalTokens: 120 }, last: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } }, "t-1");
  recordTurnTokenUsage(fresh, { total: { inputTokens: 300, outputTokens: 50, totalTokens: 350 }, last: { inputTokens: 200, outputTokens: 30, totalTokens: 230 } }, "t-1");
  recordTurnTokenUsage(fresh, { total: { inputTokens: 300, outputTokens: 50, totalTokens: 350 }, last: { inputTokens: 200, outputTokens: 30, totalTokens: 230 } }, "t-1");
  recordTurnTokenUsage(fresh, { inputTokens: 10, outputTokens: 5, totalTokens: 15 }, "t-1");
  assert.equal(fresh.tokenUsage?.totalTokens, 350);
  recordTurnTokenUsage(fresh, { total: { inputTokens: 40, outputTokens: 10, totalTokens: 50 }, last: { inputTokens: 40, outputTokens: 10, totalTokens: 50 } }, "sub-1");
  assert.equal(fresh.tokenUsage?.totalTokens, 400);

  const resumed = createTurnCaptureState("t-2", { isResumed: true });
  recordTurnTokenUsage(resumed, { total: { inputTokens: 600, outputTokens: 100, totalTokens: 700 }, last: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } }, "t-2");
  recordTurnTokenUsage(resumed, { total: { inputTokens: 850, outputTokens: 150, totalTokens: 1000 }, last: { inputTokens: 250, outputTokens: 50, totalTokens: 300 } }, "t-2");
  assert.equal(resumed.tokenUsage?.totalTokens, 420);
  assert.equal(resumed.tokenUsage?.inputTokens, 350);

  const resumedWithBaseline = createTurnCaptureState("t-3", {
    isResumed: true,
    resumedBaselineUsage: { inputTokens: 500, cachedInputTokens: 0, outputTokens: 100, reasoningOutputTokens: 0, totalTokens: 600 }
  });
  recordTurnTokenUsage(resumedWithBaseline, { total: { inputTokens: 700, outputTokens: 150, totalTokens: 850 }, last: { inputTokens: 200, outputTokens: 50, totalTokens: 250 } }, "t-3");
  assert.equal(resumedWithBaseline.tokenUsage?.totalTokens, 250);

  const html = fs.readFileSync(path.resolve("ui/monitor.html"), "utf8");
  assert.ok(html.includes('ev.target.closest("button[data-detail-tab]")'));
  assert.equal(html.includes('ev.target.closest("[data-detail-tab]")'), false);
  assert.ok(html.includes("data?.requiresSnapshotRefresh"));
});

test("broker cancel requires remote interrupt, stale stopBroker skips unverified PIDs, console hides cross-session jobs, and invalid broker endpoint fails fast", async () => {
  await withTempStateRoot(async (tmpDir) => {
    const ws = path.join(tmpDir, "repo-sec");
    fs.mkdirSync(ws, { recursive: true });

    const brokerJob = {
      id: "job-brk-1",
      title: "Secret prompt task",
      summary: "top-secret-user-prompt",
      kind: "task",
      jobClass: "task",
      sessionId: "sess-secret",
      workspaceRoot: ws,
      status: "running",
      phase: "editing",
      transport: "broker",
      threadId: "th-1",
      turnId: "tu-1",
      pid: 626262
    };
    writeJobFile(ws, brokerJob.id, brokerJob);
    upsertJob(ws, brokerJob);

    let killCalled = 0;
    const brkFail = await cancelJobAction("job-brk-1", {
      sessionId: "sess-secret",
      requireSession: true,
      interruptTurn: async () => ({ attempted: true, interrupted: false, brokerGone: false, transport: "broker", detail: "busy" }),
      isAlive: (pid) => pid === 626262,
      verifyProcess: () => "owned",
      terminateProcess: () => {
        killCalled += 1;
        return { attempted: true, delivered: true };
      },
      waitMs: 20
    });
    assert.equal(brkFail.cancelled, false);
    assert.equal(brkFail.failed, true);
    assert.equal(brkFail.interrupted, false);
    assert.equal(killCalled, 0);
    assert.equal(listJobs(ws).find((j) => j.id === "job-brk-1")?.status, "running");

    let brkAlive = true;
    const brkOk = await cancelJobAction("job-brk-1", {
      sessionId: "sess-secret",
      requireSession: true,
      interruptTurn: async () => ({ attempted: true, interrupted: true, brokerGone: false, transport: "broker" }),
      isAlive: (pid) => pid === 626262 && brkAlive,
      verifyProcess: () => "owned",
      terminateProcess: () => {
        killCalled += 1;
        brkAlive = false;
        return { attempted: true, delivered: true };
      },
      waitMs: 20
    });
    assert.equal(brkOk.cancelled, true);
    assert.equal(killCalled, 1);

    const fakeSock = path.join(tmpDir, "broker.sock");
    const fakePidFile = path.join(tmpDir, "broker.pid");
    fs.writeFileSync(fakeSock, "");
    fs.writeFileSync(fakePidFile, "77777\n");
    const fakeSession = { endpoint: `unix:${fakeSock}`, pidFile: fakePidFile, pid: 77777 };
    assert.equal(isOwnedBrokerProcess(77777, fakeSession, { readCommandLine: () => "/usr/bin/unrelated-daemon" }), false);
    assert.equal(
      isOwnedBrokerProcess(77777, fakeSession, {
        readCommandLine: () => `node /path/scripts/app-server-broker.mjs serve --endpoint unix:${fakeSock}`
      }),
      true
    );

    const killedBrokerPids = [];
    let cleared = false;
    const staleRes = await stopBrokerAction(ws, {
      loadSession: () => fakeSession,
      shutdownBroker: async () => false,
      isAlive: () => true,
      verifyBrokerProcess: () => false,
      killProcess: (pid) => killedBrokerPids.push(pid),
      teardownSession: ({ killProcess }) => {
        if (killProcess) {
          killProcess(fakeSession.pid);
        }
      },
      clearSession: () => {
        cleared = true;
      },
      clearCache: () => {}
    });
    assert.equal(staleRes.cleanedStale, true);
    assert.equal(cleared, true);
    assert.deepEqual(killedBrokerPids, []);

    const consoleRes = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 30,
      method: "tools/call",
      params: { name: "codex_console", arguments: { workspace_root: ws, tab: "analytics" } }
    });
    const sc = consoleRes.result.structuredContent;
    assert.equal(sc.surface, "console");
    assert.equal(sc.initialTab, "analytics");
    assert.equal(sc.requiresSnapshotRefresh, true);
    assert.equal(sc.jobs, undefined);
    assert.equal(sc.sessions, undefined);
    assert.equal(sc.workspaces, undefined);
    assert.equal(sc.analytics, undefined);
    assert.equal(JSON.stringify(consoleRes.result).includes("top-secret-user-prompt"), false);

    const appSnapshotRes = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 31,
      method: "tools/call",
      params: { name: "codex_panel_snapshot", arguments: { surface: "console", workspace_root: ws } }
    });
    assert.ok(Array.isArray(appSnapshotRes.result.structuredContent.workspaces));
    assert.equal(appSnapshotRes.result.structuredContent.jobs.some((j) => j.id === "job-brk-1"), true);

    await assert.rejects(
      Promise.race([
        CodexAppServerClient.connect(ws, { brokerEndpoint: "invalid://bad-endpoint" }),
        new Promise((_, reject) => setTimeout(() => reject(new Error("connect hung")), 2000))
      ]),
      /Unsupported broker endpoint/
    );
  });
});

test("inspectJobProcessOwnership prevents killing reused/unknown PIDs and brokerOnly fails closed without matching session", async () => {
  await withTempStateRoot(async (tmpDir) => {
    const ws = path.join(tmpDir, "repo-own");
    fs.mkdirSync(ws, { recursive: true });
    const startedMs = 1_700_000_000_000;
    const bgJob = { id: "task-abc-1", executionMode: "background", kind: "task", pidStartedAt: startedMs, createdAt: new Date(startedMs).toISOString() };

    assert.equal(
      inspectJobProcessOwnership(1234, bgJob, {
        readCommandLine: () => "node /p/scripts/codex-companion.mjs task-worker --cwd /p --job-id task-abc-1",
        readStartTimeMs: () => startedMs + 500
      }),
      "owned"
    );
    assert.equal(
      inspectJobProcessOwnership(1234, bgJob, {
        readCommandLine: () => "/usr/bin/vim unrelated.txt",
        readStartTimeMs: () => startedMs + 500
      }),
      "foreign"
    );
    assert.equal(
      inspectJobProcessOwnership(1234, bgJob, {
        readCommandLine: () => "node /p/scripts/codex-companion.mjs task-worker --cwd /p --job-id task-abc-1",
        readStartTimeMs: () => startedMs + 15_000
      }),
      "foreign"
    );
    assert.equal(
      inspectJobProcessOwnership(1234, bgJob, {
        readCommandLine: () => null,
        readStartTimeMs: () => startedMs
      }),
      "unknown"
    );

    const foreignJob = { id: "job-for-1", title: "Foreign", kind: "task", jobClass: "task", sessionId: "s1", workspaceRoot: ws, status: "running", pid: 717171 };
    upsertJob(ws, foreignJob);
    let foreignKills = 0;
    const foreignRes = await cancelJobAction("job-for-1", {
      sessionId: "s1",
      requireSession: true,
      isAlive: () => true,
      verifyProcess: () => "foreign",
      terminateProcess: () => {
        foreignKills += 1;
        return { attempted: true, delivered: true };
      }
    });
    assert.equal(foreignKills, 0);
    assert.equal(foreignRes.cancelled, true);

    const unkJob = { id: "job-unk-1", title: "Unknown", kind: "task", jobClass: "task", sessionId: "s1", workspaceRoot: ws, status: "running", pid: 727272 };
    upsertJob(ws, unkJob);
    let unkKills = 0;
    const unkRes = await cancelJobAction("job-unk-1", {
      sessionId: "s1",
      requireSession: true,
      isAlive: () => true,
      verifyProcess: () => "unknown",
      terminateProcess: () => {
        unkKills += 1;
        return { attempted: true, delivered: true };
      }
    });
    assert.equal(unkKills, 0);
    assert.equal(unkRes.cancelled, false);
    assert.equal(unkRes.failed, true);

    const prevEnvEndpoint = process.env.CODEX_COMPANION_APP_SERVER_ENDPOINT;
    delete process.env.CODEX_COMPANION_APP_SERVER_ENDPOINT;
    try {
      const noReg = await interruptAppServerTurn(ws, { threadId: "t1", turnId: "u1", brokerOnly: true });
      assert.equal(noReg.interrupted, false);
      assert.equal(noReg.brokerGone, false);

      const missingSock = `unix:${path.join(tmpDir, "missing-ext.sock")}`;
      const extMissing = await interruptAppServerTurn(ws, { threadId: "t1", turnId: "u1", brokerOnly: true, brokerEndpoint: missingSock });
      assert.equal(extMissing.interrupted, false);
      assert.equal(extMissing.brokerGone, false);

      const deadSock = `unix:${path.join(tmpDir, "dead-reg.sock")}`;
      saveBrokerSession(ws, { endpoint: deadSock, pid: 99999999 });
      const regDead = await interruptAppServerTurn(ws, { threadId: "t1", turnId: "u1", brokerOnly: true, brokerEndpoint: deadSock });
      assert.equal(regDead.interrupted, false);
      assert.equal(regDead.brokerGone, true);
    } finally {
      if (prevEnvEndpoint === undefined) {
        delete process.env.CODEX_COMPANION_APP_SERVER_ENDPOINT;
      } else {
        process.env.CODEX_COMPANION_APP_SERVER_ENDPOINT = prevEnvEndpoint;
      }
    }

    const extBrokerJob = {
      id: "job-ext-brk",
      title: "Ext",
      kind: "task",
      jobClass: "task",
      sessionId: "s1",
      workspaceRoot: ws,
      status: "running",
      transport: "broker",
      brokerEndpoint: "unix:/tmp/external-broker.sock",
      threadId: "t2",
      turnId: "u2",
      pid: 737373
    };
    upsertJob(ws, extBrokerJob);
    let capturedEndpoint = null;
    const extCancel = await cancelJobAction("job-ext-brk", {
      sessionId: "s1",
      requireSession: true,
      interruptTurn: async (_cwd, opts) => {
        capturedEndpoint = opts.brokerEndpoint;
        return { attempted: false, interrupted: false, brokerGone: false, transport: "broker" };
      },
      isAlive: () => true,
      verifyProcess: () => "owned"
    });
    assert.equal(capturedEndpoint, "unix:/tmp/external-broker.sock");
    assert.equal(extCancel.cancelled, false);
    assert.equal(extCancel.failed, true);
  });
});

test("monitor UI clears stale detail on session switch and ignores out-of-order init fallback snapshot", async () => {
  const html = fs.readFileSync(path.resolve("ui/monitor.html"), "utf8");
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];

  const makeEl = (id = "") => {
    const classes = new Set(id === "topbar-controls" || id === "console-tabs" || id === "tasks-tabs" || id === "quota-strip" || id === "notice" ? ["hidden"] : []);
    const listeners = new Map();
    const children = new Map();
    return {
      id,
      innerHTML: "",
      textContent: "",
      dataset: {},
      style: { setProperty() {}, removeProperty() {} },
      className: "",
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        contains: (c) => classes.has(c),
        toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : force ? classes.add(c) : classes.delete(c))
      },
      addEventListener: (type, fn) => {
        if (!listeners.has(type)) {
          listeners.set(type, []);
        }
        listeners.get(type).push(fn);
      },
      querySelector: (sel) => {
        if (!children.has(sel)) {
          children.set(sel, makeEl(sel));
        }
        return children.get(sel);
      },
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ height: 400 }),
      closest: () => null,
      _listeners: listeners
    };
  };

  const els = new Map();
  for (const id of ["brand-title", "auth-badge", "topbar-controls", "btn-refresh", "quota-strip", "console-tabs", "tasks-tabs", "notice", "main"]) {
    els.set(id, makeEl(id));
  }
  const posted = [];
  const winListeners = [];
  const timers = [];
  const docEl = { dataset: {}, lang: "en", clientWidth: 400, style: { setProperty() {}, removeProperty() {} } };
  const parentWin = { postMessage: (msg) => posted.push(msg) };
  const sandbox = {
    URLSearchParams,
    location: { search: "" },
    navigator: {},
    console,
    Date,
    Math,
    JSON,
    Set,
    Map,
    Promise,
    Error,
    Number,
    String,
    Boolean,
    Array,
    Object,
    RegExp,
    setTimeout: (fn, ms) => {
      const entry = { fn, ms, cleared: false };
      timers.push(entry);
      return entry;
    },
    clearTimeout: (entry) => {
      if (entry) {
        entry.cleared = true;
      }
    },
    document: {
      documentElement: docEl,
      body: makeEl("body"),
      activeElement: null,
      getElementById: (id) => els.get(id) ?? null,
      querySelectorAll: () => []
    },
    window: {
      parent: parentWin,
      addEventListener: (type, fn) => {
        if (type === "message") {
          winListeners.push(fn);
        }
      }
    }
  };
  sandbox.window.window = sandbox.window;
  vm.runInNewContext(script, sandbox);

  const deliver = (data) => {
    for (const fn of winListeners) {
      fn({ source: parentWin, origin: "null", data });
    }
  };

  deliver({ jsonrpc: "2.0", id: 1, result: { hostCapabilities: {}, hostContext: {} } });
  const initTimerEntry = timers.find((t) => !t.cleared && t.ms === 180);
  assert.ok(initTimerEntry);
  initTimerEntry.fn();
  const fallbackReq = posted.find((m) => m.method === "tools/call" && m.params?.name === "codex_panel_snapshot" && m.params?.arguments?.surface === "console");
  assert.ok(fallbackReq);

  const makeSnap = (surface, sid, jobs) => ({
    surface,
    sessionMode: surface === "tasks" ? "pinned" : "all",
    activeSessionId: sid,
    selectedWorkspace: "/tmp/ws",
    workspaces: [{ workspaceRoot: "/tmp/ws", name: "ws", config: {} }],
    jobs,
    sessions: [],
    analytics: { stopGate: { recentRuns: [] }, modelEffortMatrix: [] },
    pluginConfig: { language: "en", global: {}, workspace: {}, effective: {} },
    runtime: { auth: { mode: "api_key", loggedIn: true, label: "API Key" }, quota: { supported: false }, codexConfig: {}, models: [] },
    brokers: []
  });

  deliver({
    jsonrpc: "2.0",
    method: "ui/notifications/tool-result",
    params: {
      structuredContent: {
        ...makeSnap("tasks", "sess-a", [{ id: "job-a", title: "Job A", sessionId: "sess-a", status: "completed", workspaceRoot: "/tmp/ws", workspaceName: "ws" }]),
        initialDetail: {
          job: { id: "job-a", title: "Job A", sessionId: "sess-a", status: "completed", executionMode: "foreground", workspaceRoot: "/tmp/ws", workspaceName: "ws" },
          findings: [],
          rendered: "SECRET_OUTPUT_FROM_SESSION_A"
        }
      }
    }
  });
  assert.equal(els.get("tasks-tabs").classList.contains("hidden"), false);
  assert.ok(els.get("main").innerHTML.includes("SECRET_OUTPUT_FROM_SESSION_A"));

  deliver({ jsonrpc: "2.0", id: fallbackReq.id, result: { structuredContent: makeSnap("console", null, []) } });
  await new Promise((r) => setImmediate(r));
  assert.equal(els.get("tasks-tabs").classList.contains("hidden"), false);
  assert.equal(els.get("console-tabs").classList.contains("hidden"), true);

  deliver({
    jsonrpc: "2.0",
    method: "ui/notifications/tool-result",
    params: { structuredContent: makeSnap("tasks", "sess-b", []) }
  });
  assert.equal(els.get("main").innerHTML.includes("SECRET_OUTPUT_FROM_SESSION_A"), false);
  assert.equal(els.get("main").innerHTML.includes("Job A"), false);

  const noticeEl = els.get("notice");
  const mainClickHandlers = els.get("main")._listeners.get("click") || [];
  const clickSaveGlobal = async () => {
    const saveBtn = { dataset: { action: "save-global-config" } };
    const ev = { target: { closest: (sel) => (sel === "[data-action]" ? saveBtn : null) } };
    const pendingClicks = mainClickHandlers.map((fn) => fn(ev));
    const saveReq = posted.findLast((m) => m.method === "tools/call" && m.params?.name === "codex_panel_save_config");
    assert.ok(saveReq);
    deliver({ jsonrpc: "2.0", id: saveReq.id, result: { structuredContent: { snapshot: makeSnap("console", null, []) } } });
    await Promise.all(pendingClicks);
  };

  deliver({
    jsonrpc: "2.0",
    method: "ui/notifications/tool-result",
    params: { structuredContent: makeSnap("console", null, []) }
  });
  await clickSaveGlobal();
  assert.equal(noticeEl.classList.contains("hidden"), false);
  assert.ok(noticeEl.innerHTML.includes("data-dismiss-notice"));

  const autoHideTimer = timers.findLast((t) => !t.cleared && t.ms === 3500);
  assert.ok(autoHideTimer);
  for (const fn of noticeEl._listeners.get("mouseenter") || []) {
    fn();
  }
  assert.equal(autoHideTimer.cleared, true);
  for (const fn of noticeEl._listeners.get("mouseleave") || []) {
    fn();
  }
  const resumeTimer = timers.findLast((t) => !t.cleared && t.ms === 1500);
  assert.ok(resumeTimer);
  resumeTimer.fn();
  assert.equal(noticeEl.classList.contains("hidden"), true);

  await clickSaveGlobal();
  assert.equal(noticeEl.classList.contains("hidden"), false);
  for (const fn of noticeEl._listeners.get("click") || []) {
    fn({ target: { closest: (sel) => (sel === "[data-dismiss-notice]" ? {} : null) } });
  }
  assert.equal(noticeEl.classList.contains("hidden"), true);
});

test("analytics ledger retains pruned jobs beyond 50, aggregates by category/workspace/range, and excludes active duration", async () => {
  await withTempStateRoot(async (tmpDir) => {
    const wsA = path.join(tmpDir, "repo-alpha");
    const wsB = path.join(tmpDir, "repo-beta");
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });

    const nowMs = Date.UTC(2026, 11, 18, 12, 0, 0);
    const dayAgo = (days) => new Date(nowMs - days * 86_400_000).toISOString();

    for (let i = 0; i < 55; i += 1) {
      const ts = dayAgo(i < 5 ? 1 : 20);
      upsertJob(wsA, {
        id: `task-prune-${i}`,
        title: `Task ${i}`,
        kind: "task",
        jobClass: "task",
        executionMode: "foreground",
        workspaceRoot: wsA,
        status: "completed",
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
        durationMs: 10000,
        tokenUsage: { inputTokens: 800, cachedInputTokens: 400, outputTokens: 200, totalTokens: 1000 },
        startedAt: ts,
        completedAt: ts
      });
    }

    upsertJob(wsB, {
      id: "review-b-1",
      title: "Codex Review",
      kind: "review",
      jobClass: "review",
      executionMode: "background",
      workspaceRoot: wsB,
      status: "completed",
      model: "gpt-6.3-astra",
      reasoningEffort: "high",
      durationMs: 20000,
      findingsCount: 3,
      tokenUsage: { inputTokens: 3000, cachedInputTokens: 1500, outputTokens: 500, totalTokens: "3500" },
      startedAt: dayAgo(2),
      completedAt: dayAgo(2)
    });
    upsertJob(wsB, {
      id: "gate-b-1",
      title: "Codex Stop Review Gate",
      kind: "stop-gate",
      jobClass: "review",
      executionMode: "stop-gate",
      workspaceRoot: wsB,
      status: "completed",
      blocked: true,
      findingsCount: 2,
      durationMs: 30000,
      tokenUsage: { inputTokens: 4000, cachedInputTokens: 2000, outputTokens: 1000, totalTokens: 5000 },
      startedAt: dayAgo(0),
      completedAt: dayAgo(0)
    });

    assert.equal(listJobs(wsA).length, 50);
    assert.equal(fs.existsSync(resolveAnalyticsLedgerFile(wsA)), true);
    const allRecords = listAllAnalyticsRecords();
    assert.equal(allRecords.length, 57);

    const summary = buildAnalyticsSummary(
      [
        ...allRecords,
        {
          id: "task-active-ignored",
          kind: "task",
          jobClass: "task",
          workspaceRoot: wsA,
          status: "running",
          durationMs: 999999,
          startedAt: dayAgo(0)
        }
      ],
      { nowMs }
    );

    assert.equal(summary.totalJobs, 58);
    assert.equal(summary.activeJobs, 1);
    assert.equal(summary.totalTokens, 55 * 1000 + 3500 + 5000);
    assert.equal(summary.tokenTrackedJobs, 57);
    assert.equal(summary.byCategory.task.count, 56);
    assert.equal(summary.byCategory.task.totalTokens, 55000);
    assert.equal(summary.byCategory.task.avgTokens, 1000);
    assert.equal(summary.byCategory.task.avgDurationMs, 10000);
    assert.equal(summary.byCategory.review.count, 1);
    assert.equal(summary.byCategory.review.totalTokens, 3500);
    assert.equal(summary.byCategory["stop-gate"].count, 1);
    assert.equal(summary.byCategory["stop-gate"].blockRate, 100);
    assert.equal(summary.byWorkspace.length, 2);
    assert.equal(summary.byWorkspace[0].workspaceName, "repo-alpha");
    assert.equal(summary.byWorkspace[0].count, 56);
    assert.equal(summary.byWorkspace[1].workspaceName, "repo-beta");
    assert.equal(summary.byWorkspace[1].totalTokens, 8500);
    assert.equal(summary.ranges["7d"].totalJobs, 8);
    assert.equal(summary.ranges["30d"].totalJobs, 58);
    assert.equal(summary.daily.length, 84);
    assert.equal(summary.modelEffortMatrix.reduce((s, r) => s + r.totalTokens, 0), summary.totalTokens);

    const parsedFindings = parseNativeReviewFindings(
      "Summary line\n\n- [P1] Check PID ownership — scripts/lib/process.mjs:105-108\n  Avoid terminating reused PID.\n- [P2] Cache git root — scripts/lib/monitor-data.mjs:487\n  Deduplicate workspace paths.\n"
    );
    assert.equal(parsedFindings.length, 2);
    assert.equal(parsedFindings[0].severity, "high");
    assert.equal(parsedFindings[0].file, "scripts/lib/process.mjs");
    assert.equal(parsedFindings[0].line_start, 105);
    assert.equal(parsedFindings[0].line_end, 108);
    assert.equal(parsedFindings[1].severity, "medium");
    assert.equal(parsedFindings[1].line_start, 487);
  });
});

test("tasks surface skips quota probing without polluting console quota cache and hides quota strip", async () => {
  clearRuntimeCache();
  await withTempStateRoot(async (tmpDir) => {
    const ws = path.join(tmpDir, "repo-quota-scope");
    fs.mkdirSync(ws, { recursive: true });

    const rpcCalls = [];
    const connectClient = async () => ({
      transport: "direct",
      request: async (method) => {
        rpcCalls.push(method);
        if (method === "account/read") {
          return { account: { type: "chatgpt", planType: "team" }, requiresOpenaiAuth: true };
        }
        if (method === "config/read") {
          return { config: { model: "gpt-6.3-astra", model_reasoning_effort: "high" } };
        }
        if (method === "model/list") {
          return { data: [{ id: "gpt-6.3-astra", displayName: "GPT-6.3-Astra" }] };
        }
        if (method === "account/rateLimits/read") {
          return { rateLimits: { primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 1800000000 } } };
        }
        return {};
      },
      close: async () => {}
    });

    const liteFirst = await probeCodexRuntime(ws, {
      includeQuota: false,
      codexAvailability: { available: true, detail: "ok" },
      connectClient
    });
    assert.equal(liteFirst.auth.mode, "chatgpt");
    assert.equal(liteFirst.codexConfig.model, "gpt-6.3-astra");
    assert.equal(liteFirst.models.length, 1);
    assert.equal(liteFirst.quota, null);
    assert.equal(rpcCalls.includes("account/rateLimits/read"), false);

    // 不带配额的探测不得污染 console 的完整配额缓存。
    const fullAfterLite = await probeCodexRuntime(ws, {
      includeQuota: true,
      codexAvailability: { available: true, detail: "ok" },
      connectClient
    });
    assert.equal(fullAfterLite.quota?.supported, true);
    assert.equal(fullAfterLite.quota?.windows?.[0]?.remainingPercent, 80);
    assert.equal(rpcCalls.filter((m) => m === "account/rateLimits/read").length, 1);

    // 已有完整缓存时，tasks 再次调用可直接复用非配额字段且不再发起新 RPC。
    const callsBeforeReuse = rpcCalls.length;
    const liteReuse = await probeCodexRuntime(ws, {
      includeQuota: false,
      codexAvailability: { available: true, detail: "ok" },
      connectClient
    });
    assert.equal(rpcCalls.length, callsBeforeReuse);
    assert.equal(liteReuse.auth.mode, "chatgpt");
    assert.equal(liteReuse.quota, null);

    const seenIncludeQuota = [];
    const probeStub = async (_cwd, opts) => {
      seenIncludeQuota.push(opts.includeQuota);
      return opts.includeQuota ? fullAfterLite : liteReuse;
    };
    const tasksSnap = await buildMonitorSnapshot({ surface: "tasks", sessionId: "sess-q", cwd: ws, probeCodexRuntime: probeStub });
    const consoleSnap = await buildMonitorSnapshot({ surface: "console", cwd: ws, probeCodexRuntime: probeStub });
    assert.deepEqual(seenIncludeQuota, [false, true]);
    assert.equal(tasksSnap.runtime.quota, null);
    assert.equal(consoleSnap.runtime.quota?.supported, true);

    const html = fs.readFileSync(path.resolve("ui/monitor.html"), "utf8");
    const quotaBlockIdx = html.indexOf('const qEl = document.getElementById("quota-strip");');
    assert.ok(quotaBlockIdx !== -1);
    const quotaBlock = html.slice(quotaBlockIdx, quotaBlockIdx + 220);
    assert.ok(quotaBlock.includes("if (isTasks)"));
    assert.ok(quotaBlock.includes('qEl.classList.add("hidden")'));
  });
  clearRuntimeCache();
});

test("Windows process inspection disables shell, stop-gate excludes failed runs from approvals, and MCP snapshots use compact analytics", async () => {
  const seenOpts = [];
  const stubRun = (_cmd, _args, opts) => {
    seenOpts.push(opts);
    return { status: 0, stdout: "2026-12-18T10:00:00.000Z\n", stderr: "", error: null };
  };
  readProcessCommandLine(1234, { platform: "win32", runCommandImpl: stubRun });
  readProcessStartTimeMs(1234, { platform: "win32", runCommandImpl: stubRun });
  assert.deepEqual(seenOpts.map((o) => o?.shell), [false, false]);

  const summary = buildAnalyticsSummary([
    {
      id: "g-ok-block",
      kind: "stop-gate",
      jobClass: "review",
      executionMode: "stop-gate",
      status: "completed",
      blocked: true,
      tokenUsage: { inputTokens: 100, cachedInputTokens: 150, outputTokens: 20, totalTokens: 120 }
    },
    {
      id: "g-failed",
      kind: "stop-gate",
      jobClass: "review",
      executionMode: "stop-gate",
      status: "failed",
      blocked: false
    }
  ]);
  assert.equal(summary.stopGate.totalRuns, 1);
  assert.equal(summary.stopGate.blockedRuns, 1);
  assert.equal(summary.stopGate.approvedRuns, 0);
  assert.equal(summary.stopGate.blockRate, 100);
  assert.equal(summary.byCategory["stop-gate"].blockRate, 100);
  assert.equal(summary.cacheHitRate, 100);

  await withTempStateRoot(async (tmpDir) => {
    const ws = path.join(tmpDir, "repo-compact");
    fs.mkdirSync(ws, { recursive: true });
    upsertJob(ws, { id: "t-c1", title: "T", kind: "task", jobClass: "task", sessionId: "s-c1", workspaceRoot: ws, status: "completed" });

    const consoleSnapRes = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 40,
      method: "tools/call",
      params: { name: "codex_panel_snapshot", arguments: { surface: "console", workspace_root: ws } }
    });
    const cAnalytics = consoleSnapRes.result.structuredContent.analytics;
    assert.ok(Array.isArray(cAnalytics.records));
    assert.equal(cAnalytics.daily, undefined);
    assert.equal(cAnalytics.ranges, undefined);

    const tasksSnapRes = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 41,
      method: "tools/call",
      params: { name: "codex_panel_snapshot", arguments: { surface: "tasks", session_id: "s-c1", workspace_root: ws } }
    });
    assert.equal(tasksSnapRes.result.structuredContent.analytics, undefined);
  });
});

test("monitor UI rolls back failed stop-gate toggle, resets cancel confirm on failure, renders non-colliding 30d labels, and works in demo mode", async () => {
  const html = fs.readFileSync(path.resolve("ui/monitor.html"), "utf8");
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];

  const runUiVm = (search) => {
    const makeEl = (id = "") => {
      const classes = new Set(["topbar-controls", "console-tabs", "tasks-tabs", "quota-strip", "notice"].includes(id) ? ["hidden"] : []);
      const listeners = new Map();
      const children = new Map();
      const attrs = new Map();
      return {
        id,
        innerHTML: "",
        textContent: "",
        dataset: {},
        style: { setProperty() {}, removeProperty() {} },
        className: "",
        classList: {
          add: (c) => classes.add(c),
          remove: (c) => classes.delete(c),
          contains: (c) => classes.has(c),
          toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : force ? classes.add(c) : classes.delete(c))
        },
        getAttribute: (k) => attrs.get(k) ?? null,
        setAttribute: (k, v) => attrs.set(k, String(v)),
        addEventListener: (type, fn) => {
          if (!listeners.has(type)) {
            listeners.set(type, []);
          }
          listeners.get(type).push(fn);
        },
        querySelector: (sel) => {
          if (!children.has(sel)) {
            children.set(sel, makeEl(sel));
          }
          return children.get(sel);
        },
        querySelectorAll: () => [],
        getBoundingClientRect: () => ({ height: 400 }),
        closest: () => null,
        _listeners: listeners
      };
    };
    const els = new Map();
    for (const id of ["brand-title", "auth-badge", "topbar-controls", "btn-refresh", "quota-strip", "console-tabs", "tasks-tabs", "notice", "main"]) {
      els.set(id, makeEl(id));
    }
    const posted = [];
    const winListeners = [];
    const parentWin = { postMessage: (msg) => posted.push(msg) };
    const sandbox = {
      URLSearchParams,
      location: { search },
      navigator: {},
      console,
      Date,
      Math,
      JSON,
      Set,
      Map,
      Promise,
      Error,
      Number,
      String,
      Boolean,
      Array,
      Object,
      RegExp,
      setTimeout: () => ({ cleared: false }),
      clearTimeout: () => {},
      document: {
        documentElement: { dataset: {}, lang: "en", clientWidth: 700, style: { setProperty() {}, removeProperty() {} } },
        body: makeEl("body"),
        activeElement: null,
        getElementById: (id) => els.get(id) ?? null,
        querySelectorAll: () => []
      },
      window: {
        parent: parentWin,
        addEventListener: (type, fn) => {
          if (type === "message") {
            winListeners.push(fn);
          }
        }
      }
    };
    sandbox.window.window = sandbox.window;
    vm.runInNewContext(script, sandbox);
    const deliver = (data) => {
      for (const fn of winListeners) {
        fn({ source: parentWin, origin: "null", data });
      }
    };
    return { els, posted, deliver, makeEl };
  };

  // 1. Demo Console: 30d X 轴标签不撞车，且点击 Refresh 不清空面板。
  const demoConsole = runUiVm("?demo=1&surface=console");
  for (const fn of demoConsole.els.get("console-tabs")._listeners.get("click") || []) {
    fn({ target: { closest: () => ({ dataset: { tab: "analytics" } }) } });
  }
  const analyticsHtml = demoConsole.els.get("main").innerHTML;
  assert.ok(analyticsHtml.includes("combo-xlabels"));
  assert.ok(analyticsHtml.includes("table-wrap"));
  const tickLefts = [...analyticsHtml.matchAll(/class="combo-xlabel[^"]*" style="left:([\d.]+)%"/g)].map((m) => Number(m[1]));
  assert.ok(tickLefts.length >= 2 && tickLefts.length <= 7);
  for (let i = 1; i < tickLefts.length; i += 1) {
    assert.ok(tickLefts[i] - tickLefts[i - 1] >= 10, `ticks too close: ${tickLefts.join(",")}`);
  }
  for (const fn of demoConsole.els.get("btn-refresh")._listeners.get("click") || []) {
    await fn();
  }
  assert.ok(demoConsole.els.get("main").innerHTML.includes("combo-xlabels"));

  // 2. Demo Tasks: 点击任务行可以正常打开详情。
  const demoTasks = runUiVm("?demo=1&surface=tasks");
  for (const fn of demoTasks.els.get("main")._listeners.get("click") || []) {
    await fn({ target: { closest: (sel) => (sel === "[data-open-job]" ? { dataset: { openJob: "gate-demo-2" } } : null) } });
  }
  assert.ok(demoTasks.els.get("main").innerHTML.includes("Concurrent write race"));

  // 3. 真实协议：Stop Gate 保存失败回滚 aria-checked，取消任务失败复位确认态。
  const live = runUiVm("");
  const runningJob = { id: "job-live-1", title: "Live Job", sessionId: "sess-1", status: "running", alive: true, executionMode: "background", workspaceRoot: "/tmp/ws", workspaceName: "ws" };
  const snap = {
    surface: "tasks",
    sessionMode: "pinned",
    activeSessionId: "sess-1",
    selectedWorkspace: "/tmp/ws",
    workspaces: [{ workspaceRoot: "/tmp/ws", name: "ws", config: { stopReviewGate: false } }],
    jobs: [runningJob],
    sessions: [],
    pluginConfig: { language: "en", global: {}, workspace: { stopReviewGate: false }, effective: {} },
    runtime: { auth: { mode: "api_key", loggedIn: true, label: "API Key" }, quota: null, codexConfig: {}, models: [] },
    brokers: []
  };
  live.deliver({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: { ...snap, initialDetail: { job: runningJob, findings: [], rendered: "", logText: "log" } } } });

  const mainClicks = live.els.get("main")._listeners.get("click") || [];
  const toggleBtn = live.makeEl("toggle-stop-gate");
  toggleBtn.setAttribute("aria-checked", "false");
  const toggleDone = Promise.all(mainClicks.map((fn) => fn({ target: { closest: (sel) => (sel === "#toggle-stop-gate" ? toggleBtn : null) } })));
  assert.equal(toggleBtn.getAttribute("aria-checked"), "true");
  const saveReq = live.posted.findLast((m) => m.params?.name === "codex_panel_save_config");
  live.deliver({ jsonrpc: "2.0", id: saveReq.id, result: { isError: true, content: [{ type: "text", text: "save failed" }] } });
  await toggleDone;
  assert.equal(toggleBtn.getAttribute("aria-checked"), "false");

  const cancelBtn = { dataset: { action: "cancel-job", jobId: "job-live-1" } };
  await Promise.all(mainClicks.map((fn) => fn({ target: { closest: (sel) => (sel === "[data-action]" ? cancelBtn : null) } })));
  assert.ok(live.els.get("main").innerHTML.includes("Click Again to Confirm"));
  const cancelDone = Promise.all(mainClicks.map((fn) => fn({ target: { closest: (sel) => (sel === "[data-action]" ? cancelBtn : null) } })));
  assert.ok(live.els.get("main").innerHTML.includes("btn-spinner"));
  assert.ok(live.els.get("main").innerHTML.includes("Cancelling…"));
  assert.ok(live.els.get("main").innerHTML.includes('disabled aria-busy="true"'));
  const postedCountDuringCancel = live.posted.length;
  await Promise.all(mainClicks.map((fn) => fn({ target: { closest: (sel) => (sel === "[data-action]" ? cancelBtn : null) } })));
  assert.equal(live.posted.length, postedCountDuringCancel);
  const cancelReq = live.posted.findLast((m) => m.params?.name === "codex_panel_cancel_job");
  live.deliver({ jsonrpc: "2.0", id: cancelReq.id, result: { isError: true, content: [{ type: "text", text: "broker busy" }], structuredContent: { snapshot: snap, action: { failed: true, message: "broker busy" } } } });
  await new Promise((r) => setImmediate(r));
  const detailReq = live.posted.findLast((m) => m.params?.name === "codex_panel_job_detail");
  if (detailReq) {
    live.deliver({ jsonrpc: "2.0", id: detailReq.id, result: { structuredContent: { job: runningJob, findings: [], rendered: "", logText: "log" } } });
  }
  await cancelDone;
  assert.equal(live.els.get("main").innerHTML.includes("Click Again to Confirm"), false);
  assert.equal(live.els.get("main").innerHTML.includes("Cancelling…"), false);
});

test("Stop review gate hook records running and failed telemetry when Codex review throws or fails", async () => {
  await withTempStateRoot(async (tmpDir) => {
    const ws = path.join(tmpDir, "repo-gate-fail");
    fs.mkdirSync(ws, { recursive: true });
    const started = [];
    const recorded = [];
    const res = await evaluateStopReviewGateHook(
      { cwd: ws, conversationId: "conv-gate-1", transcriptPath: "/tmp/t.jsonl", terminationReason: "NO_TOOL_CALL" },
      {
        getConfig: () => ({ stopReviewGate: true }),
        resolveEffectivePluginConfig: () => ({ model: "gpt-6.3-astra", reasoningEffort: "high" }),
        listJobs: () => [],
        ensureGitRepository: () => ws,
        getWorkingTreeState: () => ({ isDirty: true }),
        inspectCurrentTurnTranscript: () => ({ available: true, hasWorkspaceEdits: true, endedWithManualReview: false, editedPaths: [ws] }),
        computeWorkingTreeFingerprint: () => "fp-1",
        loadConversationStopGateState: () => ({}),
        saveConversationStopGateState: () => {},
        getCodexAvailability: () => ({ available: true }),
        collectReviewContext: () => ({ target: { label: "working tree diff" }, collectionGuidance: "", content: "diff" }),
        runAppServerTurn: async () => {
          throw new Error("simulated timeout");
        },
        startStopGateJob: (entry) => {
          started.push(entry);
          return { jobId: "gate-live-1", onProgress: () => {} };
        },
        recordStopGateJob: (entry) => recorded.push(entry)
      }
    );
    assert.equal(res.decision, "allow");
    assert.equal(started.length, 1);
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].jobId, "gate-live-1");
    assert.equal(recorded[0].status, "failed");
    assert.equal(recorded[0].blocked, false);
    assert.match(recorded[0].errorMessage, /simulated timeout/);
  });
});

test("cancel race persists turn metadata, stopped broker avoids zombie job, quota errors skip cache, cross-repo codex_tasks opens job, and stale duration freezes", async () => {
  await withTempStateRoot(async (tmpDir) => {
    const wsA = path.join(tmpDir, "repo-race-a");
    const wsB = path.join(tmpDir, "repo-race-b");
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });

    // H1: cancelRequestedAt 已存在时，progress updater 仍持久化 threadId/turnId/transport/brokerPid 且不回退 phase。
    upsertJob(wsA, {
      id: "job-race-1",
      title: "Race Job",
      kind: "task",
      jobClass: "task",
      sessionId: "sess-race",
      workspaceRoot: wsA,
      status: "running",
      phase: "starting",
      pid: 99999999,
      cancelRequestedAt: new Date().toISOString()
    });
    const updater = createJobProgressUpdater(wsA, "job-race-1");
    updater({ phase: "editing", threadId: "th-race", turnId: "tu-race", transport: "broker", brokerEndpoint: "unix:/tmp/race.sock", brokerPid: 88888888 });
    const afterRace = listJobs(wsA).find((j) => j.id === "job-race-1");
    assert.equal(afterRace.phase, "starting");
    assert.equal(afterRace.threadId, "th-race");
    assert.equal(afterRace.turnId, "tu-race");
    assert.equal(afterRace.transport, "broker");
    assert.equal(afterRace.brokerPid, 88888888);

    // H2: broker.json 已被 stop-broker 删除时，凭借已退出 brokerPid + 不存在的 unix socket 可判定 brokerGone = true。
    const deadSock = `unix:${path.join(tmpDir, "stopped-broker.sock")}`;
    const goneRes = await interruptAppServerTurn(wsA, {
      threadId: "th-race",
      turnId: "tu-race",
      brokerOnly: true,
      brokerEndpoint: deadSock,
      brokerPid: 99999999
    });
    assert.equal(goneRes.interrupted, false);
    assert.equal(goneRes.brokerGone, true);

    // H3: quota.error 不缓存，且 broker 断连时降级直连重试。
    clearRuntimeCache();
    let quotaErrCalls = 0;
    const quotaFailConnect = async () => ({
      transport: "direct",
      request: async (method) => {
        if (method === "account/read") {
          return { account: { type: "chatgpt", planType: "team" }, requiresOpenaiAuth: true };
        }
        if (method === "account/rateLimits/read") {
          quotaErrCalls += 1;
          throw new Error("temporary quota error");
        }
        return { config: {}, data: [] };
      },
      close: async () => {}
    });
    const q1 = await probeCodexRuntime(wsA, { codexAvailability: { available: true, detail: "ok" }, connectClient: quotaFailConnect });
    const q2 = await probeCodexRuntime(wsA, { codexAvailability: { available: true, detail: "ok" }, connectClient: quotaFailConnect });
    assert.equal(q1.quota?.error, "temporary quota error");
    assert.equal(q2.quota?.error, "temporary quota error");
    assert.equal(quotaErrCalls, 2);
    clearRuntimeCache();

    // M3: 跨仓库后台任务传入主仓 workspace_root + 同会话 job_id 时，codex_tasks 正常返回详情。
    const startedIso = new Date(Date.now() - 3600_000).toISOString();
    const updatedIso = new Date(Date.now() - 3590_000).toISOString();
    upsertJob(wsB, {
      id: "job-cross-b",
      title: "Cross Repo Task",
      kind: "task",
      jobClass: "task",
      sessionId: "sess-cross",
      workspaceRoot: wsB,
      status: "running",
      pid: 99999999,
      startedAt: startedIso,
      updatedAt: updatedIso
    });
    const crossRes = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 50,
      method: "tools/call",
      params: { name: "codex_tasks", arguments: { session_id: "sess-cross", workspace_root: wsA, job_id: "job-cross-b" } }
    });
    assert.equal(crossRes.result?.isError, undefined);
    assert.equal(crossRes.result.structuredContent.initialDetail?.job?.id, "job-cross-b");
    // M4: 已死进程映射为 failed 后，durationMs 冻结在 updatedAt - startedAt (~10s) 而非 1h。
    const staleDur = crossRes.result.structuredContent.initialDetail.job.durationMs;
    assert.equal(crossRes.result.structuredContent.initialDetail.job.status, "failed");
    assert.ok(staleDur >= 9000 && staleDur <= 11000, `unexpected stale duration: ${staleDur}`);

    // L1: parseNativeReviewFindings 兼容反引号路径与含破折号标题。
    const backtickFindings = parseNativeReviewFindings("- [P1] Handle edge case — fallback — `scripts/lib/codex.mjs:10-20`\n  Detail line.");
    assert.equal(backtickFindings.length, 1);
    assert.equal(backtickFindings[0].title, "Handle edge case — fallback");
    assert.equal(backtickFindings[0].file, "scripts/lib/codex.mjs");
    assert.equal(backtickFindings[0].line_start, 10);
    assert.equal(backtickFindings[0].line_end, 20);
  });
});

test("cold-start fast path defers blocking runtime probe and UI auto-hydrates pending runtime", async () => {
  clearRuntimeCache();
  await withTempStateRoot(async (tmpDir) => {
    const ws = path.join(tmpDir, "repo-fast");
    fs.mkdirSync(path.join(ws, ".git"), { recursive: true });
    const nested = path.join(ws, "packages", "app");
    fs.mkdirSync(nested, { recursive: true });

    let connectCount = 0;
    const deferred = await probeCodexRuntime(ws, {
      allowStaleRuntime: true,
      connectClient: async () => {
        connectCount += 1;
        throw new Error("should not connect during deferred stale probe");
      }
    });
    assert.equal(connectCount, 0);
    assert.equal(deferred.pending, true);
    assert.equal(deferred.auth.mode, "unknown");

    const tasksRes = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 60,
      method: "tools/call",
      params: { name: "codex_tasks", arguments: { session_id: "sess-fast", workspace_root: nested } }
    });
    assert.equal(tasksRes.result?.isError, undefined);
    assert.equal(tasksRes.result.structuredContent.selectedWorkspace, ws);
    assert.equal(tasksRes.result.structuredContent.runtime?.pending, true);

    const html = fs.readFileSync(path.resolve("ui/monitor.html"), "utf8");
    const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
    const makeEl = (id = "") => {
      const classes = new Set(["topbar-controls", "console-tabs", "tasks-tabs", "quota-strip", "notice"].includes(id) ? ["hidden"] : []);
      const listeners = new Map();
      const children = new Map();
      return {
        id,
        innerHTML: "",
        textContent: "",
        dataset: {},
        style: { setProperty() {}, removeProperty() {} },
        className: "",
        classList: {
          add: (c) => classes.add(c),
          remove: (c) => classes.delete(c),
          contains: (c) => classes.has(c),
          toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : force ? classes.add(c) : classes.delete(c))
        },
        addEventListener: (type, fn) => {
          if (!listeners.has(type)) {
            listeners.set(type, []);
          }
          listeners.get(type).push(fn);
        },
        querySelector: (sel) => {
          if (!children.has(sel)) {
            children.set(sel, makeEl(sel));
          }
          return children.get(sel);
        },
        querySelectorAll: () => [],
        getBoundingClientRect: () => ({ height: 400 }),
        closest: () => null
      };
    };
    const els = new Map();
    for (const id of ["brand-title", "auth-badge", "topbar-controls", "btn-refresh", "quota-strip", "console-tabs", "tasks-tabs", "notice", "main"]) {
      els.set(id, makeEl(id));
    }
    const posted = [];
    const winListeners = [];
    const parentWin = { postMessage: (msg) => posted.push(msg) };
    const sandbox = {
      URLSearchParams,
      location: { search: "" },
      navigator: {},
      console,
      Date,
      Math,
      JSON,
      Set,
      Map,
      Promise,
      Error,
      Number,
      String,
      Boolean,
      Array,
      Object,
      RegExp,
      setTimeout: () => ({ cleared: false }),
      clearTimeout: () => {},
      document: {
        documentElement: { dataset: {}, lang: "en", clientWidth: 600, style: { setProperty() {}, removeProperty() {} } },
        body: makeEl("body"),
        activeElement: null,
        getElementById: (id) => els.get(id) ?? null,
        querySelectorAll: () => []
      },
      window: {
        parent: parentWin,
        addEventListener: (type, fn) => {
          if (type === "message") {
            winListeners.push(fn);
          }
        }
      }
    };
    sandbox.window.window = sandbox.window;
    vm.runInNewContext(script, sandbox);
    const deliver = (data) => {
      for (const fn of winListeners) {
        fn({ source: parentWin, origin: "null", data });
      }
    };

    // 1. tasks 首屏收到 runtime.pending === true 时，徽章为中性态并自动触发静默补刷。
    deliver({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent: tasksRes.result.structuredContent }
    });
    assert.equal(els.get("auth-badge").textContent, "Checking…");
    assert.equal(els.get("auth-badge").className, "badge");
    const hydrateReq = posted.findLast((m) => m.method === "tools/call" && m.params?.name === "codex_panel_snapshot");
    assert.equal(hydrateReq?.params?.arguments?.surface, "tasks");
    assert.equal(hydrateReq?.params?.arguments?.allow_stale_runtime, undefined);

    // 2. console 收到 requiresSnapshotRefresh 后，首屏使用快路径（allow_stale_runtime: true + include_brokers: false）。
    deliver({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          surface: "console",
          initialTab: "config",
          selectedWorkspace: ws,
          language: "en",
          requiresSnapshotRefresh: true
        }
      }
    });
    const consoleFastReq = posted.findLast((m) => m.method === "tools/call" && m.params?.name === "codex_panel_snapshot");
    assert.equal(consoleFastReq?.params?.arguments?.surface, "console");
    assert.equal(consoleFastReq?.params?.arguments?.allow_stale_runtime, true);
    assert.equal(consoleFastReq?.params?.arguments?.include_brokers, false);
  });
  clearRuntimeCache();
});

test("monitor UI localizes system job metadata in zh, renders kind badges, and maps verifying phase", async () => {
  const html = fs.readFileSync(path.resolve("ui/monitor.html"), "utf8");
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, "monitor.html should include inline script");
  const script = scriptMatch[1];

  const makeEl = (tag) => {
    const children = new Map();
    const listeners = new Map();
    return {
      tag,
      innerHTML: "",
      textContent: "",
      className: "",
      value: "",
      disabled: false,
      dataset: {},
      classList: { toggle() {}, add() {}, remove() {} },
      setAttribute() {},
      addEventListener: (type, fn) => {
        if (!listeners.has(type)) {
          listeners.set(type, []);
        }
        listeners.get(type).push(fn);
      },
      querySelector: (sel) => {
        if (!children.has(sel)) {
          children.set(sel, makeEl(sel));
        }
        return children.get(sel);
      },
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ height: 400 }),
      closest: () => null
    };
  };

  const els = new Map();
  for (const id of ["brand-title", "auth-badge", "topbar-controls", "btn-refresh", "quota-strip", "console-tabs", "tasks-tabs", "notice", "main"]) {
    els.set(id, makeEl(id));
  }
  const winListeners = [];
  const parentWin = { postMessage() {} };
  const sandbox = {
    URLSearchParams,
    location: { search: "" },
    navigator: {},
    console,
    Date,
    Math,
    JSON,
    Set,
    Map,
    Promise,
    Error,
    Number,
    String,
    Boolean,
    Array,
    Object,
    RegExp,
    setTimeout: () => ({ cleared: false }),
    clearTimeout: () => {},
    document: {
      documentElement: { dataset: {}, lang: "en", clientWidth: 600, style: { setProperty() {}, removeProperty() {} } },
      body: makeEl("body"),
      activeElement: null,
      getElementById: (id) => els.get(id) ?? null,
      querySelectorAll: () => []
    },
    window: {
      parent: parentWin,
      addEventListener: (type, fn) => {
        if (type === "message") {
          winListeners.push(fn);
        }
      }
    }
  };
  sandbox.window.window = sandbox.window;
  vm.runInNewContext(script, sandbox);

  const deliver = (data) => {
    for (const fn of winListeners) {
      fn({ source: parentWin, origin: "null", data });
    }
  };

  const sampleJobs = [
    {
      id: "review-1",
      sessionId: "sess-zh",
      workspaceRoot: "/tmp/demo",
      workspaceName: "demo",
      title: "Codex Review",
      kind: "review",
      jobClass: "review",
      executionMode: "foreground",
      status: "running",
      phase: "starting",
      summary: "Review working tree diff",
      progressPreview: ["Turn started (turn-abc)."],
      durationMs: 2000,
      updatedAt: new Date().toISOString()
    },
    {
      id: "adv-2",
      sessionId: "sess-zh",
      workspaceRoot: "/tmp/demo",
      workspaceName: "demo",
      title: "Codex Adversarial Review",
      kind: "adversarial-review",
      jobClass: "review",
      executionMode: "foreground",
      status: "cancelled",
      phase: "cancelled",
      summary: "Adversarial Review branch diff against main",
      errorMessage: "Cancelled by user.",
      durationMs: 5000,
      updatedAt: new Date().toISOString()
    },
    {
      id: "adv-branch-4",
      sessionId: "sess-zh",
      workspaceRoot: "/tmp/demo",
      workspaceName: "demo",
      title: "Codex Adversarial Review",
      kind: "adversarial-review",
      jobClass: "review",
      executionMode: "background",
      status: "completed",
      phase: "done",
      summary: "Adversarial Review branch diff against main",
      durationMs: 6000,
      updatedAt: new Date().toISOString()
    },
    {
      id: "task-3",
      sessionId: "sess-zh",
      workspaceRoot: "/tmp/demo",
      workspaceName: "demo",
      title: "Codex Task",
      kind: "task",
      jobClass: "task",
      executionMode: "background",
      status: "running",
      phase: "verifying",
      summary: "Fix login timeout bug",
      progressPreview: ["Running command: npm test"],
      durationMs: 8000,
      updatedAt: new Date().toISOString()
    }
  ];

  // 1. 中文模式：校验类型徽章、标题/摘要/取消原因/进度预览汉化、verifying 阶段与自定义摘要保留。
  deliver({
    jsonrpc: "2.0",
    method: "ui/notifications/tool-result",
    params: {
      structuredContent: {
        surface: "tasks",
        pluginConfig: { language: "zh" },
        activeSessionId: "sess-zh",
        selectedWorkspace: "/tmp/demo",
        workspaces: [{ name: "demo", workspaceRoot: "/tmp/demo", config: {} }],
        jobs: sampleJobs,
        runtime: { auth: { mode: "chatgpt", loggedIn: true, label: "ChatGPT" }, quota: { supported: false } }
      }
    }
  });
  const zhHtml = els.get("main").innerHTML;
  assert.match(zhHtml, /Codex 审查/);
  assert.match(zhHtml, /badge kind-review">审查<\/span>/);
  assert.match(zhHtml, /审查工作区未提交改动/);
  assert.match(zhHtml, /回合已开始（turn-abc）/);
  assert.match(zhHtml, /Codex 对抗审查/);
  assert.match(zhHtml, /badge kind-review">对抗审查<\/span>/);
  assert.match(zhHtml, /已由用户取消。/);
  assert.match(zhHtml, /对抗审查相对 main 分支的改动/);
  assert.match(zhHtml, /Codex 委托任务/);
  assert.match(zhHtml, /badge kind-task">委托<\/span>/);
  assert.match(zhHtml, /badge info">验证中<\/span>/);
  assert.match(zhHtml, /Fix login timeout bug/);
  assert.match(zhHtml, /执行命令：npm test/);

  // 2. 英文模式：保持英文标题、英文摘要、英文类型徽章与 Verifying 阶段。
  deliver({
    jsonrpc: "2.0",
    method: "ui/notifications/tool-result",
    params: {
      structuredContent: {
        surface: "tasks",
        pluginConfig: { language: "en" },
        activeSessionId: "sess-zh",
        selectedWorkspace: "/tmp/demo",
        workspaces: [{ name: "demo", workspaceRoot: "/tmp/demo", config: {} }],
        jobs: sampleJobs,
        runtime: { auth: { mode: "chatgpt", loggedIn: true, label: "ChatGPT" }, quota: { supported: false } }
      }
    }
  });
  const enHtml = els.get("main").innerHTML;
  assert.match(enHtml, /Codex Review/);
  assert.match(enHtml, /badge kind-review">Review<\/span>/);
  assert.match(enHtml, /badge kind-review">Adversarial Review<\/span>/);
  assert.match(enHtml, /badge kind-task">Rescue<\/span>/);
  assert.match(enHtml, /badge info">Verifying<\/span>/);
  assert.match(enHtml, /Review working tree diff/);
  assert.match(enHtml, /Cancelled by user\./);
  assert.match(enHtml, /Turn started \(turn-abc\)\./);
});
