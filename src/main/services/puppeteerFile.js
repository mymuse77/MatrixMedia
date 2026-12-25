"use strict";

import { ipcMain, app, BrowserWindow, dialog } from "electron";
import fs from "fs";
import puppeteerCore from "puppeteer-core";
import { addExtra } from "puppeteer-extra";
import pie from "puppeteer-in-electron";
import path from "path";
import Type from "./Type";
import {
  PUBLISH_ATTEMPT_LIMIT,
  PUBLISH_TASK_TIMEOUT_MS,
  UPLOAD_WINDOW_AUTO_CLOSE_MS,
  WAIT_UPLOAD_PROCESSING_MS,
  bindPublishPageSignal,
  resolvePublishAttemptLimit,
  resolvePublishTimeoutMs,
} from "./upLoad/uploadTimeouts.js";
import { createPublishWatchdog } from "./upLoad/publishWatchdog.js";
import { capturePublishFailureDiagnostics } from "./upLoad/publishDiagnostics.js";
import { skipCloseConfirmation } from "./upLoad/closeWindow.js";
import { applyAccountProxyForTask } from "./proxyConfig.js";
import {
  applyXhsConservativePublishOptions,
  getPublishAttemptLimit,
  isXhsPlatform,
} from "../../shared/xhsPublishPolicy.js";
import { resolveChromePath } from "./chromeConfig.js";
import xhsChromeHandler from "./upLoad/xhsChrome.js";
import { isPlatformLoginUrl } from "../../shared/platformPageState.js";
import { guardExternalNavigation } from "./navigationGuard.js";
import { hidePublishWindowMenu } from "./publishWindowPresentation.js";
import { createPublishExecutionGate, createPublishExecutionStore } from "./publishExecution.js";
import { verifyMatrixRecord, verifyPublishRecord } from "./publishVerification.js";
import { changeData } from "../server/utils";

import StealthPlugin from "puppeteer-extra-plugin-stealth";

const puppeteer = addExtra(puppeteerCore);
puppeteer.use(StealthPlugin());

/**
 * IPC 事件适配为与 CLI 共用的 transport（仅依赖 .reply）
 */
export function createIpcTransport(ipcEvent) {
  return {
    reply(channel, ...args) {
      ipcEvent.reply(channel, ...args);
    },
  };
}

export function createPuppeteerTaskRuntime({ runTask, queueHeartbeatMs = 30_000 }) {
  const taskQueue = [];
  let taskBusy = false;
  let activeTask = null;

  const getQueueStatus = (entry) => {
    const queuedIndex = taskQueue.indexOf(entry);
    if (activeTask === entry && taskBusy) {
      return {
        queueState: "running",
        queuePosition: 0,
        queueAhead: 0,
        queueSize: taskQueue.length + 1,
      };
    }

    if (queuedIndex >= 0) {
      const queueAhead = (activeTask && taskBusy ? 1 : 0) + queuedIndex;
      return {
        queueState: "queued",
        queuePosition: queueAhead + 1,
        queueAhead,
        queueSize: taskQueue.length + (activeTask && taskBusy ? 1 : 0),
      };
    }

    return {
      queueState: "finished",
      queuePosition: 0,
      queueAhead: 0,
      queueSize: 0,
    };
  };

  const notifyQueueStatuses = () => {
    const entries = [];
    if (activeTask && taskBusy) entries.push(activeTask);
    entries.push(...taskQueue);
    for (const entry of entries) {
      if (typeof entry.onQueueStatus !== "function") continue;
      try {
        entry.onQueueStatus(getQueueStatus(entry));
      } catch (error) {
        console.warn("发布队列状态通知失败:", error && error.message ? error.message : error);
      }
    }
  };

  const queueHeartbeatTimer = setInterval(
    notifyQueueStatuses,
    Math.max(10, Number(queueHeartbeatMs) || 30_000),
  );
  if (typeof queueHeartbeatTimer.unref === "function") queueHeartbeatTimer.unref();

  const processNextTask = () => {
    if (taskBusy) return;
    const next = taskQueue.shift();
    if (!next) return;
    taskBusy = true;
    let cancelHandler = null;
    let doneCalled = false;
    const runtimeTask = {
      ...next,
      setCancelHandler(handler) {
        cancelHandler = handler;
      },
    };
    const queueDone = () => {
      if (doneCalled) return;
      doneCalled = true;
      try {
        if (typeof next.userOnFinish === "function") {
          next.userOnFinish();
        }
      } finally {
        if (activeTask === runtimeTask) activeTask = null;
        taskBusy = false;
        processNextTask();
        notifyQueueStatuses();
      }
    };
    runtimeTask.cancel = (reason) => {
      if (typeof cancelHandler === "function") {
        cancelHandler(reason);
      } else {
        queueDone();
      }
    };
    activeTask = runtimeTask;
    next.control.runtimeTask = runtimeTask;
    notifyQueueStatuses();
    runTask(runtimeTask, queueDone);
  };

  return {
    enqueueTask(data, transport, userOnFinish, onQueueStatus) {
      const entry = {
        data,
        transport,
        userOnFinish,
        onQueueStatus,
        control: {
          runtimeTask: null,
          canceled: false,
          cancel(reason = "发布任务已取消") {
            if (entry.control.canceled) return false;
            entry.control.canceled = true;
            if (entry.control.runtimeTask) {
              entry.control.runtimeTask.cancel(reason);
              return true;
            }

            const index = taskQueue.indexOf(entry);
            if (index === -1) return false;
            taskQueue.splice(index, 1);
            if (typeof userOnFinish === "function") userOnFinish();
            notifyQueueStatuses();
            return true;
          },
        },
      };
      taskQueue.push(entry);
      processNextTask();
      notifyQueueStatuses();
      return entry.control;
    },
    cancelPuppeteerTasks(reason = "发布任务已取消") {
      const pending = taskQueue.splice(0, taskQueue.length);
      const queued = pending.length;
      for (const entry of pending) {
        entry.control.canceled = true;
        if (typeof entry.userOnFinish === "function") entry.userOnFinish();
      }
      const active = activeTask && taskBusy ? 1 : 0;
      if (activeTask && taskBusy) {
        activeTask.cancel(reason);
      }
      notifyQueueStatuses();
      return {
        active,
        queued,
        total: active + queued,
      };
    },
    getQueueSize() {
      return taskQueue.length;
    },
    isBusy() {
      return taskBusy;
    },
    dispose() {
      clearInterval(queueHeartbeatTimer);
    },
  };
}

const puppeteerTaskRuntime = createPuppeteerTaskRuntime({
  runTask(task, queueDone) {
    doUpload(task.data, task.transport, queueDone, task).catch((error) => {
      console.error('[publish-runtime] task-exception', { taskId: task.data.taskId, itemId: task.data.matrixItemId, error: error?.stack || String(error) });
      try { task.transport.reply('puppeteerFile-done', { ...task.data, status: false, nonRetryable: true, confirmationUnknown: true, message: error?.message || '发布流程异常' }); }
      catch (replyError) { console.error('[publish-runtime] failure-reply-error', { taskId: task.data.taskId, error: replyError?.stack || String(replyError) }); }
      finally { queueDone(); }
    });
  },
});

const publishExecutionGate = createPublishExecutionGate({
  enqueueTask: (...args) => puppeteerTaskRuntime.enqueueTask(...args),
  store: createPublishExecutionStore(() => path.join(app.getPath("userData"), "publish-executions.json")),
});

function enqueueTask(data, transport, userOnFinish, onQueueStatus) {
  return publishExecutionGate.enqueue(data, transport, userOnFinish, onQueueStatus);
}

export function cancelPuppeteerTasks(reason) {
  return puppeteerTaskRuntime.cancelPuppeteerTasks(reason);
}

let openPublishWindows = new Set();

// 跟踪小红书真实 Chrome 浏览器实例，
// 避免重新发布时因 userDataDir 被上一次的 Chrome 锁定而打开 about:blank。
let _lastXhsRealChromeBrowser = null;
let _lastXhsRealChromePid = null;

export function hasActivePublishTasks() {
  return (
    puppeteerTaskRuntime.isBusy() ||
    puppeteerTaskRuntime.getQueueSize() > 0 ||
    openPublishWindows.size > 0
  );
}

function isExpectedPublishUrl(data, currentUrl) {
  if (currentUrl === data.url) return true;
  if (data && data.pt === "掘金") {
    try {
      const current = new URL(currentUrl);
      const expected = new URL(data.url);
      return (
        current.origin === expected.origin &&
        current.pathname.indexOf("/editor/drafts") === 0
      );
    } catch (_) {
      return (
        String(currentUrl || "").indexOf("https://juejin.cn/editor/drafts") ===
        0
      );
    }
  }
  // 百家号上传页 baidu 经常追加/重排 query（app_id、登录态参数等），strict === 会一直
  // 走 URL 不匹配的重试关窗分支，导致 bjh handler 一次都进不去、日志也不会出现。
  // 改成 origin + /builder/rc/edit 前缀匹配。
  if (data && data.pt === "百家号") {
    try {
      const current = new URL(currentUrl);
      const expected = new URL(data.url);
      return (
        current.origin === expected.origin &&
        current.pathname.indexOf("/builder/rc/edit") === 0
      );
    } catch (_) {
      return (
        String(currentUrl || "").indexOf(
          "https://baijiahao.baidu.com/builder/rc/edit"
        ) === 0
      );
    }
  }
  if (data && data.pt === "番茄视频") {
    try {
      const current = new URL(currentUrl);
      const expected = new URL(data.url);
      return (
        current.origin === expected.origin &&
        current.pathname.indexOf("/fqvideo/home/publish-video") === 0
      );
    } catch (_) {
      return (
        String(currentUrl || "").indexOf(
          "https://pugc.yueduwuxian.com/fqvideo/home/publish-video"
        ) === 0
      );
    }
  }
  if (data && data.pt === "番茄视频状态") {
    try {
      const current = new URL(currentUrl);
      return (
        current.origin === "https://pugc.yueduwuxian.com" &&
        current.pathname.indexOf("/fqvideo/home/video-list") === 0
      );
    } catch (_) {
      return (
        String(currentUrl || "").indexOf(
          "https://pugc.yueduwuxian.com/fqvideo/home/video-list"
        ) === 0
      );
    }
  }
  return false;
}

function createPublishStageLogger(data) {
  const startedAt = Date.now();
  let lastAt = startedAt;
  const label = `${data.pt || "未知平台"} ${data.phone || data.partition || ""}`.trim();

  return (stage, extra = {}) => {
    const now = Date.now();
    const payload = {
      taskId: data.taskId,
      matrixTaskId: data.matrixTaskId,
      itemId: data.matrixItemId || data.itemId,
      platform: data.pt,
      phone: data.phone,
      attempt: extra.attempt,
      elapsedMs: now - startedAt,
      stepMs: now - lastAt,
      ...extra,
    };
    lastAt = now;
    console.log(`[publish-timing] ${label} ${stage}:`, JSON.stringify(payload));
  };
}

function getPublishFileInfo(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) {
      return { filePath, exists: false };
    }
    const stat = fs.statSync(filePath);
    return {
      filePath,
      exists: true,
      sizeMB: Number((stat.size / 1024 / 1024).toFixed(2)),
    };
  } catch (error) {
    return {
      filePath,
      exists: false,
      error: error?.message || String(error),
    };
  }
}

export function getPublishNavigationFailureMessage(platform, error) {
  const pt = platform || "平台";
  const code = String(error?.code || "");
  if (code === "ERR_NAME_NOT_RESOLVED") {
    return `${pt} 发布页域名解析失败，请检查网络或 DNS 设置后重试`;
  }
  if (
    code === "ERR_INTERNET_DISCONNECTED" ||
    code === "ERR_NETWORK_CHANGED" ||
    code === "ERR_CONNECTION_CLOSED" ||
    code === "ERR_CONNECTION_RESET" ||
    code === "ERR_CONNECTION_REFUSED" ||
    code === "ERR_CONNECTION_TIMED_OUT" ||
    code === "ERR_TIMED_OUT"
  ) {
    return `${pt} 发布页网络连接失败（${code}），请检查网络后重试`;
  }
  return error?.message || `${pt} 发布页加载失败，请重试`;
}

/**
 * 注册渲染进程 `puppeteerFile` IPC，与历史行为一致
 */
export function registerPuppeteerIpc() {
  ipcMain.handle("publish:verifyResult", (_event, args) => {
    try {
      return { success: true, result: verifyPublishRecord(args, publishExecutionGate, changeData) };
    } catch (error) {
      return { success: false, message: error.message };
    }
  });
  ipcMain.on("puppeteerFile", async (event, args) => {
    enqueueTask(args, createIpcTransport(event));
  });
  ipcMain.on("puppeteerFile:cancelAll", (event, args = {}) => {
    const result = cancelPuppeteerTasks(args.reason);
    event.reply("puppeteerFile:cancelAll-done", result);
  });
}

/**
 * CLI 或其它主进程代码直接调用，与 IPC 共用同一套上传逻辑
 * @param {object} data 与 `ipcRenderer.send("puppeteerFile", data)` 相同结构
 * @param {{ reply: (channel: string, ...args: any[]) => void }} transport
 * @param {() => void} [onFinish] 任务结束时回调（如视频队列）
 * @param {(status: { queueState: string, queuePosition: number, queueAhead: number, queueSize: number }) => void} [onQueueStatus]
 */
export function runPuppeteerTask(data, transport, onFinish, onQueueStatus) {
  return enqueueTask(data, transport, onFinish, onQueueStatus);
}

export function getPublishExecutionResult(data) {
  return publishExecutionGate.getResult(data);
}

export function verifyMatrixPublishRecord(record, outcome, publishedAt) {
  return verifyMatrixRecord(record, outcome, publishedAt, publishExecutionGate, changeData);
}

export function runPuppeteerPreflight(data) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const resolveOnce = (payload) => {
      if (settled) return;
      settled = true;
      resolve(payload);
    };
    const rejectOnce = (payload, fallbackMessage) => {
      if (settled) return;
      settled = true;
      const error = new Error(payload?.message || fallbackMessage);
      error.preflightPayload = payload || null;
      reject(error);
    };
    const preflightData = {
      ...data,
      mmPreflightOnly: true,
      mmCliSuppressWindow: true,
      show: false,
      closeWindowAfterPublish: true,
    };

    enqueueTask(preflightData, {
      reply(channel, payload) {
        if (channel === "puppeteerFile-done") {
          if (payload?.status === true) {
            resolveOnce(payload);
          } else {
            rejectOnce(payload, "发布页面预检未通过");
          }
        } else if (channel === "puppeteer-noLogin") {
          rejectOnce(payload, "账号未登录或登录状态已失效");
        }
      },
    });
  });
}

async function doUpload(data, transport, queueDone, runtimeTask) {
  data = applyXhsConservativePublishOptions(data);
  data.partition = data.partition.split("-")[0];
  const isXhsTask = isXhsPlatform(data.pt);
  const maxRetries = data.mmPreflightOnly
    ? 2
    : getPublishAttemptLimit(
        data,
        resolvePublishAttemptLimit(data.mmPublishAttemptLimit, PUBLISH_ATTEMPT_LIMIT),
      );
  const publishTimeoutMs = resolvePublishTimeoutMs(
    data.publishTimeoutMs,
    PUBLISH_TASK_TIMEOUT_MS,
  );
  const rawLogStage = createPublishStageLogger(data);
  const isManagedPublish =
    (data.pt === "抖音" || data.pt === "视频号") && !data.mmPreflightOnly;
  const abortController = new AbortController();
  let watchdog = null;
  let terminating = false;
  let finished = false;
  let activePage = null;
  let lastPageSnapshot = null;
  let submissionTraceProvider = null;
  let currentStage = "初始化";
  let publishSubmitted = false;
  const failureListeners = [];
  const listen = (target, event, listener) => {
    if (typeof target?.on !== 'function') return;
    target.on(event, listener);
    failureListeners.push(() => target.removeListener?.(event, listener));
  };
  const logStage = (stage, extra = {}) => {
    currentStage = stage;
    watchdog?.setStage(stage);
    rawLogStage(stage, extra);
  };
  logStage("任务开始", {
    ...getPublishFileInfo(data.filePath),
    publishTimeoutMs,
  });
  let currentAttempt = 0;
  let activeBrowser = null;
  let activeWin = null;
  let autoCloseTimer = null;
  let actionCheckTimer = null;
  let publishTimeoutTimer = null;
  let lastAttemptError = null;
  const retryDelay = 1000;

  const safeReply = (channel, payload) => {
    try {
      transport.reply(channel, payload);
      return true;
    } catch (err) {
      console.error(`发送 ${channel} 事件失败:`, err);
      return false;
    }
  };

  const cleanupTaskResources = () => {
    for (const remove of failureListeners.splice(0)) remove();
    abortController.abort();
    watchdog?.stop();
    if (actionCheckTimer) {
      clearTimeout(actionCheckTimer);
      actionCheckTimer = null;
    }
    if (autoCloseTimer) {
      clearTimeout(autoCloseTimer);
      autoCloseTimer = null;
    }
    if (publishTimeoutTimer) {
      clearTimeout(publishTimeoutTimer);
      publishTimeoutTimer = null;
    }
    if (activeBrowser) {
      try {
        activeBrowser.disconnect();
      } catch (e) {
        console.error("兜底断开浏览器连接失败:", e);
      }
    }
    activeBrowser = null;
    activePage = null;
  };

  const finishOnce = () => {
    if (finished) return;
    logStage("任务结束", { attempt: currentAttempt });
    finished = true;
    cleanupTaskResources();
    if (queueDone) queueDone();
  };

  const closePublishWinProgrammatically = (win) => {
    if (win && !win.isDestroyed()) {
      win._mmClosedByProgram = true;
    }
    skipCloseConfirmation(win);
    if (win && !win.isDestroyed()) win.close();
  };

  const abortTask = async (message, extra = {}) => {
    if (finished || terminating) return;
    terminating = true;
    abortController.abort();
    watchdog?.stop();
    console.error('[publish-runtime] aborted', { taskId: data.taskId, matrixTaskId: data.matrixTaskId,
      itemId: data.matrixItemId || data.itemId, platform: data.pt, stage: currentStage,
      submitted: publishSubmitted, message, ...extra });
    let diagnostic;
    if ((extra.timeout || extra.crash) && activePage && activeWin && !activeWin.isDestroyed()) {
      // 先留现场再关窗，诊断最多占用两秒，不能阻塞队列。
      let diagnosticTimer;
      try {
        let submissionTrace;
        try { submissionTrace = submissionTraceProvider?.(); } catch (_) { /* 诊断不能影响终止流程 */ }
        if (submissionTrace) console.info(`[${data.pt || "publish"}] 发布提交诊断:`, JSON.stringify(submissionTrace));
        diagnostic = await Promise.race([
          capturePublishFailureDiagnostics({
            page: activePage, data, stage: currentStage, error: new Error(message),
            pageSnapshot: { ...lastPageSnapshot, timing: watchdog?.snapshot() },
            submissionTrace,
          }),
          new Promise((resolve) => { diagnosticTimer = setTimeout(resolve, 2000); }),
        ]);
      } catch (error) {
        console.warn("[publish-diagnostics] 超时现场保存失败:", error?.message || error);
      } finally {
        clearTimeout(diagnosticTimer);
      }
    }
    const payload = {
      ...data,
      ...extra,
      ...(publishSubmitted ? { confirmationUnknown: true, nonRetryable: true } : {}),
      status: false,
      message,
      ...(diagnostic ? { diagnostic } : {}),
    };
    if (!Object.prototype.hasOwnProperty.call(extra, "nonRetryable")) {
      payload.nonRetryable = true;
    }
    safeReply("puppeteerFile-done", payload);
    if (activeWin && !activeWin.isDestroyed()) {
      closePublishWinProgrammatically(activeWin);
    }
    finishOnce();
  };

  const onPublishTimeout = (timing) => {
    const minutes = Number((publishTimeoutMs / 60000).toFixed(1));
    const submitted = timing?.submitted === true;
    const message = submitted
      ? `${data.pt || "平台"}已尝试提交发布，但未收到最终结果，请到作品管理核验，勿重复发布`
      : isManagedPublish
        ? `单账号发布超时（${timing?.kind === "total" ? "达到执行上限" : `${minutes} 分钟无进展`}），停留阶段：${currentStage}`
        : `单账号发布超时（已超过 ${minutes} 分钟），停留阶段：${currentStage}`;
    console.error(`[publish-timeout] ${data.pt || "未知平台"} ${data.phone || data.partition || ""}: ${message}`, timing || "");
    void abortTask(message, {
      timeout: true,
      timeoutMs: publishTimeoutMs,
      timeoutStage: currentStage,
      nonRetryable: submitted,
      confirmationUnknown: submitted,
    });
  };
  if (isManagedPublish) {
    watchdog = createPublishWatchdog({
      idleMs: publishTimeoutMs,
      maxMs: Math.min(UPLOAD_WINDOW_AUTO_CLOSE_MS, WAIT_UPLOAD_PROCESSING_MS + publishTimeoutMs),
      onTimeout: onPublishTimeout,
    });
  } else {
    publishTimeoutTimer = setTimeout(onPublishTimeout, publishTimeoutMs);
  }

  const publishContext = {
    signal: abortController.signal,
    setStage(stage, options) {
      if (finished || terminating || currentStage === stage) return;
      currentStage = stage;
      watchdog?.setStage(stage, options);
      rawLogStage(stage);
    },
    setSnapshot(snapshot) { lastPageSnapshot = snapshot; },
    setSubmissionTraceProvider(provider) { submissionTraceProvider = provider; },
    uploadProgress(progress) {
      if (finished || terminating) return;
      watchdog?.progress();
      console.log(`[publish-timing] ${data.phone || data.partition} 上传进度: ${typeof progress === "number" ? `${progress}%` : progress}`);
    },
    markSubmitted() {
      if (finished || terminating) return;
      watchdog?.markSubmitted();
      publishSubmitted = true;
      currentStage = "等待平台发布确认";
      rawLogStage(currentStage);
    },
  };

  const createAttemptTransport = () => ({
    reply(channel, ...args) {
      if (finished || terminating) return false;
      const payload = args[0];
      if (
        channel === "puppeteerFile-done" &&
        payload &&
        payload.status === false
      ) {
        const err = new Error(payload.message || "平台发布失败");
        err._mmUploadFailurePayload = payload;
        throw err;
      }
      const ok =
        channel === "puppeteerFile-done" &&
        payload &&
        payload.status === true &&
        !payload.skipped;
      const replied = transport.reply(channel, ...args);
      if (ok) finishOnce();
      return replied;
    },
  });

  // 小红书 + 真实 Chrome 浏览器发布（替代 Electron BrowserWindow）
  let _xhsRealChromeFallback = false;

  const runXhsRealChrome = async () => {
    if (finished || terminating) return;
    let realBrowser = null;

    // 使用独立的持久化 userDataDir：
    // - 不能用用户真实 Chrome 目录（Chrome 禁止默认目录开 remote-debugging）
    // - 不能用临时目录（每次丢失登录态）
    // - 用 app userData 下的固定目录，首次登录后 cookie 持久保存，后续发布自动复用
    const chromeDataDir = path.join(
      app.getPath("userData"),
      "chrome-xhs-profile"
    );

    try {
      // 1. 获取 Chrome 路径
      const chromePath = resolveChromePath();
      if (!chromePath) {
        console.error("[xhs-chrome] 未找到 Chrome 浏览器，回退到 Electron 窗口模式");
        _xhsRealChromeFallback = true;
        return createWindowAndAttempt();
      }
      console.log("[xhs-chrome] 使用 Chrome:", chromePath);

      // 2. 代理配置
      await applyAccountProxyForTask({
        partition: data.partition,
        phone: data.phone,
        pt: data.pt,
      });

      // 2.5 关闭上一次遗留的 Chrome 实例，释放 userDataDir 的 profile 锁。
      //     否则 puppeteerCore.launch 会因 profile 被占而打开 about:blank。
      if (_lastXhsRealChromePid) {
        console.log("[xhs-chrome] 检测到上次遗留的 Chrome 进程 PID=" + _lastXhsRealChromePid + "，先关闭...");
        try {
          process.kill(_lastXhsRealChromePid);
        } catch (e) {
          console.warn("[xhs-chrome] 关闭上次 Chrome 进程失败（可能已退出）:", e?.message || e);
        }
        _lastXhsRealChromePid = null;
        _lastXhsRealChromeBrowser = null;
        // 等待 Chrome 进程完全退出并释放 profile 锁
        await new Promise((r) => setTimeout(r, 1500));
      }
      // 兜底：即使没有保存 PID（用户手动关了 Chrome 但锁文件未清理），
      // 也尝试删除 SingletonLock 文件，防止 Chrome 启动后无法使用该 profile。
      try {
        const lockFile = path.join(chromeDataDir, "SingletonLock");
        if (fs.existsSync(lockFile)) {
          fs.unlinkSync(lockFile);
          console.log("[xhs-chrome] 已清理残留的 SingletonLock 文件");
        }
      } catch (e) {
        console.warn("[xhs-chrome] 清理 SingletonLock 失败:", e?.message || e);
      }

      // 3. 启动真实 Chrome
      //    关键：ignoreDefaultArgs: ['--enable-automation'] 去掉自动化标志，
      //    否则页面顶部会出现「Chrome 正受到自动测试软件的控制」横幅，
      //    小红书检测到后直接 401 拒绝登录态。
      realBrowser = await puppeteerCore.launch({
        executablePath: chromePath,
        headless: false,
        userDataDir: chromeDataDir,
        ignoreDefaultArgs: ["--enable-automation"],
        args: [
          "--no-sandbox",
          "--disable-setuid-sandbox",
          "--disable-blink-features=AutomationControlled",
          "--mute-audio",
          "--no-first-run",
          "--no-default-browser-check",
        ],
        defaultViewport: { width: 1300, height: 800 },
      });

      // 4. 创建 page 并注入反检测脚本
      const page = (await realBrowser.pages())[0] || (await realBrowser.newPage());

      // 注入反自动化检测（在页面 JS 执行前生效）
      await page.evaluateOnNewDocument(() => {
        // 抹掉 webdriver 标记
        Object.defineProperty(navigator, "webdriver", { get: () => false });
        // 补全 window.chrome
        if (!window.chrome) window.chrome = {};
        window.chrome.runtime = window.chrome.runtime || {};
      });

      // 5. 导航到发布页
      console.log("[xhs-chrome] 导航到发布页:", data.url);
      await page.goto(data.url, {
        waitUntil: "domcontentloaded",
        timeout: 60000,
      });

      // 6. 检测登录状态：如果被重定向到登录页，提示用户登录
      const LOGIN_WAIT_TIMEOUT = 5 * 60 * 1000;
      const LOGIN_CHECK_INTERVAL = 2000;
      const isOnPublishPage = (url) => url && url.includes("creator.xiaohongshu.com/publish");

      let currentUrl = page.url();
      if (!isOnPublishPage(currentUrl)) {
        console.log("[xhs-chrome] 未在发布页，可能未登录，当前 URL:", currentUrl);

        // 弹窗提醒用户去浏览器登录
        dialog.showMessageBox({
          type: "info",
          title: "小红书登录提示",
          message: "请在弹出的 Chrome 浏览器中登录小红书账号",
          detail: "首次使用 Chrome 浏览器发布，需在小红书创作者平台完成一次登录。\n登录成功后系统将自动继续发布流程，后续发布无需重复登录。\n\n系统最多等待 5 分钟。",
          buttons: ["知道了"],
          noLink: true,
        }).catch(() => { });

        // 轮询等待用户登录
        const loginStartTime = Date.now();
        let loggedIn = false;
        while (Date.now() - loginStartTime < LOGIN_WAIT_TIMEOUT) {
          await new Promise((r) => setTimeout(r, LOGIN_CHECK_INTERVAL));
          if (finished) return;
          try {
            currentUrl = page.url();
          } catch (_) {
            continue;
          }
          if (isOnPublishPage(currentUrl)) {
            loggedIn = true;
            console.log("[xhs-chrome] 用户已登录，到达发布页");
            break;
          }
          // 登录后到了创作者中心但不在发布页，帮用户跳转
          if (currentUrl.includes("creator.xiaohongshu.com") && !currentUrl.includes("/login")) {
            console.log("[xhs-chrome] 已登录，自动跳转到发布页");
            try {
              await page.goto(data.url, { waitUntil: "domcontentloaded", timeout: 30000 });
              if (isOnPublishPage(page.url())) { loggedIn = true; break; }
            } catch (_) { }
          }
        }
        if (!loggedIn) {
          throw new Error("登录等待超时（5 分钟），请登录小红书账号后再试");
        }
        await new Promise((r) => setTimeout(r, 2000));
      } else {
        console.log("[xhs-chrome] 浏览器已登录，直接发布");
      }

      // 7. 执行发布
      await xhsChromeHandler(page, data, realBrowser, createAttemptTransport());
    } catch (err) {
      console.error("[xhs-chrome] Chrome 浏览器发布失败:", err?.message || err);
      safeReply("puppeteerFile-done", {
        ...data,
        status: false,
        message: `Chrome 浏览器发布失败: ${err?.message || err}`,
      });
      finishOnce();
    } finally {
      // 保存 browser 引用和 Chrome 子进程 PID，下次 runXhsRealChrome 时
      // 先杀死旧进程释放 userDataDir 的 profile 锁，避免新实例打开 about:blank。
      // 这里只断开 puppeteer ↔ Chrome 的 DevTools 连接，不杀死 Chrome 进程，
      // 让用户可以在浏览器中手动完成操作或查看结果。
      if (realBrowser) {
        _lastXhsRealChromeBrowser = realBrowser;
        try {
          const proc = realBrowser.process();
          _lastXhsRealChromePid = proc && proc.pid ? proc.pid : null;
        } catch (_) {
          _lastXhsRealChromePid = null;
        }
        try { realBrowser.disconnect(); } catch (_) { }
      }
    }
  };

  const createWindowAndAttempt = async () => {
    if (finished || terminating) return;

    // 小红书 + 真实浏览器模式开关（fallback 时跳过，避免循环）
    if (isXhsTask && data.useRealBrowser && !_xhsRealChromeFallback) {
      return runXhsRealChrome();
    }

    currentAttempt++;
    data.mmCurrentAttempt = currentAttempt;
    if (currentAttempt > maxRetries) {
      console.log("已达到最大重试次数，操作失败", data);
      safeReply("puppeteerFile-done", {
        ...data,
        status: false,
        errorCode: lastAttemptError?.code,
        message: getPublishNavigationFailureMessage(data.pt, lastAttemptError),
      });
      finishOnce();
      return;
    }

    let browser;
    let win;
    let page;
    let retryScheduled = false;
    const scheduleRetry = () => {
      if (finished || terminating || retryScheduled) return;
      retryScheduled = true;
      setTimeout(() => {
        createWindowAndAttempt().catch((err) => {
          console.error("重试创建窗口失败:", err);
          safeReply("puppeteerFile-done", {
            ...data,
            status: false,
            message: getPublishNavigationFailureMessage(data.pt, err),
          });
          finishOnce();
        });
      }, retryDelay);
    };

    try {
      lastPageSnapshot = null;
      submissionTraceProvider = null;
      logStage("开始尝试", { attempt: currentAttempt, maxRetries });
      const proxyResult = await applyAccountProxyForTask({
        partition: data.partition,
        phone: data.phone,
        pt: data.pt,
      });
      if (proxyResult.applied) {
        console.log(
          `[proxy] 发布任务 ${data.partition} 使用代理 ${proxyResult.display}`
        );
      }

      browser = await pie.connect(app, puppeteer);
      if (finished || terminating) {
        browser.disconnect();
        return;
      }
      activeBrowser = browser;
      listen(browser, 'disconnected', () => {
        if (!finished && !terminating && !win?.isDestroyed() && !win?._mmClosedByProgram) void abortTask('发布浏览器连接异常断开', { crash: true, nonRetryable: true });
      });
      logStage("浏览器已连接", { attempt: currentAttempt });
      win = new BrowserWindow({
        show: data.mmCliSuppressWindow
          ? false
          : data?.show ?? false,
        width: data?.width ?? 1300,
        height: data?.height ?? 800,
        title: `${data.partition} (第 ${currentAttempt}/${maxRetries} 次尝试)`,
        frame: true,
        closable: true,
        autoHideMenuBar: true,
        webPreferences: {
          partition: data.partition,
          nodeIntegration: false,
          contextIsolation: true,
          devTools: true,
          // 发布窗口默认 show:false（隐藏）运行；Electron 默认会对不可见窗口
          // 限流 JS 定时器/渲染（backgroundThrottling），导致部分平台的重
          // SPA 页面渲染变慢甚至迟迟渲染不出上传输入框。批量多账号发布时
          // 隐藏窗口数量多、机器负载高，更容易撞上该限流，表现为偶发的
          // "未找到xxx输入框"类超时。关闭节流让隐藏窗口也按正常速度渲染。
          backgroundThrottling: false,
        },
      });
      try {
        hidePublishWindowMenu(win);
      } catch (error) {
        console.warn("[publish-window] 隐藏发布窗口菜单失败:", error?.message || error);
      }
      activeWin = win;
      openPublishWindows.add(win);
      // 发布页可能在上传完成后自动播放预览；静音仅影响本地播放，不会改动上传视频音轨。
      win.webContents.setAudioMuted(true);
      page = await pie.getPage(browser, win);
      activePage = page;
      listen(win.webContents, 'render-process-gone', (_event, details) => {
        if (!finished && !terminating) void abortTask(`发布页面进程异常退出：${details?.reason || 'unknown'}（${details?.exitCode ?? ''}）`, { crash: true, nonRetryable: true });
      });
      listen(page, 'error', (error) => {
        if (!finished && !terminating) void abortTask(`发布页面崩溃：${error?.message || error}`, { crash: true, nonRetryable: true });
      });
      listen(page, 'pageerror', (error) => {
        if (!finished && !terminating) console.error('[publish-runtime] page-script-error', {
          taskId: data.taskId, itemId: data.matrixItemId || data.itemId, platform: data.pt,
          stage: currentStage, submitted: publishSubmitted, error: error?.stack || String(error) });
      });
      if (data.pt === "抖音" || data.pt === "视频号") bindPublishPageSignal(page, abortController.signal);
      if (finished || terminating) {
        closePublishWinProgrammatically(win);
        return;
      }
      logStage("发布窗口已创建", { attempt: currentAttempt });

      // 注入反自动化检测脚本（在页面 JS 执行前生效）
      // 解决小红书等平台判定 Electron 为 "AI 自动化" 的问题
      await page.evaluateOnNewDocument(() => {
        // 1. 补全 window.chrome 对象（Electron 中缺失，正常 Chrome 有）
        if (!window.chrome) {
          window.chrome = {};
        }
        window.chrome.runtime = window.chrome.runtime || {};
        window.chrome.runtime.id =
          window.chrome.runtime.id ||
          "e" +
          Math.random().toString(36).slice(2, 11) +
          Math.random().toString(36).slice(2, 11);
        window.chrome.loadTimes =
          window.chrome.loadTimes ||
          function () {
            return {};
          };
        window.chrome.csi =
          window.chrome.csi ||
          function () {
            return {};
          };
        window.chrome.app =
          window.chrome.app ||
          function () {
            return {};
          };

        // 2. 补全 navigator.plugins（Electron 通常为空数组，正常 Chrome 有 PDF Viewer 等）
        if (
          !navigator.plugins ||
          navigator.plugins.length === 0
        ) {
          const createFakePlugin = (name, filename, desc) => {
            const plugin = {
              name,
              filename,
              description: desc,
              length: 1,
              0: { type: "application/x-google-chrome-pdf", suffixes: "pdf" },
              item() {
                return null;
              },
              namedItem() {
                return null;
              },
            };
            return plugin;
          };
          const fakePlugins = [
            createFakePlugin(
              "Chrome PDF Plugin",
              "internal-pdf-viewer",
              "Portable Document Format"
            ),
            createFakePlugin(
              "Chrome PDF Viewer",
              "mhjfbmdgcfjbbpaeojofohoefgiehjai",
              ""
            ),
            createFakePlugin(
              "Native Client",
              "internal-nacl-plugin",
              ""
            ),
          ];
          Object.defineProperty(navigator, "plugins", {
            get() {
              const arr = Object.create(
                fakePlugins.length === 0 ? Array.prototype : {
                  ...Object.getPrototypeOf(fakePlugins[0]),
                  length: fakePlugins.length,
                  item(i) {
                    return fakePlugins[i] || null;
                  },
                  namedItem(name) {
                    return fakePlugins.find((p) => p.name === name) || null;
                  },
                  refresh() { },
                }
              );
              fakePlugins.forEach((p, i) => (arr[i] = p));
              return arr;
            },
          });
          Object.defineProperty(navigator, "mimeTypes", {
            get() {
              const types = [
                {
                  type: "application/pdf",
                  suffixes: "pdf",
                  description: "Portable Document Format",
                  enabledPlugin: fakePlugins[0],
                },
                {
                  type: "text/pdf",
                  suffixes: "pdf",
                  description: "Portable Document Format",
                  enabledPlugin: fakePlugins[0],
                },
              ];
              const arr = Object.create({
                ...Object.getPrototypeOf(types[0]),
                length: types.length,
                item(i) {
                  return types[i] || null;
                },
                namedItem(name) {
                  return types.find((t) => t.type === name) || null;
                },
              });
              types.forEach((t, i) => (arr[i] = t));
              return arr;
            },
          });
        }

        // 3. 覆盖 navigator.hardwareConcurrency（Electron 可能暴露真实核心数，正常 Chrome 会模糊）
        const cp = Object.getOwnPropertyDescriptor(
          Navigator.prototype,
          "hardwareConcurrency"
        );
        if (cp && cp.configurable) {
          Object.defineProperty(navigator, "hardwareConcurrency", {
            get() {
              return 8;
            },
          });
        }

        // 4. 补全 navigator.languages 为正常中文用户设置
        const origLanguages = navigator.languages;
        if (!origLanguages || origLanguages.length === 0) {
          Object.defineProperty(navigator, "languages", {
            get() {
              return ["zh-CN", "zh", "en"];
            },
          });
        }

        // 5. 覆盖 permissions.query（Electron 返回状态与 Chrome 不一致）
        const origQuery =
          window.navigator.permissions &&
          window.navigator.permissions.query;
        if (origQuery) {
          const origQueryFn = origQuery.bind(window.navigator.permissions);
          window.navigator.permissions.query = function (parameters) {
            if (parameters && parameters.name === "notifications") {
              return Promise.resolve({
                state: Notification.permission,
                onchange: null,
              });
            }
            return origQueryFn(parameters);
          };
        }

        // 6. 抹掉 webdriver 属性（双保险，stealth 插件也应处理了）
        Object.defineProperty(navigator, "webdriver", {
          get: () => false,
        });
      });

      // Block any window.open() calls from the publish page (e.g. Juejin OAuth popups)
      win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      // 拦截页面内自定义协议深链的同窗口跳转，避免弹出 Windows 原生「选取应用」对话框
      guardExternalNavigation(win.webContents);

      // 站点在上传中常注册 beforeunload；用户主动关窗时二次确认，程序自动关窗见 skipCloseConfirmation。
      win.webContents.on("will-prevent-unload", (event) => {
        if (win._mmAllowCloseWithoutConfirm) {
          win._mmAllowCloseWithoutConfirm = false;
          event.preventDefault();
          return;
        }
        if (win.isDestroyed()) return;
        const choice = dialog.showMessageBoxSync(win, {
          type: "warning",
          title: "确认关闭发布窗口",
          message:
            "当前页面可能正在执行发布任务，关闭窗口将终止未完成的操作。\n\n确定要关闭该窗口吗？",
          buttons: ["仍要关闭", "取消"],
          defaultId: 1,
          cancelId: 1,
          noLink: true,
        });
        if (choice === 0) {
          event.preventDefault();
        }
      });

      win.on("closed", () => {
        openPublishWindows.delete(win);
        if (autoCloseTimer) {
          clearTimeout(autoCloseTimer);
          autoCloseTimer = null;
        }
        try {
          if (browser) browser.disconnect();
        } catch (_) {
          // 忽略
        }
        if (activeWin === win) activeWin = null;
        if (activeBrowser === browser) activeBrowser = null;
        if (finished || terminating) return;
        const retry =
          Boolean(win._mmRetryAfterClose) && currentAttempt < maxRetries;
        if (retry) {
          scheduleRetry();
          return;
        }
        // 用户主动关窗（非程序自动关窗 / 非重试关窗）：跳过该平台，继续队列中的下一项
        const userClosed = !win._mmClosedByProgram;
        if (userClosed) {
          console.log(`用户关闭 ${data.partition} 发布窗口，跳过 ${data.pt}`);
          safeReply("puppeteerFile-done", {
            ...data,
            status: false,
            skipped: true,
            confirmationUnknown: publishSubmitted,
            nonRetryable: true,
            message: publishSubmitted ? "已提交发布但确认前窗口被关闭，请核验作品，勿重复发布" : "发布窗口已被手动关闭，已跳过本次发布",
          });
          finishOnce();
          return;
        }
        if (currentAttempt >= maxRetries) {
          safeReply("puppeteerFile-done", {
            ...data,
            status: false,
            message: getPublishNavigationFailureMessage(data.pt, lastAttemptError),
          });
        }
        finishOnce();
      });

      const AUTO_CLOSE_DELAY = UPLOAD_WINDOW_AUTO_CLOSE_MS;
      if (!isXhsTask) {
        autoCloseTimer = setTimeout(() => {
          const message = `发布窗口等待超时（${Math.round(
            AUTO_CLOSE_DELAY / 60000
          )} 分钟），当前阶段：${currentStage}`;
          console.error(`[publish-timeout] ${data.pt || "未知平台"} ${data.phone || data.partition || ""}: ${message}`);
          abortTask(message, {
            timeout: true,
            timeoutMs: AUTO_CLOSE_DELAY,
            timeoutStage: currentStage,
          });
        }, AUTO_CLOSE_DELAY);
      }

      // 统一 UA：所有平台都强制设置 data.useragent。
      // 这一步很关键：账号管理里 <webview> 是用 ptConfig[pt].useragent（Chrome/138 桌面 UA）扫码登的，
      // 而 BrowserWindow 默认 UA 带 "Electron/x.x.x" 字样。如果发布时不改 UA，
      // 小红书 / 抖音 / 快手等站点的风控会把"同账号、不同 UA"判定为换设备，
      // cookie 即使共享也会被要求重新登录，表现就是用户看到的"重复登录"。
      // 之前的代码只在 pt 含"视频"时才 setUserAgent，是历史遗留，现在统一对齐。
      if (data.useragent) {
        if (
          win &&
          !win.isDestroyed() &&
          win.webContents &&
          !win.webContents.isDestroyed()
        ) {
          try {
            win.webContents.setUserAgent(data.useragent);
          } catch (e) {
            console.warn("win.webContents.setUserAgent 失败:", e?.message || e);
          }
        }
        try {
          await page.setUserAgent(data.useragent);
        } catch (e) {
          console.warn("page.setUserAgent 失败:", e?.message || e);
        }
      }

      if (data.pt.indexOf("视频") !== -1) {
        // 视频号原来用 page.goto + domcontentloaded，保持不变避免回归。
        await page.goto(data.url, {
          waitUntil: "domcontentloaded",
          timeout: 60000,
        });
      } else {
        await win.loadURL(data.url);
      }
      logStage("发布页已加载", { attempt: currentAttempt, url: data.url });

      actionCheckTimer = setTimeout(async () => {
        actionCheckTimer = null;
        if (finished || terminating) return;
        try {
          if (!page || typeof page.url !== "function") {
            throw new Error("发布页面异常，未能获取有效的页面对象");
          }
          const currentUrl = page.url();
          if (isExpectedPublishUrl(data, currentUrl)) {
            const action = Type[data.pt];
            if (typeof action !== "function") {
              // pt 没注册处理器属于配置/调用方错误，重试 5 次也变不出来 handler，
              // 反而会反复打开同一个 URL，触发站点重复登录（典型例子：账号管理
              // 之前发的 pt="小红书登录" 在 Type.js 里没对应项）。直接终结任务。
              console.warn(
                `未找到平台处理器: ${data.pt}，跳过重试直接结束任务`
              );
              safeReply("puppeteerFile-done", {
                ...data,
                status: false,
                message: `暂不支持该平台或未配置发布处理器: ${data.pt}`,
              });
              if (win && !win.isDestroyed())
                closePublishWinProgrammatically(win);
              finishOnce();
              return;
            }
            logStage("进入平台脚本", { attempt: currentAttempt });
            await action(page, data, win, createAttemptTransport(), finishOnce, publishContext);
            if (!finished && !terminating) logStage("平台脚本已返回", { attempt: currentAttempt });
            if (
              data.mmPreflightOnly &&
              win &&
              !win.isDestroyed()
            ) {
              closePublishWinProgrammatically(win);
            }
          } else {
            console.log(
              `尝试${currentAttempt} URL不匹配: ${currentUrl}，关闭窗口并重新尝试`
            );
            if (isPlatformLoginUrl(data.pt, currentUrl)) {
              const message = `${data.pt} 账号登录状态已失效，请重新登录后再试`;
              console.error(`[auth] ${message}: ${currentUrl}`);
              safeReply("puppeteer-noLogin", {
                ...data,
                currentUrl,
                message,
                nonRetryable: true,
              });
              finishOnce();
              if (win && !win.isDestroyed()) {
                closePublishWinProgrammatically(win);
              }
              return;
            }
            if (isXhsTask) {
              safeReply("puppeteerFile-done", {
                ...data,
                status: false,
                message: `小红书页面未正确跳转至发布页，已保留窗口供排查: ${currentUrl}`,
              });
              finishOnce();
              return;
            }
            if (win && !win.isDestroyed()) {
              win._mmRetryAfterClose = true;
              closePublishWinProgrammatically(win);
            }
          }
        } catch (err) {
          if (finished || terminating) return;
          console.log(`尝试${currentAttempt}执行平台逻辑失败:`, err);
          const failurePayload = err && err._mmUploadFailurePayload;
          if (
            failurePayload?.nonRetryable ||
            failurePayload?.confirmationUnknown === true ||
            currentAttempt >= maxRetries
          ) {
            safeReply("puppeteerFile-done", {
              ...data,
              ...failurePayload,
              status: false,
              ...(failurePayload?.confirmationUnknown === true ? { nonRetryable: true } : {}),
              message: (failurePayload && failurePayload.message) || "发布执行失败",
            });
            if (!isXhsTask && win && !win.isDestroyed())
              closePublishWinProgrammatically(win);
            finishOnce();
            return;
          }
          if (
            data.pt === "抖音" &&
            win &&
            !win.isDestroyed() &&
            win.webContents &&
            !win.webContents.isDestroyed()
          ) {
            try {
              await win.webContents.session.clearCache();
              console.log(
                `[dy] 尝试${currentAttempt}失败，已清理页面缓存后重新加载`,
              );
            } catch (cacheError) {
              console.warn(
                "[dy] 清理页面缓存失败:",
                cacheError?.message || cacheError,
              );
            }
          }
          if (win && !win.isDestroyed()) {
            win._mmRetryAfterClose = true;
            closePublishWinProgrammatically(win);
          }
        }
      }, 3000);
    } catch (error) {
      if (finished || terminating) return;
      lastAttemptError = error;
      const proxyConfigError =
        error && /代理/.test(String(error.message || error));
      if (proxyConfigError) {
        console.log(`尝试${currentAttempt}代理配置错误:`, error);
        safeReply("puppeteerFile-done", {
          ...data,
          status: false,
          message: error.message || "网络代理配置异常",
        });
        finishOnce();
        return;
      }
      console.log(`尝试${currentAttempt}发生错误:`, error);
      if (isXhsTask) {
        safeReply("puppeteerFile-done", {
          ...data,
          status: false,
          message: error.message || "小红书发布任务异常，已保留窗口供排查",
        });
        finishOnce();
        return;
      }
      if (win && !win.isDestroyed()) {
        win._mmRetryAfterClose = true;
        closePublishWinProgrammatically(win);
      }
      if (browser) browser.disconnect();
      if (finished) return;
      if (currentAttempt >= maxRetries) {
        safeReply("puppeteerFile-done", {
          ...data,
          status: false,
          errorCode: error?.code,
          message: getPublishNavigationFailureMessage(data.pt, error),
        });
        finishOnce();
        return;
      }
      scheduleRetry();
    }
  };

  if (runtimeTask && typeof runtimeTask.setCancelHandler === "function") {
    runtimeTask.setCancelHandler((reason) => {
      if (finished) return;
      const message = reason || "发布任务已取消";
      abortTask(message, { interrupted: true });
    });
  }

  setTimeout(() => {
    createWindowAndAttempt().catch((err) => {
      console.error("首次创建窗口失败:", err);
      safeReply("puppeteerFile-done", {
        ...data,
        status: false,
        message: "创建发布窗口失败",
      });
      finishOnce();
    });
  }, retryDelay);
}

/** @deprecated 使用 registerPuppeteerIpc */
export default function upFile() {
  registerPuppeteerIpc();
}
