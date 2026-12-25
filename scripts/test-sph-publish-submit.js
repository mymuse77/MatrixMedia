"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { build } = require("esbuild");

const root = path.join(__dirname, "..");
const outDir = path.join(root, "test/.cache");
const bundlePath = path.join(outDir, "sphPublishSubmit.cjs");

async function loadModule() {
  fs.mkdirSync(outDir, { recursive: true });
  await build({
    entryPoints: [path.join(root, "src/main/services/upLoad/sphPublishSubmit.js")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: bundlePath,
  });
  delete require.cache[bundlePath];
  return require(bundlePath);
}

function makeButton({ text, cls, disabled = false, rect = { left: 100, top: 500, right: 200, bottom: 540, width: 100, height: 40 } }) {
  const button = {
    tagName: "BUTTON",
    innerText: text,
    textContent: text,
    className: cls,
    disabled,
    isConnected: true,
    getAttribute: () => null,
    matches: () => disabled,
    closest: () => null,
    scrollIntoView: () => {},
    getBoundingClientRect: () => rect,
    contains: (el) => el === button,
  };
  return button;
}

function withFakeDom({ buttons = [], errors = [], hostDialogs = [], shadowHit = null }, fn) {
  const original = { document: global.document, window: global.window };
  const shadow = {
    querySelectorAll: (sel) => {
      if (sel.includes(".form-btns button")) return buttons;
      if (sel.includes(".error-title")) return errors;
      return [];
    },
    querySelector: (sel) => {
      if (sel.includes("first-child")) return buttons[0] || null;
      if (sel.includes("last-child")) return buttons[buttons.length - 1] || null;
      return null;
    },
    elementFromPoint: () => shadowHit,
  };
  global.window = {
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: () => ({ display: "block", visibility: "visible", pointerEvents: "auto" }),
  };
  global.document = {
    querySelector: (sel) => (sel === "wujie-app.wujie_iframe" ? { shadowRoot: shadow } : null),
    querySelectorAll: (sel) => (sel.includes("weui-desktop-dialog") ? hostDialogs : []),
    elementFromPoint: () => shadowHit,
  };
  try {
    return fn({ shadow });
  } finally {
    Object.assign(global, original);
  }
}

async function main() {
  const {
    inspectSphPublishButtonState,
    inspectSphPublishButtonHitTest,
    clickSphPublish,
    resolveSphPublishButtonTimeoutMs,
  } = await loadModule();

  assert.strictEqual(resolveSphPublishButtonTimeoutMs(180000), 150000, "须早于看门狗到期");
  assert.strictEqual(resolveSphPublishButtonTimeoutMs(undefined), 300000);

  // 0. 只剩「发表」按钮时，草稿模式不得按位置误选；发表模式允许文案带后缀
  withFakeDom({ buttons: [makeButton({ text: "发表", cls: "weui-desktop-btn" })] }, () => {
    assert.strictEqual(inspectSphPublishButtonState({ isDraftMode: true }).found, false);
    assert.strictEqual(inspectSphPublishButtonHitTest({ isDraftMode: true }).unobstructed, false);
  });
  withFakeDom({ buttons: [makeButton({ text: "手机预览", cls: "weui-desktop-btn" })] }, () => {
    assert.strictEqual(inspectSphPublishButtonState({ isDraftMode: false }).found, false);
  });
  withFakeDom({ buttons: [makeButton({ text: "发表视频", cls: "weui-desktop-btn" })] }, () => {
    assert.strictEqual(inspectSphPublishButtonState({ isDraftMode: false }).ready, true);
  });

  // 1. 识别 weui-desktop-btn_disabled 和 weui-desktop-btn_loading 为不可点（即使原生 disabled=false）
  withFakeDom(
    {
      buttons: [
        makeButton({ text: "保存草稿", cls: "weui-desktop-btn weui-desktop-btn_default" }),
        makeButton({ text: "发表", cls: "weui-desktop-btn weui-desktop-btn_primary weui-desktop-btn_disabled" }),
      ],
      errors: [
        {
          isConnected: true,
          innerText: "标题超过16字限制",
          getBoundingClientRect: () => ({ width: 120, height: 20 }),
        },
      ],
    },
    () => {
      const pubState = inspectSphPublishButtonState({ isDraftMode: false });
      assert.strictEqual(pubState.found, true);
      assert.strictEqual(pubState.disabled, true);
      assert.strictEqual(pubState.ready, false);
      assert.deepStrictEqual(pubState.validationMessages, ["标题超过16字限制"]);

      const draftState = inspectSphPublishButtonState({ isDraftMode: true });
      assert.strictEqual(draftState.ready, true);
    },
  );

  // 2. 宿主弹窗遮挡检测
  withFakeDom(
    {
      buttons: [makeButton({ text: "发表", cls: "weui-desktop-btn weui-desktop-btn_primary" })],
      hostDialogs: [
        {
          tagName: "DIV",
          className: "weui-desktop-dialog__wrp",
          innerText: "提示 请先确认",
          isConnected: true,
          getBoundingClientRect: () => ({ width: 400, height: 300 }),
        },
      ],
    },
    () => {
      const hit = inspectSphPublishButtonHitTest({ isDraftMode: false });
      assert.strictEqual(hit.unobstructed, false);
      assert.strictEqual(hit.blocker.where, "host");
    },
  );

  // 3. 表单校验持续失败时在点击前快速报错，不调用 beforeSubmit
  let submittedOnValidationError = false;
  await assert.rejects(
    () =>
      clickSphPublish(
        {
          evaluate: async () => ({
            found: true,
            ready: false,
            disabled: true,
            loading: false,
            validationMessages: ["标题超过16字限制"],
          }),
          waitForTimeout: async () => {},
        },
        false,
        () => {
          submittedOnValidationError = true;
        },
        { timeoutMs: 200, pollIntervalMs: 5, validationFailTimeoutMs: 15 },
      ),
    (error) =>
      error.code === "sph_validation_failed" &&
      error.nonRetryable === true &&
      /标题超过16字限制/.test(error.message),
  );
  assert.strictEqual(submittedOnValidationError, false, "校验未通过不得标记已提交");

  // 4. 按钮持续被遮挡时报错且不调用 beforeSubmit
  let submittedOnObstruction = false;
  await assert.rejects(
    () =>
      clickSphPublish(
        {
          evaluate: async (fn) => {
            if (fn === inspectSphPublishButtonState) {
              return { found: true, ready: true, disabled: false, loading: false, validationMessages: [] };
            }
            return { unobstructed: false, blocker: { where: "shadow", text: "弹窗" } };
          },
          waitForTimeout: async () => {},
        },
        false,
        () => {
          submittedOnObstruction = true;
        },
        { timeoutMs: 200, pollIntervalMs: 5, obstructionTimeoutMs: 15 },
      ),
    (error) => error.code === "sph_publish_obstructed" && error.nonRetryable !== true,
  );
  assert.strictEqual(submittedOnObstruction, false, "按钮被遮挡不得标记已提交");

  // 5. 按钮从禁用态恢复为可用态且无遮挡时，先调用 beforeSubmit 再点击
  const callOrder = [];
  let stateReads = 0;
  await clickSphPublish(
    {
      evaluate: async (fn) => {
        if (fn === inspectSphPublishButtonState) {
          stateReads += 1;
          if (stateReads === 1) {
            return { found: true, ready: false, disabled: true, loading: false, validationMessages: [] };
          }
          return {
            found: true,
            ready: true,
            disabled: false,
            loading: false,
            validationMessages: [],
            button: { text: "发表", cls: "weui-desktop-btn weui-desktop-btn_primary" },
          };
        }
        return { unobstructed: true, blocker: null, clickPoint: { x: 150, y: 520 } };
      },
      $$: async () => [
        {
          evaluate: async () => "保存草稿",
          click: async () => callOrder.push("click-draft"),
        },
        {
          evaluate: async () => "发表",
          click: async () => callOrder.push("click-publish"),
        },
      ],
      waitForTimeout: async () => {},
    },
    false,
    () => callOrder.push("beforeSubmit"),
    { timeoutMs: 500, pollIntervalMs: 5 },
  );
  assert.deepStrictEqual(callOrder, ["beforeSubmit", "click-publish"]);

  console.log("test-sph-publish-submit passed");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
