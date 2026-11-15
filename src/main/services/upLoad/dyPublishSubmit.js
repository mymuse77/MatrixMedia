"use strict";

import {
  WAIT_SELECTOR_APPEAR_MS,
  throwIfPublishCanceled,
  waitForPublishPoll,
} from "./uploadTimeouts.js";

const DY_PUBLISH_OBSTRUCTION_TIMEOUT_MS = 10 * 1000;

// 在浏览器内执行，供上传就绪判定和最终提交共用。
export function isDyPublishButtonReady(target = "#popover-tip-container") {
  const button = typeof target === "string" ? document.querySelector(target) : target;
  if (!button || !button.isConnected || button.disabled || button.matches(":disabled") ||
    button.getAttribute("aria-disabled") === "true" ||
    button.closest('[inert], [aria-disabled="true"]')) return false;
  const rect = button.getBoundingClientRect();
  const style = getComputedStyle(button);
  return rect.width > 0 && rect.height > 0 &&
    style.display !== "none" && style.visibility !== "hidden" && style.pointerEvents !== "none";
}

export function inspectDyPublishButtonHitTest(button) {
  const rect = button.getBoundingClientRect();
  const left = Math.max(0, rect.left), right = Math.min(window.innerWidth, rect.right);
  const top = Math.max(0, rect.top), bottom = Math.min(window.innerHeight, rect.bottom);
  const buttonRect = {
    left: rect.left,
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
  };
  if (right <= left || bottom <= top) {
    return { unobstructed: false, blocker: { reason: "发布按钮不在可视区域", buttonRect } };
  }
  const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
  const unobstructed = !!hit && (hit === button || button.contains(hit));
  if (unobstructed) return { unobstructed: true, blocker: null };

  const hitRect = hit?.getBoundingClientRect();
  return {
    unobstructed: false,
    blocker: hit ? {
      tagName: hit.tagName || "",
      id: hit.id || "",
      className: typeof hit.className === "string" ? hit.className.slice(0, 160) : "",
      role: hit.getAttribute?.("role") || "",
      text: String(hit.innerText || hit.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80),
      rect: hitRect ? {
        left: hitRect.left,
        top: hitRect.top,
        right: hitRect.right,
        bottom: hitRect.bottom,
      } : null,
      buttonRect,
    } : { reason: "发布按钮中心点未命中页面元素", buttonRect },
  };
}

export async function clickDyPublish(page, isDraftMode, beforeSubmit) {
  const selector = isDraftMode ? "#popover-tip-container+button" : "#popover-tip-container";
  const deadline = Date.now() + WAIT_SELECTOR_APPEAR_MS;
  let obstructionStartedAt = null;
  let lastObstruction = null;
  let obstructionLogged = false;
  while (Date.now() < deadline) {
    throwIfPublishCanceled(page);
    const ready = await page.evaluate(isDyPublishButtonReady, selector);
    throwIfPublishCanceled(page);
    if (ready) {
      const button = await page.$(selector);
      if (button && await button.evaluate(isDyPublishButtonReady)) {
        throwIfPublishCanceled(page);
        await button.evaluate((element) => element.scrollIntoView({ block: 'center', inline: 'center' }));
        const hitTest = await button.evaluate(inspectDyPublishButtonHitTest);
        if (!hitTest.unobstructed) {
          obstructionStartedAt ||= Date.now();
          lastObstruction = hitTest.blocker;
          if (Date.now() - obstructionStartedAt >= DY_PUBLISH_OBSTRUCTION_TIMEOUT_MS) {
            const error = new Error('抖音发布入口持续被遮挡，尚未提交发布');
            error.nonRetryable = true;
            error.code = 'dy_publish_obstructed';
            error.obstruction = {
              durationMs: Date.now() - obstructionStartedAt,
              blocker: lastObstruction,
            };
            throw error;
          }
          if (!obstructionLogged) {
            console.warn('[dy] 发布入口被遮挡，尚未点击，将在 10 秒内重复检测:', JSON.stringify(lastObstruction));
            obstructionLogged = true;
          }
          await waitForPublishPoll(page, 500);
          continue;
        }
        if (obstructionStartedAt !== null) console.log('[dy] 发布入口遮挡已消失');
        obstructionStartedAt = null;
        lastObstruction = null;
        obstructionLogged = false;
        throwIfPublishCanceled(page);
        // 控件可用后再进入提交状态；点击调用后的异常仍按结果未知处理，避免重复发布。
        beforeSubmit?.();
        await button.click({ delay: 200 });
        console.log(`[dy] 已点击${isDraftMode ? "存草稿按钮" : "发布入口"} (${selector})`);
        return;
      }
    }
    await waitForPublishPoll(page, 500);
  }
  throw new Error(`抖音${isDraftMode ? "存草稿" : "发布"}按钮尚未可用`);
}
