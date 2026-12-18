// Antigravity CDP 注入插件：
// - Ctrl+Left / Ctrl+Right：循环切换当前模型的思考强度（不切模型）
// - Ctrl+Up / Ctrl+Down：按菜单顺序上下循环切换模型（尽量保持当前思考强度）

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

  const COMMIT_DELAY_MS = 1000;
  let lastEffortKey = null;
  let pendingState = null;
  let commitTimer = null;

  // 获取当前基准模型（防抖等待期间优先取上次预览的目标模型，保证连按连续递进）
  function getEffectiveCurrent(btn, ctx) {
    if (pendingState && pendingState.btn === btn && pendingState.target) {
      return pendingState.target;
    }
    return ctx.selectedModel;
  }

  // 在按钮 DOM 上 0ms 实时预览目标模型图标、名称与思考强度（不增删节点，保持 React DOM 兼容）
  function previewOnButton(btn, target) {
    const raw = String(target.label || '');
    const m = raw.match(/^(.*?)\\s*\\(([^)]+)\\)\\s*$/);
    const baseName = m ? m[1] : raw;
    const effortRaw = m ? m[2] : '';
    const effortText = effortRaw === 'XHigh' ? 'Extra High' : effortRaw;
    const fullDisplay = effortText ? baseName + ' ' + effortText : baseName;

    const img = btn.querySelector('img[data-testid="model-selector-icon"]');
    if (img && target.iconDetails && target.iconDetails.uri) {
      img.src = target.iconDetails.uri;
    }

    const labelSpan = btn.querySelector('[data-testid="model-selector-trigger-label"]');
    if (labelSpan && labelSpan.firstChild && labelSpan.firstChild.nodeType === 3) {
      labelSpan.firstChild.nodeValue = baseName;
      const effortSpan = labelSpan.querySelector('span');
      if (effortSpan && effortSpan.firstChild && effortSpan.firstChild.nodeType === 3) {
        effortSpan.firstChild.nodeValue = effortText ? ' ' + effortText : '';
      }
    }

    btn.setAttribute('data-model-label', fullDisplay);
  }

  // 立即将暂存的目标模型真正提交给 React 状态与后台（单次落盘）
  function flushPending() {
    if (!pendingState) return;
    if (commitTimer) {
      clearTimeout(commitTimer);
      commitTimer = null;
    }
    const { btn, target } = pendingState;
    pendingState = null;
    if (!btn.isConnected) return;
    const ctx = findModelContext(btn);
    if (ctx && ctx.selectedModel.value !== target.value) {
      ctx.setSelectedModel(target);
      console.log('[AgySwitcher][Committed]', target.label);
    }
  }

  // 更新按钮实时预览并重置 1s 防抖提交定时器
  function scheduleCommit(btn, target) {
    if (pendingState && pendingState.btn !== btn) {
      flushPending();
    }
    pendingState = { btn, target };
    previewOnButton(btn, target);
    if (commitTimer) clearTimeout(commitTimer);
    commitTimer = setTimeout(flushPending, COMMIT_DELAY_MS);
  }

  // 循环切换当前模型的思考强度（delta: +1 往高档切，-1 往低档切；不切换模型）
  function cycleThinkingEffort(delta = 1) {
    const btn = findActiveModelButton();
    if (!btn) return null;
    const ctx = findModelContext(btn);
    if (!ctx) return null;

    const current = getEffectiveCurrent(btn, ctx);
    const entry = findEffortEntry(ctx.effortIndex, current.value);
    if (!entry) return null;

    const entries = Array.from(entry.effortMap.entries()).filter(([, opt]) => opt && !opt.disabled);
    const idx = entries.findIndex(([, opt]) => opt.value === current.value);
    if (idx === -1 || entries.length <= 1) return null;

    const [nextKey, next] = entries[(idx + delta + entries.length) % entries.length];
    lastEffortKey = nextKey;
    scheduleCommit(btn, next);
    return { from: current.label, to: next.label };
  }

  // 按菜单顺序上下循环切换常规模型（排除 Orchestrator，delta: +1 下一个，-1 上一个），并尽量保留当前思考强度档位
  function cycleModel(delta = 1) {
    const btn = findActiveModelButton();
    if (!btn) return null;
    const ctx = findModelContext(btn);
    if (!ctx || !Array.isArray(ctx.groups)) return null;

    const isOrchestrator = (opt) =>
      String(opt.label || '').startsWith('Orchestrator') ||
      String(opt.modelId || '').includes('orchestrator');

    const models = ctx.groups
      .flatMap((g) => (Array.isArray(g.options) ? g.options : []))
      .filter((opt) => opt && !opt.disabled && !isOrchestrator(opt));
    if (models.length <= 1) return null;

    const current = getEffectiveCurrent(btn, ctx);
    const currentEntry = findEffortEntry(ctx.effortIndex, current.value);
    if (currentEntry) lastEffortKey = currentEntry.effortKey;

    const idx = models.findIndex((opt) => {
      if (opt.value === current.value) return true;
      if (currentEntry) {
        const optEntry = findEffortEntry(ctx.effortIndex, opt.value);
        if (optEntry && optEntry.family === currentEntry.family) return true;
      }
      return false;
    });

    const baseIdx = idx === -1 ? (delta > 0 ? -1 : 0) : idx;
    const nextRep = models[(baseIdx + delta + models.length) % models.length];
    let target = nextRep;

    // 切到目标模型时尽量保持原来的思考强度；若无该档位（如 XHigh -> High）则就近降级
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

    scheduleCommit(btn, target);
    return { from: current.label, to: target.label };
  }

  function onKeyDown(e) {
    if (e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey) {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        const res = cycleThinkingEffort(e.key === 'ArrowRight' ? 1 : -1);
        if (res) console.log('[AgySwitcher][Preview][Effort]', res.from, '->', res.to);
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        const res = cycleModel(e.key === 'ArrowDown' ? 1 : -1);
        if (res) console.log('[AgySwitcher][Preview][Model]', res.from, '->', res.to);
        return;
      }
    }
    // 1s 防抖期间若按下回车/打字等其他非纯修饰键，立即同步提交模型再放行事件
    if (pendingState && !['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) {
      flushPending();
    }
  }

  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('pointerdown', flushPending, true);
  window.__agyCycleThinkingEffort = cycleThinkingEffort;
  window.__agyCycleModel = cycleModel;
  window.__agyFlushPending = flushPending;
  window.__agyEffortSwitcherInstalled = true;
  window.__agySwitcherCleanup = () => {
    flushPending();
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('pointerdown', flushPending, true);
  };

  return 'installed-v4';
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
      `Antigravity 快捷键插件已启动（监听 127.0.0.1:${CDP_PORT}）：Ctrl+左右切思考强度，Ctrl+上下切模型`
    );
    scanAndAttach(lockServer);
    setInterval(() => scanAndAttach(lockServer), POLL_INTERVAL_MS);
  });
}

main();
