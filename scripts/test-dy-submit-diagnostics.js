"use strict";

require("@babel/register")({ extensions: [".js"], ignore: [/node_modules/], plugins: ["@babel/plugin-transform-modules-commonjs"] });
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Module = require("module");
const { EventEmitter } = require("events");
const { observeDySubmitRequests } = require("../src/main/services/upLoad/dySubmitDiagnostics.js");

async function main() {
  const page = new EventEmitter();
  const trace = observeDySubmitRequests(page);
  const request = (method, type, url, failure = "") => ({
    method: () => method, resourceType: () => type, url: () => url,
    failure: () => ({ errorText: failure }),
  });
  const post = request("POST", "xhr", "https://creator.example/api/publish?token=secret");
  const get = request("GET", "xhr", "https://creator.example/api/list");
  const failed = request("POST", "fetch", "https://creator.example/api/123456789", "net::ERR_CONNECTION_RESET extra-private-data");
  page.emit("request", get);
  page.emit("request", post);
  page.emit("response", { request: () => post, status: () => 503 });
  page.emit("request", failed);
  page.emit("requestfailed", failed);
  const snapshot = trace.snapshot();
  assert.strictEqual(snapshot.observing, true);
  assert.strictEqual(snapshot.events.length, 2);
  assert.strictEqual(snapshot.events[0].httpStatus, 503, "HTTP 错误也要记录响应状态");
  assert.strictEqual(snapshot.events[1].error, "net::ERR_CONNECTION_RESET");
  assert.ok(!JSON.stringify(snapshot).includes("secret"), "不能记录 URL 查询参数");
  assert.ok(!JSON.stringify(snapshot).includes("123456789"), "不能记录动态身份字段");
  for (let i = 0; i < 40; i++) page.emit("request", request("POST", "xhr", "https://creator.example/api/publish"));
  assert.strictEqual(trace.snapshot().events.length, 30);
  assert.strictEqual(trace.snapshot().dropped, 12);
  trace.stop();
  assert.strictEqual(trace.snapshot().observing, true, "停止监听后保留原始监听状态以供诊断");
  assert.strictEqual(page.listenerCount("request"), 0);
  assert.strictEqual(page.listenerCount("response"), 0);
  assert.strictEqual(page.listenerCount("requestfailed"), 0);

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "matrix-dy-diagnostics-"));
  try {
    const load = Module._load;
    let capturePublishFailureDiagnostics;
    try {
      Module._load = function (name, ...args) {
        if (name === "electron") return { app: { getPath: () => tempDir } };
        return load.call(this, name, ...args);
      };
      ({ capturePublishFailureDiagnostics } = require("../src/main/services/upLoad/publishDiagnostics.js"));
    } finally { Module._load = load; }
    let screenshotOptions;
    const result = await capturePublishFailureDiagnostics({
      page: { screenshot: async (options) => { screenshotOptions = options; fs.writeFileSync(options.path, "test"); } },
      data: { pt: "抖音", phone: "test-account" }, stage: "上传失败", error: new Error("等待发布确认超时"),
      pageSnapshot: { validationMessages: ["请选择封面"] }, submissionTrace: snapshot, fullPage: true,
    });
    assert.strictEqual(screenshotOptions.fullPage, true);
    const metadata = JSON.parse(fs.readFileSync(result.metadataPath, "utf8"));
    assert.deepStrictEqual(metadata.page.validationMessages, ["请选择封面"]);
    assert.strictEqual(metadata.submissionTrace.events[0].httpStatus, 503);
    assert.ok(fs.existsSync(result.screenshotPath));
  } finally {
    assert.ok(tempDir.startsWith(path.join(os.tmpdir(), "matrix-dy-diagnostics-")));
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
  console.log("test-dy-submit-diagnostics passed");
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
