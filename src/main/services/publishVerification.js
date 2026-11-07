"use strict";

// 只核验已经结束的未知结果；重试仍由原发布入口发起。
export function verifyPublishRecord(args, gate, changeData) {
  const { id, date, lastPublishAt, outcome } = args || {};
  if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(date || "")) throw new Error("缺少有效的发布记录标识");
  const loaded = changeData({ type: "getById", fileName: "pushData", item: { id, date } });
  if (!loaded?.success) throw new Error(loaded?.message || "读取发布记录失败");
  const record = loaded.data;
  if (record.confirmationUnknown !== true || record.lastPublishAt !== lastPublishAt) {
    throw new Error("发布记录已变化，请刷新后重新核验");
  }
  return gate.resolveUnknown(record, outcome, (result, verifiedAt) => {
    const updated = changeData({ type: "update", fileName: "pushData", item: {
      id, date,
      confirmationUnknown: false,
      publishStatus: result.status ? "success" : "failed",
      publishSuccessCount: result.status ? 1 : 0,
      publishFailCount: result.status ? 0 : 1,
      lastPublishMessage: result.message,
      lastPublishAt: verifiedAt,
    } });
    if (!updated?.success) throw new Error(updated?.message || "保存核验结果失败");
  });
}
