// server/modules/store.js
// 作用：全局单例 Trace Store（防止 app.js/tools/index.js 各自 new 一个内存库）

import { createTraceStore } from "./trace-store.js";

// 用 globalThis 防止在开发环境/重复导入时生成多个实例
const KEY = "__JOYKEEP_SINGLETON_STORE__";

export const store = globalThis[KEY] || (globalThis[KEY] = createTraceStore({ dataDir: "server/data" }));

export default store;
