"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { EventEmitter } = require("events");
const { build } = require("esbuild");

const root = path.join(__dirname, "..");
const outfile = path.join(root, "test/.cache/sphUploadState.cjs");

function pageFrom(snapshots) {
  let index = 0;
  return {
    evaluate: async () => {
      const value = snapshots[Math.min(index, snapshots.length - 1)];
      index += 1;
      if (value instanceof Error) throw value;
      return value;
    },
    waitForTimeout: async () => {},
  };
}

async function main() {
  fs.mkdirSync(path.dirname(outfile), { recursive: true });
  await build({
    entryPoints: [path.join(root, "src/main/services/upLoad/sphUploadState.js")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
  });
  const { waitForSphUploadProcessing, observeSphUploadTraffic } = require(outfile);
  const uploading = (...progress) => ({ ready: false, progress, failure: "" });

  // 1. 新进度才续期，重复或来回跳动的数值不续期；子应用短暂切换不影响等待
  const progress = [];
  await waitForSphUploadProcessing(
    pageFrom([
      uploading("10%"),
      uploading("10%"),
      new Error("Execution context was destroyed"),
      uploading("20%"),
      uploading("10%"),
      { ready: true, progress: [], failure: "" },
    ]),
    { onProgress: (value) => progress.push(value) },
  );
  assert.deepStrictEqual(progress, ["10%", "20%"]);

  // 2. 单次失败提示可能是瞬时状态，持续出现才判失败，且允许重试
  await waitForSphUploadProcessing(
    pageFrom([
      { ready: false, progress: [], failure: "上传失败" },
      uploading("50%"),
      { ready: true, progress: [], failure: "" },
    ]),
  );
  await assert.rejects(
    () => waitForSphUploadProcessing(pageFrom([{ ready: false, progress: [], failure: "上传失败" }])),
    (error) => error.code === "sph_upload_failed" && error.nonRetryable !== true,
  );
  await assert.rejects(
    () => waitForSphUploadProcessing(pageFrom([{ ready: false, progress: [], failure: "不支持该视频格式" }])),
    (error) => error.code === "sph_upload_failed" && error.nonRetryable === true,
  );

  // 3. 页面没有百分比时，以成功的上传请求续期；失败请求、普通接口不算
  const fakePage = new EventEmitter();
  const traffic = [];
  const observer = observeSphUploadTraffic(fakePage, (value) => traffic.push(value), {
    reportIntervalMs: 0,
  });
  const respond = (method, url, status) =>
    fakePage.emit("response", {
      request: () => ({ method: () => method, url: () => url }),
      status: () => status,
    });
  respond("PUT", "https://finderassistance.video.qq.com/uploadpartdfs?PartNumber=1", 200);
  respond("PUT", "https://finderassistance.video.qq.com/uploadpartdfs?PartNumber=2", 500);
  respond("GET", "https://finderassistance.video.qq.com/uploadpartdfs", 200);
  respond("POST", "https://channels.weixin.qq.com/cgi-bin/mmfinderassistant-bin/helper/helper_mmdata", 200);
  assert.strictEqual(traffic.length, 1);
  observer.stop();
  respond("PUT", "https://finderassistance.video.qq.com/uploadpartdfs?PartNumber=3", 200);
  assert.strictEqual(traffic.length, 1, "停止后不再续期");

  console.log("test-sph-upload-state passed");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
