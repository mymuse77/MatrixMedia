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
  "视频已发表",
  "已提交审核",
];
// 过短的文案容易出现在说明文字里，只接受整句匹配。
const SPH_PUBLISH_SUCCESS_EXACT = ["已发表"];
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
const FAILURE_GRACE_MS = 3 * 1000;
const IGNORED_CLICK_RECHECK_MS = 10 * 1000;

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

function withoutBaseline(values, baselineValues) {
  const known = new Set(Array.isArray(baselineValues) ? baselineValues : []);
  return (Array.isArray(values) ? values : []).filter((value) => !known.has(value));
}

function snapshotUrls(snapshot) {
  return [
    snapshot?.url,
    ...(Array.isArray(snapshot?.iframeUrls) ? snapshot.iframeUrls : []),
  ].filter(Boolean);
}

/**
 * baseline 是点击前的页面快照：点击前就存在的提示、弹窗和列表页地址都不是本次提交的结果。
 */
export function classifySphPublishConfirmationSnapshot(
  snapshot = {},
  { isDraftMode = false, baseline = null } = {},
) {
  const compact = (value) => String(value || "").replace(/\s+/g, "");
  const messages = withoutBaseline(snapshot.messages, baseline?.messages).map(compact);
  const dialogs = withoutBaseline(snapshot.dialogs, baseline?.dialogs).map(compact);
  const alerts = [...messages, ...dialogs].join("\n");
  const messagesText = messages.join("\n");
  const submitOutcome = snapshot.submitOutcome || null;
  const errCode = submitOutcome?.errCode ?? null;
  const apiAccepted = submitOutcome?.state === "succeeded" && errCode === 0;
  const apiFailed = submitOutcome?.state === "failed";

  const urls = snapshotUrls(snapshot);
  const baselineUrls = snapshotUrls(baseline);
  if (
    !isDraftMode &&
    urls.some((url) => isSphPostListUrl(url) && !baselineUrls.includes(url))
  ) {
    return "confirmed";
  }

  // 接口可能先返回错误码再弹出扫码验证，此时应保留窗口等用户处理。
  if (
    urls.some((url) => isPlatformLoginUrl("视频号", url)) ||
    includesAny(alerts, SPH_VERIFICATION_PATTERNS)
  ) {
    return "verification_required";
  }
  if (includesAny(alerts, SPH_FAILURE_PATTERNS)) return "failed";
  // 接口已明确接受时，页面上的引导或成功弹窗不影响结论。
  if (apiAccepted) return "confirmed";
  if (apiFailed && errCode !== null && errCode !== 0) return "failed";

  const successPatterns = isDraftMode
    ? SPH_DRAFT_SUCCESS_PATTERNS
    : SPH_PUBLISH_SUCCESS_PATTERNS;
  if (
    includesAny(messagesText, successPatterns) ||
    (!isDraftMode && messages.some((text) => SPH_PUBLISH_SUCCESS_EXACT.includes(text)))
  ) {
    return "confirmed";
  }
  return apiFailed ? "failed" : "pending";
}

export async function inspectSphPublishConfirmation(
  page,
  { isDraftMode = false, submitTrace, baseline = null } = {},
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
                '.error-title, [class*="error-tip"], [class*="form-error"]',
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
        (draftMode
          ? null
          : [...shadow.querySelectorAll(".form-btns button")].find((el) =>
              norm(el.innerText || el.textContent).startsWith(expectedText),
            ));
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
    state: classifySphPublishConfirmationSnapshot(fullSnapshot, { isDraftMode, baseline }),
  };
}

function createSphFailureError(snapshot, isDraftMode, baseline) {
  const outcome = snapshot.submitOutcome;
  const apiReason =
    outcome?.state !== "failed"
      ? ""
      : outcome.errMsg
        ? `视频号接口返回失败（${outcome.errCode ?? outcome.httpStatus ?? ""}）：${outcome.errMsg}`
        : `视频号接口返回异常（HTTP ${outcome.httpStatus ?? "error"}，errCode=${outcome.errCode ?? "unknown"}）`;
  const pageReason = [
    ...withoutBaseline(snapshot.messages, baseline?.messages),
    ...withoutBaseline(snapshot.dialogs, baseline?.dialogs),
  ].find((text) => includesAny(text.replace(/\s+/g, ""), SPH_FAILURE_PATTERNS));
  const error = new Error(
    apiReason || pageReason || (isDraftMode ? "视频号返回保存草稿失败" : "视频号返回发表失败"),
  );
  error.name = "SphPublishConfirmationError";
  error.code = "publish_confirmation_failed";
  // 页面或接口报错时仍保留防重复保护，等待核验，避免重复发表。
  error.confirmationUnknown = true;
  error.nonRetryable = true;
  error.sphPublishConfirmation = snapshot;
  return error;
}

/** 点击后页面是否有过任何反应；只要有一点迹象，就不能再次点击。 */
function hasSubmitActivity(snapshot, baseline, submitTrace) {
  const trace = submitTrace?.snapshot?.();
  // 观察不到请求时无法排除已提交，按有反应处理。
  if (!trace?.observing || trace.events.length > 0 || trace.dropped > 0) return true;
  if (!snapshot || !baseline || !snapshot.button?.exists) return true;
  if (snapshot.button.loading || snapshot.button.disabled) return true;
  if (snapshot.submitOutcome?.seen) return true;
  const baselineUrls = snapshotUrls(baseline);
  return (
    snapshotUrls(snapshot).some((url) => !baselineUrls.includes(url)) ||
    ["messages", "dialogs", "validationMessages"].some(
      (key) => withoutBaseline(snapshot[key], baseline[key]).length > 0,
    )
  );
}

export async function waitForSphPublishConfirmation(
  page,
  {
    isDraftMode = false,
    timeoutMs,
    publishTimeoutMs,
    intervalMs = 500,
    failureGraceMs = FAILURE_GRACE_MS,
    ignoredClickRecheckMs = IGNORED_CLICK_RECHECK_MS,
    submitTrace,
    baseline = null,
    onSnapshot,
    onClickIgnored,
  } = {},
) {
  const confirmationTimeoutMs = resolveSphPublishConfirmationTimeoutMs({
    timeoutMs,
    publishTimeoutMs,
  });
  const graceMs = Math.min(failureGraceMs, Math.floor(confirmationTimeoutMs * 0.1));
  const startedAt = Date.now();
  let deadline = startedAt + confirmationTimeoutMs;
  let lastSnapshot = null;
  let lastState = "";
  let failedSince = null;
  let verificationSeen = false;
  let verificationLeft = false;
  let submitActivity = false;
  let clickRechecked = false;

  while (Date.now() < deadline) {
    throwIfPublishCanceled(page);
    try {
      lastSnapshot = await inspectSphPublishConfirmation(page, {
        isDraftMode,
        submitTrace,
        baseline,
      });
    } catch (error) {
      throwIfPublishCanceled(page);
      if (isPublishPageClosedError(error)) throw error;
      lastSnapshot = null;
    }
    throwIfPublishCanceled(page);

    const state = lastSnapshot?.state || "unavailable";
    if (state !== lastState) {
      lastState = state;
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

    if (state === "confirmed") return lastSnapshot;

    // 扫码等人工验证从弹出时重新计时；验证完成后再留出平台返回结果的时间。
    if (state === "verification_required" && !verificationSeen) {
      verificationSeen = true;
      deadline = Math.max(deadline, Date.now() + confirmationTimeoutMs);
    } else if (state === "pending" && verificationSeen && !verificationLeft) {
      verificationLeft = true;
      deadline = Math.max(
        deadline,
        Date.now() + Math.min(MIN_CONFIRMATION_TIMEOUT_MS, confirmationTimeoutMs),
      );
    }

    // 失败信号短暂保持后才采信，避免扫码弹窗或页面跳转晚于接口响应。
    if (state === "failed") {
      failedSince ??= Date.now();
      if (Date.now() - failedSince >= graceMs) {
        throw createSphFailureError(lastSnapshot, isDraftMode, baseline);
      }
    } else {
      failedSince = null;
    }

    submitActivity ||= hasSubmitActivity(lastSnapshot, baseline, submitTrace);
    if (
      !submitActivity &&
      !clickRechecked &&
      typeof onClickIgnored === "function" &&
      Date.now() - startedAt >= ignoredClickRecheckMs
    ) {
      clickRechecked = true;
      await onClickIgnored(lastSnapshot);
      throwIfPublishCanceled(page);
    }

    await waitForPublishPoll(page, intervalMs);
  }

  if (lastSnapshot?.state === "failed") {
    throw createSphFailureError(lastSnapshot, isDraftMode, baseline);
  }

  const validation = withoutBaseline(
    lastSnapshot?.validationMessages,
    baseline?.validationMessages,
  );
  const error = new Error(
    `${isDraftMode ? "保存草稿后未收到视频号成功确认" : "点击发表后未收到视频号成功确认"}${
      validation.length ? `（页面校验提示：${validation.join("；")}）` : ""
    }`,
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
