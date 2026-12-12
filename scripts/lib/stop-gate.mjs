import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { runCommand } from "./process.mjs";
import { resolveStateDir } from "./state.mjs";

const STOP_GATE_DIR_NAME = "stop-gate";
const MAX_TRACKED_CONVERSATIONS = 32;
const MAX_UNTRACKED_HASH_BYTES = 256 * 1024;
const MAX_FINGERPRINT_DIFF_BYTES = 16 * 1024 * 1024;
const SEVERITY_ORDER = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3
};

function resolveStopGateDir(workspaceRoot) {
  return path.join(resolveStateDir(workspaceRoot), STOP_GATE_DIR_NAME);
}

function resolveConversationStateFile(workspaceRoot, conversationKey) {
  const hash = createHash("sha256").update(String(conversationKey || "default")).digest("hex").slice(0, 24);
  return path.join(resolveStopGateDir(workspaceRoot), `${hash}.json`);
}

function pruneOldConversationFiles(gateDir) {
  let entries;
  try {
    entries = fs.readdirSync(gateDir, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith(".json"));
  } catch {
    return;
  }
  if (entries.length <= MAX_TRACKED_CONVERSATIONS) {
    return;
  }

  const withMtime = entries.map((entry) => {
    const filePath = path.join(gateDir, entry.name);
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(filePath).mtimeMs;
    } catch {
      mtimeMs = 0;
    }
    return { filePath, mtimeMs };
  });
  withMtime.sort((left, right) => right.mtimeMs - left.mtimeMs);
  for (const stale of withMtime.slice(MAX_TRACKED_CONVERSATIONS)) {
    try {
      fs.unlinkSync(stale.filePath);
    } catch {
      continue;
    }
  }
}

export function loadConversationStopGateState(workspaceRoot, conversationKey) {
  const filePath = resolveConversationStateFile(workspaceRoot, conversationKey);
  if (!fs.existsSync(filePath)) {
    return {};
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function saveConversationStopGateState(workspaceRoot, conversationKey, record) {
  const gateDir = resolveStopGateDir(workspaceRoot);
  fs.mkdirSync(gateDir, { recursive: true });
  const targetFile = resolveConversationStateFile(workspaceRoot, conversationKey);
  const tmpFile = `${targetFile}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpFile, `${JSON.stringify(record ?? {}, null, 2)}\n`, "utf8");
  fs.renameSync(tmpFile, targetFile);
  pruneOldConversationFiles(gateDir);
  return record ?? {};
}

export function computeWorkingTreeFingerprint(repoRoot, workingTreeState, options = {}) {
  const hash = createHash("sha256");
  const runGit = options.runCommand ?? runCommand;
  const maxBuffer = options.maxBuffer ?? MAX_FINGERPRINT_DIFF_BYTES;

  const statusResult = runGit("git", ["status", "--porcelain", "-z", "--untracked-files=all"], { cwd: repoRoot, shell: false, maxBuffer });
  if (statusResult.error || statusResult.status !== 0) {
    return null;
  }
  hash.update("status\0").update(statusResult.stdout ?? "").update("\0");

  const stagedResult = runGit("git", ["diff", "--cached", "--binary", "--no-ext-diff", "--submodule=diff"], {
    cwd: repoRoot,
    shell: false,
    maxBuffer
  });
  if (stagedResult.error || stagedResult.status !== 0) {
    return null;
  }
  hash.update("staged\0").update(stagedResult.stdout ?? "").update("\0");

  const unstagedResult = runGit("git", ["diff", "--binary", "--no-ext-diff", "--submodule=diff"], {
    cwd: repoRoot,
    shell: false,
    maxBuffer
  });
  if (unstagedResult.error || unstagedResult.status !== 0) {
    return null;
  }
  hash.update("unstaged\0").update(unstagedResult.stdout ?? "").update("\0");

  const untrackedFiles = [...(workingTreeState?.untracked ?? [])].sort();
  for (const relativePath of untrackedFiles) {
    hash.update("untracked\0").update(relativePath).update("\0");
    const absolutePath = path.join(repoRoot, relativePath);
    try {
      const stat = fs.lstatSync(absolutePath);
      if (stat.isSymbolicLink()) {
        hash.update(`symlink:${fs.readlinkSync(absolutePath)}`);
      } else if (stat.isFile() && stat.size <= MAX_UNTRACKED_HASH_BYTES) {
        hash.update(fs.readFileSync(absolutePath));
      } else {
        hash.update(`${stat.size}:${stat.mtimeMs}`);
      }
    } catch {
      hash.update("unreadable");
    }
    hash.update("\0");
  }

  return hash.digest("hex");
}

function sortFindingsBySeverity(findings) {
  return [...findings].sort((left, right) => {
    const leftRank = SEVERITY_ORDER[left?.severity] ?? 99;
    const rightRank = SEVERITY_ORDER[right?.severity] ?? 99;
    return leftRank - rightRank;
  });
}

export function formatStopGateReason(review) {
  const summary = String(review?.summary ?? "Codex stop review gate found blocking issues.").trim();
  const findings = sortFindingsBySeverity(Array.isArray(review?.findings) ? review.findings : []);
  const lines = [
    "Codex Stop Review Gate blocked completion because material issues were found in the current working tree changes.",
    "",
    `Summary: ${summary}`
  ];

  if (findings.length > 0) {
    lines.push("", "Findings:");
    for (const finding of findings) {
      const location =
        finding.line_end && finding.line_end !== finding.line_start
          ? `${finding.file}:${finding.line_start}-${finding.line_end}`
          : `${finding.file}:${finding.line_start}`;
      lines.push(`- [${finding.severity}] ${finding.title} (${location})`);
      lines.push(`  Issue: ${finding.body}`);
      if (finding.recommendation) {
        lines.push(`  Fix: ${finding.recommendation}`);
      }
    }
  }

  lines.push(
    "",
    "Fix the valid issues above before finishing this turn. If a finding is a false positive, explain briefly to the user why no change is needed."
  );
  return lines.join("\n");
}

const FILE_EDIT_TOOLS = new Set([
  "edit_file",
  "write_file",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
  "apply_patch"
]);
const EXPLICIT_WRITE_SEGMENT_RE =
  /^\s*(?:(?:rm|mv|cp|mkdir|touch|chmod|chown|ln|patch|tee|truncate)\b|(?:sed|perl)\b.*\s-i(?:\S*|\s|$)|git\s+(?:-C\s+\S+\s+)?(?:apply|checkout|restore|reset|revert|cherry-pick|am|merge|rebase|rm|mv)\b|(?:npm|pnpm|yarn|bun)\s+(?:install|i|add|remove|uninstall|update|up)\b|(?:prettier|eslint|biome|ruff|gofmt|rustfmt|black)\b.*(?:--write|--fix|-w\b))/i;

function stripQuotedText(commandLine) {
  let result = "";
  let quote = null;
  let escaping = false;

  for (let index = 0; index < commandLine.length; index += 1) {
    const ch = commandLine[index];
    if (escaping) {
      escaping = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === "\"") {
      quote = ch;
      result += " ";
      continue;
    }
    result += ch;
  }

  return result;
}

const KNOWN_COMPANION_SUBCOMMANDS = new Set([
  "setup",
  "review",
  "adversarial-review",
  "task",
  "task-worker",
  "review-worker",
  "stop-broker",
  "status",
  "result",
  "task-resume-candidate",
  "cancel",
  "help"
]);
const SAFE_REDIRECT_TARGET_RE = /^(?:\/dev\/null|nul|\/tmp\/.+|\/var\/tmp\/.+)$/i;

function readShellToken(commandLine, startIndex) {
  let index = startIndex;
  while (index < commandLine.length && /\s/.test(commandLine[index])) {
    index += 1;
  }
  let token = "";
  let quote = null;
  let escaping = false;

  while (index < commandLine.length) {
    const ch = commandLine[index];
    if (escaping) {
      token += ch;
      escaping = false;
      index += 1;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaping = true;
      index += 1;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        token += ch;
      }
      index += 1;
      continue;
    }
    if (ch === "'" || ch === "\"") {
      quote = ch;
      index += 1;
      continue;
    }
    if (/[\s;|&<>]/.test(ch)) {
      break;
    }
    token += ch;
    index += 1;
  }

  return { token, nextIndex: index };
}

function hasFileOutputRedirection(commandLine) {
  let quote = null;
  let escaping = false;

  for (let index = 0; index < commandLine.length; index += 1) {
    const ch = commandLine[index];
    if (escaping) {
      escaping = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === "\"") {
      quote = ch;
      continue;
    }
    if (ch !== ">") {
      continue;
    }

    let cursor = index + 1;
    if (commandLine[cursor] === ">") {
      cursor += 1;
    }
    if (commandLine[cursor] === "&") {
      const fdMatch = commandLine.slice(cursor + 1).match(/^\d+/);
      if (fdMatch) {
        index = cursor + fdMatch[0].length;
        continue;
      }
    }

    const { token, nextIndex } = readShellToken(commandLine, cursor);
    if (!SAFE_REDIRECT_TARGET_RE.test(token)) {
      return true;
    }
    index = Math.max(index, nextIndex - 1);
  }

  return false;
}

export function isExplicitWriteShellCommand(commandLine) {
  const normalized = String(commandLine ?? "").trim();
  if (!normalized) {
    return false;
  }

  if (hasFileOutputRedirection(normalized)) {
    return true;
  }

  const unquoted = stripQuotedText(normalized);
  const segments = unquoted.split(/\s*(?:&&|\|\||\||;|\n)\s*/);
  return segments.some((segment) => EXPLICIT_WRITE_SEGMENT_RE.test(segment));
}

function unwrapTranscriptArg(value) {
  if (typeof value !== "string") {
    return value;
  }
  const trimmed = value.trim();
  if ((trimmed.startsWith("\"") && trimmed.endsWith("\"")) || (trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return value;
}

function isPathInsideRepo(targetPath, repoRoot) {
  if (typeof targetPath !== "string" || !targetPath.trim() || !repoRoot) {
    return false;
  }
  const resolvedRoot = path.resolve(repoRoot);
  const resolvedTarget = path.resolve(resolvedRoot, targetPath.trim());
  const relative = path.relative(resolvedRoot, resolvedTarget);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function classifyCompanionCommand(commandLine) {
  const match = commandLine.match(
    /(?:^|[;&|]\s*)(?:"[^"\r\n]*node(?:\.exe)?"|'[^'\r\n]*node(?:\.exe)?'|node(?:\.exe)?)\s+(?:"[^"\r\n]*codex-companion\.mjs"|'[^'\r\n]*codex-companion\.mjs'|[^\s"'\r\n]*codex-companion\.mjs)(?:\s+--session-id(?:=|\s+)\S+)?\s+([a-z-]+)\b/i
  );
  if (!match) {
    return null;
  }

  const subcommand = match[1].toLowerCase();
  if (!KNOWN_COMPANION_SUBCOMMANDS.has(subcommand)) {
    return null;
  }
  if (subcommand === "review" || subcommand === "adversarial-review") {
    return "manual-review";
  }
  if (subcommand === "task") {
    return /(?:^|\s)--write(?:\s|$)/.test(commandLine) ? "write-command" : "read-only";
  }
  return "read-only";
}

function extractCompanionTargetDirs(commandLine) {
  let explicitCwd = null;
  const addDirs = [];
  const pattern = /(?:^|\s)(--cwd|-C|--add-dir)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/g;
  let match = pattern.exec(commandLine);
  while (match) {
    const flag = match[1];
    const value = match[2] ?? match[3] ?? match[4];
    if (value) {
      if (flag === "--add-dir") {
        addDirs.push(value);
      } else {
        explicitCwd = value;
      }
    }
    match = pattern.exec(commandLine);
  }
  return { explicitCwd, addDirs };
}

function extractShellWriteTargetDirs(commandLine, toolCwd, baseForRelative) {
  const effectiveCwd = typeof toolCwd === "string" && toolCwd.trim() ? path.resolve(baseForRelative, toolCwd.trim()) : baseForRelative;
  const targets = [];

  const gitDirPattern = /(?:^|[\s;&|])git\s+-C\s+(?:"([^"]+)"|'([^']+)'|(\S+))/gi;
  let match = gitDirPattern.exec(commandLine);
  while (match) {
    const dir = match[1] ?? match[2] ?? match[3];
    if (dir) {
      targets.push(path.resolve(effectiveCwd, dir));
    }
    match = gitDirPattern.exec(commandLine);
  }

  const cdPattern = /(?:^|[;&|]\s*)cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/gi;
  match = cdPattern.exec(commandLine);
  while (match) {
    const dir = match[1] ?? match[2] ?? match[3];
    if (dir && dir !== "-") {
      targets.push(path.resolve(effectiveCwd, dir));
    }
    match = cdPattern.exec(commandLine);
  }

  if (targets.length === 0 && effectiveCwd) {
    targets.push(path.resolve(effectiveCwd));
  }
  return [...new Set(targets)];
}

export function inspectCurrentTurnTranscript(transcriptPath, repoRoot = null, options = {}) {
  if (typeof transcriptPath !== "string" || !transcriptPath.trim() || !fs.existsSync(transcriptPath)) {
    return { available: false, hasWorkspaceEdits: false, endedWithManualReview: false, editedPaths: [] };
  }

  let lines;
  try {
    lines = fs.readFileSync(transcriptPath, "utf8").split(/\r?\n/).filter(Boolean);
  } catch {
    return { available: false, hasWorkspaceEdits: false, endedWithManualReview: false, editedPaths: [] };
  }

  const entries = [];
  for (const line of lines) {
    try {
      entries.push(JSON.parse(line));
    } catch {
      continue;
    }
  }

  let turnStartIndex = 0;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index]?.type === "USER_INPUT") {
      turnStartIndex = index + 1;
      break;
    }
  }

  const defaultCwd = typeof options.defaultCwd === "string" && options.defaultCwd.trim() ? options.defaultCwd.trim() : null;
  const baseForRelative = defaultCwd ?? repoRoot ?? process.cwd();
  let hasWorkspaceEdits = false;
  let lastActionKind = null;
  const editedPaths = [];

  for (let index = turnStartIndex; index < entries.length; index += 1) {
    const toolCalls = Array.isArray(entries[index]?.tool_calls) ? entries[index].tool_calls : [];
    for (const toolCall of toolCalls) {
      const name = String(toolCall?.name ?? "");
      const args = toolCall?.args && typeof toolCall.args === "object" ? toolCall.args : {};

      if (FILE_EDIT_TOOLS.has(name)) {
        const artifactMetadata = unwrapTranscriptArg(args.ArtifactMetadata ?? args.artifactMetadata);
        if (artifactMetadata) {
          continue;
        }
        const rawPath = unwrapTranscriptArg(args.Path ?? args.TargetFile ?? args.AbsolutePath ?? args.path);
        const normalizedPath = typeof rawPath === "string" ? rawPath.trim() : "";
        if (normalizedPath) {
          editedPaths.push(normalizedPath);
        }
        if (!normalizedPath || !repoRoot || isPathInsideRepo(normalizedPath, repoRoot)) {
          hasWorkspaceEdits = true;
          lastActionKind = "edit";
        }
        continue;
      }

      if (name === "run_command") {
        const commandLine = String(unwrapTranscriptArg(args.CommandLine ?? args.commandLine ?? args.command) ?? "");
        const companionKind = classifyCompanionCommand(commandLine);
        if (companionKind === "manual-review") {
          const { explicitCwd } = extractCompanionTargetDirs(commandLine);
          const reviewTarget = explicitCwd
            ? path.resolve(baseForRelative, explicitCwd)
            : defaultCwd
              ? path.resolve(defaultCwd)
              : null;
          if (!repoRoot || !reviewTarget || isPathInsideRepo(reviewTarget, repoRoot)) {
            lastActionKind = "manual-review";
          }
        } else if (companionKind === "write-command") {
          const { explicitCwd, addDirs } = extractCompanionTargetDirs(commandLine);
          const targets = [];
          if (explicitCwd) {
            targets.push(path.resolve(baseForRelative, explicitCwd));
          } else if (defaultCwd) {
            targets.push(path.resolve(defaultCwd));
          }
          for (const addDir of addDirs) {
            targets.push(path.resolve(explicitCwd ? path.resolve(baseForRelative, explicitCwd) : baseForRelative, addDir));
          }
          for (const target of targets) {
            editedPaths.push(target);
          }
          if (!repoRoot || targets.length === 0 || targets.some((target) => isPathInsideRepo(target, repoRoot))) {
            hasWorkspaceEdits = true;
            lastActionKind = "edit";
          }
        } else if (companionKind === "read-only") {
          continue;
        } else if (isExplicitWriteShellCommand(commandLine)) {
          const toolCwd = unwrapTranscriptArg(args.Cwd ?? args.cwd);
          const shellTargets = extractShellWriteTargetDirs(commandLine, typeof toolCwd === "string" ? toolCwd : null, baseForRelative);
          for (const target of shellTargets) {
            editedPaths.push(target);
          }
          if (!repoRoot || shellTargets.length === 0 || shellTargets.some((target) => isPathInsideRepo(target, repoRoot))) {
            hasWorkspaceEdits = true;
            lastActionKind = "edit";
          }
        }
      }
    }
  }

  return {
    available: true,
    hasWorkspaceEdits,
    endedWithManualReview: lastActionKind === "manual-review",
    editedPaths: [...new Set(editedPaths)]
  };
}
