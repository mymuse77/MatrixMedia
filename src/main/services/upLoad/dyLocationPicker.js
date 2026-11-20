const MIN_NAME_SIMILARITY = 0.7;
const RESULTS_POLL_MS = 300;
const RESULTS_STABLE_MS = 600;
const DOMESTIC_TAB_WAIT_MS = 3_000;

function getRegionParts(region) {
  const provinceRegion = region.match(/^[\u4e00-\u9fff]+?(?:省|自治区|特别行政区)/)?.[0];
  const cityRegion = region.slice(provinceRegion?.length || 0).trimStart()
    .match(/^[\u4e00-\u9fff]+?(?:市|自治州|地区|盟)/)?.[0];
  return { cityRegion, provinceRegion };
}

export function getDyLocationSearch(data = {}) {
  const locationData = data?.data || data;
  const region = String(locationData?.region || "").trim();
  const { cityRegion, provinceRegion } = getRegionParts(region);
  const searchRegion = cityRegion || provinceRegion || region;
  const locationName = String(locationData?.location || locationData?.address || "").trim();
  return {
    keyword: [searchRegion, locationName].filter(Boolean).join(" "),
    locationName,
    searchRegion,
    useDomesticTab: Boolean(region),
  };
}

// 浏览器回调必须自包含。城市页签不在地点 listbox 内。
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
  if (!tab) {
    const list = [...control.parentElement.querySelectorAll("[role='listbox']")].find(visible);
    return {
      ok: false,
      reason: "domestic-tab-missing",
      resultsReady: !!list && list.getAttribute("aria-busy") !== "true",
    };
  }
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
  let resultsReadySince = null;
  while (Date.now() < deadline) {
    const tab = await page.evaluate(findDyDomesticTab, keyword);
    if (tab.ok) {
      await page.mouse.click(tab.x, tab.y);
      await page.waitForTimeout(DOMESTIC_TAB_WAIT_MS);
      return;
    }
    reason = tab.reason;
    if (tab.resultsReady) {
      resultsReadySince ??= Date.now();
      if (Date.now() - resultsReadySince >= DOMESTIC_TAB_WAIT_MS) return;
    } else {
      resultsReadySince = null;
    }
    await page.waitForTimeout(RESULTS_POLL_MS);
  }
  throw new Error(`未找到抖音地点的国内选项：${reason}`);
}

function inspectDyLocationOptions({ keyword, target, expectedOptions }) {
  const input = document.querySelector("[data-mm-dy-location='1']");
  if (!input) return { ok: false, reason: "search-input-missing" };
  const value = String(input.value == null ? input.textContent || "" : input.value).trim();
  if (value !== String(keyword).trim()) return { ok: false, reason: "search-value-not-ready" };
  const control = input.closest(".semi-select");
  if (!control?.parentElement) return { ok: false, reason: "location-control-missing" };
  control.setAttribute("data-mm-dy-location-control", "1");
  const visible = (node) => {
    const style = window.getComputedStyle(node);
    const rect = node.getBoundingClientRect();
    return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
  };
  // 实际页面把城市 tab 和结果 listbox 放在同一个浮层内，只能从 listbox 取 option。
  const list = [...control.parentElement.querySelectorAll("[role='listbox']")].find(visible);
  if (!list) return { ok: false, reason: "location-listbox-missing" };
  if (list.getAttribute("aria-busy") === "true") return { ok: false, reason: "options-loading" };
  const options = [...list.querySelectorAll("[role='option']")]
    .filter((node) => visible(node) && node.getAttribute("aria-disabled") !== "true")
    .map((node) => {
      const address = node.querySelector("[class*='address-']")?.textContent?.trim() || "";
      const name = node.querySelector("[class*='name-']")?.textContent?.trim() ||
        (address ? "" : node.textContent?.trim() || "");
      return { node, name, address };
    })
    .filter(({ name }) => name);
  const visibleOptions = options.map(({ name, address }) => ({ name, address }));
  if (!target) return { ok: true, options: visibleOptions };
  if (expectedOptions && JSON.stringify(visibleOptions) !== expectedOptions) {
    return { ok: false, reason: "matched-option-changed" };
  }

  const option = options.find(({ name, address }) => name === target.name && address === target.address);
  if (!option) return { ok: false, reason: "matched-option-changed" };
  option.node.scrollIntoView({ block: "nearest", inline: "nearest" });
  const rect = option.node.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  const hit = document.elementFromPoint(x, y);
  if (!hit || !option.node.contains(hit)) return { ok: false, reason: "matched-option-covered" };
  return { ok: true, x, y };
}

function normalizeName(name) {
  return name.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu, "");
}

function nameSimilarity(left, right) {
  if (left === right) return 1;
  const distances = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 1; i <= left.length; i += 1) {
    let diagonal = distances[0];
    distances[0] = i;
    for (let j = 1; j <= right.length; j += 1) {
      const previous = distances[j];
      distances[j] = Math.min(previous + 1, distances[j - 1] + 1, diagonal + Number(left[i - 1] !== right[j - 1]));
      diagonal = previous;
    }
  }
  return 1 - distances[right.length] / Math.max(left.length, right.length);
}

function rankDyLocationOptions(options, locationName, searchRegion) {
  const expectedName = normalizeName(locationName);
  const regionParts = getRegionParts(searchRegion);
  const ranked = options.flatMap((option) => {
    const name = normalizeName(option.name);
    const score = expectedName && name ? nameSimilarity(expectedName, name) : 0;
    if (score < MIN_NAME_SIMILARITY) return [];

    const addressRegion = getRegionParts(option.address);
    const matchedRegion = Boolean(searchRegion && option.address.includes(searchRegion));
    const conflictingRegion = (regionParts.cityRegion && addressRegion.cityRegion && regionParts.cityRegion !== addressRegion.cityRegion) ||
      (regionParts.provinceRegion && addressRegion.provinceRegion && regionParts.provinceRegion !== addressRegion.provinceRegion);
    return !matchedRegion && conflictingRegion ? [] : [{ ...option, score, matchedRegion }];
  }).sort((left, right) => right.score - left.score || Number(right.matchedRegion) - Number(left.matchedRegion));

  const [best] = ranked;
  const ambiguous = best && ranked.some((option) =>
    option.score === best.score && option.matchedRegion === best.matchedRegion &&
    (option.name !== best.name || option.address !== best.address),
  );
  return ambiguous ? null : best;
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

export async function pickBestDyLocation(page, { keyword, locationName, searchRegion }, { timeoutMs = 15_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastReason = "no-search-options";
  let optionFailure = "";
  let previousOptions = "";
  let stableSince = Date.now();
  while (Date.now() < deadline) {
    const snapshot = await page.evaluate(inspectDyLocationOptions, { keyword });
    if (!snapshot.ok) {
      previousOptions = "";
      lastReason = snapshot.reason;
      await page.waitForTimeout(RESULTS_POLL_MS);
      continue;
    }

    const signature = JSON.stringify(snapshot.options);
    if (signature !== previousOptions) {
      previousOptions = signature;
      stableSince = Date.now();
    }
    const best = rankDyLocationOptions(snapshot.options, locationName, searchRegion || "");
    lastReason = snapshot.options.length === 0 ? "no-search-options" : "no-reliable-match";
    if (!best || Date.now() - stableSince < RESULTS_STABLE_MS) {
      await page.waitForTimeout(RESULTS_POLL_MS);
      continue;
    }

    const match = await page.evaluate(inspectDyLocationOptions, { keyword, target: best, expectedOptions: signature });
    if (!match.ok) {
      optionFailure = match.reason;
      if (match.reason === "matched-option-changed") previousOptions = "";
      await page.waitForTimeout(RESULTS_POLL_MS);
      continue;
    }
    // 只重试同一个候选，避免误选其他地点。
    try {
      await page.mouse.click(match.x, match.y);
      console.log("[dy] 已点击最匹配的地点:", best.name, best.address, best.score.toFixed(2));
      let state;
      for (const waitMs of [10_000, 5_000]) {
        if (waitMs === 5_000) {
          console.warn("[dy] 地点首次确认超时，重试一次:", best.name);
          const retry = await page.evaluate(inspectDyLocationOptions, { keyword, target: best });
          if (retry.ok) await page.mouse.click(retry.x, retry.y);
        }
        const confirmDeadline = Date.now() + waitMs;
        do {
          await page.waitForTimeout(200);
          state = await page.evaluate(inspectDyLocationPick, { selected: best.name });
          if (state.accepted) {
            console.log("[dy] 已确认选中地点:", state.selectedText);
            return { selected: true, label: best.name };
          }
        } while (Date.now() < confirmDeadline);
      }
      const cleared = await clearDyLocation(page);
      console.warn(`[dy] 地点未确认，${cleared ? "已清空地点" : "无法确认地点已清空"}，继续发布：${best.name}；${JSON.stringify(state)}`);
      return { selected: false, skipped: true, reason: "selection-unconfirmed", locationCleared: cleared };
    } catch (error) {
      error.dyLocationSelectionAttempted = true;
      throw error;
    }
  }
  if (["no-search-options", "no-reliable-match"].includes(lastReason) && !optionFailure) {
    const cleared = await clearDyLocation(page);
    console.warn("[dy] 没有可确认的地点候选:", keyword, lastReason, { locationCleared: cleared });
    return { selected: false, skipped: true, reason: lastReason, locationCleared: cleared };
  }
  throw new Error(`未找到抖音地点搜索结果：${keyword}（${optionFailure || lastReason}）`);
}
