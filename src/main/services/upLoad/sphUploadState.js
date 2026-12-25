"use strict";

import {
  WAIT_UPLOAD_PROCESSING_MS,
  throwIfPublishCanceled,
  isPublishPageClosedError,
  waitForPublishPoll,
} from "./uploadTimeouts.js";

const UPLOAD_TRAFFIC_REPORT_INTERVAL_MS = 5 * 1000;

// 在浏览器内执行，不能依赖外部闭包。
export function inspectSphUploadPage() {
  const app = document.querySelector("wujie-app.wujie_iframe");
  const shadow = app && app.shadowRoot;
  if (!shadow) return { ready: false, progress: [], failure: "" };

  const visible = (element) => {
    const rect = element.getBoundingClientRect();
    const style = window.getComputedStyle(element);
    return (
      rect.width > 0 &&
      rect.height > 0 &&
      style.display !== "none" &&
      style.visibility !== "hidden"
    );
  };
  const textOf = (element) =>
    String(element.innerText || element.textContent || "").replace(/\s+/g, " ").trim();

  const tag = shadow.querySelector(".tag-inner");
  const ready = Boolean(tag && tag.textContent.trim() === "删除");

  const progress = new Set();
  for (const element of shadow.querySelectorAll(
    '[role="progressbar"], [class*="progress"], [class*="Progress"], [class*="percent"], [class*="upload"], [class*="Upload"]',
  )) {
    if (!visible(element)) continue;
    const aria = element.getAttribute("aria-valuenow");
    if (aria) progress.add(`${aria}%`);
    for (const value of textOf(element).match(/\d{1,3}(?:\.\d+)?\s*%/g) || []) {
      progress.add(value.replace(/\s+/g, ""));
    }
  }

  let failure = "";
  for (const root of [document, shadow]) {
    for (const element of root.querySelectorAll(
      '[role="alert"], .weui-desktop-toast, .ant-message, [class*="toast"], [class*="upload"], [class*="Upload"], [class*="error"]',
    )) {
      if (!visible(element)) continue;
      const text = textOf(element);
      // 「封面上传失败」等附属素材提示不代表视频上传失败，只接受整句「上传失败」。
      failure =
        text.match(
          /视频上传失败|视频处理失败|视频转码失败|不支持该视频格式|视频格式不支持/,
        )?.[0] || (/^上传失败(?:[，,]?\s*(?:请)?(?:点击)?(?:重试|重新上传))?$/.test(text) ? text : "");
      if (failure) break;
    }
    if (failure) break;
  }

  return { ready, progress: [...progress].slice(0, 20), failure };
}

/**
 * 以成功返回的上传请求作为进展信号。页面不显示百分比时，仍能区分
 * 「大文件正在上传」和「页面卡死」，避免看门狗中断正常上传。
 */
export function observeSphUploadTraffic(
  page,
  onProgress,
  { reportIntervalMs = UPLOAD_TRAFFIC_REPORT_INTERVAL_MS } = {},
) {
  let completed = 0;
  let lastReportedAt = 0;
  const onResponse = (response) => {
    try {
      const request = response.request();
      if (!["POST", "PUT"].includes(String(request.method()).toUpperCase())) return;
      const status = response.status();
      if (status < 200 || status >= 300) return;
      if (!/upload/i.test(new URL(request.url()).pathname)) return;
      completed += 1;
      const now = Date.now();
      if (now - lastReportedAt < reportIntervalMs) return;
      lastReportedAt = now;
      onProgress?.(`已完成 ${completed} 个上传请求`);
    } catch (_) {
      /* 进度观察不能影响上传 */
    }
  };
  try {
    page.on("response", onResponse);
  } catch (_) {
    /* 进度观察不能影响上传 */
  }
  return {
    stop() {
      try {
        page.removeListener("response", onResponse);
      } catch (_) {
        /* 页面已关闭 */
      }
    },
  };
}

export async function waitForSphUploadProcessing(
  page,
  {
    timeoutMs = WAIT_UPLOAD_PROCESSING_MS,
    intervalMs = 2000,
    settleMs = 2000,
    onProgress,
    onSnapshot,
  } = {},
) {
  const deadline = Date.now() + timeoutMs;
  // 只有首次出现的进度值才算进展，数值来回跳动不能无限续期。
  const seenProgress = new Set();
  let lastSnapshot = null;
  let failures = 0;

  while (Date.now() < deadline) {
    throwIfPublishCanceled(page);
    let snapshot = null;
    try {
      snapshot = await page.evaluate(inspectSphUploadPage);
    } catch (error) {
      throwIfPublishCanceled(page);
      if (isPublishPageClosedError(error)) throw error;
      // 子应用切换时页面上下文会短暂不可用，继续轮询。
    }
    throwIfPublishCanceled(page);

    if (snapshot) {
      lastSnapshot = snapshot;
      onSnapshot?.(snapshot);
      if (snapshot.ready) {
        await waitForPublishPoll(page, settleMs);
        return snapshot;
      }
      const fresh = (snapshot.progress || []).filter((value) => !seenProgress.has(value));
      if (fresh.length) {
        fresh.forEach((value) => seenProgress.add(value));
        onProgress?.(fresh.join(" / "));
      }
      failures = snapshot.failure ? failures + 1 : 0;
      if (failures >= 2) {
        const error = new Error(`视频号上传失败：${snapshot.failure}`);
        error.code = "sph_upload_failed";
        // 格式问题重传也不会成功；其余上传失败发生在发表前，可安全重试。
        if (/格式/.test(snapshot.failure)) error.nonRetryable = true;
        error.sphPageSnapshot = snapshot;
        throw error;
      }
    }
    await waitForPublishPoll(page, intervalMs);
  }

  const error = new Error("等待视频处理超时（未出现「删除」标签）");
  error.name = "TimeoutError";
  error.sphPageSnapshot = lastSnapshot;
  throw error;
}
