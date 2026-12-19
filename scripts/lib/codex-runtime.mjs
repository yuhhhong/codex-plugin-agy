// Codex 运行时探测模块：统一拉取认证模式（兼容 ChatGPT / API Key / 自定义 Provider）、配额、模型列表与只读配置。
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { BROKER_BUSY_RPC_CODE, BROKER_ENDPOINT_ENV, CodexAppServerClient } from "./app-server.mjs";
import { getCachedCodexAvailability, getCodexAvailability } from "./codex.mjs";

const QUOTA_CACHE_TTL_MS = 60_000;
const QUOTA_RPC_TIMEOUT_MS = 6_000;
const MAX_RUNTIME_CACHE_ENTRIES = 64;
const BUILTIN_PROVIDER_LABELS = new Map([
  ["openai", "OpenAI"],
  ["oss", "Local OSS"],
  ["ollama", "Ollama"],
  ["lmstudio", "LM Studio"]
]);

const runtimeCache = new Map();
const inFlightProbes = new Map();

function normalizeCacheCwd(cwd) {
  const resolved = path.resolve(cwd || process.cwd());
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function buildRuntimeEnvKey(env = process.env) {
  const payload = JSON.stringify({
    codexHome: resolveCodexHome(env),
    brokerEndpoint: typeof env?.[BROKER_ENDPOINT_ENV] === "string" ? env[BROKER_ENDPOINT_ENV].trim() : "",
    baseUrl: typeof env?.OPENAI_BASE_URL === "string" ? env.OPENAI_BASE_URL.trim() : "",
    apiKey: typeof env?.OPENAI_API_KEY === "string" ? env.OPENAI_API_KEY : "",
    pathEnv: typeof env?.PATH === "string" ? env.PATH : ""
  });
  return createHash("sha256").update(payload).digest("hex");
}

function buildRuntimeCacheKey(cwd, env = process.env) {
  const payload = JSON.stringify({
    cwd: normalizeCacheCwd(cwd),
    envKey: buildRuntimeEnvKey(env)
  });
  return createHash("sha256").update(payload).digest("hex");
}

function writeRuntimeCache(cacheKey, data, fetchedAtMs, envKey = null) {
  runtimeCache.delete(cacheKey);
  runtimeCache.set(cacheKey, { fetchedAtMs, data, envKey });
  if (runtimeCache.size > MAX_RUNTIME_CACHE_ENTRIES) {
    const oldestKey = runtimeCache.keys().next().value;
    if (oldestKey !== undefined) {
      runtimeCache.delete(oldestKey);
    }
  }
}

function findReusableEnvCacheEntry(envKey, includeQuota) {
  let best = null;
  for (const [key, entry] of runtimeCache.entries()) {
    if (!entry || entry.envKey !== envKey || !entry.data) {
      continue;
    }
    const isFull = key.endsWith(":full");
    if (!best) {
      best = { entry, isFull };
      continue;
    }
    if (includeQuota && isFull !== best.isFull) {
      if (isFull) {
        best = { entry, isFull };
      }
      continue;
    }
    if (entry.fetchedAtMs > best.entry.fetchedAtMs) {
      best = { entry, isFull };
    }
  }
  return best?.entry ?? null;
}

function withRpcTimeout(promise, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}.`));
    }, timeoutMs);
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

function resolveCodexHome(env = process.env) {
  const custom = typeof env?.CODEX_HOME === "string" ? env.CODEX_HOME.trim() : "";
  return custom ? path.resolve(custom) : path.join(os.homedir(), ".codex");
}

function sanitizeBaseUrlHost(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    return null;
  }
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.host || null;
  } catch {
    return null;
  }
}

function formatWindowLabel(durationMins, slot) {
  if (Number.isFinite(durationMins) && durationMins > 0) {
    if (durationMins % 1440 === 0) {
      return `${durationMins / 1440}d`;
    }
    if (durationMins % 60 === 0) {
      return `${durationMins / 60}h`;
    }
    return `${durationMins}m`;
  }
  return slot === "secondary" ? "7d" : "5h";
}

export function normalizeQuotaResponse(payload, options = {}) {
  const updatedAt = options.updatedAt ?? new Date().toISOString();
  const root = payload?.rateLimits ?? payload?.rate_limits ?? payload;
  if (!root || typeof root !== "object") {
    return null;
  }

  const windows = [];
  for (const slot of ["primary", "secondary"]) {
    const item = root[slot];
    if (!item || typeof item !== "object") {
      continue;
    }
    const usedRaw = Number(item.usedPercent ?? item.used_percent);
    if (!Number.isFinite(usedRaw)) {
      continue;
    }
    const usedPercent = Math.max(0, Math.min(100, Math.round(usedRaw)));
    const durationMins = Number(item.windowDurationMins ?? item.window_duration_mins);
    const resetsAt = Number(item.resetsAt ?? item.resets_at);
    windows.push({
      slot,
      label: formatWindowLabel(durationMins, slot),
      usedPercent,
      remainingPercent: Math.max(0, 100 - usedPercent),
      windowDurationMins: Number.isFinite(durationMins) ? durationMins : null,
      resetsAt: Number.isFinite(resetsAt) ? resetsAt : null
    });
  }

  const creditsRaw = root.credits && typeof root.credits === "object" ? root.credits : null;
  const credits = creditsRaw
    ? {
        hasCredits: Boolean(creditsRaw.hasCredits ?? creditsRaw.has_credits),
        unlimited: Boolean(creditsRaw.unlimited),
        balance: creditsRaw.balance ?? null
      }
    : null;

  return {
    supported: true,
    mode: "chatgpt",
    updatedAt,
    limitId: root.limitId ?? root.limit_id ?? "codex",
    planType: root.planType ?? root.plan_type ?? null,
    ordinaryUsageAllowed: payload?.ordinaryUsageAllowed ?? true,
    rateLimitReachedType: root.rateLimitReachedType ?? null,
    spendControlReached: Boolean(root.spendControlReached),
    credits,
    windows,
    error: null
  };
}

export function buildAuthModeInfo(accountResponse, configResponse) {
  const account = accountResponse?.account ?? null;
  const requiresOpenaiAuth = typeof accountResponse?.requiresOpenaiAuth === "boolean" ? accountResponse.requiresOpenaiAuth : null;
  const config = configResponse?.config && typeof configResponse.config === "object" ? configResponse.config : {};
  const providerId = typeof config.model_provider === "string" && config.model_provider.trim() ? config.model_provider.trim() : null;
  const providers = config.model_providers && typeof config.model_providers === "object" ? config.model_providers : null;
  const providerCfg = providerId && providers?.[providerId] && typeof providers[providerId] === "object" ? providers[providerId] : null;
  const providerLabel =
    (typeof providerCfg?.name === "string" && providerCfg.name.trim()) ||
    (providerId ? BUILTIN_PROVIDER_LABELS.get(providerId) ?? providerId : "OpenAI");
  const baseUrlHost = sanitizeBaseUrlHost(providerCfg?.base_url ?? providerCfg?.baseUrl);

  if (account?.type === "chatgpt") {
    return {
      mode: "chatgpt",
      loggedIn: true,
      label: account.planType ? `ChatGPT · ${account.planType}` : "ChatGPT",
      detail: account.workspaceName ? `ChatGPT account (${account.workspaceName})` : "ChatGPT account",
      planType: account.planType ?? null,
      workspaceName: account.workspaceName ?? null,
      provider: providerId ?? "openai",
      providerLabel,
      baseUrlHost,
      requiresOpenaiAuth
    };
  }

  if (account?.type === "apiKey") {
    return {
      mode: "api_key",
      loggedIn: true,
      label: baseUrlHost ? `API Key · ${baseUrlHost}` : "API Key",
      detail: baseUrlHost ? `API Key (${providerLabel} · ${baseUrlHost})` : `API Key (${providerLabel})`,
      planType: null,
      workspaceName: null,
      provider: providerId ?? "openai",
      providerLabel,
      baseUrlHost,
      requiresOpenaiAuth
    };
  }

  if (requiresOpenaiAuth === false) {
    return {
      mode: "custom_provider",
      loggedIn: true,
      label: `Provider · ${providerLabel}`,
      detail: baseUrlHost ? `Custom Provider (${providerLabel} · ${baseUrlHost})` : `Custom Provider (${providerLabel})`,
      planType: null,
      workspaceName: null,
      provider: providerId ?? "custom",
      providerLabel,
      baseUrlHost,
      requiresOpenaiAuth
    };
  }

  return {
    mode: "unauthenticated",
    loggedIn: false,
    label: "Not logged in",
    detail: "No active login or API Key detected. Run `codex login` or configure an API Key.",
    planType: null,
    workspaceName: null,
    provider: providerId,
    providerLabel,
    baseUrlHost,
    requiresOpenaiAuth
  };
}

function normalizeModelEntry(raw) {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const id = String(raw.model ?? raw.slug ?? raw.id ?? "").trim();
  if (!id) {
    return null;
  }
  const hidden = raw.hidden === true || raw.visibility === "hide";
  if (hidden) {
    return null;
  }
  const effortsRaw = Array.isArray(raw.supportedReasoningEfforts)
    ? raw.supportedReasoningEfforts
    : Array.isArray(raw.supported_reasoning_levels)
      ? raw.supported_reasoning_levels
      : [];
  const supportedEfforts = effortsRaw
    .map((entry) => String(entry?.reasoningEffort ?? entry?.effort ?? entry ?? "").trim().toLowerCase())
    .filter(Boolean);
  return {
    id,
    displayName: String(raw.displayName ?? raw.display_name ?? id).trim() || id,
    description: typeof raw.description === "string" ? raw.description.trim() : "",
    defaultReasoningEffort: String(raw.defaultReasoningEffort ?? raw.default_reasoning_level ?? "").trim().toLowerCase() || null,
    supportedEfforts: [...new Set(supportedEfforts)],
    isDefault: Boolean(raw.isDefault)
  };
}

export function readCachedCodexModels(env = process.env) {
  const cachePath = path.join(resolveCodexHome(env), "models_cache.json");
  if (!fs.existsSync(cachePath)) {
    return [];
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    const items = Array.isArray(parsed?.models) ? parsed.models : [];
    return items.map(normalizeModelEntry).filter(Boolean);
  } catch {
    return [];
  }
}

function extractCodexConfigSummary(configResponse) {
  const cfg = configResponse?.config && typeof configResponse.config === "object" ? configResponse.config : {};
  return {
    model: typeof cfg.model === "string" && cfg.model.trim() ? cfg.model.trim() : null,
    reviewModel: typeof cfg.review_model === "string" && cfg.review_model.trim() ? cfg.review_model.trim() : null,
    reasoningEffort:
      typeof cfg.model_reasoning_effort === "string" && cfg.model_reasoning_effort.trim() ? cfg.model_reasoning_effort.trim() : null,
    modelProvider: typeof cfg.model_provider === "string" && cfg.model_provider.trim() ? cfg.model_provider.trim() : null,
    sandboxMode: typeof cfg.sandbox_mode === "string" && cfg.sandbox_mode.trim() ? cfg.sandbox_mode.trim() : null,
    approvalPolicy: typeof cfg.approval_policy === "string" && cfg.approval_policy.trim() ? cfg.approval_policy.trim() : null,
    serviceTier: typeof cfg.service_tier === "string" && cfg.service_tier.trim() ? cfg.service_tier.trim() : null
  };
}

export function buildNonAccountQuota(authInfo) {
  const updatedAt = new Date().toISOString();
  if (authInfo.mode === "api_key") {
    return {
      supported: false,
      mode: "api_key",
      updatedAt,
      reason: "API Key pay-as-you-go mode — ChatGPT 5h/7d subscription windows do not apply.",
      windows: [],
      error: null
    };
  }
  if (authInfo.mode === "custom_provider") {
    return {
      supported: false,
      mode: "custom_provider",
      updatedAt,
      reason: `Custom provider (${authInfo.providerLabel}) — ChatGPT subscription windows do not apply.`,
      windows: [],
      error: null
    };
  }
  return {
    supported: false,
    mode: "unauthenticated",
    updatedAt,
    reason: "Not logged in to Codex.",
    windows: [],
    error: null
  };
}

export function clearRuntimeCache() {
  runtimeCache.clear();
  inFlightProbes.clear();
}

function isBrokerDisconnectError(error) {
  const code = error?.code;
  if (code === "ENOENT" || code === "ECONNREFUSED" || code === "EPIPE" || code === "ECONNRESET") {
    return true;
  }
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return /connection closed/i.test(msg);
}

function isBrokerFallbackError(client, error, env = process.env) {
  const brokerRequested = client?.transport === "broker" || Boolean(env?.[BROKER_ENDPOINT_ENV]);
  return (
    (client?.transport === "broker" && (error?.rpcCode === BROKER_BUSY_RPC_CODE || isBrokerDisconnectError(error))) ||
    (brokerRequested && (error?.code === "ENOENT" || error?.code === "ECONNREFUSED"))
  );
}

async function queryRuntimeFromClient(client, cwd, fallbackModels, options = {}) {
  const includeQuota = options.includeQuota !== false;
  const [accountResult, configResult, modelListResult] = await Promise.allSettled([
    client.request("account/read", { refreshToken: false }),
    client.request("config/read", { includeLayers: false, cwd }),
    client.request("model/list", {})
  ]);

  const busyFailure = [accountResult, configResult, modelListResult].find(
    (entry) => entry.status === "rejected" && entry.reason?.rpcCode === BROKER_BUSY_RPC_CODE
  );
  if (busyFailure) {
    throw busyFailure.reason;
  }

  // account/read 失败时无法判定登录态，必须抛出错误避免误报为“未登录”。
  if (accountResult.status === "rejected") {
    throw accountResult.reason;
  }

  const accountResponse = accountResult.value;
  const configResponse = configResult.status === "fulfilled" ? configResult.value : null;
  const auth = buildAuthModeInfo(accountResponse, configResponse);
  const codexConfig = extractCodexConfigSummary(configResponse);

  let models = [];
  if (modelListResult.status === "fulfilled" && Array.isArray(modelListResult.value?.data)) {
    models = modelListResult.value.data.map(normalizeModelEntry).filter(Boolean);
  }
  if (models.length === 0) {
    models = fallbackModels;
  }

  let quota = null;
  if (includeQuota) {
    if (auth.mode === "chatgpt") {
      try {
        const rateLimitRes = await withRpcTimeout(
          client.request("account/rateLimits/read", {}),
          QUOTA_RPC_TIMEOUT_MS,
          "account/rateLimits/read"
        );
        quota = normalizeQuotaResponse(rateLimitRes) ?? {
          supported: true,
          mode: "chatgpt",
          updatedAt: new Date().toISOString(),
          windows: [],
          error: "Unable to parse rate limit response."
        };
      } catch (error) {
        if (error?.rpcCode === BROKER_BUSY_RPC_CODE || (client?.transport === "broker" && isBrokerDisconnectError(error))) {
          throw error;
        }
        quota = {
          supported: true,
          mode: "chatgpt",
          updatedAt: new Date().toISOString(),
          windows: [],
          error: error instanceof Error ? error.message : String(error)
        };
      }
    } else {
      quota = buildNonAccountQuota(auth);
    }
  }

  return { auth, quota, codexConfig, models };
}

function buildDeferredRuntimeSnapshot(env, includeQuota, options = {}, envReusable = null) {
  const fallbackModels = readCachedCodexModels(env);
  if (envReusable?.data) {
    const base = envReusable.data;
    return {
      ...base,
      pending: true,
      quota: includeQuota ? (base.quota ?? null) : null
    };
  }
  const codexStatus = options.codexAvailability ?? getCachedCodexAvailability(env) ?? { available: true, detail: "Checking Codex CLI..." };
  return {
    checkedAt: new Date().toISOString(),
    pending: true,
    environment: { node: { available: true, detail: process.version }, codex: codexStatus },
    auth: {
      mode: codexStatus.available ? "unknown" : "unavailable",
      loggedIn: false,
      label: codexStatus.available ? "Checking" : "Codex missing",
      detail: codexStatus.available ? "Runtime probe running in background." : codexStatus.detail,
      planType: null,
      workspaceName: null,
      provider: null,
      providerLabel: "OpenAI",
      baseUrlHost: null,
      requiresOpenaiAuth: null
    },
    quota: null,
    codexConfig: {
      model: null,
      reviewModel: null,
      reasoningEffort: null,
      modelProvider: null,
      sandboxMode: null,
      approvalPolicy: null,
      serviceTier: null
    },
    models: fallbackModels
  };
}

export async function probeCodexRuntime(cwd = process.cwd(), options = {}) {
  const forceRefresh = Boolean(options.forceRefresh);
  const allowStaleRuntime = Boolean(options.allowStaleRuntime);
  const backgroundRefresh = Boolean(options.backgroundRefresh);
  const includeQuota = options.includeQuota !== false;
  const ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : QUOTA_CACHE_TTL_MS;
  const env = options.env ?? process.env;
  const envKey = buildRuntimeEnvKey(env);
  const baseCacheKey = buildRuntimeCacheKey(cwd, env);
  const fullCacheKey = `${baseCacheKey}:full`;
  const liteCacheKey = `${baseCacheKey}:lite`;
  const targetCacheKey = includeQuota ? fullCacheKey : liteCacheKey;
  const now = Date.now();
  const useSingleFlight = !options.connectClient && !options.codexAvailability;

  const triggerBackgroundRefresh = () => {
    if (!backgroundRefresh || !useSingleFlight) {
      return;
    }
    if (inFlightProbes.has(targetCacheKey) || (!includeQuota && inFlightProbes.has(fullCacheKey))) {
      return;
    }
    void probeCodexRuntime(cwd, { env, includeQuota, ttlMs }).catch(() => {});
  };

  if (!forceRefresh) {
    // 完整缓存包含配额信息，不查配额的调用可直接复用更新鲜的完整缓存并置空 quota，避免重复探测。
    const cachedFull = runtimeCache.get(fullCacheKey);
    const cachedLite = runtimeCache.get(liteCacheKey);
    const fullFresh = Boolean(cachedFull && now - cachedFull.fetchedAtMs < ttlMs);
    if (includeQuota) {
      if (fullFresh) {
        return cachedFull.data;
      }
    } else {
      const liteFresh = Boolean(cachedLite && now - cachedLite.fetchedAtMs < ttlMs);
      if (fullFresh && (!liteFresh || cachedFull.fetchedAtMs >= cachedLite.fetchedAtMs)) {
        return { ...cachedFull.data, quota: null };
      }
      if (liteFresh) {
        return cachedLite.data;
      }
    }
    if (allowStaleRuntime) {
      triggerBackgroundRefresh();
      if (cachedFull && (!cachedLite || cachedFull.fetchedAtMs >= cachedLite.fetchedAtMs)) {
        return includeQuota ? { ...cachedFull.data, pending: true } : { ...cachedFull.data, quota: null, pending: true };
      }
      if (cachedLite) {
        return includeQuota ? { ...cachedLite.data, pending: true } : { ...cachedLite.data, quota: null, pending: true };
      }
      const envReusable = findReusableEnvCacheEntry(envKey, includeQuota);
      return buildDeferredRuntimeSnapshot(env, includeQuota, options, envReusable);
    }
  }

  if (useSingleFlight) {
    const existingFull = !includeQuota ? inFlightProbes.get(fullCacheKey) : null;
    if (existingFull && !forceRefresh) {
      return existingFull.then((data) => ({ ...data, quota: null }));
    }
    const existingTarget = inFlightProbes.get(targetCacheKey);
    if (existingTarget && !forceRefresh) {
      return existingTarget;
    }
  }

  const runProbe = async () => {
    const connectClient = options.connectClient ?? CodexAppServerClient.connect;
    const nodeStatus = { available: true, detail: process.version };
    const codexStatus = options.codexAvailability ?? getCodexAvailability(cwd, { env, forceRefresh });
    const fallbackModels = readCachedCodexModels(env);

  if (!codexStatus.available) {
    const data = {
      checkedAt: new Date().toISOString(),
      environment: { node: nodeStatus, codex: codexStatus },
      auth: {
        mode: "unavailable",
        loggedIn: false,
        label: "Codex missing",
        detail: codexStatus.detail,
        planType: null,
        workspaceName: null,
        provider: null,
        providerLabel: "OpenAI",
        baseUrlHost: null,
        requiresOpenaiAuth: null
      },
      quota: includeQuota
        ? {
            supported: false,
            mode: "unavailable",
            updatedAt: new Date().toISOString(),
            reason: "Codex CLI is not installed. Install @openai/codex first.",
            windows: [],
            error: null
          }
        : null,
      codexConfig: {
        model: null,
        reviewModel: null,
        reasoningEffort: null,
        modelProvider: null,
        sandboxMode: null,
        approvalPolicy: null,
        serviceTier: null
      },
      models: fallbackModels
    };
    writeRuntimeCache(targetCacheKey, data, now, envKey);
    if (includeQuota) {
      runtimeCache.delete(liteCacheKey);
    }
    return data;
  }

  let client = null;
  try {
    let probed;
    try {
      client = await connectClient(cwd, { env, reuseExistingBroker: true });
      probed = await queryRuntimeFromClient(client, cwd, fallbackModels, { includeQuota });
    } catch (error) {
      const shouldRetryDirect = isBrokerFallbackError(client, error, env);
      if (client) {
        await client.close().catch(() => {});
        client = null;
      }
      if (!shouldRetryDirect) {
        throw error;
      }
      client = await connectClient(cwd, { env, disableBroker: true });
      probed = await queryRuntimeFromClient(client, cwd, fallbackModels, { includeQuota });
    }

    const data = {
      checkedAt: new Date().toISOString(),
      environment: { node: nodeStatus, codex: codexStatus },
      auth: probed.auth,
      quota: probed.quota,
      codexConfig: probed.codexConfig,
      models: probed.models
    };
    if (!probed.quota?.error) {
      writeRuntimeCache(targetCacheKey, data, Date.now(), envKey);
      if (includeQuota) {
        runtimeCache.delete(liteCacheKey);
      }
    }
    return data;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      checkedAt: new Date().toISOString(),
      environment: { node: nodeStatus, codex: codexStatus },
      auth: {
        mode: "error",
        loggedIn: false,
        label: "Probe failed",
        detail: message,
        planType: null,
        workspaceName: null,
        provider: null,
        providerLabel: "OpenAI",
        baseUrlHost: null,
        requiresOpenaiAuth: null
      },
      quota: includeQuota
        ? {
            supported: false,
            mode: "error",
            updatedAt: new Date().toISOString(),
            reason: message,
            windows: [],
            error: message
          }
        : null,
      codexConfig: {
        model: null,
        reviewModel: null,
        reasoningEffort: null,
        modelProvider: null,
        sandboxMode: null,
        approvalPolicy: null,
        serviceTier: null
      },
      models: fallbackModels
    };
  } finally {
    if (client) {
      await client.close().catch(() => {});
    }
  }
  };

  if (!useSingleFlight) {
    return runProbe();
  }
  const probePromise = runProbe().finally(() => {
    if (inFlightProbes.get(targetCacheKey) === probePromise) {
      inFlightProbes.delete(targetCacheKey);
    }
  });
  inFlightProbes.set(targetCacheKey, probePromise);
  return probePromise;
}
