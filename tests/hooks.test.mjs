import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { evaluateStopReviewGateHook } from "../scripts/stop-review-gate-hook.mjs";
import {
  computeWorkingTreeFingerprint,
  inspectCurrentTurnTranscript,
  isExplicitWriteShellCommand,
  loadConversationStopGateState,
  saveConversationStopGateState
} from "../scripts/lib/stop-gate.mjs";
import { collectReviewContext, getWorkingTreeState } from "../scripts/lib/git.mjs";
import { resolveStateRoot, upsertJob } from "../scripts/lib/state.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const COMPANION_SCRIPT = path.join(ROOT_DIR, "scripts", "codex-companion.mjs");

function writeTempTranscript(lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cxc-transcript-test-"));
  const filePath = path.join(dir, "transcript.jsonl");
  fs.writeFileSync(filePath, `${lines.map((item) => JSON.stringify(item)).join("\n")}\n`, "utf8");
  return { dir, filePath };
}

test("codex-companion.mjs honors --session-id for task-resume-candidate isolation", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cxc-session-test-"));
  const stateDir = path.join(tmpDir, "state");
  const repoDir = path.join(tmpDir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });

  const previousStateDir = process.env.CODEX_COMPANION_STATE_DIR;
  process.env.CODEX_COMPANION_STATE_DIR = stateDir;
  try {
    upsertJob(repoDir, {
      id: "task-a",
      kind: "task",
      jobClass: "task",
      status: "completed",
      threadId: "thread-a",
      workspaceRoot: repoDir,
      sessionId: "conv-a"
    });
    upsertJob(repoDir, {
      id: "task-b",
      kind: "task",
      jobClass: "task",
      status: "completed",
      threadId: "thread-b",
      workspaceRoot: repoDir,
      sessionId: "conv-b"
    });

    const runCheck = (sessionId) => {
      const result = spawnSync(
        process.execPath,
        [COMPANION_SCRIPT, "--session-id", sessionId, "task-resume-candidate", "--cwd", repoDir, "--json"],
        {
          env: { ...process.env, CODEX_COMPANION_STATE_DIR: stateDir },
          encoding: "utf8"
        }
      );
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };

    assert.equal(runCheck("conv-a").candidate?.id, "task-a");
    assert.equal(runCheck("conv-b").candidate?.id, "task-b");
    assert.equal(runCheck("conv-c").available, false);
  } finally {
    if (previousStateDir === undefined) {
      delete process.env.CODEX_COMPANION_STATE_DIR;
    } else {
      process.env.CODEX_COMPANION_STATE_DIR = previousStateDir;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("inspectCurrentTurnTranscript distinguishes pure chat, manual review, artifact writes, and repo edits", () => {
  const repoRoot = "/tmp/demo-repo";

  const pureChat = writeTempTranscript([
    { type: "USER_INPUT", content: "先修改一下代码" },
    { type: "PLANNER_RESPONSE", tool_calls: [{ name: "edit_file", args: { Path: JSON.stringify("/tmp/demo-repo/src/a.js") } }] },
    { type: "USER_INPUT", content: "解释一下为什么这样写" },
    {
      type: "PLANNER_RESPONSE",
      tool_calls: [
        { name: "run_command", args: { CommandLine: JSON.stringify("git status --short") } },
        { name: "run_command", args: { CommandLine: JSON.stringify("git diff --stat | head -n 20") } },
        { name: "run_command", args: { CommandLine: JSON.stringify("rg \"foo\" . 2>/dev/null | head") } }
      ]
    }
  ]);
  try {
    assert.deepEqual(inspectCurrentTurnTranscript(pureChat.filePath, repoRoot), {
      available: true,
      hasWorkspaceEdits: false,
      endedWithManualReview: false,
      editedPaths: []
    });
  } finally {
    fs.rmSync(pureChat.dir, { recursive: true, force: true });
  }

  const manualReview = writeTempTranscript([
    { type: "USER_INPUT", content: "用 codex review 当前改动" },
    {
      type: "PLANNER_RESPONSE",
      tool_calls: [
        { name: "run_command", args: { CommandLine: JSON.stringify("git -C /tmp/demo-repo diff --shortstat") } },
        {
          name: "run_command",
          args: { CommandLine: JSON.stringify("node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs --session-id c1 review --wait") }
        }
      ]
    }
  ]);
  try {
    assert.deepEqual(inspectCurrentTurnTranscript(manualReview.filePath, repoRoot), {
      available: true,
      hasWorkspaceEdits: false,
      endedWithManualReview: true,
      editedPaths: []
    });
  } finally {
    fs.rmSync(manualReview.dir, { recursive: true, force: true });
  }

  const artifactOnly = writeTempTranscript([
    { type: "USER_INPUT", content: "写一份分析报告" },
    {
      type: "PLANNER_RESPONSE",
      tool_calls: [
        {
          name: "write_file",
          args: {
            Path: JSON.stringify("/Users/yuu/.gemini/antigravity/brain/conv/report.md"),
            ArtifactMetadata: JSON.stringify({ UserFacing: true })
          }
        }
      ]
    }
  ]);
  try {
    assert.deepEqual(inspectCurrentTurnTranscript(artifactOnly.filePath, repoRoot), {
      available: true,
      hasWorkspaceEdits: false,
      endedWithManualReview: false,
      editedPaths: []
    });
  } finally {
    fs.rmSync(artifactOnly.dir, { recursive: true, force: true });
  }

  const repoEdit = writeTempTranscript([
    { type: "USER_INPUT", content: "修复空指针" },
    { type: "PLANNER_RESPONSE", tool_calls: [{ name: "edit_file", args: { Path: JSON.stringify("/tmp/demo-repo/src/app.js") } }] }
  ]);
  try {
    assert.deepEqual(inspectCurrentTurnTranscript(repoEdit.filePath, repoRoot), {
      available: true,
      hasWorkspaceEdits: true,
      endedWithManualReview: false,
      editedPaths: ["/tmp/demo-repo/src/app.js"]
    });
  } finally {
    fs.rmSync(repoEdit.dir, { recursive: true, force: true });
  }
});

function createStopGateDeps(overrides = {}) {
  const memoryState = new Map();
  let reviewCalls = 0;

  const deps = {
    env: {},
    resolveWorkspaceRoot: (cwd) => cwd,
    getConfig: () => ({ stopReviewGate: true }),
    listJobs: () => [],
    isProcessAlive: () => true,
    ensureGitRepository: (cwd) => cwd,
    getWorkingTreeState: () => ({ staged: [], unstaged: ["src/app.js"], untracked: [], isDirty: true }),
    inspectCurrentTurnTranscript: () => ({ available: true, hasWorkspaceEdits: true, endedWithManualReview: false }),
    computeWorkingTreeFingerprint: () => "fp-v1",
    loadConversationStopGateState: (_root, key) => structuredClone(memoryState.get(key) ?? {}),
    saveConversationStopGateState: (_root, key, next) => {
      memoryState.set(key, structuredClone(next));
      return next;
    },
    getCodexAvailability: () => ({ available: true }),
    collectReviewContext: (cwd, target) => ({
      cwd,
      repoRoot: cwd,
      target,
      collectionGuidance: "Use the repository context below.",
      content: "diff --git a/src/app.js b/src/app.js"
    }),
    runAppServerTurn: async () => {
      reviewCalls += 1;
      return {
        status: 0,
        finalMessage: JSON.stringify({
          verdict: "needs-attention",
          summary: "Null pointer dereference on empty payload.",
          findings: [
            {
              severity: "high",
              title: "Missing null guard",
              body: "payload.user is dereferenced without checking if payload is null.",
              file: "src/app.js",
              line_start: 42,
              line_end: 45,
              confidence: 0.95,
              recommendation: "Return early when payload or payload.user is missing."
            }
          ],
          next_steps: ["Add null check in src/app.js"]
        })
      };
    },
    ...overrides
  };

  return { deps, getReviewCalls: () => reviewCalls, memoryState };
}

test("Stop review gate fast-exits on disabled, non-normal stop, not idle, clean tree, pure chat, or manual review", async () => {
  const basePayload = {
    conversationId: "conv-stop-1",
    cwd: "/tmp/demo",
    terminationReason: "NO_TOOL_CALL",
    fullyIdle: true,
    continuationActive: false
  };

  const disabled = createStopGateDeps({ getConfig: () => ({ stopReviewGate: false }) });
  assert.deepEqual(await evaluateStopReviewGateHook(basePayload, disabled.deps), { decision: "allow" });
  assert.equal(disabled.getReviewCalls(), 0);

  const canceled = createStopGateDeps();
  assert.deepEqual(await evaluateStopReviewGateHook({ ...basePayload, terminationReason: "USER_CANCELED" }, canceled.deps), { decision: "allow" });
  assert.equal(canceled.getReviewCalls(), 0);

  const busy = createStopGateDeps();
  assert.deepEqual(await evaluateStopReviewGateHook({ ...basePayload, fullyIdle: false }, busy.deps), { decision: "allow" });
  assert.equal(busy.getReviewCalls(), 0);

  const clean = createStopGateDeps({
    getWorkingTreeState: () => ({ staged: [], unstaged: [], untracked: [], isDirty: false })
  });
  assert.deepEqual(await evaluateStopReviewGateHook(basePayload, clean.deps), { decision: "allow" });
  assert.equal(clean.getReviewCalls(), 0);

  const pureChatWithDirtyTree = createStopGateDeps({
    inspectCurrentTurnTranscript: () => ({ available: true, hasWorkspaceEdits: false, endedWithManualReview: false })
  });
  assert.deepEqual(await evaluateStopReviewGateHook(basePayload, pureChatWithDirtyTree.deps), { decision: "allow" });
  assert.equal(pureChatWithDirtyTree.getReviewCalls(), 0);

  const manualReviewWithDirtyTree = createStopGateDeps({
    inspectCurrentTurnTranscript: () => ({ available: true, hasWorkspaceEdits: true, endedWithManualReview: true })
  });
  assert.deepEqual(await evaluateStopReviewGateHook(basePayload, manualReviewWithDirtyTree.deps), { decision: "allow" });
  assert.equal(manualReviewWithDirtyTree.getReviewCalls(), 0);
});

test("Stop review gate blocks on material findings, deduplicates identical diff, and caps consecutive blocks", async () => {
  let fingerprint = "fp-1";
  const harness = createStopGateDeps({
    env: { CODEX_COMPANION_STOP_GATE_MAX_BLOCKS: "2" },
    computeWorkingTreeFingerprint: () => fingerprint
  });

  const first = await evaluateStopReviewGateHook(
    { conversationId: "conv-loop", cwd: "/tmp/demo", terminationReason: "NO_TOOL_CALL", fullyIdle: true, continuationActive: false },
    harness.deps
  );
  assert.equal(first.decision, "continue");
  assert.match(first.reason, /Missing null guard/);
  assert.match(first.reason, /src\/app\.js:42-45/);
  assert.equal(harness.getReviewCalls(), 1);

  const sameDiff = await evaluateStopReviewGateHook(
    { conversationId: "conv-loop", cwd: "/tmp/demo", terminationReason: "NO_TOOL_CALL", fullyIdle: true, continuationActive: true },
    harness.deps
  );
  assert.deepEqual(sameDiff, { decision: "allow" });
  assert.equal(harness.getReviewCalls(), 1);

  fingerprint = "fp-2";
  const second = await evaluateStopReviewGateHook(
    { conversationId: "conv-loop", cwd: "/tmp/demo", terminationReason: "NO_TOOL_CALL", fullyIdle: true, continuationActive: true },
    harness.deps
  );
  assert.equal(second.decision, "continue");
  assert.equal(harness.getReviewCalls(), 2);

  fingerprint = "fp-3";
  const capped = await evaluateStopReviewGateHook(
    { conversationId: "conv-loop", cwd: "/tmp/demo", terminationReason: "NO_TOOL_CALL", fullyIdle: true, continuationActive: true },
    harness.deps
  );
  assert.deepEqual(capped, { decision: "allow" });
  assert.equal(harness.getReviewCalls(), 2);
});

test("Stop review gate allows on approve and fails open on malformed Codex output", async () => {
  const approved = createStopGateDeps({
    runAppServerTurn: async () => ({
      status: 0,
      finalMessage: JSON.stringify({ verdict: "approve", summary: "Looks good.", findings: [], next_steps: [] })
    })
  });
  assert.deepEqual(
    await evaluateStopReviewGateHook(
      { conversationId: "conv-ok", cwd: "/tmp/demo", terminationReason: "NO_TOOL_CALL", fullyIdle: true, continuationActive: false },
      approved.deps
    ),
    { decision: "allow" }
  );

  const malformed = createStopGateDeps({
    runAppServerTurn: async () => ({ status: 1, finalMessage: "not json", stderr: "broker unavailable" })
  });
  assert.deepEqual(
    await evaluateStopReviewGateHook(
      { conversationId: "conv-err", cwd: "/tmp/demo", terminationReason: "NO_TOOL_CALL", fullyIdle: true, continuationActive: false },
      malformed.deps
    ),
    { decision: "allow" }
  );
});

test("hooks.json registers only Stop review gate and has no PreToolUse hooks", () => {
  const hooksConfig = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "hooks.json"), "utf8"));
  for (const spec of Object.values(hooksConfig)) {
    assert.equal(spec.PreToolUse, undefined);
  }
  assert.ok(Array.isArray(hooksConfig["codex-stop-review-gate"].Stop));
  assert.ok(fs.existsSync(path.join(ROOT_DIR, "scripts", "stop-review-gate-hook.mjs")));
  assert.equal(fs.existsSync(path.join(ROOT_DIR, "scripts", "pre-tool-session-hook.mjs")), false);
});

test("resolveStateRoot ignores PLUGIN_DATA so setup and Stop hook share one state directory", () => {
  const prevStateDir = process.env.CODEX_COMPANION_STATE_DIR;
  const prevPluginData = process.env.PLUGIN_DATA;
  delete process.env.CODEX_COMPANION_STATE_DIR;
  process.env.PLUGIN_DATA = "/tmp/other-plugin-data";
  try {
    assert.equal(
      resolveStateRoot(),
      path.join(os.homedir(), ".gemini", "config", "plugin-data", "codex-plugin-agy", "state")
    );
  } finally {
    if (prevStateDir !== undefined) {
      process.env.CODEX_COMPANION_STATE_DIR = prevStateDir;
    }
    if (prevPluginData === undefined) {
      delete process.env.PLUGIN_DATA;
    } else {
      process.env.PLUGIN_DATA = prevPluginData;
    }
  }
});

test("Stop review gate skips when transcript is unavailable and respects per-session/write job isolation", async () => {
  const basePayload = {
    conversationId: "conv-b",
    cwd: "/tmp/demo",
    terminationReason: "NO_TOOL_CALL",
    fullyIdle: true,
    continuationActive: false
  };

  const missingTranscript = createStopGateDeps({
    inspectCurrentTurnTranscript: () => ({ available: false, hasWorkspaceEdits: false, endedWithManualReview: false })
  });
  assert.deepEqual(await evaluateStopReviewGateHook(basePayload, missingTranscript.deps), { decision: "allow" });
  assert.equal(missingTranscript.getReviewCalls(), 0);

  const otherReadOnlyJob = createStopGateDeps({
    listJobs: () => [{ id: "review-a", status: "running", pid: 1001, sessionId: "conv-a", write: false }]
  });
  const resWithOtherReview = await evaluateStopReviewGateHook(basePayload, otherReadOnlyJob.deps);
  assert.equal(resWithOtherReview.decision, "continue");
  assert.equal(otherReadOnlyJob.getReviewCalls(), 1);

  const otherWriteJob = createStopGateDeps({
    listJobs: () => [{ id: "task-a", status: "running", pid: 1002, sessionId: "conv-a", write: true }]
  });
  assert.deepEqual(await evaluateStopReviewGateHook(basePayload, otherWriteJob.deps), { decision: "allow" });
  assert.equal(otherWriteJob.getReviewCalls(), 0);

  const staleDeadWriteJob = createStopGateDeps({
    listJobs: () => [{ id: "task-dead", status: "running", pid: 999999, sessionId: "conv-a", write: true }],
    isProcessAlive: () => false
  });
  const resWithDeadJob = await evaluateStopReviewGateHook(basePayload, staleDeadWriteJob.deps);
  assert.equal(resWithDeadJob.decision, "continue");
  assert.equal(staleDeadWriteJob.getReviewCalls(), 1);

  const sameSessionJob = createStopGateDeps({
    listJobs: () => [{ id: "review-b", status: "running", pid: 1003, sessionId: "conv-b", write: false }]
  });
  assert.deepEqual(await evaluateStopReviewGateHook(basePayload, sameSessionJob.deps), { decision: "allow" });
  assert.equal(sameSessionJob.getReviewCalls(), 0);
});

test("isExplicitWriteShellCommand distinguishes piped read-only queries and safe redirects from write commands", () => {
  assert.equal(isExplicitWriteShellCommand("git diff --stat | head -n 20"), false);
  assert.equal(isExplicitWriteShellCommand("git diff > /dev/null"), false);
  assert.equal(isExplicitWriteShellCommand("git status 2>&1 | head"), false);
  assert.equal(isExplicitWriteShellCommand("npm test > /tmp/test.log"), false);
  assert.equal(isExplicitWriteShellCommand("rg \"rm -rf\" src/ 2>/dev/null | head"), false);
  assert.equal(isExplicitWriteShellCommand("echo \"a > b\""), false);
  assert.equal(isExplicitWriteShellCommand("echo hello > out.txt"), true);
  assert.equal(isExplicitWriteShellCommand("sed -i '' 's/a/b/' src/app.js"), true);
  assert.equal(isExplicitWriteShellCommand("prettier --write src/app.js"), true);
});

test("per-conversation stop gate state files do not overwrite each other", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cxc-gate-state-"));
  const stateDir = path.join(tmpDir, "state");
  const repoDir = path.join(tmpDir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });

  const prevStateDir = process.env.CODEX_COMPANION_STATE_DIR;
  process.env.CODEX_COMPANION_STATE_DIR = stateDir;
  try {
    saveConversationStopGateState(repoDir, "conv-1", { lastReviewedFingerprint: "fp-1", consecutiveBlocks: 1 });
    saveConversationStopGateState(repoDir, "conv-2", { lastReviewedFingerprint: "fp-2", consecutiveBlocks: 2 });

    assert.deepEqual(loadConversationStopGateState(repoDir, "conv-1"), {
      lastReviewedFingerprint: "fp-1",
      consecutiveBlocks: 1
    });
    assert.deepEqual(loadConversationStopGateState(repoDir, "conv-2"), {
      lastReviewedFingerprint: "fp-2",
      consecutiveBlocks: 2
    });
  } finally {
    if (prevStateDir === undefined) {
      delete process.env.CODEX_COMPANION_STATE_DIR;
    } else {
      process.env.CODEX_COMPANION_STATE_DIR = prevStateDir;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("git review context skips external symlinks and fingerprint tracks non-ASCII untracked files", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cxc-git-edge-"));
  const repoDir = path.join(tmpDir, "repo");
  const outsideSecret = path.join(tmpDir, "outside-secret.txt");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(outsideSecret, "TOP_SECRET_OUTSIDE_REPO_CONTENT\n", "utf8");

  try {
    spawnSync("git", ["init"], { cwd: repoDir, encoding: "utf8" });
    spawnSync("git", ["config", "core.quotePath", "true"], { cwd: repoDir, encoding: "utf8" });
    fs.symlinkSync(outsideSecret, path.join(repoDir, "leak-link.txt"));
    const chineseFile = path.join(repoDir, "中文说明.md");
    fs.writeFileSync(chineseFile, "第一版内容\n", "utf8");

    const state1 = getWorkingTreeState(repoDir);
    assert.ok(state1.untracked.includes("中文说明.md"));
    assert.ok(state1.untracked.includes("leak-link.txt"));

    const context = collectReviewContext(repoDir, { mode: "working-tree", label: "working tree diff", explicit: true }, { includeDiff: true });
    assert.equal(context.content.includes("TOP_SECRET_OUTSIDE_REPO_CONTENT"), false);
    assert.match(context.content, /skipped: symbolic link/);

    const fp1 = computeWorkingTreeFingerprint(repoDir, state1);
    fs.writeFileSync(chineseFile, "第二版内容\n", "utf8");
    const fp2 = computeWorkingTreeFingerprint(repoDir, getWorkingTreeState(repoDir));
    assert.notEqual(fp1, fp2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Stop review gate selects edited repository config in multi-repo workspaces", async () => {
  const repoA = "/tmp/multi-repo-a";
  const repoB = "/tmp/multi-repo-b";
  const transcript = writeTempTranscript([
    { type: "USER_INPUT", content: "修改 repoB 的校验逻辑" },
    { type: "PLANNER_RESPONSE", tool_calls: [{ name: "edit_file", args: { Path: JSON.stringify(`${repoB}/src/index.js`) } }] }
  ]);

  let reviewedRepo = null;
  try {
    const harness = createStopGateDeps({
      resolveWorkspaceRoot: (dir) => (dir.startsWith(repoB) ? repoB : repoA),
      getConfig: (root) => ({ stopReviewGate: root === repoB }),
      ensureGitRepository: (root) => root,
      inspectCurrentTurnTranscript,
      collectReviewContext: (cwd, target) => {
        reviewedRepo = cwd;
        return { cwd, repoRoot: cwd, target, collectionGuidance: "Use context.", content: "diff" };
      }
    });

    const result = await evaluateStopReviewGateHook(
      {
        conversationId: "conv-multi",
        cwd: repoA,
        workspacePaths: [repoA, repoB],
        transcriptPath: transcript.filePath,
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        continuationActive: false
      },
      harness.deps
    );
    assert.equal(result.decision, "continue");
    assert.equal(reviewedRepo, repoB);
    assert.equal(harness.getReviewCalls(), 1);
  } finally {
    fs.rmSync(transcript.dir, { recursive: true, force: true });
  }
});

test("computeWorkingTreeFingerprint returns null on buffer overflow and Stop gate does not deduplicate null fingerprints", async () => {
  const overflowError = Object.assign(new Error("stdout maxBuffer exceeded"), { code: "ENOBUFS" });
  const fp = computeWorkingTreeFingerprint("/tmp/demo", { untracked: [] }, {
    runCommand: (_cmd, args) => {
      if (args[0] === "diff") {
        return { status: null, stdout: "partial diff", error: overflowError };
      }
      return { status: 0, stdout: "", error: null };
    }
  });
  assert.equal(fp, null);

  const harness = createStopGateDeps({
    env: { CODEX_COMPANION_STOP_GATE_MAX_BLOCKS: "2" },
    computeWorkingTreeFingerprint: () => null
  });

  const first = await evaluateStopReviewGateHook(
    { conversationId: "conv-null-fp", cwd: "/tmp/demo", terminationReason: "NO_TOOL_CALL", fullyIdle: true, continuationActive: false },
    harness.deps
  );
  assert.equal(first.decision, "continue");
  assert.equal(harness.getReviewCalls(), 1);

  const second = await evaluateStopReviewGateHook(
    { conversationId: "conv-null-fp", cwd: "/tmp/demo", terminationReason: "NO_TOOL_CALL", fullyIdle: true, continuationActive: true },
    harness.deps
  );
  assert.equal(second.decision, "continue");
  assert.equal(harness.getReviewCalls(), 2);
});
