import fs from "node:fs";
import path from "node:path";

import { ensureGitRepository } from "./git.mjs";

const WORKSPACE_ROOT_CACHE = new Map();
const WORKSPACE_ROOT_CACHE_TTL_MS = 15_000;
const MAX_WORKSPACE_ROOT_CACHE_ENTRIES = 128;

function findGitRootByFilesystem(startDir) {
  let current = path.resolve(startDir);
  if (!fs.existsSync(current)) {
    return null;
  }
  try {
    const stat = fs.statSync(current);
    if (!stat.isDirectory()) {
      current = path.dirname(current);
    }
  } catch {
    return null;
  }

  let prev = null;
  while (current && current !== prev) {
    const gitMarker = path.join(current, ".git");
    try {
      const markerStat = fs.lstatSync(gitMarker);
      if (markerStat.isDirectory() || markerStat.isFile()) {
        return current;
      }
    } catch {
      // 当前目录不存在 .git，继续向上级目录查找。
    }
    prev = current;
    current = path.dirname(current);
  }
  return null;
}

function writeWorkspaceRootCache(cacheKey, value, now) {
  WORKSPACE_ROOT_CACHE.delete(cacheKey);
  WORKSPACE_ROOT_CACHE.set(cacheKey, { expiresAt: now + WORKSPACE_ROOT_CACHE_TTL_MS, value });
  if (WORKSPACE_ROOT_CACHE.size > MAX_WORKSPACE_ROOT_CACHE_ENTRIES) {
    const oldestKey = WORKSPACE_ROOT_CACHE.keys().next().value;
    if (oldestKey !== undefined) {
      WORKSPACE_ROOT_CACHE.delete(oldestKey);
    }
  }
}

export function clearWorkspaceRootCache() {
  WORKSPACE_ROOT_CACHE.clear();
}

export function resolveWorkspaceRoot(cwd) {
  if (typeof cwd !== "string" || !cwd.trim()) {
    return cwd;
  }
  const hasGitEnvOverride = Boolean(process.env.GIT_DIR || process.env.GIT_WORK_TREE);
  const resolvedInput = path.resolve(cwd);
  const cacheKey = `${resolvedInput}\0${process.env.GIT_DIR ?? ""}\0${process.env.GIT_WORK_TREE ?? ""}`;
  const now = Date.now();
  const cached = WORKSPACE_ROOT_CACHE.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }

  let root = null;
  if (!hasGitEnvOverride) {
    root = findGitRootByFilesystem(resolvedInput);
  }
  if (!root && hasGitEnvOverride) {
    try {
      root = ensureGitRepository(cwd);
    } catch {
      root = null;
    }
  }
  const finalRoot = root || cwd;
  writeWorkspaceRootCache(cacheKey, finalRoot, now);
  return finalRoot;
}
