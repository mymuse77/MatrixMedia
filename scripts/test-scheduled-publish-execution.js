"use strict";

require("@babel/register")({
  extensions: [".js"],
  ignore: [/node_modules/],
  babelrc: false,
  configFile: false,
  presets: [["@babel/preset-env", { modules: "commonjs", targets: { node: "current" } }]],
});

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Module = require("module");

const records = [];
const changeDataCalls = [];
const downloadCalls = [];
const publishPayloads = [];
const notifications = [];
const queuedPublishReplies = [];
const savedExecutions = new Map();
let failUpdate = null;
let onPublishStarted;
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "matrixmedia-scheduled-execution-"));

function cloneRecord(record) {
  return record && typeof record === "object" ? { ...record } : record;
}

function getRecordsByDate() {
  return records.reduce((result, record) => {
    const date = record.date || "2026-08-03";
    result[date] = result[date] || [];
    result[date].push(cloneRecord(record));
    return result;
  }, {});
}

function changeData(payload) {
  changeDataCalls.push(payload);
  const item = payload?.item || {};
  if (payload?.type === "add") {
    records.push(cloneRecord(item));
    return { success: true, recordId: item.id };
  }
  if (payload?.type === "update") {
    if (failUpdate) {
      const failure = failUpdate(item);
      if (failure === "throw") throw new Error("模拟历史写入失败");
      if (failure) return { success: false, message: "模拟历史写入失败" };
    }
    const target = records.find((record) => record.id === item.id && record.date === item.date);
    if (target) Object.assign(target, item);
    return { success: true };
  }
  if (payload?.type === "delete") {
    const index = records.findIndex((record) => record.id === item.id && record.date === item.date);
    if (index >= 0) records.splice(index, 1);
    return { success: true };
  }
  if (payload?.type === "get") {
    return { success: true, data: getRecordsByDate() };
  }
  if (payload?.type === "getById") {
    const record = records.find((entry) => entry.id === item.id && entry.date === item.date);
    return { success: Boolean(record), data: cloneRecord(record) };
  }
  return { success: true };
}

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "electron") {
    return {
      app: { getPath: () => path.join(tempDir, "documents") },
      ipcMain: { on() {} },
    };
  }

  if (request === "../server/utils") {
    return { changeData };
  }

  if (request === "../config/ptConfig") {
    return {
      __esModule: true,
      default: {
        ["抖音"]: {
          upload: "https://creator.douyin.com/creator-micro/content/post/video",
          useragent: "MatrixMediaScheduledTest/1.0",
        },
      },
    };
  }

  if (request === "../../shared/creativeStatement.js") {
    return { normalizeCreativeStatement: (value) => value || null };
  }

  if (request === "./publishNotification") {
    return { notifyPublishSuccess: (payload) => notifications.push(payload) };
  }

  if (request === "./appSettings") {
    return { getAppSettings: () => ({ webSocketServerUrl: "https://matrix.example.com" }) };
  }

  if (request === "./resolvePublishFile") {
    return {
      isRemotePublishFile: (file) => /^https?:\/\//i.test(String(file || "").trim()),
      resolvePublishFile: async (file, options = {}) => {
        const remoteUrl = String(file || "").trim();
        downloadCalls.push({ file: remoteUrl, options });
        const localPath = path.join(tempDir, `preloaded-${downloadCalls.length}.mp4`);
        fs.writeFileSync(localPath, "preloaded video");
        return { localPath, remoteUrl, cleanup: null };
      },
    };
  }

  if (request === "./puppeteerFile") {
    return {
      getPublishExecutionResult: (data) => savedExecutions.get(data?.matrixItemId) || null,
      runPuppeteerTask(taskPayload, transport, onFinish) {
        publishPayloads.push(taskPayload);
        onPublishStarted?.();
        setImmediate(() => {
          const queuedReply = queuedPublishReplies.shift();
          if (queuedReply) {
            transport.reply(queuedReply.channel, {
              taskId: taskPayload.taskId,
              ...queuedReply.payload,
            });
          } else {
            transport.reply("puppeteerFile-done", {
              taskId: taskPayload.taskId,
              status: true,
              message: "published",
            });
          }
          if (typeof onFinish === "function") onFinish();
        });
      },
    };
  }

  return originalLoad.call(this, request, parent, isMain);
};

function formatLocalDateTime(timestamp) {
  const date = new Date(timestamp);
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function waitFor(predicate, timeoutMs = 6_000) {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - startedAt >= timeoutMs) {
        reject(new Error("等待定时发布执行超时"));
        return;
      }
      setTimeout(check, 25);
    };
    check();
  });
}

async function main() {
  const {
    cancelScheduledPublishItem,
    createScheduledRecord,
    getCanceledScheduledPublishItems,
    refreshScheduledPublishScheduler,
    schedulePublishRecord,
    stopScheduledPublishScheduler,
    subscribeScheduledPublishEvents,
  } = require("../src/main/services/scheduledPublish");

  try {
    const localVideoPath = path.join(tempDir, "created-local.mp4");
    fs.writeFileSync(localVideoPath, "created local video");
    const localRecord = createScheduledRecord({
      id: "local-record",
      date: "2026-08-03",
      textType: "local",
      pt: "抖音",
      phone: "13800138000",
      partition: "persist:13800138000抖音",
      filePath: localVideoPath,
      selectedFile: "created-local.mp4",
      bt: "本地预下载执行测试",
      data: {
        address: "古隆中",
        region: "湖北省襄阳市襄城区",
        fullAddress: "湖北省襄阳市襄城区 303省道隆中路461-1号",
      },
    }, formatLocalDateTime(Date.now() + 1_200));

    records.push(cloneRecord(localRecord));
    schedulePublishRecord(localRecord);
    await waitFor(() => records.find((record) => record.id === "local-record")?.publishStatus === "success");

    assert.strictEqual(downloadCalls.length, 0, "本地缓存任务到点不应再次下载视频");
    assert.strictEqual(publishPayloads.length, 1);
    assert.strictEqual(publishPayloads[0].filePath, localVideoPath);
    assert.strictEqual(publishPayloads[0].data.address, "古隆中");
    assert.strictEqual(publishPayloads[0].data.region, "湖北省襄阳市襄城区");
    assert.strictEqual(publishPayloads[0].data.fullAddress, "湖北省襄阳市襄城区 303省道隆中路461-1号");

    const remoteUrl = "http://127.0.0.1:3000/api/matrix/publish/download/job-1/0";
    const remoteRecord = createScheduledRecord({
      id: "restart-record",
      date: "2026-08-03",
      textType: "local",
      pt: "抖音",
      phone: "13800138000",
      partition: "persist:13800138000抖音",
      matrixItemId: "restart-item",
      matrixTaskId: "restart-task",
      idempotencyKey: "restart-key",
      executionToken: "restart-token",
      filePath: remoteUrl,
      sourceVideoUrl: remoteUrl,
      selectedFile: "0",
      bt: "重启恢复预下载测试",
    }, formatLocalDateTime(Date.now() + 2_500));

    records.push(cloneRecord(remoteRecord));
    refreshScheduledPublishScheduler();
    await waitFor(() => records.find((record) => record.id === "restart-record")?.publishStatus === "success");

    assert.strictEqual(downloadCalls.length, 1, "重启恢复任务应先下载一次远程视频");
    assert.strictEqual(downloadCalls[0].file, "https://matrix.example.com/api/matrix/publish/download/job-1/0");
    assert.strictEqual(publishPayloads.length, 2);
    assert.strictEqual(publishPayloads[1].matrixItemId, "restart-item");
    assert.strictEqual(publishPayloads[1].idempotencyKey, "restart-key");
    assert.strictEqual(publishPayloads[1].matrixTaskId, "restart-task");
    assert.strictEqual(publishPayloads[1].executionToken, "restart-token");
    assert.notStrictEqual(publishPayloads[1].filePath, remoteUrl);
    assert.ok(fs.existsSync(publishPayloads[1].filePath));
    assert.strictEqual(records.find((record) => record.id === "restart-record")?.filePath, publishPayloads[1].filePath);
    assert.strictEqual(notifications.length, 2);

    const reusedRecord = { ...localRecord, id: "reused-record", matrixItemId: "reused-item",
      publishStatus: "scheduled", filePath: path.join(tempDir, "cleaned.mp4"), scheduledPublishAt: Date.now() - 60_000 };
    savedExecutions.set("reused-item", { status: true, publishedAt: 1700000000000, message: "已发布" });
    records.push(reusedRecord);
    const beforeReused = publishPayloads.length;
    schedulePublishRecord(reusedRecord);
    assert.strictEqual(reusedRecord.publishStatus, "success", "已成功的定时项即使过期或素材已清理也应复用结果");
    assert.strictEqual(reusedRecord.lastPublishAt, 1700000000000);
    assert.strictEqual(publishPayloads.length, beforeReused);
    assert.strictEqual(notifications.length, 2, "复用结果不应重复通知");

    const loginFailureVideoPath = path.join(tempDir, "login-failure.mp4");
    fs.writeFileSync(loginFailureVideoPath, "login failure video");
    const loginFailureRecord = createScheduledRecord({
      id: "login-failure-record",
      date: "2026-08-03",
      textType: "local",
      pt: "抖音",
      phone: "13900139000",
      partition: "persist:13900139000抖音",
      filePath: loginFailureVideoPath,
      selectedFile: "login-failure.mp4",
      bt: "登录失效停止重试测试",
    }, formatLocalDateTime(Date.now() + 1_200));
    queuedPublishReplies.push({
      channel: "puppeteer-noLogin",
      payload: {
        status: false,
        message: "抖音登录状态已失效，请重新登录后再试",
        nonRetryable: true,
      },
    });
    const publishCountBeforeLoginFailure = publishPayloads.length;
    records.push(cloneRecord(loginFailureRecord));
    schedulePublishRecord(loginFailureRecord);
    await waitFor(
      () => records.find((record) => record.id === "login-failure-record")?.publishStatus === "failed",
    );

    const failedRecord = records.find((record) => record.id === "login-failure-record");
    assert.strictEqual(
      publishPayloads.length,
      publishCountBeforeLoginFailure + 1,
      "登录失效属于不可重试错误，定时发布只能执行一次",
    );
    assert.strictEqual(failedRecord.publishAttemptCount, 1);
    assert.match(failedRecord.lastPublishMessage, /登录状态已失效/);
    assert.strictEqual(notifications.length, 2);

    const statusUpdates = changeDataCalls
      .filter((call) => call.type === "update")
      .map((call) => call.item?.publishStatus)
      .filter(Boolean);
    assert.ok(statusUpdates.includes("publishing"));
    assert.ok(statusUpdates.includes("success"));

    const events = [];
    subscribeScheduledPublishEvents((record) => events.push(record));
    for (const failureMode of ["return", "throw"]) {
      for (const failedWrite of [1, 2]) {
        const id = `write-failure-${failureMode}-${failedWrite}`;
        const record = { ...localRecord, id, publishStatus: "scheduled", scheduledPublishAt: Date.now() + 30 };
        let writes = 0;
        failUpdate = (item) => item.id === id && item.publishStatus === "publishing" && ++writes === failedWrite
          ? failureMode : false;
        records.push(record);
        const before = publishPayloads.length;
        schedulePublishRecord(record);
        await waitFor(() => writes >= failedWrite);
        assert.strictEqual(publishPayloads.length, before, "发布前或尝试前状态写入失败，均不得调用发布器");
        failUpdate = null;
        records.splice(records.indexOf(record), 1);
      }
    }

    for (const unknown of [true, false]) {
      const id = `closed-window-${unknown}`;
      const record = { ...localRecord, id, publishStatus: "scheduled", scheduledPublishAt: Date.now() + 30 };
      records.push(record);
      queuedPublishReplies.push({ channel: "puppeteerFile-done", payload: {
        status: false, skipped: true, confirmationUnknown: unknown, nonRetryable: true,
      } });
      const before = publishPayloads.length;
      schedulePublishRecord(record);
      await waitFor(() => record.publishStatus !== "scheduled" && record.publishStatus !== "publishing");
      assert.strictEqual(record.publishStatus, unknown ? "failed" : "skipped");
      assert.strictEqual(record.confirmationUnknown === true, unknown, "历史必须保留待核验标记");
      assert.strictEqual(events.findLast((event) => event.id === id).confirmationUnknown === true, unknown);
      assert.strictEqual(publishPayloads.length, before + 1, "关闭窗口后不得自动重试");
    }

    const unknownRecord = { ...localRecord, id: "unknown-without-flags", publishStatus: "scheduled", scheduledPublishAt: Date.now() + 30 };
    records.push(unknownRecord);
    queuedPublishReplies.push({ channel: "puppeteerFile-done", payload: {
      status: false, confirmationUnknown: true,
    } });
    const beforeUnknown = publishPayloads.length;
    schedulePublishRecord(unknownRecord);
    await waitFor(() => unknownRecord.publishStatus === "failed");
    assert.strictEqual(unknownRecord.confirmationUnknown, true);
    assert.strictEqual(publishPayloads.length, beforeUnknown + 1, "仅有未知结果标记也必须停止自动重试");

    const finalWriteRecord = { ...localRecord, id: "final-write-failure", publishStatus: "scheduled", scheduledPublishAt: Date.now() + 30 };
    records.push(finalWriteRecord);
    failUpdate = (item) => item.id === finalWriteRecord.id && item.publishStatus === "success" ? "throw" : false;
    schedulePublishRecord(finalWriteRecord);
    await waitFor(() => events.some((event) => event.id === finalWriteRecord.id && event.publishStatus === "success"));
    assert.strictEqual(finalWriteRecord.publishStatus, "publishing", "模拟最终历史写入失败");
    failUpdate = null;

    const canceledRecord = {
      ...localRecord, id: "cancel-record", matrixTaskId: "cancel-task", matrixItemId: "cancel-item",
      idempotencyKey: "cancel-key", publishStatus: "scheduled", scheduledPublishAt: Date.now() + 150,
    };
    const remainingRecord = { ...canceledRecord, id: "remaining-record", matrixItemId: "remaining-item", idempotencyKey: "remaining-key" };
    const downloadingRecord = {
      ...canceledRecord, id: "downloading-record", matrixItemId: "downloading-item", idempotencyKey: "downloading-key",
      filePath: remoteUrl, sourceVideoUrl: remoteUrl, scheduledPublishAt: Date.now() + 45,
    };
    records.push(canceledRecord, remainingRecord, downloadingRecord);
    schedulePublishRecord(canceledRecord);
    schedulePublishRecord(remainingRecord);
    assert.throws(() => cancelScheduledPublishItem("cancel-task", "cancel-item", "wrong-key"));
    cancelScheduledPublishItem("cancel-task", "cancel-item", "cancel-key");
    cancelScheduledPublishItem("cancel-task", "cancel-item", "cancel-key");
    const beforeCancel = publishPayloads.length;
    refreshScheduledPublishScheduler();
    cancelScheduledPublishItem("cancel-task", "downloading-item", "downloading-key");
    onPublishStarted = () => {
      assert.strictEqual(remainingRecord.publishStatus, "publishing");
      assert.throws(() => cancelScheduledPublishItem("cancel-task", "remaining-item", "remaining-key"), /发布已开始，无法取消/);
    };
    await waitFor(() => remainingRecord.publishStatus === "success");
    onPublishStarted = undefined;
    assert.strictEqual(canceledRecord.publishStatus, "canceled");
    assert.strictEqual(downloadingRecord.publishStatus, "canceled", "预下载完成后不能重新调度已取消的条目");
    assert.strictEqual(publishPayloads.length, beforeCancel + 1, "只应执行同一任务下未取消的条目");
    assert.throws(() => cancelScheduledPublishItem("cancel-task", "remaining-item", "remaining-key"), /取消失败，视频已成功发布/);

    const preparingRecord = { ...canceledRecord, id: "preparing-record", matrixItemId: "preparing-item", idempotencyKey: "preparing-key" };
    cancelScheduledPublishItem("cancel-task", "preparing-item", "preparing-key", preparingRecord);
    cancelScheduledPublishItem("cancel-task", "preparing-item", "preparing-key");
    assert.ok(getCanceledScheduledPublishItems("cancel-task").has(JSON.stringify(["preparing-item", "preparing-key"])));
    assert.strictEqual(records.filter((entry) => entry.id === "preparing-record").length, 1);

    const stoppedRecord = { ...localRecord, id: "stopped-record", publishStatus: "scheduled", scheduledPublishAt: Date.now() + 100 };
    records.push(stoppedRecord);
    schedulePublishRecord(stoppedRecord);
    const countBeforeStop = publishPayloads.length;
    stopScheduledPublishScheduler();
    schedulePublishRecord(stoppedRecord);
    refreshScheduledPublishScheduler();
    await new Promise((resolve) => setTimeout(resolve, 180));
    assert.strictEqual(publishPayloads.length, countBeforeStop, "停止后不得启动到点计划或重新调度");
    assert.strictEqual(stoppedRecord.publishStatus, "scheduled", "停止保留未来计划记录");

    console.log("test:scheduled-publish-execution 全部通过");
  } finally {
    stopScheduledPublishScheduler();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
