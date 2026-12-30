/**
 * Dual Ring Monitor - Top-Right Renderer Overlay
 * Mounts ONLY a green quota ring and a monochrome context-remaining ring
 * in the top-right header of each Antigravity conversation pane.
 */
(function () {
  'use strict';

  const VERSION = '1.0.0';
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const core = window.__AGDualRingCore;
  if (!core) return;

  if (window.__AGDualRingsController && typeof window.__AGDualRingsController.dispose === 'function') {
    try { window.__AGDualRingsController.dispose(); } catch {}
  }

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const RING_R = 8.4;
  const RING_CIRC = 2 * Math.PI * RING_R;
  const QUOTA_POLL_MS = 60000;
  const CONTEXT_POLL_MS = 3500;
  const HOST_ATTR = 'data-ag-dual-rings-host';

  let disposed = false;
  let bridgeSeq = 0;
  const bridgePending = new Map();

  // Optional CDP host binding callback
  window.__agDualRingsHostReply = function (rawPayload) {
    try {
      const msg = typeof rawPayload === 'string' ? JSON.parse(rawPayload) : rawPayload;
      if (!msg || !msg.reqId || !bridgePending.has(msg.reqId)) return;
      const entry = bridgePending.get(msg.reqId);
      bridgePending.delete(msg.reqId);
      clearTimeout(entry.timer);
      if (msg.ok === false) entry.reject(new Error(msg.error || 'host_error'));
      else entry.resolve(msg.data);
    } catch {}
  };

  function callHostBridge(type, payload = {}, timeoutMs = 6000) {
    if (typeof window.__agDualRingsHostSend !== 'function') {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      const reqId = `dr_${Date.now()}_${++bridgeSeq}`;
      const timer = setTimeout(() => {
        if (bridgePending.has(reqId)) {
          bridgePending.delete(reqId);
          resolve(null);
        }
      }, timeoutMs);
      bridgePending.set(reqId, {
        resolve,
        reject: () => resolve(null),
        timer
      });
      try {
        window.__agDualRingsHostSend(JSON.stringify({ reqId, type, payload }));
      } catch {
        clearTimeout(timer);
        bridgePending.delete(reqId);
        resolve(null);
      }
    });
  }

  function resolveCsrfToken() {
    const direct = window.__APP_CONFIG__?.csrfToken;
    if (typeof direct === 'string' && direct.trim()) return direct.trim();
    for (const store of [window.localStorage, window.sessionStorage]) {
      try {
        const v = store?.getItem?.('agy_session_csrf_token');
        if (typeof v === 'string' && v.trim()) return v.trim();
      } catch {}
    }
    return '';
  }

  async function callSameOriginLsRpc(method, body = {}, timeoutMs = 8000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const headers = {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1'
      };
      const csrf = resolveCsrfToken();
      if (csrf) {
        headers['x-codeium-csrf-token'] = csrf;
        headers['x-antigravity-csrf-token'] = csrf;
      }
      const resp = await fetch(`/exa.language_server_pb.LanguageServerService/${method}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        body: JSON.stringify(body || {}),
        signal: ctrl.signal
      });
      if (!resp || !resp.ok) return null;
      return await resp.json();
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  // Shared state
  const state = {
    userStatusRes: null,
    quotaSummaryRes: null,
    quotaFetchedAtMs: 0,
    quotaLoading: false,
    quotaPromise: null,
    quotaError: '',
    lastForceRefreshMs: 0,
    contextByConvId: new Map(), // convId -> { usageRecord, knownGmCount, fetchedAtMs }
    contextInFlight: new Map(), // convId -> Promise
    mountsByHeader: new Map()   // headerEl -> mountRecord
  };

  function refreshQuota(force = false) {
    if (disposed) return Promise.resolve();
    if (state.quotaPromise) return state.quotaPromise;
    const now = Date.now();
    if (force && now - state.lastForceRefreshMs < 4000) force = false;
    if (force) state.lastForceRefreshMs = now;

    state.quotaLoading = true;
    renderAllMounts();

    const p = (async () => {
      try {
        let [uRes, qRes] = await Promise.all([
          callSameOriginLsRpc('GetUserStatus', {}),
          callSameOriginLsRpc('RetrieveUserQuotaSummary', { forceRefresh: true })
        ]);
        if (!qRes) {
          qRes = await callSameOriginLsRpc('RetrieveUserQuotaSummary', {});
        }
        if (!uRes && !qRes) {
          const hostData = await callHostBridge('fetchQuota', { force: true });
          if (hostData) {
            uRes = hostData.userStatusRes || null;
            qRes = hostData.quotaSummaryRes || null;
          }
        }
        if (uRes) state.userStatusRes = uRes;
        if (qRes) state.quotaSummaryRes = qRes;
        if (uRes || qRes) {
          state.quotaFetchedAtMs = Date.now();
          state.quotaError = '';
        } else if (!state.quotaFetchedAtMs) {
          state.quotaError = '暂未获取到配额数据';
        }
      } catch (err) {
        if (!state.quotaFetchedAtMs) state.quotaError = String(err?.message || '配额读取失败');
      } finally {
        state.quotaLoading = false;
        state.quotaPromise = null;
        renderAllMounts();
      }
    })();

    state.quotaPromise = p;
    return p;
  }

  function refreshConversationContext(convId, force = false) {
    if (disposed || !convId || !UUID_RE.test(convId)) return Promise.resolve();
    const key = convId.toLowerCase();
    if (state.contextInFlight.has(key)) return state.contextInFlight.get(key);
    const cached = state.contextByConvId.get(key);
    if (!force && cached && Date.now() - cached.fetchedAtMs < 2200) return Promise.resolve();

    const p = (async () => {
      try {
        let usageRecord = null;
        let nextKnownGmCount = cached?.knownGmCount || 0;

        // Fast incremental GeneratorMetadata tail fetch (no heavy GetCascadeTrajectory needed)
        const tailOffset = nextKnownGmCount > 3 ? (nextKnownGmCount - 3) : 0;
        let gmRes = await callSameOriginLsRpc('GetCascadeTrajectoryGeneratorMetadata', {
          cascadeId: convId,
          generatorMetadataOffset: tailOffset,
          includeMessages: false
        }, 5000);
        let rows = gmRes?.generatorMetadata || gmRes?.generator_metadata || [];
        if (rows.length === 0 && tailOffset > 0) {
          gmRes = await callSameOriginLsRpc('GetCascadeTrajectoryGeneratorMetadata', {
            cascadeId: convId,
            generatorMetadataOffset: 0,
            includeMessages: false
          }, 5000);
          rows = gmRes?.generatorMetadata || gmRes?.generator_metadata || [];
          nextKnownGmCount = rows.length;
        } else if (rows.length > 0) {
          nextKnownGmCount = tailOffset + rows.length;
        }

        if (rows.length > 0) {
          usageRecord = core.extractLatestUsageFromGeneratorMetadata(rows, convId);
        }

        // Host local transcript.jsonl fallback
        if (!usageRecord) {
          const hostCtx = await callHostBridge('fetchConversationContext', { conversationId: convId }, 4500);
          if (hostCtx && hostCtx.usageRecord) {
            usageRecord = hostCtx.usageRecord;
          }
        }

        if (state.contextByConvId.size >= 64 && !state.contextByConvId.has(key)) {
          const oldestKey = state.contextByConvId.keys().next().value;
          if (oldestKey) state.contextByConvId.delete(oldestKey);
        }
        state.contextByConvId.set(key, {
          usageRecord: usageRecord || cached?.usageRecord || null,
          knownGmCount: nextKnownGmCount,
          fetchedAtMs: Date.now()
        });
      } finally {
        state.contextInFlight.delete(key);
        renderAllMounts();
      }
    })();

    state.contextInFlight.set(key, p);
    return p;
  }

  function parseRouteSlots() {
    const pathname = String(window.location?.pathname || '');
    const search = String(window.location?.search || '');
    const segMatch = pathname.match(/(?:^|\/)(?:c|cascade|chat)\/([^/?#]+)/i) || search.match(/[?&]cascadeId=([^&#]+)/i);
    let rawSeg = '';
    if (segMatch && segMatch[1]) {
      try { rawSeg = decodeURIComponent(segMatch[1]); } catch { rawSeg = segMatch[1]; }
    }
    const slots = rawSeg
      ? rawSeg.split('+').map(s => s.trim()).filter(Boolean)
      : [];
    let focused = '';
    try {
      const sp = new URLSearchParams(search);
      focused = String(sp.get('focused') || '').trim();
    } catch {}
    return { slots, focused };
  }

  function isElementVisible(el) {
    if (!el || el.hidden || !el.isConnected) return false;
    try {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 && rect.height <= 0) return false;
      const cs = window.getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    } catch {}
    return true;
  }

  function isInsideExcludedArea(el) {
    if (!el || typeof el.closest !== 'function') return true;
    return Boolean(el.closest(
      '[role="dialog"], .settings-modal-container, [data-side-panel-focus-scope], [data-aux-pane-focus-scope], [data-side-panel-open], [data-aux-pane-open], [data-testid="sidebar"], [role="navigation"]'
    ));
  }

  function detectDarkTheme() {
    try {
      const rootEl = document.documentElement;
      const cls = `${rootEl?.className || ''} ${document.body?.className || ''}`.toLowerCase();
      const attrTheme = String(rootEl?.getAttribute('data-theme') || rootEl?.getAttribute('data-color-mode') || '').toLowerCase();
      if (attrTheme === 'dark' || /\bdark\b/.test(cls)) return true;
      if (attrTheme === 'light' || /\blight\b/.test(cls)) return false;
      const bg = window.getComputedStyle(document.body || rootEl).backgroundColor || '';
      const m = bg.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
      if (m) {
        const lum = (0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3])) / 255;
        return lum < 0.5;
      }
    } catch {}
    return window.matchMedia?.('(prefers-color-scheme: dark)')?.matches ?? false;
  }

  function readComposerModelInScope(scopeEl) {
    const rootNode = scopeEl && typeof scopeEl.querySelectorAll === 'function' ? scopeEl : document;
    const cleanModel = (raw) => String(raw || '').split(/[。.]/)[0].trim();
    const buttons = Array.from(rootNode.querySelectorAll('button, [role="button"]'));
    for (const btn of buttons) {
      if (!btn || btn.closest(`[${HOST_ATTR}]`) || !isElementVisible(btn)) continue;
      const aria = String(btn.getAttribute('aria-label') || btn.getAttribute('title') || '').trim();
      const zhMatch = aria.match(/选择模型[，,:：\s]*(?:当前[：:\s]*)?(.+)$/i);
      if (zhMatch && zhMatch[1]) {
        const val = cleanModel(zhMatch[1]);
        if (val && !/^(未选择模型|none|unknown)$/i.test(val)) return val;
      }
      const enMatch = aria.match(/Select model[,:\s]*(?:current[:\s]*)?(.+)$/i);
      if (enMatch && enMatch[1]) {
        const val = cleanModel(enMatch[1]);
        if (val && !/^(none|unselected|select model)$/i.test(val)) return val;
      }
    }
    const composers = Array.from(rootNode.querySelectorAll('.surface-composer, [data-testid="composer"], form'));
    for (const comp of composers) {
      if (!isElementVisible(comp)) continue;
      const btns = Array.from(comp.querySelectorAll('button, [role="button"]'));
      for (const btn of btns) {
        const txt = String(btn.textContent || '').replace(/\s+/g, ' ').trim();
        if (txt.length >= 3 && txt.length <= 48 && /\b(?:Gemini|Claude|GPT|Orchestrator|Sonnet|Opus|Neon|Carbon|Argon|Helium|Hydrogen|Flash)\b/i.test(txt)) {
          return txt;
        }
      }
    }
    return '';
  }

  function findHeaderInsertTarget(headerEl) {
    // 1. Prefer inserting right before "Open IDE" / "打开 IDE" button if present
    const buttons = Array.from(headerEl.querySelectorAll('button, [role="button"]'))
      .filter(b => !b.closest(`[${HOST_ATTR}]`) && isElementVisible(b));

    for (const btn of buttons) {
      const cls = String(btn.className || '');
      const tid = String(btn.getAttribute('data-testid') || '').toLowerCase();
      const txt = String(btn.textContent || '').replace(/\s+/g, ' ').trim();
      const aria = String(btn.getAttribute('aria-label') || btn.getAttribute('title') || '').trim();
      if (
        cls.includes('native-open-ide-btn')
        || tid.includes('open-ide')
        || /^(打开\s*IDE|Open\s*IDE|安装\s*IDE|Install\s*IDE)$/i.test(txt)
        || /^(打开\s*IDE|Open\s*IDE|安装\s*IDE|Install\s*IDE)$/i.test(aria)
      ) {
        if (btn.parentElement) return { parent: btn.parentElement, refNode: btn };
      }
    }

    // 2. Pane titlebar right toolbar container
    const toolbar = headerEl.querySelector('[data-testid="pane-titlebar-toolbar"]');
    if (toolbar && isElementVisible(toolbar)) {
      const firstAction = Array.from(toolbar.children).find(ch => !ch.hasAttribute(HOST_ATTR) && isElementVisible(ch));
      return { parent: toolbar, refNode: firstAction || null };
    }

    // 3. Rightmost button cluster inside the header (e.g. before the three-dots menu on Home screen)
    const headerRect = headerEl.getBoundingClientRect();
    const rightButtons = buttons.filter(b => {
      const r = b.getBoundingClientRect();
      return headerRect.width > 0 && r.left >= headerRect.left + headerRect.width * 0.55;
    });
    if (rightButtons.length > 0) {
      rightButtons.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
      const firstRight = rightButtons[0];
      if (firstRight.parentElement) {
        return { parent: firstRight.parentElement, refNode: firstRight };
      }
    }

    return { parent: headerEl, refNode: null };
  }

  function discoverConversationHeaders() {
    const convHeaders = Array.from(document.querySelectorAll('[data-testid="conversation-header"], .conv-header'))
      .filter(h => !isInsideExcludedArea(h) && !h.closest('[data-testid="title-menu-bar"]') && isElementVisible(h));

    let headers = convHeaders;
    if (headers.length === 0) {
      headers = Array.from(document.querySelectorAll('[class*="@container/titlebar"]'))
        .filter(h => !isInsideExcludedArea(h) && isElementVisible(h));
    }

    headers.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      if (Math.abs(ra.top - rb.top) > 12) return ra.top - rb.top;
      return ra.left - rb.left;
    });

    const { slots, focused } = parseRouteSlots();
    return headers.map((headerEl, idx) => {
      const paneEl = headerEl.closest('[data-pane-id], [data-testid="conversation-pane"], .left-session-slot, #left-session-slot')
        || headerEl.parentElement
        || document.body;

      let convId = '';
      if (headers.length === 1) {
        if (focused && UUID_RE.test(focused)) convId = focused;
        else {
          const firstUuid = slots.find(s => UUID_RE.test(s));
          if (firstUuid) convId = firstUuid;
        }
      } else if (idx < slots.length) {
        const slotVal = slots[idx];
        if (UUID_RE.test(slotVal)) convId = slotVal;
      }

      const composerModel = readComposerModelInScope(paneEl) || (headers.length === 1 ? readComposerModelInScope(document) : '');
      return { headerEl, paneEl, convId, composerModel };
    });
  }

  const WIDGET_CSS = `
    :host {
      display: inline-flex;
      align-items: center;
      flex: 0 0 auto;
      margin: 0 4px;
      vertical-align: middle;
      -webkit-app-region: no-drag;
      user-select: none;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
    }
    .dr-wrap {
      --dr-green: #16a34a;
      --dr-green-track: rgba(22, 163, 74, 0.20);
      --dr-yellow: #ca8a04;
      --dr-yellow-track: rgba(202, 138, 4, 0.22);
      --dr-red: #dc2626;
      --dr-red-track: rgba(220, 38, 38, 0.22);
      --dr-mono: #18181b;
      --dr-mono-track: rgba(24, 24, 27, 0.17);
      --dr-hover-bg: rgba(0, 0, 0, 0.06);
      --dr-card-bg: rgba(255, 255, 255, 0.98);
      --dr-card-fg: #18181b;
      --dr-card-muted: #71717a;
      --dr-card-border: rgba(0, 0, 0, 0.10);
      --dr-card-shadow: 0 10px 28px rgba(0, 0, 0, 0.14), 0 2px 6px rgba(0, 0, 0, 0.06);
      --dr-row-bg: rgba(0, 0, 0, 0.03);
      --dr-active-bg: rgba(22, 163, 74, 0.08);
      --dr-active-border: rgba(22, 163, 74, 0.28);
      --dr-bar-track: rgba(0, 0, 0, 0.08);
      display: inline-flex;
      align-items: center;
      gap: 3px;
      position: relative;
    }
    .dr-wrap[data-theme="dark"] {
      --dr-green: #22c55e;
      --dr-green-track: rgba(34, 197, 94, 0.22);
      --dr-yellow: #eab308;
      --dr-yellow-track: rgba(234, 179, 8, 0.24);
      --dr-red: #ef4444;
      --dr-red-track: rgba(239, 68, 68, 0.24);
      --dr-mono: #f4f4f5;
      --dr-mono-track: rgba(244, 244, 245, 0.20);
      --dr-hover-bg: rgba(255, 255, 255, 0.08);
      --dr-card-bg: rgba(24, 24, 27, 0.98);
      --dr-card-fg: #f4f4f5;
      --dr-card-muted: #a1a1aa;
      --dr-card-border: rgba(255, 255, 255, 0.12);
      --dr-card-shadow: 0 12px 32px rgba(0, 0, 0, 0.48), 0 2px 8px rgba(0, 0, 0, 0.28);
      --dr-row-bg: rgba(255, 255, 255, 0.04);
      --dr-active-bg: rgba(34, 197, 94, 0.11);
      --dr-active-border: rgba(34, 197, 94, 0.34);
      --dr-bar-track: rgba(255, 255, 255, 0.10);
    }
    .dr-btn {
      appearance: none;
      border: none;
      background: transparent;
      padding: 0;
      margin: 0;
      width: 26px;
      height: 26px;
      border-radius: 6px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      transition: background-color 0.14s ease, transform 0.12s ease;
      outline: none;
    }
    .dr-btn:hover {
      background: var(--dr-hover-bg);
    }
    .dr-btn:active {
      transform: scale(0.93);
    }
    .dr-svg {
      width: 18px;
      height: 18px;
      display: block;
      overflow: visible;
    }
    .dr-btn[data-loading="true"] .dr-svg {
      animation: dr-spin 0.9s linear infinite;
    }
    @keyframes dr-spin {
      from { transform: rotate(0deg); }
      to { transform: rotate(360deg); }
    }
    .dr-track--quota {
      stroke: var(--dr-green-track);
      transition: stroke 0.24s ease;
    }
    .dr-arc--quota {
      stroke: var(--dr-green);
      transition: stroke-dashoffset 0.28s cubic-bezier(0.22, 1, 0.36, 1), stroke 0.24s ease;
    }
    .dr-btn[data-quota-level="warn"] .dr-track--quota {
      stroke: var(--dr-yellow-track);
    }
    .dr-btn[data-quota-level="warn"] .dr-arc--quota {
      stroke: var(--dr-yellow);
    }
    .dr-btn[data-quota-level="danger"] .dr-track--quota {
      stroke: var(--dr-red-track);
    }
    .dr-btn[data-quota-level="danger"] .dr-arc--quota {
      stroke: var(--dr-red);
    }
    .dr-track--ctx {
      stroke: var(--dr-mono-track);
    }
    .dr-arc--ctx {
      stroke: var(--dr-mono);
      transition: stroke-dashoffset 0.28s cubic-bezier(0.22, 1, 0.36, 1);
    }
    .dr-btn[data-empty="true"] .dr-arc--ctx,
    .dr-btn[data-empty="true"] .dr-arc--quota {
      opacity: 0;
    }
    .dr-popover {
      position: fixed;
      top: 0;
      left: 0;
      z-index: 2147483640;
      min-width: 276px;
      max-width: 348px;
      background: var(--dr-card-bg);
      color: var(--dr-card-fg);
      border: 1px solid var(--dr-card-border);
      border-radius: 10px;
      box-shadow: var(--dr-card-shadow);
      padding: 10px 12px;
      font-size: 12px;
      line-height: 1.45;
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      font-variant-numeric: tabular-nums;
      pointer-events: auto;
    }
    .dr-popover[hidden] {
      display: none !important;
    }
    .dr-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding-bottom: 7px;
      margin-bottom: 7px;
      border-bottom: 1px solid var(--dr-card-border);
    }
    .dr-title {
      font-weight: 600;
      font-size: 12px;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .dr-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      flex: 0 0 auto;
    }
    .dr-dot--green { background: var(--dr-green); }
    .dr-dot--warn { background: var(--dr-yellow); }
    .dr-dot--danger { background: var(--dr-red); }
    .dr-dot--mono { background: var(--dr-mono); }
    .dr-sub {
      font-size: 11px;
      color: var(--dr-card-muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      max-width: 175px;
    }
    .dr-pools {
      display: flex;
      flex-direction: column;
      gap: 7px;
    }
    .dr-pool {
      background: var(--dr-row-bg);
      border: 1px solid transparent;
      border-radius: 8px;
      padding: 7px 9px;
    }
    .dr-pool[data-active="true"] {
      background: var(--dr-active-bg);
      border-color: var(--dr-active-border);
    }
    .dr-pool-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 5px;
      font-weight: 600;
      font-size: 11.5px;
    }
    .dr-tag {
      font-size: 10px;
      font-weight: 600;
      color: var(--dr-green);
      padding: 0 5px;
      border-radius: 4px;
      background: rgba(34, 197, 94, 0.14);
    }
    .dr-win-row {
      display: grid;
      grid-template-columns: 38px 44px 1fr;
      align-items: center;
      gap: 6px;
      font-size: 11px;
      padding: 2px 0;
    }
    .dr-win-name {
      color: var(--dr-card-muted);
      font-weight: 500;
    }
    .dr-win-pct {
      font-weight: 600;
      text-align: right;
    }
    .dr-win-reset {
      color: var(--dr-card-muted);
      text-align: right;
      white-space: nowrap;
      font-size: 10.5px;
    }
    .dr-ctx-main {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 6px;
    }
    .dr-ctx-big {
      font-size: 16px;
      font-weight: 700;
      letter-spacing: -0.01em;
    }
    .dr-ctx-ratio {
      font-size: 11.5px;
      color: var(--dr-card-muted);
    }
    .dr-bar {
      height: 5px;
      border-radius: 999px;
      background: var(--dr-bar-track);
      overflow: hidden;
      margin-bottom: 6px;
    }
    .dr-bar-fill {
      height: 100%;
      border-radius: 999px;
      background: var(--dr-mono);
      transition: width 0.24s ease;
    }
    .dr-foot {
      font-size: 10.5px;
      color: var(--dr-card-muted);
      display: flex;
      justify-content: space-between;
      gap: 8px;
    }
  `;

  function createSvgRing(trackClass, arcClass) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'dr-svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');

    const track = document.createElementNS(SVG_NS, 'circle');
    track.setAttribute('class', trackClass);
    track.setAttribute('cx', '12');
    track.setAttribute('cy', '12');
    track.setAttribute('r', String(RING_R));
    track.setAttribute('fill', 'none');
    track.setAttribute('stroke-width', '2.65');

    const arc = document.createElementNS(SVG_NS, 'circle');
    arc.setAttribute('class', arcClass);
    arc.setAttribute('cx', '12');
    arc.setAttribute('cy', '12');
    arc.setAttribute('r', String(RING_R));
    arc.setAttribute('fill', 'none');
    arc.setAttribute('stroke-width', '2.65');
    arc.setAttribute('stroke-linecap', 'round');
    arc.setAttribute('stroke-dasharray', RING_CIRC.toFixed(3));
    arc.setAttribute('stroke-dashoffset', RING_CIRC.toFixed(3));
    arc.setAttribute('transform', 'rotate(-90 12 12)');

    svg.appendChild(track);
    svg.appendChild(arc);
    return { svg, arc };
  }

  function createMountForHeader(info) {
    const hostEl = document.createElement('div');
    hostEl.setAttribute(HOST_ATTR, 'true');
    const shadow = hostEl.attachShadow({ mode: 'open' });

    const styleEl = document.createElement('style');
    styleEl.textContent = WIDGET_CSS;

    const wrap = document.createElement('div');
    wrap.className = 'dr-wrap';

    const quotaBtn = document.createElement('button');
    quotaBtn.type = 'button';
    quotaBtn.className = 'dr-btn';
    quotaBtn.setAttribute('aria-label', '配额剩余');
    quotaBtn.setAttribute('data-empty', 'true');
    const quotaSvg = createSvgRing('dr-track--quota', 'dr-arc--quota');
    quotaBtn.appendChild(quotaSvg.svg);

    const ctxBtn = document.createElement('button');
    ctxBtn.type = 'button';
    ctxBtn.className = 'dr-btn';
    ctxBtn.setAttribute('aria-label', '上下文窗口剩余');
    ctxBtn.setAttribute('data-empty', 'true');
    const ctxSvg = createSvgRing('dr-track--ctx', 'dr-arc--ctx');
    ctxBtn.appendChild(ctxSvg.svg);

    const popover = document.createElement('div');
    popover.className = 'dr-popover';
    popover.hidden = true;

    wrap.appendChild(quotaBtn);
    wrap.appendChild(ctxBtn);
    wrap.appendChild(popover);
    shadow.appendChild(styleEl);
    shadow.appendChild(wrap);

    const mount = {
      headerEl: info.headerEl,
      convId: info.convId,
      composerModel: info.composerModel,
      hostEl,
      shadow,
      wrap,
      quotaBtn,
      quotaArc: quotaSvg.arc,
      ctxBtn,
      ctxArc: ctxSvg.arc,
      popover,
      hoverKind: null,
      hideTimer: null,
      tickTimer: null
    };

    const positionPopover = (anchorBtn) => {
      if (!anchorBtn || popover.hidden) return;
      const r = anchorBtn.getBoundingClientRect();
      const popRect = popover.getBoundingClientRect();
      const pw = popRect.width || 300;
      const ph = popRect.height || 140;
      let left = r.right - pw + 6;
      left = Math.max(10, Math.min(window.innerWidth - pw - 10, left));
      let top = r.bottom + 7;
      if (top + ph > window.innerHeight - 10 && r.top - ph - 7 > 8) {
        top = r.top - ph - 7;
      }
      popover.style.left = `${Math.round(left)}px`;
      popover.style.top = `${Math.round(top)}px`;
    };

    const openHover = (kind) => {
      if (mount.hideTimer) {
        clearTimeout(mount.hideTimer);
        mount.hideTimer = null;
      }
      mount.hoverKind = kind;
      renderMountPopover(mount);
      popover.hidden = false;
      positionPopover(kind === 'quota' ? quotaBtn : ctxBtn);
      if (!mount.tickTimer) {
        mount.tickTimer = setInterval(() => {
          if (mount.hoverKind && !popover.hidden) {
            renderMountPopover(mount);
            positionPopover(mount.hoverKind === 'quota' ? quotaBtn : ctxBtn);
          }
        }, 1000);
      }
    };

    const scheduleCloseHover = () => {
      if (mount.hideTimer) clearTimeout(mount.hideTimer);
      mount.hideTimer = setTimeout(() => {
        mount.hoverKind = null;
        popover.hidden = true;
        if (mount.tickTimer) {
          clearInterval(mount.tickTimer);
          mount.tickTimer = null;
        }
      }, 130);
    };

    quotaBtn.addEventListener('mouseenter', () => openHover('quota'));
    quotaBtn.addEventListener('mouseleave', scheduleCloseHover);
    quotaBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void refreshQuota(true);
    });

    ctxBtn.addEventListener('mouseenter', () => openHover('context'));
    ctxBtn.addEventListener('mouseleave', scheduleCloseHover);
    ctxBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (mount.convId) void refreshConversationContext(mount.convId, true);
    });

    popover.addEventListener('mouseenter', () => {
      if (mount.hideTimer) {
        clearTimeout(mount.hideTimer);
        mount.hideTimer = null;
      }
    });
    popover.addEventListener('mouseleave', scheduleCloseHover);

    return mount;
  }

  function escapeHtml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function resolveMountModelsAndViews(mount, nowMs = Date.now()) {
    const cachedCtx = mount.convId ? state.contextByConvId.get(mount.convId.toLowerCase()) : null;
    const usageRecord = cachedCtx?.usageRecord || null;
    const effectiveModel = mount.composerModel || usageRecord?.modelLabel || usageRecord?.modelId || '';

    const quotaView = core.buildQuotaView({
      userStatusRes: state.userStatusRes,
      quotaSummaryRes: state.quotaSummaryRes,
      currentModel: effectiveModel,
      fetchedAtMs: state.quotaFetchedAtMs,
      nowMs
    });

    const ctxView = core.buildContextView({
      conversationId: mount.convId,
      usageRecord,
      modelHint: effectiveModel,
      userStatusRes: state.userStatusRes
    });

    return { quotaView, ctxView, effectiveModel };
  }

  function resolveQuotaLevel(fraction) {
    if (fraction === null || fraction === undefined || !Number.isFinite(Number(fraction))) return 'ok';
    const f = Number(fraction);
    if (f < 0.2) return 'danger';
    if (f < 0.5) return 'warn';
    return 'ok';
  }

  function renderBucketRowHtml(bucket, fallbackLabel) {
    if (!bucket) return '';
    const resetPart = bucket.hasResetTime
      ? `${escapeHtml(bucket.countdownText)} · ${escapeHtml(bucket.resetTimeText)}`
      : '—';
    return `<div class="dr-win-row">
      <span class="dr-win-name">${escapeHtml(bucket.windowLabel || fallbackLabel)}</span>
      <span class="dr-win-pct">${escapeHtml(bucket.percentText)}</span>
      <span class="dr-win-reset">${resetPart}</span>
    </div>`;
  }

  function renderMountPopover(mount) {
    if (!mount.hoverKind) return;
    const nowMs = Date.now();
    const { quotaView, ctxView, effectiveModel } = resolveMountModelsAndViews(mount, nowMs);

    if (mount.hoverKind === 'quota') {
      const tzMinutes = -new Date().getTimezoneOffset();
      const tzSign = tzMinutes >= 0 ? '+' : '-';
      const tzH = Math.floor(Math.abs(tzMinutes) / 60);
      const tzM = Math.abs(tzMinutes) % 60;
      const tzLabel = `UTC${tzSign}${tzH}${tzM ? ':' + String(tzM).padStart(2, '0') : ''}`;

      if (!quotaView.hasData) {
        mount.popover.innerHTML = `
          <div class="dr-head">
            <span class="dr-title"><span class="dr-dot dr-dot--green"></span>配额剩余</span>
            <span class="dr-sub">${escapeHtml(tzLabel)}</span>
          </div>
          <div class="dr-foot"><span>${escapeHtml(state.quotaLoading ? '正在读取配额…' : (state.quotaError || '暂无可用配额数据'))}</span><span>点击刷新</span></div>
        `;
        return;
      }

      const poolsHtml = quotaView.pools.map((p) => {
        const rows = [
          renderBucketRowHtml(p.bucket5h, '5 小时'),
          renderBucketRowHtml(p.bucketWeekly, '每周')
        ].filter(Boolean).join('');
        return `<div class="dr-pool" data-active="${p.isActive ? 'true' : 'false'}">
          <div class="dr-pool-head">
            <span>${escapeHtml(p.title)}</span>
            ${p.isActive ? '<span class="dr-tag">当前池</span>' : ''}
          </div>
          ${rows}
        </div>`;
      }).join('');

      const quotaLevel = resolveQuotaLevel(quotaView.ringFraction);
      const dotClass = quotaLevel === 'danger' ? 'dr-dot--danger' : (quotaLevel === 'warn' ? 'dr-dot--warn' : 'dr-dot--green');
      const subLabel = effectiveModel ? effectiveModel : (quotaView.activePool?.title || tzLabel);
      mount.popover.innerHTML = `
        <div class="dr-head">
          <span class="dr-title"><span class="dr-dot ${dotClass}"></span>配额余量</span>
          <span class="dr-sub" title="${escapeHtml(subLabel)}">${escapeHtml(subLabel)}</span>
        </div>
        <div class="dr-pools">${poolsHtml}</div>
        <div class="dr-foot" style="margin-top:6px;">
          <span>重置时间为本地时区 (${escapeHtml(tzLabel)})</span>
          <span>点击圆环刷新</span>
        </div>
      `;
    } else {
      if (!ctxView.hasData) {
        mount.popover.innerHTML = `
          <div class="dr-head">
            <span class="dr-title"><span class="dr-dot dr-dot--mono"></span>上下文窗口剩余</span>
            <span class="dr-sub">${escapeHtml(effectiveModel || '当前对话')}</span>
          </div>
          <div class="dr-ctx-main">
            <span class="dr-ctx-big">—</span>
            <span class="dr-ctx-ratio">暂无上下文用量</span>
          </div>
          <div class="dr-foot">
            <span>${mount.convId ? '等待首轮响应返回预算' : '新建对话尚未产生上下文'}</span>
          </div>
        `;
        return;
      }

      const remPctWidth = ctxView.remainingFraction !== null
        ? `${(core.clamp(ctxView.remainingFraction, 0, 1) * 100).toFixed(1)}%`
        : '0%';
      const sourceNote = ctxView.isEstimated ? '含估算上限/用量 (≈)' : '';
      mount.popover.innerHTML = `
        <div class="dr-head">
          <span class="dr-title"><span class="dr-dot dr-dot--mono"></span>上下文窗口剩余</span>
          <span class="dr-sub" title="${escapeHtml(ctxView.modelLabel)}">${escapeHtml(ctxView.modelLabel || '当前对话')}</span>
        </div>
        <div class="dr-ctx-main">
          <span class="dr-ctx-big">${escapeHtml(ctxView.remainingPctText)}</span>
          <span class="dr-ctx-ratio">已用 ${escapeHtml(ctxView.summaryText)}</span>
        </div>
        <div class="dr-bar"><div class="dr-bar-fill" style="width:${remPctWidth}"></div></div>
        <div class="dr-foot">
          <span>${escapeHtml(ctxView.exactSummaryText || '')}</span>
          ${sourceNote ? `<span>${escapeHtml(sourceNote)}</span>` : ''}
        </div>
      `;
    }
  }

  function updateArc(btnEl, arcEl, fraction, loading = false) {
    btnEl.setAttribute('data-loading', loading ? 'true' : 'false');
    if (fraction === null || fraction === undefined || !Number.isFinite(Number(fraction))) {
      btnEl.setAttribute('data-empty', 'true');
      arcEl.setAttribute('stroke-dashoffset', RING_CIRC.toFixed(3));
      return;
    }
    btnEl.setAttribute('data-empty', 'false');
    const clamped = core.clamp(Number(fraction), 0, 1);
    const offset = RING_CIRC * (1 - clamped);
    arcEl.setAttribute('stroke-dashoffset', offset.toFixed(3));
  }

  function renderMount(mount) {
    const isDark = detectDarkTheme();
    mount.wrap.setAttribute('data-theme', isDark ? 'dark' : 'light');

    const { quotaView, ctxView } = resolveMountModelsAndViews(mount);
    updateArc(mount.quotaBtn, mount.quotaArc, quotaView.ringFraction, state.quotaLoading && !quotaView.hasData);
    updateArc(mount.ctxBtn, mount.ctxArc, ctxView.remainingFraction, false);

    mount.quotaBtn.setAttribute('data-quota-level', resolveQuotaLevel(quotaView.ringFraction));
    const quotaWindowLabel = quotaView.ringWindowKey === '5h' ? '5 小时配额剩余' : '配额剩余';
    mount.quotaBtn.setAttribute(
      'aria-label',
      quotaView.hasData
        ? `${quotaWindowLabel} ${quotaView.ringPercentText} (${quotaView.activePool?.title || ''})`
        : '5 小时配额剩余 —'
    );
    mount.ctxBtn.setAttribute(
      'aria-label',
      ctxView.hasData
        ? `上下文窗口剩余 ${ctxView.remainingPctText} (已用 ${ctxView.summaryText})`
        : '上下文窗口剩余 —'
    );

    if (mount.hoverKind && !mount.popover.hidden) {
      renderMountPopover(mount);
    }
  }

  function renderAllMounts() {
    if (disposed) return;
    for (const mount of state.mountsByHeader.values()) {
      renderMount(mount);
    }
  }

  function syncDomMounts() {
    if (disposed) return;
    const discovered = discoverConversationHeaders();
    const activeHeaders = new Set(discovered.map(d => d.headerEl));

    for (const [hdr, mount] of Array.from(state.mountsByHeader.entries())) {
      if (!activeHeaders.has(hdr) || !hdr.isConnected) {
        if (mount.hideTimer) clearTimeout(mount.hideTimer);
        if (mount.tickTimer) clearInterval(mount.tickTimer);
        try { mount.hostEl.remove(); } catch {}
        state.mountsByHeader.delete(hdr);
      }
    }

    for (const info of discovered) {
      let mount = state.mountsByHeader.get(info.headerEl);
      if (!mount) {
        // Remove any orphaned host elements inside this header from previous runs
        for (const stale of Array.from(info.headerEl.querySelectorAll(`[${HOST_ATTR}]`))) {
          try { stale.remove(); } catch {}
        }
        mount = createMountForHeader(info);
        state.mountsByHeader.set(info.headerEl, mount);
      }

      const prevConvId = mount.convId;
      mount.convId = info.convId;
      mount.composerModel = info.composerModel;

      const target = findHeaderInsertTarget(info.headerEl);
      if (target && target.parent) {
        const needsMove = mount.hostEl.parentElement !== target.parent
          || (target.refNode && mount.hostEl.nextSibling !== target.refNode);
        if (needsMove) {
          try {
            if (target.refNode && target.refNode.parentElement === target.parent) {
              target.parent.insertBefore(mount.hostEl, target.refNode);
            } else {
              target.parent.appendChild(mount.hostEl);
            }
          } catch {}
        }
      }

      if (mount.convId && (mount.convId !== prevConvId || !state.contextByConvId.has(mount.convId.toLowerCase()))) {
        void refreshConversationContext(mount.convId, false);
      }
      renderMount(mount);
    }
  }

  // Schedule throttled DOM sync
  let syncScheduled = false;
  function scheduleSync() {
    if (disposed || syncScheduled) return;
    syncScheduled = true;
    requestAnimationFrame(() => {
      syncScheduled = false;
      syncDomMounts();
    });
  }

  // Hook History navigation for instant conversation switch updates
  const origPushState = history.pushState;
  const origReplaceState = history.replaceState;
  history.pushState = function (...args) {
    const r = origPushState.apply(this, args);
    scheduleSync();
    return r;
  };
  history.replaceState = function (...args) {
    const r = origReplaceState.apply(this, args);
    scheduleSync();
    return r;
  };

  const onRouteOrUiChange = () => scheduleSync();
  const onClickDelayed = () => setTimeout(scheduleSync, 80);
  window.addEventListener('popstate', onRouteOrUiChange);
  window.addEventListener('hashchange', onRouteOrUiChange);
  window.addEventListener('focus', onRouteOrUiChange);
  document.addEventListener('click', onClickDelayed, true);

  const observer = new MutationObserver(() => {
    scheduleSync();
  });
  if (document.documentElement) {
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-theme', 'class', 'aria-label']
    });
  }

  const quotaTimer = setInterval(() => {
    if (document.visibilityState === 'hidden') return;
    void refreshQuota(false);
  }, QUOTA_POLL_MS);

  const ctxTimer = setInterval(() => {
    if (document.visibilityState === 'hidden') return;
    syncDomMounts();
    for (const mount of state.mountsByHeader.values()) {
      if (mount.convId) void refreshConversationContext(mount.convId, false);
    }
  }, CONTEXT_POLL_MS);

  // Initial boot
  syncDomMounts();
  void refreshQuota(false);

  window.__AGDualRingsVersion = VERSION;
  window.__AGDualRingsController = {
    version: VERSION,
    getState: () => ({
      version: VERSION,
      mountCount: state.mountsByHeader.size,
      quotaFetchedAtMs: state.quotaFetchedAtMs,
      mounts: Array.from(state.mountsByHeader.values()).map(m => {
        const { quotaView, ctxView, effectiveModel } = resolveMountModelsAndViews(m);
        return {
          convId: m.convId,
          model: effectiveModel,
          quotaPct: quotaView.ringPercentText,
          poolCount: quotaView.pools.length,
          activePool: quotaView.activePool?.title || null,
          contextPct: ctxView.remainingPctText,
          contextSummary: ctxView.summaryText
        };
      })
    }),
    refreshNow: async () => {
      syncDomMounts();
      await refreshQuota(true);
      for (const m of state.mountsByHeader.values()) {
        if (m.convId) await refreshConversationContext(m.convId, true);
      }
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      history.pushState = origPushState;
      history.replaceState = origReplaceState;
      window.removeEventListener('popstate', onRouteOrUiChange);
      window.removeEventListener('hashchange', onRouteOrUiChange);
      window.removeEventListener('focus', onRouteOrUiChange);
      document.removeEventListener('click', onClickDelayed, true);
      try { observer.disconnect(); } catch {}
      clearInterval(quotaTimer);
      clearInterval(ctxTimer);
      for (const [, entry] of bridgePending) {
        clearTimeout(entry.timer);
      }
      bridgePending.clear();
      for (const mount of state.mountsByHeader.values()) {
        if (mount.hideTimer) clearTimeout(mount.hideTimer);
        if (mount.tickTimer) clearInterval(mount.tickTimer);
        try { mount.hostEl.remove(); } catch {}
      }
      state.mountsByHeader.clear();
      delete window.__AGDualRingsVersion;
      delete window.__AGDualRingsController;
    }
  };
})();
