(() => {
  if (typeof window.__agySwitcherCleanup === 'function') {
    window.__agySwitcherCleanup();
  }

  const COMMIT_DELAY_MS = 1000;
  const MAX_IDLE_WINDOW_SEC = 300;
  const MONITOR_INTERVAL_MS = 2000;
  const MIN_SIDEBAR_WIDTH = 240;
  const MAX_SIDEBAR_WIDTH = 520;
  const IS_MAC = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

  const DEFAULT_DATA = {
    hotkeysEnabled: true,
    autoCompactEnabled: true,
    thresholdPercent: 50,
    idleTriggerSeconds: 270,
    sidebarOpen: false,
    sidebarWidth: 300,
    watchedIds: [],
  };

  /** 从守护进程预置的初始数据初始化插件状态。 */
  function createInitialData() {
    const raw = window.__agyInitialPluginData;
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
      ...DEFAULT_DATA,
      ...src,
      watchedIds: Array.isArray(src.watchedIds) ? Array.from(new Set(src.watchedIds)) : [],
    };
  }

  const pluginData = createInitialData();

  /** 通过 CDP 绑定将最新配置与关注列表持久化到本地 JSON 文件。 */
  function savePluginData() {
    if (typeof window.__agyPersistPluginData === 'function') {
      window.__agyPersistPluginData(JSON.stringify(pluginData));
    }
  }

  let lastEffortKey = null;
  let pendingState = null;
  let commitTimer = null;

  // 缓存本次会话期间观测到的各对话上下文占用信息
  const trackedUsage = new Map();
  // 维护已关注对话的后台实时状态订阅（重启后无需点开对话也能读取占用）
  const watchedSubscriptions = new Map();
  // 记录每个对话已触发自动压缩时的 stepCount，防止同一轮重复触发
  const compactedAtStep = new Map();
  // 正在发送压缩请求中的对话集合
  const compactingIds = new Set();
  // 最近操作日志
  const logs = [];

  /** 记录一条插件日志并刷新侧栏动态区。 */
  function pushLog(text) {
    const now = new Date();
    const ts = now.toTimeString().slice(0, 8);
    logs.unshift({ ts, text });
    if (logs.length > 15) logs.length = 15;
    console.log('[AgyPlugin]', ts, text);
    if (pluginData.sidebarOpen) {
      renderDynamicSection();
    }
  }

  /** 在页面右下角显示 2.5 秒轻量提示。 */
  function showToast(text) {
    const toast = document.createElement('div');
    toast.textContent = text;
    toast.style.cssText = [
      'position:fixed',
      'right:18px',
      'bottom:58px',
      'z-index:2147483646',
      'padding:6px 12px',
      'border-radius:8px',
      'font-size:12px',
      'background:var(--card, #1e1e1e)',
      'color:var(--foreground, #eee)',
      'border:1px solid var(--border, rgba(128,128,128,0.3))',
      'box-shadow:0 4px 14px rgba(0,0,0,0.25)',
      'pointer-events:none',
      'opacity:0',
      'transition:opacity 0.18s ease',
    ].join(';');
    document.body.appendChild(toast);
    requestAnimationFrame(() => {
      toast.style.opacity = '1';
    });
    setTimeout(() => {
      toast.style.opacity = '0';
      setTimeout(() => toast.remove(), 200);
    }, 2500);
  }

  // ==================== React Fiber 服务提取 ====================

  /** 找到当前激活对话窗格对应的模型选择按钮。 */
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

  /** 从指定节点或根容器沿 React Fiber 提取内部上下文服务。 */
  function findCoreServices(anchorEl) {
    const el =
      anchorEl ||
      document.querySelector('button[data-testid="model-selector-trigger"]') ||
      document.querySelector('#root > *');
    if (!el) return {};
    const fiberKey = Object.keys(el).find((k) => k.startsWith('__reactFiber'));
    if (!fiberKey) return {};

    let cur = el[fiberKey];
    let modelCtx = null;
    let store = null;
    let agentSvc = null;
    let stateMgr = null;
    let router = null;

    while (cur) {
      const val = cur.memoizedProps && cur.memoizedProps.value;
      if (val && typeof val === 'object') {
        if (!modelCtx && val.selectedModel && typeof val.setSelectedModel === 'function' && val.effortIndex instanceof Map) {
          modelCtx = val;
        }
        if (!store && val.store && typeof val.store.getState === 'function') {
          store = val.store;
        }
        if (!agentSvc && typeof val.sendUserCascadeMessage === 'function') {
          agentSvc = val;
        }
        if (!stateMgr && typeof val.peek === 'function' && typeof val.subscribe === 'function' && val._factory) {
          stateMgr = val;
        }
        if (!router && typeof val.navigate === 'function' && val.state && val.history) {
          router = val;
        }
      }
      cur = cur.return;
    }
    return { modelCtx, store, agentSvc, stateMgr, router };
  }

  /** 通过 Antigravity 内置路由无刷新切换到指定对话。 */
  function openConversation(cid) {
    flushPending();
    const { router, store } = findCoreServices();
    if (!router) return;

    const activeTabId = store?.getState?.()?.sidePanelV2?.conversationPanes?.[cid]?.activeTabId;
    router.navigate({
      to: '/c/$cascadeId',
      params: { cascadeId: cid },
      search: (prev) => {
        const next = { ...prev };
        delete next.q;
        delete next.message;
        delete next.sideThread;
        delete next.panel;
        delete next.customizationsLocationId;
        delete next.template;
        delete next.focused;
        delete next.skipBattleRedirect;
        if (activeTabId && activeTabId !== 'overview') {
          next.tab = activeTabId;
        } else {
          delete next.tab;
        }
        return next;
      },
    });
    setTimeout(() => {
      if (pluginData.sidebarOpen) renderDynamicSection();
    }, 120);
  }

  /** 从 stateMgr 内部 Map 收集所有已加载或已订阅对话的实时状态。 */
  function readLoadedAgentStates(stateMgr) {
    const result = new Map();
    if (!stateMgr) return result;
    for (const k of Object.keys(stateMgr)) {
      const maybeMap = stateMgr[k];
      if (maybeMap instanceof Map) {
        for (const [cid, entry] of maybeMap.entries()) {
          const st = entry?.provider?.getState?.() || entry?.underlyingProvider?.getState?.();
          if (st) result.set(cid, st);
        }
      }
    }
    return result;
  }

  // ==================== 快捷键切模型 / 切思考强度（0ms 预览 + 1s 防抖） ====================

  /** 在 effortIndex 中定位指定 model value 所属的家族与当前思考强度。 */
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

  /** 获取当前基准模型（防抖期间优先取上次预览目标）。 */
  function getEffectiveCurrent(btn, ctx) {
    if (pendingState && pendingState.btn === btn && pendingState.target) {
      return pendingState.target;
    }
    return ctx.selectedModel;
  }

  /** 在按钮 DOM 上 0ms 实时预览目标模型图标、名称与思考强度。 */
  function previewOnButton(btn, target) {
    const raw = String(target.label || '');
    const m = raw.match(/^(.*?)\s*\(([^)]+)\)\s*$/);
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

  /** 立即将防抖暂存的目标模型提交给 React 与后台。 */
  function flushPending() {
    if (!pendingState) return;
    if (commitTimer) {
      clearTimeout(commitTimer);
      commitTimer = null;
    }
    const { btn, target } = pendingState;
    pendingState = null;
    if (!btn.isConnected) return;
    const { modelCtx } = findCoreServices(btn);
    if (modelCtx && modelCtx.selectedModel.value !== target.value) {
      modelCtx.setSelectedModel(target);
      pushLog('切换模型 -> ' + target.label);
    }
  }

  /** 更新按钮预览并重置 1s 防抖提交定时器。 */
  function scheduleCommit(btn, target) {
    if (pendingState && pendingState.btn !== btn) {
      flushPending();
    }
    pendingState = { btn, target };
    previewOnButton(btn, target);
    if (commitTimer) clearTimeout(commitTimer);
    commitTimer = setTimeout(flushPending, COMMIT_DELAY_MS);
  }

  /** 循环切换当前模型的思考强度（delta: +1 增强，-1 减弱）。 */
  function cycleThinkingEffort(delta = 1) {
    const btn = findActiveModelButton();
    if (!btn) return null;
    const { modelCtx } = findCoreServices(btn);
    if (!modelCtx) return null;

    const current = getEffectiveCurrent(btn, modelCtx);
    const entry = findEffortEntry(modelCtx.effortIndex, current.value);
    if (!entry) return null;

    const entries = Array.from(entry.effortMap.entries()).filter(([, opt]) => opt && !opt.disabled);
    const idx = entries.findIndex(([, opt]) => opt.value === current.value);
    if (idx === -1 || entries.length <= 1) return null;

    const [nextKey, next] = entries[(idx + delta + entries.length) % entries.length];
    lastEffortKey = nextKey;
    scheduleCommit(btn, next);
    return { from: current.label, to: next.label };
  }

  /** 按菜单顺序上下循环切换常规模型（排除 Orchestrator），尽量保留当前思考强度。 */
  function cycleModel(delta = 1) {
    const btn = findActiveModelButton();
    if (!btn) return null;
    const { modelCtx } = findCoreServices(btn);
    if (!modelCtx || !Array.isArray(modelCtx.groups)) return null;

    const isOrchestrator = (opt) =>
      String(opt.label || '').startsWith('Orchestrator') ||
      String(opt.modelId || '').includes('orchestrator');

    const models = modelCtx.groups
      .flatMap((g) => (Array.isArray(g.options) ? g.options : []))
      .filter((opt) => opt && !opt.disabled && !isOrchestrator(opt));
    if (models.length <= 1) return null;

    const current = getEffectiveCurrent(btn, modelCtx);
    const currentEntry = findEffortEntry(modelCtx.effortIndex, current.value);
    if (currentEntry) lastEffortKey = currentEntry.effortKey;

    const idx = models.findIndex((opt) => {
      if (opt.value === current.value) return true;
      if (currentEntry) {
        const optEntry = findEffortEntry(modelCtx.effortIndex, opt.value);
        if (optEntry && optEntry.family === currentEntry.family) return true;
      }
      return false;
    });

    const baseIdx = idx === -1 ? (delta > 0 ? -1 : 0) : idx;
    const nextRep = models[(baseIdx + delta + models.length) % models.length];
    let target = nextRep;

    const desiredEffort = currentEntry ? currentEntry.effortKey : lastEffortKey;
    if (desiredEffort) {
      const nextEntry = findEffortEntry(modelCtx.effortIndex, nextRep.value);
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

  // ==================== 关注对话管理与活跃监控 ====================

  /** 同步已关注对话的后台订阅，并自动清理已归档或已删除的关注项。 */
  function syncWatchedSubscriptions(stateMgr, summaries) {
    const summaryKeys = Object.keys(summaries);
    const summariesReady = summaryKeys.length > 0;
    let dirty = false;

    const keptIds = [];
    for (const cid of pluginData.watchedIds) {
      const sum = summaries[cid];
      if (summariesReady && (!sum || sum.annotations?.archived)) {
        const sub = watchedSubscriptions.get(cid);
        if (sub) {
          sub.unsubscribe?.();
          watchedSubscriptions.delete(cid);
        }
        dirty = true;
        continue;
      }
      keptIds.push(cid);
      if (stateMgr && !watchedSubscriptions.has(cid)) {
        const sub = stateMgr.subscribe(cid);
        if (sub) watchedSubscriptions.set(cid, sub);
      }
    }

    if (dirty) {
      pluginData.watchedIds = keptIds;
      savePluginData();
    }

    const activeWatchedSet = new Set(pluginData.watchedIds);
    for (const [cid, sub] of watchedSubscriptions.entries()) {
      if (!activeWatchedSet.has(cid)) {
        sub.unsubscribe?.();
        watchedSubscriptions.delete(cid);
      }
    }
  }

  /** 切换指定对话的关注状态，立即同步订阅并持久化到本地文件。 */
  function toggleWatchConversation(cid, title) {
    const { store, stateMgr } = findCoreServices();
    const sum = store?.getState?.()?.trajectorySummaries?.summaries?.[cid];
    const label = title || sum?.summary || cid.slice(0, 8);
    const idx = pluginData.watchedIds.indexOf(cid);

    if (idx !== -1) {
      pluginData.watchedIds.splice(idx, 1);
      const sub = watchedSubscriptions.get(cid);
      if (sub) {
        sub.unsubscribe?.();
        watchedSubscriptions.delete(cid);
      }
      savePluginData();
      pushLog('取消关注: ' + label);
      showToast('已移出关注: ' + label);
    } else {
      pluginData.watchedIds.unshift(cid);
      if (stateMgr && !watchedSubscriptions.has(cid)) {
        const sub = stateMgr.subscribe(cid);
        if (sub) watchedSubscriptions.set(cid, sub);
      }
      savePluginData();
      pushLog('已关注: ' + label);
      showToast('已加入关注: ' + label);
    }

    if (pluginData.sidebarOpen) {
      renderDynamicSection();
    }
  }

  /** 向指定对话发送原生 /compact 命令触发上下文压缩。 */
  async function triggerCompact(cid, title, percent) {
    if (compactingIds.has(cid)) return;
    const { agentSvc, store } = findCoreServices();
    if (!agentSvc) return;

    const summary = store?.getState?.()?.trajectorySummaries?.summaries?.[cid];
    const stepCount = Number(summary?.stepCount || 0);

    compactingIds.add(cid);
    compactedAtStep.set(cid, stepCount);
    if (pluginData.sidebarOpen) {
      renderDynamicSection();
    }

    try {
      await agentSvc.sendUserCascadeMessage({
        cascadeId: cid,
        items: [
          {
            chunk: {
              case: 'item',
              value: {
                scopeItem: {
                  case: 'slashCommand',
                  value: {
                    info: { name: 'compact', type: 1 },
                    argumentValues: {},
                  },
                },
              },
            },
          },
        ],
      });
      const label = title || cid.slice(0, 8);
      const pctText = percent != null ? ` (${Math.round(percent)}%)` : '';
      pushLog(`已触发压缩: ${label}${pctText}`);
      showToast(`已触发压缩: ${label}${pctText}`);
    } catch (err) {
      compactedAtStep.delete(cid);
      pushLog(`压缩失败: ${err?.message || err}`);
    } finally {
      compactingIds.delete(cid);
      if (pluginData.sidebarOpen) {
        renderDynamicSection();
      }
    }
  }

  /** 汇总监控列表：已关注对话置顶常驻，未关注的本次会话观测对话排在下方（不因超时清理，仅在归档/删除或重启后移除）。 */
  function collectMonitoredConversations() {
    const { store, stateMgr } = findCoreServices();
    const summaries = store?.getState?.()?.trajectorySummaries?.summaries || {};
    syncWatchedSubscriptions(stateMgr, summaries);

    const loadedStates = readLoadedAgentStates(stateMgr);
    const nowSec = Math.floor(Date.now() / 1000);

    for (const [cid, st] of loadedStates.entries()) {
      const u = st.contextWindowUsage;
      if (u && u.maxContextTokens > 0) {
        const used = Number(u.estimatedTokensUsed || 0);
        const max = Number(u.maxContextTokens || 0);
        trackedUsage.set(cid, {
          used,
          max,
          percent: (used / max) * 100,
          afterCompact: Boolean(u.estimatedAfterCompaction),
        });
      }
    }

    const buildItem = (cid, isWatched) => {
      const sum = summaries[cid];
      const usage = trackedUsage.get(cid);
      const loaded = loadedStates.get(cid);
      const lastModSec = Number(sum?.lastModifiedTime?.seconds || 0);
      const lastViewSec = Number(sum?.annotations?.lastUserViewTime?.seconds || 0);
      const idleSec = lastModSec > 0 ? Math.max(0, nowSec - lastModSec) : Infinity;
      const isIdle = sum ? !sum.notFullyIdle && (loaded ? loaded.fullyIdle !== false : true) : true;
      const stepCount = Number(sum?.stepCount || 0);
      const alreadyCompacted = compactedAtStep.get(cid) === stepCount || Boolean(usage?.afterCompact);

      const status = Number(sum?.status || 0);
      const isWaiting =
        (Array.isArray(sum?.waitingSteps) && sum.waitingSteps.length > 0) ||
        Number(sum?.openCardCount || 0) > 0;
      const isRunning =
        status === 2 || status === 3 || status === 4 || Boolean(sum?.hasRunningSubagents);
      const isUnreadDone =
        !isWaiting &&
        !isRunning &&
        (Boolean(sum?.annotations?.markedAsUnread) || (lastModSec > 0 && lastModSec > lastViewSec));
      const runPhase = isWaiting
        ? 'waiting'
        : isRunning
          ? 'running'
          : isUnreadDone
            ? 'done_unread'
            : 'idle';

      return {
        cid,
        isWatched,
        title: sum?.summary || cid.slice(0, 8),
        used: usage ? usage.used : null,
        max: usage ? usage.max : null,
        percent: usage ? usage.percent : null,
        idleSec,
        isIdle,
        runPhase,
        stepCount,
        alreadyCompacted,
        isCompacting: compactingIds.has(cid),
      };
    };

    const summariesReady = Object.keys(summaries).length > 0;
    const watchedSet = new Set(pluginData.watchedIds);
    const watchedList = pluginData.watchedIds.map((cid) => buildItem(cid, true));

    const activeList = [];
    for (const cid of trackedUsage.keys()) {
      if (watchedSet.has(cid)) continue;
      const sum = summaries[cid];
      if (summariesReady && (!sum || sum.annotations?.archived)) {
        trackedUsage.delete(cid);
        continue;
      }
      if (!sum) continue;
      activeList.push(buildItem(cid, false));
    }

    activeList.sort((a, b) => a.idleSec - b.idleSec);
    return { watchedList, activeList, all: [...watchedList, ...activeList] };
  }

  /** 定时巡检监控对话：更新标题栏状态指示点，并对热缓存内达阈值对话自动压缩。 */
  function runMonitorTick() {
    mountTriggerButton();
    mountSidebar();
    const { all } = collectMonitoredConversations();
    updateTriggerStatusIndicator(all);

    if (pluginData.autoCompactEnabled) {
      for (const item of all) {
        if (item.percent == null) continue;
        const inHotWindow = item.idleSec >= pluginData.idleTriggerSeconds && item.idleSec < MAX_IDLE_WINDOW_SEC;
        if (
          inHotWindow &&
          item.isIdle &&
          !item.alreadyCompacted &&
          !item.isCompacting &&
          item.percent >= pluginData.thresholdPercent
        ) {
          triggerCompact(item.cid, item.title, item.percent);
        }
      }
    }

    if (pluginData.sidebarOpen) {
      renderDynamicSection();
    }
  }

  // ==================== 左侧对话右键菜单扩展 ====================

  /** 将 Antigravity 菜单快捷键符号转换为 Electron accelerator 格式。 */
  function convertAccelerator(acc) {
    if (!acc) return undefined;
    return acc
      .replace(/\u2303/g, 'Control+')
      .replace(/\u2325/g, 'Alt+')
      .replace(/\u21e7/g, 'Shift+')
      .replace(/\u2318/g, 'CmdOrCtrl+')
      .replace(/\u23ce/g, 'Enter');
  }

  /** 规范化并序列化原生右键菜单项树，同时收集每个动作 ID 对应的点击回调。 */
  function serializeNativeMenu(items, callbackMap, prefix = 'cmi') {
    const normalized = items
      .filter((item) => Boolean(item))
      .map((item) => ({
        ...item,
        onClick: item.onClick ?? item.click,
        disabled: item.disabled ?? (item.enabled !== undefined ? !item.enabled : false),
      }));

    return normalized.map((item, idx) => {
      const id = item.id || `${prefix}-${idx}`;
      if (typeof item.onClick === 'function') {
        callbackMap.set(id, item.onClick);
      }
      const entry = {
        id,
        label: item.nativeLabel ?? item.label,
        type: item.type && item.type !== 'item' && item.type !== 'label' ? item.type : 'normal',
        checked: item.checked,
        disabled: item.type === 'label' ? true : item.disabled,
        accelerator: convertAccelerator(item.accelerator),
      };
      if (item.items) {
        const subItems = typeof item.items === 'function' ? item.items() : item.items;
        if (Array.isArray(subItems) && subItems.length > 0) {
          entry.submenu = serializeNativeMenu(subItems, callbackMap, `${id}-sub`);
        }
      }
      return entry;
    });
  }

  /** 从侧边栏对话行 DOM 提取对话 ID 与原右键菜单项数组。 */
  function resolveSidebarConversationMenu(row, event) {
    let cid = row.closest('[data-sidebar-row-id]')?.getAttribute('data-sidebar-row-id') || '';
    if (!cid) {
      const href = row.querySelector('a[href*="/c/"]')?.getAttribute('href') || '';
      const m = href.match(/\/c\/([^/?#]+)/);
      if (m) cid = m[1];
    }
    if (!cid) return null;

    const host = row.parentElement;
    if (!host) return null;
    const fiberKey = Object.keys(host).find((k) => k.startsWith('__reactFiber'));
    if (!fiberKey) return null;

    let cur = host[fiberKey];
    let depth = 0;
    while (cur && depth < 6) {
      const p = cur.memoizedProps;
      if (p && p.items && (typeof p.items === 'function' || Array.isArray(p.items))) {
        const raw = typeof p.items === 'function' ? p.items(event, {}) : p.items;
        if (Array.isArray(raw) && raw.length > 0) {
          return { cid, items: raw };
        }
      }
      cur = cur.return;
      depth++;
    }
    return null;
  }

  /** 在左侧对话列表右键时，向 Electron 原生右键菜单插入“关注 / 取消关注”。 */
  function onContextMenuCapture(e) {
    if (typeof window.electronNative?.showContextMenu !== 'function') return;
    if (!(e.target instanceof Element)) return;
    const row = e.target.closest('[data-testid="conversation-row-sidebar"]');
    if (!row) return;

    const resolved = resolveSidebarConversationMenu(row, e);
    if (!resolved) return;

    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();

    const { cid, items } = resolved;
    const isWatched = pluginData.watchedIds.includes(cid);
    const watchMenuItem = {
      id: 'agy-plugin-watch',
      label: isWatched ? '取消关注' : '关注',
      onClick: () => toggleWatchConversation(cid),
    };

    const merged = [...items];
    const firstSepIdx = merged.findIndex((it) => it && it.type === 'separator');
    if (firstSepIdx !== -1) {
      merged.splice(firstSepIdx, 0, watchMenuItem);
    } else {
      merged.unshift(watchMenuItem);
    }

    const callbackMap = new Map();
    const nativeItems = serializeNativeMenu(merged, callbackMap);
    window.electronNative.showContextMenu(nativeItems).then((selectedId) => {
      if (selectedId && callbackMap.has(selectedId)) {
        callbackMap.get(selectedId)();
      }
    });
  }

  // ==================== 右侧独占插件侧栏与标题栏入口 ====================

  /** 格式化秒数为 MM:SS。 */
  function formatSeconds(sec) {
    if (!Number.isFinite(sec)) return '--:--';
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  }

  const styleEl = document.createElement('style');
  styleEl.id = 'agy-plugin-style';
  styleEl.textContent = [
    '.agy-inset-shell:has(> #agy-plugin-sidebar[data-open="true"]) > [data-testid="sidebar-split"] {',
    '  flex: 1 1 0% !important;',
    '  min-width: 0 !important;',
    '  width: auto !important;',
    '}',
    '#agy-plugin-sidebar {',
    '  position: relative;',
    '  flex-shrink: 0;',
    '  height: 100%;',
    '  display: none;',
    '  flex-direction: column;',
    '  background: var(--shell-canvas, var(--background, #1e1e1e));',
    '  color: var(--foreground, #e5e5e5);',
    '  border-left: 1px solid var(--border, rgba(128,128,128,0.22));',
    '  box-sizing: border-box;',
    '  overflow: hidden;',
    '  font-size: 12px;',
    '}',
    '#agy-plugin-sidebar[data-open="true"] {',
    '  display: flex;',
    '}',
    '#agy-plugin-resize-handle {',
    '  position: absolute;',
    '  left: -3px;',
    '  top: 0;',
    '  bottom: 0;',
    '  width: 6px;',
    '  cursor: col-resize;',
    '  z-index: 60;',
    '}',
    '#agy-plugin-resize-handle:hover,',
    '#agy-plugin-resize-handle[data-dragging="true"] {',
    '  background: var(--ring, rgba(59,130,246,0.45));',
    '}',
    '@keyframes agy-spin {',
    '  to { transform: rotate(360deg); }',
    '}',
    '@keyframes agy-pulse {',
    '  0%, 100% { opacity: 1; transform: scale(1); }',
    '  50% { opacity: 0.45; transform: scale(0.85); }',
    '}',
    '#agy-plugin-trigger[data-active="true"] {',
    '  background: var(--accent, rgba(128,128,128,0.16));',
    '}',
    '#agy-plugin-status-dot[data-phase="waiting"] {',
    '  background: #ef4444 !important;',
    '  animation: agy-pulse 1.2s ease-in-out infinite;',
    '}',
    '#agy-plugin-status-dot[data-phase="done_unread"] {',
    '  background: #f59e0b !important;',
    '  animation: agy-pulse 1.8s ease-in-out infinite;',
    '}',
    '#agy-plugin-status-dot[data-phase="running"] {',
    '  background: #3b82f6 !important;',
    '  animation: agy-pulse 1.5s ease-in-out infinite;',
    '}',
    '.agy-plugin-conv-row {',
    '  display: flex;',
    '  align-items: center;',
    '  justify-content: space-between;',
    '  gap: 6px;',
    '  padding: 6px 8px;',
    '  border-radius: 6px;',
    '  background: var(--secondary, rgba(128,128,128,0.08));',
    '  border: 1px solid transparent;',
    '  border-left: 3px solid transparent;',
    '  transition: background 0.12s ease, border-color 0.12s ease;',
    '}',
    '.agy-plugin-conv-row:hover {',
    '  background: var(--accent, rgba(128,128,128,0.16));',
    '}',
    '.agy-plugin-conv-row[data-phase="running"] {',
    '  background: rgba(59, 130, 246, 0.11);',
    '  border-color: rgba(59, 130, 246, 0.28);',
    '  border-left-color: #3b82f6;',
    '}',
    '.agy-plugin-conv-row[data-phase="running"]:hover {',
    '  background: rgba(59, 130, 246, 0.17);',
    '}',
    '.agy-plugin-conv-row[data-phase="done_unread"] {',
    '  background: rgba(245, 158, 11, 0.13);',
    '  border-color: rgba(245, 158, 11, 0.35);',
    '  border-left-color: #f59e0b;',
    '}',
    '.agy-plugin-conv-row[data-phase="done_unread"]:hover {',
    '  background: rgba(245, 158, 11, 0.2);',
    '}',
    '.agy-plugin-conv-row[data-phase="waiting"] {',
    '  background: rgba(239, 68, 68, 0.13);',
    '  border-color: rgba(239, 68, 68, 0.38);',
    '  border-left-color: #ef4444;',
    '}',
    '.agy-plugin-conv-row[data-phase="waiting"]:hover {',
    '  background: rgba(239, 68, 68, 0.2);',
    '}',
    '.agy-plugin-conv-row[data-current="true"] {',
    '  box-shadow: inset 0 0 0 1.5px var(--ring, rgba(59,130,246,0.65));',
    '}',
    '.agy-phase-spinner {',
    '  width: 10px;',
    '  height: 10px;',
    '  border-radius: 50%;',
    '  border: 1.8px solid rgba(59, 130, 246, 0.28);',
    '  border-top-color: #3b82f6;',
    '  animation: agy-spin 0.8s linear infinite;',
    '  flex-shrink: 0;',
    '}',
    '.agy-phase-dot {',
    '  width: 7px;',
    '  height: 7px;',
    '  border-radius: 50%;',
    '  flex-shrink: 0;',
    '}',
    '.agy-phase-dot[data-phase="waiting"] {',
    '  background: #ef4444;',
    '  animation: agy-pulse 1.2s ease-in-out infinite;',
    '}',
    '.agy-phase-dot[data-phase="done_unread"] {',
    '  background: #f59e0b;',
    '}',
    '.agy-phase-badge {',
    '  display: inline-flex;',
    '  align-items: center;',
    '  padding: 0 5px;',
    '  border-radius: 4px;',
    '  font-size: 10px;',
    '  font-weight: 600;',
    '  line-height: 16px;',
    '}',
    '.agy-phase-badge[data-phase="running"] {',
    '  background: rgba(59, 130, 246, 0.18);',
    '  color: #3b82f6;',
    '}',
    '.agy-phase-badge[data-phase="done_unread"] {',
    '  background: rgba(245, 158, 11, 0.2);',
    '  color: #d97706;',
    '}',
    '.agy-phase-badge[data-phase="waiting"] {',
    '  background: rgba(239, 68, 68, 0.2);',
    '  color: #ef4444;',
    '}',
  ].join('\n');
  document.head.appendChild(styleEl);

  const triggerBtn = document.createElement('button');
  triggerBtn.id = 'agy-plugin-trigger';
  triggerBtn.type = 'button';
  triggerBtn.title = 'Antigravity 插件';
  triggerBtn.setAttribute('aria-label', 'Antigravity 插件');
  triggerBtn.setAttribute('data-no-drag', '');
  triggerBtn.style.cssText = '-webkit-app-region:no-drag;position:relative;';
  triggerBtn.innerHTML =
    '<span class="relative flex items-center justify-center" style="width:18px;height:18px;">' +
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" class="pointer-events-none outline-none">' +
    '<line x1="4" y1="6" x2="10" y2="6"/><line x1="14" y1="6" x2="20" y2="6"/><circle cx="12" cy="6" r="2"/>' +
    '<line x1="4" y1="12" x2="6" y2="12"/><line x1="10" y1="12" x2="20" y2="12"/><circle cx="8" cy="12" r="2"/>' +
    '<line x1="4" y1="18" x2="14" y2="18"/><line x1="18" y1="18" x2="20" y2="18"/><circle cx="16" cy="18" r="2"/>' +
    '</svg>' +
    '<span id="agy-plugin-status-dot" data-phase="idle" style="position:absolute;top:0;right:0;width:5px;height:5px;border-radius:50%;background:#22c55e;box-shadow:0 0 0 1.5px var(--shell-canvas, var(--background, #fff));"></span>' +
    '</span>';

  const statusDot = triggerBtn.querySelector('#agy-plugin-status-dot');

  /** 根据监控对话的运行/待处理状态同步标题栏插件图标右上角指示点与悬浮提示。 */
  function updateTriggerStatusIndicator(items) {
    let waitingCount = 0;
    let unreadDoneCount = 0;
    let runningCount = 0;

    for (const item of items) {
      if (item.runPhase === 'waiting') waitingCount += 1;
      else if (item.runPhase === 'done_unread') unreadDoneCount += 1;
      else if (item.runPhase === 'running') runningCount += 1;
    }

    const phase =
      waitingCount > 0
        ? 'waiting'
        : unreadDoneCount > 0
          ? 'done_unread'
          : runningCount > 0
            ? 'running'
            : 'idle';

    statusDot.setAttribute('data-phase', phase);
    const parts = [];
    if (waitingCount > 0) parts.push(`${waitingCount} 个待确认`);
    if (unreadDoneCount > 0) parts.push(`${unreadDoneCount} 个待处理`);
    if (runningCount > 0) parts.push(`${runningCount} 个运行中`);
    triggerBtn.title = parts.length > 0 ? `Antigravity 插件 · ${parts.join('，')}` : 'Antigravity 插件';
  }

  /** 将插件入口按钮挂载到原生标题栏工具按钮组内。 */
  function mountTriggerButton() {
    const anchor =
      document.querySelector('button[data-testid="toggle-aux-sidebar"]') ||
      document.querySelector('button[data-testid="sidebar-search-button"]');
    if (!anchor || !anchor.parentElement) return;
    const container = anchor.parentElement;
    if (triggerBtn.parentElement === container) return;

    triggerBtn.className = anchor.className;
    if (anchor.getAttribute('data-testid') === 'toggle-aux-sidebar') {
      container.insertBefore(triggerBtn, container.firstChild);
    } else {
      container.appendChild(triggerBtn);
    }
  }

  // 右侧独占侧栏 DOM 结构
  const sidebar = document.createElement('aside');
  sidebar.id = 'agy-plugin-sidebar';
  sidebar.style.width = pluginData.sidebarWidth + 'px';

  const resizeHandle = document.createElement('div');
  resizeHandle.id = 'agy-plugin-resize-handle';
  sidebar.appendChild(resizeHandle);

  const topSpacer = document.createElement('div');
  topSpacer.style.cssText = 'height:46px;flex-shrink:0;-webkit-app-region:drag;border-bottom:1px solid var(--border, rgba(128,128,128,0.16));';
  sidebar.appendChild(topSpacer);

  const sidebarScroll = document.createElement('div');
  sidebarScroll.style.cssText = 'flex:1;min-height:0;overflow-y:auto;padding:12px;display:flex;flex-direction:column;gap:12px;';
  sidebar.appendChild(sidebarScroll);

  const sidebarHeader = document.createElement('div');
  sidebarHeader.style.cssText = 'display:flex;align-items:center;justify-content:space-between;font-weight:600;font-size:13px;';
  sidebarHeader.innerHTML =
    '<span style="display:flex;align-items:center;gap:6px;"><span style="width:8px;height:8px;border-radius:50%;background:#22c55e;"></span>Antigravity 插件</span>';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.textContent = '×';
  closeBtn.title = '收起侧栏';
  closeBtn.style.cssText = 'border:none;background:transparent;color:inherit;font-size:16px;cursor:pointer;padding:0 4px;opacity:0.7;';
  closeBtn.onclick = () => toggleSidebar(false);
  sidebarHeader.appendChild(closeBtn);

  const configContainer = document.createElement('div');
  const dynamicContainer = document.createElement('div');
  dynamicContainer.style.cssText = 'display:flex;flex-direction:column;gap:10px;';
  sidebarScroll.append(sidebarHeader, configContainer, dynamicContainer);

  /** 将插件侧栏挂载到主界面外壳容器最右侧。 */
  function mountSidebar() {
    const shell = document.querySelector('.agy-inset-shell');
    if (!shell) return;
    if (sidebar.parentElement === shell) return;
    shell.appendChild(sidebar);
  }

  /** 渲染侧栏内的开关与阈值配置区（独立容器，不随定时刷新打断输入）。 */
  function renderConfigSection() {
    configContainer.innerHTML = '';
    const cfgBox = document.createElement('div');
    cfgBox.style.cssText =
      'display:flex;flex-direction:column;gap:8px;padding:8px 10px;border-radius:8px;background:var(--secondary, rgba(128,128,128,0.1));';

    const makeToggleRow = (label, checked, onChange) => {
      const row = document.createElement('label');
      row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;cursor:pointer;';
      const sp = document.createElement('span');
      sp.textContent = label;
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = checked;
      cb.onchange = () => {
        onChange(cb.checked);
        savePluginData();
      };
      row.append(sp, cb);
      return row;
    };

    const hotkeyLabel = IS_MAC
      ? '⌘⌥←/→ 强度 · ⌘⌥↑/↓ 模型'
      : 'Ctrl+←/→ 强度 · Ctrl+↑/↓ 模型';
    cfgBox.appendChild(
      makeToggleRow(hotkeyLabel, pluginData.hotkeysEnabled, (v) => {
        pluginData.hotkeysEnabled = v;
      })
    );
    cfgBox.appendChild(
      makeToggleRow('空闲自动压缩 (5分钟热缓存内)', pluginData.autoCompactEnabled, (v) => {
        pluginData.autoCompactEnabled = v;
      })
    );

    const numRow = document.createElement('div');
    numRow.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;';

    const makeNumInput = (label, val, min, max, unit, onChange) => {
      const wrap = document.createElement('label');
      wrap.style.cssText = 'display:flex;align-items:center;gap:4px;';
      const sp = document.createElement('span');
      sp.textContent = label;
      sp.style.opacity = '0.8';
      const inp = document.createElement('input');
      inp.type = 'number';
      inp.value = String(val);
      inp.min = String(min);
      inp.max = String(max);
      inp.style.cssText =
        'width:50px;padding:2px 4px;border-radius:4px;border:1px solid var(--border, rgba(128,128,128,0.35));background:var(--background, transparent);color:inherit;font-size:12px;';
      inp.onchange = () => {
        const n = Number(inp.value);
        if (Number.isFinite(n) && n >= min && n <= max) {
          onChange(n);
          savePluginData();
        }
      };
      const u = document.createElement('span');
      u.textContent = unit;
      u.style.opacity = '0.7';
      wrap.append(sp, inp, u);
      return wrap;
    };

    numRow.appendChild(
      makeNumInput('阈值', pluginData.thresholdPercent, 10, 95, '%', (n) => {
        pluginData.thresholdPercent = n;
      })
    );
    numRow.appendChild(
      makeNumInput('空闲', pluginData.idleTriggerSeconds, 30, 295, '秒', (n) => {
        pluginData.idleTriggerSeconds = n;
      })
    );
    cfgBox.appendChild(numRow);
    configContainer.appendChild(cfgBox);
  }

  /** 创建单条监控对话卡片节点（含运行中/待处理强视觉标识，点击左侧可切换对话）。 */
  function createConversationRow(item, currentCid) {
    const row = document.createElement('div');
    row.className = 'agy-plugin-conv-row';
    row.setAttribute('data-phase', item.runPhase);
    if (item.cid === currentCid) {
      row.setAttribute('data-current', 'true');
    }

    const left = document.createElement('div');
    left.style.cssText = 'min-width:0;flex:1;display:flex;flex-direction:column;gap:3px;cursor:pointer;';
    left.onclick = () => openConversation(item.cid);

    const titleLine = document.createElement('div');
    titleLine.style.cssText = 'display:flex;align-items:center;gap:5px;min-width:0;';

    if (item.runPhase === 'running') {
      const spin = document.createElement('span');
      spin.className = 'agy-phase-spinner';
      titleLine.appendChild(spin);
    } else if (item.runPhase === 'waiting' || item.runPhase === 'done_unread') {
      const dot = document.createElement('span');
      dot.className = 'agy-phase-dot';
      dot.setAttribute('data-phase', item.runPhase);
      titleLine.appendChild(dot);
    }

    const name = document.createElement('div');
    name.style.cssText = 'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-weight:500;flex:1;min-width:0;';
    name.title = item.title;
    name.textContent = (item.isWatched ? '★ ' : '') + item.title;
    titleLine.appendChild(name);

    const meta = document.createElement('div');
    meta.style.cssText = 'font-size:11px;display:flex;align-items:center;gap:6px;flex-wrap:wrap;';

    const pctSpan = document.createElement('span');
    pctSpan.textContent = item.percent != null ? `${Math.round(item.percent)}%` : '--%';
    pctSpan.style.cssText =
      'font-weight:600;' +
      (item.percent != null && item.percent >= pluginData.thresholdPercent ? 'color:#f59e0b;' : 'opacity:0.78;');
    meta.appendChild(pctSpan);

    if (item.runPhase === 'waiting' || item.runPhase === 'done_unread' || item.runPhase === 'running') {
      const badge = document.createElement('span');
      badge.className = 'agy-phase-badge';
      badge.setAttribute('data-phase', item.runPhase);
      badge.textContent =
        item.runPhase === 'waiting'
          ? '待确认'
          : item.runPhase === 'done_unread'
            ? '待处理'
            : '运行中';
      meta.appendChild(badge);
    } else {
      const statusSpan = document.createElement('span');
      statusSpan.style.opacity = '0.72';
      statusSpan.textContent = item.isCompacting
        ? '压缩中'
        : item.percent == null
          ? '同步中'
          : item.alreadyCompacted
            ? '已压缩'
            : item.idleSec >= MAX_IDLE_WINDOW_SEC
              ? '已超5分'
              : `${formatSeconds(item.idleSec)} / ${formatSeconds(pluginData.idleTriggerSeconds)}`;
      meta.appendChild(statusSpan);
    }

    if (item.isCompacting && item.runPhase !== 'idle') {
      const compSpan = document.createElement('span');
      compSpan.style.opacity = '0.72';
      compSpan.textContent = '压缩中';
      meta.appendChild(compSpan);
    }

    left.append(titleLine, meta);

    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;align-items:center;gap:4px;flex-shrink:0;';

    const btnCss =
      'padding:2px 6px;border-radius:5px;border:1px solid var(--border, rgba(128,128,128,0.35));background:transparent;color:inherit;font-size:11px;cursor:pointer;';

    const compactBtn = document.createElement('button');
    compactBtn.type = 'button';
    compactBtn.textContent = '压缩';
    compactBtn.disabled = item.isCompacting || !item.isIdle || item.percent == null;
    compactBtn.style.cssText = btnCss;
    compactBtn.onclick = () => triggerCompact(item.cid, item.title, item.percent);
    actions.appendChild(compactBtn);

    const watchBtn = document.createElement('button');
    watchBtn.type = 'button';
    watchBtn.textContent = item.isWatched ? '移出' : '关注';
    watchBtn.style.cssText = btnCss;
    watchBtn.onclick = () => toggleWatchConversation(item.cid, item.title);
    actions.appendChild(watchBtn);

    row.append(left, actions);
    return row;
  }

  /** 渲染侧栏内的已关注对话、活跃对话与最近日志。 */
  function renderDynamicSection() {
    const { watchedList, activeList, all } = collectMonitoredConversations();
    updateTriggerStatusIndicator(all);
    const m = window.location.pathname.match(/^\/c\/([^/?#]+)/);
    const currentCid = m ? m[1] : '';
    dynamicContainer.innerHTML = '';

    if (watchedList.length === 0 && activeList.length === 0) {
      const emptyTitle = document.createElement('div');
      emptyTitle.style.cssText = 'font-weight:600;opacity:0.85;';
      emptyTitle.textContent = '监控对话 (0)';
      const empty = document.createElement('div');
      empty.style.cssText = 'opacity:0.6;padding:4px 0;';
      empty.textContent = '暂无监控对话';
      dynamicContainer.append(emptyTitle, empty);
    } else {
      if (watchedList.length > 0) {
        const wTitle = document.createElement('div');
        wTitle.style.cssText = 'font-weight:600;opacity:0.85;';
        wTitle.textContent = `已关注 (${watchedList.length})`;
        const wBox = document.createElement('div');
        wBox.style.cssText = 'display:flex;flex-direction:column;gap:6px;';
        for (const item of watchedList) {
          wBox.appendChild(createConversationRow(item, currentCid));
        }
        dynamicContainer.append(wTitle, wBox);
      }

      if (activeList.length > 0) {
        const aTitle = document.createElement('div');
        aTitle.style.cssText = 'font-weight:600;opacity:0.85;';
        aTitle.textContent = `活跃对话 (${activeList.length})`;
        const aBox = document.createElement('div');
        aBox.style.cssText = 'display:flex;flex-direction:column;gap:6px;';
        for (const item of activeList) {
          aBox.appendChild(createConversationRow(item, currentCid));
        }
        dynamicContainer.append(aTitle, aBox);
      }
    }

    if (logs.length > 0) {
      const logTitle = document.createElement('div');
      logTitle.style.cssText = 'font-weight:600;opacity:0.85;margin-top:2px;';
      logTitle.textContent = '最近记录';

      const logBox = document.createElement('div');
      logBox.style.cssText = 'display:flex;flex-direction:column;gap:3px;font-size:11px;opacity:0.75;max-height:140px;overflow-y:auto;';
      for (const entry of logs.slice(0, 10)) {
        const line = document.createElement('div');
        line.textContent = `[${entry.ts}] ${entry.text}`;
        logBox.appendChild(line);
      }
      dynamicContainer.append(logTitle, logBox);
    }
  }

  /** 应用侧栏展开状态与宽度到 DOM。 */
  function applySidebarViewState() {
    mountSidebar();
    sidebar.style.width = pluginData.sidebarWidth + 'px';
    sidebar.setAttribute('data-open', pluginData.sidebarOpen ? 'true' : 'false');
    triggerBtn.setAttribute('data-active', pluginData.sidebarOpen ? 'true' : 'false');
    if (pluginData.sidebarOpen) {
      renderDynamicSection();
    }
  }

  /** 切换右侧独占插件栏展开/收起并持久化。 */
  function toggleSidebar(force) {
    pluginData.sidebarOpen = typeof force === 'boolean' ? force : !pluginData.sidebarOpen;
    applySidebarViewState();
    savePluginData();
  }

  // 左边框拖拽调整侧栏宽度
  let dragCleanup = null;
  resizeHandle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = pluginData.sidebarWidth;
    resizeHandle.setAttribute('data-dragging', 'true');
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';

    const onMove = (ev) => {
      const nextWidth = Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, Math.round(startWidth + (startX - ev.clientX))));
      pluginData.sidebarWidth = nextWidth;
      sidebar.style.width = nextWidth + 'px';
    };

    const onUp = () => {
      resizeHandle.removeAttribute('data-dragging');
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      dragCleanup = null;
      savePluginData();
    };

    dragCleanup = onUp;
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
  });

  triggerBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleSidebar();
  });

  function onPointerDown() {
    flushPending();
  }

  function onKeyDown(e) {
    const isHotkeyMod = IS_MAC
      ? e.metaKey && e.altKey && !e.ctrlKey && !e.shiftKey
      : e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey;

    if (pluginData.hotkeysEnabled && isHotkeyMod) {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        cycleThinkingEffort(e.key === 'ArrowRight' ? 1 : -1);
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        cycleModel(e.key === 'ArrowDown' ? 1 : -1);
        return;
      }
    }
    if (pendingState && !['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) {
      flushPending();
    }
  }

  /** 接收守护进程广播的多窗口配置同步。 */
  window.__agyApplyPluginData = (nextData) => {
    Object.assign(pluginData, DEFAULT_DATA, nextData, {
      watchedIds: Array.isArray(nextData?.watchedIds) ? Array.from(new Set(nextData.watchedIds)) : [],
    });
    renderConfigSection();
    applySidebarViewState();
    runMonitorTick();
  };

  mountTriggerButton();
  mountSidebar();
  renderConfigSection();
  applySidebarViewState();

  const domObserver = new MutationObserver(() => {
    if (!triggerBtn.isConnected) mountTriggerButton();
    if (!sidebar.isConnected) mountSidebar();
  });
  domObserver.observe(document.body, { childList: true, subtree: true });

  const monitorTimer = setInterval(runMonitorTick, MONITOR_INTERVAL_MS);
  runMonitorTick();

  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('pointerdown', onPointerDown, true);
  window.addEventListener('contextmenu', onContextMenuCapture, true);

  window.__agyCycleThinkingEffort = cycleThinkingEffort;
  window.__agyCycleModel = cycleModel;
  window.__agyFlushPending = flushPending;
  window.__agyTogglePluginPanel = toggleSidebar;
  window.__agyToggleWatch = toggleWatchConversation;
  window.__agyEffortSwitcherInstalled = true;
  window.__agySwitcherCleanup = () => {
    flushPending();
    if (dragCleanup) dragCleanup();
    clearInterval(monitorTimer);
    domObserver.disconnect();
    for (const sub of watchedSubscriptions.values()) {
      sub.unsubscribe?.();
    }
    watchedSubscriptions.clear();
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('pointerdown', onPointerDown, true);
    window.removeEventListener('contextmenu', onContextMenuCapture, true);
    triggerBtn.remove();
    sidebar.remove();
    styleEl.remove();
  };

  return 'installed-v7';
})();
