// Antigravity CDP 注入插件：
// - Ctrl+Tab：循环切换当前模型的思考强度（不切模型）
// - Shift+Tab：按菜单顺序循环切换模型（尽量保持当前思考强度）

import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';

const CDP_PORT = 9222;
const CDP_URL = `http://127.0.0.1:${CDP_PORT}/json`;
const LOCK_PORT = 19222;
const POLL_INTERVAL_MS = 2000;
const LAUNCH_MODE = process.argv.includes('--launch');
const ANTIGRAVITY_EXE = path.join(
  process.env.LOCALAPPDATA,
  'Programs',
  'antigravity',
  'Antigravity.exe'
);

// 注入到 Antigravity 渲染进程的脚本（支持热更新替换旧监听器）
const INJECTED_SCRIPT = `(() => {
  if (typeof window.__agySwitcherCleanup === 'function') {
    window.__agySwitcherCleanup();
  }

  // 找到当前激活对话窗格对应的模型选择按钮
  function findActiveModelButton() {
    const selector = 'button[data-testid="model-selector-trigger"]';
    let el = document.activeElement;
    while (el && el !== document.body) {
      const btn = el.querySelector && el.querySelector(selector);
      if (btn) return btn;
      el = el.parentElement;
    }
    return document.querySelector(selector);
  }

  // 沿 React Fiber 向上查找模型选择器上下文
  function findModelContext(btn) {
    const fiberKey = Object.keys(btn).find((k) => k.startsWith('__reactFiber'));
    if (!fiberKey) return null;
    let cur = btn[fiberKey];
    while (cur) {
      const val = cur.memoizedProps && cur.memoizedProps.value;
      if (val && val.selectedModel && typeof val.setSelectedModel === 'function' && val.effortIndex instanceof Map) {
        return val;
      }
      cur = cur.return;
    }
    return null;
  }

  // 在 effortIndex 中定位指定 model value 所属的家族与当前思考强度
  function findEffortEntry(effortIndex, modelValue) {
    for (const [family, effortMap] of effortIndex.entries()) {
      if (!(effortMap instanceof Map)) continue;
      for (const [effortKey, opt] of effortMap.entries()) {
        if (opt && opt.value === modelValue) {
          return { family, effortKey, effortMap };
        }
      }
    }
    return null;
  }

  let lastEffortKey = null;

  // 循环切换当前模型的思考强度（不切换模型）
  function cycleThinkingEffort() {
    const btn = findActiveModelButton();
    if (!btn) return null;
    const ctx = findModelContext(btn);
    if (!ctx) return null;

    const entry = findEffortEntry(ctx.effortIndex, ctx.selectedModel.value);
    if (!entry) return null;

    const entries = Array.from(entry.effortMap.entries()).filter(([, opt]) => opt && !opt.disabled);
    const idx = entries.findIndex(([, opt]) => opt.value === ctx.selectedModel.value);
    if (idx === -1 || entries.length <= 1) return null;

    const [nextKey, next] = entries[(idx + 1) % entries.length];
    lastEffortKey = nextKey;
    ctx.setSelectedModel(next);
    return { from: ctx.selectedModel.label, to: next.label };
  }

  // 按菜单顺序循环切换模型，并尽量保留当前（或最近一次）思考强度档位
  function cycleModel() {
    const btn = findActiveModelButton();
    if (!btn) return null;
    const ctx = findModelContext(btn);
    if (!ctx || !Array.isArray(ctx.groups)) return null;

    const models = ctx.groups
      .flatMap((g) => (Array.isArray(g.options) ? g.options : []))
      .filter((opt) => opt && !opt.disabled);
    if (models.length <= 1) return null;

    const current = ctx.selectedModel;
    const currentEntry = findEffortEntry(ctx.effortIndex, current.value);
    if (currentEntry) lastEffortKey = currentEntry.effortKey;
    const isCurrentOrchestrator = String(current.label || '').startsWith('Orchestrator');

    const idx = models.findIndex((opt) => {
      if (opt.value === current.value) return true;
      if (currentEntry) {
        const optEntry = findEffortEntry(ctx.effortIndex, opt.value);
        if (optEntry && optEntry.family === currentEntry.family) return true;
      }
      if (isCurrentOrchestrator && String(opt.label || '').startsWith('Orchestrator')) return true;
      return false;
    });

    const nextRep = models[(idx + 1) % models.length];
    let target = nextRep;

    // 切到下一个模型时尽量保持原来的思考强度；若无该档位（如 XHigh -> High）则就近降级
    const desiredEffort = currentEntry ? currentEntry.effortKey : lastEffortKey;
    if (desiredEffort) {
      const nextEntry = findEffortEntry(ctx.effortIndex, nextRep.value);
      if (nextEntry) {
        const fallbackOrder = ['xhigh', 'high', 'medium', 'low'];
        const start = fallbackOrder.indexOf(desiredEffort);
        const candidates = start !== -1 ? fallbackOrder.slice(start) : [desiredEffort];
        for (const key of candidates) {
          const matched = nextEntry.effortMap.get(key);
          if (matched && !matched.disabled) {
            target = matched;
            break;
          }
        }
      }
    }

    ctx.setSelectedModel(target);
    return { from: current.label, to: target.label };
  }

  function onKeyDown(e) {
    if (e.key !== 'Tab' || e.altKey || e.metaKey) return;
    if (e.ctrlKey && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      const res = cycleThinkingEffort();
      if (res) console.log('[AgySwitcher][Effort]', res.from, '->', res.to);
    } else if (e.shiftKey && !e.ctrlKey) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      const res = cycleModel();
      if (res) console.log('[AgySwitcher][Model]', res.from, '->', res.to);
    }
  }

  window.addEventListener('keydown', onKeyDown, true);
  window.__agyCycleThinkingEffort = cycleThinkingEffort;
  window.__agyCycleModel = cycleModel;
  window.__agyEffortSwitcherInstalled = true;
  window.__agySwitcherCleanup = () => {
    window.removeEventListener('keydown', onKeyDown, true);
  };

  return 'installed-v2';
})();`;

const attachedTargets = new Map();
let hasConnected = false;
let missedPolls = 0;

/** 通过 CDP WebSocket 向指定页面注入快捷键脚本并监听断连。 */
function attachTarget(target) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  attachedTargets.set(target.id, ws);

  let nextId = 1;
  const send = (method, params = {}) => {
    const id = nextId++;
    ws.send(JSON.stringify({ id, method, params }));
    return id;
  };

  ws.addEventListener('open', () => {
    send('Page.enable');
    send('Page.addScriptToEvaluateOnNewDocument', { source: INJECTED_SCRIPT });
    const evalId = send('Runtime.evaluate', { expression: INJECTED_SCRIPT, returnByValue: true });
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id === evalId) {
        const status = msg.result?.result?.value;
        console.log(`[已连接] ${target.title} (${status})`);
      }
    });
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

/** 以独立进程方式带调试端口启动 Antigravity。 */
function launchAntigravity() {
  const child = spawn(ANTIGRAVITY_EXE, [`--remote-debugging-port=${CDP_PORT}`], {
    detached: true,
    stdio: 'ignore',
  });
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
      `Antigravity 快捷键插件已启动（监听 127.0.0.1:${CDP_PORT}）：Ctrl+Tab 切思考强度，Shift+Tab 切模型`
    );
    scanAndAttach(lockServer);
    setInterval(() => scanAndAttach(lockServer), POLL_INTERVAL_MS);
  });
}

main();
