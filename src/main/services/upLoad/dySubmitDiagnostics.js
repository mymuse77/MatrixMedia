"use strict";

// 仅记录提交期间请求的有限元信息；不读取请求体、响应体、查询参数或凭据。
export function observeDySubmitRequests(page) {
  const events = [];
  const requests = new WeakMap();
  const listeners = [];
  const startedAt = Date.now();
  let dropped = 0;

  function onRequest(request) {
    try {
      const method = String(request.method()).toUpperCase();
      const type = request.resourceType();
      if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) || !['xhr', 'fetch'].includes(type)) return;
      const url = new URL(request.url());
      if (!['http:', 'https:'].includes(url.protocol)) return;
      const route = url.pathname.split('/').map((part) =>
        /^[a-zA-Z_-]{1,30}$/.test(part) ? part : ':id',
      ).join('/').slice(0, 180);
      // 保留最早 15 条和最新 15 条，避免后台请求淹没提交开始或超时前的线索。
      if (events.length >= 30) { events.splice(15, 1); dropped += 1; }
      const event = { elapsedMs: Date.now() - startedAt, method, type, host: url.host, route, state: 'sent' };
      events.push(event);
      requests.set(request, event);
    } catch (_) { /* 诊断不能影响发布 */ }
  }
  function onResponse(response) {
    try {
      const event = requests.get(response.request());
      if (event) { event.state = 'response'; event.httpStatus = response.status(); }
    } catch (_) { /* 诊断不能影响发布 */ }
  }
  function onFailed(request) {
    try {
      const event = requests.get(request);
      if (!event) return;
      event.state = 'failed';
      event.error = String(request.failure()?.errorText || '').match(/^net::ERR_[A-Z0-9_]+/)?.[0] || '请求失败';
    } catch (_) { /* 诊断不能影响发布 */ }
  }
  for (const [name, listener] of [['request', onRequest], ['response', onResponse], ['requestfailed', onFailed]]) {
    try { page.on(name, listener); listeners.push([name, listener]); }
    catch (_) { /* 诊断不能影响发布 */ }
  }
  const observing = listeners.length === 3;
  return {
    snapshot: () => ({ observing, events: events.map((event) => ({ ...event })), dropped }),
    stop() {
      for (const [name, listener] of listeners) {
        try { page.removeListener(name, listener); } catch (_) { /* 页面已关闭 */ }
      }
      listeners.length = 0;
    },
  };
}
