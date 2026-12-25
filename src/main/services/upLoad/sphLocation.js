"use strict";

import { isPublishPageClosedError, throwIfPublishCanceled } from "./uploadTimeouts.js";

const SPH_LOCATION_STEP_TIMEOUT_MS = 25 * 1000;
const SPH_LOCATION_TOTAL_TIMEOUT_MS = 90 * 1000;
const SPH_LOCATION_ATTEMPTS = 2;
const SPH_LOCATION_POLL_MS = 300;

function getErrorMessage(error) {
  return error?.message || String(error || "未知错误");
}

export function getSphLocationValue(data = {}) {
  return String(
    data?.data?.address ||
      data?.data?.location ||
      data?.address ||
      data?.location ||
      "",
  ).trim();
}

async function runSphLocationPageAction(page, action, target = "") {
  return page.evaluate(({ action: currentAction, target: currentTarget }) => {
    const normalize = (value) =>
      String(value || "")
        .replace(/\s+/g, "")
        .trim();
    const rootOf = () => {
      const app = document.querySelector("wujie-app.wujie_iframe");
      return app && app.shadowRoot;
    };
    const queryDeep = (root, selector) => {
      const elements = [...root.querySelectorAll(selector)];
      for (const element of [...root.querySelectorAll("*")]) {
        if (element.shadowRoot) {
          elements.push(...queryDeep(element.shadowRoot, selector));
        }
      }
      return [...new Set(elements)];
    };
    const visible = (element) => {
      if (!element) return false;
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return (
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        rect.width > 0 &&
        rect.height > 0
      );
    };
    const textOf = (element) => normalize(element?.textContent || "");
    const clickLikeUser = (element) => {
      const rect = element.getBoundingClientRect();
      const init = {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2,
      };
      if (typeof PointerEvent === "function") {
        element.dispatchEvent(new PointerEvent("pointerdown", init));
        element.dispatchEvent(new PointerEvent("pointerup", init));
      }
      element.dispatchEvent(new MouseEvent("mousedown", init));
      element.dispatchEvent(new MouseEvent("mouseup", init));
      element.dispatchEvent(new MouseEvent("click", init));
      element.click();
    };
    const hintOf = (element) =>
      normalize(
        `${element?.getAttribute?.("placeholder") || ""} ${
          element?.getAttribute?.("aria-label") || ""
        }`,
      );
    const isLocationInput = (element) => {
      if (!element || !visible(element)) return false;
      if (element.tagName === "INPUT") {
        const type = String(element.getAttribute("type") || "text").toLowerCase();
        if (["file", "hidden", "button", "submit", "checkbox", "radio"].includes(type)) {
          return false;
        }
      }
      return /添加位置|选择位置|搜索位置|输入位置|添加地点|选择地点|搜索地点|输入地点|位置|地点/.test(
        hintOf(element),
      );
    };
    const findInput = (root) =>
      queryDeep(
        root,
        'input, textarea, [contenteditable="true"], [role="textbox"]',
      ).find(isLocationInput) || null;
    const findTrigger = (root) => {
      const exact = new Set(["添加位置", "选择位置", "添加地点", "选择地点"]);
      const trigger = queryDeep(
        root,
        "button, [role='button'], [role='combobox'], label, div, span",
      )
        .filter((element) => {
          const text = textOf(element);
          return visible(element) && text && text.length <= 20 &&
            (exact.has(text) || text === "位置" || text === "地点");
        })
        .sort((left, right) => {
          const leftScore = exact.has(textOf(left)) ? 0 : 1;
          const rightScore = exact.has(textOf(right)) ? 0 : 1;
          return leftScore - rightScore;
        })[0] || null;
      if (!trigger) return null;
      const formItem = trigger.closest(".form-item");
      const positionDisplay = formItem?.querySelector?.(".position-display");
      if (positionDisplay) return positionDisplay;
      return (
        trigger.closest(
          "button, [role='button'], [role='combobox'], label, [class*='position'], [class*='location']",
        ) || trigger.parentElement || trigger
      );
    };
    const findCandidate = (root) => {
      const panel = queryDeep(root, ".location-filter-wrap").find(visible);
      if (!panel) return null;
      const normalizedTarget = normalize(currentTarget);
      const coreTargets = [
        normalizedTarget,
        normalizedTarget.slice(2),
        normalizedTarget.slice(3),
      ].filter((value) => value.length >= 2);
      return queryDeep(
        panel,
        "li, [role='option'], [role='listbox'] li, button, [role='button'], div, span, p",
      )
        .filter((element) => {
          if (!visible(element)) return false;
          const text = textOf(element);
          if (!text || text.length > Math.max(normalizedTarget.length + 60, 80)) return false;
          return coreTargets.some(
            (value) => text.includes(value) || (text.length >= 2 && value.includes(text)),
          );
        })
        .map((element) => {
          const text = textOf(element);
          const rect = element.getBoundingClientRect();
          return {
            element,
            text,
            score: (text === normalizedTarget ? 0 : text.startsWith(normalizedTarget) ? 1 : 2) + rect.top / 10000,
          };
        })
        .sort((left, right) => left.score - right.score)[0] || null;
    };

    const root = rootOf();
    if (!root) return { ok: false, reason: "shadow_root_not_found" };

    if (currentAction === "open") {
      if (findInput(root)) return { ok: true, alreadyOpen: true };
      const trigger = findTrigger(root);
      if (!trigger) return { ok: false, reason: "location_trigger_not_found" };
      trigger.scrollIntoView({ block: "center", inline: "center" });
      const rect = trigger.getBoundingClientRect();
      return {
        ok: true,
        alreadyOpen: false,
        clickPoint: {
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2,
        },
      };
    }

    if (currentAction === "hasInput") {
      return { ok: Boolean(findInput(root)) };
    }

    if (currentAction === "fill") {
      const input = findInput(root);
      if (!input) return { ok: false, reason: "location_input_not_found" };
      input.focus();
      if (input.tagName === "INPUT" || input.tagName === "TEXTAREA") {
        const prototype = input.tagName === "INPUT"
          ? window.HTMLInputElement.prototype
          : window.HTMLTextAreaElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
        if (setter) setter.call(input, currentTarget);
        else input.value = currentTarget;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      } else {
        input.textContent = currentTarget;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
      return { ok: true };
    }

    if (currentAction === "reset") {
      const panelOpen = () =>
        queryDeep(root, ".location-filter-wrap").some(visible);
      const input = findInput(root);
      if (input && panelOpen()) {
        if (input.tagName === "INPUT" || input.tagName === "TEXTAREA") {
          const prototype = input.tagName === "INPUT"
            ? window.HTMLInputElement.prototype
            : window.HTMLTextAreaElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
          if (setter) setter.call(input, "");
          else input.value = "";
        } else {
          input.textContent = "";
        }
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.blur?.();
      }
      // 点击按钮栏的空白容器（不是按钮本身），触发下拉框的外部点击关闭。
      const outside = root.querySelector(".form-btns");
      if (panelOpen() && outside) {
        for (const type of ["mousedown", "mouseup", "click"]) {
          outside.dispatchEvent(
            new MouseEvent(type, { bubbles: true, composed: true, cancelable: true, view: window }),
          );
        }
      }
      return { ok: true };
    }
    if (currentAction === "isClosed") {
      return { ok: !queryDeep(root, ".location-filter-wrap").some(visible) };
    }

    const candidate = findCandidate(root);
    if (currentAction === "hasCandidate") {
      return { ok: Boolean(candidate) };
    }
    if (currentAction === "select") {
      if (!candidate) return { ok: false, reason: "location_candidate_not_found" };
      candidate.element.scrollIntoView({ block: "center", inline: "center" });
      clickLikeUser(candidate.element);
      return { ok: true, label: candidate.text };
    }

    return { ok: false, reason: "unknown_action" };
  }, { action, target });
}

async function waitForSphLocationAction(
  page,
  action,
  target,
  message,
  { stepTimeoutMs = SPH_LOCATION_STEP_TIMEOUT_MS, deadline: totalDeadline = Infinity } = {},
) {
  const deadline = Math.min(Date.now() + stepTimeoutMs, totalDeadline);
  let lastResult = null;
  while (Date.now() < deadline) {
    throwIfPublishCanceled(page);
    lastResult = await runSphLocationPageAction(page, action, target).catch((error) => {
      throwIfPublishCanceled(page);
      if (isPublishPageClosedError(error)) throw error;
      return { ok: false, reason: getErrorMessage(error) };
    });
    if (lastResult?.ok) return lastResult;
    await page.waitForTimeout(SPH_LOCATION_POLL_MS);
  }
  const error = new Error(`${message}：${lastResult?.reason || "页面未就绪"}`);
  error.code = "sph_location_timeout";
  throw error;
}

export async function applySphLocation(page, data = {}, timing = {}) {
  const location = getSphLocationValue(data);
  if (!location) {
    console.log("[sph][location] 未提供位置，跳过");
    return { selected: false, skipped: true };
  }

  console.log("[sph][location] 开始选择位置:", location);
  const opened = await waitForSphLocationAction(
    page,
    "open",
    location,
    "视频号位置入口未出现",
    timing,
  );
  if (!opened?.ok) {
    throw new Error(`视频号位置入口不可用：${opened?.reason || "unknown"}`);
  }
  if (!opened.alreadyOpen && opened.clickPoint && page.mouse?.click) {
    await page.mouse.click(opened.clickPoint.x, opened.clickPoint.y);
  }

  await waitForSphLocationAction(
    page,
    "hasInput",
    location,
    "视频号位置输入框未出现",
    timing,
  );
  const filled = await runSphLocationPageAction(page, "fill", location);
  if (!filled?.ok) {
    throw new Error(`视频号位置输入失败：${filled?.reason || "unknown"}`);
  }

  await waitForSphLocationAction(
    page,
    "hasCandidate",
    location,
    `视频号未找到位置候选「${location}」`,
    timing,
  );
  const selected = await runSphLocationPageAction(page, "select", location);
  if (!selected?.ok) {
    throw new Error(`视频号位置候选选择失败：${selected?.reason || "unknown"}`);
  }

  console.log("[sph][location] 已选择位置:", selected.label || location);
  return { selected: true, label: selected.label || location };
}

async function resetSphLocationPanel(page) {
  try {
    const isClosed = async () => (await runSphLocationPageAction(page, "isClosed"))?.ok === true;
    if (await isClosed()) return true;
    await runSphLocationPageAction(page, "reset");
    await page.waitForTimeout(SPH_LOCATION_POLL_MS);
    if (await isClosed()) return true;
    await page.keyboard?.press?.("Escape");
    await page.waitForTimeout(SPH_LOCATION_POLL_MS);
    return await isClosed();
  } catch (error) {
    throwIfPublishCanceled(page);
    if (isPublishPageClosedError(error)) throw error;
    console.warn("[sph][location] 收起位置面板失败:", getErrorMessage(error));
    return false;
  }
}

/**
 * 位置是可选项：重试后仍失败时收起面板并跳过，不阻止发表。
 * 总耗时必须明显小于看门狗期限，否则等待位置本身会让整个任务超时。
 */
export async function applySphLocationOrSkip(
  page,
  data = {},
  { stepTimeoutMs, totalTimeoutMs } = {},
) {
  const publishTimeoutMs = Number(data.publishTimeoutMs);
  const budgetMs =
    totalTimeoutMs ||
    (publishTimeoutMs > 0
      ? Math.min(SPH_LOCATION_TOTAL_TIMEOUT_MS, Math.floor(publishTimeoutMs * 0.5))
      : SPH_LOCATION_TOTAL_TIMEOUT_MS);
  const deadline = Date.now() + budgetMs;
  let lastError = null;

  for (let attempt = 1; attempt <= SPH_LOCATION_ATTEMPTS; attempt += 1) {
    try {
      return await applySphLocation(page, data, { stepTimeoutMs, deadline });
    } catch (error) {
      throwIfPublishCanceled(page);
      if (isPublishPageClosedError(error)) throw error;
      lastError = error;
      console.warn(
        `[sph][location] 位置选择失败 (${attempt}/${SPH_LOCATION_ATTEMPTS}):`,
        getErrorMessage(error),
      );
      const closed = await resetSphLocationPanel(page);
      if (!closed) console.warn("[sph][location] 位置面板可能仍未收起");
      if (Date.now() >= deadline) break;
    }
  }

  if (data.requireLocationSelection) throw lastError;
  const location = getSphLocationValue(data);
  console.warn(`[sph][location] 位置「${location}」未能添加，将不带位置继续`);
  return { selected: false, failed: true, location, reason: getErrorMessage(lastError) };
}
