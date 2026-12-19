"use strict";

const IGNORED_SPH_TELEMETRY_PATTERNS = [
  /\/helper\/hepler_merlin_mmdata(?:\/|$)/i,
  /\/helper\/helper_mmdata(?:\/|$)/i,
  /\/helper\/helper_report(?:\/|$)/i,
  /\/auth\/auth_110_report(?:\/|$)/i,
];

const SPH_PUBLISH_ROUTE_PATTERN = /\/mmfinderassistant-bin\/post\/post_create(?:\/|$)/i;
const SPH_DRAFT_ROUTE_PATTERN = /\/mmfinderassistant-bin\/post\/post_draft(?:\/|$)/i;

function isIgnoredSphTelemetryRoute(route) {
  return IGNORED_SPH_TELEMETRY_PATTERNS.some((pattern) => pattern.test(route));
}

function classifySphSubmitEndpoint(route) {
  if (SPH_PUBLISH_ROUTE_PATTERN.test(route)) return "publish";
  if (SPH_DRAFT_ROUTE_PATTERN.test(route)) return "draft";
  return "";
}

function sanitizeRoute(pathname) {
  return String(pathname || "")
    .split("/")
    .map((part) => (/^[a-zA-Z0-9_-]{1,40}$/.test(part) && !/^\d{6,}$/.test(part) ? part : ":id"))
    .join("/")
    .slice(0, 180);
}

function sanitizeErrorMessage(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}

export function extractSphApiError(payload) {
  if (!payload || typeof payload !== "object") {
    return { parsed: false, errCode: null, errMsg: "" };
  }
  const rawCode = payload.errCode ?? payload.errcode ?? payload.ret ?? payload.code;
  const errCode = Number.isFinite(Number(rawCode)) && rawCode !== "" && rawCode !== null
    ? Number(rawCode)
    : null;
  const errMsg = sanitizeErrorMessage(
    payload.errMsg ?? payload.errmsg ?? payload.msg ?? payload.message ?? "",
  );
  return {
    parsed: errCode !== null || Boolean(errMsg),
    errCode,
    errMsg,
  };
}

// 记录视频号提交期间的关键 XHR/fetch 路由与状态，过滤高频埋点心跳；
// 仅对 post_create / post_draft 提取 errCode/errMsg，不记录请求体、查询参数或凭据。
export function observeSphSubmitRequests(page) {
  const events = [];
  const requests = new WeakMap();
  const listeners = [];
  const startedAt = Date.now();
  const submitEvents = {
    publish: null,
    draft: null,
  };
  let dropped = 0;

  function onRequest(request) {
    try {
      const method = String(request.method()).toUpperCase();
      const type = request.resourceType();
      if (!["POST", "PUT", "PATCH", "DELETE"].includes(method) || !["xhr", "fetch"].includes(type)) {
        return;
      }
      const url = new URL(request.url());
      if (!["http:", "https:"].includes(url.protocol)) return;
      const route = sanitizeRoute(url.pathname);
      if (isIgnoredSphTelemetryRoute(route)) return;

      const endpoint = classifySphSubmitEndpoint(route);
      if (events.length >= 30) {
        events.splice(15, 1);
        dropped += 1;
      }
      const event = {
        elapsedMs: Date.now() - startedAt,
        method,
        type,
        host: url.host,
        route,
        ...(endpoint ? { endpoint } : {}),
        state: "sent",
      };
      events.push(event);
      requests.set(request, event);
      if (endpoint) submitEvents[endpoint] = event;
    } catch (_) {
      /* 诊断不能影响发布 */
    }
  }

  function onResponse(response) {
    try {
      const event = requests.get(response.request());
      if (!event) return;
      event.state = "response";
      event.httpStatus = response.status();
      if (!event.endpoint) return;
      if (typeof response.json === "function") {
        event.bodyParsing = true;
        Promise.resolve(response.json())
          .then((body) => {
            const parsed = extractSphApiError(body);
            if (parsed.errCode !== null) event.errCode = parsed.errCode;
            if (parsed.errMsg) event.errMsg = parsed.errMsg;
            event.bodyParsed = parsed.parsed;
          })
          .catch(() => {
            event.bodyParsed = false;
          })
          .finally(() => {
            event.bodyParsing = false;
          });
      }
    } catch (_) {
      /* 诊断不能影响发布 */
    }
  }

  function onFailed(request) {
    try {
      const event = requests.get(request);
      if (!event) return;
      event.state = "failed";
      event.error =
        String(request.failure()?.errorText || "").match(/^net::ERR_[A-Z0-9_]+/)?.[0] ||
        "请求失败";
    } catch (_) {
      /* 诊断不能影响发布 */
    }
  }

  for (const [name, listener] of [
    ["request", onRequest],
    ["response", onResponse],
    ["requestfailed", onFailed],
  ]) {
    try {
      page.on(name, listener);
      listeners.push([name, listener]);
    } catch (_) {
      /* 诊断不能影响发布 */
    }
  }

  const observing = listeners.length === 3;

  return {
    snapshot: () => ({
      observing,
      events: events.map((event) => ({ ...event })),
      dropped,
    }),
    getSubmitOutcome(isDraftMode = false) {
      const event = isDraftMode ? submitEvents.draft : submitEvents.publish;
      if (!event) {
        return {
          seen: false,
          state: "pending",
          route: "",
          httpStatus: null,
          errCode: null,
          errMsg: "",
        };
      }
      const httpStatus = Number.isFinite(event.httpStatus) ? event.httpStatus : null;
      const errCode = Number.isFinite(event.errCode) ? event.errCode : null;
      const errMsg = event.errMsg || event.error || "";
      let state = "pending";
      if (event.state === "failed") {
        state = "failed";
      } else if (event.state === "response") {
        if (httpStatus !== null && (httpStatus < 200 || httpStatus >= 300)) {
          state = "failed";
        } else if (event.bodyParsing) {
          state = "pending";
        } else if (errCode !== null && errCode !== 0) {
          state = "failed";
        } else if (httpStatus !== null && httpStatus >= 200 && httpStatus < 300) {
          if (errCode === 0 || !event.bodyParsed) {
            state = "succeeded";
          }
        }
      }
      return {
        seen: true,
        state,
        route: event.route || "",
        httpStatus,
        errCode,
        errMsg,
        bodyParsed: event.bodyParsed === true,
      };
    },
    stop() {
      for (const [name, listener] of listeners) {
        try {
          page.removeListener(name, listener);
        } catch (_) {
          /* 页面已关闭 */
        }
      }
      listeners.length = 0;
    },
  };
}
