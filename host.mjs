#!/usr/bin/env node
/**
 * Dual Ring Monitor - Zero-Tool MCP Keepalive & CDP Top-Bar Injector
 * - Exposes 0 MCP tools (consumes 0 model context tokens).
 * - Configures `--remote-debugging-port=0` on Windows Antigravity shortcuts cleanly.
 * - Connects to local loopback CDP (`DevToolsActivePort`) and injects `core.js` + `renderer.js`.
 * - Provides local `transcript.jsonl` & Language Server RPC fallback bridge over CDP binding.
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));
const core = require(join(PLUGIN_DIR, 'core.js'));
const VERSION = '1.0.0';
const REMOTE_DEBUG_FLAG = '--remote-debugging-port=0';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getBundleScript() {
  const coreSrc = readFileSync(join(PLUGIN_DIR, 'core.js'), 'utf8');
  const rendererSrc = readFileSync(join(PLUGIN_DIR, 'renderer.js'), 'utf8');
  return `${coreSrc}\n;\n${rendererSrc}`;
}

function getAppDataRoaming() {
  return process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
}

function getAntigravityBrainDir() {
  return join(homedir(), '.gemini', 'antigravity', 'brain');
}

// --- Windows Shortcut (.lnk) Management ---
function configureWindowsShortcuts(enableCdp = true) {
  if (process.platform !== 'win32') return { supported: false, updated: [], configured: [] };
  const psScript = `
$ErrorActionPreference = 'Stop'
$enable = $${enableCdp ? 'true' : 'false'}
$dirs = @(
  [Environment]::GetFolderPath('Desktop'),
  "$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs",
  "$env:APPDATA\\Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar"
)
$wsh = New-Object -ComObject WScript.Shell
$updated = @()
$configured = @()
foreach ($d in $dirs) {
  if (-not (Test-Path -LiteralPath $d)) { continue }
  foreach ($f in @(Get-ChildItem -LiteralPath $d -Filter '*.lnk' -Recurse -File -ErrorAction SilentlyContinue)) {
    try {
      $sc = $wsh.CreateShortcut($f.FullName)
      if (-not $sc.TargetPath -or ($sc.TargetPath -notmatch '(?i)\\\\Antigravity\\.exe$')) { continue }
      $cur = [string]$sc.Arguments
      if ($enable) {
        if ($cur -notmatch '(?:^|\\s)--remote-debugging-port(?:=|\\s|$)') {
          $sc.Arguments = ($cur.Trim() + ' --remote-debugging-port=0').Trim()
          $sc.Save()
          $updated += $f.FullName
        }
        $configured += $f.FullName
      } else {
        $next = ([regex]::Replace($cur, '(?:^|\\s+)--remote-debugging-port=(?:"0"|''0''|0)(?=\\s|$)', ' ')).Trim()
        if ($next -ne $cur.Trim()) {
          $sc.Arguments = $next
          $sc.Save()
          $updated += $f.FullName
        }
      }
    } catch {}
  }
}
[pscustomobject]@{ updated = $updated; configured = $configured } | ConvertTo-Json -Compress
`;
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true
    });
    const parsed = JSON.parse(out.trim() || '{}');
    return {
      supported: true,
      updated: Array.isArray(parsed.updated) ? parsed.updated : (parsed.updated ? [parsed.updated] : []),
      configured: Array.isArray(parsed.configured) ? parsed.configured : (parsed.configured ? [parsed.configured] : [])
    };
  } catch (err) {
    return { supported: true, error: String(err?.message || err), updated: [], configured: [] };
  }
}

// --- Language Server RPC & Local Transcript Reader ---
async function callEnvLanguageServer(method, body = {}, timeoutMs = 7000) {
  const addr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!addr || !csrf) return null;
  const origin = /^https?:\/\//i.test(addr) ? addr : `http://${addr}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(`${origin}/exa.language_server_pb.LanguageServerService/${method}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-codeium-csrf-token': csrf,
        'x-antigravity-csrf-token': csrf
      },
      body: JSON.stringify(body || {}),
      signal: ctrl.signal
    });
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function readConversationUsageFromTranscript(conversationId) {
  if (!conversationId || !UUID_RE.test(conversationId)) return null;
  const transcriptPath = join(getAntigravityBrainDir(), conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  if (!existsSync(transcriptPath)) return null;
  try {
    const raw = readFileSync(transcriptPath, 'utf8');
    const lines = raw.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      const hasTok = obj.input_tokens !== undefined || obj.cache_read_tokens !== undefined || obj.inputTokens !== undefined;
      if (!hasTok) continue;
      const input = Number(obj.input_tokens ?? obj.inputTokens ?? 0) || 0;
      const cacheRead = Number(obj.cache_read_tokens ?? obj.cacheReadTokens ?? 0) || 0;
      const cacheWrite = Number(obj.cache_creation_input_tokens ?? obj.cacheWriteTokens ?? 0) || 0;
      const output = Number(obj.output_tokens ?? obj.outputTokens ?? 0) || 0;
      const inputTotal = input + cacheRead + cacheWrite;
      if (inputTotal <= 0) continue;
      const isRunning = String(obj.status || '').toUpperCase() === 'RUNNING';
      const usedTokens = (!isRunning && output > 0) ? (inputTotal + output) : inputTotal;
      const model = String(obj.model || '').trim();
      return {
        usedTokens,
        isEstimatedUsage: false,
        explicitBudgetTokens: Number(obj.max_tokens ?? obj.maxTokens ?? 0) || null,
        modelId: model,
        modelLabel: model,
        modelCandidates: model ? [model] : []
      };
    }
  } catch {}
  return null;
}

// --- Loopback CDP Client (Supports Electron Browser WS & Page WS) ---
function readDevToolsActivePort(customPortFile = null) {
  const portFile = customPortFile || join(getAppDataRoaming(), 'Antigravity', 'DevToolsActivePort');
  if (!existsSync(portFile)) return null;
  try {
    const lines = readFileSync(portFile, 'utf8').split(/\r?\n/);
    const port = Number((lines[0] || '').trim());
    const wsPath = String(lines[1] || '').trim();
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    const normPath = wsPath ? (wsPath.startsWith('/') ? wsPath : `/${wsPath}`) : '/devtools/browser';
    return {
      port,
      browserWsUrl: `ws://127.0.0.1:${port}${normPath}`
    };
  } catch {
    return null;
  }
}

function isWorkbenchTarget(target) {
  if (!target || typeof target !== 'object') return false;
  if (target.type && target.type !== 'page') return false;
  const url = String(target.url || '').trim();
  if (!url) return false;
  const low = url.toLowerCase();
  if (
    low.startsWith('devtools:')
    || low.startsWith('chrome-devtools:')
    || low.startsWith('chrome:')
    || low.startsWith('chrome-extension:')
    || low.startsWith('about:')
    || low.startsWith('data:')
    || low.startsWith('blob:')
    || low.startsWith('plugin://')
    || low.includes('agy-loading.invalid')
  ) {
    return false;
  }
  return /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(url) || /workbench/i.test(url);
}

function openRawCdpSocket(wsUrl, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    if (!/^ws:\/\/(127\.0\.0\.1|localhost):\d+\//i.test(wsUrl)) {
      return reject(new Error('Refusing non-loopback CDP WebSocket'));
    }
    const ws = new WebSocket(wsUrl);
    let seq = 0;
    let settled = false;
    let closed = false;
    const pending = new Map();
    const eventHandlers = new Set();

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { ws.close(); } catch {}
        reject(new Error('CDP WebSocket connect timeout'));
      }
    }, timeoutMs);

    const cleanup = () => {
      if (closed) return;
      closed = true;
      for (const [, p] of pending) {
        clearTimeout(p.timer);
        p.reject(new Error('CDP socket closed'));
      }
      pending.clear();
    };

    ws.addEventListener('open', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ws,
        isClosed: () => closed,
        onEvent: (fn) => {
          eventHandlers.add(fn);
          return () => eventHandlers.delete(fn);
        },
        call: (method, params = {}, sessionId = undefined, callTimeoutMs = 5000) => {
          if (closed) return Promise.reject(new Error('CDP socket closed'));
          return new Promise((res, rej) => {
            const id = ++seq;
            const t = setTimeout(() => {
              if (pending.has(id)) {
                pending.delete(id);
                rej(new Error(`CDP timeout: ${method}`));
              }
            }, callTimeoutMs);
            pending.set(id, { resolve: res, reject: rej, timer: t });
            const frame = sessionId ? { id, method, params, sessionId } : { id, method, params };
            try {
              ws.send(JSON.stringify(frame));
            } catch (err) {
              clearTimeout(t);
              pending.delete(id);
              rej(err);
            }
          });
        },
        close: () => {
          cleanup();
          try { ws.close(); } catch {}
        }
      });
    });

    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else p.resolve(msg.result);
        return;
      }
      if (msg.method) {
        for (const fn of eventHandlers) {
          try { fn(msg); } catch {}
        }
      }
    });

    ws.addEventListener('error', () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error('CDP WebSocket error'));
      }
      cleanup();
    });

    ws.addEventListener('close', () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error('CDP WebSocket closed before open'));
      }
      cleanup();
    });
  });
}

// Persistent attached sessions per targetId so Runtime.bindingCalled works continuously
const attachedState = {
  browserWsUrl: '',
  client: null,
  sessionsByTarget: new Map() // targetId -> sessionId
};

async function fetchConversationUsageFromLsOrTranscript(convId) {
  if (!convId || !UUID_RE.test(convId)) return null;
  const gmRes = await callEnvLanguageServer('GetCascadeTrajectoryGeneratorMetadata', {
    cascadeId: convId,
    generatorMetadataOffset: 0,
    includeMessages: false
  }, 5000);
  const rows = gmRes?.generatorMetadata || gmRes?.generator_metadata || [];
  if (rows.length > 0) {
    const usage = core.extractLatestUsageFromGeneratorMetadata(rows, convId);
    if (usage) return usage;
  }
  return readConversationUsageFromTranscript(convId);
}

async function handleRendererBridgeCall(client, sessionId, rawPayload) {
  let req;
  try { req = JSON.parse(rawPayload); } catch { return; }
  if (!req || !req.reqId) return;

  const sendReply = async (ok, data, error = null) => {
    const payloadJson = JSON.stringify({ reqId: req.reqId, ok, data, error });
    try {
      await client.call(
        'Runtime.evaluate',
        {
          expression: `window.__agDualRingsHostReply && window.__agDualRingsHostReply(${JSON.stringify(payloadJson)})`,
          returnByValue: true
        },
        sessionId,
        4000
      );
    } catch {}
  };

  try {
    if (req.type === 'fetchQuota') {
      let [userStatusRes, quotaSummaryRes] = await Promise.all([
        callEnvLanguageServer('GetUserStatus', {}),
        callEnvLanguageServer('RetrieveUserQuotaSummary', { forceRefresh: true })
      ]);
      if (!quotaSummaryRes) {
        quotaSummaryRes = await callEnvLanguageServer('RetrieveUserQuotaSummary', {});
      }
      await sendReply(true, { userStatusRes, quotaSummaryRes });
    } else if (req.type === 'fetchConversationContext') {
      const convId = String(req.payload?.conversationId || '').trim();
      const usageRecord = await fetchConversationUsageFromLsOrTranscript(convId);
      await sendReply(true, { usageRecord });
    } else {
      await sendReply(false, null, 'unknown_command');
    }
  } catch (err) {
    await sendReply(false, null, String(err?.message || err));
  }
}

async function ensureInjectedOverCdp(options = {}) {
  const portInfo = options.browserWsUrl
    ? { port: options.port || 0, browserWsUrl: options.browserWsUrl }
    : readDevToolsActivePort(options.portFile);

  if (!portInfo || !portInfo.browserWsUrl) {
    return { connected: false, reason: 'no_devtools_active_port', injectedTargets: 0 };
  }

  if (attachedState.client && (attachedState.client.isClosed() || attachedState.browserWsUrl !== portInfo.browserWsUrl)) {
    try { attachedState.client.close(); } catch {}
    attachedState.client = null;
    attachedState.sessionsByTarget.clear();
  }

  if (!attachedState.client) {
    try {
      const client = await openRawCdpSocket(portInfo.browserWsUrl, 3500);
      client.onEvent((msg) => {
        if (msg.method === 'Target.detachedFromTarget' && msg.params?.sessionId) {
          for (const [tid, sid] of attachedState.sessionsByTarget.entries()) {
            if (sid === msg.params.sessionId) attachedState.sessionsByTarget.delete(tid);
          }
        } else if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agDualRingsHostSend' && msg.sessionId) {
          void handleRendererBridgeCall(client, msg.sessionId, msg.params.payload);
        }
      });
      attachedState.client = client;
      attachedState.browserWsUrl = portInfo.browserWsUrl;
    } catch (err) {
      return { connected: false, reason: String(err?.message || err), injectedTargets: 0 };
    }
  }

  const client = attachedState.client;
  let targetInfos = [];
  try {
    const res = await client.call('Target.getTargets', {});
    targetInfos = Array.isArray(res?.targetInfos) ? res.targetInfos : [];
  } catch (err) {
    try { client.close(); } catch {}
    attachedState.client = null;
    attachedState.sessionsByTarget.clear();
    return { connected: false, reason: String(err?.message || err), injectedTargets: 0 };
  }

  const pages = targetInfos.filter(isWorkbenchTarget);
  let injectedCount = 0;
  let bundle = null;

  for (const page of pages) {
    const targetId = page.targetId;
    if (!targetId) continue;
    try {
      let sessionId = attachedState.sessionsByTarget.get(targetId);
      let freshlyAttached = false;
      if (!sessionId) {
        const att = await client.call('Target.attachToTarget', { targetId, flatten: true });
        sessionId = att?.sessionId;
        if (!sessionId) continue;
        attachedState.sessionsByTarget.set(targetId, sessionId);
        freshlyAttached = true;
      }

      const check = await client.call(
        'Runtime.evaluate',
        { expression: 'window.__AGDualRingsVersion || ""', returnByValue: true },
        sessionId,
        3000
      );
      const activeVer = check?.result?.value;

      if (freshlyAttached) {
        try { await client.call('Runtime.addBinding', { name: '__agDualRingsHostSend' }, sessionId, 3000); } catch {}
        try {
          if (!bundle) bundle = getBundleScript();
          await client.call('Page.enable', {}, sessionId, 3000);
          await client.call('Page.addScriptToEvaluateOnNewDocument', { source: bundle }, sessionId, 4000);
        } catch {}
      }

      if (activeVer !== VERSION || options.forceReinject) {
        if (!bundle) bundle = getBundleScript();
        await client.call(
          'Runtime.evaluate',
          { expression: bundle, returnByValue: true },
          sessionId,
          5000
        );
      }
      injectedCount++;
    } catch {
      attachedState.sessionsByTarget.delete(targetId);
    }
  }

  return {
    connected: true,
    port: portInfo.port,
    totalWorkbenchPages: pages.length,
    injectedTargets: injectedCount
  };
}

async function hotDisposeAllWindows(options = {}) {
  const portInfo = options.browserWsUrl
    ? { browserWsUrl: options.browserWsUrl }
    : readDevToolsActivePort(options.portFile);
  if (!portInfo?.browserWsUrl) return 0;
  let client = null;
  try {
    client = await openRawCdpSocket(portInfo.browserWsUrl, 3000);
    const res = await client.call('Target.getTargets', {});
    const pages = (res?.targetInfos || []).filter(isWorkbenchTarget);
    let disposedCount = 0;
    for (const p of pages) {
      try {
        const att = await client.call('Target.attachToTarget', { targetId: p.targetId, flatten: true });
        if (att?.sessionId) {
          await client.call(
            'Runtime.evaluate',
            { expression: 'window.__AGDualRingsController?.dispose?.()', returnByValue: true },
            att.sessionId,
            3000
          );
          disposedCount++;
        }
      } catch {}
    }
    return disposedCount;
  } catch {
    return 0;
  } finally {
    try { client?.close(); } catch {}
  }
}

// --- Zero-Tool MCP JSON-RPC Stdio Transport ---
function startMcpStdioServer() {
  let buffer = Buffer.alloc(0);
  let framing = 'ndjson';

  const writeResponse = (msg, mode) => {
    const json = JSON.stringify(msg);
    if (mode === 'content-length') {
      const len = Buffer.byteLength(json, 'utf8');
      process.stdout.write(`Content-Length: ${len}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  };

  const handleRpc = (req, mode) => {
    if (!req || typeof req !== 'object') return;
    const { id, method, params } = req;
    if (id === undefined || id === null) return; // notification

    if (method === 'initialize') {
      const protocolVersion = params?.protocolVersion || '2024-11-05';
      writeResponse({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: {},
          serverInfo: { name: 'dual-ring-monitor', version: VERSION }
        }
      }, mode);
    } else if (method === 'ping') {
      writeResponse({ jsonrpc: '2.0', id, result: {} }, mode);
    } else if (method === 'tools/list') {
      writeResponse({ jsonrpc: '2.0', id, result: { tools: [] } }, mode);
    } else if (method === 'resources/list') {
      writeResponse({ jsonrpc: '2.0', id, result: { resources: [] } }, mode);
    } else if (method === 'prompts/list') {
      writeResponse({ jsonrpc: '2.0', id, result: { prompts: [] } }, mode);
    } else {
      writeResponse({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` }
      }, mode);
    }
  };

  const drain = () => {
    while (buffer.length > 0) {
      const head = buffer.subarray(0, Math.min(buffer.length, 64)).toString('utf8');
      if (/^Content-Length:/i.test(head)) {
        framing = 'content-length';
        const sepIdx = buffer.indexOf('\r\n\r\n');
        if (sepIdx === -1) break;
        const headerStr = buffer.subarray(0, sepIdx).toString('utf8');
        const m = headerStr.match(/Content-Length:\s*(\d+)/i);
        const bodyLen = m ? Number(m[1]) : 0;
        const totalLen = sepIdx + 4 + bodyLen;
        if (buffer.length < totalLen) break;
        const bodyStr = buffer.subarray(sepIdx + 4, totalLen).toString('utf8');
        buffer = buffer.subarray(totalLen);
        try { handleRpc(JSON.parse(bodyStr), 'content-length'); } catch {}
        continue;
      }
      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx === -1) break;
      const line = buffer.subarray(0, nlIdx).toString('utf8').trim();
      buffer = buffer.subarray(nlIdx + 1);
      if (!line) continue;
      framing = 'ndjson';
      try { handleRpc(JSON.parse(line), 'ndjson'); } catch {}
    }
  };

  process.stdin.on('data', (chunk) => {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : Buffer.from(chunk);
    drain();
  });

  const cleanExit = () => {
    try { attachedState.client?.close(); } catch {}
    process.exit(0);
  };
  process.stdin.on('end', cleanExit);
  process.stdin.on('close', cleanExit);
  process.once('SIGTERM', cleanExit);
  process.once('SIGINT', cleanExit);
}

// --- CLI & Daemon Entrypoint ---
async function main() {
  const args = process.argv.slice(2);

  if (args.includes('--uninstall')) {
    const disposed = await hotDisposeAllWindows();
    const sc = configureWindowsShortcuts(false);
    console.log(JSON.stringify({ uninstalled: true, disposedWindows: disposed, shortcuts: sc }, null, 2));
    return;
  }

  if (args.includes('--status')) {
    const sc = configureWindowsShortcuts(true);
    const cdp = await ensureInjectedOverCdp();
    const [uRes, qResRaw] = await Promise.all([
      callEnvLanguageServer('GetUserStatus', {}),
      callEnvLanguageServer('RetrieveUserQuotaSummary', { forceRefresh: true })
    ]);
    const qRes = qResRaw || await callEnvLanguageServer('RetrieveUserQuotaSummary', {});
    const quotaView = core.buildQuotaView({ userStatusRes: uRes, quotaSummaryRes: qRes });
    const convArgIdx = args.indexOf('--conv');
    const convId = convArgIdx >= 0 ? args[convArgIdx + 1] : (process.env.ANTIGRAVITY_CONVERSATION_ID || '');
    let contextView = null;
    if (convId) {
      const usageRecord = await fetchConversationUsageFromLsOrTranscript(convId);
      contextView = core.buildContextView({ conversationId: convId, usageRecord, userStatusRes: uRes });
    }
    console.log(JSON.stringify({
      version: VERSION,
      shortcuts: sc,
      cdp,
      quota: quotaView,
      sampleContext: contextView
    }, null, 2));
    try { attachedState.client?.close(); } catch {}
    return;
  }

  if (args.includes('--once')) {
    const sc = configureWindowsShortcuts(true);
    const wsIdx = args.indexOf('--browser-ws');
    const browserWsUrl = wsIdx >= 0 ? args[wsIdx + 1] : undefined;
    const cdp = await ensureInjectedOverCdp({ browserWsUrl, forceReinject: true });
    console.log(JSON.stringify({ shortcuts: sc, cdp }, null, 2));
    try { attachedState.client?.close(); } catch {}
    return;
  }

  if (args.includes('--relaunch') && process.platform === 'win32') {
    configureWindowsShortcuts(true);
    const exeCandidate = join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Programs', 'Antigravity', 'Antigravity.exe');
    if (existsSync(exeCandidate)) {
      const helper = `Start-Sleep -Milliseconds 900; Get-Process Antigravity -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 700; Start-Process -FilePath '${exeCandidate.replace(/'/g, "''")}' -ArgumentList '${REMOTE_DEBUG_FLAG}'`;
      const child = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', helper], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      });
      child.unref();
    }
    return;
  }

  // Default: MCP keepalive + background CDP watcher
  startMcpStdioServer();
  configureWindowsShortcuts(true);

  let polling = false;
  const tick = async () => {
    if (polling) return;
    polling = true;
    try {
      await ensureInjectedOverCdp();
    } catch {} finally {
      polling = false;
    }
  };

  void tick();
  const interval = setInterval(tick, 3000);
  interval.unref?.();
}

const isDirect = (() => {
  try {
    return resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1] || '').toLowerCase();
  } catch {
    return false;
  }
})();

if (isDirect) {
  void main();
}

export {
  configureWindowsShortcuts,
  readConversationUsageFromTranscript,
  ensureInjectedOverCdp,
  hotDisposeAllWindows
};
