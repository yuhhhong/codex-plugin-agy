import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import { parseBrokerEndpoint } from "../scripts/lib/broker-endpoint.mjs";
import {
  HOST_LAUNCHER_DISABLE_ENV,
  listActiveLauncherRecords,
  requestHostLaunch,
  startHostLauncher,
  trySpawnWorkerViaHost
} from "../scripts/lib/host-launcher.mjs";
import { buildStatusSnapshot, reconcileDeadJobs } from "../scripts/lib/job-control.mjs";
import { readProcessInfo, resolveWindowsSpawnSpec, terminateProcessTree } from "../scripts/lib/process.mjs";
import { listJobs, readJobFile, resolveJobFile, resolveJobLogFile, upsertJob, writeJobFile } from "../scripts/lib/state.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sendRawLauncherLine(endpoint, line) {
  return new Promise((resolve, reject) => {
    const target = parseBrokerEndpoint(endpoint);
    const socket = net.createConnection({ path: target.path });
    let buf = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${line}\n`));
    socket.on("data", (chunk) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl !== -1) {
        socket.destroy();
        resolve(JSON.parse(buf.slice(0, nl)));
      }
    });
    socket.on("error", reject);
  });
}

test("host launcher authenticates requests, enforces allowlist, delegates worker spawn, and cleans up on close", async () => {
  const prevStateDir = process.env.CODEX_COMPANION_STATE_DIR;
  const tmpDir = makeTempDir("cxa-launcher-test-");
  const stateDir = path.join(tmpDir, "state");
  const wsDir = path.join(tmpDir, "workspace");
  fs.mkdirSync(wsDir, { recursive: true });
  process.env.CODEX_COMPANION_STATE_DIR = stateDir;

  const launcher = await startHostLauncher();
  try {
    const activeRecords = listActiveLauncherRecords();
    assert.equal(activeRecords.length, 1);
    assert.equal(activeRecords[0].pid, process.pid);

    // 未携带正确 token 必须被拒绝。
    const unauth = await sendRawLauncherLine(launcher.endpoint, JSON.stringify({ token: "wrong-token", action: "ping" }));
    assert.equal(unauth.ok, false);

    // 正常客户端 ping 应成功。
    const ping = await requestHostLaunch("ping", {});
    assert.equal(ping?.ok, true);
    assert.equal(ping?.pid, process.pid);

    // 禁用环境变量开启时应直接跳过宿主启动器。
    const disabled = await requestHostLaunch("ping", {}, { env: { [HOST_LAUNCHER_DISABLE_ENV]: "1" } });
    assert.equal(disabled, null);

    // 白名单外的子命令必须拒绝。
    const badSub = await sendRawLauncherLine(
      launcher.endpoint,
      JSON.stringify({ token: activeRecords[0].token, action: "spawn-worker", params: { workerSubcommand: "arbitrary", cwd: wsDir, jobId: "job-1" } })
    );
    assert.equal(badSub.ok, false);

    // 委托启动一个缺少 job 文件的 worker：应成功返回 pid，且启动期报错写入 logFile。
    const logFile = resolveJobLogFile(wsDir, "job-missing-1");
    fs.writeFileSync(logFile, "", "utf8");
    const spawned = await trySpawnWorkerViaHost({ workerSubcommand: "task-worker", cwd: wsDir, jobId: "job-missing-1", logFile });
    assert.equal(spawned?.delegated, true);
    assert.ok(Number.isInteger(spawned?.pid) && spawned.pid > 0);

    // 等待短命失败 worker 将 stderr 写入日志。
    await new Promise((resolve) => setTimeout(resolve, 600));
    const logContent = fs.readFileSync(logFile, "utf8");
    assert.match(logContent, /No stored job found for job-missing-1/i);
  } finally {
    await launcher.close();
    assert.equal(fs.existsSync(launcher.recordFile), false);
    if (prevStateDir === undefined) {
      delete process.env.CODEX_COMPANION_STATE_DIR;
    } else {
      process.env.CODEX_COMPANION_STATE_DIR = prevStateDir;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("reconcileDeadJobs marks dead queued/running jobs failed with frozen duration and skips alive/cancelling jobs", () => {
  const prevStateDir = process.env.CODEX_COMPANION_STATE_DIR;
  const tmpDir = makeTempDir("cxa-reconcile-test-");
  const stateDir = path.join(tmpDir, "state");
  const wsDir = path.join(tmpDir, "repo");
  fs.mkdirSync(wsDir, { recursive: true });
  process.env.CODEX_COMPANION_STATE_DIR = stateDir;

  try {
    const logFile = resolveJobLogFile(wsDir, "task-dead-q");
    fs.writeFileSync(logFile, "[2026-12-19T10:00:00.000Z] Queued for background execution.\n", "utf8");
    const deadJob = {
      id: "task-dead-q",
      kind: "task",
      jobClass: "task",
      title: "Codex Task",
      workspaceRoot: wsDir,
      status: "queued",
      phase: "queued",
      pid: 99999991,
      logFile,
      createdAt: "2026-12-19T10:00:00.000Z",
      updatedAt: "2026-12-19T10:00:05.000Z"
    };
    writeJobFile(wsDir, deadJob.id, deadJob);
    upsertJob(wsDir, deadJob);

    upsertJob(wsDir, {
      id: "task-alive-r",
      kind: "task",
      jobClass: "task",
      title: "Alive Task",
      workspaceRoot: wsDir,
      status: "running",
      phase: "running",
      pid: process.pid
    });

    upsertJob(wsDir, {
      id: "task-cancelling",
      kind: "task",
      jobClass: "task",
      title: "Cancelling Task",
      workspaceRoot: wsDir,
      status: "running",
      phase: "running",
      pid: 99999992,
      cancelRequestedAt: "2026-12-19T10:00:02.000Z"
    });

    reconcileDeadJobs(wsDir, { isAlive: (pid) => pid === process.pid });

    const jobs = listJobs(wsDir);
    const deadAfter = jobs.find((j) => j.id === "task-dead-q");
    assert.equal(deadAfter.status, "failed");
    assert.equal(deadAfter.phase, "failed");
    assert.equal(deadAfter.pid, null);
    assert.match(deadAfter.errorMessage, /99999991/);

    const storedDead = readJobFile(resolveJobFile(wsDir, "task-dead-q"));
    assert.equal(storedDead.status, "failed");
    assert.match(fs.readFileSync(logFile, "utf8"), /99999991/);

    assert.equal(jobs.find((j) => j.id === "task-alive-r").status, "running");
    assert.equal(jobs.find((j) => j.id === "task-cancelling").status, "running");

    const statusSnap = buildStatusSnapshot(wsDir, { isAlive: (pid) => pid === process.pid });
    assert.equal(statusSnap.running.some((j) => j.id === "task-dead-q"), false);
  } finally {
    if (prevStateDir === undefined) {
      delete process.env.CODEX_COMPANION_STATE_DIR;
    } else {
      process.env.CODEX_COMPANION_STATE_DIR = prevStateDir;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Windows process helpers handle localized taskkill, ignore SHELL env, and batch PowerShell inspection", () => {
  const seenTaskkillOpts = [];
  const zhRes = terminateProcessTree(88888, {
    platform: "win32",
    isAliveImpl: () => false,
    runCommandImpl: (_cmd, _args, opts) => {
      seenTaskkillOpts.push(opts);
      return { status: 128, stdout: "", stderr: '错误: 没有找到进程 "88888"。', error: null };
    }
  });
  assert.equal(zhRes.delivered, false);
  assert.equal(seenTaskkillOpts[0]?.shell, false);

  const cmdSpec = resolveWindowsSpawnSpec("C:\\tools\\codex.cmd", ["app-server"], {
    platform: "win32",
    env: { SHELL: "/usr/bin/bash", ComSpec: "C:\\Windows\\System32\\cmd.exe" }
  });
  assert.equal(cmdSpec.shell, false);
  assert.equal(cmdSpec.command, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(cmdSpec.windowsVerbatimArguments, true);

  const exeSpec = resolveWindowsSpawnSpec("C:\\tools\\codex.exe", ["app-server"], {
    platform: "win32",
    env: { SHELL: "/usr/bin/bash" }
  });
  assert.equal(exeSpec.shell, false);
  assert.equal(exeSpec.command, "C:\\tools\\codex.exe");

  let psCalls = 0;
  const info = readProcessInfo(4321, {
    platform: "win32",
    runCommandImpl: () => {
      psCalls += 1;
      return {
        status: 0,
        stdout: JSON.stringify({ commandLine: "node codex-companion.mjs task-worker --job-id j1", startTime: "2026-12-19T12:00:00.000Z" }),
        stderr: "",
        error: null
      };
    }
  });
  assert.equal(psCalls, 1);
  assert.match(info.commandLine, /task-worker/);
  assert.equal(info.startTimeMs, Date.parse("2026-12-19T12:00:00.000Z"));
});

test("P1/P2 regressions: foreign PID reconcile, launcher oversized/hanging socket close, bounded log tail, Stop Gate queued no-PID, and live-owner lock protection", async () => {
  const { readFileTailUtf8 } = await import("../scripts/lib/fs.mjs");
  const { readJobProgressPreview } = await import("../scripts/lib/job-control.mjs");
  const { evaluateStopReviewGateHook } = await import("../scripts/stop-review-gate-hook.mjs");
  const { resolveStateDir, updateState } = await import("../scripts/lib/state.mjs");

  const prevStateDir = process.env.CODEX_COMPANION_STATE_DIR;
  const tmpDir = makeTempDir("cxa-review-fixes-");
  const stateDir = path.join(tmpDir, "state");
  const wsDir = path.join(tmpDir, "repo");
  fs.mkdirSync(wsDir, { recursive: true });
  process.env.CODEX_COMPANION_STATE_DIR = stateDir;

  try {
    // 1. P1: 存活但已被其他进程复用的 PID 应被 reconcileDeadJobs 判定为失败，不保留为运行中。
    upsertJob(wsDir, {
      id: "task-reused-pid",
      kind: "task",
      jobClass: "task",
      title: "Reused PID Task",
      workspaceRoot: wsDir,
      status: "running",
      phase: "running",
      pid: process.pid,
      createdAt: "2026-12-19T10:00:00.000Z",
      updatedAt: "2026-12-19T10:00:05.000Z"
    });
    reconcileDeadJobs(wsDir, { isAlive: () => true, verifyOwnership: () => "foreign" });
    const reusedAfter = listJobs(wsDir).find((j) => j.id === "task-reused-pid");
    assert.equal(reusedAfter.status, "failed");
    assert.equal(reusedAfter.pid, null);
    assert.match(reusedAfter.errorMessage, /reused by another process/i);

    // 2. P2: Host launcher 超大请求立即拒绝，且存在挂起连接时 close() 有界退出不卡死。
    const launcher = await startHostLauncher({ maxRequestBytes: 128, socketTimeoutMs: 5000 });
    const target = parseBrokerEndpoint(launcher.endpoint);
    const oversizedReply = await new Promise((resolve, reject) => {
      const sock = net.createConnection({ path: target.path });
      let out = "";
      sock.setEncoding("utf8");
      sock.on("connect", () => sock.write("x".repeat(256)));
      sock.on("data", (chunk) => {
        out += chunk;
      });
      sock.on("close", () => resolve(out));
      sock.on("error", reject);
    });
    assert.match(oversizedReply, /exceeds maximum size/i);

    const hangingSock = net.createConnection({ path: target.path });
    await new Promise((resolve) => hangingSock.once("connect", resolve));
    const closeStart = Date.now();
    await launcher.close();
    assert.ok(Date.now() - closeStart < 1500, "launcher.close() should destroy hanging sockets without waiting");
    hangingSock.destroy();

    // 3. P2: 大日志按尾部字节读取不截断 UTF-8 字符且预览正确跳过残缺首行。
    const bigLog = path.join(tmpDir, "big.log");
    const prefixLine = `[2026-12-19T10:00:00.000Z] ${"中文日志".repeat(300)}\n`;
    const tailLine = "[2026-12-19T10:01:00.000Z] Final progress step.\n";
    fs.writeFileSync(bigLog, `${prefixLine.repeat(20)}${tailLine}`, "utf8");
    const tail = readFileTailUtf8(bigLog, 256);
    assert.equal(tail.truncated, true);
    assert.ok(!tail.text.startsWith("\uFFFD"));
    assert.match(tail.text, /Final progress step\./);
    const preview = readJobProgressPreview(bigLog, 2);
    assert.equal(preview.at(-1), "Final progress step.");

    // 4. P2: Stop Gate 拦截刚入队尚未写入 PID 的写任务，避免竞态穿透。
    let codexCalled = false;
    const stopRes = await evaluateStopReviewGateHook(
      { cwd: wsDir, stop_reason: "end_turn", conversation_id: "conv-queued" },
      {
        inspectTranscript: () => ({ available: true, hasEdits: true, manualReviewRan: false, editedPaths: [path.join(wsDir, "a.js")], lastUserInput: "fix" }),
        ensureGitRepository: () => wsDir,
        getConfig: () => ({ stopReviewGate: true }),
        getWorkingTreeState: () => ({ hasChanges: true }),
        listJobs: () => [{ id: "q-nopid", status: "queued", pid: null, write: true, createdAt: new Date().toISOString() }],
        isProcessAlive: () => false,
        runReview: async () => {
          codexCalled = true;
          return { status: 0, finalMessage: "" };
        }
      }
    );
    assert.equal(stopRes.decision, "allow");
    assert.equal(codexCalled, false);

    // 5. P2: 状态锁归属活进程时即使 mtime 超过 15s 也不得被偷删；归属已死进程则自动回收。
    const lockDir = path.join(resolveStateDir(wsDir), ".state.lock");
    fs.mkdirSync(lockDir, { recursive: true });
    const oldMs = Date.now() - 30_000;
    fs.writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify({ pid: 99999999, token: "dead-tok", acquiredAt: oldMs }), "utf8");
    updateState(wsDir, (state) => {
      state.config.defaultModel = "reclaimed-ok";
    });
    assert.equal(fs.existsSync(lockDir), false);

    fs.mkdirSync(lockDir, { recursive: true });
    const liveStartMs = Math.round(Date.now() - process.uptime() * 1000);
    fs.writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify({ pid: process.pid, token: "live-tok", acquiredAt: oldMs, pidStartedAt: liveStartMs }), "utf8");
    const oldDate = new Date(oldMs);
    fs.utimesSync(lockDir, oldDate, oldDate);
    assert.throws(() => updateState(wsDir, () => {}), /Timed out waiting for state lock/);
    assert.equal(fs.existsSync(path.join(lockDir, "owner.json")), true);

    // 5b. P2: 同 PID 但 pidStartedAt 明显失配（PID 被其他进程复用）时，超过 15s 的陈旧锁应被安全回收。
    fs.writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify({ pid: process.pid, token: "reused-tok", acquiredAt: oldMs, pidStartedAt: oldMs - 600_000 }), "utf8");
    fs.utimesSync(lockDir, oldDate, oldDate);
    updateState(wsDir, (state) => {
      state.config.defaultModel = "reused-reclaimed";
    });
    assert.equal(fs.existsSync(lockDir), false);
  } finally {
    if (prevStateDir === undefined) {
      delete process.env.CODEX_COMPANION_STATE_DIR;
    } else {
      process.env.CODEX_COMPANION_STATE_DIR = prevStateDir;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("second-round P1/P2 regressions: idempotent worker launch, uncertain ack blocks fallback, duplicate runTrackedJob guard, and uncached missing Windows exe", async () => {
  const { runTrackedJob } = await import("../scripts/lib/tracked-jobs.mjs");
  const { resolveLaunchersDir } = await import("../scripts/lib/host-launcher.mjs");

  const prevStateDir = process.env.CODEX_COMPANION_STATE_DIR;
  const tmpDir = makeTempDir("cxa-round2-test-");
  const stateDir = path.join(tmpDir, "state");
  const wsDir = path.join(tmpDir, "repo");
  const binDir = path.join(tmpDir, "bin");
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  process.env.CODEX_COMPANION_STATE_DIR = stateDir;

  try {
    // 1. P1: 相同 jobId 重复请求 spawn-worker 必须幂等去重返回同一 PID。
    const launcher = await startHostLauncher();
    try {
      const logFile = resolveJobLogFile(wsDir, "job-dedup-1");
      fs.writeFileSync(logFile, "", "utf8");
      const first = await trySpawnWorkerViaHost({ workerSubcommand: "task-worker", cwd: wsDir, jobId: "job-dedup-1", logFile });
      const second = await trySpawnWorkerViaHost({ workerSubcommand: "task-worker", cwd: wsDir, jobId: "job-dedup-1", logFile });
      assert.equal(first?.status, "spawned");
      assert.equal(second?.status, "spawned");
      assert.equal(second?.pid, first?.pid);
    } finally {
      await launcher.close();
    }

    // 2. P1: 宿主收到请求后沉默超时，必须返回 uncertain 而非 null（阻止调用方盲目重复启动）。
    const silentEndpoint =
      process.platform === "win32"
        ? `pipe:\\\\.\\pipe\\codex-agy-silent-${process.pid}-${Date.now()}`
        : `unix:${path.join(tmpDir, "silent.sock")}`;
    const silentTarget = parseBrokerEndpoint(silentEndpoint);
    const silentSockets = new Set();
    const silentServer = net.createServer((socket) => {
      silentSockets.add(socket);
      socket.once("close", () => silentSockets.delete(socket));
      socket.on("error", () => {});
    });
    await new Promise((resolve) => silentServer.listen(silentTarget.path, resolve));
    const launchersDir = resolveLaunchersDir();
    fs.mkdirSync(launchersDir, { recursive: true });
    const fakeRec = path.join(launchersDir, `launcher-${process.pid}.json`);
    fs.writeFileSync(fakeRec, JSON.stringify({ version: 1, pid: process.pid, endpoint: silentEndpoint, token: "t", createdAt: new Date().toISOString() }), "utf8");
    try {
      const uncertain = await trySpawnWorkerViaHost({ workerSubcommand: "task-worker", cwd: wsDir, jobId: "job-silent-1", timeoutMs: 250 });
      assert.equal(uncertain?.status, "uncertain");
    } finally {
      fs.rmSync(fakeRec, { force: true });
      for (const s of [...silentSockets]) {
        s.destroy();
      }
      await new Promise((resolve) => silentServer.close(() => resolve()));
    }

    // 3. P1 纵深防御: runTrackedJob 发现任务已被其他 PID 抢占为 running 时跳过执行。
    upsertJob(wsDir, {
      id: "job-claimed-1",
      kind: "task",
      jobClass: "task",
      title: "Claimed Task",
      workspaceRoot: wsDir,
      status: "running",
      phase: "starting",
      pid: process.pid + 12345
    });
    let runnerExecuted = false;
    const skipped = await runTrackedJob(
      { id: "job-claimed-1", kind: "task", jobClass: "task", title: "Claimed Task", workspaceRoot: wsDir },
      async () => {
        runnerExecuted = true;
        return { exitStatus: 0 };
      }
    );
    assert.equal(skipped, null);
    assert.equal(runnerExecuted, false);

    // 4. P2: Windows 可执行文件未找到时不缓存 null，安装后立即能解析到新路径。
    if (process.platform === "win32") {
      const testEnv = { ...process.env, PATH: `${binDir};${process.env.PATH ?? ""}` };
      const before = resolveWindowsSpawnSpec("cxa-late-install-tool", ["--version"], { platform: "win32", env: testEnv });
      assert.equal(before.command, "cxa-late-install-tool");

      const cmdPath = path.join(binDir, "cxa-late-install-tool.cmd");
      fs.writeFileSync(cmdPath, "@echo ok\r\n", "utf8");
      const after = resolveWindowsSpawnSpec("cxa-late-install-tool", ["--version"], { platform: "win32", env: testEnv });
      assert.equal(after.shell, false);
      assert.equal(after.windowsVerbatimArguments, true);
      assert.match(after.args.join(" "), /cxa-late-install-tool\.cmd/i);
    }
  } finally {
    if (prevStateDir === undefined) {
      delete process.env.CODEX_COMPANION_STATE_DIR;
    } else {
      process.env.CODEX_COMPANION_STATE_DIR = prevStateDir;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("cancel recovery: retries active turnId mismatch, handles no-active-turn, bounds interrupt timeout, and skips cold runtime probe", async () => {
  const { interruptAppServerTurn } = await import("../scripts/lib/codex.mjs");
  const { clearRuntimeCache, probeCodexRuntime } = await import("../scripts/lib/codex-runtime.mjs");
  const { handleMcpMessage } = await import("../scripts/mcp-server.mjs");

  const tmpDir = makeTempDir("cxa-cancel-fix-");
  try {
    // 1. expected active turn id 不匹配时，应自动提取真实活跃 turnId 重试并成功中断。
    const seenTurnIds = [];
    const mismatchRes = await interruptAppServerTurn(tmpDir, {
      threadId: "th-1",
      turnId: "turn-old",
      brokerOnly: true,
      brokerEndpoint: "pipe:\\\\.\\pipe\\fake-broker",
      connectClient: async () => ({
        transport: "broker",
        request: async (method, params) => {
          assert.equal(method, "turn/interrupt");
          seenTurnIds.push(params.turnId);
          if (params.turnId === "turn-old") {
            throw new Error("expected active turn id turn-old but found turn-real-2");
          }
          return {};
        },
        close: async () => {}
      })
    });
    assert.equal(mismatchRes.interrupted, true);
    assert.equal(mismatchRes.turnId, "turn-real-2");
    assert.deepEqual(seenTurnIds, ["turn-old", "turn-real-2"]);

    // 2. 服务端提示已无活跃 turn 时，应视为远端已停止。
    const noActiveRes = await interruptAppServerTurn(tmpDir, {
      threadId: "th-1",
      turnId: "turn-done",
      brokerOnly: true,
      brokerEndpoint: "pipe:\\\\.\\pipe\\fake-broker",
      connectClient: async () => ({
        transport: "broker",
        request: async () => {
          throw new Error("No active turn for thread th-1");
        },
        close: async () => {}
      })
    });
    assert.equal(noActiveRes.interrupted, true);

    // 3. 远端 turn/interrupt 挂起时，必须在 timeoutMs 内有界返回，不能拖垮前端 20s 超时。
    const startMs = Date.now();
    const timeoutRes = await interruptAppServerTurn(tmpDir, {
      threadId: "th-1",
      turnId: "turn-hang",
      brokerOnly: true,
      brokerEndpoint: "pipe:\\\\.\\pipe\\fake-broker",
      timeoutMs: 150,
      connectClient: async () => ({
        transport: "broker",
        request: () => new Promise(() => {}),
        close: async () => {}
      })
    });
    assert.equal(timeoutRes.interrupted, false);
    assert.match(timeoutRes.detail, /Timed out/i);
    assert.ok(Date.now() - startMs < 1500);

    // 4. allowStaleRuntime=true 命中过期缓存时绝不冷启 connectClient，且空缓存占位不污染后续正常探测。
    clearRuntimeCache();
    let connectCalls = 0;
    const mockConnect = async () => {
      connectCalls += 1;
      return {
        transport: "direct",
        request: async (method) => {
          if (method === "account/read") {
            return { account: { type: "apiKey" }, requiresOpenaiAuth: true };
          }
          return { config: {}, data: [] };
        },
        close: async () => {}
      };
    };
    const coldDeferred = await probeCodexRuntime(tmpDir, {
      allowStaleRuntime: true,
      codexAvailability: { available: true, detail: "ok" },
      connectClient: mockConnect
    });
    assert.equal(connectCalls, 0);
    assert.equal(coldDeferred.auth.mode, "unknown");

    await probeCodexRuntime(tmpDir, {
      ttlMs: 1,
      codexAvailability: { available: true, detail: "ok" },
      connectClient: mockConnect
    });
    assert.equal(connectCalls, 1);
    await new Promise((r) => setTimeout(r, 10));

    const staleHit = await probeCodexRuntime(tmpDir, {
      ttlMs: 1,
      allowStaleRuntime: true,
      codexAvailability: { available: true, detail: "ok" },
      connectClient: mockConnect
    });
    assert.equal(connectCalls, 1);
    assert.equal(staleHit.auth.mode, "api_key");
    clearRuntimeCache();

    // 5. codex_panel_cancel_job 刷快照时应传递 allowStaleRuntime: true。
    let seenSnapshotOpts = null;
    await handleMcpMessage(
      { jsonrpc: "2.0", id: 99, method: "tools/call", params: { name: "codex_panel_cancel_job", arguments: { job_id: "j-1", surface: "tasks" } } },
      {
        cancelJobAction: async () => ({ cancelled: true, message: "Cancelled." }),
        buildMonitorSnapshot: async (opts) => {
          seenSnapshotOpts = opts;
          return { surface: "tasks", jobs: [], runtime: null, pluginConfig: { effective: {} } };
        }
      }
    );
    assert.equal(seenSnapshotOpts?.allowStaleRuntime, true);
  } finally {
    clearRuntimeCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("third-round regressions: PID cache bypass on reuse, uncertain broker teardown recovery, launcher query-worker, and no-PID queued reconcile", async () => {
  const { ensureBrokerSession } = await import("../scripts/lib/broker-lifecycle.mjs");
  const { tryQueryWorkerViaHost, tryStopBrokerViaHost } = await import("../scripts/lib/host-launcher.mjs");
  const { inspectJobProcessOwnership } = await import("../scripts/lib/job-control.mjs");
  const { cancelJobAction } = await import("../scripts/lib/monitor-data.mjs");
  const { invalidateProcessInfoCache } = await import("../scripts/lib/process.mjs");

  const prevStateDir = process.env.CODEX_COMPANION_STATE_DIR;
  const tmpDir = makeTempDir("cxa-round3-test-");
  const stateDir = path.join(tmpDir, "state");
  const wsDir = path.join(tmpDir, "repo");
  fs.mkdirSync(wsDir, { recursive: true });
  process.env.CODEX_COMPANION_STATE_DIR = stateDir;

  try {
    // 1. High: Windows 进程身份缓存命中后发生 PID 复用，bypassCache: true 必须绕过缓存识别为 foreign 并拒绝误杀。
    const reusedPid = 54321;
    invalidateProcessInfoCache(reusedPid);
    let currentProc = {
      commandLine: "node codex-companion.mjs task-worker --job-id job-cache-1",
      startTime: "2026-12-20T01:00:00.000Z"
    };
    let psCalls = 0;
    const mockPs = () => {
      psCalls += 1;
      return { status: 0, stdout: JSON.stringify(currentProc), stderr: "", error: null };
    };
    const jobMeta = {
      id: "job-cache-1",
      executionMode: "background",
      pidStartedAt: Date.parse("2026-12-20T01:00:00.000Z")
    };
    assert.equal(inspectJobProcessOwnership(reusedPid, jobMeta, { platform: "win32", useCache: true, runCommandImpl: mockPs }), "owned");
    assert.equal(psCalls, 1);
    currentProc = { commandLine: "C:\\Windows\\System32\\notepad.exe", startTime: "2026-12-20T01:00:03.000Z" };
    assert.equal(inspectJobProcessOwnership(reusedPid, jobMeta, { platform: "win32", useCache: true, runCommandImpl: mockPs }), "owned");
    assert.equal(psCalls, 1);
    assert.equal(
      inspectJobProcessOwnership(reusedPid, jobMeta, { platform: "win32", useCache: true, bypassCache: true, runCommandImpl: mockPs }),
      "foreign"
    );
    assert.equal(psCalls, 2);

    upsertJob(wsDir, {
      id: "job-cancel-bypass",
      kind: "task",
      jobClass: "task",
      title: "Cancel Bypass Test",
      workspaceRoot: wsDir,
      executionMode: "background",
      status: "running",
      phase: "running",
      pid: reusedPid,
      pidStartedAt: jobMeta.pidStartedAt
    });
    let verifyOptsSeen = null;
    let killed = false;
    await cancelJobAction("job-cancel-bypass", {
      workspaceRoot: wsDir,
      isAlive: () => true,
      verifyProcess: (_pid, _job, opts) => {
        verifyOptsSeen = opts;
        return "foreign";
      },
      terminateProcess: () => {
        killed = true;
        return { attempted: true, delivered: true };
      }
    });
    assert.equal(verifyOptsSeen?.bypassCache, true);
    assert.equal(killed, false);
    invalidateProcessInfoCache(reusedPid);

    // 2. Medium: broker uncertain 超时清理时调用 tryStopBroker 回收，且 launcher 不可达时回退读取 pidFile 终止。
    let stoppedEndpoint = null;
    const brokerNull1 = await ensureBrokerSession(wsDir, {
      timeoutMs: 120,
      trySpawnBroker: async () => ({ status: "uncertain", pid: null, delegated: true }),
      tryStopBroker: async ({ endpoint }) => {
        stoppedEndpoint = endpoint;
        return { found: true, stopped: true, pid: 77771 };
      }
    });
    assert.equal(brokerNull1, null);
    assert.ok(typeof stoppedEndpoint === "string" && stoppedEndpoint.length > 0);

    const killedPids = [];
    const brokerNull2 = await ensureBrokerSession(wsDir, {
      timeoutMs: 120,
      trySpawnBroker: async ({ pidFile }) => {
        fs.writeFileSync(pidFile, "77772\n", "utf8");
        return { status: "uncertain", pid: null, delegated: true };
      },
      tryStopBroker: async () => null,
      killProcess: (pid) => killedPids.push(pid)
    });
    assert.equal(brokerNull2, null);
    assert.deepEqual(killedPids, [77772]);

    // 3. Medium: host launcher 支持 query-worker 与 stop-broker（未知项安全返回 found: false）。
    const launcher = await startHostLauncher();
    try {
      const logFile = resolveJobLogFile(wsDir, "job-query-1");
      fs.writeFileSync(logFile, "", "utf8");
      const spawned = await trySpawnWorkerViaHost({ workerSubcommand: "task-worker", cwd: wsDir, jobId: "job-query-1", logFile });
      const queried = await tryQueryWorkerViaHost({ jobId: "job-query-1" });
      assert.equal(queried?.found, true);
      assert.equal(queried?.pid, spawned?.pid);
      const missing = await tryQueryWorkerViaHost({ jobId: "job-query-nonexistent" });
      assert.equal(missing?.found, false);
      const unknownBroker = await tryStopBrokerViaHost({ endpoint: `unix:${path.join(tmpDir, "missing-broker.sock")}` });
      assert.equal(unknownBroker?.found, false);
    } finally {
      await launcher.close();
    }

    // 4. Medium: 无 PID 的 queued 任务在 uncertain 超时或兜底超时后被 reconcileDeadJobs 自动纠偏为 failed。
    const baseMs = Date.parse("2026-12-20T02:00:00.000Z");
    upsertJob(wsDir, {
      id: "q-uncertain-dead-launcher",
      kind: "task",
      jobClass: "task",
      title: "Uncertain Dead Launcher",
      workspaceRoot: wsDir,
      status: "queued",
      phase: "queued",
      pid: null,
      launcherPid: 99999993,
      launchUncertainAt: new Date(baseMs - 4000).toISOString(),
      createdAt: new Date(baseMs - 5000).toISOString(),
      updatedAt: new Date(baseMs - 4000).toISOString()
    });
    upsertJob(wsDir, {
      id: "q-uncertain-alive-launcher",
      kind: "task",
      jobClass: "task",
      title: "Uncertain Alive Launcher",
      workspaceRoot: wsDir,
      status: "queued",
      phase: "queued",
      pid: null,
      launcherPid: process.pid,
      launchUncertainAt: new Date(baseMs - 4000).toISOString(),
      createdAt: new Date(baseMs - 5000).toISOString(),
      updatedAt: new Date(baseMs - 4000).toISOString()
    });
    upsertJob(wsDir, {
      id: "q-nopid-stale",
      kind: "task",
      jobClass: "task",
      title: "Stale Queued No PID",
      workspaceRoot: wsDir,
      status: "queued",
      phase: "queued",
      pid: null,
      createdAt: new Date(baseMs - 70_000).toISOString(),
      updatedAt: new Date(baseMs - 70_000).toISOString()
    });
    reconcileDeadJobs(wsDir, { isAlive: (pid) => pid === process.pid, nowMs: baseMs });
    const afterFirst = listJobs(wsDir);
    assert.equal(afterFirst.find((j) => j.id === "q-uncertain-dead-launcher").status, "failed");
    assert.match(afterFirst.find((j) => j.id === "q-uncertain-dead-launcher").errorMessage, /timed out/i);
    assert.equal(afterFirst.find((j) => j.id === "q-uncertain-alive-launcher").status, "queued");
    assert.equal(afterFirst.find((j) => j.id === "q-nopid-stale").status, "failed");

    reconcileDeadJobs(wsDir, { isAlive: (pid) => pid === process.pid, nowMs: baseMs + 15_000 });
    const afterSecond = listJobs(wsDir);
    assert.equal(afterSecond.find((j) => j.id === "q-uncertain-alive-launcher").status, "failed");

    // 5. Medium: query-worker 返回 { found: true, alive: false, pid } 时不得误判为已恢复，需保留 launchUncertainAt 并交由纠偏失败。
    const { enqueueBackgroundJob } = await import("../scripts/codex-companion.mjs");
    const deadQueryJob = {
      id: "task-uncertain-exited",
      kind: "task",
      jobClass: "task",
      title: "Uncertain Exited Worker",
      summary: "test",
      workspaceRoot: wsDir,
      createdAt: new Date(baseMs).toISOString(),
      updatedAt: new Date(baseMs).toISOString()
    };
    await assert.rejects(
      () =>
        enqueueBackgroundJob(
          "task-worker",
          wsDir,
          deadQueryJob,
          { cwd: wsDir, jobId: deadQueryJob.id, prompt: "hello" },
          {
            trySpawnWorker: async () => ({ status: "uncertain", pid: null, pidStartedAt: null, launcherPid: 99999994, delegated: true }),
            tryQueryWorker: async () => ({ found: true, alive: false, pid: 88881, launcherPid: 99999994 })
          }
        ),
      /acknowledgement timed out/i
    );
    const uncertainEntry = listJobs(wsDir).find((j) => j.id === "task-uncertain-exited");
    assert.equal(uncertainEntry.status, "queued");
    assert.equal(uncertainEntry.pid, null);
    assert.ok(typeof uncertainEntry.launchUncertainAt === "string" && uncertainEntry.launchUncertainAt.length > 0);
    assert.equal(uncertainEntry.launcherPid, 99999994);
    reconcileDeadJobs(wsDir, {
      isAlive: (pid) => pid === process.pid,
      nowMs: Date.parse(uncertainEntry.launchUncertainAt) + 4000
    });
    assert.equal(listJobs(wsDir).find((j) => j.id === "task-uncertain-exited").status, "failed");
  } finally {
    if (prevStateDir === undefined) {
      delete process.env.CODEX_COMPANION_STATE_DIR;
    } else {
      process.env.CODEX_COMPANION_STATE_DIR = prevStateDir;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
