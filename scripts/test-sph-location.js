"use strict";

require("@babel/register")({
  extensions: [".js"],
  ignore: [/node_modules/],
});

const assert = require("assert");
const {
  applySphLocation,
  applySphLocationOrSkip,
  getSphLocationValue,
} = require("../src/main/services/upLoad/sphLocation");

assert.strictEqual(
  getSphLocationValue({ data: { address: "上海市" } }),
  "上海市",
);
assert.strictEqual(
  getSphLocationValue({ data: { location: "杭州市" } }),
  "杭州市",
);
assert.strictEqual(getSphLocationValue({}), "");

async function main() {
  let evaluateCalls = 0;
  const skipped = await applySphLocation(
    {
      evaluate: async () => {
        evaluateCalls += 1;
        return { ok: true };
      },
      waitForTimeout: async () => {},
    },
    { data: {} },
  );
  assert.deepStrictEqual(skipped, { selected: false, skipped: true });
  assert.strictEqual(evaluateCalls, 0);

  const responses = [
    { ok: true, alreadyOpen: false },
    { ok: true },
    { ok: true },
    { ok: true },
    { ok: true, label: "上海市人民广场" },
  ];
  const selected = await applySphLocation(
    {
      evaluate: async () => responses.shift(),
      waitForTimeout: async () => {},
    },
    { data: { address: "上海市" } },
  );
  assert.deepStrictEqual(selected, {
    selected: true,
    label: "上海市人民广场",
  });
  assert.strictEqual(responses.length, 0);

  // 位置失败不阻止发表：重试一次，每次失败后收起面板，最终跳过
  const locationPage = (candidateReady, extra = {}) => {
    const actions = [];
    return {
      actions,
      evaluate: async (_fn, { action }) => {
        actions.push(action);
        if (action === "hasCandidate") return { ok: candidateReady(actions) };
        if (action === "isClosed") return { ok: actions.at(-2) === "reset" };
        return { ok: true, label: "上海市" };
      },
      waitForTimeout: () => new Promise((resolve) => setTimeout(resolve, 1)),
      ...extra,
    };
  };
  const count = (actions, name) => actions.filter((item) => item === name).length;
  const timing = { stepTimeoutMs: 20, totalTimeoutMs: 1000 };
  const address = { data: { address: "上海市" } };

  const missing = locationPage(() => false);
  const skippedAfterRetry = await applySphLocationOrSkip(missing, address, timing);
  assert.strictEqual(skippedAfterRetry.selected, false);
  assert.strictEqual(skippedAfterRetry.failed, true);
  assert.strictEqual(count(missing.actions, "open"), 2);
  assert.strictEqual(count(missing.actions, "reset"), 2);
  assert.strictEqual(count(missing.actions, "select"), 0);

  const recovered = locationPage((actions) => count(actions, "open") === 2);
  assert.strictEqual((await applySphLocationOrSkip(recovered, address, timing)).selected, true);

  // 总耗时受限，不能拖到看门狗到期
  const startedAt = Date.now();
  await applySphLocationOrSkip(locationPage(() => false), { ...address, publishTimeoutMs: 100 });
  assert.ok(Date.now() - startedAt < 1000);

  // 页面关闭或任务取消必须中断，不能当作位置失败继续发表
  await assert.rejects(
    () => applySphLocationOrSkip(locationPage(() => false, { isClosed: () => true }), address, timing),
    (error) => error.name === "AbortError",
  );

  console.log("test-sph-location passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
