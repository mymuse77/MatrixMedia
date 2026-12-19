"use strict";

import { isPlatformLoginUrl } from "../../../shared/platformPageState.js";
import {
  throwIfPublishCanceled,
  isPublishPageClosedError,
  waitForPublishPoll,
} from "./uploadTimeouts.js";

const SPH_PUBLISH_SUCCESS_PATTERNS = [
  "发表成功",
  "发布成功",
  "已发表",
  "视频已发表",
  "已提交审核",
];
const SPH_DRAFT_SUCCESS_PATTERNS = [
  "草稿保存成功",
  "保存草稿成功",
  "已保存至草稿",
  "已存草稿",
  "保存成功",
];
const SPH_FAILURE_PATTERNS = [
  "发表失败",
  "发布失败",
  "保存草稿失败",
  "草稿保存失败",
  "保存失败",
  "无法发表",
  "无法发布",
  "超出今日发表上限",
  "发表次数已达上限",
  "操作过于频繁",
  "内容包含违规",
];
const SPH_VERIFICATION_PATTERNS = [
  "扫码验证",
  "请使用微信扫描",
  "微信扫码",
  "安全验证",
  "身份验证",
  "人脸验证",
  "短信验证码",
  "登录已失效",
  "请重新登录",
];

const DEFAULT_CONFIRMATION_TIMEOUT_MS = 120 * 1000;
const MAX_CONFIRMATION_TIMEOUT_MS = 180 * 1000;
const MIN_CONFIRMATION_TIMEOUT_MS = 30 * 1000;

function includesAny(text, patterns) {
  return patterns.some((pattern) => text.includes(pattern));
}

export function isSphPostListUrl(value) {
  return /\/(?:platform|micro\/content)\/post\/list(?:[/?#]|$)/i.test(
    String(value || ""),
  );
}

export function resolveSphPublishConfirmationTimeoutMs({
  timeoutMs,
  publishTimeoutMs,
} = {}) {
  const explicitTimeout = Number(timeoutMs);
  if (Number.isFinite(explicitTimeout) && explicitTimeout > 0) {
    return explicitTimeout;
  }

  const totalTimeout = Number(publishTimeoutMs);
  if (Number.isFinite(totalTimeout) && totalTimeout > 0) {
    const safetyMargin =
      totalTimeout > MIN_CONFIRMATION_TIMEOUT_MS
        ? MIN_CONFIRMATION_TIMEOUT_MS
        : Math.floor(totalTimeout * 0.25);
    return Math.max(
      1,
      Math.min(
        totalTimeout,
        Math.min(totalTimeout - safetyMargin, MAX_CONFIRMATION_TIMEOUT_MS),
      ),
    );
  }

  return DEFAULT_CONFIRMATION_TIMEOUT_MS;
}

export function classifySphPublishConfirmationSnapshot(
  snapshot = {},
  { isDraftMode = false } = {},
) {
  const messagesText = Array.isArray(snapshot.messages)
    ? snapshot.messages.join(" ")
    : "";
  const dialogsText = Array.isArray(snapshot.dialogs)
    ? snapshot.dialogs.join(" ")
    : "";
  const normalizedMessages = messagesText.replace(/\s+/g, "");
  const normalizedDialogs = dialogsText.replace(/\s+/g, "");
  const normalizedAlerts = `${normalizedMessages}${normalizedDialogs}`;
  const submitOutcome = snapshot.submitOutcome || null;

  if (
    submitOutcome?.state === "failed" ||
    includesAny(normalizedAlerts, SPH_FAILURE_PATTERNS)
  ) {
    return "failed";
  }

  const urls = [
    snapshot.url,
    ...(Array.isArray(snapshot.iframeUrls) ? snapshot.iframeUrls : []),
  ].filter(Boolean);
  if (
    urls.some((url) => isPlatformLoginUrl("视频号", url)) ||
    includesAny(normalizedAlerts, SPH_VERIFICATION_PATTERNS)
  ) {
    return "verification_required";
  }

  if (isDraftMode) {
    if (includesAny(normalizedMessages, SPH_DRAFT_SUCCESS_PATTERNS)) {
      return "confirmed";
    }
    if (
      submitOutcome?.state === "succeeded" &&
      !snapshot.button?.loading &&
      !normalizedDialogs
    ) {
      return "confirmed";
    }
    return "pending";
  }

  if (urls.some(isSphPostListUrl)) {
    return "confirmed";
  }
  if (includesAny(normalizedMessages, SPH_PUBLISH_SUCCESS_PATTERNS)) {
    return "confirmed";
  }
  if (
    submitOutcome?.state === "succeeded" &&
    submitOutcome.errCode === 0 &&
    !snapshot.button?.loading &&
    !normalizedDialogs
  ) {
    return "confirmed";
  }

  return "pending";
}

export async function inspectSphPublishConfirmation(
  page,
  { isDraftMode = false, submitTrace } = {},
) {
  const snapshot = await page.evaluate((draftMode) => {
    const norm = (value) => String(value || "").replace(/\s+/g, " ").trim();
    const isVisible = (element) => {
      if (!element || !element.isConnected || !element.getBoundingClientRect) return false;
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return (
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        rect.width > 0 &&
        rect.height > 0
      );
    };

    const app = document.querySelector("wujie-app.wujie_iframe");
    const shadow = app && app.shadowRoot;
    const roots = [document, shadow].filter(Boolean);

    const ignoredTips = new Set([
      "删除",
      "个人主页卡片",
      "分享卡片",
      "个人主页卡片 3:4",
      "分享卡片 4:3",
      "3:4",
      "4:3",
    ]);

    const collectUnique = (selector) => {
      const result = [];
      const seen = new Set();
      for (const root of roots) {
        for (const el of root.querySelectorAll(selector)) {
          if (!isVisible(el)) continue;
          const text = norm(el.innerText || el.textContent).slice(0, 300);
          if (!text || ignoredTips.has(text) || seen.has(text)) continue;
          seen.add(text);
          result.push(text);
          if (result.length >= 20) return result;
        }
      }
      return result;
    };

    const messages = collectUnique(
      '[role="alert"], .weui-desktop-toast, .weui-desktop-tips, .ant-message, [class*="toast"], [class*="Toast"]',
    );
    const dialogs = collectUnique(
      '.weui-desktop-dialog__wrp, .weui-desktop-dialog, .ant-modal, [role="dialog"]',
    );
    const validationMessages = shadow
      ? [
          ...new Set(
            [
              ...shadow.querySelectorAll(
                '.error-title, .weui-desktop-form__tips, [class*="error-tip"], [class*="form-error"]',
              ),
            ]
              .filter(isVisible)
              .map((el) => norm(el.innerText || el.textContent).slice(0, 200))
              .filter((text) => text && !ignoredTips.has(text)),
          ),
        ].slice(0, 10)
      : [];

    const iframeUrls = [];
    for (const frame of document.querySelectorAll("iframe")) {
      try {
        if (frame.contentWindow?.location?.href) {
          iframeUrls.push(frame.contentWindow.location.href);
        }
      } catch (_) {
        /* 跨域 iframe 忽略 */
      }
    }

    let button = null;
    if (shadow) {
      const expectedText = draftMode ? "保存草稿" : "发表";
      const target =
        [...shadow.querySelectorAll(".form-btns button")].find(
          (el) => norm(el.innerText || el.textContent) === expectedText,
        ) ||
        shadow.querySelector(
          draftMode
            ? ".form-btns>div:first-child button"
            : ".form-btns>div:last-child button",
        );
      if (target) {
        const cls = typeof target.className === "string" ? target.className : "";
        const classes = cls.split(/\s+/).filter(Boolean);
        button = {
          exists: true,
          cls: cls.slice(0, 160),
          loading: classes.includes("weui-desktop-btn_loading"),
          disabled: classes.includes("weui-desktop-btn_disabled") || Boolean(target.disabled),
        };
      }
    }

    const hostBody = norm(document.body?.innerText || "").slice(0, 1200);
    const shadowBody = shadow ? norm(shadow.textContent || "").slice(0, 1200) : "";

    return {
      url: location.href,
      iframeUrls,
      title: document.title || "",
      messages,
      dialogs,
      validationMessages,
      button,
      bodyText: `${hostBody} ${shadowBody}`.trim().slice(0, 2000),
    };
  }, isDraftMode);

  const submitOutcome =
    submitTrace && typeof submitTrace.getSubmitOutcome === "function"
      ? submitTrace.getSubmitOutcome(isDraftMode)
      : null;

  const fullSnapshot = {
    ...snapshot,
    ...(submitOutcome ? { submitOutcome } : {}),
  };

  return {
    ...fullSnapshot,
    state: classifySphPublishConfirmationSnapshot(fullSnapshot, { isDraftMode }),
  };
}

export async function waitForSphPublishConfirmation(
  page,
  {
    isDraftMode = false,
    timeoutMs,
    publishTimeoutMs,
    intervalMs = 500,
    submitTrace,
    onSnapshot,
  } = {},
) {
  const confirmationTimeoutMs = resolveSphPublishConfirmationTimeoutMs({
    timeoutMs,
    publishTimeoutMs,
  });
  const startedAt = Date.now();
  const deadline = startedAt + confirmationTimeoutMs;
  let lastSnapshot = null;
  let lastState = "";

  while (Date.now() < deadline) {
    throwIfPublishCanceled(page);
    try {
      lastSnapshot = await inspectSphPublishConfirmation(page, {
        isDraftMode,
        submitTrace,
      });
    } catch (error) {
      throwIfPublishCanceled(page);
      if (isPublishPageClosedError(error)) throw error;
      lastSnapshot = null;
    }
    throwIfPublishCanceled(page);

    if (lastSnapshot?.state !== lastState) {
      lastState = lastSnapshot?.state || "unavailable";
      try {
        if (typeof onSnapshot === "function") {
          onSnapshot(lastSnapshot, {
            elapsedMs: Date.now() - startedAt,
            timeoutMs: confirmationTimeoutMs,
          });
        }
      } catch (_) {
        /* 诊断回调失败不能中断平台确认 */
      }
    }

    if (lastSnapshot?.state === "confirmed") return lastSnapshot;
    if (lastSnapshot?.state === "failed") {
      const apiReason = lastSnapshot.submitOutcome?.errMsg
        ? `视频号接口返回失败（${lastSnapshot.submitOutcome.errCode ?? lastSnapshot.submitOutcome.httpStatus ?? ""}）：${lastSnapshot.submitOutcome.errMsg}`
        : lastSnapshot.submitOutcome?.state === "failed"
          ? `视频号接口返回异常（HTTP ${lastSnapshot.submitOutcome.httpStatus ?? "error"}，errCode=${lastSnapshot.submitOutcome.errCode ?? "unknown"}）`
          : "";
      const message =
        apiReason ||
        lastSnapshot.messages?.[0] ||
        lastSnapshot.dialogs?.[0] ||
        (isDraftMode ? "视频号返回保存草稿失败" : "视频号返回发表失败");
      const error = new Error(message);
      error.name = "SphPublishConfirmationError";
      error.code = "publish_confirmation_failed";
      // 页面或接口报错时仍保留防重复保护，等待核验，避免重复发表。
      error.confirmationUnknown = true;
      error.nonRetryable = true;
      error.sphPublishConfirmation = lastSnapshot;
      throw error;
    }

    await waitForPublishPoll(page, intervalMs);
  }

  const error = new Error(
    isDraftMode
      ? "保存草稿后未收到视频号成功确认"
      : "点击发表后未收到视频号成功确认",
  );
  error.name = "SphPublishConfirmationError";
  const verificationRequired = lastSnapshot?.state === "verification_required";
  error.code = verificationRequired
    ? "verification_required"
    : "publish_confirmation_timeout";
  error.verificationRequired = verificationRequired;
  error.confirmationUnknown = true;
  error.nonRetryable = true;
  error.waitedMs = Date.now() - startedAt;
  error.sphPublishConfirmation = lastSnapshot;
  throw error;
}
