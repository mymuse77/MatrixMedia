"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { build } = require("esbuild");
const { createPublishExecutionGate, createPublishExecutionStore } = require("../src/main/services/publishExecution");

async function main() {
  const root = path.join(__dirname, "..");
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "matrix-publish-verification-"));
  try {
    const compiled = await build({
      stdin: { contents: 'export {verifyPublishRecord, verifyMatrixRecord} from "./src/main/services/publishVerification.js"; export {changeData} from "./src/main/server/utils.js";', resolveDir: root },
      bundle: true, platform: "node", format: "cjs", write: false,
      plugins: [{ name: "test-electron", setup(builder) {
        builder.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "stub" }));
        builder.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: `exports.app={getPath:()=>${JSON.stringify(tempDir)}};` }));
      } }],
    });
    const loaded = { exports: {} };
    new Function("require", "module", "exports", compiled.outputFiles[0].text)(require, loaded, loaded.exports);
    const { verifyPublishRecord, verifyMatrixRecord, changeData } = loaded.exports;
    const queued = [];
    const storePath = path.join(tempDir, "executions.json");
    const makeGate = () => createPublishExecutionGate({
      store: createPublishExecutionStore(() => storePath),
      enqueueTask(data, transport, finish) { queued.push({ data, transport, finish }); return { cancel() {} }; },
    });
    const gate = makeGate();
    const date = "2026-11-07";
    const record = (name) => ({ id: name, date, matrixItemId: name, idempotencyKey: `key-${name}`,
      pt: "抖音", phone: "test-account", confirmationUnknown: true, publishStatus: "failed", lastPublishAt: 100 });
    const enqueue = (value, currentGate = gate) => currentGate.enqueue(value, { reply() {} });
    const finish = (payload) => { const task = queued.at(-1); task.transport.reply("puppeteerFile-done", payload); task.finish(); };
    const unknown = (name) => {
      const value = record(name);
      changeData({ type: "add", fileName: "pushData", item: value });
      enqueue(value);
      finish({ status: false, confirmationUnknown: true, nonRetryable: true });
      return value;
    };
    const readRecord = (value) => changeData({ type: "getById", fileName: "pushData", item: value }).data;
    const verify = (value, outcome, currentGate = gate, save = changeData) => verifyPublishRecord({
      id: value.id, date, lastPublishAt: value.lastPublishAt, outcome,
    }, currentGate, save);

    const success = unknown("confirmed-success");
    const unrelated = unknown("keep-unknown");
    assert.throws(() => verify(success, "invalid"), /无效/);
    assert.throws(() => verify({ ...success, lastPublishAt: 99 }, "published"), /已变化/);
    const beforeSuccess = queued.length;
    assert.strictEqual(verify(success, "published").status, true);
    assert.strictEqual(readRecord(success).confirmationUnknown, false);
    assert.strictEqual(readRecord(success).publishStatus, "success");
    assert.strictEqual(readRecord(success).publishSuccessCount, 1);
    assert.strictEqual(readRecord(success).manualVerificationOutcome, "published");
    assert.strictEqual(readRecord(success).manualVerificationLastPublishAt, readRecord(success).lastPublishAt);
    assert.strictEqual(gate.getResult({ idempotencyKey: success.idempotencyKey }).status, true);
    enqueue(success, makeGate());
    assert.strictEqual(queued.length, beforeSuccess, "人工确认成功后跨重启复用结果，不得重发");
    assert.throws(() => verify(success, "not_published"), /已变化/);
    assert.strictEqual(gate.getResult(unrelated).confirmationUnknown, true, "不得解除其他条目的保护");

    const dated = unknown("confirmed-with-time");
    const actualTime = Date.now() - 60_000;
    verifyMatrixRecord(dated, "published", actualTime, gate, changeData);
    assert.strictEqual(readRecord(dated).lastPublishAt, actualTime);
    assert.strictEqual(gate.getResult(dated).publishedAt, actualTime);

    const retry = unknown("confirmed-not-published");
    const beforeRetry = queued.length;
    verify(retry, "not_published");
    assert.strictEqual(queued.length, beforeRetry, "解除保护不得立即启动发布");
    assert.strictEqual(readRecord(retry).confirmationUnknown, false);
    assert.strictEqual(readRecord(retry).publishStatus, "failed");
    assert.strictEqual(readRecord(retry).manualVerificationOutcome, "not_published");
    assert.strictEqual(gate.getResult({ matrixItemId: retry.matrixItemId }), null);
    assert.strictEqual(gate.getResult({ idempotencyKey: retry.idempotencyKey }), null, "清除所有别名的内存缓存");
    assert.strictEqual(makeGate().getResult(retry), null, "清除持久化占用");
    assert.doesNotThrow(() => verifyMatrixRecord(readRecord(retry), "not_published", undefined, gate, changeData), "核验回执丢失后可安全重试");
    enqueue(retry);
    assert.throws(() => verifyMatrixRecord(readRecord(retry), "not_published", undefined, gate, changeData), /排队或执行中/);
    assert.strictEqual(queued.length, beforeRetry + 1, "原条目可以再次执行");
    finish({ status: true, publishConfirmed: true });
    enqueue(retry);
    assert.strictEqual(queued.length, beforeRetry + 1, "重试成功后恢复防重复保护");

    const active = record("still-active");
    changeData({ type: "add", fileName: "pushData", item: active });
    enqueue(active);
    assert.strictEqual(gate.isActive(active), true);
    assert.throws(() => verify(active, "not_published"), /排队或执行中/);
    assert.strictEqual(readRecord(active).confirmationUnknown, true);
    finish({ status: false, confirmationUnknown: true });

    const failedSave = unknown("save-failed");
    assert.throws(() => verify(failedSave, "not_published", gate, args => args.type === "update"
      ? { success: false, message: "模拟记录写入失败" } : changeData(args)), /写入失败/);
    assert.strictEqual(gate.getResult(failedSave).confirmationUnknown, true);
    assert.strictEqual(makeGate().getResult(failedSave).confirmationUnknown, true, "保存明细失败时恢复持久化保护");
    assert.strictEqual(readRecord(failedSave).confirmationUnknown, true);
    assert.throws(() => verifyPublishRecord({ id: "x", date: "../x", outcome: "published" }, gate, changeData), /有效/);
    assert.throws(() => verify(record("missing"), "published"), /未找到/);

    const compiler = require("vue-template-compiler");
    const source = fs.readFileSync(path.join(root, "src/renderer/views/videoManager/index.vue"), "utf8");
    const component = compiler.parseComponent(source);
    assert.deepStrictEqual(compiler.compile(component.template.content).errors, [], "核验入口模板必须能编译");
    const renderer = await build({ stdin: { contents: component.script.content, resolveDir: root },
      bundle: true, platform: "node", format: "cjs", write: false,
      plugins: [{ name: "test-renderer", setup(builder) {
        builder.onResolve({ filter: /.*/ }, ({ path: name }) => ({ path: name, namespace: "stub" }));
        builder.onLoad({ filter: /.*/, namespace: "stub" }, ({ path: name }) => ({ contents: name === "electron"
          ? 'exports.ipcRenderer={invoke:(...args)=>global.__verifyPublishTestInvoke(...args)};'
          : 'module.exports={};' }));
      } }],
    });
    const view = { exports: {} };
    new Function("require", "module", "exports", renderer.outputFiles[0].text)(require, view, view.exports);
    const options = view.exports.default;
    let calls = 0, refreshes = 0;
    const errors = [];
    global.__verifyPublishTestInvoke = async (channel, args) => {
      calls++;
      assert.strictEqual(channel, "publish:verifyResult");
      try { return { success: true, result: verifyPublishRecord(args, gate, changeData) }; }
      catch (error) { return { success: false, message: error.message }; }
    };
    const context = { ...options.data(), $confirm: async () => { throw "cancel"; },
      $message: { success() {}, error(message) { errors.push(message); } }, loadRecords() { refreshes++; } };
    const uiRecord = unknown("ui-confirmed");
    await options.methods.verifyPublish.call(context, uiRecord, date, "published");
    assert.strictEqual(calls, 0, "取消确认不能修改执行状态");
    assert.strictEqual(context.verifyingPublish, false);
    let confirm;
    context.$confirm = () => new Promise(resolve => { confirm = resolve; });
    const pending = options.methods.verifyPublish.call(context, uiRecord, date, "published");
    await options.methods.verifyPublish.call(context, uiRecord, date, "not_published");
    assert.strictEqual(calls, 0, "确认窗口打开时不能并行提交另一次核验");
    confirm();
    await pending;
    assert.strictEqual(calls, 1);
    assert.strictEqual(refreshes, 1);
    assert.strictEqual(gate.getResult(uiRecord).status, true, "界面确认必须实际更新执行保护");
    context.$confirm = async () => {};
    await options.methods.verifyPublish.call(context, uiRecord, date, "not_published");
    assert.match(errors.at(-1), /已变化/, "旧页面操作不得解除已确认成功的保护");

    // 重启后遗留 running 记录可人工核验，但当前进程的活动任务不允许解锁。
    const crash = record("after-crash");
    changeData({ type: "add", fileName: "pushData", item: crash });
    createPublishExecutionStore(() => storePath).write([`item:${crash.id}`, `key:${crash.idempotencyKey}`], {
      identity: `item:${crash.id}`, keys: [`item:${crash.id}`, `key:${crash.idempotencyKey}`], state: "running",
    });
    verify(crash, "not_published", makeGate());
    assert.strictEqual(makeGate().getResult(crash), null);

    console.log("test-publish-verification passed");
  } finally {
    delete global.__verifyPublishTestInvoke;
    assert.ok(tempDir.startsWith(path.join(os.tmpdir(), "matrix-publish-verification-")));
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
