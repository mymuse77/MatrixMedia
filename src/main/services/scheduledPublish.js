"use strict";

import fs from "fs";
import path from "path";
import { ipcMain } from "electron";
import ptConfig from "../config/ptConfig";
import { runPuppeteerTask, getPublishExecutionResult } from "./puppeteerFile";
import { changeData } from "../server/utils";
import { normalizeCreativeStatement } from "../../shared/creativeStatement.js";
import { isRemotePublishFile, resolvePublishFile } from "./resolvePublishFile";
import { getAppSettings } from "./appSettings";
import { notifyPublishSuccess } from "./publishNotification";

const MAX_TIMER_DELAY_MS = 24 * 60 * 60 * 1000;
const REFRESH_INTERVAL_MS = 60 * 1000;
const MAX_PUBLISH_ATTEMPTS = 4;
const PUBLISH_RETRY_DELAYS_MS = [1_000, 3_000, 8_000];
const scheduledTimers = new Map();
const scheduledPreloadPromises = new Map();
let schedulerStarted = false;
let schedulerStopped = false;
let refreshInterval = null;
const scheduledPublishListeners = new Set();

export function subscribeScheduledPublishEvents(listener) {
  scheduledPublishListeners.add(listener);
  return () => scheduledPublishListeners.delete(listener);
}

function emitScheduledPublishEvent(record, patch) {
  const nextRecord = { ...record, ...patch };
  for (const listener of scheduledPublishListeners) {
    try {
      listener(nextRecord);
    } catch (error) {
      console.warn("[scheduledPublish] 状态通知失败:", error?.message || error);
    }
  }
}

function pad(n) {
  return String(n).padStart(2, "0");
}

function todayYmd(nowMs = Date.now()) {
  const d = new Date(nowMs);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function parseDateParts(value) {
  const text = String(value || "").trim();
  const m = text.match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2}):(\d{2})$/);
  if (!m) {
    return { ok: false, error: "定时发布时间格式应为 YYYY-MM-DD HH:mm:ss" };
  }
  const nums = m.slice(1).map((v) => Number(v));
  const [year, month, day, hour, minute, second] = nums;
  const dt = new Date(year, month - 1, day, hour, minute, second, 0);
  const valid =
    dt.getFullYear() === year &&
    dt.getMonth() === month - 1 &&
    dt.getDate() === day &&
    dt.getHours() === hour &&
    dt.getMinutes() === minute &&
    dt.getSeconds() === second;
  if (!valid) {
    return { ok: false, error: "定时发布时间不是有效日期" };
  }
  return { ok: true, text, value: dt.getTime() };
}

export function parsePublishAt(value, nowMs = Date.now()) {
  const parsed = parseDateParts(value);
  if (!parsed.ok) return parsed;
  if (parsed.value <= nowMs) {
    return { ok: false, expired: true, error: "定时发布时间必须是未来时间" };
  }
  return { ok: true, value: parsed.value, text: parsed.text };
}

export function createScheduledRecord(
  recordItem,
  publishAtText,
  nowMs = Date.now()
) {
  const parsed = parsePublishAt(publishAtText, nowMs);
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  return {
    ...recordItem,
    date: recordItem.date || todayYmd(nowMs),
    scheduledTask: true,
    scheduledPublishAt: parsed.value,
    scheduledPublishAtText: parsed.text,
    publishStatus: "scheduled",
    publishAttemptCount: Number(recordItem.publishAttemptCount) || 1,
    publishMaxAttempts: MAX_PUBLISH_ATTEMPTS,
    republishCount: Number(recordItem.republishCount) || 0,
    publishSuccessCount: Number(recordItem.publishSuccessCount) || 0,
    publishFailCount: Number(recordItem.publishFailCount) || 0,
    lastPublishMessage: "等待定时发布",
    lastPublishAt: nowMs,
  };
}

export function isExpiredScheduledRecord(record, nowMs = Date.now()) {
  return (
    !!record &&
    record.scheduledTask === true &&
    record.publishStatus === "scheduled" &&
    Number(record.scheduledPublishAt) <= nowMs
  );
}

export function buildTaskPayloadFromRecord(record) {
  const cfg = ptConfig[record.pt] || {};
  if (record.textType === "article") {
    return {
      taskId: Date.now() + Math.random(),
      bookName: record.bookName || record.textOtherName || "",
      textType: "article",
      data: {
        title: record.bt || record.textOtherName || "",
        content: record.content || "",
        articleFilePath: record.articleFilePath || record.filePath || "",
        coverPath: record.coverPath || "",
        category: record.category || "前端",
        tags: record.bq || record.tags || "前端 electron",
        summary: record.summary || "",
      },
      textOtherName: record.textOtherName || record.bt || "",
      selectedFile:
        record.selectedFile ||
        path.basename(record.articleFilePath || record.filePath || ""),
      url: record.uploadUrl || cfg.upload || record.url,
      show: false,
      mmCliSuppressWindow: true,
      closeWindowAfterPublish: true,
      useragent: record.useragent || cfg.useragent,
      partition: record.partition,
      pt: record.pt,
      phone: record.phone,
      date: record.date,
      coverPath: record.coverPath || "",
    };
  }
  return {
    taskId: Date.now() + Math.random(),
    matrixTaskId: record.matrixTaskId,
    matrixItemId: record.matrixItemId || record.itemId,
    idempotencyKey: record.idempotencyKey,
    executionToken: record.executionToken,
    bookName: record.bookName || record.textOtherName || "",
    textType: record.textType || "local",
    data: {
      textOtherName: record.textOtherName || "",
      bt1: record.bt || "",
      bt2: record.bt2 || "",
      bt2Filled: record.bt2Filled || "",
      bq: record.bq || "",
      bdText: "",
      address: record.data?.address || record.location || "",
      region: record.data?.region || "",
      fullAddress: record.data?.fullAddress || "",
      creativeStatement: normalizeCreativeStatement(record.creativeStatement),
    },
    textOtherName: record.textOtherName || "",
    selectedFile: record.selectedFile || path.basename(record.filePath || ""),
    url: record.uploadUrl || cfg.upload || record.url,
    show: false,
    mmCliSuppressWindow: false,
    publishMode: record.publishMode || "publish",
    publishToDraft: record.publishMode === "draft",
    publishOptions: record.publishOptions || {},
    closeWindowAfterPublish: true,
    useragent: record.useragent || cfg.useragent,
    partition: record.partition,
    filePath: record.filePath,
    pt: record.pt,
    phone: record.phone,
    date: record.date,
  };
}

function updateRecord(record, patch) {
  if (!record || !record.id || !record.date) return false;
  // 成功事件先进入 WebSocket 持久化补报队列，历史文件写入不能阻断回执。
  emitScheduledPublishEvent(record, patch);
  try {
    const result = changeData({
      fileName: "pushData",
      type: "update",
      item: {
        id: record.id,
        date: record.date,
        ...patch,
      },
    });
    if (result?.success === false) throw new Error(result.message || '发布历史写入失败');
    return true;
  } catch (error) {
    console.error('[scheduledPublish] 本地状态保存失败', { taskId: record.matrixTaskId, itemId: record.matrixItemId, error: error?.stack || String(error) });
    return false;
  }
}

function getScheduledRecordKey(record) {
  return `${record?.date || ""}:${record?.id || ""}`;
}

function isLoopbackHostname(hostname) {
  const normalized = String(hostname || "").trim().toLowerCase();
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1" || normalized === "[::1]";
}

function normalizeScheduledVideoUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";

  let serverOrigin = "";
  try {
    const configuredUrl = String(getAppSettings()?.webSocketServerUrl || "").trim();
    serverOrigin = configuredUrl ? new URL(configuredUrl).origin : "";
  } catch (_) {
    serverOrigin = "";
  }
  if (!serverOrigin) return raw;

  try {
    const serviceUrl = new URL(serverOrigin);
    if (/^https?:\/\//i.test(raw)) {
      const sourceUrl = new URL(raw);
      if (isLoopbackHostname(sourceUrl.hostname) && !isLoopbackHostname(serviceUrl.hostname)) {
        return new URL(sourceUrl.pathname + sourceUrl.search + sourceUrl.hash, serviceUrl).toString();
      }
      return sourceUrl.toString();
    }
    return new URL(raw, serviceUrl).toString();
  } catch (_) {
    return raw;
  }
}

async function preloadScheduledRecord(record) {
  if (!record || record.textType === "article") return record;

  const localPath = String(record.filePath || "").trim();
  if (localPath && !isRemotePublishFile(localPath) && fs.existsSync(localPath)) {
    return record;
  }

  const sourceUrl = normalizeScheduledVideoUrl(record.sourceVideoUrl || (isRemotePublishFile(localPath) ? localPath : ""));
  if (!sourceUrl) {
    throw new Error("定时发布视频缺少可下载地址");
  }

  const key = getScheduledRecordKey(record);
  const existingPromise = scheduledPreloadPromises.get(key);
  if (existingPromise) return existingPromise;

  const preloadPromise = resolvePublishFile(sourceUrl, {
    headers: record.downloadHeaders,
    cacheKey: record.matrixItemId || record.serverId || record.itemId || record.id,
  }).then((resolved) => {
    if (!resolved?.localPath || !fs.existsSync(resolved.localPath)) {
      throw new Error("视频预下载完成但本地缓存不存在");
    }

    const patch = {
      filePath: resolved.localPath,
      selectedFile: path.basename(resolved.localPath),
      sourceVideoUrl: sourceUrl,
      lastPublishMessage: "视频已预下载，等待定时发布",
      lastPublishAt: Date.now(),
    };
    updateRecord(record, patch);
    return { ...record, ...patch };
  }).finally(() => {
    if (scheduledPreloadPromises.get(key) === preloadPromise) {
      scheduledPreloadPromises.delete(key);
    }
  });

  scheduledPreloadPromises.set(key, preloadPromise);
  return preloadPromise;
}

function listScheduledRecords(statuses = ["scheduled"]) {
  const result = changeData({
    fileName: "pushData",
    type: "get",
    item: {
      page: 1,
      pageSize: 10000,
    },
  });
  const data = (result && result.data) || {};
  const rows = [];
  Object.keys(data).forEach((date) => {
    (data[date] || []).forEach((item) => {
      if (
        item &&
        item.scheduledTask === true &&
        statuses.includes(item.publishStatus)
      ) {
        rows.push({ ...item, date: item.date || date });
      }
    });
  });
  return rows.sort((left, right) => {
    const leftScheduledAt = Number(left.scheduledPublishAt);
    const rightScheduledAt = Number(right.scheduledPublishAt);
    const leftPriority = Number.isFinite(leftScheduledAt)
      ? leftScheduledAt
      : Number.POSITIVE_INFINITY;
    const rightPriority = Number.isFinite(rightScheduledAt)
      ? rightScheduledAt
      : Number.POSITIVE_INFINITY;
    return leftPriority - rightPriority;
  });
}

export function getCanceledScheduledPublishItems(matrixTaskId) {
  return new Set(listScheduledRecords(["canceled"])
    .filter((record) => record.matrixTaskId === matrixTaskId)
    .map((record) => JSON.stringify([record.matrixItemId, record.idempotencyKey])));
}

export function cancelScheduledPublishItem(matrixTaskId, itemId, idempotencyKey, preparingRecord) {
  const records = listScheduledRecords(["scheduled", "canceled", "publishing", "success"]).filter((record) =>
    record.matrixTaskId === matrixTaskId &&
    record.matrixItemId === itemId &&
    record.idempotencyKey === idempotencyKey
  );
  const [record] = records;
  const executed = getPublishExecutionResult({ matrixItemId: itemId, idempotencyKey });
  if (executed?.status === true || (records.length === 1 && record.publishStatus === "success")) {
    throw new Error("取消失败，视频已成功发布");
  }
  if (records.length === 1 && record.publishStatus === "publishing") {
    throw new Error("发布已开始，无法取消，请查看后续发布结果");
  }
  if (records.length > 1 || (!record && !preparingRecord) || executed) {
    throw new Error("未找到可取消的定时计划，发布可能已开始，请刷新任务状态");
  }

  if (record?.publishStatus === "canceled") return;
  const patch = {
    publishStatus: "canceled",
    lastPublishMessage: "发布计划已取消",
    lastPublishAt: Date.now(),
  };
  if (!record) {
    const saved = changeData({
      fileName: "pushData",
      type: "add",
      item: { ...preparingRecord, ...patch, scheduledTask: true },
    });
    if (saved?.success !== true) throw new Error("客户端未能保存取消结果，请重试");
    return;
  }
  if (!updateRecord(record, patch)) {
    throw new Error("客户端未能保存取消结果，请重试");
  }
  const key = getScheduledRecordKey(record);
  clearTimeout(scheduledTimers.get(key));
  scheduledTimers.delete(key);
}

export async function cancelScheduledPublishRecords(matrixTaskId) {
  const targetTaskId = String(matrixTaskId || "").trim();
  if (!targetTaskId) return 0;
  const records = listScheduledRecords().filter((record) => String(record.matrixTaskId || "").trim() === targetTaskId);
  for (const record of records) {
    const key = `${record.date || ""}:${record.id}`;
    const timer = scheduledTimers.get(key);
    if (timer) clearTimeout(timer);
    scheduledTimers.delete(key);
    const canceled = changeData({
      fileName: "pushData",
      type: "update",
      item: {
        id: record.id,
        date: record.date,
        publishStatus: "canceled",
        lastPublishMessage: "发布计划已取消",
        lastPublishAt: Date.now(),
      },
    });
    const deleted = changeData({
      fileName: "pushData",
      type: "delete",
      item: { id: record.id, date: record.date },
    });
    if (canceled?.success === false && deleted?.success === false) {
      throw new Error(deleted.message || canceled.message || `取消发布计划失败: ${record.id}`);
    }
  }
  return records.length;
}

function finishScheduledRecord(record, payload) {
  if (payload && payload.skipped && payload.confirmationUnknown !== true) {
    updateRecord(record, {
      publishStatus: "skipped",
      publishSuccessCount: 0,
      publishFailCount: 0,
      lastPublishMessage:
        (payload && payload.message) || "用户关闭窗口，已跳过发布",
      lastPublishAt: Date.now(),
    });
    return;
  }
  const ok = payload && payload.status === true && payload.confirmationUnknown !== true;
  if (ok && !payload.publishReused) {
    notifyPublishSuccess({
      phone: record.phone,
      platform: record.pt,
      videoName: record.filePath || record.sourceVideoUrl || record.selectedFile,
    });
  }
  updateRecord(record, {
    publishStatus: ok ? "success" : "failed",
    confirmationUnknown: !ok && payload?.confirmationUnknown === true,
    publishSuccessCount: ok ? 1 : 0,
    publishFailCount: ok ? 0 : 1,
    lastPublishMessage:
      (payload && payload.message) || (ok ? "发布成功" : "发布失败"),
    lastPublishAt: ok ? Number(payload.publishedAt) || Date.now() : Date.now(),
  });
}

function executeScheduledRecord(record) {
  if (schedulerStopped || !record || !record.id) return;
  executeScheduledRecordAsync(record).catch((e) => {
    console.error("[scheduledPublish] 执行定时发布失败:", e && e.message);
    updateRecord(record, {
      publishStatus: "failed",
      publishFailCount: 1,
      lastPublishMessage: (e && e.message) || "定时发布执行失败",
      lastPublishAt: Date.now(),
    });
  });
}

async function executeScheduledRecordAsync(record) {
  if (schedulerStopped || !record || !record.id) return;

  const savedResult = getPublishExecutionResult(record);
  if (savedResult) {
    finishScheduledRecord(record, { ...savedResult, publishReused: true });
    return;
  }

  let publishFilePath = record.filePath;

  if (record.textType !== "article") {
    if (!publishFilePath || isRemotePublishFile(publishFilePath) || !fs.existsSync(publishFilePath)) {
      updateRecord(record, {
        publishStatus: "failed",
        publishFailCount: 1,
        lastPublishMessage: "定时视频本地缓存不存在，请重新创建定时任务",
        lastPublishAt: Date.now(),
      });
      return;
    }
  }

  if (
    record.textType === "article" &&
    !String(record.content || "").trim() &&
    (!record.articleFilePath || !fs.existsSync(record.articleFilePath))
  ) {
    updateRecord(record, {
      publishStatus: "failed",
      publishFailCount: 1,
      lastPublishMessage: "文章正文文件不存在",
      lastPublishAt: Date.now(),
    });
    return;
  }

  const taskPayload = buildTaskPayloadFromRecord({
      ...record,
      filePath: publishFilePath,
  });
  const taskId = taskPayload.taskId;
  const started = updateRecord(record, {
      publishStatus: "publishing",
      lastPublishMessage: "定时任务开始发布",
      lastPublishAt: Date.now(),
  });
  if (!started) return;

  let finalPayload = null;
  for (let attempt = 1; attempt <= MAX_PUBLISH_ATTEMPTS; attempt += 1) {
    if (schedulerStopped) break;
    const attemptSaved = updateRecord(record, {
        publishStatus: "publishing",
        publishAttemptCount: attempt,
        lastPublishMessage: attempt === 1 ? "定时任务开始发布" : `发布失败，正在进行第 ${attempt} 次重试`,
        lastPublishAt: Date.now(),
    });
    if (!attemptSaved) return;
    const attemptPayload = await new Promise((resolve) => {
      let publishSettled = false;
      const finish = () => {
        if (publishSettled) return;
        publishSettled = true;
        resolve();
      };
      const transport = {
        reply(channel, payload) {
          if (payload && payload.taskId != null && payload.taskId !== taskId)
            return;
          if (channel === "puppeteerFile-done") {
            resolve(payload);
            finish();
          } else if (channel === "puppeteer-noLogin") {
            resolve({
              ...payload,
              status: false,
              message: payload?.message || "登录态异常或未登录",
              nonRetryable: true,
            });
            finish();
          }
        },
      };
      runPuppeteerTask(taskPayload, transport, () => {});
    });
    finalPayload = attemptPayload;
    if (
      attemptPayload?.status === true ||
      attemptPayload?.skipped ||
      attemptPayload?.confirmationUnknown === true ||
      attemptPayload?.nonRetryable
    ) break;
    if (attempt < MAX_PUBLISH_ATTEMPTS) {
      await new Promise((resolve) => setTimeout(resolve, PUBLISH_RETRY_DELAYS_MS[attempt - 1]));
    }
  }
  finishScheduledRecord(record, finalPayload || { status: false, message: "定时发布执行失败" });
}

export function schedulePublishRecord(record, nowMs = Date.now()) {
  if (schedulerStopped) return;
  if (!record || !record.id || record.publishStatus !== "scheduled") return;
  const key = `${record.date || ""}:${record.id}`;
  if (scheduledTimers.has(key)) {
    clearTimeout(scheduledTimers.get(key));
    scheduledTimers.delete(key);
  }
  const savedResult = getPublishExecutionResult(record);
  if (savedResult) {
    finishScheduledRecord(record, { ...savedResult, publishReused: true });
    return;
  }
  if (isExpiredScheduledRecord(record, nowMs)) {
    updateRecord(record, {
      publishStatus: "expired",
      lastPublishMessage: "任务过期，未执行发布",
      lastPublishAt: nowMs,
    });
    return;
  }
  const delay = Math.min(
    Number(record.scheduledPublishAt) - nowMs,
    MAX_TIMER_DELAY_MS
  );
  const timer = setTimeout(() => {
    scheduledTimers.delete(key);
    if (Number(record.scheduledPublishAt) > Date.now()) {
      schedulePublishRecord(record);
      return;
    }
    executeScheduledRecord(record);
  }, delay);
  scheduledTimers.set(key, timer);
}

export function refreshScheduledPublishScheduler() {
  if (schedulerStopped) return;
  const nowMs = Date.now();
  listScheduledRecords().forEach((record) => {
    if (getPublishExecutionResult(record) || record.textType === "article" || (record.filePath && !isRemotePublishFile(record.filePath) && fs.existsSync(record.filePath))) {
      schedulePublishRecord(record, nowMs);
      return;
    }

    if (isExpiredScheduledRecord(record, nowMs)) {
      schedulePublishRecord(record, nowMs);
      return;
    }

    void preloadScheduledRecord(record)
      .then(() => {
        // 下载期间计划可能已取消，以磁盘上的最新状态为准。
        const current = changeData({
          fileName: "pushData",
          type: "getById",
          item: { id: record.id, date: record.date },
        });
        if (current?.success) schedulePublishRecord({ ...current.data, date: record.date });
      })
      .catch((error) => {
        console.warn("[scheduledPublish] 定时视频预下载失败，将继续重试:", error?.message || error);
        updateRecord(record, {
          lastPublishMessage: `视频预下载失败，稍后重试: ${error?.message || error}`,
          lastPublishAt: Date.now(),
        });
      });
  });
}

export function startScheduledPublishScheduler() {
  if (schedulerStarted) return;
  schedulerStarted = true;
  schedulerStopped = false;
  refreshScheduledPublishScheduler();
  refreshInterval = setInterval(() => {
    refreshScheduledPublishScheduler();
  }, REFRESH_INTERVAL_MS);
}

export function registerScheduledPublishIpc() {
  ipcMain.on("scheduledPublish:refresh", () => {
    refreshScheduledPublishScheduler();
  });
}

export function stopScheduledPublishScheduler() {
  schedulerStopped = true;
  if (refreshInterval) {
    clearInterval(refreshInterval);
    refreshInterval = null;
  }
  scheduledTimers.forEach((timer) => clearTimeout(timer));
  scheduledTimers.clear();
  schedulerStarted = false;
}
