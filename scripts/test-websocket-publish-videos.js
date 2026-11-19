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
const { createPublishExecutionGate, createPublishExecutionStore } = require("../src/main/services/publishExecution");
const executionDir = fs.mkdtempSync(path.join(os.tmpdir(), "matrix-ws-execution-"));

const root = path.join(__dirname, "..");
const platform = "\u6296\u97f3";
const toutiaoPlatform = "\u5934\u6761";
const xhsPlatform = "\u5c0f\u7ea2\u4e66";
const uploadUrl = "https://creator.douyin.com/creator-micro/content/post/video";
const toutiaoUploadUrl = "https://mp.toutiao.com/profile_v4/xigua/upload-video";
const xhsUploadUrl = "https://creator.xiaohongshu.com/publish/publish?from=menu&target=video";
const capturedPublishPayloads = [];
const progressEvents = [];
const taskResultEvents = [];
const changeDataCalls = [];
const resolvePublishCalls = [];
const scheduledPublishRecords = [];
const canceledSchedules = new Map();
const preflightCalls = [];
const publishLifecycleEvents = [];
const pageFailuresByPhone = new Map();
const retryableFailuresByPhone = new Map();
const publishFailuresByPhone = new Map();
const verificationPhones = new Set();
const heldPublishesByPhone = new Map();
let remoteDownloadIndex = 0;
let simulateSlowPreparation = false;
let preparationElapsed = 0;
let publishStore = null;
let testDocumentsRoot = path.join(os.tmpdir(), "matrixmedia-test-documents");
let onScheduledPublishEvent;
const notifications = [];
const verificationCalls = [];

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "electron") {
    return {
      app: { getPath: (name) => path.join(testDocumentsRoot, name) },
      BrowserWindow: { getAllWindows: () => [] },
    };
  }

  if (request === "../server/utils") {
    return {
      changeData: (payload) => {
        changeDataCalls.push(payload);
        return publishStore ? publishStore(payload) : { success: true, recordId: payload.item?.id };
      },
    };
  }

  if (request === "./publishNotification") {
    return { notifyPublishSuccess: (payload) => notifications.push(payload) };
  }

  if (request === "./puppeteerFile") {
    const mock = {
      runPuppeteerPreflight: async (data) => {
        preflightCalls.push(data);
        throw new Error("正式发布不应额外创建预检窗口");
      },
      runPuppeteerTask(data, transport, onFinish, onQueueStatus) {
        capturedPublishPayloads.push(data);
        if (simulateSlowPreparation) preparationElapsed += 5 * 60 * 1000;
        publishLifecycleEvents.push({ type: "publish", phone: data.phone });
        if (onQueueStatus) onQueueStatus({ queueState: "running" });
        const completePublish = () => {
          if (verificationPhones.has(data.phone)) {
            transport.reply("puppeteerFile-reply", {
              ...data,
              status: "verification_required",
              message: `抖音账号 ${data.phone} 需要接收短信验证码，请在弹出的抖音窗口中完成验证`,
              verificationRequired: true,
            });
          }
          const failure = publishFailuresByPhone.get(data.phone);
          const pageFailure = pageFailuresByPhone.get(data.phone);
          const retryableCount = retryableFailuresByPhone.get(data.phone) || 0;
          if (retryableCount) retryableFailuresByPhone.set(data.phone, retryableCount - 1);
          transport.reply("puppeteerFile-done", pageFailure
            ? { ...data, ...pageFailure }
            : retryableCount
            ? { ...data, status: false, nonRetryable: false, message: "模拟发布超时" }
            : failure
            ? {
              ...data,
              status: false,
              nonRetryable: true,
              message: failure,
            }
            : {
              ...data,
              status: true,
              message: "published",
            });
          if (typeof onFinish === "function") onFinish();
        };
        if (heldPublishesByPhone.has(data.phone)) heldPublishesByPhone.set(data.phone, completePublish);
        else setImmediate(completePublish);
      },
      createIpcTransport() {
        return { reply() {} };
      },
    };
    const gate = createPublishExecutionGate({
      enqueueTask: mock.runPuppeteerTask,
      store: createPublishExecutionStore(() => path.join(executionDir, "executions.json")),
    });
    mock.runPuppeteerTask = gate.enqueue;
    mock.getPublishExecutionResult = gate.getResult;
    mock.verifyMatrixPublishRecord = (record, outcome, publishedAt) => {
      verificationCalls.push({ record, outcome, publishedAt });
    };
    return mock;
  }

  if (request === "./resolvePublishFile") {
    return {
      isRemotePublishFile: (file) => /^https?:\/\//i.test(String(file || "").trim()),
      resolvePublishFile: async (file, options = {}) => {
        resolvePublishCalls.push({ file, options });
        const raw = String(file || "").trim();
        if (raw.endsWith("/preload-failure.mp4")) throw new Error("模拟下载失败");
        if (raw.endsWith("/preload-misses-deadline.mp4")) preparationElapsed += 90_000;

        if (/^https?:\/\//i.test(raw)) {
          if (simulateSlowPreparation) preparationElapsed += 90 * 1000;
          const localPath = path.join(
            os.tmpdir(),
            `matrixmedia-remote-${Date.now()}-${remoteDownloadIndex++}.mp4`,
          );
          fs.writeFileSync(localPath, "downloaded remote video");
          return {
            localPath,
            remoteUrl: raw,
            cleanup: () => {
              if (fs.existsSync(localPath)) {
                fs.unlinkSync(localPath);
              }
            },
          };
        }

        return {
          localPath: path.resolve(raw),
          remoteUrl: null,
          cleanup: null,
        };
      },
    };
  }

  if (request === "../config/ptConfig") {
    return {
      __esModule: true,
      default: {
        [platform]: {
          index: "https://creator.douyin.com/",
          upload: uploadUrl,
          useragent: "MatrixMediaTest/1.0",
        },
        [toutiaoPlatform]: {
          index: "https://mp.toutiao.com/profile_v4/index",
          upload: toutiaoUploadUrl,
          useragent: "MatrixMediaTest/1.0",
        },
        [xhsPlatform]: {
          index: "https://creator.xiaohongshu.com/new/home",
          upload: xhsUploadUrl,
          useragent: "MatrixMediaTest/1.0",
        },
      },
    };
  }

  if (request === "./accountLoginStatus") {
    return {
      getAccountLoginStatus: async () => ({ isLoggedIn: true, loginStatus: "valid" }),
      getAccountPartition: (phone, accountPlatform) => `persist:${phone}${accountPlatform}`,
    };
  }

  if (request === "./scheduledPublish") {
    return {
      cancelScheduledPublishItem(taskId, itemId, key, preparingRecord) {
        assert.strictEqual(preparingRecord?.matrixItemId, itemId, "预下载期间应定位到准备中的明细");
        assert.strictEqual(preparingRecord?.idempotencyKey, key);
        const items = canceledSchedules.get(taskId) || new Set();
        items.add(JSON.stringify([itemId, key]));
        canceledSchedules.set(taskId, items);
      },
      getCanceledScheduledPublishItems: (taskId) => canceledSchedules.get(taskId) || new Set(),
      cancelScheduledPublishRecords: async () => 0,
      parsePublishAt: (text, now) => ({ expired: new Date(text.replace(" ", "T")).getTime() <= now }),
      createScheduledRecord: (publishData, scheduledPublishAt) => ({
        ...publishData,
        id: `scheduled-${scheduledPublishRecords.length + 1}`,
        date: "2026-08-02",
        scheduledPublishAt,
        publishStatus: "scheduled",
      }),
      schedulePublishRecord: (record) => {
        scheduledPublishRecords.push(record);
      },
      subscribeScheduledPublishEvents: (listener) => { onScheduledPublishEvent = listener; return () => {}; },
    };
  }

  if (request === "./accountLoginWindow") {
    return {
      openAccountLoginWindow: async () => ({ ok: true }),
    };
  }

  if (request === "./appSettings") {
    return {
      getAppSettings: () => ({ webSocketServerUrl: "https://matrix.example.com" }),
    };
  }

  return originalLoad.call(this, request, parent, isMain);
};

async function main() {
  const { handlePublishVideo, handlePublishVideos, handleGetPublishTaskStatus, handleVerifyPublishResult,
    handleCancelPublishScheduleItem, registerWebSocketHandlers } = require("../src/main/services/websocketHandlers");

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "matrixmedia-publish-"));
  const firstVideoPath = path.join(tempDir, "video-a.mp4");
  const secondVideoPath = path.join(tempDir, "video-b.mp4");
  const thirdVideoPath = path.join(tempDir, "video-c.mp4");
  fs.writeFileSync(firstVideoPath, "fake video a");
  fs.writeFileSync(secondVideoPath, "fake video b");
  fs.writeFileSync(thirdVideoPath, "fake video c");

  const wsClient = {
    sendAck() {},
    sendProgress(taskId, progress, message) {
      progressEvents.push({ taskId, progress, message });
    },
    sendTaskResult(taskId, status, data) {
      const itemId = data.results?.[0]?.itemId;
      const recordId = itemId && capturedPublishPayloads.find((item) => item.matrixItemId === itemId)?.id;
      const historySaved = Boolean(recordId && changeDataCalls.some((call) => call.type === 'update' && call.item?.id === recordId && call.item?.publishStatus === 'success'));
      taskResultEvents.push({ taskId, status, data, historySaved });
    },
  };
  const scheduledResults = [];
  registerWebSocketHandlers({ registerTaskHandler() {}, sendTaskResult: (...args) => scheduledResults.push(args) });
  onScheduledPublishEvent({ matrixTaskId: "scheduled-task", matrixItemId: "scheduled-item", executionToken: "scheduled-token",
    publishStatus: "success", lastPublishAt: 1700000000000 });
  assert.strictEqual(scheduledResults[0][2].results[0].publishedAt, 1700000000000,
    "定时发布回执应携带实际确认时间");
  onScheduledPublishEvent({ matrixTaskId: "scheduled-task", matrixItemId: "unknown-item", executionToken: "scheduled-token",
    publishStatus: "failed", confirmationUnknown: true });
  assert.strictEqual(scheduledResults[1][2].results[0].confirmationUnknown, true,
    "定时发布回执必须保留待核验标记");

  const result = await handlePublishVideos(
    {
      taskId: "matrix-task-test",
      type: "publish_videos",
      data: {
        taskName: "Web publish test",
        tags: ["web-tag", "#shared"],
        captionMode: "batch",
        platforms: [platform, toutiaoPlatform, xhsPlatform],
        accounts: [
          {
            id: "account-1",
            phone: "13800138000",
            platform,
            partition: `persist:13800138000${platform}`,
          },
          {
            id: "account-2",
            phone: "13900139000",
            platform: toutiaoPlatform,
            partition: `persist:13900139000${toutiaoPlatform}`,
          },
          {
            id: "account-3",
            phone: "13700137000",
            platform: xhsPlatform,
            partition: `persist:13700137000${xhsPlatform}`,
          },
        ],
        videos: [
          {
            id: "video-1",
            filePath: firstVideoPath,
            projectName: "Project A",
            versionName: "v1",
          },
          {
            id: "video-2",
            filePath: secondVideoPath,
            projectName: "Project B",
            versionName: "v2",
          },
        ],
        captions: [
          { id: "caption-1", textContent: "Caption one\n#tag1", tags: ["caption-one", "shared"] },
          { id: "caption-2", textContent: "Caption two\n#tag2", tags: ["caption-two"] },
        ],
      },
    },
    wsClient,
  );

  assert.strictEqual(result.success, true);
  assert.strictEqual(result.action, "publish_videos");
  assert.strictEqual(result.status, "completed");
  assert.strictEqual(result.total, 6);
  assert.strictEqual(result.successCount, 6);
  assert.strictEqual(result.failCount, 0);
  assert.strictEqual(capturedPublishPayloads.length, 6);
  assert.strictEqual(changeDataCalls.filter((call) => call.type === "add").length, 6);
  assert.strictEqual(
    changeDataCalls.filter(
      (call) => call.type === "update" && call.item && call.item.publishStatus === "success",
    ).length,
    6,
  );

  assert.strictEqual(capturedPublishPayloads[0].pt, platform);
  assert.ok(capturedPublishPayloads[0].id);
  assert.strictEqual(capturedPublishPayloads[0].phone, "13800138000");
  assert.strictEqual(capturedPublishPayloads[0].bookName, "Web publish test");
  assert.strictEqual(capturedPublishPayloads[0].textOtherName, "Web publish test");
  assert.strictEqual(capturedPublishPayloads[0].filePath, firstVideoPath);
  assert.strictEqual(capturedPublishPayloads[0].url, uploadUrl);
  assert.strictEqual(capturedPublishPayloads[0].mmCliSuppressWindow, true);
  assert.strictEqual(capturedPublishPayloads[0].closeWindowAfterPublish, true);
  assert.strictEqual(capturedPublishPayloads[0].bt, "Caption one");
  assert.strictEqual(capturedPublishPayloads[0].bt2, "#tag1");
  assert.strictEqual(capturedPublishPayloads[0].bq, "#web-tag #shared #caption-one");
  assert.strictEqual(capturedPublishPayloads[0].data.textOtherName, "Web publish test");
  assert.strictEqual(capturedPublishPayloads[0].data.bt1, "Caption one");
  assert.strictEqual(capturedPublishPayloads[0].data.bt2, "#tag1");
  assert.strictEqual(capturedPublishPayloads[0].data.bq, "#web-tag #shared #caption-one");

  assert.strictEqual(capturedPublishPayloads[1].textOtherName, "Web publish test");
  assert.strictEqual(capturedPublishPayloads[1].filePath, secondVideoPath);
  assert.strictEqual(capturedPublishPayloads[1].data.bt1, "Caption two");
  assert.strictEqual(capturedPublishPayloads[1].data.bt2, "#tag2");
  assert.strictEqual(capturedPublishPayloads[1].data.bq, "#web-tag #shared #caption-two");

  assert.strictEqual(capturedPublishPayloads[2].pt, toutiaoPlatform);
  assert.strictEqual(capturedPublishPayloads[2].phone, "13900139000");
  assert.strictEqual(capturedPublishPayloads[2].textOtherName, "Web publish test");
  assert.strictEqual(capturedPublishPayloads[2].filePath, firstVideoPath);
  assert.strictEqual(capturedPublishPayloads[2].url, toutiaoUploadUrl);
  assert.strictEqual(capturedPublishPayloads[2].data.bt1, "Caption one");
  assert.strictEqual(capturedPublishPayloads[2].data.bq, "web-tag shared caption-one");

  assert.strictEqual(capturedPublishPayloads[3].pt, toutiaoPlatform);
  assert.strictEqual(capturedPublishPayloads[3].textOtherName, "Web publish test");
  assert.strictEqual(capturedPublishPayloads[3].filePath, secondVideoPath);
  assert.strictEqual(capturedPublishPayloads[3].data.bt1, "Caption two");
  assert.strictEqual(capturedPublishPayloads[3].data.bq, "web-tag shared caption-two");

  assert.strictEqual(capturedPublishPayloads[4].pt, xhsPlatform);
  assert.strictEqual(capturedPublishPayloads[4].phone, "13700137000");
  assert.strictEqual(capturedPublishPayloads[4].textOtherName, "Web publish test");
  assert.strictEqual(capturedPublishPayloads[4].filePath, firstVideoPath);
  assert.strictEqual(capturedPublishPayloads[4].url, xhsUploadUrl);
  assert.strictEqual(capturedPublishPayloads[4].data.bt1, "Caption one");
  assert.strictEqual(capturedPublishPayloads[4].data.bq, "web-tag shared caption-one");

  assert.strictEqual(capturedPublishPayloads[5].pt, xhsPlatform);
  assert.strictEqual(capturedPublishPayloads[5].textOtherName, "Web publish test");
  assert.strictEqual(capturedPublishPayloads[5].filePath, secondVideoPath);
  assert.strictEqual(capturedPublishPayloads[5].data.bt1, "Caption two");
  assert.strictEqual(capturedPublishPayloads[5].data.bq, "web-tag shared caption-two");

  assert.ok(progressEvents.some((event) => event.progress === 100));
  assert.deepStrictEqual(
    result.results.map((item) => ({ success: item.success, phone: item.phone, platform: item.platform })),
    [
      { success: true, phone: "13800138000", platform },
      { success: true, phone: "13800138000", platform },
      { success: true, phone: "13900139000", platform: toutiaoPlatform },
      { success: true, phone: "13900139000", platform: toutiaoPlatform },
      { success: true, phone: "13700137000", platform: xhsPlatform },
      { success: true, phone: "13700137000", platform: xhsPlatform },
    ],
  );

  const successUpdates = changeDataCalls.filter(
    (call) => call.type === "update" && call.item && call.item.publishStatus === "success",
  );
  assert.strictEqual(successUpdates[0].item.id, capturedPublishPayloads[0].id);
  assert.strictEqual(successUpdates[0].item.date, capturedPublishPayloads[0].date);
  assert.strictEqual(successUpdates[0].item.publishStatus, "success");
  assert.strictEqual(successUpdates[0].item.publishSuccessCount, 1);
  assert.ok(result.results[0].publishedAt > 0);
  assert.strictEqual(result.results[0].publishedAt, successUpdates[0].item.lastPublishAt,
    "回执和本地记录必须使用同一个平台确认时间");

  const assignedPublishCountBefore = capturedPublishPayloads.length;
  const assignedTaskEventCountBefore = taskResultEvents.length;
  const assignedResult = await handlePublishVideos(
    {
      taskId: "matrix-task-assignment-test",
      type: "publish_videos",
      data: {
        taskName: "Assigned publish test",
        captionMode: "batch",
        platforms: [platform, toutiaoPlatform, xhsPlatform],
        publishItemIds: ["publish-item-1", "publish-item-2", "publish-item-3"],
        accounts: [
          { id: "account-1", phone: "13800138000", platform },
          { id: "account-2", phone: "13900139000", platform: toutiaoPlatform },
          { id: "account-3", phone: "13700137000", platform: xhsPlatform },
        ],
        videos: [
          { id: "video-1", filePath: firstVideoPath },
          { id: "video-2", filePath: secondVideoPath },
          { id: "video-3", filePath: thirdVideoPath },
        ],
        captions: [{ id: "caption-1", textContent: "Assigned caption" }],
      },
    },
    wsClient,
  );

  assert.strictEqual(assignedResult.total, 3);
  assert.strictEqual(assignedResult.successCount, 3);
  assert.deepStrictEqual(assignedResult.results.map((item) => item.itemId), [
    "publish-item-1",
    "publish-item-2",
    "publish-item-3",
  ]);
  assert.deepStrictEqual(
    capturedPublishPayloads.slice(assignedPublishCountBefore).map((item) => item.filePath),
    [firstVideoPath, secondVideoPath, thirdVideoPath],
  );
  const assignedTaskEvents = taskResultEvents.slice(assignedTaskEventCountBefore);
  assert.strictEqual(
    assignedTaskEvents.length,
    3,
    "包括最后一项在内，每条平台确认必须立即进入持久化结果补报链路",
  );
  assert.deepStrictEqual(
    assignedTaskEvents.map((event) => event.data.results[0].itemId),
    ["publish-item-1", "publish-item-2", "publish-item-3"],
  );
  assert.ok(assignedTaskEvents.every((event) => !event.historySaved), "确认回执必须先于本地历史更新发送，避免后续异常丢失结果");

  const failedResult = await handlePublishVideos(
    {
      taskId: "matrix-task-failure-test",
      type: "publish_videos",
      data: {
        taskName: "Missing file test",
        captionMode: "batch",
        platforms: [platform],
        accounts: [{ id: "account-1", phone: "13800138000", platform }],
        videos: [{ id: "missing-video", filePath: path.join(tempDir, "missing.mp4") }],
        captions: [{ id: "caption-1", textContent: "Caption one" }],
      },
    },
    wsClient,
  );

  assert.strictEqual(failedResult.success, false);
  assert.strictEqual(failedResult.status, "failed");
  assert.strictEqual(failedResult.total, 1);
  assert.strictEqual(failedResult.successCount, 0);
  assert.strictEqual(failedResult.failCount, 1);
  assert.match(failedResult.results[0].error, /视频文件不存在/);

  const isolatedPublishCountBefore = capturedPublishPayloads.length;
  const isolatedTaskEventCountBefore = taskResultEvents.length;
  const isolatedChangeCallCountBefore = changeDataCalls.length;
  pageFailuresByPhone.set("13900139000", {
    status: false,
    message: "抖音发布页要求重新登录",
    nonRetryable: true,
    diagnostic: { metadataPath: "login-required.json" },
  });
  const isolatedResult = await handlePublishVideos(
    {
      taskId: "matrix-task-isolated-login-failure-test",
      type: "publish_videos",
      data: {
        taskName: "Isolated login failure test",
        captionMode: "batch",
        platforms: [platform],
        accounts: [
          { id: "account-1", phone: "13800138000", platform },
          { id: "account-2", phone: "13900139000", platform },
        ],
        videos: [{ id: "video-1", filePath: firstVideoPath }],
        captions: [{ id: "caption-1", textContent: "Caption one" }],
      },
    },
    wsClient,
  );
  pageFailuresByPhone.clear();

  assert.strictEqual(isolatedResult.success, false);
  assert.strictEqual(isolatedResult.status, "partial");
  assert.strictEqual(isolatedResult.total, 2);
  assert.strictEqual(isolatedResult.successCount, 1);
  assert.strictEqual(isolatedResult.failCount, 1);
  assert.strictEqual(capturedPublishPayloads.length, isolatedPublishCountBefore + 2);
  assert.strictEqual(preflightCalls.length, 0);
  assert.strictEqual(isolatedResult.results[0].phone, "13800138000");
  assert.strictEqual(isolatedResult.results[0].success, true);
  assert.strictEqual(isolatedResult.results[1].phone, "13900139000");
  assert.strictEqual(isolatedResult.results[1].success, false);
  assert.strictEqual(isolatedResult.results[1].attemptCount, 1);
  assert.strictEqual(isolatedResult.results[1].nonRetryable, true);
  assert.match(isolatedResult.results[1].error, /要求重新登录/);
  assert.ok(
    changeDataCalls
      .slice(isolatedChangeCallCountBefore)
      .some((call) =>
        call.type === "update" &&
        call.item?.publishStatus === "failed" &&
        /要求重新登录/.test(call.item?.lastPublishMessage || ""),
      ),
    "登录失效的发布项应写入本地失败记录",
  );
  assert.strictEqual(
    taskResultEvents.slice(isolatedTaskEventCountBefore).length,
    0,
    "没有发布明细身份时不提前发送无法确认归属的成功回执",
  );

  const singleFailurePreflightCountBefore = preflightCalls.length;
  const singleFailurePublishCountBefore = capturedPublishPayloads.length;
  pageFailuresByPhone.set("13900139000", {
    status: false,
    message: "抖音发布页要求重新登录",
    nonRetryable: true,
  });
  const singleFailureResult = await handlePublishVideos(
    {
      taskId: "matrix-task-single-login-failure-test",
      type: "publish_videos",
      data: {
        taskName: "Single login failure test",
        platforms: [platform],
        accounts: [{ id: "account-2", phone: "13900139000", platform }],
        videos: [{ id: "video-1", filePath: firstVideoPath }],
        captions: [{ id: "caption-1", textContent: "Caption one" }],
      },
    },
    wsClient,
  );
  pageFailuresByPhone.clear();

  assert.strictEqual(singleFailureResult.status, "failed");
  assert.strictEqual(singleFailureResult.successCount, 0);
  assert.strictEqual(singleFailureResult.failCount, 1);
  assert.strictEqual(singleFailureResult.results[0].attemptCount, 1);
  assert.strictEqual(
    preflightCalls.length,
    singleFailurePreflightCountBefore,
    "登录检查应在正式发布窗口中执行",
  );
  assert.strictEqual(capturedPublishPayloads.length, singleFailurePublishCountBefore + 1);

  const continueAfterFailurePublishCountBefore = capturedPublishPayloads.length;
  publishFailuresByPhone.set("13900139000", "单账号上传超时");
  const continueAfterFailureResult = await handlePublishVideos(
    {
      taskId: "matrix-task-continue-after-failure-test",
      type: "publish_videos",
      data: {
        taskName: "Continue after single account failure test",
        publishTimeoutMs: 1200,
        platforms: [platform],
        accounts: [
          { id: "account-1", phone: "13800138000", platform },
          { id: "account-2", phone: "13900139000", platform },
          { id: "account-3", phone: "13700137000", platform },
        ],
        videos: [{ id: "video-1", filePath: firstVideoPath }],
        captions: [{ id: "caption-1", textContent: "Continue caption" }],
      },
    },
    wsClient,
  );
  publishFailuresByPhone.clear();

  assert.strictEqual(continueAfterFailureResult.success, false);
  assert.strictEqual(continueAfterFailureResult.status, "partial");
  assert.strictEqual(continueAfterFailureResult.total, 3);
  assert.strictEqual(continueAfterFailureResult.successCount, 2);
  assert.strictEqual(continueAfterFailureResult.failCount, 1);
  assert.strictEqual(
    capturedPublishPayloads.length,
    continueAfterFailurePublishCountBefore + 3,
    "单个账号异常后仍应继续调用后续账号",
  );
  assert.strictEqual(capturedPublishPayloads.at(-3).publishTimeoutMs, 1200);
  assert.strictEqual(capturedPublishPayloads.at(-2).phone, "13900139000");
  assert.strictEqual(capturedPublishPayloads.at(-1).phone, "13700137000");
  assert.strictEqual(continueAfterFailureResult.results[1].success, false);
  assert.match(continueAfterFailureResult.results[1].error, /上传超时/);

  const verificationProgressCountBefore = progressEvents.length;
  verificationPhones.add("13800138000");
  const verificationResult = await handlePublishVideos(
    {
      taskId: "matrix-task-verification-test",
      type: "publish_videos",
      data: {
        taskName: "Douyin verification test",
        platforms: [platform],
        accounts: [{ id: "account-1", phone: "13800138000", platform }],
        videos: [{ id: "video-1", filePath: firstVideoPath }],
        captions: [{ id: "caption-1", textContent: "Verification caption" }],
      },
    },
    wsClient,
  );
  verificationPhones.clear();

  assert.strictEqual(verificationResult.success, true);
  assert.strictEqual(verificationResult.status, "completed");
  assert.ok(
    progressEvents
      .slice(verificationProgressCountBefore)
      .some((event) => event.message.includes("需要接收短信验证码")),
  );

  const remoteChangeCallCountBefore = changeDataCalls.length;
  const remotePublishCountBefore = capturedPublishPayloads.length;
  const remoteUrl = "https://matrix.example.com/api/matrix/publish/download/job-1/0";
  const remoteResult = await handlePublishVideos(
    {
      taskId: "matrix-task-remote-test",
      type: "publish_videos",
      data: {
        taskName: "Authorized download test",
        captionMode: "batch",
        platforms: [platform],
        accounts: [{ id: "account-1", phone: "13800138000", platform }],
        videos: [
          {
            id: "remote-video",
            videoUrl: remoteUrl,
            download: {
              url: remoteUrl,
              headers: {
                Authorization: "Bearer secure-token",
                "X-Matrix-Client-Id": "client-1",
                "X-Matrix-Task-Id": "task-1",
              },
              expiresAt: "2026-06-25T10:00:00.000Z",
            },
          },
        ],
        captions: [{ id: "caption-1", textContent: "Remote caption" }],
      },
    },
    wsClient,
  );

  assert.strictEqual(remoteResult.success, true);
  assert.strictEqual(remoteResult.status, "completed");
  assert.strictEqual(capturedPublishPayloads.length, remotePublishCountBefore + 1);
  assert.strictEqual(resolvePublishCalls.at(-1).file, remoteUrl);
  assert.deepStrictEqual(resolvePublishCalls.at(-1).options.headers, {
    Authorization: "Bearer secure-token",
    "X-Matrix-Client-Id": "client-1",
    "X-Matrix-Task-Id": "task-1",
  });
  assert.notStrictEqual(capturedPublishPayloads.at(-1).filePath, remoteUrl);
  assert.strictEqual(capturedPublishPayloads.at(-1).bt2, undefined);
  assert.strictEqual(capturedPublishPayloads.at(-1).data.bt2, undefined);

  const remoteChangeCalls = changeDataCalls.slice(remoteChangeCallCountBefore);
  const remoteRecordUpdate = remoteChangeCalls.find(
    (call) => call.type === "update" && Object.prototype.hasOwnProperty.call(call.item || {}, "matrixSourceVideoUrl"),
  );
  assert(remoteRecordUpdate);
  assert.strictEqual(remoteRecordUpdate.item.matrixSourceVideoUrl, "");

  const scheduledResolveCountBefore = resolvePublishCalls.length;
  const scheduledResult = await handlePublishVideos(
    {
      taskId: "matrix-task-scheduled-preload-test",
      type: "publish_videos",
      data: {
        taskName: "Scheduled preload test",
        scheduleMode: "scheduled",
        platforms: [platform],
        accounts: [{ id: "account-1", phone: "13800138000", platform }],
        videos: [{ id: "scheduled-video", videoPath: "http://127.0.0.1:3000/api/matrix/publish/download/job-1/0" }],
        publishItems: [{
          itemId: "scheduled-item",
          accountId: "account-1",
          phone: "13800138000",
          platform,
          videoId: "scheduled-video",
          videoPath: "http://127.0.0.1:3000/api/matrix/publish/download/job-1/0",
          scheduledPublishAt: Date.now() + 60 * 60 * 1_000,
          captionText: "Scheduled caption",
          location: "古隆中",
          region: "湖北省襄阳市襄城区",
          fullAddress: "湖北省襄阳市襄城区 303省道隆中路461-1号",
        }],
        captions: [],
      },
    },
    wsClient,
  );

  assert.strictEqual(scheduledResult.status, "scheduled");
  assert.strictEqual(resolvePublishCalls.length, scheduledResolveCountBefore + 1);
  assert.strictEqual(resolvePublishCalls.at(-1).file, "https://matrix.example.com/api/matrix/publish/download/job-1/0");
  assert.notStrictEqual(scheduledPublishRecords.at(-1).filePath, "http://127.0.0.1:3000/api/matrix/publish/download/job-1/0");
  assert.strictEqual(scheduledPublishRecords.at(-1).matrixItemId, "scheduled-item");
  assert.strictEqual(scheduledPublishRecords.at(-1).data.location, "古隆中");
  assert.strictEqual(scheduledPublishRecords.at(-1).data.region, "湖北省襄阳市襄城区");
  assert.strictEqual(scheduledPublishRecords.at(-1).data.fullAddress, "湖北省襄阳市襄城区 303省道隆中路461-1号");

  const priorityScheduledCountBefore = scheduledPublishRecords.length;
  const nearScheduledAt = Date.now() + (2 * 60 * 60 + 60) * 1_000;
  const farScheduledAt = Date.now() + 3 * 60 * 60 * 1_000;
  const priorityScheduledResult = await handlePublishVideos(
    {
      taskId: "matrix-task-scheduled-priority-test",
      type: "publish_videos",
      data: {
        taskName: "Scheduled priority test",
        scheduleMode: "scheduled",
        platforms: [platform],
        accounts: [
          { id: "account-late", phone: "13800138000", platform },
          { id: "account-early", phone: "13900139000", platform },
        ],
        videos: [
          { id: "video-late", filePath: firstVideoPath },
          { id: "video-early", filePath: secondVideoPath },
        ],
        publishItems: [
          {
            itemId: "scheduled-late-item",
            accountId: "account-late",
            phone: "13800138000",
            platform,
            videoId: "video-late",
            videoPath: firstVideoPath,
            scheduledPublishAt: farScheduledAt,
            captionText: "Late scheduled caption",
          },
          {
            itemId: "scheduled-early-item",
            accountId: "account-early",
            phone: "13900139000",
            platform,
            videoId: "video-early",
            videoPath: secondVideoPath,
            scheduledPublishAt: nearScheduledAt,
            captionText: "Early scheduled caption",
          },
        ],
        captions: [],
      },
    },
    wsClient,
  );

  assert.strictEqual(priorityScheduledResult.status, "scheduled");
  assert.deepStrictEqual(
    scheduledPublishRecords
      .slice(priorityScheduledCountBefore)
      .map((record) => record.matrixItemId),
    ["scheduled-early-item", "scheduled-late-item"],
    "系统定时任务应严格按发布时间由近到远登记",
  );

  const platformLifecycleCountBefore = publishLifecycleEvents.length;
  const platformPublishCountBefore = capturedPublishPayloads.length;
  const platformPriorityResult = await handlePublishVideos(
    {
      taskId: "matrix-task-platform-priority-test",
      type: "publish_videos",
      data: {
        taskName: "Platform priority test",
        scheduleMode: "platform",
        platforms: [platform],
        accounts: [
          { id: "account-late", phone: "13800138000", platform },
          { id: "account-early", phone: "13900139000", platform },
        ],
        videos: [
          { id: "video-late", filePath: firstVideoPath },
          { id: "video-early", filePath: secondVideoPath },
        ],
        publishItems: [
          {
            itemId: "platform-late-item",
            accountId: "account-late",
            phone: "13800138000",
            platform,
            videoId: "video-late",
            videoPath: firstVideoPath,
            scheduledPublishAt: farScheduledAt,
            captionText: "Late platform caption",
          },
          {
            itemId: "platform-early-item",
            accountId: "account-early",
            phone: "13900139000",
            platform,
            videoId: "video-early",
            videoPath: secondVideoPath,
            scheduledPublishAt: nearScheduledAt,
            captionText: "Early platform caption",
          },
        ],
        captions: [],
      },
    },
    wsClient,
  );

  assert.strictEqual(platformPriorityResult.status, "completed");
  assert.deepStrictEqual(
    platformPriorityResult.results.map((item) => item.itemId),
    ["platform-early-item", "platform-late-item"],
  );
  assert.deepStrictEqual(
    publishLifecycleEvents.slice(platformLifecycleCountBefore),
    [
      { type: "publish", phone: "13900139000" },
      { type: "publish", phone: "13800138000" },
    ],
    "平台定时任务应按发布时间逐项发布，在同一窗口检查就绪状态",
  );
  assert.deepStrictEqual(
    capturedPublishPayloads
      .slice(platformPublishCountBefore)
      .map((payload) => payload.platformScheduledPublishAt),
    [nearScheduledAt, farScheduledAt],
  );

  const mixedPublishCountBefore = capturedPublishPayloads.length;
  const mixedScheduledCountBefore = scheduledPublishRecords.length;
  const mixedResult = await handlePublishVideos(
    {
      taskId: "matrix-task-mixed-immediate-test",
      type: "publish_videos",
      data: {
        taskName: "Mixed immediate test",
        scheduleMode: "immediate",
        scheduleMixDistribution: true,
        platforms: [platform],
        accounts: [{ id: "account-1", phone: "13800138000", platform }],
        videos: [
          { id: "video-1", filePath: firstVideoPath },
          { id: "video-2", filePath: secondVideoPath },
        ],
        publishItems: [
          {
            itemId: "mixed-immediate-item",
            accountId: "account-1",
            phone: "13800138000",
            platform,
            videoId: "video-1",
            videoPath: firstVideoPath,
            scheduledPublishAt: Date.now() - 1_000,
            captionText: "Immediate item",
            location: "古隆中",
            region: "湖北省襄阳市襄城区",
            fullAddress: "湖北省襄阳市襄城区 303省道隆中路461-1号",
          },
          {
            itemId: "mixed-scheduled-item",
            accountId: "account-1",
            phone: "13800138000",
            platform,
            videoId: "video-2",
            videoPath: secondVideoPath,
            scheduledPublishAt: Date.now() + 60 * 60 * 1_000,
            captionText: "Scheduled item",
          },
        ],
      },
    },
    wsClient,
  );

  assert.strictEqual(mixedResult.success, true);
  assert.strictEqual(mixedResult.status, "running");
  assert.strictEqual(mixedResult.total, 2);
  assert.strictEqual(mixedResult.successCount, 1);
  assert.strictEqual(mixedResult.failCount, 0);
  assert.strictEqual(capturedPublishPayloads.length, mixedPublishCountBefore + 1);
  assert.strictEqual(capturedPublishPayloads.at(-1).data.location, "古隆中");
  assert.strictEqual(capturedPublishPayloads.at(-1).data.region, "湖北省襄阳市襄城区");
  assert.strictEqual(capturedPublishPayloads.at(-1).data.fullAddress, "湖北省襄阳市襄城区 303省道隆中路461-1号");
  assert.strictEqual(scheduledPublishRecords.length, mixedScheduledCountBefore + 1);
  assert.strictEqual(scheduledPublishRecords.at(-1).matrixTaskId, "matrix-task-mixed-immediate-test");
  assert.strictEqual(scheduledPublishRecords.at(-1).matrixItemId, "mixed-scheduled-item");
  assert.deepStrictEqual(
    mixedResult.results.map((item) => ({ itemId: item.itemId, success: item.success, status: item.status })),
    [
      { itemId: "mixed-immediate-item", success: true, status: undefined },
      { itemId: "mixed-scheduled-item", success: undefined, status: "scheduled" },
    ],
  );

  const preparingTask = {
    taskId: "cancel-while-preparing",
    type: "publish_videos",
    data: {
      scheduleMode: "immediate",
      scheduleMixDistribution: true,
      accounts: [{ id: "account-1", phone: "13800138000", platform }],
      videos: [{ id: "video-1", videoPath: "http://127.0.0.1:3000/video.mp4" }],
      publishItems: [{
        itemId: "preparing-item", idempotencyKey: "preparing-key", accountId: "account-1", platform,
        videoId: "video-1", scheduledPublishAt: Date.now() + 60_000,
      }],
    },
  };
  const failedPreload = {
    ...preparingTask.data.publishItems[0],
    itemId: "failed-preload", idempotencyKey: "failed-preload-key", phone: "preload-failure-account",
    videoPath: "http://127.0.0.1:3000/preload-failure.mp4", scheduledPublishAt: Date.now() + 60_000,
  };
  const laterSchedule = {
    ...failedPreload, itemId: "later-schedule", idempotencyKey: "later-schedule-key",
    videoPath: secondVideoPath, scheduledPublishAt: Date.now() + 120_000,
  };
  const immediate = {
    ...failedPreload, itemId: "immediate-after-preload-failure", idempotencyKey: "immediate-after-preload-failure-key",
    videoPath: firstVideoPath, scheduledPublishAt: Date.now() - 1_000,
  };
  const publishCountBeforeFailure = capturedPublishPayloads.length;
  const scheduleCountBeforeFailure = scheduledPublishRecords.length;
  const mixedWithFailure = await handlePublishVideos({
    ...preparingTask, taskId: "mixed-with-failed-preload",
    data: { ...preparingTask.data, publishItems: [immediate, failedPreload, laterSchedule] },
  }, wsClient);
  assert.strictEqual(mixedWithFailure.status, "running");
  assert.strictEqual(mixedWithFailure.successCount, 1);
  assert.strictEqual(mixedWithFailure.failCount, 1);
  assert.match(mixedWithFailure.results.find((item) => item.itemId === failedPreload.itemId).error, /视频预下载失败/);
  assert.strictEqual(capturedPublishPayloads.length, publishCountBeforeFailure + 1);
  assert.strictEqual(scheduledPublishRecords.length, scheduleCountBeforeFailure + 1);
  assert.strictEqual(scheduledPublishRecords.at(-1).matrixItemId, laterSchedule.itemId);

  const scheduledWithFailure = await handlePublishVideos({
    ...preparingTask, taskId: "scheduled-with-failed-preload",
    data: { ...preparingTask.data, scheduleMode: "scheduled", publishItems: [failedPreload] },
  }, wsClient);
  assert.strictEqual(scheduledWithFailure.status, "failed");
  assert.strictEqual(scheduledWithFailure.results[0].itemId, failedPreload.itemId);
  assert.strictEqual(scheduledWithFailure.failCount, 1);

  const clockBeforeDeadlineTest = Date.now;
  try {
    Date.now = () => clockBeforeDeadlineTest() + preparationElapsed;
    const missedDeadline = {
      ...failedPreload, itemId: "missed-deadline", idempotencyKey: "missed-deadline-key",
      videoPath: "http://127.0.0.1:3000/preload-misses-deadline.mp4",
    };
    const readyLater = { ...laterSchedule, itemId: "ready-later", idempotencyKey: "ready-later-key" };
    const publishNow = { ...immediate, itemId: "publish-after-expiry", idempotencyKey: "publish-after-expiry-key" };
    const result = await handlePublishVideos({
      ...preparingTask, taskId: "mixed-with-expired-preload",
      data: { ...preparingTask.data, publishItems: [publishNow, missedDeadline, readyLater] },
    }, wsClient);
    assert.strictEqual(result.results.find((item) => item.itemId === missedDeadline.itemId).status, "expired");
    assert.strictEqual(result.results.find((item) => item.itemId === publishNow.itemId).success, true);
    assert.strictEqual(scheduledPublishRecords.at(-1).matrixItemId, readyLater.itemId);
  } finally {
    Date.now = clockBeforeDeadlineTest;
    preparationElapsed = 0;
  }

  const beforePreparing = scheduledPublishRecords.length;
  const preparing = handlePublishVideos(preparingTask, wsClient);
  const canceled = await handleCancelPublishScheduleItem({ data: {
    matrixTaskId: preparingTask.taskId, itemId: "preparing-item", idempotencyKey: "preparing-key",
    actorUserId: "user", proof: "server-proof",
  } });
  assert.strictEqual(canceled.action, "cancel_publish_schedule_item");
  assert.strictEqual((await preparing).status, "canceled");
  assert.strictEqual((await handlePublishVideos(preparingTask, wsClient)).status, "canceled");
  assert.strictEqual(scheduledPublishRecords.length, beforePreparing, "下载完成和任务重发都不能恢复已取消计划");

  const retryPayloadStart = capturedPublishPayloads.length;
  const retryDownloadsStart = resolvePublishCalls.length;
  const retryUpdatesStart = changeDataCalls.length;
  const realNow = Date.now;
  try {
    simulateSlowPreparation = true;
    Date.now = () => realNow() + preparationElapsed;
    retryableFailuresByPhone.set("slow-account", 1);
    const retryResult = await handlePublishVideos({
      taskId: "matrix-task-slow-preparation-test", type: "publish_videos",
      data: {
        platforms: [platform], accounts: [{ phone: "slow-account", platform }],
        videos: [{ videoUrl: "https://example.com/slow-video.mp4" }],
        captions: [{ textContent: "Slow preparation" }],
      },
    }, wsClient);
    assert.strictEqual(retryResult.successCount, 1);
    assert.strictEqual(retryResult.results[0].attemptCount, 2);
    assert.deepStrictEqual(capturedPublishPayloads.slice(retryPayloadStart).map((item) => item.mmPublishAttemptLimit),
      [1, 1], "批量重试由外层统一计数，每次浏览器调用仅执行一次");
    assert.deepStrictEqual(capturedPublishPayloads.slice(retryPayloadStart).map((item) => item.publishTimeoutMs),
      [180000, 180000], "下载和排队超过六分钟后，重试也应获得完整执行额度");
    assert.deepStrictEqual(resolvePublishCalls.slice(retryDownloadsStart).map((item) => item.options.downloadTimeoutMs),
      [120000, 120000], "下载使用独立的超时额度");
    assert.strictEqual(preflightCalls.length, 0);
    assert.strictEqual(changeDataCalls.slice(retryUpdatesStart).filter((call) =>
      call.type === "update" && call.item?.publishStatus === "failed").length, 0,
    "自动重试成功前不能把中间失败写成终态，否则状态快照会提前结束服务端任务");
    assert.ok(changeDataCalls.slice(retryUpdatesStart).filter((call) =>
      call.type === "update" && call.item?.lastPublishMessage === "等待发布结果")
      .every((call) => call.item.publishStatus === "publishing"), "每次尝试开始都应处于发布中");
  } finally {
    simulateSlowPreparation = false;
    Date.now = realNow;
  }

  const exhaustedUpdatesStart = changeDataCalls.length;
  retryableFailuresByPhone.set("retry-exhausted-account", 2);
  const exhaustedResult = await handlePublishVideos({
    taskId: "matrix-task-exhausted-test", type: "publish_videos",
    data: {
      platforms: [platform], accounts: [{ phone: "retry-exhausted-account", platform }],
      videos: [{ filePath: firstVideoPath }], captions: [{ textContent: "Retry exhausted" }],
    },
  }, wsClient);
  assert.strictEqual(exhaustedResult.failCount, 1);
  assert.strictEqual(exhaustedResult.results[0].attemptCount, 2);
  assert.strictEqual(changeDataCalls.slice(exhaustedUpdatesStart).filter((call) =>
    call.type === "update" && call.item?.publishStatus === "failed").length, 1,
  "自动重试耗尽后只写入一次最终失败");

  const terminalBatchEvent = taskResultEvents.find(
    (event) => event.taskId === "matrix-task-test" && event.data.status === "completed",
  );
  assert.strictEqual(terminalBatchEvent, undefined);

  // 使用真实落盘和去重逻辑，重现“首次失败 -> 单条重发成功 -> 批量重发”的记录回写。
  testDocumentsRoot = path.join(tempDir, "publish-records");
  publishStore = require("../src/main/server/utils").changeData;
  const replayPhone = "record-replay-account";
  const replayData = {
    phone: replayPhone, platform, videoPath: firstVideoPath,
    itemId: "record-replay-item", idempotencyKey: "record-replay-key",
    matrixTaskId: "record-first-task", executionToken: "token-first",
    title: "Record replay", taskName: "Record replay",
  };
  const readRecords = () => Object.values(publishStore({
    type: "get", fileName: "pushData", item: { pageSize: 100 },
  }).data).flat();
  try {
    const notificationsBefore = notifications.length;
    publishFailuresByPhone.set(replayPhone, "模拟首次发布确认超时");
    await assert.rejects(handlePublishVideo({
      taskId: "record-first-task", data: replayData,
    }, wsClient), /模拟首次发布确认超时/);
    const originalRecord = readRecords()[0];
    assert.strictEqual(originalRecord.publishStatus, "failed");
    assert.strictEqual(notifications.length, notificationsBefore);

    publishFailuresByPhone.delete(replayPhone);
    replayData.executionToken = "token-retry";
    const replayResult = await handlePublishVideo({
      taskId: "record-replay-task", data: replayData,
    }, wsClient);
    assert.strictEqual(replayResult.success, true);
    assert.strictEqual(capturedPublishPayloads.at(-1).id, originalRecord.id);
    assert.strictEqual(readRecords().length, 1);
    assert.strictEqual(readRecords()[0].publishStatus, "success");
    assert.strictEqual(readRecords()[0].publishAttemptCount, 2);
    assert.strictEqual(readRecords()[0].executionToken, "token-retry", "重发应落盘当前执行令牌");
    assert.strictEqual(readRecords()[0].taskId, replayData.matrixTaskId, "本地状态应归属父发布任务");
    const retrySnapshot = await handleGetPublishTaskStatus({ taskId: "retry-snapshot", data: { matrixTaskId: replayData.matrixTaskId } }, wsClient);
    assert.strictEqual(retrySnapshot.results[0].executionToken, "token-retry");
    assert.strictEqual(retrySnapshot.results[0].status, "success");
    assert.strictEqual(notifications.length, notificationsBefore + 1);

    const beforeBatchReplay = capturedPublishPayloads.length;
    const batchReplay = await handlePublishVideos({
      taskId: "record-batch-replay-task", data: {
        executionToken: "token-batch",
        taskName: "Record replay", platforms: [platform],
        accounts: [{ id: "replay-account", phone: replayPhone, platform }],
        videos: [{ id: "replay-video", filePath: firstVideoPath }],
        publishItems: [{
          ...replayData, accountId: "replay-account", videoId: "replay-video",
          captionText: "Record replay",
        }],
      },
    }, wsClient);
    assert.strictEqual(batchReplay.successCount, 1);
    assert.strictEqual(capturedPublishPayloads.length, beforeBatchReplay, "已成功的明细不能再次启动发布");
    assert.strictEqual(capturedPublishPayloads.at(-1).id, originalRecord.id);
    assert.strictEqual(readRecords().length, 1);
    assert.strictEqual(readRecords()[0].publishStatus, "success");
    assert.strictEqual(readRecords()[0].publishAttemptCount, 2, "复用结果不能增加真实发布次数");
    assert.strictEqual(readRecords()[0].executionToken, "token-retry");
    assert.strictEqual(readRecords()[0].taskId, replayData.matrixTaskId);
    assert.strictEqual(notifications.length, notificationsBefore + 1);
    const replayReceipt = taskResultEvents.findLast(event => event.taskId === "record-batch-replay-task" && event.data.results?.[0]?.success);
    assert.strictEqual(replayReceipt.data.results[0].executionToken, "token-batch", "复用结果必须按新请求的令牌回执");
    assert.strictEqual(replayReceipt.data.results[0].publishedAt, replayResult.publishedAt);

    const cleanedSourceResult = await handlePublishVideo({
      taskId: "record-cleaned-source-replay",
      data: { ...replayData, videoPath: path.join(tempDir, "already-cleaned.mp4") },
    }, wsClient);
    assert.strictEqual(cleanedSourceResult.success, true, "源视频已清理时应直接返回已有成功结果");
    assert.strictEqual(capturedPublishPayloads.length, beforeBatchReplay);
    const record = readRecords()[0];
    const snapshot = await handleGetPublishTaskStatus({ taskId: "snapshot-test", data: { matrixTaskId: record.taskId } }, wsClient);
    const snapshotItem = snapshot.results.find((item) => item.id === record.id);
    assert.strictEqual(snapshotItem.publishedAt, record.lastPublishAt, "状态快照应保留客户端确认时间");
    publishStore({ type: "update", fileName: "pushData", item: {
      id: record.id, date: record.date, publishStatus: "failed", confirmationUnknown: true,
    } });
    const unknownSnapshot = await handleGetPublishTaskStatus({ taskId: "unknown-snapshot", data: { matrixTaskId: record.taskId } }, wsClient);
    assert.strictEqual(unknownSnapshot.results.find((item) => item.id === record.id).confirmationUnknown, true,
      "重连快照必须保留待核验标记");

    await handlePublishVideo({
      taskId: "record-distinct-task",
      data: { ...replayData, itemId: "distinct-item", idempotencyKey: "distinct-key" },
    }, wsClient);
    assert.strictEqual(readRecords().length, 2, "同素材的不同发布项仍需独立保存");
    assert.notStrictEqual(capturedPublishPayloads.at(-1).id, originalRecord.id);

    const unknownPhone = "unknown-result-account";
    pageFailuresByPhone.set(unknownPhone, { status: false, nonRetryable: true, confirmationUnknown: true, message: "模拟确认未知" });
    await assert.rejects(handlePublishVideo({ taskId: "unknown-result-task", data: {
      matrixTaskId: "unknown-result-task", itemId: "unknown-result-item", idempotencyKey: "unknown-result-key",
      executionToken: "unknown-token", phone: unknownPhone, platform, videoPath: firstVideoPath, title: "Unknown",
    } }, wsClient), /模拟确认未知/);
    const failedSnapshot = await handleGetPublishTaskStatus({ taskId: "unknown-result-snapshot", data: { matrixTaskId: "unknown-result-task" } }, wsClient);
    assert.strictEqual(failedSnapshot.results[0].confirmationUnknown, true, "即时发布失败的快照必须保留待核验标记");
    await handleVerifyPublishResult({ data: { matrixTaskId: "unknown-result-task", itemId: "unknown-result-item", outcome: "not_published" } });
    assert.strictEqual(verificationCalls.at(-1).record.matrixItemId, "unknown-result-item");
    await assert.rejects(handleVerifyPublishResult({ data: { matrixTaskId: "other-task", itemId: "unknown-result-item", outcome: "not_published" } }), /未找到唯一/);
    pageFailuresByPhone.delete(unknownPhone);

    const batchUnknownPhone = "unknown-batch-account";
    const unknownBatchPublishCountBefore = capturedPublishPayloads.length;
    pageFailuresByPhone.set(batchUnknownPhone, { status: false, nonRetryable: false, confirmationUnknown: true, message: "模拟批量确认未知" });
    const unknownBatch = await handlePublishVideos({ taskId: "unknown-batch-task", data: {
      platforms: [platform], accounts: [{ id: "unknown-batch-account", phone: batchUnknownPhone, platform }],
      videos: [{ id: "unknown-video", filePath: firstVideoPath }],
      publishItems: [{ itemId: "unknown-batch-item", idempotencyKey: "unknown-batch-key",
        accountId: "unknown-batch-account", phone: batchUnknownPhone, platform,
        videoId: "unknown-video", videoPath: firstVideoPath, captionText: "Unknown batch" }],
    } }, wsClient);
    assert.strictEqual(unknownBatch.results[0].confirmationUnknown, true);
    assert.strictEqual(unknownBatch.results[0].nonRetryable, true, "待核验状态在重试边界上应被视为不可重发");
    assert.strictEqual(unknownBatch.results[0].attemptCount, 1, "结果待核验时不能因 nonRetryable 标志缺失而重发");
    assert.strictEqual(capturedPublishPayloads.length, unknownBatchPublishCountBefore + 1, "待核验只提交一次");
    const unknownBatchSnapshot = await handleGetPublishTaskStatus({ taskId: "unknown-batch-snapshot", data: { matrixTaskId: "unknown-batch-task" } }, wsClient);
    assert.strictEqual(unknownBatchSnapshot.results[0].confirmationUnknown, true, "批量发布失败的快照必须保留待核验标记");
    pageFailuresByPhone.delete(batchUnknownPhone);
    const statusTaskId = "scheduled-snapshot";
    for (const publishStatus of ["scheduled", "publishing"]) {
      await publishStore({ type: "add", fileName: "pushData", item: {
        id: publishStatus, taskId: statusTaskId, date: readRecords()[0].date, scheduledTask: true,
        matrixItemId: publishStatus, executionToken: "status-token", publishStatus,
      } });
    }
    const statusSnapshot = await handleGetPublishTaskStatus({ taskId: "snapshot", data: { matrixTaskId: statusTaskId } }, wsClient);
    assert.strictEqual(statusSnapshot.results.find(({ itemId }) => itemId === "scheduled").status, "scheduled");
    assert.strictEqual(statusSnapshot.results.find(({ itemId }) => itemId === "publishing").status, "running");
    assert.strictEqual(statusSnapshot.pendingCount, 1);
    assert.strictEqual(statusSnapshot.runningCount, 1);
  } finally {
    publishStore = null;
    publishFailuresByPhone.delete(replayPhone);
  }

  // 混合分散任务首次失败后，自动重试与单条重发到达同一共用入口。
  const racePhone = "mixed-retry-race";
  const raceItemId = "mixed-retry-race-item";
  retryableFailuresByPhone.set(racePhone, 1);
  const beforeRace = capturedPublishPayloads.length;
  const raceBatch = handlePublishVideos({ taskId: "mixed-race-batch", data: {
    scheduleMode: "immediate", scheduleMixDistribution: true, platforms: [platform],
    accounts: [{ id: "race-account", phone: racePhone, platform }],
    videos: [{ id: "race-video", filePath: firstVideoPath }],
    publishItems: [{ itemId: raceItemId, idempotencyKey: "mixed-race-key", accountId: "race-account",
      phone: racePhone, platform, videoId: "race-video", videoPath: firstVideoPath,
      captionText: "Mixed race", scheduledPublishAt: Date.now() - 1000 }],
  } }, wsClient);
  const waitUntil = async (condition) => {
    const deadline = Date.now() + 5000;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error("等待重复发布回归测试条件超时");
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };
  await waitUntil(() => progressEvents.some(event => event.taskId === "mixed-race-batch" && event.message.includes("自动重试")));
  heldPublishesByPhone.set(racePhone, null);
  await waitUntil(() => typeof heldPublishesByPhone.get(racePhone) === "function");
  const raceSingle = handlePublishVideo({ taskId: "mixed-race-single", data: {
    itemId: raceItemId, idempotencyKey: "mixed-race-key", phone: racePhone,
    platform, videoPath: firstVideoPath, title: "Mixed race",
  } }, wsClient);
  await new Promise(resolve => setImmediate(resolve));
  assert.strictEqual(capturedPublishPayloads.length, beforeRace + 2, "失败后仅有一次有效重试，单条指令必须复用");
  heldPublishesByPhone.get(racePhone)();
  const [batchResult, singleResult] = await Promise.all([raceBatch, raceSingle]);
  assert.strictEqual(batchResult.successCount, 1);
  assert.strictEqual(singleResult.success, true);
  assert.strictEqual(singleResult.data.taskId, "mixed-race-single");
  assert.strictEqual(singleResult.data.publishReused, true);
  heldPublishesByPhone.delete(racePhone);

  console.log("test-websocket-publish-videos passed");
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    Module._load = originalLoad;
    assert.ok(executionDir.startsWith(path.join(os.tmpdir(), "matrix-ws-execution-")));
    fs.rmSync(executionDir, { recursive: true, force: true });
  });
