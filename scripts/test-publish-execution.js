"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createPublishExecutionGate, createPublishExecutionStore } = require("../src/main/services/publishExecution");

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "matrix-publish-execution-"));
const storePath = path.join(tempDir, "executions.json");
const queued = [];
function makeGate(filePath = storePath) {
  return createPublishExecutionGate({
    store: createPublishExecutionStore(() => filePath),
    enqueueTask(data, transport, onFinish, onQueueStatus) {
      const task = { data, transport, onFinish, onQueueStatus };
      queued.push(task);
      onQueueStatus({ queueState: "queued", queueAhead: queued.length - 1 });
      return { cancel() { onFinish(); return true; } };
    },
  });
}
function request(gate, taskId, data) {
  const events = [];
  const statuses = [];
  let finishes = 0;
  const control = gate.enqueue({ taskId, executionToken: `token-${taskId}`, ...data },
    { reply: (channel, payload) => events.push({ channel, payload }) },
    () => { finishes += 1; }, status => statuses.push(status));
  return { events, statuses, control, get finishes() { return finishes; } };
}
function complete(task, payload) {
  task.transport.reply("puppeteerFile-done", { ...task.data, ...payload });
  task.onFinish();
}

try {
  const gate = makeGate();
  const identity = { matrixItemId: "item-1", idempotencyKey: "key-1" };
  const batch = request(gate, "batch", identity);
  const single = request(gate, "single", identity);
  assert.strictEqual(queued.length, 1, "同一条目排队时必须共用执行");
  assert.strictEqual(single.statuses.at(-1).queueState, "queued");
  queued[0].onQueueStatus({ queueState: "running" });
  const scheduled = request(gate, "scheduled", identity);
  assert.strictEqual(queued.length, 1, "执行中收到分散发布请求不能再次启动");
  assert.strictEqual(scheduled.statuses.at(-1).queueState, "running");
  assert.strictEqual(gate.getResult(identity), null, "执行中不能提前判定为成功或失败");
  assert.strictEqual(gate.getResult({ matrixItemId: "item-1", idempotencyKey: "wrong-key" }).nonRetryable, true,
    "执行中的身份冲突必须在预查询时拦截");
  queued[0].transport.reply("puppeteerFile-reply", { status: "progress", progress: 50 });
  complete(queued[0], { status: true, publishConfirmed: true, publishedAt: 1700000000000, message: "发布成功" });
  for (const [listener, taskId] of [[batch, "batch"], [single, "single"], [scheduled, "scheduled"]]) {
    assert.strictEqual(listener.finishes, 1);
    assert.strictEqual(listener.events.length, 2);
    assert.strictEqual(listener.events.at(-1).payload.status, true);
    assert.strictEqual(listener.events.at(-1).payload.taskId, taskId);
    assert.strictEqual(listener.events.at(-1).payload.executionToken, `token-${taskId}`);
    assert.strictEqual(listener.events.at(-1).payload.publishedAt, 1700000000000);
  }
  assert.strictEqual(batch.events.at(-1).payload.publishReused, undefined);
  assert.strictEqual(single.events.at(-1).payload.publishReused, true);
  const restarted = makeGate();
  const replay = request(restarted, "after-restart", identity);
  assert.strictEqual(queued.length, 1, "成功记录必须跨重启复用");
  assert.strictEqual(replay.events[0].payload.publishedAt, 1700000000000);
  assert.strictEqual(replay.events[0].payload.publishReused, true);
  assert.strictEqual(replay.finishes, 1);
  assert.ok(!fs.readFileSync(storePath, "utf8").includes("token-"), "执行状态不得保存请求令牌");
  const mismatchedItem = request(restarted, "wrong-item", { matrixItemId: "item-other", idempotencyKey: "key-1" });
  assert.strictEqual(mismatchedItem.events[0].payload.status, false, "不能把其他条目误报成发布成功");
  assert.strictEqual(restarted.getResult({ matrixItemId: "item-1", idempotencyKey: "different-key" }).status, false);

  const keyOnly = request(gate, "key-only", { idempotencyKey: "shared-key" });
  const beforeAlias = queued.length;
  request(gate, "both-identifiers", { matrixItemId: "alias-item", idempotencyKey: "shared-key" });
  const itemOnly = request(gate, "item-only", { matrixItemId: "alias-item" });
  assert.strictEqual(queued.length, beforeAlias, "不同入口的两个身份字段应指向同一执行");
  complete(queued.at(-1), { status: true });
  assert.strictEqual(keyOnly.events.at(-1).payload.status, true);
  assert.strictEqual(itemOnly.events.at(-1).payload.status, true);
  assert.strictEqual(makeGate().getResult({ matrixItemId: "alias-item" }).status, true);

  request(gate, "late-key-only", { idempotencyKey: "late-key" });
  const lateTask = queued.at(-1);
  lateTask.transport.reply("puppeteerFile-done", { ...lateTask.data, status: true });
  const lateReplay = request(gate, "late-both", { matrixItemId: "late-item", idempotencyKey: "late-key" });
  assert.strictEqual(lateReplay.events[0].payload.status, true);
  lateTask.onFinish();
  assert.strictEqual(makeGate().getResult({ matrixItemId: "late-item" }).status, true,
    "原执行刚成功尚未结束时添加的身份也必须持久化");

  request(gate, "early-key-only", { idempotencyKey: "early-key" });
  complete(queued.at(-1), { status: true });
  assert.strictEqual(gate.getResult({ matrixItemId: "early-item", idempotencyKey: "early-key" }).status, true);
  assert.strictEqual(makeGate().getResult({ matrixItemId: "early-item" }).status, true,
    "准备发布前查询已有结果时也必须持久化新身份");

  request(gate, "failed", { matrixItemId: "retry-item" });
  complete(queued.at(-1), { status: false, nonRetryable: false, confirmationUnknown: false });
  const beforeRetry = queued.length;
  const retry = request(gate, "retry", { matrixItemId: "retry-item" });
  assert.strictEqual(queued.length, beforeRetry + 1, "确认失败后应允许重试");
  complete(queued.at(-1), { status: true });
  assert.strictEqual(retry.events.at(-1).payload.status, true);

  request(gate, "unknown", { matrixItemId: "unknown-item" });
  complete(queued.at(-1), { status: false, nonRetryable: true, confirmationUnknown: true });
  const beforeUnknown = queued.length;
  const unknown = request(makeGate(), "unknown-retry", { matrixItemId: "unknown-item" });
  assert.strictEqual(queued.length, beforeUnknown, "结果不明确时禁止自动重发");
  assert.strictEqual(unknown.events[0].payload.confirmationUnknown, true);
  assert.strictEqual(unknown.events[0].payload.nonRetryable, true);

  request(gate, "interrupted", { matrixItemId: "crashed-item" });
  const beforeCrash = queued.length;
  const crashed = request(makeGate(), "after-crash", { matrixItemId: "crashed-item" });
  assert.strictEqual(queued.length, beforeCrash);
  assert.strictEqual(crashed.events[0].payload.confirmationUnknown, true, "中断后的执行必须核验");

  request(gate, "different-a", { matrixItemId: "different-a", idempotencyKey: "different-key-a" });
  request(gate, "different-b", { matrixItemId: "different-b", idempotencyKey: "different-key-b" });
  const beforeConflict = queued.length;
  const conflict = request(gate, "conflict", { matrixItemId: "different-a", idempotencyKey: "different-key-b" });
  assert.strictEqual(queued.length, beforeConflict, "身份冲突不能覆盖其他执行记录");
  assert.strictEqual(conflict.events[0].payload.nonRetryable, true);

  const cancel = request(gate, "cancel", { matrixItemId: "cancel-item" });
  cancel.control.cancel();
  assert.strictEqual(cancel.finishes, 1);
  const beforeCancelRetry = queued.length;
  request(gate, "cancel-retry", { matrixItemId: "cancel-item" });
  assert.strictEqual(queued.length, beforeCancelRetry + 1, "未执行的取消应释放占用");

  const noResult = request(gate, "no-result", { matrixItemId: "no-result-item" });
  queued.at(-1).onQueueStatus({ queueState: "running" });
  queued.at(-1).onFinish();
  assert.strictEqual(noResult.events[0].payload.confirmationUnknown, true);

  const beforePreflight = queued.length;
  request(gate, "preflight", { ...identity, mmPreflightOnly: true });
  assert.strictEqual(queued.length, beforePreflight + 1, "预检不应复用正式发布结果");

  const corruptPath = path.join(tempDir, "corrupt.json");
  fs.writeFileSync(corruptPath, "{invalid");
  const beforeCorrupt = queued.length;
  const corrupt = request(makeGate(corruptPath), "corrupt", { matrixItemId: "corrupt-item" });
  assert.strictEqual(queued.length, beforeCorrupt);
  assert.strictEqual(corrupt.events[0].payload.nonRetryable, true, "不能读取状态时禁止发布");
  const throwingGate = createPublishExecutionGate({
    store: createPublishExecutionStore(() => path.join(tempDir, "throwing.json")),
    enqueueTask() { throw new Error("模拟启动异常"); },
  });
  const throwing = request(throwingGate, "throwing", { matrixItemId: "throwing-item" });
  assert.strictEqual(throwing.events[0].payload.confirmationUnknown, true, "启动异常时必须核验发布结果");
  assert.strictEqual(throwing.finishes, 1);
  console.log("test-publish-execution passed");
} finally {
  assert.ok(tempDir.startsWith(path.join(os.tmpdir(), "matrix-publish-execution-")));
  fs.rmSync(tempDir, { recursive: true, force: true });
}
