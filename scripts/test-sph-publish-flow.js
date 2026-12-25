"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const { build } = require("esbuild");

const root = path.join(__dirname, "..");
const outfile = path.join(root, "test/.cache/sphPublishFlow.cjs");
const CREATE_URL = "https://channels.weixin.qq.com/platform/post/create";
const LIST_URL = "https://channels.weixin.qq.com/platform/post/list";
const POST_CREATE =
  "https://channels.weixin.qq.com/micro/content/cgi-bin/mmfinderassistant-bin/post/post_create";

/** 按页面函数名返回结果，只模拟浏览器，发布流程使用真实代码。 */
function createPage({ onClick, uploadFailure = "", link = "ok", location = "ok" } = {}) {
  const page = new EventEmitter();
  const state = { url: CREATE_URL, clicks: [], polls: 0, locationActions: [] };
  const button = (text) => ({
    evaluate: async () => text,
    click: async () => {
      state.clicks.push(text);
      await onClick?.(page, state);
    },
  });
  const input = { click: async () => {}, uploadFile: async () => {}, evaluate: async () => {} };
  Object.assign(page, {
    state,
    isClosed: () => false,
    waitForTimeout: () => new Promise((resolve) => setTimeout(resolve, 1)),
    waitForSelector: async (selector) => {
      if (selector.includes("declare-original")) throw new Error("无原创入口");
      return input;
    },
    keyboard: { type: async () => {} },
    mouse: { click: async () => {} },
    screenshot: async () => {},
    $: async () => null,
    $$: async () => [button("保存草稿"), button("发表")],
    evaluate: async (fn, arg) => {
      const name = fn.name;
      if (arg?.action) {
        state.locationActions.push(arg.action);
        if (location === "missing" && arg.action === "hasCandidate") return { ok: false };
        if (location === "missing" && arg.action === "isClosed") {
          return { ok: state.locationActions.at(-2) === "reset" };
        }
        return { ok: true, label: arg.target };
      }
      if (name === "inspectSphUploadPage") {
        return { ready: !uploadFailure, progress: [], failure: uploadFailure };
      }
      if (name === "inspectSphPublishButtonState") {
        return {
          found: true, ready: true, disabled: false, loading: false, validationMessages: [],
          button: { text: "发表", cls: "weui-desktop-btn" },
        };
      }
      if (name === "inspectSphPublishButtonHitTest") {
        return { unobstructed: true, blocker: null, clickPoint: { x: 1, y: 1 } };
      }
      if (String(fn).includes("iframeUrls")) {
        state.polls += 1;
        return {
          url: state.url, iframeUrls: [], messages: state.messages || [], dialogs: [],
          validationMessages: [], button: { exists: true, loading: false, disabled: false },
        };
      }
      if (link === "missing") return { ok: false, reason: "product_entry_not_found" };
      return { ok: true };
    },
  });
  return page;
}

function respondCreate(page, body) {
  const request = {
    method: () => "POST",
    resourceType: () => "xhr",
    url: () => POST_CREATE,
    failure: () => ({ errorText: "net::ERR_ABORTED" }),
  };
  page.emit("request", request);
  page.emit("response", { request: () => request, status: () => 200, json: async () => body });
  return request;
}

async function main() {
  fs.mkdirSync(path.dirname(outfile), { recursive: true });
  const logs = fs.mkdtempSync(path.join(os.tmpdir(), "mm-sph-flow-"));
  global.__sphFlowLogs = logs;
  await build({
    entryPoints: [path.join(root, "src/main/services/upLoad/sph.js")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    plugins: [{
      name: "electron-stub",
      setup(builder) {
        builder.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "stub" }));
        builder.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: "exports.app={getPath:()=>global.__sphFlowLogs};",
          loader: "js",
        }));
      },
    }],
  });
  const publish = require(outfile).default;

  async function run(page, extra = {}) {
    const replies = [];
    const stages = [];
    let submitted = false;
    await publish(
      page,
      { pt: "视频号", phone: "test", filePath: "a.mp4", data: { bt1: "标题", bq: "" },
        closeWindowAfterPublish: false, publishTimeoutMs: 400, ...extra },
      null,
      { reply: (channel, payload) => replies.push({ channel, payload }) },
      null,
      { setStage: (value) => stages.push(value), markSubmitted: () => { submitted = true; } },
    );
    return { done: replies.filter((item) => item.channel === "puppeteerFile-done"), stages, submitted };
  }

  const nativeLog = console.log;
  const nativeInfo = console.info;
  const nativeWarn = console.warn;
  const nativeError = console.error;
  console.log = console.info = console.warn = console.error = () => {};
  try {
    // 1. 发表成功：接口接受后页面跳转导致请求中断，仍为成功
    const okPage = createPage({
      onClick: async (page, state) => {
        const request = respondCreate(page, { errCode: 0, errMsg: "ok" });
        await new Promise((resolve) => setImmediate(resolve));
        page.emit("requestfailed", request);
        state.url = LIST_URL;
      },
    });
    const ok = await run(okPage);
    assert.deepStrictEqual(okPage.state.clicks, ["发表"]);
    assert.strictEqual(ok.done.length, 1);
    assert.strictEqual(ok.done[0].payload.status, true);
    assert.strictEqual(ok.done[0].payload.publishConfirmed, true);
    assert.strictEqual(ok.done[0].payload.publishToDraft, undefined);

    // 2. 商品链接失败：不发表、不转草稿，按可重试失败上报
    const linkPage = createPage({ link: "missing" });
    const linkFailed = await run(linkPage, {
      publishOptions: { link: { enabled: true, type: "product", value: "10000591263144" } },
    });
    assert.deepStrictEqual(linkPage.state.clicks, [], "链接失败不得点击任何提交按钮");
    assert.strictEqual(linkFailed.submitted, false);
    assert.strictEqual(linkFailed.done.length, 1);
    assert.strictEqual(linkFailed.done[0].payload.status, false);
    assert.strictEqual(linkFailed.done[0].payload.nonRetryable, false, "未提交前失败应允许重试");
    assert.strictEqual(linkFailed.done[0].payload.confirmationUnknown, false);
    assert.match(linkFailed.done[0].payload.message, /链接添加失败，视频尚未发表/);

    // 2.1 位置失败：收起面板后不带位置发表，并在结果中说明
    const publishOk = async (page, state) => {
      respondCreate(page, { errCode: 0, errMsg: "ok" });
      state.url = LIST_URL;
    };
    const locationPage = createPage({ location: "missing", onClick: publishOk });
    const withAddress = { data: { bt1: "标题", bq: "", address: "上海市" } };
    const locationFailed = await run(locationPage, withAddress);
    assert.strictEqual(locationPage.state.locationActions.filter((a) => a === "reset").length >= 1, true);
    assert.deepStrictEqual(locationPage.state.clicks, ["发表"]);
    assert.strictEqual(locationFailed.done.length, 1);
    assert.strictEqual(locationFailed.done[0].payload.status, true);
    assert.strictEqual(locationFailed.done[0].payload.locationSkipped, true);
    assert.match(locationFailed.done[0].payload.message, /位置「上海市」添加失败，本次未带位置/);

    // 2.2 位置正常时结果不受影响
    const locationOk = await run(createPage({ onClick: publishOk }), withAddress);
    assert.strictEqual(locationOk.done[0].payload.message, "发布成功");
    assert.strictEqual(locationOk.done[0].payload.locationSkipped, undefined);

    // 3. 上传失败：尽快失败并允许重试
    const uploadPage = createPage({ uploadFailure: "上传失败" });
    const uploadFailed = await run(uploadPage);
    assert.deepStrictEqual(uploadPage.state.clicks, []);
    assert.strictEqual(uploadFailed.done[0].payload.nonRetryable, false);

    // 4. 平台明确拒绝：待核验且不自动重发
    const rejectPage = createPage({
      onClick: async (page) => respondCreate(page, { errCode: 300001, errMsg: "内容不符合规范" }),
    });
    const rejected = await run(rejectPage);
    assert.deepStrictEqual(rejectPage.state.clicks, ["发表"]);
    assert.strictEqual(rejected.done[0].payload.confirmationUnknown, true);
    assert.strictEqual(rejected.done[0].payload.nonRetryable, true);
    assert.match(rejected.done[0].payload.message, /内容不符合规范/);
  } finally {
    console.log = nativeLog;
    console.info = nativeInfo;
    console.warn = nativeWarn;
    console.error = nativeError;
  }

  console.log("test-sph-publish-flow passed");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
