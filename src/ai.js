import { CATEGORIES } from './sampleData.js?v=24';
import { searchOsmPlaces } from './gmaps.js?v=24';

const AI_CONFIG_KEY = 'trip_planner_ai_v1';
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const ANTHROPIC_BASE = 'https://api.anthropic.com/v1';
const VALID_CATEGORIES = new Set(CATEGORIES.map((c) => c.id));
const VALID_PROVIDERS = new Set(['gemini', 'claude', 'openai']);
const GMAPS_URL_RE = /^https?:\/\/(www\.)?(google\.[^/]+\/maps|maps\.google\.[^/]+|maps\.app\.goo\.gl|goo\.gl\/maps)/i;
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
  try { cfg ? localStorage.setItem(AI_CONFIG_KEY, JSON.stringify(cfg)) : localStorage.removeItem(AI_CONFIG_KEY); }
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

function scanBalancedJson(text, openCh, closeCh) {
  let idx = text.indexOf(openCh);
  while (idx >= 0) {
    let depth = 0, inStr = false, esc = false;
    for (let i = idx; i < text.length; i++) {
      const ch = text[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === openCh) depth++;
      else if (ch === closeCh && --depth === 0) {
        try {
          const val = JSON.parse(text.slice(idx, i + 1));
          if (val && typeof val === 'object') return val;
        } catch {}
        break;
      }
    }
    idx = text.indexOf(openCh, idx + 1);
  }
  return null;
}

function extractJson(raw) {
  const text = String(raw || '').trim();
  if (!text) throw new Error('Empty response from model.');
  try {
    const direct = JSON.parse(text);
    if (direct && typeof direct === 'object') return direct;
  } catch {}
  for (const m of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    try {
      const val = JSON.parse(m[1].trim());
      if (val && typeof val === 'object') return val;
    } catch {}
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
  const { signal, ...rest } = opts || {};
  const ctrl = new AbortController();
  let timedOut = false;
  const onAbort = () => ctrl.abort(signal.reason);
  if (signal) {
    if (signal.aborted) {
      const err = new Error('Request cancelled.');
      err.name = 'AbortError';
      throw err;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs);
  let res;
  try {
    res = await fetch(url, { ...rest, signal: ctrl.signal });
  } catch (err) {
    if (timedOut) throw new Error(`${label}: request timed out.`);
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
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

export async function fetchAvailableModels(cfg, { signal } = {}) {
  const apiKey = String(cfg?.apiKey || '').trim();
  if (!apiKey) throw new Error('Enter an API key.');

  if (cfg.provider === 'gemini') {
    const data = await fetchJson(`${GEMINI_BASE}/models`, { headers: { 'x-goog-api-key': apiKey }, signal }, 'Gemini API error', 15000);
    const models = (data.models || [])
      .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map((m) => String(m.name || '').replace(/^models\//, ''))
      .filter((n) => /^gemini-/i.test(n) && !/embedding|imagen|veo|aqa|tts|audio/i.test(n))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    return {
      models,
      recommended: pickModel(models, [/flash/i], /lite|preview-tts|image|audio|embedding|thinking|8b/i) || pickModel(models, [/flash/i]) || 'gemini-2.5-flash',
    };
  }

  if (cfg.provider === 'claude') {
    const data = await fetchJson(`${ANTHROPIC_BASE}/models`, { headers: ANTHROPIC_HEADERS(apiKey), signal }, 'Anthropic API error', 15000);
    const models = (data.data || []).map((m) => String(m?.id || '').trim()).filter(Boolean);
    return { models, recommended: pickModel(models, [/^claude-.*sonnet/i, /^claude-.*haiku/i]) };
  }

  const baseUrl = normalizeBaseUrl(cfg.baseUrl);
  try {
    const data = await fetchJson(`${baseUrl}/models`, { headers: { Authorization: `Bearer ${apiKey}` }, signal }, 'Endpoint error', 15000);
    const models = (data.data || data.models || [])
      .map((m) => (typeof m === 'string' ? m : m?.id || m?.name || ''))
      .filter((m) => m && !/embedding|whisper|tts|dall-e|imagen|moderation|audio/i.test(m))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    return {
      models,
      recommended: pickModel(
        models,
        [/^google\/gemini-.*flash(?!.*(image|audio|tts|thinking))/i, /^openai\/gpt-4o-mini$/i, /^openai\/gpt-4\.1-mini$/i, /^gpt-4o-mini$/i, /flash|mini/i],
        /embedding|whisper|tts|image|audio|moderation/i
      ),
    };
  } catch (err) {
    if ((err.status === 404 || err.status === 405) && cfg.model) return { models: [cfg.model], recommended: cfg.model };
    throw err;
  }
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
    const text = (cand?.content?.parts || []).map((p) => p.text || '').join('\n').trim();
    const raw = cand?.groundingMetadata?.groundingChunks || [];
    const mapChunks = raw.map((c) => c?.maps).filter((m) => m && (m.title || m.uri))
      .map((m) => ({ title: String(m.title || '').trim(), uri: String(m.uri || '').trim(), placeId: String(m.placeId || '').trim() }));
    const webChunks = raw.map((c) => c?.web).filter((w) => w && (w.title || w.uri))
      .map((w) => ({ title: String(w.title || '').trim(), uri: String(w.uri || '').trim() }));
    return { text, mapChunks, webChunks, groundedMaps: withMaps && mapChunks.length > 0, groundedWeb: withSearch && webChunks.length > 0 };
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
    return { text, mapChunks: [], webChunks, groundedMaps: false, groundedWeb: withSearch && webChunks.length > 0 };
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
    return { text: String(data?.choices?.[0]?.message?.content || '').trim(), mapChunks: [], webChunks: [], groundedMaps: false, groundedWeb: false };
  }, [400, 422]);
}

function generateAi(cfg, opts) {
  if (!cfg?.apiKey) throw new Error('Connect an AI provider first.');
  if (cfg.provider === 'gemini') return callGemini(cfg, opts);
  if (!cfg.model) throw new Error('Select a model in AI settings.');
  return cfg.provider === 'claude' ? callAnthropic(cfg, opts) : callOpenAiCompat(cfg, opts);
}

export async function suggestInboxClusters(cfg, { inboxPlaces, existingGroups, allPlaces, userHint = '', signal }) {
  if (!inboxPlaces.length) throw new Error('No places in Inbox to plan.');
  const existingSummary = existingGroups.map((g) => ({
    id: g.id,
    name: g.name,
    places: allPlaces.filter((p) => p.groupId === g.id).sort((a, b) => a.order - b.order).map((p) => briefPlace(p)),
  }));
  const system = `You are a travel itinerary planner. Group unassigned Inbox places into logical geographic/thematic groups.
Return ONLY valid JSON: {"clusters":[{"targetGroupId":string|null,"name":string,"reason":string,"placeIds":[string]}]}
Rules:
- Use only place IDs from inboxPlaces, each at most once.
- If Inbox places fit near/with an existing group, set targetGroupId to that exact group id and name to its exact name; otherwise targetGroupId: null with a concise descriptive group name.
- Order placeIds inside each group in a sensible visiting sequence; keep reason under 15 words.`;

  const res = await generateAi(cfg, {
    system,
    prompt: JSON.stringify({
      userInstruction: userHint.trim() || 'Group nearby places into practical itinerary groups, reusing existing groups when they fit closely.',
      existingGroups: existingSummary,
      inboxPlaces: inboxPlaces.map((p) => briefPlace(p, true)),
    }),
    jsonMode: true,
    signal,
  });

  const parsed = extractJson(res.text);
  const inboxIds = new Set(inboxPlaces.map((p) => p.id));
  const groupById = new Map(existingGroups.map((g) => [g.id, g]));
  const used = new Set(), clusters = [];
  for (const [i, c] of (Array.isArray(parsed?.clusters) ? parsed.clusters : Array.isArray(parsed) ? parsed : []).entries()) {
    if (!c || typeof c !== 'object') continue;
    const placeIds = [];
    for (const id of Array.isArray(c.placeIds) ? c.placeIds : []) {
      const sid = String(id || '');
      if (inboxIds.has(sid) && !used.has(sid)) { used.add(sid); placeIds.push(sid); }
    }
    if (!placeIds.length) continue;
    const targetGroupId = c.targetGroupId && groupById.has(String(c.targetGroupId)) ? String(c.targetGroupId) : null;
    const name = targetGroupId ? groupById.get(targetGroupId).name : (String(c.name || `Group ${clusters.length + 1}`).trim().slice(0, 60) || `Group ${clusters.length + 1}`);
    clusters.push({ id: `cl-${i}-${Date.now().toString(36)}`, targetGroupId, name, reason: String(c.reason || '').trim().slice(0, 160), placeIds });
  }
  if (!clusters.length) throw new Error('The AI did not return any valid groups.');
  return clusters;
}

export async function suggestGroupOrder(cfg, { group, groupPlaces, userHint = '', signal }) {
  if (groupPlaces.length < 2) throw new Error('Need at least 2 places in a group.');
  const system = `You are a travel itinerary planner. Order all stops in this group into the best visiting sequence and suggest realistic 24h visiting times (HH:MM).
Return ONLY valid JSON: {"orderedIds":[string],"suggestedTimes":{"<stopId>":"HH:MM"},"reason":string}
Rules:
- Include EVERY stop id once in orderedIds and provide a realistic "HH:MM" time for each in suggestedTimes.
- Respect existing stop.time unless userInstruction asks to reschedule.
- Fit categories naturally to time of day with realistic transit/visit gaps; keep reason to 1-2 short sentences.`;

  const res = await generateAi(cfg, {
    system,
    prompt: JSON.stringify({
      groupName: group.name,
      userInstruction: userHint.trim() || 'Minimize travel distance and schedule stops naturally across the day.',
      stops: groupPlaces.map((p) => briefPlace(p, true)),
    }),
    jsonMode: true,
    signal,
  });

  const parsed = extractJson(res.text);
  const validIds = new Set(groupPlaces.map((p) => p.id));
  const seen = new Set(), orderedIds = [];
  for (const id of Array.isArray(parsed?.orderedIds) ? parsed.orderedIds : Array.isArray(parsed) ? parsed : []) {
    const sid = String(id || '');
    if (validIds.has(sid) && !seen.has(sid)) { seen.add(sid); orderedIds.push(sid); }
  }
  for (const p of groupPlaces) if (!seen.has(p.id)) orderedIds.push(p.id);
  const suggestedTimes = {};
  for (const [id, t] of Object.entries(parsed?.suggestedTimes && typeof parsed.suggestedTimes === 'object' ? parsed.suggestedTimes : {})) {
    const clean = String(t || '').trim().slice(0, 16);
    if (validIds.has(id) && clean) suggestedTimes[id] = clean;
  }
  return { orderedIds, suggestedTimes, reason: String(parsed?.reason || '').trim().slice(0, 200) };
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
    if (cn && pn && (cn === pn || (cn.length >= 6 && (pn.includes(cn) || cn.includes(pn))))) return true;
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

export async function suggestNearbyPlaces(cfg, { lat, lng, areaLabel = '', anchorName = '', existingPlaces = [], interests = '', signal }) {
  const useMaps = cfg.provider === 'gemini' && cfg.mapsGrounding !== false;
  const useSearch = (cfg.provider === 'gemini' || cfg.provider === 'claude') && Boolean(cfg.searchGrounding);
  const webHint = useSearch
    ? ' Use web search to scout bookable activities, tours, workshops, seasonal events, and standout local spots — checking Klook, GetYourGuide, Viator, Airbnb Experiences, Atlas Obscura, Time Out, Michelin Guide, Tabelog (in Japan), and official local tourism sites when relevant.'
    : '';
  const system = `You are a local travel scout. Suggest 4 to 6 real, notable places or activities near the target coordinates tailored to the user's interests.${webHint}
Return ONLY valid JSON: {"places":[{"name":string,"category":string,"lat":number,"lng":number,"notes":string,"mapsUrl":string}]}
Rules:
- NEVER suggest any place already in existingPlaces (or obvious duplicates).
- category MUST be one of: ${CATEGORIES.map((c) => c.id).join(', ')}.
- lat and lng must be accurate decimal coordinates near the anchor.
- notes: 1-2 crisp sentences explaining what it is, why it fits, and if tickets/booking apply.
- mapsUrl: include a real Google Maps URL ONLY if grounded from Google Maps; otherwise "".`;

  const res = await generateAi(cfg, {
    system,
    prompt: JSON.stringify({
      anchor: { name: anchorName || areaLabel || 'Selected spot', lat: +lat.toFixed(6), lng: +lng.toFixed(6), area: areaLabel },
      interests: interests.trim() || 'Interesting local sights, activities, food, cafes, parks, or culture nearby.',
      existingPlaces: existingPlaces.map((p) => ({ name: p.name, lat: +p.lat.toFixed(4), lng: +p.lng.toFixed(4) })),
    }),
    jsonMode: !useMaps && !useSearch,
    mapsAnchor: useMaps ? { lat, lng } : null,
    useSearch,
    signal,
  });

  let rawPlaces = [];
  try {
    const parsed = extractJson(res.text);
    rawPlaces = Array.isArray(parsed?.places) ? parsed.places : Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    if (res.mapChunks.length) rawPlaces = res.mapChunks.slice(0, 6).map((c) => ({ name: c.title, category: 'sight', notes: '', mapsUrl: c.uri }));
    else throw err;
  }

  const refined = [];
  for (const item of rawPlaces.slice(0, 6)) {
    if (signal?.aborted) { const e = new Error('Request cancelled.'); e.name = 'AbortError'; throw e; }
    const name = String(item?.name || '').trim();
    if (!name) continue;
    const chunk = matchChunk(name, res.mapChunks);
    const webChunk = matchChunk(name, res.webChunks);
    const rawUrl = String(chunk?.uri || item?.mapsUrl || '').trim();
    const sourceUrl = GMAPS_URL_RE.test(rawUrl) ? rawUrl : '';
    const webUrl = webChunk?.uri && /^https?:\/\//i.test(webChunk.uri) ? webChunk.uri : '';

    let pLat = Number(item?.lat), pLng = Number(item?.lng);
    const llmOk = Number.isFinite(pLat) && Number.isFinite(pLng) && Math.abs(pLat) <= 90 && Math.abs(pLng) <= 180 && haversineKm(lat, lng, pLat, pLng) <= 35;
    const pickHit = (hits, maxAnchorKm) => hits.find((h) =>
      osmMatchesPlace(name, h, areaLabel)
      && haversineKm(lat, lng, h.lat, h.lng) <= maxAnchorKm
      && (!llmOk || haversineKm(pLat, pLng, h.lat, h.lng) <= 2)
    );
    try {
      const hit = pickHit(await searchOsmPlaces(areaLabel ? `${name} ${areaLabel}` : name, { lat, lng }, { signal }), 15)
        || (!llmOk && pickHit(await searchOsmPlaces(name, { lat, lng }, { signal }), 25));
      if (hit) { pLat = hit.lat; pLng = hit.lng; }
    } catch {}

    if (!Number.isFinite(pLat) || !Number.isFinite(pLng) || Math.abs(pLat) > 90 || Math.abs(pLng) > 180 || haversineKm(lat, lng, pLat, pLng) > 50) continue;
    refined.push({
      name,
      category: VALID_CATEGORIES.has(item?.category) ? item.category : 'sight',
      lat: +pLat.toFixed(6),
      lng: +pLng.toFixed(6),
      notes: String(item?.notes || '').trim().slice(0, 260),
      sourceUrl,
      webUrl,
      grounded: Boolean(chunk?.uri),
      groundedWeb: Boolean(webUrl),
      distanceKm: +haversineKm(lat, lng, pLat, pLng).toFixed(2),
    });
  }

  const resolved = [], seen = [...existingPlaces];
  for (const item of refined) {
    if (!item || isDuplicatePlace(item, seen)) continue;
    const cand = { id: `cand-${Date.now().toString(36)}-${resolved.length}`, ...item };
    seen.push(cand);
    resolved.push(cand);
  }
  if (!resolved.length) throw new Error('No new nearby places could be resolved (all were duplicates or could not be located).');
  return { candidates: resolved, grounded: res.groundedMaps || res.groundedWeb };
}
