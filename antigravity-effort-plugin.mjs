// Antigravity CDP 注入守护进程：
// - 自动发现并向 Antigravity 渲染进程注入 injected-plugin.js（快捷键切换、热缓存自动压缩、右键关注、右侧独占插件栏）
// - 通过 CDP Runtime.addBinding 将插件配置与关注列表持久化到 ~/.gemini/antigravity/agy-plugin-data.json
// - 支持 --launch 模式：拉起带 --remote-debugging-port=9222 的 Antigravity，单实例互斥，软件退出后自动结束

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INJECTED_SCRIPT = fs.readFileSync(path.join(__dirname, 'injected-plugin.js'), 'utf8');

const CDP_PORT = 9222;
const CDP_URL = `http://127.0.0.1:${CDP_PORT}/json`;
const LOCK_PORT = 19222;
const POLL_INTERVAL_MS = 2000;
const BINDING_NAME = '__agyPersistPluginData';
const LAUNCH_MODE = process.argv.includes('--launch');
const DATA_FILE = path.join(os.homedir(), '.gemini', 'antigravity', 'agy-plugin-data.json');

const DEFAULT_DATA = {
  hotkeysEnabled: true,
  autoCompactEnabled: true,
  thresholdPercent: 50,
  idleTriggerSeconds: 270,
  sidebarOpen: false,
  sidebarWidth: 300,
  watchedIds: [],
};

const attachedTargets = new Map();
let hasConnected = false;
let missedPolls = 0;

/** 规范化插件配置对象，确保各字段类型与取值范围合法。 */
function normalizePluginData(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const threshold = Number(src.thresholdPercent);
  const idleSec = Number(src.idleTriggerSeconds);
  const width = Number(src.sidebarWidth);
  const watched = Array.isArray(src.watchedIds)
    ? Array.from(new Set(src.watchedIds.filter((id) => typeof id === 'string' && id.length > 0)))
    : DEFAULT_DATA.watchedIds;

  return {
    hotkeysEnabled: typeof src.hotkeysEnabled === 'boolean' ? src.hotkeysEnabled : DEFAULT_DATA.hotkeysEnabled,
    autoCompactEnabled:
      typeof src.autoCompactEnabled === 'boolean' ? src.autoCompactEnabled : DEFAULT_DATA.autoCompactEnabled,
    thresholdPercent: Number.isFinite(threshold) && threshold >= 10 && threshold <= 95 ? threshold : DEFAULT_DATA.thresholdPercent,
    idleTriggerSeconds: Number.isFinite(idleSec) && idleSec >= 30 && idleSec <= 295 ? idleSec : DEFAULT_DATA.idleTriggerSeconds,
    sidebarOpen: typeof src.sidebarOpen === 'boolean' ? src.sidebarOpen : DEFAULT_DATA.sidebarOpen,
    sidebarWidth: Number.isFinite(width) && width >= 240 && width <= 520 ? Math.round(width) : DEFAULT_DATA.sidebarWidth,
    watchedIds: watched,
  };
}

/** 从本地 JSON 文件加载插件持久化数据。 */
function loadPluginData() {
  if (!fs.existsSync(DATA_FILE)) {
    return { ...DEFAULT_DATA, watchedIds: [] };
  }
  const text = fs.readFileSync(DATA_FILE, 'utf8');
  return normalizePluginData(JSON.parse(text));
}

let currentData = loadPluginData();

/** 生成供页面加载前预置初始配置的脚本片段。 */
function buildInitDataScript(data) {
  return `window.__agyInitialPluginData = ${JSON.stringify(data)};`;
}

/** 将最新插件数据写入本地 JSON，并更新所有已连接页面的预置脚本与实时状态。 */
function persistAndSyncData(payloadStr, sourceTargetId) {
  const nextData = normalizePluginData(JSON.parse(payloadStr));
  currentData = nextData;
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(currentData, null, 2), 'utf8');

  const initScript = buildInitDataScript(currentData);
  const syncExpr = `window.__agyApplyPluginData && window.__agyApplyPluginData(${JSON.stringify(currentData)});`;

  for (const [targetId, conn] of attachedTargets.entries()) {
    if (conn.ws.readyState !== WebSocket.OPEN) continue;
    conn.refreshInitDataScript(initScript);
    if (targetId !== sourceTargetId) {
      conn.send('Runtime.evaluate', { expression: syncExpr });
    }
  }
}

/** 通过 CDP WebSocket 向指定页面注册持久化绑定、注入插件脚本并监听断连。 */
function attachTarget(target) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let nextId = 1;
  let dataScriptId = null;
  const pendingCallbacks = new Map();

  const send = (method, params = {}, onResult) => {
    const id = nextId++;
    if (onResult) pendingCallbacks.set(id, onResult);
    ws.send(JSON.stringify({ id, method, params }));
    return id;
  };

  /** 刷新页面重载时生效的初始数据预置脚本。 */
  const refreshInitDataScript = (initScript) => {
    if (dataScriptId) {
      send('Page.removeScriptToEvaluateOnNewDocument', { identifier: dataScriptId });
      dataScriptId = null;
    }
    send('Page.addScriptToEvaluateOnNewDocument', { source: initScript }, (result) => {
      if (result?.identifier) dataScriptId = result.identifier;
    });
  };

  const conn = { ws, send, refreshInitDataScript };
  attachedTargets.set(target.id, conn);

  ws.addEventListener('open', () => {
    send('Page.enable');
    send('Runtime.enable');
    send('Runtime.addBinding', { name: BINDING_NAME });

    const initScript = buildInitDataScript(currentData);
    refreshInitDataScript(initScript);
    send('Page.addScriptToEvaluateOnNewDocument', { source: INJECTED_SCRIPT });

    const fullEval = `${initScript}\n${INJECTED_SCRIPT}`;
    send('Runtime.evaluate', { expression: fullEval, returnByValue: true }, (result) => {
      const status = result?.result?.value;
      console.log(`[已连接] ${target.title} (${status})`);
    });
  });

  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pendingCallbacks.has(msg.id)) {
      const cb = pendingCallbacks.get(msg.id);
      pendingCallbacks.delete(msg.id);
      cb(msg.result);
      return;
    }
    if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === BINDING_NAME) {
      persistAndSyncData(msg.params.payload, target.id);
    }
  });

  ws.addEventListener('close', () => {
    attachedTargets.delete(target.id);
    console.log(`[已断开] ${target.title}`);
  });

  ws.addEventListener('error', () => {
    attachedTargets.delete(target.id);
  });
}

/** 轮询本地 CDP 端口，发现并注入所有 Antigravity 窗口；启动模式下软件退出后自动结束自身。 */
async function scanAndAttach(lockServer) {
  try {
    const res = await fetch(CDP_URL);
    const targets = await res.json();
    hasConnected = true;
    missedPolls = 0;

    for (const target of targets) {
      const isAppPage =
        target.type === 'page' &&
        target.webSocketDebuggerUrl &&
        (target.url.startsWith('http://127.0.0.1:') || target.url.startsWith('http://localhost:'));
      if (isAppPage && !attachedTargets.has(target.id)) {
        attachTarget(target);
      }
    }
  } catch {
    if (LAUNCH_MODE && hasConnected) {
      missedPolls += 1;
      if (missedPolls >= 2) {
        lockServer?.close();
        process.exit(0);
      }
    }
  }
}

/** 按当前操作系统以独立进程方式带调试端口启动 Antigravity。 */
function launchAntigravity() {
  const debugArg = `--remote-debugging-port=${CDP_PORT}`;
  let child;

  if (process.platform === 'win32') {
    const exePath = path.join(
      process.env.LOCALAPPDATA,
      'Programs',
      'antigravity',
      'Antigravity.exe'
    );
    child = spawn(exePath, [debugArg], { detached: true, stdio: 'ignore' });
  } else if (process.platform === 'darwin') {
    const appCandidates = [
      '/Applications/Antigravity.app',
      path.join(os.homedir(), 'Applications', 'Antigravity.app'),
    ];
    const appTarget = appCandidates.find((p) => fs.existsSync(p)) || 'Antigravity';
    child = spawn('open', ['-a', appTarget, '--args', debugArg], {
      detached: true,
      stdio: 'ignore',
    });
  } else {
    child = spawn('antigravity', [debugArg], { detached: true, stdio: 'ignore' });
  }

  child.unref();
}

/** 启动守护逻辑，在 --launch 模式下先拉起软件并通过本地端口锁保证单实例运行。 */
function main() {
  if (LAUNCH_MODE) {
    launchAntigravity();
  }

  const lockServer = net.createServer();
  lockServer.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      process.exit(0);
    }
    throw err;
  });

  lockServer.listen(LOCK_PORT, '127.0.0.1', () => {
    console.log(
      `Antigravity 插件守护已启动（监听 127.0.0.1:${CDP_PORT}，数据文件：${DATA_FILE}）`
    );
    scanAndAttach(lockServer);
    setInterval(() => scanAndAttach(lockServer), POLL_INTERVAL_MS);
  });
}

main();
