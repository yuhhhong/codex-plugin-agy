#!/usr/bin/env node
// 零依赖 Node.js stdio MCP Server，为 Antigravity 提供 Codex Monitor 可视化 MCP App 面板。

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import {
  buildMonitorSnapshot,
  cancelJobAction,
  getJobDetail,
  savePluginConfigAction,
  stopBrokerAction
} from "./lib/monitor-data.mjs";
import { probeCodexRuntime } from "./lib/codex-runtime.mjs";
import { startHostLauncher } from "./lib/host-launcher.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const PLUGIN_MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "plugin.json"), "utf8"));
export const PLUGIN_DISPLAY_NAME = PLUGIN_MANIFEST.displayName ?? PLUGIN_MANIFEST.name ?? "Codex Plugin Agy";
const SERVER_NAME = "codex-plugin-agy-monitor";
const SERVER_VERSION = PLUGIN_MANIFEST.version ?? "1.2.0";
export const MONITOR_URI = "ui://codex-plugin-agy/monitor.html";
export const MONITOR_MIME = "text/html;profile=mcp-app";
const DEFAULT_PROTOCOL_VERSION = "2025-11-25";

export const MCP_TOOLS = [
  {
    name: "codex_console",
    title: PLUGIN_DISPLAY_NAME,
    description:
      `Open the ${PLUGIN_DISPLAY_NAME} global view (left sidebar) to configure plugin settings & language, inspect analytics and Stop Review Gate metrics, and check auth/quota/API mode and shared brokers.`,
    _meta: {
      ui: {
        resourceUri: MONITOR_URI,
        visibility: ["model", "app"]
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "global", title: PLUGIN_DISPLAY_NAME }
        ]
      }
    },
    inputSchema: {
      type: "object",
      properties: {
        tab: { type: "string", enum: ["config", "analytics", "runtime"] },
        workspace_root: { type: "string" },
        refresh_runtime: { type: "boolean", default: false }
      }
    }
  },
  {
    name: "codex_tasks",
    title: PLUGIN_DISPLAY_NAME,
    description:
      `Open or refresh the ${PLUGIN_DISPLAY_NAME} side pane (Side Pane → Plugins → ${PLUGIN_DISPLAY_NAME}) for the current conversation to watch live foreground/background/gate jobs, inspect logs, manage workspace overrides, and send review findings back to chat. Pass session_id (Conversation ID) when launching a Codex job so the side pane auto-opens scoped to this conversation.`,
    _meta: {
      ui: {
        resourceUri: MONITOR_URI,
        visibility: ["model", "app"]
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: PLUGIN_DISPLAY_NAME }
        ]
      }
    },
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Conversation ID to scope the task list to the current session." },
        workspace_root: { type: "string" },
        job_id: { type: "string" },
        refresh_runtime: { type: "boolean", default: false }
      }
    }
  },
  {
    name: "codex_panel_snapshot",
    title: "Refresh Monitor Snapshot",
    description: `App-only snapshot refresh for ${PLUGIN_DISPLAY_NAME} global and side pane views.`,
    _meta: { ui: { visibility: ["app"] } },
    inputSchema: {
      type: "object",
      properties: {
        surface: { type: "string", enum: ["console", "tasks"], default: "console" },
        session_id: { type: "string" },
        workspace_root: { type: "string" },
        filter_workspace: { type: "boolean", default: false },
        refresh_runtime: { type: "boolean", default: false },
        allow_stale_runtime: { type: "boolean", default: false },
        include_brokers: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 120 }
      }
    }
  },
  {
    name: "codex_panel_job_detail",
    title: "Read Job Detail",
    description: "App-only detailed view for a single Codex job including structured findings and logs.",
    _meta: { ui: { visibility: ["app"] } },
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string" },
        surface: { type: "string", enum: ["console", "tasks"], default: "tasks" },
        session_id: { type: "string" },
        workspace_root: { type: "string" }
      },
      required: ["job_id"]
    }
  },
  {
    name: "codex_panel_save_config",
    title: "Save Plugin Config",
    description: "App-only action to update global or per-workspace plugin settings.",
    _meta: { ui: { visibility: ["app"] } },
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["global", "workspace"] },
        surface: { type: "string", enum: ["console", "tasks"], default: "console" },
        session_id: { type: "string" },
        workspace_root: { type: "string" },
        language: { type: "string", enum: ["en", "zh"] },
        stop_review_gate: { type: "boolean" },
        default_model: { type: ["string", "null"] },
        default_reasoning_effort: { type: ["string", "null"] }
      },
      required: ["scope"]
    }
  },
  {
    name: "codex_panel_cancel_job",
    title: "Cancel Running Job",
    description: "App-only action to cancel an active Codex job.",
    _meta: { ui: { visibility: ["app"] } },
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string" },
        surface: { type: "string", enum: ["console", "tasks"], default: "tasks" },
        session_id: { type: "string" },
        workspace_root: { type: "string" }
      },
      required: ["job_id"]
    }
  },
  {
    name: "codex_panel_stop_broker",
    title: "Stop Shared Broker",
    description: "App-only action to stop a workspace's shared codex app-server broker.",
    _meta: { ui: { visibility: ["app"] } },
    inputSchema: {
      type: "object",
      properties: {
        workspace_root: { type: "string" }
      },
      required: ["workspace_root"]
    }
  }
];

const MONITOR_HTML_CACHE = { htmlPath: null, mtimeMs: -1, size: -1, text: null };

function readMonitorHtml() {
  const overridePath = process.env.CODEX_MONITOR_HTML;
  const htmlPath = overridePath ? path.resolve(overridePath) : path.join(ROOT_DIR, "ui", "monitor.html");
  let stat;
  try {
    stat = fs.statSync(htmlPath);
  } catch {
    throw new Error(`Monitor UI file not found: ${htmlPath}`);
  }
  if (
    MONITOR_HTML_CACHE.htmlPath === htmlPath &&
    MONITOR_HTML_CACHE.mtimeMs === stat.mtimeMs &&
    MONITOR_HTML_CACHE.size === stat.size &&
    typeof MONITOR_HTML_CACHE.text === "string"
  ) {
    return MONITOR_HTML_CACHE.text;
  }
  const text = fs.readFileSync(htmlPath, "utf8");
  MONITOR_HTML_CACHE.htmlPath = htmlPath;
  MONITOR_HTML_CACHE.mtimeMs = stat.mtimeMs;
  MONITOR_HTML_CACHE.size = stat.size;
  MONITOR_HTML_CACHE.text = text;
  return text;
}

function extractMetaSessionId(meta) {
  if (!meta || typeof meta !== "object") {
    return null;
  }
  const direct =
    meta["antigravity.google/conversation_id"] ??
    meta.conversationId ??
    meta.conversation_id ??
    meta.sessionId ??
    meta.trajectoryId;
  if (typeof direct === "string" && direct.trim()) {
    return direct.trim();
  }
  const agy = meta["com.google.antigravity/context"] ?? meta["com.google.antigravity/session"];
  const nested = agy?.conversationId ?? agy?.conversation_id ?? agy?.sessionId;
  return typeof nested === "string" && nested.trim() ? nested.trim() : null;
}

function summarizeSnapshotForModel(snapshot, surface) {
  const authLabel = snapshot.runtime?.auth?.label ?? "unknown";
  const gateEnabled = snapshot.pluginConfig?.effective?.stopReviewGate ? "enabled" : "disabled";
  if (surface === "tasks") {
    const active = (snapshot.jobs ?? []).filter((j) => j.status === "running" || j.status === "queued").length;
    const total = snapshot.jobs?.length ?? 0;
    const scope = snapshot.activeSessionId ? `session ${snapshot.activeSessionId.slice(0, 8)}` : "no active session";
    return `${PLUGIN_DISPLAY_NAME} side pane opened (${scope}: ${active} active / ${total} jobs).`;
  }
  const total = snapshot.analytics?.totalJobs ?? 0;
  return `${PLUGIN_DISPLAY_NAME} global view opened (${total} tracked jobs; auth: ${authLabel}; stop review gate: ${gateEnabled}).`;
}

function makeToolResult(structuredContent, textSummary, isError = false) {
  return {
    content: [{ type: "text", text: textSummary ?? JSON.stringify(structuredContent) }],
    structuredContent,
    ...(isError ? { isError: true } : {})
  };
}

let backgroundRefreshEnabled = false;

async function executeToolCall(name, args = {}, deps = {}, meta = null) {
  const buildSnapshotFn = deps.buildMonitorSnapshot ?? buildMonitorSnapshot;
  const getJobDetailFn = deps.getJobDetail ?? getJobDetail;
  const saveConfigFn = deps.savePluginConfigAction ?? savePluginConfigAction;
  const cancelJobFn = deps.cancelJobAction ?? cancelJobAction;
  const stopBrokerFn = deps.stopBrokerAction ?? stopBrokerAction;
  const allowBackgroundRefresh = deps.backgroundRefreshRuntime ?? backgroundRefreshEnabled;
  const metaSessionId = extractMetaSessionId(meta);
  const argSessionId = typeof args.session_id === "string" && args.session_id.trim() ? args.session_id.trim() : null;
  const resolvedSessionId = metaSessionId || argSessionId || null;

  switch (name) {
    case "codex_console": {
      const refreshRuntime = Boolean(args.refresh_runtime);
      const snapshot = await buildSnapshotFn({
        surface: "console",
        workspaceRoot: args.workspace_root,
        refreshRuntime,
        allowStaleRuntime: !refreshRuntime,
        backgroundRefreshRuntime: !refreshRuntime && allowBackgroundRefresh,
        analyticsMode: "summary",
        includeBrokers: false
      });
      const initialTab = ["config", "analytics", "runtime"].includes(args.tab) ? args.tab : "config";
      const payload = {
        surface: "console",
        initialTab,
        selectedWorkspace: snapshot.selectedWorkspace,
        language: snapshot.pluginConfig?.language ?? "en",
        requiresSnapshotRefresh: true,
        summary: {
          totalJobs: snapshot.analytics?.totalJobs ?? 0,
          activeJobs: snapshot.analytics?.activeJobs ?? 0,
          authMode: snapshot.runtime?.auth?.mode ?? "unknown",
          authLabel: snapshot.runtime?.auth?.label ?? "unknown",
          stopReviewGate: Boolean(snapshot.pluginConfig?.effective?.stopReviewGate)
        }
      };
      return makeToolResult(payload, summarizeSnapshotForModel(snapshot, "console"));
    }
    case "codex_tasks": {
      const refreshRuntime = Boolean(args.refresh_runtime);
      const snapshot = await buildSnapshotFn({
        surface: "tasks",
        sessionId: resolvedSessionId,
        workspaceRoot: args.workspace_root,
        refreshRuntime,
        allowStaleRuntime: !refreshRuntime,
        backgroundRefreshRuntime: !refreshRuntime && allowBackgroundRefresh,
        analyticsMode: "none"
      });
      const initialJob = args.job_id
        ? getJobDetailFn(args.job_id, {
            sessionId: snapshot.activeSessionId,
            requireSession: true
          })
        : null;
      const payload = {
        ...snapshot,
        initialTab: "tasks",
        ...(initialJob ? { initialDetail: initialJob } : {})
      };
      return makeToolResult(payload, summarizeSnapshotForModel(snapshot, "tasks"));
    }
    case "codex_panel_snapshot": {
      const surface = args.surface === "tasks" ? "tasks" : "console";
      const refreshRuntime = Boolean(args.refresh_runtime);
      const allowStaleRuntime = !refreshRuntime && Boolean(args.allow_stale_runtime);
      const includeBrokers = typeof args.include_brokers === "boolean" ? args.include_brokers : surface === "console";
      const snapshot = await buildSnapshotFn({
        surface,
        sessionId: surface === "tasks" ? resolvedSessionId : null,
        workspaceRoot: args.workspace_root,
        filterWorkspace: Boolean(args.filter_workspace),
        refreshRuntime,
        allowStaleRuntime,
        backgroundRefreshRuntime: allowStaleRuntime && allowBackgroundRefresh,
        includeBrokers,
        analyticsMode: surface === "tasks" ? "none" : "records",
        limit: args.limit
      });
      return makeToolResult(snapshot, "Snapshot refreshed.");
    }
    case "codex_panel_job_detail": {
      const surface = args.surface === "console" ? "console" : "tasks";
      const detail = getJobDetailFn(args.job_id, {
        workspaceRoot: args.workspace_root,
        ...(surface === "tasks" ? { sessionId: resolvedSessionId, requireSession: true } : {})
      });
      return makeToolResult(detail, `Loaded detail for ${detail.job.id}.`);
    }
    case "codex_panel_save_config": {
      const result = saveConfigFn({
        scope: args.scope,
        workspaceRoot: args.workspace_root,
        ...(Object.prototype.hasOwnProperty.call(args, "language") ? { language: args.language } : {}),
        ...(Object.prototype.hasOwnProperty.call(args, "stop_review_gate") ? { stopReviewGate: args.stop_review_gate } : {}),
        ...(Object.prototype.hasOwnProperty.call(args, "default_model") ? { defaultModel: args.default_model } : {}),
        ...(Object.prototype.hasOwnProperty.call(args, "default_reasoning_effort")
          ? { defaultReasoningEffort: args.default_reasoning_effort }
          : {})
      });
      const nextSurface = args.surface === "tasks" ? "tasks" : "console";
      const snapshot = await buildSnapshotFn({
        surface: nextSurface,
        sessionId: nextSurface === "tasks" ? resolvedSessionId : null,
        workspaceRoot: args.workspace_root,
        analyticsMode: nextSurface === "tasks" ? "none" : "records",
        allowStaleRuntime: true,
        includeBrokers: false
      });
      return makeToolResult({ saved: result, snapshot }, "Plugin configuration saved.");
    }
    case "codex_panel_cancel_job": {
      const surface = args.surface === "console" ? "console" : "tasks";
      const result = await cancelJobFn(args.job_id, {
        workspaceRoot: args.workspace_root,
        ...(surface === "tasks" ? { sessionId: resolvedSessionId, requireSession: true } : {})
      });
      const snapshot = await buildSnapshotFn({
        surface,
        sessionId: surface === "tasks" ? resolvedSessionId : null,
        workspaceRoot: args.workspace_root,
        analyticsMode: surface === "tasks" ? "none" : "records",
        allowStaleRuntime: true
      });
      return makeToolResult({ action: result, snapshot }, result.message, Boolean(result?.failed));
    }
    case "codex_panel_stop_broker": {
      const result = await stopBrokerFn(args.workspace_root);
      const snapshot = await buildSnapshotFn({
        surface: "console",
        workspaceRoot: args.workspace_root,
        allowStaleRuntime: true,
        analyticsMode: "records"
      });
      return makeToolResult({ action: result, snapshot }, result.message);
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

export async function handleMcpMessage(msg, deps = {}) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
    return null;
  }

  const { id, method, params } = msg;
  if (!method) {
    return null;
  }

  // Notifications have no id and expect no reply.
  const isNotification = id === undefined || id === null;

  try {
    if (method === "initialize") {
      const protocolVersion = typeof params?.protocolVersion === "string" ? params.protocolVersion : DEFAULT_PROTOCOL_VERSION;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          capabilities: {
            tools: {},
            resources: {},
            extensions: { "io.modelcontextprotocol/ui": {} }
          }
        }
      };
    }

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return null;
    }

    if (method === "ping") {
      return isNotification ? null : { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };
    }

    if (method === "resources/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          resources: [
            {
              uri: MONITOR_URI,
              name: PLUGIN_DISPLAY_NAME,
              description: "Interactive monitor, config, quota, and analytics panel for codex-plugin-agy.",
              mimeType: MONITOR_MIME,
              _meta: { ui: { prefersBorder: false } }
            }
          ]
        }
      };
    }

    if (method === "resources/read") {
      const uri = params?.uri;
      if (uri !== MONITOR_URI) {
        return { jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown resource URI: ${uri}` } };
      }
      const html = (deps.readMonitorHtml ?? readMonitorHtml)();
      return {
        jsonrpc: "2.0",
        id,
        result: {
          contents: [
            {
              uri: MONITOR_URI,
              mimeType: MONITOR_MIME,
              text: html,
              _meta: { ui: { prefersBorder: false } }
            }
          ]
        }
      };
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const toolArgs = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
      try {
        const result = await executeToolCall(toolName, toolArgs, deps, params?._meta ?? null);
        return { jsonrpc: "2.0", id, result };
      } catch (toolError) {
        const message = toolError instanceof Error ? toolError.message : String(toolError);
        return {
          jsonrpc: "2.0",
          id,
          result: makeToolResult({ error: message }, message, true)
        };
      }
    }

    if (isNotification) {
      return null;
    }
    return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
  } catch (error) {
    if (isNotification) {
      return null;
    }
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32603, message: error instanceof Error ? error.message : String(error) }
    };
  }
}

function startStdioServer() {
  let hostLauncher = null;
  let hostLauncherPromise = null;
  if (process.env.CODEX_COMPANION_DISABLE_HOST_LAUNCHER !== "1") {
    hostLauncherPromise = startHostLauncher()
      .then((instance) => {
        hostLauncher = instance;
        return instance;
      })
      .catch((error) => {
        process.stderr.write(`[codex-monitor-mcp] Host launcher unavailable: ${error instanceof Error ? error.message : String(error)}\n`);
        return null;
      });
  }

  let prewarmTimer = null;
  if (process.env.CODEX_COMPANION_DISABLE_PREWARM !== "1") {
    backgroundRefreshEnabled = true;
    prewarmTimer = setTimeout(() => {
      prewarmTimer = null;
      try {
        readMonitorHtml();
      } catch {
        // 忽略预热读取 UI 失败。
      }
      void probeCodexRuntime(process.cwd(), { includeQuota: true }).catch(() => {});
    }, 250);
    prewarmTimer.unref?.();
  }

  let shuttingDown = false;
  const shutdownLauncher = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    if (prewarmTimer) {
      clearTimeout(prewarmTimer);
      prewarmTimer = null;
    }
    try {
      const instance = hostLauncher ?? (hostLauncherPromise ? await hostLauncherPromise : null);
      if (instance) {
        await instance.close();
      }
    } catch {
      // 忽略退出阶段宿主启动器清理异常。
    }
  };

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      process.stderr.write(`[codex-monitor-mcp] Invalid JSON: ${error instanceof Error ? error.message : String(error)}\n`);
      return;
    }
    handleMcpMessage(parsed)
      .then((response) => {
        if (response) {
          process.stdout.write(`${JSON.stringify(response)}\n`);
        }
      })
      .catch((error) => {
        process.stderr.write(`[codex-monitor-mcp] Unhandled error: ${error instanceof Error ? error.message : String(error)}\n`);
      });
  });

  rl.on("close", () => {
    void shutdownLauncher();
  });
  process.once("SIGINT", () => {
    void shutdownLauncher().finally(() => process.exit(0));
  });
  process.once("SIGTERM", () => {
    void shutdownLauncher().finally(() => process.exit(0));
  });
}

function resolveEntryPath(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

if (process.argv[1] && resolveEntryPath(process.argv[1]) === resolveEntryPath(fileURLToPath(import.meta.url))) {
  startStdioServer();
}
