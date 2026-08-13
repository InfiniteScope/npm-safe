/**
 * Node.js extension for the npm-safe Neutralinojs desktop app.
 *
 * Bridges the Neutralinojs frontend with the @npm-safe/core engine via
 * WebSocket IPC. The engine runs entirely inside this extension process,
 * which is spawned by the Neutralinojs main process at startup.
 *
 * Protocol:
 *   frontend -> extension: { "event": "<method>", "data": <params> }
 *   extension -> frontend: { "event": "<method>:response", "data": <result> }
 *   extension -> frontend: { "event": "<method>:error", "data": { message } }
 *
 * 中文说明：本文件是 npm-safe Neutralinojs 桌面应用的 Node.js 扩展进程入口。
 * 它通过 WebSocket IPC 在前端与 @npm-safe/core 引擎之间建立桥梁：引擎完全运行
 * 在此扩展进程中，该进程由 Neutralinojs 主进程在启动时创建。
 * 通信协议：
 *   前端 -> 扩展： { "event": "<method>", "data": <params> }
 *   扩展 -> 前端： { "event": "<method>:response", "data": <result> }
 *   扩展 -> 前端： { "event": "<method>:error", "data": { message } }
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { NpmSafeEngine, DatabaseManager, CacheManager } from "@npm-safe/core";

// ---------------------------------------------------------------------------
// Startup: read connectivity info passed via stdin by the Neutralinojs server
// ---------------------------------------------------------------------------
// 启动阶段：从标准输入读取 Neutralinojs 服务器传入的连接信息
// ---------------------------------------------------------------------------

// 解析 stdin 传入的 JSON，获取端口、令牌与扩展 ID 等连接参数。
const processInput = JSON.parse(fs.readFileSync(process.stdin.fd, "utf8"));
const NL_PORT = processInput.nlPort;
const NL_TOKEN = processInput.nlToken;
const NL_CTOKEN = processInput.nlConnectToken;
const NL_EXTID = processInput.nlExtensionId;

// ---------------------------------------------------------------------------
// Engine lifecycle
// ---------------------------------------------------------------------------
// 引擎生命周期管理
// ---------------------------------------------------------------------------

// 引擎数据库文件统一存放在用户主目录下的 .npm-safe 目录中。
const DB_PATH = path.join(os.homedir(), ".npm-safe", "npm-safe.db");

/**
 * Read the persisted `proxy` setting so the desktop app honours the same
 * configuration as the CLI (proxy resolution: persisted setting > env).
 *
 * 中文说明：读取已持久化的 `proxy` 设置，使桌面应用与 CLI 使用相同的
 * 代理配置（代理解析优先级：持久化设置 > 环境变量）。
 */
async function readPersistedProxy() {
  try {
    // 打开数据库读取缓存中的代理设置，读取完毕后立即关闭连接。
    const dbm = new DatabaseManager(DB_PATH);
    try {
      const cache = new CacheManager(dbm);
      return (await cache.getSetting("proxy")) ?? undefined;
    } finally {
      dbm.close();
    }
  } catch {
    return undefined;
  }
}

const engine = new NpmSafeEngine({
  dbPath: DB_PATH,
  proxy: await readPersistedProxy(),
});

// ---------------------------------------------------------------------------
// WebSocket connection to the Neutralinojs server
// ---------------------------------------------------------------------------
// 与 Neutralinojs 服务器建立 WebSocket 连接
// ---------------------------------------------------------------------------

// 携带扩展 ID 与连接令牌建立 WS 连接。
const ws = new WebSocket(
  `ws://localhost:${NL_PORT}?extensionId=${NL_EXTID}&connectToken=${NL_CTOKEN}`,
);

ws.onopen = () => {
  log("Connected to Neutralinojs server");
  // Notify the frontend that the engine is ready so it can hydrate
  // persisted user preferences (theme, last tab) from the settings table.
  // 通知前端引擎已就绪，前端据此从设置表中恢复持久化的用户偏好（主题、上次标签页）。
  send("engineReady", {});
};

ws.onclose = async () => {
  log("Connection closed, shutting down");
  try {
    // 连接关闭时释放引擎资源并退出进程。
    engine.close();
  } catch {
    // already closed
    // 引擎可能已经关闭，忽略重复关闭的异常。
  }
  process.exit(0);
};

ws.onerror = (err) => {
  log(`WebSocket error: ${err.message ?? err}`, "ERROR");
};

// ---------------------------------------------------------------------------
// Message dispatch
// ---------------------------------------------------------------------------
// 消息分发：将前端发来的方法调用路由到引擎
// ---------------------------------------------------------------------------

// 白名单：仅处理列表中的方法名，其余消息一律忽略，防止意外调用。
const SUPPORTED_METHODS = new Set([
  "checkPackage",
  "searchPackages",
  "getWatchlist",
  "addToWatchlist",
  "removeFromWatchlist",
  "refreshPackage",
  "refreshAll",
  "getSetting",
  "setSetting",
  "getHistory",
  "addHistory",
  "clearHistory",
  "listRules",
  "setRuleEnabled",
  "setRuleSeverity",
  "setRuleOptions",
  "loadRulePlugins",
  "getLlmStatus",
  "setLlmConfig",
  "testLlmConnection",
]);

const HISTORY_DIR = path.join(os.homedir(), ".npm-safe");
const HISTORY_FILE = path.join(HISTORY_DIR, "history.json");

// One-time migration: the pre-database builds stored check history in
// history.json. Import it into the shared check_history table (which the CLI
// also writes) and remove the legacy file.
// 一次性迁移：数据库版本之前的构建把检查历史存放在 history.json 中。
// 此处将其导入共享的 check_history 表（CLI 也写入该表）并删除旧文件。
async function migrateLegacyHistory() {
  try {
    // 若数据库已有历史记录，则跳过迁移。
    const current = await engine.getCheckHistory(1);
    if (current.length > 0) return;
    if (!fs.existsSync(HISTORY_FILE)) return;
    // 逐条校验并写入合法的历史条目，最后删除遗留文件。
    const legacy = JSON.parse(fs.readFileSync(HISTORY_FILE, "utf8"));
    if (!Array.isArray(legacy)) return;
    for (const entry of legacy) {
      if (!entry?.packageName) continue;
      await engine.recordHistoryEntry({
        packageName: entry.packageName,
        level: entry.level ?? "unknown",
        score: typeof entry.score === "number" ? entry.score : 0,
        timestamp: entry.timestamp ?? new Date().toISOString(),
      });
    }
    fs.rmSync(HISTORY_FILE, { force: true });
    log(`Migrated ${legacy.length} legacy history entries into the database`);
  } catch (err) {
    log(`migrateLegacyHistory failed: ${err.message}`, "ERROR");
  }
}

ws.onmessage = (event) => {
  const msg = JSON.parse(event.data);
  // Skip native method responses (e.g. ACKs for our own app.broadcast calls).
  // 跳过原生方法响应（例如我们自己发起的 app.broadcast 调用的 ACK）。
  if (msg.method) return;
  const method = msg.event;
  // Ignore framework-internal events (appClientConnect, clientConnect, ...).
  // 忽略框架内部事件（appClientConnect、clientConnect 等）。
  if (!method || !SUPPORTED_METHODS.has(method)) return;
  const data = msg.data;
  void handle(method, data);
};

async function handle(method, data) {
  // 为每次调用生成请求 ID，用于将响应与前端请求一一对应。
  const requestId = data?._requestId ?? crypto.randomUUID();
  try {
    const result = await invoke(method, data);
    send(`${method}:response`, { requestId, result });
  } catch (err) {
    // 调用失败时回传错误消息，前端据此展示失败原因。
    const message = err instanceof Error ? err.message : String(err);
    log(`invoke ${method} failed: ${message}`, "ERROR");
    send(`${method}:error`, { requestId, message });
  }
}

function log(message, type = "INFO") {
  // 将日志同时追加写入临时目录的日志文件并输出到控制台。
  const line = `[${NL_EXTID}] ${type} ${message}\n`;
  try {
    fs.appendFileSync(path.join(os.tmpdir(), "npmsafe-extension.log"), line);
  } catch {
    // ignore
    // 日志写入失败不影响主流程。
  }
  console.log(line.trimEnd());
}

async function invoke(method, data) {
  // 按方法名分发到引擎对应的 API 调用。
  switch (method) {
    case "checkPackage": {
      // 检查包并保存扫描历史（仅当包存在且有安全评估结果时）。
      const result = await engine.checkPackage(data.name);
      if (result.exists && result.security) {
        await engine.recordCheckHistory(result);
      }
      return result;
    }
    case "searchPackages":
      return await engine.searchPackages(data.query, data.size ?? 20);
    case "getWatchlist":
      return await engine.getWatchlist();
    case "addToWatchlist": {
      // 先验证包存在，再添加到关注列表，避免记录无效包名。
      const result = await engine.checkPackage(data.name);
      if (!result.exists) {
        throw new Error(`Package not found: ${data.name}`);
      }
      await engine.addToWatchlist(data.name);
      return null;
    }
    case "removeFromWatchlist":
      await engine.removeFromWatchlist(data.name);
      return null;
    case "refreshPackage":
      await engine.refreshPackage(data.name);
      return null;
    case "refreshAll":
      await engine.refreshAll();
      return null;
    case "getSetting":
      return await engine.getSetting(data.key);
    case "setSetting":
      await engine.setSetting(data.key, data.value);
      return null;
    case "getHistory":
      // 查询历史前先执行一次遗留数据迁移，保证新旧版本数据一致。
      await migrateLegacyHistory();
      return await engine.getCheckHistory();
    case "addHistory":
      await engine.recordHistoryEntry({
        packageName: data.packageName,
        level: data.level,
        score: data.score,
        timestamp: data.timestamp ?? new Date().toISOString(),
      });
      return null;
    case "clearHistory":
      await engine.clearCheckHistory();
      fs.rmSync(HISTORY_FILE, { force: true });
      return null;
    case "listRules":
      return engine.listRules();
    case "setRuleEnabled":
      engine.setRuleEnabled(data.ruleId, data.enabled);
      return null;
    case "setRuleSeverity":
      engine.setRuleSeverity(data.ruleId, data.severity);
      return null;
    case "setRuleOptions":
      engine.setRuleOptions(data.ruleId, data.options);
      return null;
    case "loadRulePlugins":
      return await engine.loadRulePlugins(data.dir);
    case "getLlmStatus":
      return engine.getLlmStatus();
    case "setLlmConfig":
      engine.setLlmConfig(data);
      return null;
    case "testLlmConnection":
      return await engine.testLlmConnection();
    default:
      throw new Error(`Unknown method: ${method}`);
  }
}

function send(event, data) {
  // 通过 app.broadcast 把事件广播给前端，附带访问令牌完成鉴权。
  ws.send(
    JSON.stringify({
      id: crypto.randomUUID(),
      method: "app.broadcast",
      accessToken: NL_TOKEN,
      data: { event, data },
    }),
  );
}
