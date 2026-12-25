"use strict";

import {
  WAIT_SELECTOR_APPEAR_MS,
  throwIfPublishCanceled,
  waitForPublishPoll,
} from "./uploadTimeouts.js";

const SPH_PUBLISH_OBSTRUCTION_TIMEOUT_MS = 10 * 1000;
const SPH_VALIDATION_FAIL_TIMEOUT_MS = 10 * 1000;

/** 必须早于看门狗到期，否则按钮不可用的具体原因来不及上报。 */
export function resolveSphPublishButtonTimeoutMs(publishTimeoutMs) {
  const total = Number(publishTimeoutMs);
  if (!Number.isFinite(total) || total <= 0) return WAIT_SELECTOR_APPEAR_MS;
  const safetyMargin = Math.min(30 * 1000, Math.floor(total * 0.25));
  return Math.max(1, Math.min(WAIT_SELECTOR_APPEAR_MS, total - safetyMargin));
}

export function inspectSphPublishButtonState({ isDraftMode = false } = {}) {
  const norm = (value) => String(value || "").replace(/\s+/g, " ").trim();
  const isVisible = (element) => {
    if (!element || !element.isConnected || !element.getBoundingClientRect) return false;
    const style = window.getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return (
      style.display !== "none" &&
      style.visibility !== "hidden" &&
      style.pointerEvents !== "none" &&
      rect.width > 0 &&
      rect.height > 0
    );
  };
  const isButtonDisabled = (button) => {
    if (!button) return true;
    const className = typeof button.className === "string" ? button.className : "";
    const classes = className.split(/\s+/).filter(Boolean);
    return (
      Boolean(button.disabled) ||
      (typeof button.matches === "function" && button.matches(":disabled")) ||
      button.getAttribute?.("aria-disabled") === "true" ||
      Boolean(button.closest?.('[inert], [aria-disabled="true"]')) ||
      classes.includes("weui-desktop-btn_disabled") ||
      classes.includes("weui-desktop-btn_loading")
    );
  };

  const app = document.querySelector("wujie-app.wujie_iframe");
  const shadow = app && app.shadowRoot;
  if (!shadow) {
    return {
      found: false,
      ready: false,
      disabled: true,
      loading: false,
      unobstructed: false,
      blocker: { reason: "未找到视频号发布页 Shadow DOM" },
      validationMessages: [],
      button: null,
    };
  }

  const expectedText = isDraftMode ? "保存草稿" : "发表";
  const formButtons = [...shadow.querySelectorAll(".form-btns button")];
  // 只按文案定位，不按位置猜测：按钮数量变化时，位置兜底可能点到相反的操作。
  const button =
    formButtons.find((el) => norm(el.innerText || el.textContent) === expectedText) ||
    (isDraftMode
      ? null
      : formButtons.find((el) => norm(el.innerText || el.textContent).startsWith(expectedText)));

  const ignoredTips = new Set([
    "删除",
    "个人主页卡片",
    "分享卡片",
    "个人主页卡片 3:4",
    "分享卡片 4:3",
    "3:4",
    "4:3",
  ]);
  const collectTexts = (selector) =>
    [
      ...new Set(
        [...shadow.querySelectorAll(selector)]
          .filter(isVisible)
          .map((el) => norm(el.innerText || el.textContent).slice(0, 200))
          .filter((text) => text && !ignoredTips.has(text)),
      ),
    ].slice(0, 10);
  const validationMessages = collectTexts(
    '.error-title, [class*="error-tip"], [class*="form-error"]',
  );
  // 表单说明文字平时也会显示，只用于诊断，不能据此判定校验失败。
  const hints = collectTexts(".weui-desktop-form__tips");

  if (!button) {
    return {
      found: false,
      ready: false,
      disabled: true,
      loading: false,
      unobstructed: false,
      blocker: { reason: `未找到视频号「${expectedText}」按钮` },
      validationMessages,
      hints,
      button: null,
    };
  }

  const className = typeof button.className === "string" ? button.className : "";
  const classes = className.split(/\s+/).filter(Boolean);
  const loading = classes.includes("weui-desktop-btn_loading");
  const disabled = isButtonDisabled(button);
  const visible = isVisible(button);
  const ready = visible && !disabled;

  return {
    found: true,
    ready,
    disabled,
    loading,
    visible,
    validationMessages,
    hints,
    button: {
      text: norm(button.innerText || button.textContent),
      cls: className.slice(0, 160),
      disabledAttr: Boolean(button.disabled),
    },
  };
}

export function inspectSphPublishButtonHitTest({ isDraftMode = false } = {}) {
  const norm = (value) => String(value || "").replace(/\s+/g, " ").trim();
  const isVisible = (element) => {
    if (!element || !element.isConnected || !element.getBoundingClientRect) return false;
    const style = window.getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return (
      style.display !== "none" &&
      style.visibility !== "hidden" &&
      style.pointerEvents !== "none" &&
      rect.width > 0 &&
      rect.height > 0
    );
  };

  const app = document.querySelector("wujie-app.wujie_iframe");
  const shadow = app && app.shadowRoot;
  if (!shadow) {
    return { unobstructed: false, blocker: { reason: "未找到视频号发布页 Shadow DOM" } };
  }

  const hostDialog = [...document.querySelectorAll(".weui-desktop-dialog__wrp, .weui-desktop-dialog")].find(
    isVisible,
  );
  if (hostDialog) {
    return {
      unobstructed: false,
      blocker: {
        where: "host",
        tagName: hostDialog.tagName || "",
        className: typeof hostDialog.className === "string" ? hostDialog.className.slice(0, 160) : "",
        text: norm(hostDialog.innerText || hostDialog.textContent).slice(0, 120),
      },
    };
  }

  const expectedText = isDraftMode ? "保存草稿" : "发表";
  const formButtons = [...shadow.querySelectorAll(".form-btns button")];
  const button =
    formButtons.find((el) => norm(el.innerText || el.textContent) === expectedText) ||
    (isDraftMode
      ? null
      : formButtons.find((el) => norm(el.innerText || el.textContent).startsWith(expectedText)));
  if (!button) {
    return { unobstructed: false, blocker: { reason: `未找到视频号「${expectedText}」按钮` } };
  }

  if (typeof button.scrollIntoView === "function") {
    button.scrollIntoView({ block: "center", inline: "center" });
  }
  const rect = button.getBoundingClientRect();
  const left = Math.max(0, rect.left);
  const right = Math.min(window.innerWidth, rect.right);
  const top = Math.max(0, rect.top);
  const bottom = Math.min(window.innerHeight, rect.bottom);
  const buttonRect = {
    left: rect.left,
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
  };
  if (right <= left || bottom <= top) {
    return { unobstructed: false, blocker: { reason: "发布按钮不在可视区域", buttonRect } };
  }

  const cx = (left + right) / 2;
  const cy = (top + bottom) / 2;
  const hit =
    typeof shadow.elementFromPoint === "function"
      ? shadow.elementFromPoint(cx, cy)
      : document.elementFromPoint(cx, cy);
  const unobstructed = Boolean(hit && (hit === button || button.contains(hit)));
  if (unobstructed) {
    return {
      unobstructed: true,
      blocker: null,
      clickPoint: { x: cx, y: cy },
    };
  }

  const hitRect = hit?.getBoundingClientRect?.();
  return {
    unobstructed: false,
    blocker: hit
      ? {
          where: "shadow",
          tagName: hit.tagName || "",
          id: hit.id || "",
          className: typeof hit.className === "string" ? hit.className.slice(0, 160) : "",
          text: norm(hit.innerText || hit.textContent).slice(0, 100),
          rect: hitRect
            ? {
                left: hitRect.left,
                top: hitRect.top,
                right: hitRect.right,
                bottom: hitRect.bottom,
              }
            : null,
          buttonRect,
        }
      : { reason: "发布按钮中心点未命中页面元素", buttonRect },
  };
}

export async function clickSphPublish(
  page,
  isDraftMode,
  beforeSubmit,
  {
    timeoutMs = WAIT_SELECTOR_APPEAR_MS,
    pollIntervalMs = 500,
    obstructionTimeoutMs = SPH_PUBLISH_OBSTRUCTION_TIMEOUT_MS,
    validationFailTimeoutMs = SPH_VALIDATION_FAIL_TIMEOUT_MS,
    beforeClick,
  } = {},
) {
  const actionLabel = isDraftMode ? "保存草稿" : "发表";
  const deadline = Date.now() + timeoutMs;
  let obstructionStartedAt = null;
  let lastObstruction = null;
  let obstructionLogged = false;
  let validationStartedAt = null;
  let lastState = null;

  while (Date.now() < deadline) {
    throwIfPublishCanceled(page);
    const state = await page.evaluate(inspectSphPublishButtonState, { isDraftMode });
    lastState = state;
    throwIfPublishCanceled(page);

    if (state?.found && state.disabled && !state.loading && state.validationMessages?.length) {
      validationStartedAt ||= Date.now();
      if (Date.now() - validationStartedAt >= validationFailTimeoutMs) {
        const detail = state.validationMessages.join("；");
        const error = new Error(`视频号表单校验未通过，无法点击${actionLabel}：${detail}`);
        error.code = "sph_validation_failed";
        error.nonRetryable = true;
        error.sphPageSnapshot = state;
        throw error;
      }
      await waitForPublishPoll(page, pollIntervalMs);
      continue;
    }
    validationStartedAt = null;

    if (state?.ready) {
      const hitTest = await page.evaluate(inspectSphPublishButtonHitTest, { isDraftMode });
      throwIfPublishCanceled(page);
      if (!hitTest?.unobstructed) {
        obstructionStartedAt ||= Date.now();
        lastObstruction = hitTest?.blocker || null;
        if (Date.now() - obstructionStartedAt >= obstructionTimeoutMs) {
          const error = new Error(`视频号${actionLabel}按钮持续被遮挡，尚未提交`);
          // 尚未点击，不存在重复发表风险，允许换新窗口重试。
          error.code = "sph_publish_obstructed";
          error.obstruction = {
            durationMs: Date.now() - obstructionStartedAt,
            blocker: lastObstruction,
          };
          error.sphPageSnapshot = { ...state, blocker: lastObstruction };
          throw error;
        }
        if (!obstructionLogged) {
          console.warn(
            `[sph] ${actionLabel}按钮被遮挡，尚未点击，将在 ${Math.round(
              obstructionTimeoutMs / 1000,
            )} 秒内重复检测:`,
            JSON.stringify(lastObstruction),
          );
          obstructionLogged = true;
        }
        await waitForPublishPoll(page, pollIntervalMs);
        continue;
      }

      if (obstructionStartedAt !== null) {
        console.log(`[sph] ${actionLabel}按钮遮挡已消失`);
      }
      obstructionStartedAt = null;
      lastObstruction = null;
      obstructionLogged = false;

      const buttonText = state.button?.text || actionLabel;
      let buttonHandle = null;
      if (typeof page.$$ === "function") {
        const candidates = await page.$$("wujie-app.wujie_iframe >>> .form-btns button");
        for (const candidate of candidates) {
          const text = await candidate
            .evaluate((el) => String(el.innerText || el.textContent || "").replace(/\s+/g, " ").trim())
            .catch(() => "");
          if (text === buttonText) {
            buttonHandle = candidate;
            break;
          }
        }
      }
      if (!buttonHandle && !hitTest.clickPoint) {
        await waitForPublishPoll(page, pollIntervalMs);
        continue;
      }
      await beforeClick?.();
      const recheck = await page.evaluate(inspectSphPublishButtonState, { isDraftMode });
      if (!recheck?.ready) {
        await waitForPublishPoll(page, pollIntervalMs);
        continue;
      }

      throwIfPublishCanceled(page);
      beforeSubmit?.();
      if (buttonHandle) {
        await buttonHandle.click({ delay: 200 });
      } else {
        await page.mouse.click(hitTest.clickPoint.x, hitTest.clickPoint.y, { delay: 200 });
      }
      console.log(`[sph] 已点击${actionLabel}按钮 (${recheck.button?.cls || buttonText})`);
      return;
    }

    await waitForPublishPoll(page, pollIntervalMs);
  }

  const pageHints = [...(lastState?.validationMessages || []), ...(lastState?.hints || [])];
  const validationHint = pageHints.length ? `（页面提示：${pageHints.join("；")}）` : "";
  const error = new Error(`视频号${actionLabel}按钮尚未可用${validationHint}`);
  error.code = "sph_publish_button_not_ready";
  error.sphPageSnapshot = lastState;
  throw error;
}
