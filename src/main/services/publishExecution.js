"use strict";

const fs = require("fs");
const path = require("path");

function executionKeys(data = {}) {
  if (data.mmPreflightOnly) return [];
  const itemId = String(data.matrixItemId || data.itemId || "").trim();
  const idempotencyKey = String(data.idempotencyKey || "").trim();
  return [itemId && `item:${itemId}`, idempotencyKey && `key:${idempotencyKey}`].filter(Boolean);
}

// 执行结果独立于可能被重发请求改写的发布历史；不保存媒体或请求凭据。
function createPublishExecutionStore(getFilePath) {
  let records;
  function load() {
    if (!records) {
      const filePath = getFilePath();
      const saved = fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, "utf8")) : [];
      if (!Array.isArray(saved)) throw new Error("发布执行状态格式无效");
      records = new Map(saved);
    }
    return records;
  }
  return {
    find(keys) {
      const found = keys.map(key => load().get(key)).filter(Boolean);
      if (new Set(found.map(record => record.identity)).size > 1) throw new Error("发布明细身份冲突");
      return found[0] || null;
    },
    write(keys, value) {
      const next = new Map(load());
      for (const key of keys) value ? next.set(key, value) : next.delete(key);
      const filePath = getFilePath();
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const temporaryPath = `${filePath}.tmp`;
      const fd = fs.openSync(temporaryPath, "w", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify([...next]), "utf8");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temporaryPath, filePath);
      records = next;
    },
  };
}

function createPublishExecutionGate({ enqueueTask, store }) {
  const active = new Map();
  const completed = new Map();
  const idleControl = { cancel: () => false };
  const unknownResult = () => ({
    status: false, nonRetryable: true, confirmationUnknown: true,
    message: "发布结果待核验，请先到平台作品管理确认，勿重复发布",
  });
  const storeErrorResult = () => ({
    status: false, nonRetryable: true, confirmationUnknown: true,
    message: "无法读写发布执行状态，请先核对平台作品和客户端数据目录",
  });
  function findIn(map, keys) {
    const found = keys.map(key => map.get(key)).filter(Boolean);
    if (new Set(found).size > 1) throw new Error("发布明细身份冲突");
    return found[0] || null;
  }
  function assertCompatible(knownKeys, keys) {
    for (const prefix of ["item:", "key:"]) {
      const known = knownKeys.find(key => key.startsWith(prefix));
      const incoming = keys.find(key => key.startsWith(prefix));
      if (known && incoming && known !== incoming) throw new Error("发布明细身份冲突");
    }
  }
  function findSaved(keys) {
    const cached = findIn(completed, keys);
    const persisted = store.find(keys);
    if (cached && persisted && cached.identity !== persisted.identity) throw new Error("发布明细身份冲突");
    const saved = cached || persisted;
    if (saved) assertCompatible(saved.keys, keys);
    return saved;
  }
  function rememberAliases(saved, keys) {
    const allKeys = [...new Set([...saved.keys, ...keys])];
    if (allKeys.length === saved.keys.length) return saved;
    const updated = { ...saved, keys: allKeys };
    store.write(allKeys, updated);
    for (const key of allKeys) completed.set(key, updated);
    return updated;
  }
  function send(listener, channel, payload, reused) {
    try {
      listener.transport.reply(channel, {
        ...listener.data,
        ...payload,
        taskId: listener.data.taskId,
        matrixTaskId: listener.data.matrixTaskId,
        matrixItemId: listener.data.matrixItemId,
        itemId: listener.data.itemId,
        idempotencyKey: listener.data.idempotencyKey,
        executionToken: listener.data.executionToken,
        ...(reused ? { publishReused: true } : {}),
      });
    } catch (error) {
      console.error("[publish-execution] 回传执行结果失败:", error);
    }
  }
  function finish(listener) {
    try { if (typeof listener.onFinish === "function") listener.onFinish(); }
    catch (error) { console.error("[publish-execution] 结束回调失败:", error); }
  }
  function notify(listener, status) {
    try { if (typeof listener.onQueueStatus === "function") listener.onQueueStatus(status); }
    catch (error) { console.error("[publish-execution] 队列状态通知失败:", error); }
  }
  function replay(listener, result) {
    send(listener, "puppeteerFile-done", result, true);
    finish(listener);
    return idleControl;
  }
  function savedResult(record) {
    return record && record.state === "success" ? record.result : unknownResult();
  }
  function getResult(data) {
    const keys = executionKeys(data);
    if (!keys.length) return null;
    try {
      const entry = findIn(active, keys);
      if (entry) assertCompatible([...entry.keys], keys);
      if (entry && !entry.result) return null;
      if (entry && entry.result && entry.result.status !== true && !entry.result.confirmationUnknown) return null;
      const cached = findSaved(keys);
      return cached ? savedResult(rememberAliases(cached, keys)) : null;
    } catch (error) {
      console.error("[publish-execution] 读取执行状态失败:", error);
      return storeErrorResult();
    }
  }
  function resolveUnknown(data, outcome, saveRecord = () => {}, publishedAt) {
    if (!["published", "not_published"].includes(outcome)) throw new Error("无效的核验结果");
    const keys = executionKeys(data);
    if (!keys.length) throw new Error("缺少发布条目标识");
    const previous = findSaved(keys);
    if (!previous || !["unknown", "running"].includes(previous.state)) {
      throw new Error("该条目不处于待核验状态，请刷新后重试");
    }
    const allKeys = [...new Set([...previous.keys, ...keys])];
    if (findIn(active, allKeys)) throw new Error("该条目仍在排队或执行中，请等待结束后核验");
    const verifiedAt = Date.now();
    const result = outcome === "published"
      ? { status: true, publishConfirmed: true, confirmationUnknown: false,
        publishedAt: Number.isFinite(publishedAt) && publishedAt > 0 ? publishedAt : verifiedAt, message: "人工核验：已发布" }
      : { status: false, confirmationUnknown: false, message: "人工核验：未发布，允许从原任务重试" };
    const saved = outcome === "published"
      ? { identity: previous.identity, keys: allKeys, state: "success", result }
      : null;
    store.write(allKeys, saved);
    try {
      // 同步保存本地明细；失败则恢复保护，不能留下“界面待核验、实际已解锁”。
      saveRecord(result, verifiedAt);
    } catch (error) {
      store.write(allKeys, previous);
      throw error;
    }
    for (const key of allKeys) saved ? completed.set(key, saved) : completed.delete(key);
    console.info("[publish-execution] 人工核验完成:", previous.identity, outcome);
    return result;
  }
  function enqueue(data, transport, onFinish, onQueueStatus) {
    const keys = executionKeys(data);
    if (!keys.length) return enqueueTask(data, transport, onFinish, onQueueStatus);
    const listener = { data, transport, onFinish, onQueueStatus };
    let entry;
    try {
      entry = findIn(active, keys);
      if (entry) {
        assertCompatible([...entry.keys], keys);
        const added = keys.filter(key => !entry.keys.has(key));
        const persisted = store.find(keys);
        if (persisted && persisted.identity !== entry.identity) throw new Error("发布明细身份冲突");
        if (entry.result) {
          const saved = findIn(completed, [...entry.keys]);
          if (added.length && saved) {
            rememberAliases(saved, keys);
          }
          return replay(listener, entry.result);
        }
        if (added.length) {
          store.write([...entry.keys, ...added], { identity: entry.identity, keys: [...entry.keys, ...added], state: "running" });
          for (const key of added) { entry.keys.add(key); active.set(key, entry); }
        }
        entry.listeners.push(listener);
        if (entry.queueStatus) notify(listener, entry.queueStatus);
        console.info("[publish-execution] 复用执行中的发布:", entry.identity);
        return entry.control;
      }
      const found = findSaved(keys);
      const saved = found && rememberAliases(found, keys);
      if (saved) {
        for (const key of keys) completed.set(key, saved);
        return replay(listener, savedResult(saved));
      }
      // 入队前落盘。进程意外中断后，无法确认是否已提交，必须先核验。
      store.write(keys, { identity: keys[0], keys, state: "running" });
    } catch (error) {
      console.error("[publish-execution] 无法保护发布执行:", error);
      return replay(listener, storeErrorResult());
    }

    entry = { identity: keys[0], keys: new Set(keys), listeners: [listener], result: null, started: false, control: idleControl };
    for (const key of keys) active.set(key, entry);
    function settle(payload) {
      if (entry.result) return entry.result;
      let result = payload || { status: false, nonRetryable: true, confirmationUnknown: true, message: "发布结果待核验" };
      let saved = null;
      if (result.status === true && !result.skipped && !result.confirmationUnknown) {
        result = { ...result, publishedAt: Number(result.publishedAt) || Date.now() };
        saved = { identity: entry.identity, keys: [...entry.keys], state: "success", result: {
          status: true, publishConfirmed: result.publishConfirmed === true,
          message: result.message || "发布成功", publishedAt: result.publishedAt,
        } };
      } else if (result.confirmationUnknown === true) {
        saved = { identity: entry.identity, keys: [...entry.keys], state: "unknown" };
      }
      try { store.write([...entry.keys], saved); }
      catch (error) {
        console.error("[publish-execution] 保存执行结果失败:", error);
        if (!saved) { result = storeErrorResult(); saved = { identity: entry.identity, keys: [...entry.keys], state: "unknown" }; }
      }
      if (saved) for (const key of entry.keys) completed.set(key, saved);
      entry.result = result;
      return result;
    }
    const sharedTransport = {
      reply(channel, payload) {
        if (entry.result) return;
        let next = payload;
        if (channel === "puppeteerFile-done" || channel === "puppeteer-noLogin") {
          next = settle(channel === "puppeteer-noLogin" ? { ...payload, status: false, nonRetryable: true } : payload);
        }
        for (const current of entry.listeners) send(current, channel, next, current !== listener);
      },
    };
    function complete() {
      if (!entry.result) {
        const result = settle(entry.started ? unknownResult() : {
          status: false, nonRetryable: true, message: "发布任务已取消，尚未执行",
        });
        for (const current of entry.listeners) send(current, "puppeteerFile-done", result, current !== listener);
      }
      for (const key of entry.keys) active.delete(key);
      for (const current of entry.listeners) finish(current);
      entry.listeners = [];
    }
    try {
      entry.control = enqueueTask(data, sharedTransport, complete, status => {
        entry.queueStatus = status;
        if (status.queueState === "running") entry.started = true;
        for (const current of entry.listeners) notify(current, status);
      });
    } catch (error) {
      console.error("[publish-execution] 启动发布执行失败:", error);
      entry.started = true;
      complete();
      return idleControl;
    }
    return entry.control;
  }
  function isActive(data) {
    return Boolean(findIn(active, executionKeys(data)));
  }
  return { enqueue, getResult, resolveUnknown, isActive };
}

module.exports = { createPublishExecutionGate, createPublishExecutionStore };
