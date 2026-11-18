// 浏览器回调必须自包含。选择器来自实际发布页：城市页签不在地点 listbox 内。
export function getDyLocationSearch(data = {}) {
  const locationData = data?.data || data;
  const region = String(locationData?.region || "").trim();
  const provinceTrimmedRegion = region.replace(/^.*?(?:省|自治区)/, "");
  const cityRegion = provinceTrimmedRegion.match(/[\u4e00-\u9fff]+?(?:市|自治州|地区|盟)/)?.[0];
  const provinceRegion = region.match(/^[\u4e00-\u9fff]+?(?:省|自治区|特别行政区)/)?.[0];
  const location = String(locationData?.location || locationData?.address || "").trim();
  return {
    keyword: [cityRegion || provinceRegion || region, location].filter(Boolean).join(" "),
    useDomesticTab: Boolean(region),
  };
}

export function findDyDomesticTab(keyword) {
  const input = document.querySelector("[data-mm-dy-location='1']");
  if (!input) return { ok: false, reason: "search-input-missing" };
  const value = String(input.value == null ? input.textContent || "" : input.value).trim();
  if (value !== String(keyword).trim()) return { ok: false, reason: "search-value-not-ready" };
  const control = input.closest(".semi-select");
  if (!control || !control.parentElement) return { ok: false, reason: "location-control-missing" };
  const visible = (node) => {
    const style = window.getComputedStyle(node);
    const rect = node.getBoundingClientRect();
    return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
  };
  const tabGroups = [...control.parentElement.querySelectorAll("[role='tablist'], [class*='tab-']")].filter(visible);
  const tab = tabGroups.flatMap((group) => [...group.querySelectorAll("*")])
    .find((node) => visible(node) && String(node.textContent || "").trim() === "国内");
  if (!tab) return { ok: false, reason: "domestic-tab-missing" };
  const rect = tab.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  const hit = document.elementFromPoint(x, y);
  if (!hit || !tab.contains(hit)) return { ok: false, reason: "domestic-tab-covered" };
  return { ok: true, x, y };
}

export async function selectDyDomesticTab(page, keyword, { timeoutMs = 15_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let reason = "domestic-tab-missing";
  while (Date.now() < deadline) {
    const tab = await page.evaluate(findDyDomesticTab, keyword);
    if (tab.ok) {
      await page.mouse.click(tab.x, tab.y);
      // 等待切换后的地点请求和列表渲染，再读取首条结果。
      await page.waitForTimeout(700);
      return;
    }
    reason = tab.reason;
    await page.waitForTimeout(300);
  }
  throw new Error(`未找到抖音地点的国内选项：${reason}`);
}

export function findFirstDyLocationOption(keyword) {
  const input = document.querySelector("[data-mm-dy-location='1']");
  if (!input) return { ok: false, reason: "search-input-missing" };
  const value = String(input.value == null ? input.textContent || "" : input.value).trim();
  if (value !== String(keyword).trim()) return { ok: false, reason: "search-value-not-ready" };
  const control = input.closest(".semi-select");
  if (!control) return { ok: false, reason: "location-control-missing" };
  control.setAttribute("data-mm-dy-location-control", "1");
  const visible = (node) => {
    const style = window.getComputedStyle(node);
    const rect = node.getBoundingClientRect();
    return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
  };
  // 实际页面把城市 tab 和结果 listbox 放在同一个浮层内，只能从 listbox 取 option。
  const list = [...control.parentElement.querySelectorAll("[role='listbox']")].find(visible);
  if (!list) return { ok: false, reason: "location-listbox-missing" };
  const first = [...list.querySelectorAll("[role='option']")]
    .find((node) => visible(node) && node.getAttribute("aria-disabled") !== "true");
  if (!first) return { ok: false, reason: "no-search-options", listText: String(list.textContent || "").slice(0, 160) };
  first.scrollIntoView({ block: "nearest", inline: "nearest" });
  const rect = first.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  const hit = document.elementFromPoint(x, y);
  if (!hit || !first.contains(hit)) return { ok: false, reason: "first-option-covered" };
  const name = first.querySelector("[class*='name-']");
  const selected = String(name ? name.textContent : first.textContent).trim();
  if (!selected) return { ok: false, reason: "first-option-empty" };
  return { ok: true, selected, optionText: String(first.textContent || "").trim(), x, y };
}

export function inspectDyLocationPick({ selected }) {
  const control = document.querySelector("[data-mm-dy-location-control='1']");
  const label = control && control.querySelector(".semi-select-selection-text");
  const selectedText = label ? String(label.textContent || "").trim() : "";
  const placeholder = !!label && label.classList.contains("semi-select-selection-placeholder");
  const open = !!control && control.classList.contains("semi-select-open");
  const normalize = (text) => String(text || "").replace(/\s+/g, "").trim();
  const rect = control && control.getBoundingClientRect();
  const style = control && window.getComputedStyle(control);
  const visible = !!rect && rect.width > 0 && rect.height > 0 &&
    style.display !== "none" && style.visibility !== "hidden";
  // 输入框消失、搜索词清空、候选层关闭均不能单独作为成功证据，必须有已选名称。
  return {
    accepted: visible && !!label && !placeholder && !open &&
      !!normalize(selected) && normalize(selectedText) === normalize(selected),
    selectedText,
    placeholder,
    open,
    inputPresent: !!control && !!control.querySelector("input"),
  };
}

export async function clearDyLocation(page) {
  try {
    const control = await page.$("[data-mm-dy-location-control='1']");
    if (!control) throw new Error("未找到地点控件");
    const selected = await page.evaluate(() => {
      const node = document.querySelector("[data-mm-dy-location-control='1']");
      const label = node && node.querySelector(".semi-select-selection-text");
      return !!label && !label.classList.contains("semi-select-selection-placeholder");
    });
    if (selected) {
      await control.hover();
      const clear = await control.$(".semi-select-clear");
      if (!clear) throw new Error("未找到已选地点的清除按钮");
      await clear.click();
    }
    const input = await control.$("input, textarea, [contenteditable='true']");
    if (input) {
      await input.focus();
      const focused = await page.evaluate(() => {
        const node = document.querySelector("[data-mm-dy-location-control='1']");
        return !!node && node.contains(document.activeElement);
      });
      if (!focused) throw new Error("地点搜索框未获得焦点");
      const modifier = process.platform === "darwin" ? "Meta" : "Control";
      await page.keyboard.down(modifier);
      try {
        await page.keyboard.press("KeyA");
      } finally {
        await page.keyboard.up(modifier);
      }
      await page.keyboard.press("Backspace");
    }
    await page.keyboard.press("Escape");
    await page.evaluate(() => {
      const active = document.activeElement;
      if (active && typeof active.blur === "function") active.blur();
    });

    const deadline = Date.now() + 2_000;
    do {
      await page.waitForTimeout(200);
      const cleared = await page.evaluate(() => {
        // 外层 select 在搜索 input 被移除后仍存在，用它核验最终状态。
        const control = document.querySelector("[data-mm-dy-location-control='1']");
        const label = control && control.querySelector(".semi-select-selection-text");
        const input = control && control.querySelector("input, textarea, [contenteditable='true']");
        const value = input ? String(input.value == null ? input.textContent || "" : input.value).trim() : "";
        return !!control && !!label && !value &&
          label.classList.contains("semi-select-selection-placeholder") &&
          !control.classList.contains("semi-select-open");
      });
      if (cleared) return true;
    } while (Date.now() < deadline);
    throw new Error("搜索词或已选地点仍有残留");
  } catch (cause) {
    console.warn(`[dy] 无法确认地点已清空，将继续发布：${cause?.message || cause}`);
    await page.keyboard.press("Escape").catch(() => {});
    await page.evaluate(() => {
      const active = document.activeElement;
      if (active && typeof active.blur === "function") active.blur();
    }).catch(() => {});
    return false;
  }
}

export async function pickFirstDyLocation(page, keyword, { timeoutMs = 15_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastReason = "no-search-options";
  let optionFailure = "";
  while (Date.now() < deadline) {
    const first = await page.evaluate(findFirstDyLocationOption, keyword);
    if (!first.ok) {
      lastReason = first.reason;
      if (first.reason === "first-option-covered" || first.reason === "first-option-empty") {
        optionFailure = first.reason;
      }
      await page.waitForTimeout(300);
      continue;
    }
    // 只重试同一个候选，避免误选其他地点。
    try {
      await page.mouse.click(first.x, first.y);
      console.log("[dy] 已点击地理位置搜索结果第一条:", first.optionText);
      let state;
      for (const waitMs of [10_000, 5_000]) {
        if (waitMs === 5_000) {
          console.warn("[dy] 地点首次确认超时，重试一次:", first.selected);
          const retry = await page.evaluate(findFirstDyLocationOption, keyword);
          if (retry.ok && retry.selected === first.selected) await page.mouse.click(retry.x, retry.y);
        }
        const confirmDeadline = Date.now() + waitMs;
        do {
          await page.waitForTimeout(200);
          state = await page.evaluate(inspectDyLocationPick, { selected: first.selected });
          if (state.accepted) {
            console.log("[dy] 已确认地点控件显示首条地点:", state.selectedText);
            return { selected: true, label: first.selected };
          }
        } while (Date.now() < confirmDeadline);
      }
      const cleared = await clearDyLocation(page);
      console.warn(`[dy] 地点未确认，${cleared ? "已清空地点" : "无法确认地点已清空"}，继续发布：${first.selected}；${JSON.stringify(state)}`);
      return { selected: false, skipped: true, reason: "selection-unconfirmed", locationCleared: cleared };
    } catch (error) {
      error.dyLocationSelectionAttempted = true;
      throw error;
    }
  }
  if (lastReason === "no-search-options" && !optionFailure) {
    const cleared = await clearDyLocation(page);
    console.warn(`[dy] 地点搜索无结果，${cleared ? "已清空地点" : "无法确认地点已清空"}，继续发布：${keyword}`);
    return { selected: false, skipped: true, reason: "no-search-options", locationCleared: cleared };
  }
  throw new Error(`未找到抖音地点搜索结果：${keyword}（${optionFailure || lastReason}）`);
}
