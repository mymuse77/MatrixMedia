"use strict";

require("@babel/register")({ extensions: [".js"], ignore: [/node_modules/], plugins: ["@babel/plugin-transform-modules-commonjs"] });
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { clearDyLocation, getDyLocationSearch, inspectDyLocationPick, pickBestDyLocation, selectDyDomesticTab } = require("../src/main/services/upLoad/dyLocationPicker.js");

// 浏览器回调使用可控的 DOM 和时钟执行，覆盖选项顺序及点击后的真实状态转换。
class Element {
  constructor(tag, attrs = {}, text = "", top = 0, height = 30) {
    this.tagName = tag.toUpperCase();
    this.attrs = { ...attrs };
    this.text = text;
    this.children = [];
    this.parentElement = null;
    this.top = top;
    this.height = height;
    this.hidden = false;
  }
  get className() { return this.attrs.class || ""; }
  get classList() { return { contains: (name) => this.className.split(/\s+/).includes(name) }; }
  get textContent() { return this.text + this.children.map((child) => child.textContent).join(""); }
  getAttribute(name) { return this.attrs[name] ?? null; }
  setAttribute(name, value) { this.attrs[name] = value; }
  removeAttribute(name) { delete this.attrs[name]; }
  append(...children) { children.forEach((child) => { child.parentElement = this; this.children.push(child); }); }
  contains(node) { return node === this || this.children.some((child) => child.contains(node)); }
  matches(selector) {
    return selector.split(",").some((part) => {
      const value = part.trim();
      if (value.startsWith(".")) return this.classList.contains(value.slice(1));
      const attr = /^\[([\w-]+)(?:(\*=|=)'([^']*)')?\]$/.exec(value);
      if (attr) {
        const actual = this.getAttribute(attr[1]);
        return actual != null && (!attr[2] || (attr[2] === "=" ? actual === attr[3] : actual.includes(attr[3])));
      }
      return this.tagName === value.toUpperCase();
    });
  }
  closest(selector) {
    for (let node = this; node; node = node.parentElement) if (node.matches(selector)) return node;
    return null;
  }
  querySelectorAll(selector) {
    return this.children.flatMap((child) => [child, ...child.querySelectorAll("*")])
      .filter((node) => selector === "*" || node.matches(selector));
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  scrollIntoView() {}
  getBoundingClientRect() {
    let hidden = false;
    for (let node = this; node; node = node.parentElement) hidden ||= node.hidden;
    return { left: 100, right: 500, top: this.top, bottom: this.top + this.height, width: hidden ? 0 : 400, height: hidden ? 0 : this.height };
  }
}

function fixture(names = ["东风康明斯", "东风康明斯发动机有限公司"], data = { location: "东风康明斯" }) {
  const search = getDyLocationSearch(data);
  const { keyword } = search;
  const body = new Element("body");
  // 来自实际发布页：城市 item 与地点 listbox 是兄弟节点，搜索 input 位于 semi-select 内。
  const scope = new Element("div", { class: "anchor-item-UTleEn" }, "", 100, 430);
  const control = new Element("div", { class: "semi-select semi-select-open" }, "", 100, 32);
  const label = new Element("span", { class: "semi-select-selection-text semi-select-selection-placeholder" }, "输入地理位置", 100, 30);
  const input = new Element("input", { "data-mm-dy-location": "1", "aria-controls": "poi-results" }, "", 100);
  input.value = keyword;
  control.append(label, input);
  const popup = new Element("div", { class: "select-dropdown-v2-_MsMmv" }, "", 132, 300);
  const tabs = new Element("div", { class: "tab-_dqQ4l" }, "", 132, 26);
  const city = new Element("div", { class: "item-container-EH81ZP" }, "武汉", 132, 26);
  const domestic = new Element("div", { class: "item-container-EH81ZP" }, "国内", 132, 26);
  tabs.append(city, domestic);
  const list = new Element("div", { role: "listbox", id: "poi-results", class: "semi-select-option-list" }, "", 160, 260);
  const addOption = (name, i) => {
    const row = new Element("div", { class: "semi-select-option option-v2-_HHRPT", role: "option" }, "", 160 + i * 60, 54);
    row.append(new Element("div", { class: "name-QUhTI4" }, name, row.top + 4, 16), new Element("div", { class: "address-rO52tq" }, "湖北省襄阳市", row.top + 30, 16));
    list.append(row);
    return row;
  };
  const rows = names.map(addOption);
  popup.append(tabs, list);
  scope.append(control, popup);
  body.append(new Element("div", { class: "form-item" }, "关联热点", 135), scope);
  const document = {
    activeElement: null,
    querySelectorAll: (selector) => body.querySelectorAll(selector),
    querySelector: (selector) => body.querySelectorAll(selector)[0] || null,
    getElementById: (id) => body.querySelectorAll("*").find((node) => node.getAttribute("id") === id) || null,
    elementFromPoint: (x, y) => body.querySelectorAll("*").reverse().find((node) => {
      const rect = node.getBoundingClientRect();
      return rect.width && rect.height && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
    }) || null,
  };
  input.blur = () => { document.activeElement = null; };
  const state = { search, keyword, body, input, popup, rows, document, control, label, list, city, domestic, tabs, addOption, clicks: [], searches: 0, resets: 0 };
  state.accept = ({ keepInput = false, selected = state.clicks.at(-1) } = {}) => {
    popup.hidden = true;
    control.setAttribute("class", "semi-select");
    label.setAttribute("class", "semi-select-selection-text");
    label.text = selected;
    if (!keepInput && input.parentElement) {
      input.parentElement.children = input.parentElement.children.filter((child) => child !== input);
      input.parentElement = null;
    }
  };
  return state;
}

async function withPage(state, onClick, action) {
  const original = { document: global.document, window: global.window, now: Date.now };
  let now = 0;
  global.document = state.document;
  global.window = { getComputedStyle: (node) => ({ display: "block", visibility: "visible", cursor: node.cursor || "auto" }) };
  Date.now = () => now;
  const page = {
    $: async (selector) => {
      const element = state.document.querySelector(selector);
      if (!element) return null;
      const handle = { focus: async () => { if (!state.blockFocus) state.document.activeElement = element; } };
      if (element === state.control) {
        handle.hover = async () => {};
        handle.$ = async (innerSelector) => {
          if (innerSelector === ".semi-select-clear") {
            if (state.blockClearSelected) return null;
            return { click: async () => {
              state.clearClicks = (state.clearClicks || 0) + 1;
              state.label.setAttribute("class", "semi-select-selection-text semi-select-selection-placeholder");
              state.label.text = "输入地理位置";
            } };
          }
          const child = element.querySelector(innerSelector);
          return child ? { focus: async () => { if (!state.blockFocus) state.document.activeElement = child; } } : null;
        };
      }
      return handle;
    },
    evaluate: async (callback, args) => vm.runInNewContext(`(${callback.toString()})`, {
      document: state.document,
      window: global.window,
    })(args),
    waitForTimeout: async (ms) => { now += ms; state.onWait?.(now); },
    keyboard: {
      down: async () => {},
      up: async () => {},
      press: async (key) => {
        if (key === "KeyA") state.searchSelected = state.document.activeElement === state.input;
        if (key === "Backspace" && state.searchSelected && !state.blockClear) state.input.value = "";
        if (key === "Escape") {
          state.popup.hidden = true;
          state.control.setAttribute("class", "semi-select");
        }
      },
    },
    mouse: { click: async (x, y) => {
      const hit = state.document.elementFromPoint(x, y);
      const option = hit?.closest("[role='option']");
      state.lastClickedOption = option;
      state.clicks.push(option?.querySelector("[class*='name-']")?.textContent || hit?.textContent);
      if (option) onClick();
      else if (hit === state.domestic) state.onDomesticClick?.();
    } },
  };
  try { await action(page); }
  finally { global.document = original.document; global.window = original.window; Date.now = original.now; }
}

function loadRetry(page, state, selectOverride) {
  const source = fs.readFileSync(path.join(__dirname, "../src/main/services/upLoad/dy.js"), "utf8").replace(/\r\n/g, "\n");
  const start = source.indexOf("async function selectDyLocationWithRetry(");
  const end = source.indexOf("\nexport default", start);
  assert.ok(start >= 0 && end > start);
  return vm.runInNewContext(`(${source.slice(start, end).trim()})`, {
    DY_LOCATION_ATTEMPTS: 3,
    DY_LOCATION_PICK_TIMEOUT_MS: 500,
    selectDyLocation: selectOverride || (async () => { state.searches += 1; return pickBestDyLocation(page, state.search, { timeoutMs: 1_500 }); }),
    resetDyLocationAttempt: async () => { state.resets += 1; },
    throwIfPublishCanceled() {},
    console,
  });
}

async function main() {
  const tests = [
    ["优先使用市级区域，未识别到市时回退省级区域", async () => {
      assert.deepStrictEqual(getDyLocationSearch({ data: {
        location: "古隆中",
        region: "湖北省襄阳市襄城区",
        fullAddress: "湖北省襄阳市襄城区 303省道隆中路461-1号",
      } }), { keyword: "襄阳市 古隆中", locationName: "古隆中", searchRegion: "襄阳市", useDomesticTab: true });
      assert.deepStrictEqual(getDyLocationSearch({ data: {
        location: "青秀山",
        region: "广西壮族自治区南宁市青秀区",
      } }), { keyword: "南宁市 青秀山", locationName: "青秀山", searchRegion: "南宁市", useDomesticTab: true });
      assert.deepStrictEqual(getDyLocationSearch({ data: {
        location: "海花岛",
        region: "海南省直辖县级行政区划",
      } }), { keyword: "海南省 海花岛", locationName: "海花岛", searchRegion: "海南省", useDomesticTab: true });
      assert.deepStrictEqual(getDyLocationSearch({ data: {
        location: "测试地点",
        region: "未知行政区域",
      } }), { keyword: "未知行政区域 测试地点", locationName: "测试地点", searchRegion: "未知行政区域", useDomesticTab: true });
      assert.deepStrictEqual(getDyLocationSearch({ data: {
        location: "古隆中",
        fullAddress: "湖北省襄阳市襄城区 303省道隆中路461-1号",
      } }), { keyword: "古隆中", locationName: "古隆中", searchRegion: "", useDomesticTab: false });
    }],
    ["切到国内后等待列表刷新和稳定，再选最相似的地点", async () => {
      const state = fixture(["古隆中"], { location: "古隆中", region: "湖北省襄阳市襄城区" });
      state.rows[0].querySelector("[class*='address-']").text = "湖北省襄阳市旧候选";
      let clickedTab = false;
      state.onDomesticClick = () => { clickedTab = true; };
      state.onWait = (now) => {
        if (clickedTab && now >= 3_300 && state.list.children[0] === state.rows[0]) {
          state.list.children = [];
          state.addOption("古隆中停车场", 0);
          state.addOption("古隆中", 1);
        }
      };
      await withPage(state, () => {
        assert.ok(Date.now() >= 3_900, "国内列表刷新后应留出稳定时间");
        state.accept();
      }, async (page) => {
        await selectDyDomesticTab(page, state.keyword, { timeoutMs: 500 });
        assert.ok(Date.now() >= 3_000, "切到国内后至少等待三秒");
        const result = await pickBestDyLocation(page, state.search);
        assert.strictEqual(result.label, "古隆中");
        assert.deepStrictEqual(state.clicks, ["国内", "古隆中"]);
      });
    }],
    ["没有国内选项时等待列表就绪，再按名称和区域选地点", async () => {
      const state = fixture(["古隆中", "古隆中"], { location: "古隆中", region: "湖北省襄阳市襄城区" });
      state.tabs.hidden = true;
      state.list.setAttribute("aria-busy", "true");
      state.rows[0].querySelector("[class*='address-']").text = "湖北省武汉市洪山区";
      state.onWait = (now) => {
        if (now >= 900) state.list.removeAttribute("aria-busy");
      };
      await withPage(state, () => {
        assert.strictEqual(state.lastClickedOption, state.rows[1]);
        state.accept();
      }, async (page) => {
        await selectDyDomesticTab(page, state.keyword);
        assert.ok(Date.now() >= 3_900, "应等待地点列表加载，并留出国内选项出现的时间");
        assert.strictEqual((await pickBestDyLocation(page, state.search)).selected, true);
        assert.deepStrictEqual(state.clicks, ["古隆中"]);
      });
    }],
    ["国内选项延迟出现时仍优先切换", async () => {
      const state = fixture();
      state.tabs.hidden = true;
      state.onWait = (now) => { if (now >= 1_500) state.tabs.hidden = false; };
      await withPage(state, () => {}, async (page) => {
        await selectDyDomesticTab(page, state.keyword);
        assert.deepStrictEqual(state.clicks, ["国内"]);
      });
    }],
    ["国内选项和结果列表都没有出现时保留错误", async () => {
      const state = fixture();
      state.tabs.children = [state.city];
      state.list.hidden = true;
      await withPage(state, () => { throw new Error("不能点击地点"); }, async (page) => {
        await assert.rejects(selectDyDomesticTab(page, state.keyword, { timeoutMs: 500 }), /domestic-tab-missing/);
        assert.deepStrictEqual(state.clicks, []);
      });
    }],
    ["完全匹配的地点名称优先于排在前面的近似名称", async () => {
      const state = fixture(["东风康明斯发动机公司", "东风康明斯发动机有限公司"], { location: "东风康明斯发动机有限公司" });
      await withPage(state, () => { state.accept(); }, async (page) => {
        const picked = await pickBestDyLocation(page, state.search);
        assert.strictEqual(picked.label, state.search.locationName);
        assert.deepStrictEqual(state.clicks, [state.search.locationName]);
      });
    }],
    ["没有完全匹配时选择相似度最高的地点名称", async () => {
      const state = fixture(["康明", "东风康明斯发动机公司"], { location: "东风康明斯发动机有限公司" });
      await withPage(state, () => { state.accept(); }, async (page) => {
        assert.strictEqual((await pickBestDyLocation(page, state.search)).label, "东风康明斯发动机公司");
      });
    }],
    ["同名候选优先选搜索城市里的地址", async () => {
      const state = fixture(["古隆中", "古隆中"], { region: "湖北省襄阳市襄城区", location: "古隆中" });
      state.rows[0].querySelector("[class*='address-']").text = "湖北省武汉市洪山区";
      await withPage(state, () => {
        assert.strictEqual(state.lastClickedOption, state.rows[1]);
        state.accept();
      }, async (page) => {
        assert.strictEqual((await pickBestDyLocation(page, state.search)).selected, true);
      });
    }],
    ["相似度太低、同名异地或多个同名地址无法区分时清空并跳过", async () => {
      for (const [names, addresses] of [
        [["游客中心地面停车场"], ["湖北省襄阳市"]],
        [["古隆中"], ["湖北省武汉市洪山区"]],
        [["古隆中", "古隆中"], ["湖北省襄阳市隆中路", "湖北省襄阳市东街"]],
      ]) {
        const state = fixture(names, { region: "湖北省襄阳市襄城区", location: "古隆中" });
        state.rows.forEach((row, index) => { row.querySelector("[class*='address-']").text = addresses[index]; });
        await withPage(state, () => { throw new Error("不能点击不可靠的地点"); }, async (page) => {
          const result = await pickBestDyLocation(page, state.search, { timeoutMs: 1_500 });
          assert.strictEqual(result.reason, "no-reliable-match");
          assert.strictEqual(result.locationCleared, true);
          assert.deepStrictEqual(state.clicks, []);
        });
      }
    }],
    ["城市item即便带option角色，也不能越过地点listbox被点选", async () => {
      const state = fixture();
      state.city.setAttribute("role", "option");
      await withPage(state, () => { state.accept(); }, async (page) => {
        assert.strictEqual((await pickBestDyLocation(page, state.search)).label, "东风康明斯");
        assert.deepStrictEqual(state.clicks, ["东风康明斯"]);
      });
    }],
    ["候选层关闭但仍是占位符时清空地点并跳过", async () => {
      const state = fixture();
      await withPage(state, () => {
        state.popup.hidden = true;
        state.control.setAttribute("class", "semi-select");
        state.input.removeAttribute("data-mm-dy-location");
      }, async (page) => {
        const result = await loadRetry(page, state)(page, { data: { address: state.keyword } });
        assert.strictEqual(result.reason, "selection-unconfirmed");
        assert.strictEqual(state.input.value, "");
        assert.strictEqual(state.clicks.length, 1);
      });
    }],
    ["显示的已选名称与匹配的候选不符时清除后跳过", async () => {
      const state = fixture();
      await withPage(state, () => { state.accept({ selected: "其它地址" }); }, async (page) => {
        const result = await loadRetry(page, state)(page, { data: { address: state.keyword } });
        assert.strictEqual(result.reason, "selection-unconfirmed");
        assert.strictEqual(state.clearClicks, 1);
        assert.strictEqual(state.clicks.length, 1);
      });
    }],
    ["候选层向上展开时仍能选中匹配的地点", async () => {
      const state = fixture();
      state.input.top = 450;
      await withPage(state, () => { state.accept(); }, async (page) => {
        assert.strictEqual((await pickBestDyLocation(page, state.search)).label, "东风康明斯");
      });
    }],
    ["点选后旧输入框消失仍首轮成功，不重新搜索三次", async () => {
      const state = fixture();
      await withPage(state, () => { state.accept(); state.input.removeAttribute("data-mm-dy-location"); }, async (page) => {
        const result = await loadRetry(page, state)(page, {});
        assert.strictEqual(result.selected, true);
        assert.strictEqual(state.searches, 1);
        assert.strictEqual(state.resets, 0);
        assert.strictEqual(state.clicks.length, 1);
      });
    }],
    ["地点选中后保留搜索文字也能确认，不要求输入框清空", async () => {
      const state = fixture();
      await withPage(state, () => { state.accept({ keepInput: true }); }, async (page) => {
        assert.strictEqual((await pickBestDyLocation(page, state.search)).selected, true);
        assert.strictEqual(state.input.value, state.keyword);
      });
    }],
    ["候选层延迟关闭时最多等待10秒确认，不重复点击", async () => {
      const state = fixture();
      state.onWait = (now) => { if (now >= 9_800) state.accept(); };
      await withPage(state, () => {}, async (page) => {
        assert.strictEqual((await loadRetry(page, state)(page, {})).selected, true);
        assert.strictEqual(state.searches, 1);
        assert.strictEqual(state.clicks.length, 1);
      });
    }],
    ["等待异步搜索数据出现和稳定，加载期间不点城市筛选", async () => {
      const state = fixture([], { location: "首条搜索数据" });
      let loaded = false;
      state.onWait = (now) => {
        if (!loaded && now >= 600) {
          loaded = true;
          state.addOption("首条搜索数据", 0);
        }
      };
      await withPage(state, () => { state.accept(); }, async (page) => {
        assert.strictEqual((await pickBestDyLocation(page, state.search)).label, "首条搜索数据");
        assert.deepStrictEqual(state.clicks, ["首条搜索数据"]);
      });
    }],
    ["首次10秒未确认时再点击同一选项，第二次5秒内成功", async () => {
      const state = fixture();
      state.onWait = (now) => { if (now >= 14_800) state.accept(); };
      await withPage(state, () => {}, async (page) => {
        const result = await loadRetry(page, state)(page, { data: { address: state.keyword } });
        assert.strictEqual(result.selected, true);
        assert.deepStrictEqual(state.clicks, ["东风康明斯", "东风康明斯"]);
        assert.strictEqual(state.searches, 1);
      });
    }],
    ["两次等待后仍未确认时清空地址并继续发布", async () => {
      const state = fixture();
      let waited = 0;
      state.onWait = (now) => { waited = now; };
      await withPage(state, () => {}, async (page) => {
        const result = await loadRetry(page, state)(page, { data: { address: state.keyword } });
        assert.strictEqual(result.reason, "selection-unconfirmed");
        assert.strictEqual(waited, 15_800);
        assert.strictEqual(state.searches, 1);
        assert.strictEqual(state.resets, 0);
        assert.strictEqual(state.clicks.length, 2);
        assert.strictEqual(state.input.value, "");
      });
    }],
    ["重试时目标候选变化，不点击其他地点", async () => {
      const state = fixture();
      state.onWait = (now) => { if (now === 10_000) state.rows[0].querySelector("[class*='name-']").text = "变更后的地点"; };
      await withPage(state, () => {}, async (page) => {
        const result = await pickBestDyLocation(page, state.search);
        assert.strictEqual(result.reason, "selection-unconfirmed");
        assert.deepStrictEqual(state.clicks, ["东风康明斯"]);
        assert.strictEqual(state.input.value, "");
      });
    }],
    ["未确认地点无法清空时记录状态并继续发布", async () => {
      const state = fixture();
      state.blockClearSelected = true;
      await withPage(state, () => { state.accept({ selected: "其它地址" }); }, async (page) => {
        const result = await pickBestDyLocation(page, state.search);
        assert.strictEqual(result.skipped, true);
        assert.strictEqual(result.locationCleared, false);
        assert.strictEqual(state.clicks.length, 1);
      });
    }],
    ["没有填写地址时正常跳过，不影响普通发布", async () => {
      const state = fixture();
      await withPage(state, () => {}, async (page) => {
        const source = fs.readFileSync(path.join(__dirname, "../src/main/services/upLoad/dy.js"), "utf8").replace(/\r\n/g, "\n");
        const start = source.indexOf("async function selectDyLocation(");
        const end = source.indexOf("\nasync function setDyPlatformSchedule", start);
        const select = vm.runInNewContext(`(${source.slice(start, end).trim()})`, { DY_LOCATION_PICK_TIMEOUT_MS: 500, getDyLocationSearch, console });
        const result = await loadRetry(page, state, select)(page, {});
        assert.strictEqual(result.selected, false);
        assert.strictEqual(result.skipped, true);
        assert.strictEqual(state.searches, 0);
        assert.strictEqual(state.clicks.length, 0);
      });
    }],
    ["等待后仍没有搜索结果时清空搜索词并跳过地点，不中断发布", async () => {
      const state = fixture([]);
      await withPage(state, () => { throw new Error("没有结果时不能点击"); }, async (page) => {
        const result = await loadRetry(page, state)(page, { data: { address: state.keyword } });
        assert.strictEqual(result.selected, false);
        assert.strictEqual(result.skipped, true);
        assert.strictEqual(result.reason, "no-search-options");
        assert.strictEqual(state.input.value, "");
        assert.strictEqual(state.control.classList.contains("semi-select-open"), false);
        assert.strictEqual(state.label.classList.contains("semi-select-selection-placeholder"), true);
        assert.strictEqual(state.searches, 1);
        assert.strictEqual(state.resets, 0);
        assert.strictEqual(state.clicks.length, 0);
      });
    }],
    ["搜索框丢失属于控件异常，不能按无搜索结果跳过", async () => {
      const state = fixture([]);
      state.input.removeAttribute("data-mm-dy-location");
      await withPage(state, () => { throw new Error("不能点击"); }, async (page) => {
        await assert.rejects(loadRetry(page, state)(page, {}),
          error => error.nonRetryable === true && /search-input-missing/.test(error.message));
        assert.strictEqual(state.searches, 3);
        assert.strictEqual(state.input.value, state.keyword);
      });
    }],
    ["无结果但搜索词清空失败时不重新搜索，继续发布", async () => {
      const state = fixture([]);
      state.blockClear = true;
      await withPage(state, () => { throw new Error("不能点击"); }, async (page) => {
        const result = await loadRetry(page, state)(page, {});
        assert.strictEqual(result.skipped, true);
        assert.strictEqual(result.locationCleared, false);
        assert.strictEqual(state.input.value, state.keyword);
        assert.strictEqual(state.searches, 1);
        assert.strictEqual(state.resets, 0);
      });
    }],
    ["搜索框未获得焦点时不删除其它表单内容并继续发布", async () => {
      const state = fixture([]);
      state.blockFocus = true;
      await withPage(state, () => { throw new Error("不能点击"); }, async (page) => {
        const result = await loadRetry(page, state)(page, {});
        assert.strictEqual(result.skipped, true);
        assert.strictEqual(result.locationCleared, false);
        assert.strictEqual(state.input.value, state.keyword);
        assert.strictEqual(state.searchSelected, undefined);
      });
    }],
    ["已选地点未清除时保留未确认标记并继续发布", async () => {
      const state = fixture([]);
      state.label.setAttribute("class", "semi-select-selection-text");
      state.label.text = "旧地点";
      state.blockClearSelected = true;
      await withPage(state, () => { throw new Error("不能点击"); }, async (page) => {
        const result = await loadRetry(page, state)(page, {});
        assert.strictEqual(result.skipped, true);
        assert.strictEqual(result.locationCleared, false);
        assert.strictEqual(state.searches, 1);
      });
    }],
    ["地点控件缺失时记录清理未确认，不抛出异常", async () => {
      const state = fixture();
      await withPage(state, () => {}, async (page) => {
        assert.strictEqual(await clearDyLocation(page), false);
      });
    }],
    ["匹配的候选被遮挡时不选择其他地点", async () => {
      const state = fixture();
      state.document.elementFromPoint = () => new Element("div", { class: "overlay" });
      await withPage(state, () => {}, async (page) => {
        await assert.rejects(pickBestDyLocation(page, state.search, { timeoutMs: 1_500 }), /matched-option-covered/);
        assert.strictEqual(state.clicks.length, 0);
      });
    }],
    ["结果曾被遮挡后消失时仍报错，不能按无搜索结果放行", async () => {
      const state = fixture();
      state.document.elementFromPoint = () => new Element("div", { class: "overlay" });
      state.onWait = (now) => { if (now >= 900) state.list.children = []; };
      await withPage(state, () => { throw new Error("不能点击"); }, async (page) => {
        await assert.rejects(pickBestDyLocation(page, state.search, { timeoutMs: 1_500 }), /matched-option-covered/);
        assert.strictEqual(state.input.value, state.keyword);
      });
    }],
  ];
  for (const [name, action] of tests) { await action(); console.log(`PASS ${name}`); }
  console.log(`test-dy-location-picker passed (${tests.length} cases)`);
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
