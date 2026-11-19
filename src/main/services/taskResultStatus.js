"use strict";

export function resolveTaskTransportStatus(taskType, result) {
  if (taskType === "cancel_publish_schedule_item") return result?.success === true ? "success" : "failed";
  if (taskType !== "publish_videos") return "success";

  const businessStatus = String(result?.status || "");
  if (
    result?.success === false ||
    businessStatus === "partial" ||
    businessStatus === "failed"
  ) {
    return "failed";
  }

  return "success";
}
