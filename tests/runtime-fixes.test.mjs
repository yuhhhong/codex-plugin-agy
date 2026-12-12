import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { evaluateStopReviewGateHook } from "../scripts/stop-review-gate-hook.mjs";
import { inspectCurrentTurnTranscript, isExplicitWriteShellCommand } from "../scripts/lib/stop-gate.mjs";
import { resolveReviewTarget } from "../scripts/lib/git.mjs";
import { buildSingleJobSnapshot, resolveCancelableJob, resolveResultJob } from "../scripts/lib/job-control.mjs";
import { runCommand, runCommandChecked } from "../scripts/lib/process.mjs";
import { renderJobStatusReport, renderStoredJobResult, renderTaskResult } from "../scripts/lib/render.mjs";
import { listJobs, upsertJob, writeJobFile } from "../scripts/lib/state.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const COMPANION_SCRIPT = path.join(ROOT_DIR, "scripts", "codex-companion.mjs");

function writeTempTranscript(lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cxc-fix-transcript-"));
  const filePath = path.join(dir, "transcript.jsonl");
  fs.writeFileSync(filePath, `${lines.map((item) => JSON.stringify(item)).join("\n")}\n`, "utf8");
  return { dir, filePath };
}

test("A1/A3/A4: stop-gate scopes task --write to target repo, allows /dev/null redirects, and catches editing codex-companion.mjs", () => {
  assert.equal(isExplicitWriteShellCommand("git diff>/dev/null"), false);
  assert.equal(isExplicitWriteShellCommand('git show HEAD > "/dev/null"'), false);

  const crossRepoTask = writeTempTranscript([
    { type: "USER_INPUT", content: "在 repoB 修一个问题" },
    {
      type: "PLANNER_RESPONSE",
      tool_calls: [
        {
          name: "run_command",
          args: { CommandLine: JSON.stringify("node scripts/codex-companion.mjs task --write --cwd /tmp/repo-b \"fix bug\"") }
        }
      ]
    }
  ]);
  try {
    const repoA = inspectCurrentTurnTranscript(crossRepoTask.filePath, "/tmp/repo-a", { defaultCwd: "/tmp/repo-a" });
    const repoB = inspectCurrentTurnTranscript(crossRepoTask.filePath, "/tmp/repo-b", { defaultCwd: "/tmp/repo-a" });
    assert.equal(repoA.hasWorkspaceEdits, false);
    assert.equal(repoB.hasWorkspaceEdits, true);
  } finally {
    fs.rmSync(crossRepoTask.dir, { recursive: true, force: true });
  }

  const editCompanion = writeTempTranscript([
    { type: "USER_INPUT", content: "替换脚本里的文本" },
    {
      type: "PLANNER_RESPONSE",
      tool_calls: [{ name: "run_command", args: { CommandLine: JSON.stringify("sed -i '' 's/foo/bar/' scripts/codex-companion.mjs") } }]
    }
  ]);
  try {
    const summary = inspectCurrentTurnTranscript(editCompanion.filePath, "/tmp/repo-a", { defaultCwd: "/tmp/repo-a" });
    assert.equal(summary.hasWorkspaceEdits, true);
  } finally {
    fs.rmSync(editCompanion.dir, { recursive: true, force: true });
  }
});

test("A2: Stop review gate reviews every gated repository modified in the same turn", async () => {
  const repoA = "/tmp/dual-repo-a";
  const repoB = "/tmp/dual-repo-b";
  const transcript = writeTempTranscript([
    { type: "USER_INPUT", content: "同时修改两个仓库" },
    {
      type: "PLANNER_RESPONSE",
      tool_calls: [
        { name: "edit_file", args: { Path: JSON.stringify(`${repoA}/src/a.js`) } },
        { name: "edit_file", args: { Path: JSON.stringify(`${repoB}/src/b.js`) } }
      ]
    }
  ]);

  const reviewedRepos = [];
  const stateMap = new Map();
  try {
    const result = await evaluateStopReviewGateHook(
      {
        conversationId: "conv-dual",
        cwd: repoA,
        workspacePaths: [repoA, repoB],
        transcriptPath: transcript.filePath,
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        continuationActive: false
      },
      {
        resolveWorkspaceRoot: (dir) => (dir.startsWith(repoB) ? repoB : repoA),
        getConfig: () => ({ stopReviewGate: true }),
        listJobs: () => [],
        isProcessAlive: () => true,
        ensureGitRepository: (root) => root,
        getWorkingTreeState: () => ({ staged: [], unstaged: ["src/x.js"], untracked: [], isDirty: true }),
        inspectCurrentTurnTranscript,
        computeWorkingTreeFingerprint: (root) => `fp-${root}`,
        loadConversationStopGateState: (root, key) => stateMap.get(`${root}:${key}`) ?? {},
        saveConversationStopGateState: (root, key, next) => stateMap.set(`${root}:${key}`, next),
        getCodexAvailability: () => ({ available: true }),
        collectReviewContext: (cwd, target) => ({ cwd, repoRoot: cwd, target, collectionGuidance: "Use context.", content: "diff" }),
        runAppServerTurn: async (cwd) => {
          reviewedRepos.push(cwd);
          return {
            status: 0,
            finalMessage: JSON.stringify({
              verdict: "needs-attention",
              summary: `Bug in ${cwd}`,
              findings: [{ severity: "high", title: "Defect", body: "Broken.", file: "src/x.js", line_start: 1, line_end: 1, confidence: 0.9, recommendation: "Fix it." }],
              next_steps: []
            })
          };
        }
      }
    );

    assert.equal(result.decision, "continue");
    assert.deepEqual(reviewedRepos, [repoA, repoB]);
    assert.match(result.reason, /dual-repo-a/);
    assert.match(result.reason, /dual-repo-b/);
  } finally {
    fs.rmSync(transcript.dir, { recursive: true, force: true });
  }
});

test("B2/B25: single-arg prompt does not trigger --write and active task blocks resume candidate", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cxc-b2-b25-"));
  const stateDir = path.join(tmpDir, "state");
  const repoDir = path.join(tmpDir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });

  const prevStateDir = process.env.CODEX_COMPANION_STATE_DIR;
  process.env.CODEX_COMPANION_STATE_DIR = stateDir;
  try {
    // B2: single positional string containing --write and --add-dir must NOT be re-tokenized as flags
    const res = spawnSync(
      process.execPath,
      [COMPANION_SCRIPT, "task", "--add-dir /nonexistent-dir --write"],
      { env: { PATH: path.dirname(process.execPath), CODEX_COMPANION_STATE_DIR: stateDir }, encoding: "utf8" }
    );
    // If re-tokenized, resolveWritableRoots throws "--add-dir path does not exist" before ensureCodexAvailable.
    assert.equal(res.stderr.includes("--add-dir path does not exist"), false);
    assert.match(res.stderr, /Codex CLI is not installed/);

    // B25: active task blocks resume candidate for same session
    upsertJob(repoDir, {
      id: "task-done",
      kind: "task",
      jobClass: "task",
      status: "completed",
      threadId: "thread-done",
      workspaceRoot: repoDir,
      sessionId: "conv-active"
    });
    upsertJob(repoDir, {
      id: "task-running",
      kind: "task",
      jobClass: "task",
      status: "running",
      workspaceRoot: repoDir,
      sessionId: "conv-active"
    });

    const candidateRes = spawnSync(
      process.execPath,
      [COMPANION_SCRIPT, "--session-id", "conv-active", "task-resume-candidate", "--cwd", repoDir, "--json"],
      { env: { ...process.env, CODEX_COMPANION_STATE_DIR: stateDir }, encoding: "utf8" }
    );
    assert.equal(candidateRes.status, 0, candidateRes.stderr);
    const parsed = JSON.parse(candidateRes.stdout);
    assert.equal(parsed.available, false);
    assert.equal(parsed.blockedByActiveJobId, "task-running");
  } finally {
    if (prevStateDir === undefined) {
      delete process.env.CODEX_COMPANION_STATE_DIR;
    } else {
      process.env.CODEX_COMPANION_STATE_DIR = prevStateDir;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("B6/B14/B16: active jobs survive 50-job pruning and short prefixes cannot cross session boundaries", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cxc-b6-b16-"));
  const stateDir = path.join(tmpDir, "state");
  const repoDir = path.join(tmpDir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });

  const prevStateDir = process.env.CODEX_COMPANION_STATE_DIR;
  process.env.CODEX_COMPANION_STATE_DIR = stateDir;
  try {
    writeJobFile(repoDir, "task-active-old", { id: "task-active-old", status: "running" });
    upsertJob(repoDir, {
      id: "task-active-old",
      kind: "task",
      jobClass: "task",
      status: "running",
      workspaceRoot: repoDir,
      sessionId: "conv-b",
      updatedAt: "2020-01-01T00:00:00.000Z"
    });
    for (let i = 0; i < 55; i += 1) {
      upsertJob(repoDir, {
        id: `task-term-${String(i).padStart(2, "0")}`,
        kind: "task",
        jobClass: "task",
        status: "completed",
        workspaceRoot: repoDir,
        sessionId: "conv-b"
      });
    }

    const jobs = listJobs(repoDir);
    assert.ok(jobs.some((j) => j.id === "task-active-old"));

    // B16: conv-a cannot match conv-b's job using a short prefix, but CAN match with exact full id
    assert.throws(() => resolveCancelableJob(repoDir, "task-active", { env: { CODEX_COMPANION_SESSION_ID: "conv-a" } }));
    const exactCancel = resolveCancelableJob(repoDir, "task-active-old", { env: { CODEX_COMPANION_SESSION_ID: "conv-a" } });
    assert.equal(exactCancel.job.id, "task-active-old");

    assert.throws(() => resolveResultJob(repoDir, "task-term-5", { env: { CODEX_COMPANION_SESSION_ID: "conv-a" } }));
    const exactResult = resolveResultJob(repoDir, "task-term-54", { env: { CODEX_COMPANION_SESSION_ID: "conv-a" } });
    assert.equal(exactResult.job.id, "task-term-54");

    assert.throws(() => buildSingleJobSnapshot(repoDir, "task-active", { env: { CODEX_COMPANION_SESSION_ID: "conv-a" } }));
    assert.equal(
      buildSingleJobSnapshot(repoDir, "task-active-old", { env: { CODEX_COMPANION_SESSION_ID: "conv-a" } }).job.id,
      "task-active-old"
    );
  } finally {
    if (prevStateDir === undefined) {
      delete process.env.CODEX_COMPANION_STATE_DIR;
    } else {
      process.env.CODEX_COMPANION_STATE_DIR = prevStateDir;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("B17/B20/B21/B26: subdir git review target, failed task error rendering, signal failure, and non-resumable reviews", () => {
  // B17: untracked file in sibling subdir is detected when running from subdir
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cxc-b17-"));
  const subA = path.join(tmpDir, "a");
  const subB = path.join(tmpDir, "b");
  fs.mkdirSync(subA, { recursive: true });
  fs.mkdirSync(subB, { recursive: true });
  try {
    spawnSync("git", ["init"], { cwd: tmpDir, encoding: "utf8" });
    fs.writeFileSync(path.join(subB, "new-file.txt"), "hello\n", "utf8");
    const target = resolveReviewTarget(subA, { scope: "auto" });
    assert.equal(target.mode, "working-tree");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // B20: failed task displays failureMessage rather than stale commentary rawOutput
  assert.equal(
    renderTaskResult({ status: 1, rawOutput: "Working on step 1...", failureMessage: "Rate limit exceeded" }, {}),
    "Rate limit exceeded\n"
  );
  const storedFailed = renderStoredJobResult(
    { id: "task-1", status: "failed", jobClass: "task", threadId: "th-1" },
    { status: "failed", jobClass: "task", threadId: "th-1", result: { rawOutput: "Commentary", failureMessage: "Actual failure" } }
  );
  assert.match(storedFailed, /Actual failure/);
  assert.equal(storedFailed.includes("Commentary"), false);

  // B26: review jobs do not emit `codex resume` command while task jobs do
  const reviewStatus = renderJobStatusReport({ id: "rev-1", status: "completed", jobClass: "review", kindLabel: "review", threadId: "th-rev" });
  assert.equal(reviewStatus.includes("codex resume"), false);
  const reviewResult = renderStoredJobResult(
    { id: "rev-1", status: "completed", jobClass: "review", threadId: "th-rev" },
    { jobClass: "review", threadId: "th-rev", result: { codex: { stdout: "LGTM" } } }
  );
  assert.equal(reviewResult.includes("codex resume"), false);
  assert.match(storedFailed, /codex resume th-1/);

  // B21: signal-terminated command returns status=null with signal and throws in runCommandChecked
  const sigRes = runCommand(process.execPath, ["-e", "process.kill(process.pid, 'SIGTERM')"]);
  assert.equal(sigRes.status, null);
  assert.equal(sigRes.signal, "SIGTERM");
  assert.throws(() => runCommandChecked(process.execPath, ["-e", "process.kill(process.pid, 'SIGTERM')"]), /signal=SIGTERM/);
});

test("Stop hook runs when invoked through symlink path and scopes manual review exemption per repo", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cxc-symlink-hook-"));
  const linkPath = path.join(tmpDir, "stop-review-gate-hook.mjs");
  const realHookPath = path.join(ROOT_DIR, "scripts", "stop-review-gate-hook.mjs");
  fs.symlinkSync(realHookPath, linkPath);

  const repoA = "/tmp/manual-review-repo-a";
  const repoB = "/tmp/manual-review-repo-b";
  const transcript = writeTempTranscript([
    { type: "USER_INPUT", content: "修改 repoA 后再手动审查 repoB" },
    {
      type: "PLANNER_RESPONSE",
      tool_calls: [
        { name: "edit_file", args: { Path: JSON.stringify(`${repoA}/src/a.js`) } },
        {
          name: "run_command",
          args: { CommandLine: JSON.stringify(`node scripts/codex-companion.mjs review --cwd ${repoB} --wait`) }
        }
      ]
    }
  ]);

  try {
    const cliRes = spawnSync(process.execPath, [linkPath], {
      input: JSON.stringify({ conversationId: "conv-sym", cwd: tmpDir }),
      encoding: "utf8"
    });
    assert.equal(cliRes.status, 0, cliRes.stderr);
    assert.deepEqual(JSON.parse(cliRes.stdout.trim()), { decision: "allow" });

    let reviewedRepo = null;
    const gateRes = await evaluateStopReviewGateHook(
      {
        conversationId: "conv-cross-review",
        cwd: repoA,
        workspacePaths: [repoA, repoB],
        transcriptPath: transcript.filePath,
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        continuationActive: false
      },
      {
        resolveWorkspaceRoot: (dir) => (dir.startsWith(repoB) ? repoB : repoA),
        getConfig: () => ({ stopReviewGate: true }),
        listJobs: () => [],
        isProcessAlive: () => true,
        ensureGitRepository: (root) => root,
        getWorkingTreeState: () => ({ staged: [], unstaged: ["src/a.js"], untracked: [], isDirty: true }),
        inspectCurrentTurnTranscript,
        computeWorkingTreeFingerprint: () => "fp-cross-review",
        loadConversationStopGateState: () => ({}),
        saveConversationStopGateState: () => ({}),
        getCodexAvailability: () => ({ available: true }),
        collectReviewContext: (cwd, target) => {
          reviewedRepo = cwd;
          return { cwd, repoRoot: cwd, target, collectionGuidance: "Use context.", content: "diff" };
        },
        runAppServerTurn: async () => ({
          status: 0,
          finalMessage: JSON.stringify({
            verdict: "needs-attention",
            summary: "Issue in repoA",
            findings: [{ severity: "medium", title: "Bug", body: "Broken.", file: "src/a.js", line_start: 1, line_end: 1, confidence: 0.9, recommendation: "Fix." }],
            next_steps: []
          })
        })
      }
    );
    assert.equal(gateRes.decision, "continue");
    assert.equal(reviewedRepo, repoA);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(transcript.dir, { recursive: true, force: true });
  }
});

test("Stop hook preserves first repo block when second repo throws and tracks git -C cross-repo shell writes", async () => {
  const repoA = "/tmp/err-iso-repo-a";
  const repoB = "/tmp/err-iso-repo-b";
  const dualTranscript = writeTempTranscript([
    { type: "USER_INPUT", content: "修改两个仓库" },
    {
      type: "PLANNER_RESPONSE",
      tool_calls: [
        { name: "edit_file", args: { Path: JSON.stringify(`${repoA}/src/a.js`) } },
        { name: "edit_file", args: { Path: JSON.stringify(`${repoB}/src/b.js`) } }
      ]
    }
  ]);

  const gitCTranscript = writeTempTranscript([
    { type: "USER_INPUT", content: "在 repoB 应用补丁" },
    {
      type: "PLANNER_RESPONSE",
      tool_calls: [
        { name: "run_command", args: { CommandLine: JSON.stringify(`git -C ${repoB} apply fix.patch`) } }
      ]
    }
  ]);

  try {
    const dualRes = await evaluateStopReviewGateHook(
      {
        conversationId: "conv-err-iso",
        cwd: repoA,
        workspacePaths: [repoA, repoB],
        transcriptPath: dualTranscript.filePath,
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        continuationActive: false
      },
      {
        resolveWorkspaceRoot: (dir) => (dir.startsWith(repoB) ? repoB : repoA),
        getConfig: () => ({ stopReviewGate: true }),
        listJobs: () => [],
        isProcessAlive: () => true,
        ensureGitRepository: (root) => root,
        getWorkingTreeState: () => ({ staged: [], unstaged: ["src/a.js"], untracked: [], isDirty: true }),
        inspectCurrentTurnTranscript,
        computeWorkingTreeFingerprint: (root) => `fp-${root}`,
        loadConversationStopGateState: () => ({}),
        saveConversationStopGateState: () => ({}),
        getCodexAvailability: () => ({ available: true }),
        collectReviewContext: (cwd, target) => ({ cwd, repoRoot: cwd, target, collectionGuidance: "Use context.", content: "diff" }),
        runAppServerTurn: async (cwd) => {
          if (cwd === repoB) {
            throw new Error("simulated broker failure on repoB");
          }
          return {
            status: 0,
            finalMessage: JSON.stringify({
              verdict: "needs-attention",
              summary: "Bug in repoA",
              findings: [{ severity: "high", title: "Defect A", body: "Broken.", file: "src/a.js", line_start: 1, line_end: 1, confidence: 0.9, recommendation: "Fix." }],
              next_steps: []
            })
          };
        }
      }
    );
    assert.equal(dualRes.decision, "continue");
    assert.match(dualRes.reason, /Defect A/);

    const repoASummary = inspectCurrentTurnTranscript(gitCTranscript.filePath, repoA, { defaultCwd: repoA });
    const repoBSummary = inspectCurrentTurnTranscript(gitCTranscript.filePath, repoB, { defaultCwd: repoA });
    assert.equal(repoASummary.hasWorkspaceEdits, false);
    assert.equal(repoBSummary.hasWorkspaceEdits, true);
    assert.ok(repoBSummary.editedPaths.includes(repoB));
  } finally {
    fs.rmSync(dualTranscript.dir, { recursive: true, force: true });
    fs.rmSync(gitCTranscript.dir, { recursive: true, force: true });
  }
});
