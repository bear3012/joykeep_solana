// server/modules/logger-ui.js
// 作用：把业务事件统一写入 Trace Store，并补齐 intentId/targetId/时间戳等字段
// 这是 UI/审计的“桥梁”，测试也依赖它存在

import crypto from "crypto";

export function createLogger({ store, intentId, targetId }) {
  if (!store) throw new Error("createLogger: missing store");
  if (!intentId) throw new Error("createLogger: missing intentId");
  if (!targetId) throw new Error("createLogger: missing targetId");

  // 兼容不同 store 实现：优先用 addTrace，其次用 appendTrace
  const writeTrace =
    typeof store.addTrace === "function"
      ? store.addTrace.bind(store)
      : typeof store.appendTrace === "function"
        ? store.appendTrace.bind(store)
        : null;

  if (!writeTrace) {
    throw new Error("TraceStore 缺少 addTrace/appendTrace 方法，logger-ui 无法写入");
  }

  return {
    trace: ({ type, amount = "0.00", meta = {}, status = "TRACE_CONFIRMED", txHash = "" }) => {
      const t = {
        traceId: "t_" + crypto.randomUUID(),
        ts: Date.now(),
        status,
        txHash,
        meta,
        intentId,
        targetId,
        type,
        amount,
      };
      writeTrace(t);
      return t;
    },
  };
}
