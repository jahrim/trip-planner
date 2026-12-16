import { CATEGORIES } from './sampleData.js?v=42';
import { GMAPS_URL_RE, fetchWithTimeout, searchOsmPlaces, validCoords } from './gmaps.js?v=42';

export const DEFAULT_SCOUT_SITES = 'Klook, GetYourGuide, Viator, Airbnb Experiences, Atlas Obscura, Time Out, Michelin Guide, Tabelog';

const AI_CONFIG_KEY = 'trip_planner_ai_v1';
const AI_MODELS_CACHE_KEY = 'trip_planner_ai_models_v1';
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const ANTHROPIC_BASE = 'https://api.anthropic.com/v1';
const VALID_CATEGORIES = new Set(CATEGORIES.map((c) => c.id));
const VALID_PROVIDERS = new Set(['gemini', 'claude', 'openai']);
const ANTHROPIC_HEADERS = (apiKey) => ({
  'x-api-key': apiKey,
  'anthropic-version': '2023-06-01',
  'anthropic-dangerous-direct-browser-access': 'true',
});

export function getSavedAiConfig() {
  try {
    const raw = JSON.parse(localStorage.getItem(AI_CONFIG_KEY) || 'null');
    if (!raw || typeof raw !== 'object' || !VALID_PROVIDERS.has(raw.provider) || !raw.apiKey) return null;
    return {
      provider: raw.provider,
      apiKey: String(raw.apiKey).trim(),
      model: String(raw.model || '').trim(),
      baseUrl: String(raw.baseUrl || '').trim().replace(/\/+$/, ''),
      mapsGrounding: raw.mapsGrounding !== false,
      searchGrounding: Boolean(raw.searchGrounding),
    };
  } catch { return null; }
}

export function saveAiConfig(cfg) {
  try {
    if (cfg) localStorage.setItem(AI_CONFIG_KEY, JSON.stringify(cfg));
    else { localStorage.removeItem(AI_CONFIG_KEY); localStorage.removeItem(AI_MODELS_CACHE_KEY); }
  } catch {}
}

function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}

export const aiCacheKey = (c) =>
  c ? `${c.provider}|${String(c.baseUrl || '').replace(/\/+$/, '')}|${hashStr(String(c.apiKey || ''))}` : '';

export function getSavedModelsCache(cfg) {
  try {
    const raw = JSON.parse(localStorage.getItem(AI_MODELS_CACHE_KEY) || 'null');
    if (!raw || raw.key !== aiCacheKey(cfg) || !Array.isArray(raw.models) || typeof raw.statuses !== 'object') return null;
    return { key: raw.key, models: raw.models.filter((m) => typeof m === 'string' && m), statuses: raw.statuses || {} };
  } catch { return null; }
}

export function saveModelsCache(cache) {
  try { cache ? localStorage.setItem(AI_MODELS_CACHE_KEY, JSON.stringify(cache)) : localStorage.removeItem(AI_MODELS_CACHE_KEY); }
  catch {}
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const rad = Math.PI / 180, dLat = (lat2 - lat1) * rad, dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

const normName = (s) =>
  String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9\p{L}\p{N}]+/gu, ' ').trim();

const briefPlace = (p, withMeta = false) => ({
  ...(withMeta ? { id: p.id } : {}),
  name: p.name,
  lat: +p.lat.toFixed(5),
  lng: +p.lng.toFixed(5),
  category: p.category,
  ...(withMeta ? { time: p.time || '', notes: p.notes ? p.notes.slice(0, 100) : '' } : {}),
});

const tryParseObj = (s) => { try { const v = JSON.parse(s); return v && typeof v === 'object' ? v : null; } catch { return null; } };

function scanBalancedJson(text, openCh, closeCh) {
  for (let idx = text.indexOf(openCh); idx >= 0; idx = text.indexOf(openCh, idx + 1)) {
    let depth = 0, inStr = false, esc = false;
    for (let i = idx; i < text.length; i++) {
      const ch = text[i];
      if (inStr) { esc ? (esc = false) : ch === '\\' ? (esc = true) : ch === '"' && (inStr = false); continue; }
      if (ch === '"') inStr = true;
      else if (ch === openCh) depth++;
      else if (ch === closeCh && --depth === 0) {
        const val = tryParseObj(text.slice(idx, i + 1));
        if (val) return val;
        break;
      }
    }
  }
  return null;
}

function extractJson(raw) {
  const text = String(raw || '').trim();
  if (!text) throw new Error('Empty response from model.');
  const direct = tryParseObj(text);
  if (direct) return direct;
  for (const m of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    const val = tryParseObj(m[1].trim());
    if (val) return val;
  }
  const obj = scanBalancedJson(text, '{', '}');
  if (obj) return obj;
  const arr = scanBalancedJson(text, '[', ']');
  if (Array.isArray(arr) && arr.some((x) => x && typeof x === 'object')) return arr;
  throw new Error('Could not parse structured JSON from model response.');
}

function normalizeBaseUrl(raw) {
  const u = String(raw || '').trim().replace(/\/+$/, '');
  return !u ? 'https://openrouter.ai/api/v1' : /^https?:\/\//i.test(u) ? u : `https://${u}`;
}

function pickModel(models, patterns, exclude = null) {
  for (const re of patterns) {
    const hit = models.find((m) => re.test(m) && (!exclude || !exclude.test(m)));
    if (hit) return hit;
  }
  return models[0] || '';
}

async function fetchJson(url, opts, label, timeoutMs = 60000) {
  let res;
  try { res = await fetchWithTimeout(url, { ...opts, timeoutMs }); }
  catch (err) { throw err?.isTimeout ? new Error(`${label}: request timed out.`) : err; }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(data?.error?.message || `${label} (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

async function withFallback(attempts, fn, statuses) {
  let lastErr;
  for (let i = 0; i < attempts.length; i++) {
    try { return await fn(attempts[i]); }
    catch (err) {
      lastErr = err;
      if (i === attempts.length - 1 || !statuses.includes(err.status)) throw err;
    }
  }
  throw lastErr;
}

async function runPool(items, limit, fn, signal) {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      if (signal?.aborted) return;
      const idx = i++;
      await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
}

export function sortModelsByStatus(models, statuses = {}) {
  const rank = (m) => {
    const st = statuses[m];
    if (st?.ok === false) return 2;
    if (st?.tested && st?.ok) return 0;
    return 1;
  };
  return [...models].sort((a, b) => rank(a) - rank(b));
}

async function probeModel(cfg, model, mode, signal) {
  const apiKey = String(cfg.apiKey || '').trim();
  const isPre = mode === 'precheck';
  if (cfg.provider === 'gemini') {
    const ep = isPre ? ':countTokens' : ':generateContent';
    const body = isPre
      ? { contents: [{ role: 'user', parts: [{ text: 'ok' }] }] }
      : { contents: [{ role: 'user', parts: [{ text: 'ok' }] }], generationConfig: { maxOutputTokens: 1, temperature: 0 } };
    await fetchJson(`${GEMINI_BASE}/models/${encodeURIComponent(model)}${ep}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body), signal,
    }, 'Gemini API error', 10000);
    return;
  }
  if (cfg.provider === 'claude') {
    const url = isPre ? `${ANTHROPIC_BASE}/messages/count_tokens` : `${ANTHROPIC_BASE}/messages`;
    const body = isPre
      ? { model, messages: [{ role: 'user', content: 'ok' }] }
      : { model, max_tokens: 1, messages: [{ role: 'user', content: 'ok' }] };
    await fetchJson(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...ANTHROPIC_HEADERS(apiKey) },
      body: JSON.stringify(body), signal,
    }, 'Anthropic API error', 10000);
    return;
  }
  if (!isPre) {
    const baseUrl = normalizeBaseUrl(cfg.baseUrl);
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` };
    if (/openrouter\.ai/i.test(baseUrl)) headers['X-Title'] = 'Trip Planner';
    await fetchJson(`${baseUrl}/chat/completions`, {
      method: 'POST', headers,
      body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: 'user', content: 'ok' }] }), signal,
    }, 'AI endpoint error', 10000);
  }
}

async function precheckModels(cfg, models, { signal } = {}) {
  const statuses = {};
  for (const m of models) statuses[m] = { ok: true, tested: false, precheckFailed: false, error: '' };
  if (cfg.provider !== 'gemini' && cfg.provider !== 'claude') return statuses;
  await runPool(models, 6, async (m) => {
    try { await probeModel(cfg, m, 'precheck', signal); }
    catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) return;
      statuses[m] = { ok: false, tested: false, precheckFailed: true, error: err?.message || 'Model unavailable.' };
    }
  }, signal);
  return statuses;
}

export function getTestTargets(cfg, models, statuses = {}, { force = false } = {}) {
  const viable = models.filter((m) => !statuses[m]?.precheckFailed && (statuses[m]?.ok !== false || statuses[m]?.tested));
  const untested = viable.filter((m) => !statuses[m]?.tested);
  let targets = force || !untested.length ? viable : untested;
  const singleOnly = cfg.provider === 'openai' && targets.length > 20;
  if (singleOnly) targets = cfg.model && viable.includes(cfg.model) ? [cfg.model] : targets.slice(0, 1);
  return { targets, singleOnly, isRetest: !untested.length && viable.length > 0 };
}

export async function testModels(cfg, models, prevStatuses = {}, { signal, onProgress, force = false } = {}) {
  const statuses = {};
  for (const m of models) statuses[m] = prevStatuses[m] ? { ...prevStatuses[m] } : { ok: true, tested: false, precheckFailed: false, error: '' };
  const { targets, singleOnly } = getTestTargets(cfg, models, statuses, { force });

  let done = 0;
  await runPool(targets, 4, async (m) => {
    try {
      await probeModel(cfg, m, 'test', signal);
      statuses[m] = { ok: true, tested: true, precheckFailed: false, error: '' };
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) return;
      statuses[m] = { ok: false, tested: true, precheckFailed: false, error: err?.message || 'Model test failed.' };
    } finally {
      done++;
      onProgress?.(done, targets.length);
    }
  }, signal);

  const sorted = sortModelsByStatus(models, statuses);
  return {
    models: sorted,
    statuses,
    testedCount: done,
    workingCount: targets.filter((m) => statuses[m]?.ok).length,
    singleOnly,
  };
}

export async function fetchAvailableModels(cfg, { signal, precheck = true } = {}) {
  const apiKey = String(cfg?.apiKey || '').trim();
  if (!apiKey) throw new Error('Enter an API key.');

  let rawModels = [], pickRec;
  if (cfg.provider === 'gemini') {
    const data = await fetchJson(`${GEMINI_BASE}/models`, { headers: { 'x-goog-api-key': apiKey }, signal }, 'Gemini API error', 15000);
    rawModels = (data.models || [])
      .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map((m) => String(m.name || '').replace(/^models\//, ''))
      .filter((n) => /^gemini-/i.test(n) && !/embedding|imagen|veo|aqa|tts|audio|deep-research|robotics|computer-use/i.test(n))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    pickRec = (list) => pickModel(list, [/flash/i], /lite|preview-tts|image|audio|embedding|thinking|8b/i) || pickModel(list, [/flash/i]) || list[0] || 'gemini-2.5-flash';
  } else if (cfg.provider === 'claude') {
    const data = await fetchJson(`${ANTHROPIC_BASE}/models`, { headers: ANTHROPIC_HEADERS(apiKey), signal }, 'Anthropic API error', 15000);
    rawModels = (data.data || []).map((m) => String(m?.id || '').trim()).filter(Boolean);
    pickRec = (list) => pickModel(list, [/^claude-.*sonnet/i, /^claude-.*haiku/i]);
  } else {
    const baseUrl = normalizeBaseUrl(cfg.baseUrl);
    try {
      const data = await fetchJson(`${baseUrl}/models`, { headers: { Authorization: `Bearer ${apiKey}` }, signal }, 'Endpoint error', 15000);
      rawModels = (data.data || data.models || [])
        .map((m) => (typeof m === 'string' ? m : m?.id || m?.name || ''))
        .filter((m) => m && !/embedding|whisper|tts|dall-e|imagen|moderation|audio/i.test(m))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      pickRec = (list) => pickModel(
        list,
        [/^google\/gemini-.*flash(?!.*(image|audio|tts|thinking))/i, /^openai\/gpt-4o-mini$/i, /^openai\/gpt-4\.1-mini$/i, /^gpt-4o-mini$/i, /flash|mini/i],
        /embedding|whisper|tts|image|audio|moderation/i
      );
    } catch (err) {
      if ((err.status === 404 || err.status === 405) && cfg.model) {
        return { models: [cfg.model], recommended: cfg.model, statuses: { [cfg.model]: { ok: true, tested: false, error: '' } } };
      }
      throw err;
    }
  }

  const statuses = precheck ? await precheckModels(cfg, rawModels, { signal }) : Object.fromEntries(rawModels.map((m) => [m, { ok: true, tested: false, error: '' }]));
  const models = sortModelsByStatus(rawModels, statuses);
  const working = models.filter((m) => statuses[m]?.ok !== false);
  return { models, recommended: pickRec(working.length ? working : models), statuses };
}

async function callGemini(cfg, { system, prompt, jsonMode = true, mapsAnchor = null, useSearch = false, signal }) {
  const url = `${GEMINI_BASE}/models/${encodeURIComponent(cfg.model || 'gemini-2.5-flash')}:generateContent`;
  const wantMaps = Boolean(mapsAnchor && cfg.mapsGrounding !== false);
  const wantSearch = Boolean(useSearch && cfg.searchGrounding);
  const attempts = wantMaps && wantSearch ? [[true, true], [true, false], [false, false]]
    : wantMaps ? [[true, false], [false, false]]
    : wantSearch ? [[false, true], [false, false]]
    : [[false, false]];

  return withFallback(attempts, async ([withMaps, withSearch]) => {
    const body = {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.3 },
    };
    const tools = [];
    if (withMaps && mapsAnchor) {
      tools.push({ googleMaps: {} });
      body.toolConfig = { retrievalConfig: { latLng: { latitude: mapsAnchor.lat, longitude: mapsAnchor.lng } } };
    }
    if (withSearch) tools.push({ googleSearch: {} });
    if (tools.length) body.tools = tools;
    else if (jsonMode) body.generationConfig.responseMimeType = 'application/json';

    const data = await fetchJson(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.apiKey },
      body: JSON.stringify(body),
      signal,
    }, 'Gemini API error');

    const cand = data?.candidates?.[0];
    const parts = cand?.content?.parts || [];
    const thoughts = parts.filter((p) => p?.thought && p.text).map((p) => p.text).join('\n').trim();
    const text = parts.filter((p) => !p?.thought && p?.text).map((p) => p.text).join('\n').trim();
    const raw = cand?.groundingMetadata?.groundingChunks || [];
    const mapChunks = raw.map((c) => c?.maps).filter((m) => m && (m.title || m.uri))
      .map((m) => ({ title: String(m.title || '').trim(), uri: String(m.uri || '').trim(), placeId: String(m.placeId || '').trim() }));
    const webChunks = raw.map((c) => c?.web).filter((w) => w && (w.title || w.uri))
      .map((w) => ({ title: String(w.title || '').trim(), uri: String(w.uri || '').trim() }));
    return { text, thoughts, mapChunks, webChunks, groundedMaps: withMaps && mapChunks.length > 0, groundedWeb: withSearch && webChunks.length > 0 };
  }, [400, 403, 404]);
}

async function callAnthropic(cfg, { system, prompt, useSearch = false, signal }) {
  const attempts = useSearch && cfg.searchGrounding ? [true, false] : [false];
  return withFallback(attempts, async (withSearch) => {
    const body = { model: cfg.model, max_tokens: 4096, temperature: 0.3, system, messages: [{ role: 'user', content: prompt }] };
    if (withSearch) body.tools = [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }];
    const data = await fetchJson(`${ANTHROPIC_BASE}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...ANTHROPIC_HEADERS(cfg.apiKey) },
      body: JSON.stringify(body),
      signal,
    }, 'Anthropic API error');

    const blocks = Array.isArray(data?.content) ? data.content : [];
    const thoughts = blocks.filter((b) => b?.type === 'thinking' && b.thinking).map((b) => b.thinking).join('\n').trim();
    const text = blocks.filter((b) => b?.type === 'text').map((b) => b.text || '').join('\n').trim();
    const webChunks = [], seen = new Set();
    const pushWeb = (title, url) => {
      const uri = String(url || '').trim();
      if (uri && !seen.has(uri)) { seen.add(uri); webChunks.push({ title: String(title || '').trim(), uri }); }
    };
    for (const b of blocks) {
      if (b?.type === 'web_search_tool_result' && Array.isArray(b.content)) {
        for (const r of b.content) if (r?.type === 'web_search_result') pushWeb(r.title, r.url);
      }
      if (b?.type === 'text' && Array.isArray(b.citations)) {
        for (const c of b.citations) pushWeb(c.title, c.url);
      }
    }
    return { text, thoughts, mapChunks: [], webChunks, groundedMaps: false, groundedWeb: withSearch && webChunks.length > 0 };
  }, [400, 403]);
}

async function callOpenAiCompat(cfg, { system, prompt, jsonMode = true, signal }) {
  const baseUrl = normalizeBaseUrl(cfg.baseUrl);
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` };
  if (/openrouter\.ai/i.test(baseUrl)) headers['X-Title'] = 'Trip Planner';
  return withFallback(jsonMode ? [true, false] : [false], async (useJson) => {
    const body = { model: cfg.model, temperature: 0.3, messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }] };
    if (useJson) body.response_format = { type: 'json_object' };
    const data = await fetchJson(`${baseUrl}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(body), signal }, 'AI endpoint error');
    const msg = data?.choices?.[0]?.message || {};
    const thoughts = String(msg.reasoning_content || msg.reasoning || '').trim();
    return { text: String(msg.content || '').trim(), thoughts, mapChunks: [], webChunks: [], groundedMaps: false, groundedWeb: false };
  }, [400, 422]);
}

function generateAi(cfg, opts) {
  if (!cfg?.apiKey) throw new Error('Connect an AI provider first.');
  if (cfg.provider === 'gemini') return callGemini(cfg, opts);
  if (!cfg.model) throw new Error('Select a model in AI settings.');
  return cfg.provider === 'claude' ? callAnthropic(cfg, opts) : callOpenAiCompat(cfg, opts);
}

function collectValidIds(list, validSet, seen = new Set()) {
  const out = [];
  for (const id of Array.isArray(list) ? list : []) {
    const sid = String(id || '');
    if (validSet.has(sid) && !seen.has(sid)) { seen.add(sid); out.push(sid); }
  }
  return out;
}

export async function suggestInboxClusters(cfg, { inboxPlaces, existingGroups, allPlaces, userHint = '', constraints = {}, signal }) {
  if (!inboxPlaces.length) throw new Error('No places in Inbox to plan.');
  const reuseExisting = constraints.reuseExisting !== false;
  const targetGroups = Number.isInteger(+constraints.targetGroups) && +constraints.targetGroups >= 1 ? Math.min(14, +constraints.targetGroups) : null;
  const styles = Array.isArray(constraints.styles) ? constraints.styles.filter(Boolean) : [];
  const diverse = Boolean(constraints.diverse);
  const existingSummary = existingGroups.map((g) => ({
    id: g.id, name: g.name,
    places: allPlaces.filter((p) => p.groupId === g.id).sort((a, b) => a.order - b.order).map((p) => briefPlace(p)),
  }));
  const extraRules = [
    reuseExisting
      ? '- If Inbox places fit near/with an existing group, set targetGroupId to that exact group id and name to its exact name; otherwise targetGroupId: null with a concise descriptive group name.'
      : '- Create NEW groups only (always set targetGroupId: null), even if existingGroups are present.',
    targetGroups ? `- Aim for approximately ${targetGroups} group${targetGroups === 1 ? '' : 's'}.` : '',
    styles.length ? `- Prioritize these grouping preferences: ${styles.join(', ')}.` : '',
    diverse ? '- Prioritize diverse activities within each group: mix different categories, vibes, and activity types per group rather than stacking identical types together.' : '',
  ].filter(Boolean).join('\n');

  const system = `You are a travel itinerary planner. Group unassigned Inbox places into logical geographic/thematic groups.
Return ONLY valid JSON: {"reasoning":string,"clusters":[{"targetGroupId":string|null,"name":string,"reason":string,"placeIds":[string]}]}
Rules:
- Use only place IDs from inboxPlaces, each at most once.
${extraRules}
- Order placeIds inside each group in a sensible visiting sequence; keep each cluster reason under 15 words.
- reasoning: 2-4 concise sentences explaining overall grouping logic, geography, pacing, and trade-offs.`;

  const res = await generateAi(cfg, {
    system,
    prompt: JSON.stringify({
      userInstruction: userHint.trim() || 'Group nearby places into practical itinerary groups.',
      constraints: { reuseExisting, ...(targetGroups ? { targetGroups } : {}), ...(styles.length ? { styles } : {}), ...(diverse ? { diverse: true } : {}) },
      existingGroups: existingSummary,
      inboxPlaces: inboxPlaces.map((p) => briefPlace(p, true)),
    }),
    jsonMode: true,
    signal,
  });

  const parsed = extractJson(res.text);
  const inboxIds = new Set(inboxPlaces.map((p) => p.id)), groupById = new Map(existingGroups.map((g) => [g.id, g]));
  const used = new Set(), clusters = [];
  for (const [i, c] of (Array.isArray(parsed?.clusters) ? parsed.clusters : Array.isArray(parsed) ? parsed : []).entries()) {
    if (!c || typeof c !== 'object') continue;
    const placeIds = collectValidIds(c.placeIds, inboxIds, used);
    if (!placeIds.length) continue;
    const targetGroupId = reuseExisting && c.targetGroupId && groupById.has(String(c.targetGroupId)) ? String(c.targetGroupId) : null;
    const name = targetGroupId ? groupById.get(targetGroupId).name : (String(c.name || `Group ${clusters.length + 1}`).trim().slice(0, 60) || `Group ${clusters.length + 1}`);
    clusters.push({ id: `cl-${i}-${Date.now().toString(36)}`, targetGroupId, name, reason: String(c.reason || '').trim().slice(0, 160), placeIds });
  }
  if (!clusters.length) throw new Error('The AI did not return any valid groups.');
  return { clusters, reasoning: String(parsed?.reasoning || '').trim().slice(0, 1200), thoughts: (res.thoughts || '').slice(0, 3000) };
}

export async function suggestGroupOrder(cfg, { group, groupPlaces, userHint = '', constraints = {}, signal }) {
  if (groupPlaces.length < 2) throw new Error('Need at least 2 places in a group.');
  const keepExistingTimes = constraints.keepExistingTimes !== false;
  const startTime = String(constraints.startTime || '').trim(), endTime = String(constraints.endTime || '').trim();
  const priorities = Array.isArray(constraints.priorities) ? constraints.priorities.filter(Boolean) : [];
  const diverse = Boolean(constraints.diverse);
  const extraRules = [
    keepExistingTimes ? '- Respect existing stop.time unless userInstruction asks to reschedule.' : '- You may freely reschedule existing stop times for better flow.',
    startTime || endTime ? `- Schedule stops within the time window ${startTime || 'morning'} to ${endTime || 'evening'}.` : '',
    priorities.length ? `- Prioritize: ${priorities.join(', ')}.` : '',
    diverse ? '- Prioritize diverse activity pacing: alternate activity types, vibes, and energy levels across the sequence instead of scheduling similar stops back-to-back when practical.' : '',
  ].filter(Boolean).join('\n');

  const system = `You are a travel itinerary planner. Order all stops in this group into the best visiting sequence and suggest realistic 24h visiting times (HH:MM).
Return ONLY valid JSON: {"orderedIds":[string],"suggestedTimes":{"<stopId>":"HH:MM"},"reason":string,"reasoning":string}
Rules:
- Include EVERY stop id once in orderedIds and provide a realistic "HH:MM" time for each in suggestedTimes.
${extraRules}
- Fit categories naturally to time of day with realistic transit/visit gaps; keep reason to 1 short sentence.
- reasoning: 2-4 concise sentences explaining routing, timing trade-offs, and practical pacing caveats.`;

  const res = await generateAi(cfg, {
    system,
    prompt: JSON.stringify({
      groupName: group.name,
      userInstruction: userHint.trim() || 'Minimize travel distance and schedule stops naturally across the day.',
      constraints: { keepExistingTimes, ...(startTime ? { startTime } : {}), ...(endTime ? { endTime } : {}), ...(priorities.length ? { priorities } : {}), ...(diverse ? { diverse: true } : {}) },
      stops: groupPlaces.map((p) => briefPlace(p, true)),
    }),
    jsonMode: true,
    signal,
  });

  const parsed = extractJson(res.text);
  const validIds = new Set(groupPlaces.map((p) => p.id)), seen = new Set();
  const orderedIds = collectValidIds(Array.isArray(parsed?.orderedIds) ? parsed.orderedIds : parsed, validIds, seen);
  for (const p of groupPlaces) if (!seen.has(p.id)) orderedIds.push(p.id);
  const suggestedTimes = {};
  for (const [id, t] of Object.entries(parsed?.suggestedTimes && typeof parsed.suggestedTimes === 'object' ? parsed.suggestedTimes : {})) {
    const clean = String(t || '').trim().slice(0, 16);
    if (validIds.has(id) && clean) suggestedTimes[id] = clean;
  }
  return { orderedIds, suggestedTimes, reason: String(parsed?.reason || '').trim().slice(0, 200), reasoning: String(parsed?.reasoning || '').trim().slice(0, 1200), thoughts: (res.thoughts || '').slice(0, 3000) };
}

function matchChunk(name, chunks) {
  const target = normName(name);
  if (!chunks?.length || !target) return null;
  let best = null, bestScore = 0;
  for (const c of chunks) {
    const ct = normName(c.title);
    if (!ct) continue;
    if (ct === target) return c;
    if (ct.includes(target) || target.includes(ct)) {
      const score = Math.min(ct.length, target.length) / Math.max(ct.length, target.length);
      if (score > bestScore) { bestScore = score; best = c; }
    } else {
      const a = new Set(target.split(' ').filter((w) => w.length > 2));
      const b = new Set(ct.split(' ').filter((w) => w.length > 2));
      if (!a.size || !b.size) continue;
      let shared = 0;
      for (const w of a) if (b.has(w)) shared++;
      const score = shared / Math.max(a.size, b.size);
      if (score >= 0.5 && score > bestScore) { bestScore = score; best = c; }
    }
  }
  return best;
}

function isDuplicatePlace(cand, existing) {
  const cn = normName(cand.name);
  for (const p of existing) {
    const pn = normName(p.name);
    if (cn && pn && (cn === pn || (Math.min(cn.length, pn.length) >= 6 && (` ${pn} `.includes(` ${cn} `) || ` ${cn} `.includes(` ${pn} `))))) return true;
    if (haversineKm(cand.lat, cand.lng, p.lat, p.lng) < 0.04 && (!cn || !pn || cn.split(' ')[0] === pn.split(' ')[0])) return true;
  }
  return false;
}

function osmMatchesPlace(name, hit, areaLabel) {
  const hn = normName(hit?.name), pn = normName(name), an = normName(areaLabel);
  if (!hn || !pn) return false;
  if (an && hn === an && pn !== an) return false;
  return Boolean(matchChunk(name, [{ title: hit.name }]));
}

export async function suggestNearbyPlaces(cfg, { lat, lng, areaLabel = '', anchorName = '', existingPlaces = [], interests = '', radiusKm = 2, count = null, constraints = {}, signal }) {
  const rKm = radiusKm == null || radiusKm === '' ? null : (Number.isFinite(+radiusKm) && +radiusKm > 0 ? +radiusKm : 2);
  const rawCount = count ?? constraints.count;
  const targetCount = rawCount != null && rawCount !== '' && Number.isInteger(+rawCount) && +rawCount >= 1 ? +rawCount : 5;
  const maxAcceptKm = rKm == null ? Infinity : Math.max(rKm * 1.25, rKm + 0.3);
  const osmSnapKm = rKm == null ? 2 : Math.min(2, Math.max(0.4, rKm * 0.5));
  const useArea = Boolean(areaLabel && rKm != null && rKm <= 25);
  const focusCats = Array.isArray(constraints.categories) ? constraints.categories.filter((c) => VALID_CATEGORIES.has(c)) : [];
  const diverse = Boolean(constraints.diverse);
  const sparse = Boolean(constraints.sparse);
  const sites = String(constraints.sites ?? DEFAULT_SCOUT_SITES).trim();
  const useMaps = cfg.provider === 'gemini' && cfg.mapsGrounding !== false;
  const useSearch = (cfg.provider === 'gemini' || cfg.provider === 'claude') && Boolean(cfg.searchGrounding);
  const webHint = useSearch
    ? ` Use web search to scout bookable activities, tours, workshops, seasonal events, and standout local spots${sites ? ` — consulting ${sites} and official local tourism sites when relevant` : ''}.`
    : '';
  const catRule = focusCats.length
    ? `- Focus ONLY on these categories: ${focusCats.join(', ')}.`
    : `- category MUST be one of: ${CATEGORIES.map((c) => c.id).join(', ')}.`;
  const diverseRule = diverse
    ? '\n- Prioritize diverse activities: mix distinct experience types, styles, vibes, and price points (e.g. iconic sights + hidden local gems, indoor + outdoor) rather than near-identical spots.'
    : '';
  const sparseRule = sparse
    ? '\n- Keep suggestions geographically sparse: spread picks well apart across different parts of the search area instead of placing them close to each other.'
    : '';
  const countPhrase = `${targetCount} real, notable ${targetCount === 1 ? 'place or activity' : 'places or activities'}`;
  const radiusPhrase = rKm != null ? `within ${rKm} km of the target coordinates` : 'around the target coordinates (no strict distance limit)';
  const coordRule = rKm != null
    ? `- lat and lng must be accurate decimal coordinates within ${rKm} km of the anchor.`
    : '- lat and lng must be accurate decimal coordinates.';
  const system = `You are a local travel scout. Suggest ${countPhrase} ${radiusPhrase} tailored to the user's request.${webHint}
Return ONLY valid JSON: {"reasoning":string,"places":[{"name":string,"category":string,"lat":number,"lng":number,"notes":string,"mapsUrl":string}]}
Rules:
- NEVER suggest any place already in existingPlaces (or obvious duplicates).
${catRule}
${coordRule}${diverseRule}${sparseRule}
- notes: 1-2 crisp sentences explaining what it is, why it fits, and if tickets/booking apply.
- mapsUrl: include a real Google Maps URL ONLY if grounded from Google Maps; otherwise "".
- reasoning: 2-4 concise sentences explaining why these spots fit the prompt, local area trade-offs, and practical timing/booking caveats.`;

  const res = await generateAi(cfg, {
    system,
    prompt: JSON.stringify({
      anchor: { name: anchorName || areaLabel || 'Selected spot', lat: +lat.toFixed(6), lng: +lng.toFixed(6), area: areaLabel, ...(rKm != null ? { radiusKm: rKm } : {}) },
      count: targetCount,
      ...(focusCats.length ? { categories: focusCats } : {}),
      ...(diverse ? { diverse: true } : {}),
      ...(sparse ? { sparse: true } : {}),
      userInstruction: interests.trim() || 'Suggest interesting local sights, activities, food, cafes, parks, or culture nearby.',
      existingPlaces: existingPlaces.map((p) => ({ name: p.name, lat: +p.lat.toFixed(4), lng: +p.lng.toFixed(4) })),
    }),
    jsonMode: !useMaps && !useSearch,
    mapsAnchor: useMaps ? { lat, lng } : null,
    useSearch,
    signal,
  });

  let rawPlaces = [], reasoning = '';
  try {
    const parsed = extractJson(res.text);
    rawPlaces = Array.isArray(parsed?.places) ? parsed.places : Array.isArray(parsed) ? parsed : [];
    reasoning = String(parsed?.reasoning || '').trim().slice(0, 1200);
  } catch (err) {
    if (res.mapChunks.length) {
      rawPlaces = res.mapChunks.slice(0, targetCount).map((c) => ({ name: c.title, category: 'sight', notes: '', mapsUrl: c.uri }));
    } else throw err;
  }

  const toProcess = rawPlaces.slice(0, targetCount + 3);
  const refined = new Array(toProcess.length);
  await runPool(toProcess, 4, async (item, idx) => {
    const name = String(item?.name || '').trim();
    if (!name) return;
    const chunk = matchChunk(name, res.mapChunks);
    const webChunk = matchChunk(name, res.webChunks);
    const rawUrl = String(chunk?.uri || item?.mapsUrl || '').trim();
    const sourceUrl = GMAPS_URL_RE.test(rawUrl) ? rawUrl : '';
    const webUrl = webChunk?.uri && /^https?:\/\//i.test(webChunk.uri) ? webChunk.uri : '';

    let pLat = Number(item?.lat), pLng = Number(item?.lng), osmMatched = false;
    const llmOk = validCoords(pLat, pLng) && haversineKm(lat, lng, pLat, pLng) <= maxAcceptKm;
    const bias = llmOk ? { lat: pLat, lng: pLng } : { lat, lng };
    const pickHit = (hits) => hits.find((h) =>
      osmMatchesPlace(name, h, areaLabel)
      && haversineKm(lat, lng, h.lat, h.lng) <= maxAcceptKm
      && (!llmOk || haversineKm(pLat, pLng, h.lat, h.lng) <= osmSnapKm)
    );
    try {
      const hit = useArea
        ? (pickHit(await searchOsmPlaces(`${name} ${areaLabel}`, bias, { signal })) || (!llmOk && pickHit(await searchOsmPlaces(name, bias, { signal }))))
        : pickHit(await searchOsmPlaces(name, bias, { signal }));
      if (hit) { pLat = hit.lat; pLng = hit.lng; osmMatched = true; }
    } catch {}

    if (!validCoords(pLat, pLng) || haversineKm(lat, lng, pLat, pLng) > maxAcceptKm) return;
    refined[idx] = {
      name, category: VALID_CATEGORIES.has(item?.category) ? item.category : 'sight',
      lat: +pLat.toFixed(6), lng: +pLng.toFixed(6), notes: String(item?.notes || '').trim().slice(0, 260),
      sourceUrl, webUrl, grounded: Boolean(chunk?.uri), groundedWeb: Boolean(webUrl), osmMatched,
      distanceKm: +haversineKm(lat, lng, pLat, pLng).toFixed(2),
    };
  }, signal);
  if (signal?.aborted) { const e = new Error('Request cancelled.'); e.name = 'AbortError'; throw e; }

  const resolved = [], seen = [...existingPlaces];
  for (const item of refined) {
    if (!item || isDuplicatePlace(item, seen)) continue;
    const cand = { id: `cand-${Date.now().toString(36)}-${resolved.length}`, ...item };
    seen.push(cand);
    resolved.push(cand);
    if (resolved.length >= targetCount) break;
  }
  if (!resolved.length) {
    throw new Error(rKm != null
      ? `No new places found within ${rKm} km (all were duplicates, outside the radius, or could not be located).`
      : 'No new places found (all were duplicates or could not be located).');
  }
  return { candidates: resolved, grounded: res.groundedMaps || res.groundedWeb, reasoning, thoughts: (res.thoughts || '').slice(0, 3000) };
}
