"use strict";

import {
  WAIT_SELECTOR_APPEAR_MS,
  throwIfPublishCanceled,
  waitForPublishPoll,
} from "./uploadTimeouts.js";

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

export function isDyPublishButtonUnobstructed(button) {
  const rect = button.getBoundingClientRect();
  const left = Math.max(0, rect.left), right = Math.min(window.innerWidth, rect.right);
  const top = Math.max(0, rect.top), bottom = Math.min(window.innerHeight, rect.bottom);
  if (right <= left || bottom <= top) return false;
  const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
  return !!hit && (hit === button || button.contains(hit));
}

export async function clickDyPublish(page, isDraftMode, beforeSubmit) {
  const selector = isDraftMode ? "#popover-tip-container+button" : "#popover-tip-container";
  const deadline = Date.now() + WAIT_SELECTOR_APPEAR_MS;
  let obstructed = 0;
  while (Date.now() < deadline) {
    throwIfPublishCanceled(page);
    const ready = await page.evaluate(isDyPublishButtonReady, selector);
    throwIfPublishCanceled(page);
    if (ready) {
      const button = await page.$(selector);
      if (button && await button.evaluate(isDyPublishButtonReady)) {
        throwIfPublishCanceled(page);
        await button.evaluate((element) => element.scrollIntoView({ block: 'center', inline: 'center' }));
        if (!await button.evaluate(isDyPublishButtonUnobstructed)) {
          obstructed += 1;
          if (obstructed < 2) {
            console.warn('[dy] 发布入口被遮挡，尚未点击，等待后重试一次');
            await waitForPublishPoll(page, 500);
            continue;
          }
          const error = new Error('抖音发布入口被遮挡，尚未提交发布');
          error.nonRetryable = true;
          throw error;
        }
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
