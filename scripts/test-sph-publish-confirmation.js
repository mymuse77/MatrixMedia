"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { EventEmitter } = require("events");
const { build } = require("esbuild");

const root = path.join(__dirname, "..");
const outDir = path.join(root, "test/.cache");

async function loadModules() {
  fs.mkdirSync(outDir, { recursive: true });
  const confirmPath = path.join(outDir, "sphPublishConfirmation.cjs");
  const diagPath = path.join(outDir, "sphSubmitDiagnostics.cjs");
  await build({
    entryPoints: [path.join(root, "src/main/services/upLoad/sphPublishConfirmation.js")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: confirmPath,
  });
  await build({
    entryPoints: [path.join(root, "src/main/services/upLoad/sphSubmitDiagnostics.js")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: diagPath,
  });
  delete require.cache[confirmPath];
  delete require.cache[diagPath];
  return {
    ...require(confirmPath),
    ...require(diagPath),
  };
}

async function main() {
  const {
    isSphPostListUrl,
    resolveSphPublishConfirmationTimeoutMs,
    classifySphPublishConfirmationSnapshot,
    waitForSphPublishConfirmation,
    observeSphSubmitRequests,
  } = await loadModules();

  assert.strictEqual(resolveSphPublishConfirmationTimeoutMs({ publishTimeoutMs: 180000 }), 150000);
  assert.strictEqual(isSphPostListUrl("https://channels.weixin.qq.com/platform/post/list"), true);
  assert.strictEqual(isSphPostListUrl("https://channels.weixin.qq.com/micro/content/post/list?tab=1"), true);
  assert.strictEqual(isSphPostListUrl("https://channels.weixin.qq.com/platform/post/create"), false);

  // 1. 过滤视频号高频埋点心跳，准确跟踪 post_create / post_draft 及异步 JSON 解析
  const fakePage = new EventEmitter();
  const trace = observeSphSubmitRequests(fakePage);
  const makeReq = (method, url) => ({
    method: () => method,
    resourceType: () => "xhr",
    url: () => url,
    failure: () => ({ errorText: "" }),
  });

  for (const noise of [
    "https://channels.weixin.qq.com/cgi-bin/mmfinderassistant-bin/auth/auth_110_report?t=1",
    "https://channels.weixin.qq.com/cgi-bin/mmfinderassistant-bin/helper/hepler_merlin_mmdata",
    "https://channels.weixin.qq.com/micro/content/cgi-bin/mmfinderassistant-bin/helper/helper_mmdata",
    "https://channels.weixin.qq.com/micro/content/cgi-bin/mmfinderassistant-bin/helper/helper_report",
  ]) {
    fakePage.emit("request", makeReq("POST", noise));
  }
  assert.strictEqual(trace.snapshot().events.length, 0, "埋点心跳应被过滤，不占用诊断槽位");

  let resolveDraftJson;
  const draftReq = makeReq(
    "POST",
    "https://channels.weixin.qq.com/micro/content/cgi-bin/mmfinderassistant-bin/post/post_draft?token=secret",
  );
  fakePage.emit("request", draftReq);
  fakePage.emit("response", {
    request: () => draftReq,
    status: () => 201,
    json: () => new Promise((resolve) => { resolveDraftJson = resolve; }),
  });
  // JSON 尚未解析完成时，必须保持 pending，防止提前误判成功
  assert.strictEqual(trace.getSubmitOutcome(true).state, "pending");
  resolveDraftJson({ errCode: 0, errMsg: "ok" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(trace.getSubmitOutcome(true).state, "succeeded");
  assert.strictEqual(trace.getSubmitOutcome(true).errCode, 0);
  assert.ok(!JSON.stringify(trace.snapshot()).includes("secret"), "不能记录 URL 查询参数");

  // post_create 返回业务非 0 errCode 时应判为 failed
  const createReq = makeReq(
    "POST",
    "https://channels.weixin.qq.com/micro/content/cgi-bin/mmfinderassistant-bin/post/post_create",
  );
  fakePage.emit("request", createReq);
  fakePage.emit("response", {
    request: () => createReq,
    status: () => 200,
    json: async () => ({ errCode: 300001, errMsg: "内容不符合规范" }),
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(trace.getSubmitOutcome(false).state, "failed");
  assert.strictEqual(trace.getSubmitOutcome(false).errCode, 300001);
  assert.strictEqual(trace.getSubmitOutcome(false).errMsg, "内容不符合规范");
  trace.stop();

  // 2. 分类判定测试
  assert.strictEqual(
    classifySphPublishConfirmationSnapshot({
      url: "https://channels.weixin.qq.com/platform/post/list",
      iframeUrls: ["https://channels.weixin.qq.com/micro/content/post/list"],
      messages: [],
      dialogs: [],
    }),
    "confirmed",
  );
  assert.strictEqual(
    classifySphPublishConfirmationSnapshot({
      url: "https://channels.weixin.qq.com/platform/post/create",
      iframeUrls: ["https://channels.weixin.qq.com/micro/content/post/create"],
      messages: [],
      dialogs: [],
      button: { loading: true },
    }),
    "pending",
  );
  assert.strictEqual(
    classifySphPublishConfirmationSnapshot(
      {
        url: "https://channels.weixin.qq.com/platform/post/create",
        messages: [],
        dialogs: [],
        button: { loading: false },
        submitOutcome: { seen: true, state: "succeeded", httpStatus: 201, errCode: 0 },
      },
      { isDraftMode: true },
    ),
    "confirmed",
  );
  assert.strictEqual(
    classifySphPublishConfirmationSnapshot({
      url: "https://channels.weixin.qq.com/platform/post/create",
      messages: [],
      dialogs: ["请使用微信扫描二维码完成安全验证"],
    }),
    "verification_required",
  );
  assert.strictEqual(
    classifySphPublishConfirmationSnapshot({
      url: "https://channels.weixin.qq.com/login.html",
      messages: [],
      dialogs: [],
    }),
    "verification_required",
  );
  assert.strictEqual(
    classifySphPublishConfirmationSnapshot({
      url: "https://channels.weixin.qq.com/platform/post/create",
      messages: [],
      dialogs: [],
      submitOutcome: { seen: true, state: "failed", httpStatus: 200, errCode: 300001, errMsg: "发表失败" },
    }),
    "failed",
  );

  // 3. 轮询确认：发表先 pending 再跳到 /platform/post/list 确认成功
  let polls = 0;
  const confirmed = await waitForSphPublishConfirmation(
    {
      evaluate: async () => {
        polls += 1;
        return polls === 1
          ? {
              url: "https://channels.weixin.qq.com/platform/post/create",
              iframeUrls: ["https://channels.weixin.qq.com/micro/content/post/create"],
              messages: [],
              dialogs: [],
              button: { loading: true },
            }
          : {
              url: "https://channels.weixin.qq.com/platform/post/list",
              iframeUrls: ["https://channels.weixin.qq.com/micro/content/post/list"],
              messages: [],
              dialogs: [],
              button: null,
            };
      },
      waitForTimeout: async () => {},
    },
    { timeoutMs: 200, intervalMs: 5 },
  );
  assert.strictEqual(confirmed.state, "confirmed");

  // 4. 接口明确报错 -> 抛 SphPublishConfirmationError 且 confirmationUnknown=true 防止重复发表
  await assert.rejects(
    () =>
      waitForSphPublishConfirmation(
        {
          evaluate: async () => ({
            url: "https://channels.weixin.qq.com/platform/post/create",
            iframeUrls: [],
            messages: [],
            dialogs: [],
            button: { loading: false },
          }),
          waitForTimeout: async () => {},
        },
        {
          timeoutMs: 200,
          intervalMs: 5,
          submitTrace: {
            getSubmitOutcome: () => ({
              seen: true,
              state: "failed",
              httpStatus: 200,
              errCode: 300001,
              errMsg: "今日发表次数已达上限",
            }),
          },
        },
      ),
    (error) =>
      error.code === "publish_confirmation_failed" &&
      error.confirmationUnknown === true &&
      error.nonRetryable === true &&
      /今日发表次数已达上限/.test(error.message),
  );

  // 5. 一直停留在创建页且无成功信号 -> 超时转待核验（confirmationUnknown=true）
  await assert.rejects(
    () =>
      waitForSphPublishConfirmation(
        {
          evaluate: async () => ({
            url: "https://channels.weixin.qq.com/platform/post/create",
            iframeUrls: ["https://channels.weixin.qq.com/micro/content/post/create"],
            messages: [],
            dialogs: [],
            button: { loading: false },
          }),
          waitForTimeout: async () => {},
        },
        { timeoutMs: 30, intervalMs: 5 },
      ),
    (error) =>
      error.code === "publish_confirmation_timeout" &&
      error.confirmationUnknown === true &&
      error.nonRetryable === true,
  );

  console.log("test-sph-publish-confirmation passed");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
