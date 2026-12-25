import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { evaluateStopReviewGateHook } from "../scripts/stop-review-gate-hook.mjs";
import { inspectCurrentTurnTranscript, isExplicitWriteShellCommand } from "../scripts/lib/stop-gate.mjs";
import { createBrokerStreamTracker } from "../scripts/app-server-broker.mjs";
import { captureTurn } from "../scripts/lib/codex.mjs";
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

test("review/start nested turn/started does not overwrite root turnId or drop subsequent events", async () => {
  let handler = null;
  const mockClient = {
    notificationHandler: null,
    setNotificationHandler(fn) {
      handler = fn;
      this.notificationHandler = fn;
    }
  };

  const progressUpdates = [];
  const mainThreadId = "thread-review-1";
  const rootTurnId = "turn-root-A";
  const nestedTurnId = "turn-nested-B";

  const capturePromise = captureTurn(
    mockClient,
    mainThreadId,
    async () => ({
      reviewThreadId: mainThreadId,
      turn: { id: rootTurnId, rootTurnId: null, status: "inProgress" }
    }),
    {
      onProgress(update) {
        progressUpdates.push(update);
      },
      onResponse(response, state) {
        if (response.reviewThreadId) {
          state.threadIds.add(response.reviewThreadId);
        }
      }
    }
  );

  // 等待 startRequest resolve 并完成 handler 绑定
  await new Promise((resolve) => setImmediate(resolve));

  handler({
    method: "item/started",
    params: { threadId: mainThreadId, turnId: rootTurnId, item: { type: "enteredReviewMode", id: "item-1", review: "current changes" } }
  });
  handler({
    method: "turn/started",
    params: { threadId: mainThreadId, turn: { id: nestedTurnId, rootTurnId, status: "inProgress" } }
  });
  // 不相关的 turn 事件仍应被过滤
  handler({
    method: "item/completed",
    params: { threadId: mainThreadId, turnId: "turn-unrelated", item: { type: "commandExecution", id: "cmd-ignore", command: "echo ignore", status: "completed", exitCode: 0 } }
  });
  // 后续挂在主 turnId 下的命令与审核结果必须被保留
  handler({
    method: "item/completed",
    params: { threadId: mainThreadId, turnId: rootTurnId, item: { type: "commandExecution", id: "cmd-1", command: "git diff", status: "completed", exitCode: 0 } }
  });
  // 若嵌套子 turn 提前发出 turn/completed，不应截断主 turn
  handler({
    method: "turn/completed",
    params: { threadId: mainThreadId, turn: { id: nestedTurnId, rootTurnId, status: "completed" } }
  });
  handler({
    method: "item/completed",
    params: { threadId: mainThreadId, turnId: rootTurnId, item: { type: "exitedReviewMode", id: "item-2", review: "Review findings body" } }
  });
  handler({
    method: "turn/completed",
    params: { threadId: mainThreadId, turn: { id: rootTurnId, rootTurnId, status: "completed" } }
  });

  const turnState = await capturePromise;
  assert.equal(turnState.turnId, rootTurnId);
  assert.equal(turnState.finalTurn?.id, rootTurnId);
  assert.equal(turnState.finalTurn?.status, "completed");
  assert.equal(turnState.reviewText, "Review findings body");
  assert.equal(turnState.commandExecutions.length, 1);
  assert.equal(turnState.commandExecutions[0].id, "cmd-1");

  const reportedTurnIds = progressUpdates.filter((u) => typeof u === "object" && u?.turnId).map((u) => u.turnId);
  assert.ok(reportedTurnIds.length > 0);
  assert.equal(reportedTurnIds.every((id) => id === rootTurnId), true);
});

test("broker stream routing and captureTurn survive nested final_answer and rootTurnId-less nested turn/completed", async () => {
  const tracker = createBrokerStreamTracker();
  const fakeSocket = { id: "sock-1" };
  let clientHandler = null;
  const mockClient = {
    notificationHandler: null,
    setNotificationHandler(fn) {
      clientHandler = fn;
      this.notificationHandler = fn;
    }
  };

  const mainThreadId = "thread-broker-review";
  const rootTurnId = "turn-main-A";
  const nestedTurnId = "turn-child-B";
  const deliver = (_socket, message) => {
    if (clientHandler) {
      clientHandler(message);
    }
  };

  const capturePromise = captureTurn(
    mockClient,
    mainThreadId,
    async () => {
      tracker.beginRequest(fakeSocket, true);
      const response = {
        reviewThreadId: mainThreadId,
        turn: { id: rootTurnId, rootTurnId: null, status: "inProgress" }
      };
      tracker.beginStream(fakeSocket, "review/start", { threadId: mainThreadId }, response);
      tracker.endRequest(fakeSocket);
      return response;
    },
    {
      onResponse(response, state) {
        if (response.reviewThreadId) {
          state.threadIds.add(response.reviewThreadId);
        }
      }
    }
  );

  await new Promise((resolve) => setImmediate(resolve));

  // 嵌套子 turn 启动，随后发出 final_answer 和不带 rootTurnId 的 turn/completed
  const startedRes = tracker.routeNotification(
    { method: "turn/started", params: { threadId: mainThreadId, turn: { id: nestedTurnId, rootTurnId, status: "inProgress" } } },
    deliver
  );
  assert.equal(startedRes.streamCompleted, false);

  tracker.routeNotification(
    {
      method: "item/completed",
      params: {
        threadId: mainThreadId,
        turnId: nestedTurnId,
        item: { type: "agentMessage", id: "msg-nested", phase: "final_answer", text: "nested final draft" }
      }
    },
    deliver
  );

  const nestedCompletedRes = tracker.routeNotification(
    { method: "turn/completed", params: { threadId: mainThreadId, turn: { id: nestedTurnId, status: "completed" } } },
    deliver
  );
  assert.equal(nestedCompletedRes.streamCompleted, false);
  assert.equal(tracker.activeStreamSocket, fakeSocket);

  // 等待超过 scheduleInferredCompletion 的 250ms 窗口，确认主 turn 未被误判提前结束
  let settledEarly = false;
  capturePromise.then(() => {
    settledEarly = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 320));
  assert.equal(settledEarly, false);

  // 主 turn 后续输出 review 结果并完成，broker 此时应转发并释放流
  tracker.routeNotification(
    {
      method: "item/completed",
      params: { threadId: mainThreadId, turnId: rootTurnId, item: { type: "exitedReviewMode", id: "item-exit", review: "Main review result" } }
    },
    deliver
  );
  const mainCompletedRes = tracker.routeNotification(
    { method: "turn/completed", params: { threadId: mainThreadId, turn: { id: rootTurnId, rootTurnId, status: "completed" } } },
    deliver
  );
  assert.equal(mainCompletedRes.streamCompleted, true);
  assert.equal(tracker.activeStreamSocket, null);

  const turnState = await capturePromise;
  assert.equal(turnState.turnId, rootTurnId);
  assert.equal(turnState.finalTurn?.id, rootTurnId);
  assert.equal(turnState.reviewText, "Main review result");
  assert.equal(turnState.finalAnswerMessage, "");
});

test("unstarted nested rootTurnId events and foreign-root turn notifications do not prematurely finish or break broker stream", async () => {
  const tracker = createBrokerStreamTracker();
  const fakeSocket = { id: "sock-2" };
  let clientHandler = null;
  const mockClient = {
    notificationHandler: null,
    setNotificationHandler(fn) {
      clientHandler = fn;
      this.notificationHandler = fn;
    }
  };

  const mainThreadId = "thread-edge-review";
  const rootTurnId = "turn-main-root";
  const deliver = (_socket, message) => {
    if (clientHandler) {
      clientHandler(message);
    }
  };

  const capturePromise = captureTurn(
    mockClient,
    mainThreadId,
    async () => {
      tracker.beginRequest(fakeSocket, true);
      const response = {
        reviewThreadId: mainThreadId,
        turn: { id: rootTurnId, rootTurnId: null, status: "inProgress" }
      };
      tracker.beginStream(fakeSocket, "review/start", { threadId: mainThreadId }, response);
      tracker.endRequest(fakeSocket);
      return response;
    },
    {
      onResponse(response, state) {
        if (response.reviewThreadId) {
          state.threadIds.add(response.reviewThreadId);
        }
      }
    }
  );

  await new Promise((resolve) => setImmediate(resolve));

  // 1. 未收到 turn/started 的嵌套 item/completed（携带 params.rootTurnId）发出 final_answer，不得触发推断完成
  tracker.routeNotification(
    {
      method: "item/completed",
      params: {
        threadId: mainThreadId,
        turnId: "turn-unstarted-child",
        rootTurnId,
        item: { type: "agentMessage", id: "msg-unstarted", phase: "final_answer", text: "unstarted nested answer" }
      }
    },
    deliver
  );

  // 2. 未收到 turn/started 的嵌套 turn/completed，无论根 ID 位于 params.rootTurnId 还是完全缺失，broker 与客户端都应忽略
  const unstartedCompleted = tracker.routeNotification(
    {
      method: "turn/completed",
      params: {
        threadId: mainThreadId,
        rootTurnId,
        turn: { id: "turn-unstarted-child", status: "completed" }
      }
    },
    deliver
  );
  assert.equal(unstartedCompleted.streamCompleted, false);
  assert.equal(tracker.activeStreamSocket, fakeSocket);

  const unstartedNoRootCompleted = tracker.routeNotification(
    {
      method: "turn/completed",
      params: {
        threadId: mainThreadId,
        turn: { id: "turn-unstarted-no-root", status: "completed" }
      }
    },
    deliver
  );
  assert.equal(unstartedNoRootCompleted.streamCompleted, false);
  assert.equal(tracker.activeStreamSocket, fakeSocket);

  // 3. 明确指向其他根任务的 turn/started 及其后续完成通知，不得污染跟踪集合或结束当前主 turn
  tracker.routeNotification(
    {
      method: "turn/started",
      params: {
        threadId: mainThreadId,
        turn: { id: "turn-other-child", rootTurnId: "turn-other-root", status: "inProgress" }
      }
    },
    deliver
  );
  const foreignCompleted = tracker.routeNotification(
    {
      method: "turn/completed",
      params: {
        threadId: mainThreadId,
        turn: { id: "turn-other-root", rootTurnId: "turn-other-root", status: "completed" }
      }
    },
    deliver
  );
  assert.equal(foreignCompleted.streamCompleted, false);
  assert.equal(tracker.activeStreamSocket, fakeSocket);

  let settledEarly = false;
  capturePromise.then(() => {
    settledEarly = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 320));
  assert.equal(settledEarly, false);

  // 主 turn 正常输出 reviewText 并结束
  tracker.routeNotification(
    {
      method: "item/completed",
      params: {
        threadId: mainThreadId,
        turnId: rootTurnId,
        item: { type: "exitedReviewMode", id: "exit-main", review: "Final verified review" }
      }
    },
    deliver
  );
  const mainCompleted = tracker.routeNotification(
    {
      method: "turn/completed",
      params: {
        threadId: mainThreadId,
        turn: { id: rootTurnId, rootTurnId, status: "completed" }
      }
    },
    deliver
  );
  assert.equal(mainCompleted.streamCompleted, true);
  assert.equal(tracker.activeStreamSocket, null);

  const turnState = await capturePromise;
  assert.equal(turnState.turnId, rootTurnId);
  assert.equal(turnState.finalTurn?.id, rootTurnId);
  assert.equal(turnState.reviewText, "Final verified review");
  assert.equal(turnState.finalAnswerMessage, "");
});

test("subagent active turn tracking requires all active subagent turns to complete before inferred completion", async () => {
  let handler = null;
  const mockClient = {
    notificationHandler: null,
    setNotificationHandler(fn) {
      handler = fn;
      this.notificationHandler = fn;
    }
  };

  const mainThreadId = "thread-main-sub";
  const mainTurnId = "turn-main-1";
  const subThreadId = "thread-sub-1";

  const capturePromise = captureTurn(mockClient, mainThreadId, async () => ({
    turn: { id: mainTurnId, status: "inProgress" }
  }));
  await new Promise((resolve) => setImmediate(resolve));

  handler({ method: "thread/started", params: { thread: { id: subThreadId, name: "worker" } } });
  handler({ method: "turn/started", params: { threadId: subThreadId, turn: { id: "sub-turn-A", status: "inProgress" } } });
  handler({ method: "turn/started", params: { threadId: subThreadId, turn: { id: "sub-turn-B", status: "inProgress" } } });
  handler({
    method: "item/completed",
    params: {
      threadId: mainThreadId,
      turnId: mainTurnId,
      item: { type: "agentMessage", id: "msg-main", phase: "final_answer", text: "Done." }
    }
  });
  // sub-turn-A 结束但 sub-turn-B 仍活跃，不应触发 250ms 推断完成
  handler({ method: "turn/completed", params: { threadId: subThreadId, turn: { id: "sub-turn-A", status: "completed" } } });

  let settled = false;
  capturePromise.then(() => {
    settled = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 320));
  assert.equal(settled, false);

  // sub-turn-B 结束后，推断完成正常触发
  handler({ method: "turn/completed", params: { threadId: subThreadId, turn: { id: "sub-turn-B", status: "completed" } } });
  const turnState = await capturePromise;
  assert.equal(turnState.finalAnswerMessage, "Done.");
  assert.equal(turnState.finalTurn?.status, "completed");
});
