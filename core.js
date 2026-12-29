/**
 * Dual Ring Monitor - Core Quota Pools & Context Budget Engine
 * Portions adapted from elvisc06/antigravity-context-viewer (MIT License).
 */
(function (root) {
  'use strict';

  const STATIC_MODEL_MAX_CONTEXT_TOKENS = Object.freeze({
    'gemini-helium': 1000000,
    'gemini-4-neon': 1000000,
    'gemini-4-hydrogen': 1000000,
    'gemini-4-carbon': 1000000,
    'gemini-4-argon': 1000000,
    'gemini-3.8-flash': 1000000,
    'gemini-3.5-flash-lite': 1000000,
    'gemini-3.1-pro': 1000000,
    'gemini-2.5-pro': 1000000,
    'gemini-2.5-flash': 1000000,
    'claude-opus': 200000,
    'claude-sonnet': 200000,
    'claude-haiku': 200000,
    'gpt-oss-120b': 128000
  });

  const POOL_ORDER = Object.freeze({
    gemini: 10,
    argon: 20,
    carbon: 30,
    helium: 40,
    third_party: 50
  });

  const POOL_DEFAULT_TITLES = Object.freeze({
    gemini: 'Gemini',
    argon: 'Gemini 4 Argon',
    carbon: 'Gemini 4 Carbon',
    helium: 'Gemini Helium',
    third_party: 'Claude & GPT'
  });

  const THIRD_PARTY_RE = /\b(?:claude|sonnet|opus|haiku|anthropic|gpt|openai|o1|o3|o4|oss-\d+b|3p|third[-_\s]?party)\b/i;

  function clamp(val, min, max) {
    const n = Number(val);
    if (!Number.isFinite(n)) return min;
    return Math.min(max, Math.max(min, n));
  }

  function parseTimestampMs(raw) {
    if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return null;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      return raw > 1e9 && raw < 1e11 ? Math.trunc(raw * 1000) : Math.trunc(raw);
    }
    if (typeof raw === 'string') {
      const s = raw.trim();
      if (!s) return null;
      if (/^\d+(\.\d+)?$/.test(s)) {
        const n = Number(s);
        if (Number.isFinite(n) && n > 0) return n > 1e9 && n < 1e11 ? Math.trunc(n * 1000) : Math.trunc(n);
      }
      const parsed = Date.parse(s);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    return null;
  }

  function formatPercentText(fraction) {
    if (fraction === null || fraction === undefined || !Number.isFinite(Number(fraction))) return '—';
    const pct = clamp(Number(fraction), 0, 1) * 100;
    if (pct <= 0) return '0%';
    if (pct >= 99.95) return '100%';
    if (pct < 10 && Math.abs(pct - Math.round(pct)) >= 0.05) return `${pct.toFixed(1)}%`;
    return `${Math.round(pct)}%`;
  }

  function formatTokensCompact(tokens) {
    const n = Number(tokens);
    if (!Number.isFinite(n) || n < 0) return '—';
    if (n >= 1000000) {
      const m = n / 1000000;
      const str = m >= 10 ? m.toFixed(0) : m.toFixed(2).replace(/\.?0+$/, '');
      return `${str}M`;
    }
    if (n >= 1000) {
      const k = n / 1000;
      const str = k >= 100 ? String(Math.round(k)) : k.toFixed(1).replace(/\.0$/, '');
      return `${str}K`;
    }
    return String(Math.round(n));
  }

  function formatExactTokens(tokens) {
    const n = Number(tokens);
    if (!Number.isFinite(n) || n < 0) return '—';
    return Math.round(n).toLocaleString('en-US');
  }

  function formatQuotaResetMeta(resetTimeRaw, nowMs = Date.now()) {
    const resetAtMs = parseTimestampMs(resetTimeRaw);
    if (!resetAtMs) {
      return {
        hasResetTime: false,
        resetTimeIso: null,
        resetAtMs: null,
        resetTimeText: '—',
        countdownText: '—',
        isResetPassed: false
      };
    }
    const d = new Date(resetAtMs);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    const nowYear = new Date(nowMs).getFullYear();
    const resetTimeText = yyyy === nowYear ? `${mm}-${dd} ${hh}:${mi}` : `${yyyy}-${mm}-${dd} ${hh}:${mi}`;

    const diffMs = resetAtMs - nowMs;
    if (diffMs <= 0) {
      return {
        hasResetTime: true,
        resetTimeIso: typeof resetTimeRaw === 'string' ? resetTimeRaw : d.toISOString(),
        resetAtMs,
        resetTimeText,
        countdownText: '即将重置',
        isResetPassed: true
      };
    }

    let countdownText;
    if (diffMs >= 60000) {
      const totalMins = Math.floor(diffMs / 60000);
      const days = Math.floor(totalMins / 1440);
      const hours = Math.floor((totalMins % 1440) / 60);
      const mins = totalMins % 60;
      if (days > 0) countdownText = `${days}天${hours}小时`;
      else if (hours > 0) countdownText = `${hours}小时${mins}分`;
      else countdownText = `${mins}分`;
    } else {
      countdownText = `${Math.max(1, Math.ceil(diffMs / 1000))}秒`;
    }

    return {
      hasResetTime: true,
      resetTimeIso: typeof resetTimeRaw === 'string' ? resetTimeRaw : d.toISOString(),
      resetAtMs,
      resetTimeText,
      countdownText,
      isResetPassed: false
    };
  }

  function parseQuotaFraction(rawObj, nowMs = Date.now()) {
    if (!rawObj || typeof rawObj !== 'object') return null;
    if (rawObj.noPermission === true || rawObj.no_permission === true) {
      return { remainingFraction: null, noPermission: true, resetTime: null };
    }
    const resetRaw = rawObj.resetTime || rawObj.reset_time || rawObj.resetTimeIso || null;
    let frac = null;

    const directCandidates = [rawObj.remainingFraction, rawObj.remaining_fraction, rawObj.fraction];
    for (const c of directCandidates) {
      const n = typeof c === 'number' ? c : (typeof c === 'string' && c.trim() !== '' ? Number(c) : NaN);
      if (Number.isFinite(n)) {
        frac = clamp(n, 0, 1);
        break;
      }
    }
    if (frac === null) {
      const pctCandidates = [rawObj.remainingPercentage, rawObj.remaining_percentage, rawObj.percentRemaining, rawObj.percent_remaining];
      for (const c of pctCandidates) {
        const n = typeof c === 'number' ? c : (typeof c === 'string' && c.trim() !== '' ? Number(c) : NaN);
        if (Number.isFinite(n)) {
          frac = clamp(n / 100, 0, 1);
          break;
        }
      }
    }
    if (frac === null) {
      const usedCandidates = [rawObj.usedFraction, rawObj.used_fraction];
      for (const c of usedCandidates) {
        const n = typeof c === 'number' ? c : (typeof c === 'string' && c.trim() !== '' ? Number(c) : NaN);
        if (Number.isFinite(n)) {
          frac = clamp(1 - n, 0, 1);
          break;
        }
      }
    }
    if (frac === null && rawObj.disabled === true) {
      frac = 0;
    }
    // Proto3 zero-value omission when remainingFraction === 0.0 and resetTime is in the future
    if (frac === null && resetRaw) {
      const resetMs = parseTimestampMs(resetRaw);
      if (resetMs && resetMs > nowMs) {
        frac = 0;
      }
    }
    if (frac === null) return null;
    return {
      remainingFraction: frac,
      noPermission: false,
      resetTime: resetRaw
    };
  }

  function classifyBucketWindow(bucket, nowMs = Date.now()) {
    const w = String(bucket?.window || '').trim().toLowerCase();
    const hint = `${w} ${bucket?.bucketId || bucket?.bucket_id || ''} ${bucket?.displayName || bucket?.display_name || ''}`.toLowerCase();
    if (/(?:^|[-_\s])5-?h(?:ours?)?(?:$|[-_\s])|five[-_\s]?hour/.test(hint)) return '5h';
    if (/(?:^|[-_\s])(?:weekly|week|7-?d(?:ays?)?)(?:$|[-_\s])/.test(hint)) return 'weekly';
    const resetMs = parseTimestampMs(bucket?.resetTime || bucket?.reset_time);
    if (resetMs && resetMs > 0 && resetMs <= nowMs + 6 * 3600 * 1000) return '5h';
    return 'weekly';
  }

  function detectModelFamilyKey(rawText) {
    const s = String(rawText || '').trim().toLowerCase();
    if (!s) return 'unknown';
    if (s.includes('carbon') || s.includes('m670')) return 'carbon';
    if (s.includes('argon') || s.includes('m668') || /\bgemini-pro-orchestrator(?:-(?:argon|g1))?\b/.test(s)) return 'argon';
    if (s.includes('helium') || /\bm55[6-9]\b/.test(s)) return 'helium';
    if (s.includes('neon') || s.includes('hydrogen') || s.includes('flash') || s.includes('gemini')) return 'gemini';
    if (THIRD_PARTY_RE.test(s)) return 'third_party';
    if (s.includes('orchestrator')) return 'gemini';
    return 'unknown';
  }

  function classifyPoolIdentity({ groupId = '', groupName = '', groupDesc = '', bucketId = '', bucketName = '', modelIds = [] }) {
    const bText = `${bucketId || ''} ${bucketName || ''}`.trim();
    const gText = `${groupId || ''} ${groupName || ''}`.trim();
    const primary = `${bText} ${gText}`.trim();
    const desc = String(groupDesc || '').trim();
    const modelsText = Array.isArray(modelIds) ? modelIds.join(' ') : '';

    if (/\bcarbon\b/i.test(primary) || (/\bcarbon\b/i.test(desc) && !/\bflash\b/i.test(desc) && !/^gemini models$/i.test(String(groupName || '').trim()))) {
      return { poolKey: 'carbon', title: POOL_DEFAULT_TITLES.carbon };
    }
    if (/\bargon\b/i.test(primary) || (/\bargon\b/i.test(desc) && !/\bflash\b/i.test(desc) && !/^gemini models$/i.test(String(groupName || '').trim()))) {
      return { poolKey: 'argon', title: POOL_DEFAULT_TITLES.argon };
    }
    if (
      /\bhelium\b/i.test(primary)
      && !/\b(?:hydrogen|neon|flash|argon|carbon|claude|gpt|3p)\b/i.test(`${primary} ${desc} ${modelsText}`)
    ) {
      return { poolKey: 'helium', title: POOL_DEFAULT_TITLES.helium };
    }
    if (THIRD_PARTY_RE.test(primary) || (!/\bgemini\b/i.test(primary) && THIRD_PARTY_RE.test(`${desc} ${modelsText}`))) {
      return { poolKey: 'third_party', title: POOL_DEFAULT_TITLES.third_party };
    }
    if (/\b(?:gemini|neon|hydrogen|flash|helium)\b/i.test(`${primary} ${desc} ${modelsText}`)) {
      return { poolKey: 'gemini', title: POOL_DEFAULT_TITLES.gemini };
    }
    const clean = String(groupName || groupId || bucketName || bucketId || 'Other').trim();
    return {
      poolKey: `other_${clean.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`,
      title: clean
    };
  }

  function fractionsMatchSharedPool(a, b) {
    if (!a || !b) return false;
    if (!Number.isFinite(a.remainingFraction) || !Number.isFinite(b.remainingFraction)) return false;
    if (Math.abs(a.remainingFraction - b.remainingFraction) > 0.015) return false;
    const ra = parseTimestampMs(a.resetTime);
    const rb = parseTimestampMs(b.resetTime);
    if (ra && rb && Math.abs(ra - rb) > 120000) return false;
    return true;
  }

  function normalizeModelToken(str) {
    return String(str || '')
      .trim()
      .toLowerCase()
      .replace(/^models\//, '')
      .replace(/\((high|xhigh|medium|low|minimal)\)/g, ' $1 ')
      .replace(/[^a-z0-9.]+/g, '-')
      .replace(/^-+|-+$/g, '');
  }

  function extractClientConfigsAndCatalog(userStatusRes) {
    const rootObj = userStatusRes?.userStatus || userStatusRes?.user_status || userStatusRes || null;
    const cfgData = rootObj?.cascadeModelConfigData || rootObj?.cascade_model_config_data || null;
    const rawConfigs = cfgData?.clientModelConfigs || cfgData?.client_model_configs || [];
    const clientConfigs = Array.isArray(rawConfigs) ? rawConfigs : [];
    const defaultOverride = cfgData?.defaultOverrideModelConfig || cfgData?.default_override_model_config || null;
    const availableModels = rootObj?.availableModels || rootObj?.available_models || rootObj?.availableModelDetails || null;
    return { rootObj, clientConfigs, defaultOverride, availableModels };
  }

  function isClientConfigUnavailable(cfg) {
    if (!cfg || typeof cfg !== 'object') return true;
    if (cfg.disabled === true || cfg.isDisabled === true || cfg.unavailable === true || cfg.isUnavailable === true || cfg.enabled === false) {
      return true;
    }
    const tag = String(cfg.tagTitle || cfg.tag_title || '').trim();
    if (tag && /unavailable|disabled|不可用|无权限|無權限/i.test(tag)) return true;
    return false;
  }

  function buildBucketDisplay(rawEntry, windowKey, nowMs) {
    if (!rawEntry) return null;
    const resetMeta = formatQuotaResetMeta(rawEntry.resetTime, nowMs);
    return {
      windowKey,
      windowLabel: windowKey === '5h' ? '5 小时' : '每周',
      windowShort: windowKey === '5h' ? '5H' : '7D',
      remainingFraction: rawEntry.remainingFraction,
      percentText: formatPercentText(rawEntry.remainingFraction),
      isExhausted: rawEntry.remainingFraction <= 0,
      hasResetTime: resetMeta.hasResetTime,
      resetTimeIso: resetMeta.resetTimeIso,
      resetAtMs: resetMeta.resetAtMs,
      resetTimeText: resetMeta.resetTimeText,
      countdownText: resetMeta.countdownText,
      isResetPassed: resetMeta.isResetPassed
    };
  }

  function buildQuotaView({ userStatusRes = null, quotaSummaryRes = null, currentModel = null, fetchedAtMs = Date.now(), nowMs = Date.now() } = {}) {
    const { clientConfigs, defaultOverride } = extractClientConfigsAndCatalog(userStatusRes);
    const summaryRoot = quotaSummaryRes?.response || quotaSummaryRes || null;
    const rawGroups = Array.isArray(summaryRoot?.groups) ? summaryRoot.groups.slice() : [];
    if (rawGroups.length === 0 && Array.isArray(summaryRoot?.buckets) && summaryRoot.buckets.length > 0) {
      rawGroups.push({ displayName: '', description: '', buckets: summaryRoot.buckets });
    }

    const builders = new Map();
    const ensureBuilder = (poolKey, title) => {
      let b = builders.get(poolKey);
      if (!b) {
        b = {
          poolKey,
          title: POOL_DEFAULT_TITLES[poolKey] || title || poolKey,
          seenInSummary: false,
          noPermission: false,
          bucket5h: null,
          bucketWeekly: null,
          fallbackBucket: null,
          models: [],
          modelTokens: new Set()
        };
        builders.set(poolKey, b);
      }
      return b;
    };

    for (const grp of rawGroups) {
      if (!grp || typeof grp !== 'object') continue;
      const grpDisabled = Boolean(grp.disabled || grp.noPermission || grp.no_permission);
      const grpBuckets = Array.isArray(grp.buckets) ? grp.buckets : [];
      const modelIds = Array.isArray(grp.modelIds) ? grp.modelIds : (Array.isArray(grp.model_ids) ? grp.model_ids : []);

      for (const b of grpBuckets) {
        if (!b || typeof b !== 'object') continue;
        const ident = classifyPoolIdentity({
          groupId: grp.groupId || grp.group_id || '',
          groupName: grp.displayName || grp.display_name || grp.name || '',
          groupDesc: grp.description || '',
          bucketId: b.bucketId || b.bucket_id || b.id || '',
          bucketName: b.displayName || b.display_name || '',
          modelIds
        });
        if (grpDisabled || b.noPermission === true || b.no_permission === true) {
          continue;
        }
        const parsed = parseQuotaFraction(b, nowMs);
        if (!parsed || parsed.noPermission) continue;

        const builder = ensureBuilder(ident.poolKey, ident.title);
        builder.seenInSummary = true;
        const win = classifyBucketWindow(b, nowMs);
        const entry = {
          remainingFraction: parsed.remainingFraction,
          resetTime: parsed.resetTime
        };

        if (win === '5h') {
          if (!builder.bucket5h) {
            builder.bucket5h = entry;
          } else if (!builder.bucketWeekly) {
            const prevMs = parseTimestampMs(builder.bucket5h.resetTime);
            const nextMs = parseTimestampMs(entry.resetTime);
            if (prevMs && nextMs && nextMs < prevMs) {
              builder.bucketWeekly = builder.bucket5h;
              builder.bucket5h = entry;
            } else {
              builder.bucketWeekly = entry;
            }
          } else if (entry.remainingFraction < builder.bucket5h.remainingFraction) {
            builder.bucket5h = entry;
          }
        } else {
          if (!builder.bucketWeekly || entry.remainingFraction < builder.bucketWeekly.remainingFraction) {
            builder.bucketWeekly = entry;
          }
        }
      }
    }

    // Sample clientModelConfigs for Pro-tier split Argon/Carbon detection & model mapping
    let sampleStdGemini = null;
    let sampleArgon = null;
    let sampleCarbon = null;

    for (const cfg of clientConfigs) {
      if (isClientConfigUnavailable(cfg)) continue;
      const label = String(cfg.label || cfg.modelDisplayName || cfg.modelId || cfg.modelOrAlias?.model || '').trim();
      const identText = `${cfg.modelId || ''} ${cfg.modelOrAlias?.model || ''} ${cfg.modelOrAlias?.alias || ''} ${label}`;
      const fam = detectModelFamilyKey(identText);
      const q = parseQuotaFraction(cfg.quotaInfo || cfg.quota_info, nowMs);
      if (!q || q.noPermission) continue;
      if (fam === 'carbon' && !sampleCarbon) sampleCarbon = q;
      else if (fam === 'argon' && !sampleArgon) sampleArgon = q;
      else if ((fam === 'gemini' || fam === 'helium') && !sampleStdGemini) sampleStdGemini = q;
    }

    const geminiBuilder = builders.get('gemini');
    if (!builders.has('argon') && sampleArgon) {
      const hasBase = Boolean(sampleStdGemini || geminiBuilder?.bucket5h || geminiBuilder?.bucketWeekly);
      const isShared = fractionsMatchSharedPool(sampleArgon, sampleStdGemini)
        || fractionsMatchSharedPool(sampleArgon, geminiBuilder?.bucket5h)
        || fractionsMatchSharedPool(sampleArgon, geminiBuilder?.bucketWeekly);
      if (hasBase && !isShared) {
        const ab = ensureBuilder('argon', POOL_DEFAULT_TITLES.argon);
        ab.bucketWeekly = sampleArgon;
      }
    }
    if (!builders.has('carbon') && sampleCarbon) {
      const argonBuilder = builders.get('argon');
      const hasBase = Boolean(sampleStdGemini || sampleArgon || geminiBuilder?.bucket5h || geminiBuilder?.bucketWeekly || argonBuilder?.bucketWeekly);
      const isShared = fractionsMatchSharedPool(sampleCarbon, sampleStdGemini)
        || fractionsMatchSharedPool(sampleCarbon, sampleArgon)
        || fractionsMatchSharedPool(sampleCarbon, geminiBuilder?.bucket5h)
        || fractionsMatchSharedPool(sampleCarbon, geminiBuilder?.bucketWeekly)
        || fractionsMatchSharedPool(sampleCarbon, argonBuilder?.bucketWeekly);
      if (hasBase && !isShared) {
        const cb = ensureBuilder('carbon', POOL_DEFAULT_TITLES.carbon);
        cb.bucketWeekly = sampleCarbon;
      }
    }

    const hasArgonPool = builders.has('argon');
    const hasCarbonPool = builders.has('carbon');
    const hasHeliumPool = builders.has('helium');

    for (const cfg of clientConfigs) {
      if (isClientConfigUnavailable(cfg)) continue;
      const rawPlaceholder = String(cfg.modelOrAlias?.model || '').trim();
      const modelId = String(cfg.modelId || '').trim();
      const label = String(cfg.label || cfg.modelDisplayName || modelId || rawPlaceholder).trim();
      const fam = detectModelFamilyKey(`${modelId} ${rawPlaceholder} ${label}`);
      if (fam === 'unknown') continue;

      let targetKey = 'gemini';
      if (fam === 'carbon' && hasCarbonPool) targetKey = 'carbon';
      else if (fam === 'argon' && hasArgonPool) targetKey = 'argon';
      else if (fam === 'helium' && hasHeliumPool) targetKey = 'helium';
      else if (fam === 'third_party') targetKey = 'third_party';
      else targetKey = 'gemini';

      const b = ensureBuilder(targetKey, POOL_DEFAULT_TITLES[targetKey]);
      if (label && !b.models.includes(label)) b.models.push(label);
      for (const tok of [modelId, rawPlaceholder, cfg.modelOrAlias?.alias, label]) {
        const norm = normalizeModelToken(tok);
        if (norm) b.modelTokens.add(norm);
      }

      const cfgQ = parseQuotaFraction(cfg.quotaInfo || cfg.quota_info, nowMs);
      if (cfgQ && !cfgQ.noPermission && !b.bucket5h && !b.bucketWeekly) {
        const rMs = parseTimestampMs(cfgQ.resetTime);
        const isWeekly = targetKey === 'argon' || targetKey === 'carbon' || (rMs && rMs > nowMs + 6 * 3600 * 1000);
        if (isWeekly) b.bucketWeekly = cfgQ;
        else if (!b.fallbackBucket || cfgQ.remainingFraction < b.fallbackBucket.remainingFraction) b.fallbackBucket = cfgQ;
      }
    }

    const pools = [];
    for (const b of builders.values()) {
      const b5h = buildBucketDisplay(b.bucket5h || b.fallbackBucket, '5h', nowMs);
      const bWk = buildBucketDisplay(b.bucketWeekly, 'weekly', nowMs);
      if (!b5h && !bWk) continue;

      const availableBuckets = [b5h, bWk].filter(Boolean);
      let primaryBucket = availableBuckets[0];
      for (const cand of availableBuckets) {
        if (cand.remainingFraction < primaryBucket.remainingFraction - 1e-6) {
          primaryBucket = cand;
        }
      }

      pools.push({
        poolKey: b.poolKey,
        title: b.title,
        bucket5h: b5h,
        bucketWeekly: bWk,
        primaryBucket,
        remainingFraction: primaryBucket.remainingFraction,
        percentText: primaryBucket.percentText,
        models: b.models,
        _modelTokens: b.modelTokens
      });
    }

    pools.sort((a, b) => {
      const oa = POOL_ORDER[a.poolKey] ?? 999;
      const ob = POOL_ORDER[b.poolKey] ?? 999;
      return oa !== ob ? oa - ob : a.title.localeCompare(b.title);
    });

    // Resolve active model -> active pool
    const effectiveModelCandidate = currentModel
      || defaultOverride?.modelId
      || defaultOverride?.modelOrAlias?.model
      || defaultOverride?.label
      || null;

    const activePool = matchModelToPool(effectiveModelCandidate, pools);
    for (const p of pools) {
      p.isActive = Boolean(activePool && p.poolKey === activePool.poolKey);
      delete p._modelTokens;
    }

    return {
      hasData: pools.length > 0,
      fetchedAtMs,
      pools,
      activePool: activePool || null,
      ringFraction: activePool ? activePool.remainingFraction : null,
      ringPercentText: activePool ? activePool.percentText : '—'
    };
  }

  function matchModelToPool(modelInput, pools) {
    if (!Array.isArray(pools) || pools.length === 0) return null;
    const rawStr = typeof modelInput === 'string'
      ? modelInput.trim()
      : String(modelInput?.modelId || modelInput?.label || modelInput?.model || '').trim();

    if (rawStr && !/^(未选择模型|none|select model|unknown)$/i.test(rawStr)) {
      const norm = normalizeModelToken(rawStr);
      if (norm) {
        for (const p of pools) {
          if (p._modelTokens && p._modelTokens.has(norm)) return p;
        }
        // Prefix/base match without effort suffix (-high/-medium/-low/-xhigh)
        const baseNorm = norm.replace(/-(?:xhigh|high|medium|low|minimal|tiered-high|tiered)$/i, '');
        if (baseNorm && baseNorm !== norm) {
          for (const p of pools) {
            if (!p._modelTokens) continue;
            for (const tok of p._modelTokens) {
              if (tok === baseNorm || tok.startsWith(baseNorm + '-')) return p;
            }
          }
        }
      }

      const fam = detectModelFamilyKey(rawStr);
      if (fam === 'carbon') return pools.find(p => p.poolKey === 'carbon') || pools.find(p => p.poolKey === 'gemini') || pools[0];
      if (fam === 'argon') return pools.find(p => p.poolKey === 'argon') || pools.find(p => p.poolKey === 'gemini') || pools[0];
      if (fam === 'helium') return pools.find(p => p.poolKey === 'helium') || pools.find(p => p.poolKey === 'gemini') || pools[0];
      if (fam === 'third_party') return pools.find(p => p.poolKey === 'third_party') || pools[0];
      if (fam === 'gemini') return pools.find(p => p.poolKey === 'gemini') || pools[0];
    }

    return pools.find(p => p.poolKey === 'gemini') || pools[0];
  }

  function resolveContextBudgetForModel(modelCandidates, userStatusRes = null, explicitBudget = null) {
    const direct = Number(explicitBudget);
    if (Number.isFinite(direct) && direct > 0) {
      return { budgetTokens: Math.round(direct), isEstimatedBudget: false, source: 'call_reported' };
    }

    const cands = (Array.isArray(modelCandidates) ? modelCandidates : [modelCandidates])
      .filter(v => typeof v === 'string' && v.trim())
      .map(v => v.trim());

    const normSet = new Set();
    for (const c of cands) {
      const n = normalizeModelToken(c);
      if (n) {
        normSet.add(n);
        normSet.add(n.replace(/-(?:xhigh|high|medium|low|minimal|tiered-high|tiered)$/i, ''));
      }
    }

    const { clientConfigs, availableModels } = extractClientConfigsAndCatalog(userStatusRes);

    for (const cfg of clientConfigs) {
      if (!cfg || typeof cfg !== 'object') continue;
      const cap = Number(cfg.maxTokens ?? cfg.max_tokens ?? cfg.maxContextTokens ?? cfg.max_context_tokens ?? cfg.contextWindowTokens ?? cfg.serviceLimit);
      if (!Number.isFinite(cap) || cap <= 0) continue;
      const cfgKeys = [cfg.modelId, cfg.model, cfg.modelOrAlias?.model, cfg.modelOrAlias?.alias, cfg.label, cfg.modelDisplayName]
        .map(normalizeModelToken)
        .filter(Boolean);
      if (cfgKeys.some(k => normSet.has(k) || normSet.has(k.replace(/-(?:xhigh|high|medium|low|minimal)$/i, '')))) {
        return { budgetTokens: Math.round(cap), isEstimatedBudget: false, source: 'client_config' };
      }
    }

    if (availableModels && typeof availableModels === 'object') {
      const entries = Array.isArray(availableModels)
        ? availableModels.map(item => [item?.name || item?.slug || '', item])
        : Object.entries(availableModels);
      for (const [k, v] of entries) {
        if (!v || typeof v !== 'object') continue;
        const cap = Number(v.maxTokens ?? v.max_tokens ?? v.maxContextTokens ?? v.max_context_tokens ?? v.contextWindowTokens);
        if (!Number.isFinite(cap) || cap <= 0) continue;
        const avKeys = [k, v.model, v.modelId, v.displayName, v.label].map(normalizeModelToken).filter(Boolean);
        if (avKeys.some(ak => normSet.has(ak) || normSet.has(ak.replace(/-(?:xhigh|high|medium|low|minimal)$/i, '')))) {
          return { budgetTokens: Math.round(cap), isEstimatedBudget: false, source: 'available_models' };
        }
      }
    }

    // Static model capability fallback (marked as estimated ≈)
    for (const norm of normSet) {
      for (const [prefix, limit] of Object.entries(STATIC_MODEL_MAX_CONTEXT_TOKENS)) {
        if (norm === prefix || norm.startsWith(prefix + '-') || norm.includes(prefix)) {
          return { budgetTokens: limit, isEstimatedBudget: true, source: 'static_capability' };
        }
      }
    }
    const joined = cands.join(' ');
    const fam = detectModelFamilyKey(joined);
    if (fam === 'gemini' || fam === 'carbon' || fam === 'argon' || fam === 'helium') {
      return { budgetTokens: 1000000, isEstimatedBudget: true, source: 'family_fallback' };
    }
    if (fam === 'third_party') {
      const limit = /\bgpt\b/i.test(joined) ? 128000 : 200000;
      return { budgetTokens: limit, isEstimatedBudget: true, source: 'family_fallback' };
    }

    return { budgetTokens: null, isEstimatedBudget: true, source: 'unknown' };
  }

  function extractLatestUsageFromGeneratorMetadata(gmRows, expectedCascadeId = '') {
    if (!Array.isArray(gmRows) || gmRows.length === 0) return null;
    const expectedLower = String(expectedCascadeId || '').trim().toLowerCase();
    let latestExplicitLimit = null;

    for (let i = gmRows.length - 1; i >= 0; i--) {
      const row = gmRows[i];
      if (!row || typeof row !== 'object') continue;
      const cm = row.chatModel || row.chat_model || row;
      const rowCascade = String(cm.customMetadata?.cascade_id || row.cascadeId || '').trim().toLowerCase();
      if (expectedLower && rowCascade && rowCascade !== expectedLower) continue;

      const ctxMeta = cm.chatStartMetadata?.contextWindowMetadata
        || cm.chat_start_metadata?.context_window_metadata
        || row.contextWindowMetadata
        || null;
      const rowLimit = Number(
        ctxMeta?.maxContextTokens
        ?? ctxMeta?.max_context_tokens
        ?? ctxMeta?.maxTokens
        ?? ctxMeta?.max_tokens
        ?? ctxMeta?.contextWindowLimit
        ?? cm.maxContextTokens
        ?? cm.maxTokens
        ?? row.contextBudgetTokens
        ?? 0
      ) || null;
      if (!latestExplicitLimit && rowLimit) latestExplicitLimit = rowLimit;

      const retries = Array.isArray(cm.retryInfos) ? cm.retryInfos : [];
      const lastRetry = retries.length > 0 ? retries[retries.length - 1] : null;
      const retryOk = lastRetry && !lastRetry.error && lastRetry.usage;
      const u = retryOk ? lastRetry.usage : (cm.usage || row.usage || row);

      const input = Number(u?.inputTokens ?? u?.input_tokens ?? 0) || 0;
      const cacheWrite = Number(
        u?.cacheCreationInputTokens
        ?? u?.cache_creation_input_tokens
        ?? u?.cacheWriteTokens
        ?? u?.cacheWriteInputTokens
        ?? 0
      ) || 0;
      const cacheRead = Number(u?.cacheReadTokens ?? u?.cache_read_tokens ?? u?.cacheTokens ?? 0) || 0;
      const output = Number(u?.outputTokens ?? u?.output_tokens ?? 0) || 0;
      const inputTotal = input + cacheWrite + cacheRead;

      const estimatedUsed = Number(ctxMeta?.estimatedTokensUsed ?? ctxMeta?.estimated_tokens_used ?? 0) || 0;
      const explicitLimit = rowLimit || latestExplicitLimit;

      const modelLabel = String(
        cm.modelDisplayName
        || cm.model_display_name
        || row.modelLabel
        || cm.responseModel
        || cm.model
        || row.model
        || ''
      ).trim();
      const modelId = String(cm.responseModel || cm.modelId || cm.model || row.modelId || row.model || '').trim();

      if (inputTotal > 0) {
        const isStreaming = cm.status === 'streaming' || row.status === 'RUNNING';
        const usedTokens = (!isStreaming && output > 0) ? (inputTotal + output) : inputTotal;
        return {
          usedTokens,
          isEstimatedUsage: false,
          explicitBudgetTokens: explicitLimit,
          modelId,
          modelLabel: modelLabel || modelId,
          modelCandidates: [modelId, modelLabel, cm.responseModel, cm.model, cm.modelOrAlias?.model].filter(Boolean)
        };
      }
      if (estimatedUsed > 0) {
        return {
          usedTokens: estimatedUsed,
          isEstimatedUsage: true,
          explicitBudgetTokens: explicitLimit,
          modelId,
          modelLabel: modelLabel || modelId,
          modelCandidates: [modelId, modelLabel, cm.responseModel, cm.model, cm.modelOrAlias?.model].filter(Boolean)
        };
      }
    }
    return null;
  }

  function buildContextView({ conversationId = '', usageRecord = null, modelHint = '', userStatusRes = null } = {}) {
    if (!conversationId || !usageRecord || !(Number(usageRecord.usedTokens) > 0)) {
      return {
        hasData: false,
        conversationId: conversationId || '',
        usedTokens: null,
        budgetTokens: null,
        remainingTokens: null,
        remainingFraction: null,
        usedFraction: null,
        isEstimated: false,
        remainingPctText: '—',
        usedCompactText: '—',
        budgetCompactText: '—',
        summaryText: '—',
        modelLabel: modelHint || usageRecord?.modelLabel || ''
      };
    }

    const candidates = [
      ...(Array.isArray(usageRecord.modelCandidates) ? usageRecord.modelCandidates : []),
      usageRecord.modelId,
      usageRecord.modelLabel,
      modelHint
    ].filter(Boolean);

    const budgetInfo = resolveContextBudgetForModel(candidates, userStatusRes, usageRecord.explicitBudgetTokens);
    const usedTokens = Math.round(Number(usageRecord.usedTokens));
    const budgetTokens = budgetInfo.budgetTokens;
    const isEstimated = Boolean(usageRecord.isEstimatedUsage || budgetInfo.isEstimatedBudget);
    const prefix = isEstimated ? '≈ ' : '';

    if (!budgetTokens || budgetTokens <= 0) {
      return {
        hasData: true,
        conversationId,
        usedTokens,
        budgetTokens: null,
        remainingTokens: null,
        remainingFraction: null,
        usedFraction: null,
        isEstimated: true,
        remainingPctText: '—',
        usedCompactText: `${ formatTokensCompact(usedTokens) }`,
        budgetCompactText: '—',
        summaryText: `≈ ${formatTokensCompact(usedTokens)} / —`,
        exactSummaryText: `≈ ${formatExactTokens(usedTokens)} tokens`,
        modelLabel: usageRecord.modelLabel || modelHint || ''
      };
    }

    const remainingTokens = Math.max(0, budgetTokens - usedTokens);
    const remainingFraction = clamp(1 - usedTokens / budgetTokens, 0, 1);
    const usedFraction = clamp(usedTokens / budgetTokens, 0, 1);
    const pctStr = formatPercentText(remainingFraction);

    return {
      hasData: true,
      conversationId,
      usedTokens,
      budgetTokens,
      remainingTokens,
      remainingFraction,
      usedFraction,
      isEstimated,
      budgetSource: budgetInfo.source,
      remainingPctText: `${prefix}${pctStr}`,
      usedCompactText: formatTokensCompact(usedTokens),
      budgetCompactText: formatTokensCompact(budgetTokens),
      summaryText: `${prefix}${formatTokensCompact(usedTokens)} / ${formatTokensCompact(budgetTokens)}`,
      exactSummaryText: `${prefix}${formatExactTokens(usedTokens)} / ${formatExactTokens(budgetTokens)} tokens`,
      modelLabel: usageRecord.modelLabel || modelHint || ''
    };
  }

  const api = {
    STATIC_MODEL_MAX_CONTEXT_TOKENS,
    clamp,
    parseTimestampMs,
    formatPercentText,
    formatTokensCompact,
    formatExactTokens,
    formatQuotaResetMeta,
    parseQuotaFraction,
    detectModelFamilyKey,
    buildQuotaView,
    matchModelToPool,
    resolveContextBudgetForModel,
    extractLatestUsageFromGeneratorMetadata,
    buildContextView
  };

  root.__AGDualRingCore = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
