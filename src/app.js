import {
  parseGoogleMapsInput, buildGoogleMapsLink, buildGoogleMapsRouteLink, searchOsmPlaces, reverseGeocode, validCoords,
} from './gmaps.js?v=75';
import { isGroupForToday, getGroupDayDelta } from './dates.js?v=75';
import { COMMON_CURRENCIES, formatMoney, getDefaultCurrency, normalizeCurrency, normPerson, summarizeExpenses } from './expenses.js?v=75';
import { CATEGORIES, GROUP_COLORS, getCategory, getGroupColor, pickNextGroupColor, createEmptyTrip } from './sampleData.js?v=75';
import { renderMarkdown, renderMarkdownInline, stripSecrets } from './markdown.js?v=75';
import {
  LocalStorageAdapter, FirebaseAdapter, parseFirebaseConfigText, normalizeTripId, buildInviteUrl,
  readInviteFromHash, getSavedConnection, saveConnection, clearLocalTrip, getTripUserKey,
  hasSavedUserName, getSavedUserName, saveUserName, tripToGeoJson, parseImportedFile, mergeImportedData,
} from './storage.js?v=75';
import {
  DEFAULT_SCOUT_SITES, aiCacheKey, getSavedAiConfig, saveAiConfig, getSavedModelsCache, saveModelsCache,
  fetchAvailableModels, getTestTargets, sortModelsByStatus, testModels,
  suggestInboxClusters, suggestGroupOrder, suggestNearbyPlaces,
} from './ai.js?v=75';

const PANEL_SIZE_KEY = 'trip_planner_panel_size_v1';
const MOBILE_BP = 820;
const MIN_SIDEBAR_W = 300;
const MAX_SIDEBAR_W = 760;
const MIN_SHEET_H = 160;
const DRAG_THRESHOLD = 5;

const esc = (s) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const normText = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const isUrlOrCoords = (s) => /^https?:\/\//i.test(s) || /^\s*-?\d{1,2}(\.\d+)?\s*,\s*-?\d{1,3}(\.\d+)?\s*$/.test(s);
const cmpAlpha = (a, b) => String(a || '').localeCompare(String(b || ''), undefined, { numeric: true, sensitivity: 'base' });
const clamp = (v, min, max) => Math.max(min, Math.min(max, Math.round(v)));
const isMobile = () => window.innerWidth <= MOBILE_BP;
const uid = (p = 'p') => `${p}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
const mapById = (arr) => new Map(arr.map((x) => [x.id, x]));
const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const nextGroupName = (groups) => {
  const used = new Set(groups.map((g) => g.name));
  let n = groups.length + 1;
  while (used.has(`Group ${n}`)) n++;
  return `Group ${n}`;
};
const nextGroupOrder = (places, groupId, excludeId = null) => {
  let max = -1;
  for (const p of places) if (p.id !== excludeId && (p.groupId || null) === (groupId || null) && Number.isFinite(+p.order) && +p.order > max) max = +p.order;
  return max + 1;
};
const clearAiCandidates = () => { state.aiCandidates = []; state.aiLatestBatchId = null; };
const setErr = (node, msg = '') => { node.textContent = msg; node.classList.toggle('hidden', !msg); };
const isExpiredLinkErr = (err) => err?.code === 'ENC_REQUIRED' || err?.code === 'ENC_WRONG_KEY' || err?.code === 'DOC_DELETED';

function randomToken(len = 8) {
  const alpha = 'abcdefghjkmnpqrstuvwxyz23456789';
  return [...crypto.getRandomValues(new Uint8Array(len))].map((b) => alpha[b % alpha.length]).join('');
}

// Auto-caching DOM lookup: el.btnAddGroup -> #btn-add-group
const specialEl = { workspace: () => document.querySelector('.workspace'), mapStage: () => document.querySelector('.map-stage'), mapCanvas: () => document.getElementById('map') };
const elCache = Object.create(null);
const el = new Proxy(elCache, {
  get: (t, k) => t[k] ?? (t[k] = specialEl[k] ? specialEl[k]() : document.getElementById(k.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase()))),
});

const state = {
  trip: createEmptyTrip(),
  adapter: null,
  connection: null,
  userName: getSavedUserName('local'),
  activePanel: 'plan',
  expenseSort: 'insertion',
  activeGroupFilter: 'all',
  activeCategoryFilter: 'all',
  placeSort: 'default',
  filtersVisible: false,
  searchFilter: '',
  selectedPlaceId: null,
  dropPinMode: false,
  aiConfig: getSavedAiConfig(),
  aiExploreMode: false,
  aiRadiusKm: 2,
  aiSuggestCount: 5,
  aiDiverse: false,
  aiSparse: false,
  aiScoutSites: DEFAULT_SCOUT_SITES,
  aiCandidates: [],
  aiLatestBatchId: null,
  aiClusterReview: null,
  aiClusterMeta: null,
  aiFocusedClusterId: null,
  aiOrderReview: null,
  sidebarCollapsed: true,
  sidebarWidth: null,
  sheetHeight: null,
  openPopupPlaceId: null,
  draggedPlaceId: null,
  selectMode: false,
  selectedPlaceIds: new Set(),
  bulkTargetGroupId: '',
};

let map = null, mapStyleReady = false, searchTimer = null, toastTimer = null, focusTimer = null, radiusFitTimer = null;
let searchSeq = 0, placeModalToken = 0, aiReqSeq = 0, pendingCommits = 0, anchorGeocodeSeq = 0, connectSeq = 0;
let lastSearchResults = [], activePersonInput = null, userModalOnboarding = false, aiPromptContext = null, aiModelsCache = null;
let latestRemoteTrip = null, aiPromptAbort = null, aiConnectAbort = null, aiTestAbort = null;
let aiAnchorMarker = null, aiPromptPrevCollapsed = null, activePopup = null, activePopupHtml = '', activePopupLngLat = null;
let pinSpriteCanvas = null, pinGlyphCanvas = null, lastSelectedBulkId = null;
let lastSyncedW = 0, lastSyncedH = 0, lastSyncedDpr = 0, mapResizeRaf = null, pinPruneQueued = false;
const pinById = new Map();
const runtimeModelErrors = new Map();
const cachedPinImages = new Set();
let activePinImages = new Set();

function showToast(msg, ms = 2800) {
  el.toast.textContent = msg;
  el.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.add('hidden'), ms);
}

function showSmartFeedback(msg, isError = false) {
  el.smartFeedback.classList.toggle('hidden', !msg);
  if (msg) {
    el.smartFeedback.textContent = msg;
    el.smartFeedback.classList.toggle('error', isError);
  }
}

async function commitTrip(mutator) {
  if (!state.adapter) {
    showToast('Still connecting — try again in a moment');
    return false;
  }
  const adapter = state.adapter;
  const prev = state.trip;
  const draft = structuredClone(state.trip);
  mutator(draft);
  state.trip = draft;
  renderAll();
  pendingCommits++;
  try {
    const saved = await adapter.commit(mutator);
    if (state.adapter !== adapter) return false;
    pendingCommits = Math.max(0, pendingCommits - 1);
    if (pendingCommits === 0 && saved) {
      latestRemoteTrip = saved;
      state.trip = saved;
      renderAll();
    }
    return true;
  } catch (err) {
    if (state.adapter !== adapter) return false;
    pendingCommits = Math.max(0, pendingCommits - 1);
    if (isExpiredLinkErr(err)) {
      handleExpiredSession(adapter);
      return false;
    }
    if (pendingCommits === 0) {
      state.trip = latestRemoteTrip || prev;
      renderAll();
    }
    console.error('Save failed:', err);
    showToast(`Save failed: ${err.message || err}`);
    return false;
  }
}

function resetFilters() {
  state.activeGroupFilter = 'all';
  state.activeCategoryFilter = 'all';
  state.placeSort = 'default';
  state.searchFilter = '';
  el.smartInput.value = '';
  el.btnClearSearch.classList.add('hidden');
}

function resetTripViewState() {
  clearTimeout(focusTimer);
  resetFilters();
  closeAiPrompt({ restoreSidebar: false });
  clearAiReview();
  clearAiCandidates();
  state.selectedPlaceId = state.openPopupPlaceId = null;
  state.selectMode = false;
  clearBulkSelection();
  setSortMenuOpen(false);
  setDropPinMode(false);
  setAiExploreMode(false);
  closeOtherPopups();
}

const placeHaystack = (p, gName) => normText([p.name, stripSecrets(p.notes), getCategory(p.category).label, gName || 'inbox', p.addedBy].join(' '));

function ensurePlaceVisible(place) {
  if (!place) return;
  let changed = false;
  if (state.searchFilter) {
    const gName = state.trip.groups.find((g) => g.id === place.groupId)?.name;
    if (!placeHaystack(place, gName).includes(normText(state.searchFilter))) {
      state.searchFilter = '';
      el.smartInput.value = '';
      el.btnClearSearch.classList.add('hidden');
      changed = true;
    }
  }
  if (state.activeCategoryFilter !== 'all' && state.activeCategoryFilter !== place.category) {
    state.activeCategoryFilter = 'all';
    changed = true;
  }
  const gf = state.activeGroupFilter;
  if ((gf === 'unassigned' && place.groupId) || (gf !== 'all' && gf !== 'unassigned' && gf !== place.groupId)) {
    state.activeGroupFilter = place.groupId || 'unassigned';
    changed = true;
  }
  if (changed) renderAll();
}

const getSortedGroups = () => [...state.trip.groups].sort((a, b) => cmpAlpha(a.name, b.name));
const getPlacesForGroup = (gid) =>
  state.trip.places.filter((p) => (gid === null ? !p.groupId : p.groupId === gid)).sort((a, b) => a.order - b.order);
const getPlacesForActiveGroup = () =>
  state.activeGroupFilter === 'unassigned'
    ? state.trip.places.filter((p) => !p.groupId)
    : state.activeGroupFilter !== 'all'
    ? state.trip.places.filter((p) => p.groupId === state.activeGroupFilter)
    : [...state.trip.places];
const activeGroupOrNull = () =>
  state.activeGroupFilter !== 'all' && state.activeGroupFilter !== 'unassigned' ? state.activeGroupFilter : null;

function getVisiblePlaces() {
  let list = getPlacesForActiveGroup();
  if (state.activeCategoryFilter !== 'all') list = list.filter((p) => p.category === state.activeCategoryFilter);
  if (state.searchFilter) {
    const q = normText(state.searchFilter), gMap = new Map(state.trip.groups.map((g) => [g.id, g.name]));
    list = list.filter((p) => placeHaystack(p, gMap.get(p.groupId)).includes(q));
  }
  const rank = new Map(getSortedGroups().map((g, i) => [g.id, (isGroupForToday(g.name) ? 0 : 10000) + i]));
  const byDefault = (a, b) => ((rank.get(a.groupId) ?? 99999) - (rank.get(b.groupId) ?? 99999)) || (a.order - b.order);
  if (state.placeSort === 'unrated-me') {
    const unrated = new Map(list.map((p) => [p.id, getRatingStats(p).myScore === null ? 0 : 1]));
    return list.sort((a, b) => (unrated.get(a.id) - unrated.get(b.id)) || byDefault(a, b));
  }
  if (state.placeSort === 'rating-desc' || state.placeSort === 'rating-asc') {
    const dir = state.placeSort === 'rating-desc' ? -1 : 1;
    const stats = new Map(list.map((p) => [p.id, getRatingStats(p)]));
    return list.sort((a, b) => {
      const sa = stats.get(a.id), sb = stats.get(b.id);
      const va = sa.avg ?? 0, vb = sb.avg ?? 0;
      if (va !== vb) return (va - vb) * dir;
      if (sa.count !== sb.count) return (sa.count - sb.count) * dir;
      return byDefault(a, b);
    });
  }
  return list.sort(byDefault);
}

function getGroupMeta() {
  const stopNumberById = new Map();
  const todayGroupIds = new Set();
  for (const g of state.trip.groups) {
    getPlacesForGroup(g.id).forEach((p, idx) => stopNumberById.set(p.id, idx + 1));
    if (isGroupForToday(g.name)) todayGroupIds.add(g.id);
  }
  return { stopNumberById, todayGroupIds };
}

// ---------- Map & Panel Sizing ----------

const OPENFREEMAP_STYLE_URL = 'https://tiles.openfreemap.org/styles/liberty';
const OSM_FALLBACK_STYLE = {
  version: 8,
  sources: {
    osm: { type: 'raster', tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'], tileSize: 256, attribution: '&copy; OpenStreetMap contributors' },
  },
  layers: [{ id: 'osm', type: 'raster', source: 'osm' }],
};

function englishOnlyStyle(style) {
  for (const layer of style.layers || []) {
    const tf = layer.layout?.['text-field'];
    if (!tf) continue;
    const raw = JSON.stringify(tf);
    if (/name(:|_|$|")/.test(raw) && !/"(ref|housenumber)"/.test(raw)) {
      layer.layout['text-field'] = [
        'coalesce',
        ['get', 'name:en'], ['get', 'name_en'], ['get', 'int_name'],
        ['get', 'name:ja-Latn'], ['get', 'name:ja_rm'], ['get', 'name:latin'],
        ['get', 'name'],
      ];
    }
  }
  return style;
}

async function loadEnglishMapStyle() {
  try {
    const opts = typeof AbortSignal?.timeout === 'function' ? { signal: AbortSignal.timeout(5000) } : {};
    const res = await fetch(OPENFREEMAP_STYLE_URL, opts);
    if (res.ok) return englishOnlyStyle(await res.json());
  } catch {}
  return OSM_FALLBACK_STYLE;
}

function syncMapSize() {
  if (!map || !el.mapCanvas) return;
  const w = el.mapCanvas.clientWidth, h = el.mapCanvas.clientHeight, dpr = window.devicePixelRatio || 1;
  if (!w || !h || (w === lastSyncedW && h === lastSyncedH && dpr === lastSyncedDpr)) return;
  lastSyncedW = w;
  lastSyncedH = h;
  lastSyncedDpr = dpr;
  map.resize();
}

function scheduleMapSizeSync() {
  if (mapResizeRaf !== null) return;
  mapResizeRaf = requestAnimationFrame(() => {
    mapResizeRaf = null;
    syncMapSize();
  });
}

function watchDevicePixelRatio() {
  if (typeof window.matchMedia !== 'function') return;
  const dpr = window.devicePixelRatio || 1;
  const mql = window.matchMedia(`(resolution: ${dpr}dppx)`);
  const onChange = () => { scheduleMapSizeSync(); watchDevicePixelRatio(); };
  if (mql.addEventListener) mql.addEventListener('change', onChange, { once: true });
}

function resetMapPadding() {
  if (!map || map.isMoving()) return;
  const p = map.getPadding();
  if (!p.top && !p.bottom && !p.left && !p.right) return;
  const c = map.getCanvas();
  if (!c?.clientWidth || !c?.clientHeight) return;
  const center = map.unproject([c.clientWidth / 2, c.clientHeight / 2]);
  if (!center || Math.abs(center.lat) > 84) return;
  map.jumpTo({ center, padding: { top: 0, right: 0, bottom: 0, left: 0 } });
}

const hasPinAtPoint = (pt) => Boolean(map && mapStyleReady && map.getLayer('trip-pins-layer') && map.queryRenderedFeatures(pt, { layers: ['trip-pins-layer'] }).length);

async function initMap() {
  if (typeof maplibregl === 'undefined') {
    el.mapCanvas.innerHTML = '<div class="empty-state"><strong>Map library could not load</strong>Check your internet connection.</div>';
    return;
  }
  const style = await loadEnglishMapStyle();
  map = new maplibregl.Map({
    container: 'map',
    style,
    center: [10, 20],
    zoom: 2,
    dragRotate: false,
    pitchWithRotate: false,
    touchPitch: false,
    attributionControl: { compact: true },
  });
  map.touchZoomRotate.disableRotation();
  lastSyncedW = el.mapCanvas.clientWidth;
  lastSyncedH = el.mapCanvas.clientHeight;
  lastSyncedDpr = window.devicePixelRatio || 1;
  if (typeof ResizeObserver === 'function') new ResizeObserver(scheduleMapSizeSync).observe(el.mapCanvas);
  watchDevicePixelRatio();
  scheduleMapSizeSync();

  map.on('style.load', () => {
    mapStyleReady = true;
    cachedPinImages.clear();
    pinPruneQueued = false;
    renderMap();
    renderAiPreviewRoutes();
    renderAiExploreOverlay();
  });
  map.on('moveend', () => { if (!map.isMoving()) resetMapPadding(); });

  map.on('mouseenter', 'trip-pins-layer', () => {
    if (!state.dropPinMode && !state.aiExploreMode) map.getCanvas().style.cursor = 'pointer';
  });
  map.on('mouseleave', 'trip-pins-layer', () => {
    map.getCanvas().style.cursor = '';
  });
  map.on('click', 'trip-pins-layer', (e) => {
    if (e.originalEvent?.target?.closest('.maplibregl-popup, .maplibregl-ctrl, .ai-anchor-pin')) return;
    let topFeat = null, topZ = -Infinity;
    for (const f of e.features || []) {
      const z = Number(f.properties?.z ?? 0);
      if (z >= topZ) { topZ = z; topFeat = f; }
    }
    const id = topFeat?.properties?.id;
    const entry = id && pinById.get(id);
    if (!entry) return;
    clearTimeout(focusTimer);
    if (state.openPopupPlaceId === id && activePopup) {
      closeOtherPopups();
      return;
    }
    entry.onClick?.();
    openPinPopup(id);
  });

  map.on('click', (e) => {
    clearTimeout(focusTimer);
    if (e.originalEvent?.target?.closest('.ai-anchor-pin, .maplibregl-popup, .maplibregl-ctrl') || hasPinAtPoint(e.point)) return;
    closeOtherPopups();
    if (state.aiExploreMode) {
      setAiExploreMode(false);
      openNearbyPrompt({ lat: e.lngLat.lat, lng: e.lngLat.lng });
      return;
    }
    if (aiPromptContext?.mode === 'nearby' && !state.dropPinMode) {
      moveExploreAnchor(e.lngLat.lat, e.lngLat.lng, { fit: true });
      return;
    }
    if (!state.dropPinMode) return;
    setDropPinMode(false);
    openAddAtCoords(e.lngLat.lat, e.lngLat.lng);
  });
  map.on('contextmenu', (e) => {
    if (document.body.classList.contains('resizing-sidebar') || e.originalEvent?.target?.closest('.ai-anchor-pin, .maplibregl-popup, .maplibregl-ctrl') || hasPinAtPoint(e.point)) return;
    openAddAtCoords(e.lngLat.lat, e.lngLat.lng);
  });
}

function renderReasoningDetailsHtml(reasoning, thoughts, extraCls = '') {
  if (!reasoning && !thoughts) return '';
  return `<details class="ai-reasoning ${extraCls}"><summary>Model reasoning</summary>${reasoning ? `<p>${esc(reasoning)}</p>` : ''}${thoughts ? `<div class="ai-thoughts-block">${esc(thoughts)}</div>` : ''}</details>`;
}

function updateCandidatesBanner() {
  const n = state.aiCandidates.length;
  const show = n > 0 && !state.dropPinMode && !state.aiExploreMode;
  el.aiCandidatesBanner.classList.toggle('hidden', !show);
  if (!show) return;
  const newCount = state.aiLatestBatchId ? state.aiCandidates.filter((c) => c.batchId === state.aiLatestBatchId).length : 0;
  el.aiCandidatesText.textContent = newCount > 0 && newCount < n
    ? `✨ ${n} suggestions (${newCount} new) — click pins to review`
    : `✨ ${plural(n, 'suggestion')} — click pins to review`;
}

function setMapMode(kind, on) {
  const isDrop = kind === 'drop';
  if (on) {
    if (aiPromptContext) closeAiPrompt({ restoreSidebar: false });
    if (isDrop && state.aiExploreMode) setMapMode('explore', false);
    if (!isDrop && state.dropPinMode) setMapMode('drop', false);
  }
  state[isDrop ? 'dropPinMode' : 'aiExploreMode'] = on;
  (isDrop ? el.btnDropPin : el.btnAiExplore).classList.toggle('drop-active', on);
  (isDrop ? el.dropPinBanner : el.aiExploreBanner).classList.toggle('hidden', !on);
  el.mapCanvas.classList.toggle('crosshair', state.dropPinMode || state.aiExploreMode);
  updateCandidatesBanner();
}
const setDropPinMode = (on) => setMapMode('drop', on);
const setAiExploreMode = (on) => setMapMode('explore', on);

const getMapBias = () => (map && map.getZoom() >= 6 ? map.getCenter() : null);

async function prefillPlaceName(lat, lng) {
  const token = placeModalToken;
  const guessed = await reverseGeocode(lat, lng);
  if (token === placeModalToken && guessed && !el.placeName.value.trim() && !el.placeModal.classList.contains('hidden')) el.placeName.value = guessed;
}

function openAddAtCoords(lat, lng) {
  openPlaceModal({ lat: +lat.toFixed(6), lng: +lng.toFixed(6), groupId: activeGroupOrNull() });
  prefillPlaceName(lat, lng);
}

function applySidebarWidth(px, { persist = true } = {}) {
  const max = Math.max(MIN_SIDEBAR_W, Math.min(MAX_SIDEBAR_W, Math.floor((el.workspace?.clientWidth || window.innerWidth) - 220)));
  const clamped = clamp(px, MIN_SIDEBAR_W, max);
  if (persist) state.sidebarWidth = clamped;
  document.documentElement.style.setProperty('--sidebar-w', `${clamped}px`);
}

function applySheetHeight(px, { persist = true } = {}) {
  const max = Math.max(MIN_SHEET_H, Math.floor((el.workspace?.clientHeight || window.innerHeight) - 80));
  const clamped = clamp(px, MIN_SHEET_H, max);
  if (persist) state.sheetHeight = clamped;
  el.workspace?.style.setProperty('--sheet-h', `${clamped}px`);
}

function loadSavedPanelSizes() {
  try {
    const saved = JSON.parse(localStorage.getItem(PANEL_SIZE_KEY) || 'null');
    if (Number.isFinite(+saved?.sidebarWidth)) applySidebarWidth(+saved.sidebarWidth);
    if (Number.isFinite(+saved?.sheetHeight)) applySheetHeight(+saved.sheetHeight);
  } catch {}
}

function savePanelSizes() {
  try {
    const p = {};
    if (Number.isFinite(state.sidebarWidth)) p.sidebarWidth = state.sidebarWidth;
    if (Number.isFinite(state.sheetHeight)) p.sheetHeight = state.sheetHeight;
    localStorage.setItem(PANEL_SIZE_KEY, JSON.stringify(p));
  } catch {}
}

function setSidebarCollapsed(collapsed, { immediate = false } = {}) {
  state.sidebarCollapsed = collapsed;
  el.sidebar.classList.toggle('collapsed', collapsed);
  el.btnDrawerHandle.setAttribute('aria-expanded', String(!collapsed));
  el.drawerHandleIcon.textContent = collapsed ? '›' : '‹';
  el.btnDrawerHandle.title = `${collapsed ? 'Show' : 'Hide'} planner (B) · Drag to resize`;
  el.btnDrawerHandle.setAttribute('aria-label', collapsed ? 'Show planner' : 'Hide planner');
  if (collapsed && isMobile()) resetMapPadding();
  if (map && !immediate) scheduleMapSizeSync();
}

function getRatingStats(place) {
  const ratings = place.ratings && typeof place.ratings === 'object' ? place.ratings : {};
  const entries = Object.entries(ratings).filter(([, v]) => Number.isFinite(+v) && +v >= 0 && +v <= 5);
  const count = entries.length;
  const avg = count ? entries.reduce((s, [, v]) => s + +v, 0) / count : null;
  const formatted = avg !== null ? String(+avg.toFixed(1)) : '';
  const myRaw = Object.hasOwn(ratings, state.userName) ? +ratings[state.userName] : NaN;
  const myScore = Number.isFinite(myRaw) && myRaw >= 0 && myRaw <= 5 ? myRaw : null;
  const tooltip = count
    ? `${formatted}/5 (${plural(count, 'vote')}): ${entries.map(([u, s]) => `${u} ${s}★`).join(', ')}`
    : 'Not rated yet';
  return { count, avg, formatted, myScore, tooltip };
}

const PIN_SPRITE_SIZE = 56;
const PIN_SPRITE_SCALE = 2;
const PIN_TIP_PAD_BOTTOM = 8;

function traceTeardrop(ctx, cx, cy, r) {
  ctx.beginPath();
  ctx.arc(cx, cy, r, (3 * Math.PI) / 4, Math.PI / 4, false);
  ctx.lineTo(cx, cy + r * Math.SQRT2);
  ctx.closePath();
}

function tracePill(ctx, x, y, w, h) {
  const rad = h / 2;
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function drawCenteredGlyph(ctx, text, cx, cy, font, color = '#ffffff', maxSize = 0) {
  const str = String(text ?? '');
  if (!str) return;
  const size = 64;
  if (!pinGlyphCanvas) {
    pinGlyphCanvas = document.createElement('canvas');
    pinGlyphCanvas.width = size;
    pinGlyphCanvas.height = size;
  }
  const gctx = pinGlyphCanvas.getContext('2d', { willReadFrequently: true });
  gctx.clearRect(0, 0, size, size);
  gctx.save();
  gctx.scale(PIN_SPRITE_SCALE, PIN_SPRITE_SCALE);
  gctx.font = font;
  gctx.textAlign = 'center';
  gctx.textBaseline = 'middle';
  gctx.fillStyle = color;
  gctx.fillText(str, size / (2 * PIN_SPRITE_SCALE), size / (2 * PIN_SPRITE_SCALE));
  gctx.restore();

  const data = gctx.getImageData(0, 0, size, size).data;
  let minX = size, minY = size, maxX = -1, maxY = -1;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (data[(y * size + x) * 4 + 3] > 16) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return;
  const gw = maxX - minX + 1, gh = maxY - minY + 1;
  let dw = gw / PIN_SPRITE_SCALE, dh = gh / PIN_SPRITE_SCALE;
  if (maxSize > 0 && Math.max(dw, dh) > maxSize) {
    const s = maxSize / Math.max(dw, dh);
    dw *= s;
    dh *= s;
  }
  const dx = Math.round((cx - dw / 2) * PIN_SPRITE_SCALE) / PIN_SPRITE_SCALE;
  const dy = Math.round((cy - dh / 2) * PIN_SPRITE_SCALE) / PIN_SPRITE_SCALE;
  ctx.drawImage(pinGlyphCanvas, minX, minY, gw, gh, dx, dy, dw, dh);
}

function ensurePinImage({ color, icon, badge = '', variant = 'normal', dashed = false, badgeBg = '#0f172a', badgeBorder = '#ffffff' }) {
  const key = `pin:${color}|${icon}|${badge}|${variant}|${dashed ? 1 : 0}|${badgeBg}`;
  if (!map || map.hasImage(key)) return key;
  const px = PIN_SPRITE_SIZE * PIN_SPRITE_SCALE;
  if (!pinSpriteCanvas) {
    pinSpriteCanvas = document.createElement('canvas');
    pinSpriteCanvas.width = px;
    pinSpriteCanvas.height = px;
  }
  const ctx = pinSpriteCanvas.getContext('2d', { willReadFrequently: true });
  ctx.clearRect(0, 0, px, px);
  ctx.save();
  ctx.scale(PIN_SPRITE_SCALE, PIN_SPRITE_SCALE);

  const cx = PIN_SPRITE_SIZE / 2;
  const tipY = PIN_SPRITE_SIZE - PIN_TIP_PAD_BOTTOM;
  const r = 14.75;
  const cy = tipY - (r + 1.25) * Math.SQRT2;

  ctx.save();
  ctx.shadowColor = variant === 'today' ? 'rgba(245, 158, 11, 0.45)'
    : variant === 'home' ? 'rgba(15, 23, 42, 0.45)'
    : variant === 'cand' ? 'rgba(79, 70, 229, 0.45)'
    : variant === 'cand-old' ? 'rgba(15, 23, 42, 0.2)'
    : 'rgba(15, 23, 42, 0.34)';
  ctx.shadowBlur = variant === 'cand-old' ? 5 : 7;
  ctx.shadowOffsetY = variant === 'cand-old' ? 2 : 3;
  traceTeardrop(ctx, cx, cy, r);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.restore();

  if (variant === 'home' || variant === 'today') {
    traceTeardrop(ctx, cx, cy, r - 2.25);
    ctx.strokeStyle = variant === 'home' ? '#ffffff' : '#fffbeb';
    ctx.lineWidth = 2;
    ctx.lineJoin = 'miter';
    ctx.stroke();
  }

  traceTeardrop(ctx, cx, cy, r);
  ctx.strokeStyle = variant === 'home' ? '#0f172a' : variant === 'today' ? '#f59e0b' : '#ffffff';
  ctx.lineWidth = 2.5;
  ctx.lineJoin = 'miter';
  if (dashed) ctx.setLineDash([4.5, 3]);
  ctx.stroke();
  ctx.setLineDash([]);

  drawCenteredGlyph(ctx, icon, cx, cy, '14px -apple-system, BlinkMacSystemFont, "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif', '#ffffff', 15);

  if (badge !== '' && badge != null) {
    const label = String(badge);
    const badgeFont = '800 10px -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif';
    ctx.font = badgeFont;
    const bh = 17;
    const bw = Math.max(17, Math.ceil(ctx.measureText(label).width) + 9);
    const bx = Math.min(PIN_SPRITE_SIZE - bw - 1.5, cx + 14 - bw / 2);
    const by = Math.max(1.5, cy - 14 - bh / 2);
    ctx.save();
    ctx.shadowColor = 'rgba(15, 23, 42, 0.35)';
    ctx.shadowBlur = 3;
    ctx.shadowOffsetY = 1;
    tracePill(ctx, bx, by, bw, bh);
    ctx.fillStyle = badgeBg;
    ctx.fill();
    ctx.restore();
    tracePill(ctx, bx, by, bw, bh);
    ctx.strokeStyle = badgeBorder;
    ctx.lineWidth = 1.5;
    ctx.stroke();
    drawCenteredGlyph(ctx, label, bx + bw / 2, by + bh / 2, badgeFont, '#ffffff');
  }

  ctx.restore();
  map.addImage(key, ctx.getImageData(0, 0, px, px), { pixelRatio: PIN_SPRITE_SCALE });
  cachedPinImages.add(key);
  return key;
}

function closeOtherPopups(keepId = null) {
  if (activePopup && (!keepId || state.openPopupPlaceId !== keepId)) {
    const p = activePopup;
    activePopup = null;
    activePopupHtml = '';
    activePopupLngLat = null;
    state.openPopupPlaceId = null;
    p.remove();
  }
}

function openPinPopup(id) {
  const entry = id && pinById.get(id);
  if (!entry || !map) return;
  if (activePopup && state.openPopupPlaceId === id) {
    if (!activePopupLngLat || activePopupLngLat[0] !== entry.lngLat[0] || activePopupLngLat[1] !== entry.lngLat[1]) {
      activePopup.setLngLat(entry.lngLat);
      activePopupLngLat = entry.lngLat;
    }
    if (activePopupHtml !== entry.popupHtml) {
      activePopup.setHTML(entry.popupHtml);
      activePopupHtml = entry.popupHtml;
    }
    return;
  }
  closeOtherPopups();
  const popup = new maplibregl.Popup({
    offset: { bottom: [0, -40], 'bottom-left': [0, -40], 'bottom-right': [0, -40], top: [0, 6], 'top-left': [0, 6], 'top-right': [0, 6], left: [20, -22], right: [-20, -22] },
    maxWidth: '270px', focusAfterOpen: false, closeOnClick: false,
  }).setLngLat(entry.lngLat).setHTML(entry.popupHtml).addTo(map);
  activePopup = popup;
  activePopupHtml = entry.popupHtml;
  activePopupLngLat = entry.lngLat;
  state.openPopupPlaceId = id;
  popup.on('close', () => {
    if (activePopup === popup) { activePopup = null; activePopupHtml = ''; activePopupLngLat = null; }
    if (state.openPopupPlaceId === id) state.openPopupPlaceId = null;
  });
}

function setGeoJsonSource(id, features, addLayers) {
  if (!map || !mapStyleReady) return;
  const data = { type: 'FeatureCollection', features };
  const src = map.getSource(id);
  if (src) src.setData(data);
  else if (features.length) { map.addSource(id, { type: 'geojson', data }); addLayers(); }
}

function fitBoundsSafe(bounds, maxZoom, duration) {
  try { map.fitBounds(bounds, { padding: getMapPadding(), maxZoom, duration }); }
  catch { map.fitBounds(bounds, { padding: 16, maxZoom, duration }); }
}

function renderAiPreviewRoutes() {
  if (!map || !mapStyleReady) return;
  const features = [], placeById = mapById(state.trip.places);
  const pushLine = (pts, color, opacity) => {
    if (pts.length >= 2) features.push({ type: 'Feature', properties: { color, opacity }, geometry: { type: 'LineString', coordinates: pts.map((p) => [p.lng, p.lat]) } });
  };
  if (state.aiClusterReview?.length) {
    for (const c of state.aiClusterReview) {
      const pts = [...(c.targetGroupId ? getPlacesForGroup(c.targetGroupId) : []), ...c.placeIds.map((id) => placeById.get(id)).filter(Boolean)];
      pushLine(pts, c.color, !state.aiFocusedClusterId || state.aiFocusedClusterId === c.id ? 0.85 : 0.2);
    }
  } else if (state.aiOrderReview) {
    const group = state.trip.groups.find((g) => g.id === state.aiOrderReview.groupId);
    if (group) pushLine(state.aiOrderReview.orderedIds.map((id) => placeById.get(id)).filter(Boolean), group.color, 0.9);
  }
  const beforePins = map.getLayer('trip-pins-layer') ? 'trip-pins-layer' : undefined;
  setGeoJsonSource('ai-preview-routes', features, () => map.addLayer({
    id: 'ai-preview-routes-line', type: 'line', source: 'ai-preview-routes',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': ['get', 'color'], 'line-opacity': ['get', 'opacity'], 'line-width': 3.5, 'line-dasharray': [2, 2] },
  }, beforePins));
}

function parsePromptRadius() {
  const raw = el.aiPromptRadius.value.trim().replace(',', '.');
  if (raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function buildCirclePolygon(lat, lng, radiusKm, steps = 72) {
  const d = Math.min(radiusKm, 19900) / 6371.0088, lat1 = (lat * Math.PI) / 180, lng1 = (lng * Math.PI) / 180, ring = [];
  for (let i = 0; i <= steps; i++) {
    const brng = (2 * Math.PI * i) / steps;
    const lat2 = Math.asin(Math.max(-1, Math.min(1, Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(brng))));
    const lng2 = lng1 + Math.atan2(Math.sin(brng) * Math.sin(d) * Math.cos(lat1), Math.cos(d) - Math.sin(lat1) * Math.sin(lat2));
    ring.push([(lng2 * 180) / Math.PI, (lat2 * 180) / Math.PI]);
  }
  return { type: 'Feature', geometry: { type: 'Polygon', coordinates: [ring] }, properties: {} };
}

function updateExploreCircleLayer(ctx, radiusKm) {
  const features = ctx?.mode === 'nearby' && Number.isFinite(radiusKm) && radiusKm > 0
    ? [buildCirclePolygon(ctx.lat, ctx.lng, radiusKm)]
    : [];
  const beforePins = map && mapStyleReady && map.getLayer('trip-pins-layer') ? 'trip-pins-layer' : undefined;
  setGeoJsonSource('ai-explore-radius', features, () => {
    map.addLayer({ id: 'ai-explore-radius-fill', type: 'fill', source: 'ai-explore-radius', paint: { 'fill-color': '#4f46e5', 'fill-opacity': 0.1 } }, beforePins);
    map.addLayer({
      id: 'ai-explore-radius-line', type: 'line', source: 'ai-explore-radius',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#4f46e5', 'line-opacity': 0.75, 'line-width': 2, 'line-dasharray': [3, 2] },
    }, beforePins);
  });
}

function fitMapToExploreRadius(ctx, radiusKm) {
  if (!map || !ctx) return;
  if (!Number.isFinite(radiusKm) || radiusKm <= 0) return map.flyTo({ center: [ctx.lng, ctx.lat], zoom: Math.max(map.getZoom(), 13), duration: 400, padding: getMapPadding() });
  if (radiusKm > 8000) return map.flyTo({ center: [ctx.lng, ctx.lat], zoom: 1, duration: 450, padding: getMapPadding() });
  const bounds = new maplibregl.LngLatBounds();
  for (const pt of buildCirclePolygon(ctx.lat, ctx.lng, radiusKm, 36).geometry.coordinates[0]) bounds.extend(pt);
  fitBoundsSafe(bounds, 17, 420);
}

function scheduleExploreRadiusFit(delayMs = 220) {
  clearTimeout(radiusFitTimer);
  const run = () => {
    if (aiPromptContext?.mode !== 'nearby') return;
    const r = parsePromptRadius();
    if (r !== undefined) fitMapToExploreRadius(aiPromptContext, r);
  };
  if (delayMs > 0) radiusFitTimer = setTimeout(run, delayMs);
  else run();
}

function capMobileAiSheet() {
  if (!isMobile() || !aiPromptContext) return;
  const cap = Math.max(MIN_SHEET_H, Math.floor((el.workspace?.clientHeight || window.innerHeight) * 0.5));
  if ((el.sidebar?.offsetHeight || 0) > cap) applySheetHeight(cap, { persist: false });
}

function reverseGeocodeExploreAnchor(ctx) {
  const seq = ++anchorGeocodeSeq;
  ctx.areaLabel = '';
  reverseGeocode(ctx.lat, ctx.lng).then((area) => {
    if (seq === anchorGeocodeSeq && aiPromptContext === ctx && area) ctx.areaLabel = area;
  }).catch(() => {});
}

function setExploreAnchorCoords(lat, lng) {
  aiPromptContext.lat = +lat.toFixed(6);
  aiPromptContext.lng = +lng.toFixed(6);
  aiPromptContext.anchorName = '';
  aiPromptContext.targetGroupId = null;
  el.aiPromptTitle.textContent = 'Suggest nearby';
}

function moveExploreAnchor(lat, lng, { fit = false, geocode = true } = {}) {
  if (aiPromptContext?.mode !== 'nearby') return;
  setExploreAnchorCoords(lat, lng);
  renderAiExploreOverlay();
  if (geocode) reverseGeocodeExploreAnchor(aiPromptContext);
  if (fit) scheduleExploreRadiusFit(0);
}

function renderAiExploreOverlay() {
  if (aiPromptContext?.mode !== 'nearby' || !map) {
    if (aiAnchorMarker) { aiAnchorMarker.remove(); aiAnchorMarker = null; }
    return updateExploreCircleLayer(null, null);
  }
  if (!aiAnchorMarker) {
    const node = Object.assign(document.createElement('div'), { className: 'ai-anchor-pin', title: 'Drag to move search center' });
    aiAnchorMarker = new maplibregl.Marker({ element: node, anchor: 'center', draggable: true })
      .setLngLat([aiPromptContext.lng, aiPromptContext.lat])
      .addTo(map);
    aiAnchorMarker.getElement().style.zIndex = '20';
    aiAnchorMarker.on('drag', () => {
      if (aiPromptContext?.mode !== 'nearby') return;
      const ll = aiAnchorMarker.getLngLat();
      setExploreAnchorCoords(ll.lat, ll.lng);
      updateExploreCircleLayer(aiPromptContext, parsePromptRadius());
    });
    aiAnchorMarker.on('dragend', () => {
      if (aiPromptContext?.mode !== 'nearby') return;
      const ll = aiAnchorMarker.getLngLat();
      moveExploreAnchor(ll.lat, ll.lng, { fit: false, geocode: true });
    });
  } else {
    aiAnchorMarker.setLngLat([aiPromptContext.lng, aiPromptContext.lat]);
  }
  updateExploreCircleLayer(aiPromptContext, parsePromptRadius());
}

function renderMap() {
  if (!map) return;
  const reopenId = state.openPopupPlaceId;
  pinById.clear();
  const pinFeatures = [];
  const usedImages = new Set();

  const clusterPreview = new Map(), focusedGroups = new Set();
  for (const c of state.aiClusterReview || []) {
    const base = c.targetGroupId ? getPlacesForGroup(c.targetGroupId).length : 0;
    c.placeIds.forEach((pid, idx) => clusterPreview.set(pid, { clusterId: c.id, color: c.color, stopNum: base + idx + 1 }));
    if (state.aiFocusedClusterId === c.id && c.targetGroupId) focusedGroups.add(c.targetGroupId);
  }
  const orderPreview = new Map((state.aiOrderReview?.orderedIds || []).map((pid, idx) => [pid, idx + 1]));

  const { stopNumberById, todayGroupIds } = getGroupMeta();
  const visible = state.aiClusterReview?.length ? state.trip.places : getVisiblePlaces();
  const visibleIds = new Set(visible.map((p) => p.id));
  const homePlace = state.trip.places.find((p) => p.isHome);
  const mapPlaces = homePlace && !visibleIds.has(homePlace.id) ? [...visible, homePlace] : visible;

  for (const place of mapPlaces) {
    const preview = clusterPreview.get(place.id);
    const orderNum = orderPreview.get(place.id);
    const isHome = Boolean(place.isHome);
    const inView = visibleIds.has(place.id);
    const color = isHome ? '#0f172a' : preview ? preview.color : getGroupColor(state.trip.groups, place.groupId);
    const cat = getCategory(place.category);
    const icon = isHome ? '🏠' : cat.icon;
    const stopNum = inView ? (preview ? preview.stopNum : orderNum ?? stopNumberById.get(place.id)) : undefined;
    const group = state.trip.groups.find((g) => g.id === place.groupId);
    const isToday = !isHome && !preview && Boolean(place.groupId && todayGroupIds.has(place.groupId));
    const isDimmed = !isHome && Boolean(state.aiClusterReview?.length && state.aiFocusedClusterId && preview?.clusterId !== state.aiFocusedClusterId && !(place.groupId && focusedGroups.has(place.groupId)));
    const stats = getRatingStats(place);
    const starDisplay = stats.myScore !== null ? stats.myScore : Math.round(stats.avg || 0);
    const starsHtml = [1, 2, 3, 4, 5].map((n) => `<button type="button" class="rate-star-btn ${n <= starDisplay ? 'filled' : ''}" data-score="${n}" title="Rate ${n}/5" aria-label="Rate ${n} out of 5">★</button>`).join('');
    const subParts = [
      isHome ? 'Current home' : '',
      group ? `${stopNum ? `#${stopNum} · ` : ''}${group.name}` : 'Inbox',
      place.time || '',
      place.addedBy || '',
    ].filter(Boolean);

    const lngLat = [place.lng, place.lat];
    pinById.set(place.id, {
      lngLat,
      popupHtml: `
        <div class="popup-box" data-place-id="${esc(place.id)}">
          <div class="popup-title">${icon} ${esc(place.name)}</div>
          <div class="popup-sub">${esc(subParts.join(' · '))}</div>
          ${place.notes ? `<div class="popup-notes md-content">${renderMarkdown(place.notes)}</div>` : ''}
          <div class="popup-actions">
            <a class="mini-btn" href="${esc(buildGoogleMapsLink(place))}" target="_blank" rel="noopener noreferrer">↗ Maps</a>
            <button class="mini-btn popup-edit-btn" type="button">✎ Edit</button>
            <button class="mini-btn popup-vote-toggle" type="button" title="${esc(stats.tooltip)}">${stats.count ? `★ ${stats.formatted}` : '★ Vote'}</button>
            ${state.aiConfig ? `<button class="mini-btn ai-mini-btn popup-nearby-btn" type="button" title="Suggest nearby places using the connected model" aria-label="Suggest nearby">✨</button>` : ''}
          </div>
          <div class="popup-rating hidden">
            <button type="button" class="rate-zero-btn ${stats.myScore === 0 ? 'active' : ''}" data-score="0" title="Rate 0/5">0</button>
            ${starsHtml}
            <span class="popup-rating-avg">${stats.myScore !== null ? `Yours: ${stats.myScore}` : '0–5'}</span>
          </div>
        </div>`,
      onClick: () => {
        state.selectedPlaceId = place.id;
        highlightSelectedCard();
        if (preview && state.aiFocusedClusterId !== preview.clusterId) {
          state.aiFocusedClusterId = preview.clusterId;
          renderAiReview();
          renderAiPreviewRoutes();
        }
      },
    });

    if (mapStyleReady) {
      const img = ensurePinImage({
        color, icon, badge: stopNum ?? '',
        variant: isHome ? 'home' : isToday ? 'today' : 'normal',
        dashed: Boolean(preview || orderNum),
        badgeBg: isToday ? '#d97706' : '#0f172a',
        badgeBorder: isToday ? '#fffbeb' : '#ffffff',
      });
      usedImages.add(img);
      pinFeatures.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: lngLat },
        properties: { id: place.id, img, z: isHome ? 16 : isToday || preview || orderNum ? 10 : 1, opacity: isDimmed ? 0.32 : 1 },
      });
    }
  }

  const hasOlderBatches = Boolean(state.aiLatestBatchId && state.aiCandidates.some((c) => c.batchId && c.batchId !== state.aiLatestBatchId));
  for (const cand of state.aiCandidates) {
    const cat = getCategory(cand.category);
    const isOlder = Boolean(state.aiLatestBatchId && cand.batchId && cand.batchId !== state.aiLatestBatchId);
    const dist = cand.distanceKm != null ? (cand.distanceKm < 1 ? `${Math.round(cand.distanceKm * 1000)}m away` : `${cand.distanceKm.toFixed(1)} km away`) : '';
    const batchTag = hasOlderBatches ? (isOlder ? 'Earlier' : 'New') : 'Suggested';
    const sub = [batchTag, dist, cand.grounded ? 'Google Maps' : '', cand.groundedWeb ? 'Web' : ''].filter(Boolean).join(' · ');
    const unverifiedHint = cand.osmMatched
      ? ''
      : `<div class="popup-warn" title="${cand.grounded ? 'Place matched Google Maps, but pin coordinates were estimated by the model (not found in OpenStreetMap).' : 'Not matched in OpenStreetMap or Google Maps — coordinates and details were estimated by the model.'}">⚠ ${cand.grounded ? 'Approx. pin — check Maps' : 'Approx. location — verify on Maps'}</div>`;
    const lngLat = [cand.lng, cand.lat];
    pinById.set(cand.id, {
      lngLat,
      popupHtml: `
        <div class="popup-box" data-candidate-id="${esc(cand.id)}">
          <div class="popup-title">${cat.icon} ${esc(cand.name)}</div>
          <div class="popup-sub">${esc(sub)}</div>
          ${unverifiedHint}
          ${cand.notes ? `<div class="popup-notes md-content">${renderMarkdown(cand.notes)}</div>` : ''}
          ${renderReasoningDetailsHtml(cand.batchReasoning, cand.batchThoughts, 'popup-reasoning')}
          <div class="popup-actions">
            <button class="mini-btn accept-btn cand-accept-btn" type="button">✓ Accept</button>
            <a class="mini-btn" href="${esc(buildGoogleMapsLink(cand))}" target="_blank" rel="noopener noreferrer">↗ Maps</a>
            ${cand.webUrl ? `<a class="mini-btn" href="${esc(cand.webUrl)}" target="_blank" rel="noopener noreferrer">↗ Web</a>` : ''}
            <button class="mini-btn decline-btn cand-decline-btn" type="button">✕ Decline</button>
          </div>
        </div>`,
      onClick: null,
    });

    if (mapStyleReady) {
      const img = ensurePinImage({
        color: isOlder ? '#818cf8' : '#4f46e5',
        icon: cat.icon, badge: '✨',
        variant: isOlder ? 'cand-old' : 'cand',
        dashed: true,
        badgeBg: isOlder ? '#64748b' : '#4f46e5',
      });
      usedImages.add(img);
      pinFeatures.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: lngLat },
        properties: { id: cand.id, img, z: isOlder ? 14 : 15, opacity: isOlder ? 0.62 : 1 },
      });
    }
  }

  setGeoJsonSource('trip-pins', pinFeatures, () => map.addLayer({
    id: 'trip-pins-layer',
    type: 'symbol',
    source: 'trip-pins',
    layout: {
      'icon-image': ['get', 'img'],
      'icon-anchor': 'bottom',
      'icon-offset': [0, PIN_TIP_PAD_BOTTOM],
      'icon-allow-overlap': true,
      'icon-ignore-placement': true,
      'symbol-sort-key': ['get', 'z'],
    },
    paint: {
      'icon-opacity': ['get', 'opacity'],
    },
  }));

  updateCandidatesBanner();
  renderAiPreviewRoutes();
  renderAiExploreOverlay();
  activePinImages = usedImages;
  if (mapStyleReady && cachedPinImages.size > 80 && !pinPruneQueued) {
    pinPruneQueued = true;
    map.once('idle', () => {
      pinPruneQueued = false;
      if (!map || !mapStyleReady) return;
      for (const k of [...cachedPinImages]) {
        if (!activePinImages.has(k)) {
          if (map.hasImage(k)) map.removeImage(k);
          cachedPinImages.delete(k);
        }
      }
    });
  }
  if (reopenId && pinById.has(reopenId)) openPinPopup(reopenId);
  else closeOtherPopups();
}

function getMapPadding() {
  const h = el.mapStage?.clientHeight || window.innerHeight;
  const w = el.mapStage?.clientWidth || window.innerWidth;
  if (h < 140 || w < 140) return { top: 8, bottom: 8, left: 8, right: 8 };
  const mobile = isMobile();
  const top = mobile ? Math.min(56, Math.floor(h * 0.16)) : Math.min(64, Math.floor(h * 0.2));
  const maxBottom = Math.max(40, h - top - 80);
  const rawBottom = mobile && !state.sidebarCollapsed ? (el.sidebar?.offsetHeight || 0) + 34 : 52;
  const horiz = mobile ? Math.min(24, Math.floor(w * 0.06)) : Math.min(52, Math.floor(w * 0.15));
  return { top, bottom: Math.min(rawBottom, maxBottom), left: horiz, right: horiz };
}

function fitMapToPoints(points) {
  if (!map || !points?.length) return;
  if (points.length === 1) return map.flyTo({ center: [points[0].lng, points[0].lat], zoom: 15, duration: 550, padding: getMapPadding() });
  const bounds = new maplibregl.LngLatBounds();
  for (const p of points) bounds.extend([p.lng, p.lat]);
  fitBoundsSafe(bounds, 15, 500);
}

function fitMapToVisible() {
  if (!map) return;
  const visible = getVisiblePlaces();
  const home = !visible.length ? state.trip.places.find((p) => p.isHome) : null;
  visible.length ? fitMapToPoints(visible) : home ? fitMapToPoints([home]) : map.jumpTo({ center: [10, 20], zoom: 2 });
}

function focusPlaceOnMap(placeId) {
  const place = state.trip.places.find((p) => p.id === placeId);
  if (!place || !map) return;
  state.selectedPlaceId = placeId;
  highlightSelectedCard();
  map.flyTo({ center: [place.lng, place.lat], zoom: Math.max(map.getZoom(), 14), duration: 500, padding: getMapPadding() });
  clearTimeout(focusTimer);
  focusTimer = setTimeout(() => openPinPopup(placeId), 260);
}

// ---------- UI Rendering ----------

function setActivePanel(panel) {
  state.activePanel = panel === 'expenses' ? 'expenses' : 'plan';
  const exp = state.activePanel === 'expenses';
  if (exp && aiPromptContext) closeAiPrompt({ restoreSidebar: false });
  el.planView.classList.toggle('hidden', exp);
  el.expensesView.classList.toggle('hidden', !exp);
  el.tabPlan.classList.toggle('active', !exp);
  el.tabPlan.setAttribute('aria-selected', String(!exp));
  el.tabExpenses.classList.toggle('active', exp);
  el.tabExpenses.setAttribute('aria-selected', String(exp));
  if (state.sidebarCollapsed) setSidebarCollapsed(false);
}

function setSettingsMenuOpen(open) {
  el.settingsPopover.classList.toggle('hidden', !open);
  el.btnSettingsMenu.classList.toggle('open', open);
  el.btnSettingsMenu.setAttribute('aria-expanded', String(open));
}

function renderTopbar() {
  el.userNameLabel.textContent = state.userName;
  const fb = state.connection?.provider === 'firebase';
  const ai = Boolean(state.aiConfig);
  el.menuConnectedDot.classList.toggle('hidden', !fb && !ai);
  el.btnConnectDb.classList.toggle('connected-item', fb);
  el.connectDot.classList.toggle('hidden', !fb);
  el.connectIcon.classList.toggle('hidden', fb);
  el.connectLabel.textContent = fb ? state.connection.tripId : 'Connect';
  el.btnConnectDb.title = fb ? `Connected (${state.connection.config.projectId} / ${state.connection.tripId})` : 'Connect to a database';

  el.btnConnectAi.classList.toggle('connected-item', ai);
  el.aiDot.classList.toggle('hidden', !ai);
  el.aiIcon.classList.toggle('hidden', ai);
  el.aiLabel.textContent = ai ? (state.aiConfig.model || ({ openai: 'OpenAI', claude: 'Claude' }[state.aiConfig.provider] || 'Gemini')) : 'AI';
  el.btnConnectAi.title = ai ? `AI connected (${state.aiConfig.provider} · ${state.aiConfig.model || 'auto'})` : 'Connect your own LLM';

  el.btnAiExplore.classList.toggle('hidden', !ai);
  el.btnAiPlan.classList.toggle('hidden', !ai);
  if (ai) {
    const activeGroup = state.trip.groups.find((g) => g.id === activeGroupOrNull());
    const tip = activeGroup ? `Suggest visiting order for "${activeGroup.name}" using the connected model` : 'Suggest groups for Inbox places using the connected model';
    el.btnAiPlan.title = tip;
    el.btnAiPlan.setAttribute('aria-label', activeGroup ? `Order "${activeGroup.name}"` : 'Plan Inbox');
  }
}

function renderGroupTabs() {
  if (state.activeGroupFilter !== 'all' && state.activeGroupFilter !== 'unassigned' && !state.trip.groups.some((g) => g.id === state.activeGroupFilter)) {
    state.activeGroupFilter = 'all';
  }
  const tabs = [
    { id: 'all', label: 'All', count: state.trip.places.length, color: null, isToday: false },
    { id: 'unassigned', label: 'Inbox', count: state.trip.places.filter((p) => !p.groupId).length, color: '#64748b', isToday: false },
    ...getSortedGroups().map((g) => ({
      id: g.id, label: g.name, count: state.trip.places.filter((p) => p.groupId === g.id).length,
      color: g.color, isToday: isGroupForToday(g.name),
    })),
  ];

  el.groupTabs.innerHTML = tabs
    .map((t) => `<button class="group-tab ${state.activeGroupFilter === t.id ? 'active' : ''} ${t.isToday ? 'is-today' : ''}" data-group-filter="${esc(t.id)}" role="tab" aria-selected="${state.activeGroupFilter === t.id}">${t.color ? `<span class="group-dot" style="background:${esc(t.color)}"></span>` : ''}<span>${esc(t.label)}</span><span class="tab-count">${t.count}</span></button>`)
    .join('');

  const active = state.trip.groups.find((g) => g.id === state.activeGroupFilter);
  el.groupHeader.classList.toggle('hidden', !active);
  if (!active) return;
  el.groupHeader.classList.toggle('is-today', isGroupForToday(active.name));
  el.groupHeaderDot.style.background = active.color;
  if (document.activeElement !== el.groupNameInput) el.groupNameInput.value = active.name;
  const stops = getPlacesForGroup(active.id);
  el.btnAiOrderGroup.classList.toggle('hidden', !state.aiConfig || stops.length < 2);
  el.btnGroupMaps.classList.toggle('hidden', !stops.length);
  if (stops.length) {
    el.btnGroupMaps.href = buildGoogleMapsRouteLink(stops, 'walking');
    el.btnGroupMaps.title = `Open ${stops.length}-place route in Google Maps`;
  }
}

function renderCategoryBar() {
  const counts = new Map();
  for (const p of getPlacesForActiveGroup()) counts.set(p.category, (counts.get(p.category) || 0) + 1);
  const used = CATEGORIES.filter((c) => counts.get(c.id)).sort((a, b) => cmpAlpha(a.label, b.label));
  if (state.activeCategoryFilter !== 'all' && !used.some((c) => c.id === state.activeCategoryFilter)) state.activeCategoryFilter = 'all';

  el.categoryBar.classList.toggle('hidden', used.length <= 1);
  if (used.length <= 1) return;
  const chips = [{ id: 'all', label: 'All' }, ...used.map((c) => ({ id: c.id, label: `${c.icon} ${c.label}` }))];
  el.categoryBar.innerHTML = chips
    .map((c) => `<button class="cat-chip ${state.activeCategoryFilter === c.id ? 'active' : ''}" data-cat="${esc(c.id)}">${esc(c.label)}</button>`)
    .join('');
}

function pickDefaultBulkTarget() {
  const groups = getSortedGroups();
  const curGid = activeGroupOrNull();
  const otherGroup = groups.find((g) => g.id !== curGid);
  return otherGroup ? otherGroup.id : (state.activeGroupFilter === 'unassigned' ? '__new__' : '');
}

function clearBulkSelection(retarget = false) {
  state.selectedPlaceIds.clear();
  lastSelectedBulkId = null;
  if (retarget) state.bulkTargetGroupId = pickDefaultBulkTarget();
}

function setSelectMode(on) {
  state.selectMode = Boolean(on);
  clearBulkSelection(state.selectMode);
  syncPlanViewPanels();
  renderPlacesList();
  if (state.selectMode) el.bulkMovePills.querySelector('.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function getVisibleSelectedPlaces(visible = getVisiblePlaces()) {
  return visible.filter((p) => state.selectedPlaceIds.has(p.id));
}

function renderBulkBar(visible = getVisiblePlaces()) {
  if (!state.selectMode) return;
  const visibleIds = new Set(visible.map((p) => p.id));
  for (const id of [...state.selectedPlaceIds]) if (!visibleIds.has(id)) state.selectedPlaceIds.delete(id);
  if (lastSelectedBulkId && !visibleIds.has(lastSelectedBulkId)) lastSelectedBulkId = null;

  const groups = getSortedGroups();
  const validVals = new Set(['', '__new__', ...groups.map((g) => g.id)]);
  if (!validVals.has(state.bulkTargetGroupId)) state.bulkTargetGroupId = '';
  const targetVal = state.bulkTargetGroupId;
  const prevScroll = el.bulkMovePills.scrollLeft;

  const pills = [
    { id: '', label: 'Inbox', color: '#64748b', isToday: false },
    ...groups.map((g) => ({ id: g.id, label: g.name, color: g.color, isToday: isGroupForToday(g.name) })),
  ];
  el.bulkMovePills.innerHTML = [
    ...pills.map((g) => `<button type="button" class="group-tab ${targetVal === g.id ? 'active' : ''} ${g.isToday ? 'is-today' : ''}" data-bulk-group="${esc(g.id)}" role="radio" aria-checked="${targetVal === g.id}"><span class="group-dot" style="background:${esc(g.color)}"></span><span>${esc(g.label)}</span></button>`),
    `<button type="button" class="group-tab bulk-new-pill ${targetVal === '__new__' ? 'active' : ''}" data-bulk-group="__new__" role="radio" aria-checked="${targetVal === '__new__'}">+ New</button>`,
  ].join('');
  el.bulkMovePills.scrollLeft = prevScroll;

  const selected = getVisibleSelectedPlaces(visible);
  const targetGid = targetVal === '__new__' ? '__new__' : (targetVal || null);
  const canMove = selected.length > 0 && (targetGid === '__new__' || selected.some((p) => (p.groupId || null) !== targetGid));

  el.bulkCount.textContent = `${selected.length} selected`;
  el.btnBulkAll.textContent = visible.length > 0 && selected.length === visible.length ? 'Clear' : 'Select all';
  el.btnBulkAll.disabled = visible.length === 0;
  el.btnBulkMove.disabled = !canMove;
  el.btnBulkDelete.disabled = selected.length === 0;
}

function renderPlacesList() {
  const prevScroll = el.placesList.scrollTop;
  const visible = getVisiblePlaces();
  if (!visible.length) {
    el.placesList.innerHTML = state.searchFilter
      ? `<div class="empty-state"><strong>No saved matches for “${esc(state.searchFilter)}”</strong>Press <strong>+</strong> (or Enter) to search OpenStreetMap and add it.</div>`
      : '<div class="empty-state"><strong>No places yet</strong>Search, paste a Google Maps link, or drop a pin.</div>';
    renderBulkBar(visible);
    return;
  }

  const selecting = state.selectMode;
  const draggable = !selecting && state.activeGroupFilter !== 'all' && state.activeGroupFilter !== 'unassigned' && state.activeCategoryFilter === 'all' && !state.searchFilter && state.placeSort === 'default';
  const { stopNumberById, todayGroupIds } = getGroupMeta();
  const headerBar = selecting
    ? ''
    : `<div class="places-list-bar"><span class="places-list-count">${plural(visible.length, 'place')}</span><button class="mini-btn bulk-start-btn" type="button" title="Select places to move or delete">☑ Select</button></div>`;

  el.placesList.innerHTML = headerBar + visible.map((p) => {
    const color = getGroupColor(state.trip.groups, p.groupId);
    const cat = getCategory(p.category);
    const isToday = Boolean(p.groupId && todayGroupIds.has(p.groupId));
    const stopNum = stopNumberById.get(p.id);
    const stats = getRatingStats(p);
    const isHome = Boolean(p.isHome);
    const isChecked = selecting && state.selectedPlaceIds.has(p.id);
    const meta = [
      isHome ? '<span class="meta-pill home-pill">🏠 Home</span>' : '',
      p.time ? `<span class="meta-pill">${esc(p.time)}</span>` : '',
      stats.count ? `<span class="score-chip" title="${esc(stats.tooltip)}"><span class="star-icon">★</span> ${stats.formatted}</span>` : '',
    ].filter(Boolean).join('');

    return `<article class="place-card ${state.selectedPlaceId === p.id && !selecting ? 'selected' : ''} ${isChecked ? 'bulk-selected' : ''} ${isToday ? 'is-today' : ''}" style="border-left-color:${esc(color)}" data-place-id="${esc(p.id)}" draggable="${draggable}"${selecting ? ` role="checkbox" aria-checked="${isChecked}"` : ''}>
      <div class="place-card-top"><div class="place-title-group">
        ${selecting ? `<span class="select-check ${isChecked ? 'checked' : ''}" aria-hidden="true">${isChecked ? '✓' : ''}</span>` : ''}
        <span class="stop-badge" style="background:${esc(isHome ? '#0f172a' : color)}">${stopNum ? `<span>${stopNum}</span>` : ''}<span class="stop-badge-icon">${isHome ? '🏠' : cat.icon}</span></span>
        <div class="place-header-col">
          <div class="place-name">${esc(p.name)}</div>
          ${meta ? `<div class="place-meta">${meta}</div>` : ''}
          ${p.notes ? `<div class="place-notes">${renderMarkdownInline(p.notes)}</div>` : ''}
        </div>
      </div></div>
    </article>`;
  }).join('');
  el.placesList.scrollTop = prevScroll;
  renderBulkBar(visible);
}

const highlightSelectedCard = () =>
  el.placesList.querySelectorAll('.place-card').forEach((c) => c.classList.toggle('selected', c.dataset.placeId === state.selectedPlaceId));

function getExpenseRole(from, to) {
  const me = (state.userName || '').trim().toLowerCase();
  if (!me) return '';
  if (String(from || '').trim().toLowerCase() === me) return 'is-owe';
  if (String(to || '').trim().toLowerCase() === me) return 'is-owed';
  return '';
}

const getExpenseRelevance = (from, to) => ({ 'is-owe': 0, 'is-owed': 1 }[getExpenseRole(from, to)] ?? 2);

function renderExpenses() {
  const expenses = Array.isArray(state.trip.expenses) ? state.trip.expenses : [];
  const debts = summarizeExpenses(expenses);

  if (!debts.length) {
    el.expensesSummary.innerHTML = `<span class="summary-label">${expenses.length ? 'All settled' : 'No balances'}</span>`;
  } else {
    const sorted = [...debts].sort((a, b) =>
      (getExpenseRelevance(a.from, a.to) - getExpenseRelevance(b.from, b.to)) || cmpAlpha(a.from, b.from) || cmpAlpha(a.to, b.to)
    );
    el.expensesSummary.innerHTML = `<div class="summary-debts">${sorted.map((d) => {
      const currencies = d.amounts.map((a) => a.currency).join(',');
      const summary = d.amounts.map((a) => formatMoney(a.amount, a.currency)).join(', ');
      return `<div class="debt-row ${getExpenseRole(d.from, d.to)}">
        <span class="debt-who">${esc(d.from)}<span class="debt-verb">owes</span>${esc(d.to)}</span>
        <span class="debt-amounts">
          ${d.amounts.map((a) => `<span class="debt-amount-pill">${esc(formatMoney(a.amount, a.currency))}</span>`).join('')}
          <button class="debt-settle-btn" type="button" data-from="${esc(d.from)}" data-to="${esc(d.to)}" data-currencies="${esc(currencies)}" data-summary="${esc(summary)}" title="Settle all related expenses">Settle</button>
        </span>
      </div>`;
    }).join('')}</div>`;
  }

  if (!expenses.length) {
    el.expensesList.innerHTML = '<div class="empty-state"><strong>No expenses yet</strong>Click <strong>+ Add</strong> to track who owes whom.</div>';
    return;
  }

  const placeById = mapById(state.trip.places);
  const ordered = [...expenses].sort((a, b) => {
    if (Boolean(a.settled) !== Boolean(b.settled)) return a.settled ? 1 : -1;
    if (!a.settled && state.expenseSort === 'relevance') {
      const r = getExpenseRelevance(a.from, a.to) - getExpenseRelevance(b.from, b.to);
      if (r) return r;
    }
    return (b.createdAt || 0) - (a.createdAt || 0);
  });

  el.expensesList.innerHTML = ordered.map((exp) => {
    const linked = exp.placeId ? placeById.get(exp.placeId) : null;
    const roleCls = exp.settled ? '' : getExpenseRole(exp.from, exp.to);
    return `<article class="expense-card ${roleCls} ${exp.settled ? 'settled' : ''}" data-expense-id="${esc(exp.id)}">
      <div class="expense-card-top">
        <div class="expense-who-group">
          <button class="settle-btn" type="button" data-expense-id="${esc(exp.id)}" title="${exp.settled ? 'Mark unsettled' : 'Mark paid'}" aria-label="${exp.settled ? 'Mark unsettled' : 'Mark paid'}">✓</button>
          <span class="expense-who">${esc(exp.from)}<span class="debt-verb">owes</span>${esc(exp.to)}</span>
        </div>
        <span class="expense-amount">${esc(formatMoney(exp.amount, exp.currency))}</span>
      </div>
      ${linked || exp.note ? `<div class="expense-meta">${linked ? `<button class="expense-place-pill" type="button" data-place-id="${esc(linked.id)}" title="Show on map">${getCategory(linked.category).icon} ${esc(linked.name)}</button>` : ''}${exp.note ? `<span class="expense-note">${esc(exp.note)}</span>` : ''}</div>` : ''}
    </article>`;
  }).join('');
}

function syncPlanViewPanels() {
  const prompting = Boolean(aiPromptContext);
  const reviewing = !prompting && Boolean(state.aiClusterReview?.length || state.aiOrderReview);
  el.addPanel.classList.toggle('hidden', prompting);
  el.planFilters.classList.toggle('hidden', prompting || !state.filtersVisible);
  el.aiPromptPanel.classList.toggle('hidden', !prompting);
  el.aiReviewPanel.classList.toggle('hidden', !reviewing);
  el.placesList.classList.toggle('hidden', prompting || reviewing);
  el.bulkBar.classList.toggle('hidden', prompting || reviewing || !state.selectMode);
}

const PLACE_SORT_META = {
  default: { badge: '', tip: 'Sort places' },
  'rating-desc': { badge: '★↓', tip: 'Sorted: Highest rating' },
  'rating-asc': { badge: '★↑', tip: 'Sorted: Lowest rating' },
  'unrated-me': { badge: '☆↑', tip: 'Sorted: Unrated by me' },
};

function setSortMenuOpen(open) {
  el.sortPopover.classList.toggle('hidden', !open);
  el.btnSortPlaces.setAttribute('aria-expanded', String(open));
}

function renderFilterToggle() {
  const v = state.filtersVisible;
  syncPlanViewPanels();
  el.btnToggleFilters.classList.toggle('active', v);
  el.btnToggleFilters.setAttribute('aria-pressed', String(v));
  el.btnToggleFilters.title = v ? 'Hide filters' : 'Show filters';
  el.btnToggleFilters.setAttribute('aria-label', v ? 'Hide filters' : 'Show filters');
  el.filterActiveDot.classList.toggle('hidden', v || (state.activeGroupFilter === 'all' && state.activeCategoryFilter === 'all'));
  const sort = PLACE_SORT_META[state.placeSort] ? state.placeSort : 'default';
  const meta = PLACE_SORT_META[sort], sortActive = sort !== 'default';
  el.btnSortPlaces.classList.toggle('active', sortActive);
  el.btnSortPlaces.title = meta.tip;
  el.btnSortPlaces.setAttribute('aria-label', meta.tip);
  el.sortIconDefault.classList.toggle('hidden', sortActive);
  el.sortIconActive.classList.toggle('hidden', !sortActive);
  if (sortActive) el.sortIconActive.textContent = meta.badge;
  el.sortPopover.querySelectorAll('[data-sort]').forEach((btn) => {
    const active = btn.dataset.sort === sort;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-checked', String(active));
  });
}

function renderAiReview() {
  const placeById = mapById(state.trip.places);

  // Keep staged cluster review synced if places/groups changed remotely
  if (state.aiClusterReview) {
    const groupIds = new Set(state.trip.groups.map((g) => g.id));
    state.aiClusterReview = state.aiClusterReview
      .map((c) => ({
        ...c,
        targetGroupId: c.targetGroupId && groupIds.has(c.targetGroupId) ? c.targetGroupId : null,
        placeIds: c.placeIds.filter((id) => { const p = placeById.get(id); return p && !p.groupId; }),
      }))
      .filter((c) => c.placeIds.length > 0);
    if (!state.aiClusterReview.length) {
      state.aiClusterReview = null;
      state.aiFocusedClusterId = null;
    } else if (state.aiFocusedClusterId && !state.aiClusterReview.some((c) => c.id === state.aiFocusedClusterId)) {
      state.aiFocusedClusterId = null;
    }
  }

  if (state.aiOrderReview) {
    const g = state.trip.groups.find((x) => x.id === state.aiOrderReview.groupId);
    const valid = g ? getPlacesForGroup(g.id) : [];
    if (!g || valid.length < 2) {
      state.aiOrderReview = null;
    } else {
      const validIds = new Set(valid.map((p) => p.id));
      const kept = state.aiOrderReview.orderedIds.filter((id) => validIds.has(id));
      const seen = new Set(kept);
      for (const p of valid) if (!seen.has(p.id)) kept.push(p.id);
      state.aiOrderReview.orderedIds = kept;
    }
  }

  const reviewing = Boolean(state.aiClusterReview?.length || state.aiOrderReview);
  syncPlanViewPanels();
  if (!reviewing) { el.aiReviewPanel.innerHTML = ''; return; }

  if (state.aiClusterReview?.length) {
    const n = state.aiClusterReview.length;
    el.aiReviewPanel.innerHTML = `
      <div class="ai-review-head">
        <span class="ai-review-title">✨ ${plural(n, 'proposed group')}</span>
        <div class="ai-review-actions">
          <button type="button" class="mini-btn accept-btn" data-ai-action="accept-all-clusters">✓ Accept all</button>
          <button type="button" class="mini-btn" data-ai-action="discard-review">Discard</button>
        </div>
      </div>
      ${renderReasoningDetailsHtml(state.aiClusterMeta?.reasoning, state.aiClusterMeta?.thoughts)}
      ${state.aiClusterReview.map((c) => {
        const isExisting = Boolean(c.targetGroupId);
        const focused = state.aiFocusedClusterId === c.id;
        return `<div class="ai-cluster-card ${focused ? 'focused' : ''}" style="border-left-color:${esc(c.color)}" data-cluster-id="${esc(c.id)}">
          <div class="ai-cluster-top">
            <span class="group-dot" style="background:${esc(c.color)}"></span>
            ${isExisting
              ? `<span class="ai-cluster-name">${esc(c.name)}</span>`
              : `<input class="ai-cluster-name-input" type="text" value="${esc(c.name)}" data-cluster-name="${esc(c.id)}" aria-label="New group name" />`}
            <span class="ai-cluster-tag ${isExisting ? '' : 'is-new'}">${isExisting ? 'Existing' : 'New'}</span>
          </div>
          ${c.reason ? `<p class="ai-cluster-reason">${esc(c.reason)}</p>` : ''}
          <div class="ai-cluster-places">
            ${c.placeIds.map((pid, idx) => {
              const p = placeById.get(pid);
              return p ? `<button type="button" class="ai-cluster-place-btn" data-focus-place="${esc(pid)}"><span class="ai-cluster-idx">${idx + 1}.</span><span>${getCategory(p.category).icon} ${esc(p.name)}</span></button>` : '';
            }).join('')}
          </div>
          <div class="ai-cluster-btns">
            <button type="button" class="mini-btn decline-btn" data-decline-cluster="${esc(c.id)}">✕ Decline</button>
            <button type="button" class="mini-btn accept-btn" data-accept-cluster="${esc(c.id)}">✓ Accept</button>
          </div>
        </div>`;
      }).join('')}`;
    return;
  }

  const ord = state.aiOrderReview;
  const group = state.trip.groups.find((g) => g.id === ord.groupId);
  const hasTimes = Boolean(ord.suggestedTimes && Object.keys(ord.suggestedTimes).length);
  const applyTimes = ord.applyTimes !== false;
  el.aiReviewPanel.innerHTML = `
    <div class="ai-review-head">
      <span class="ai-review-title">✨ Proposed itinerary</span>
      <div class="ai-review-actions">
        <button type="button" class="mini-btn decline-btn" data-ai-action="discard-review">✕ Decline</button>
        <button type="button" class="mini-btn accept-btn" data-ai-action="accept-order">✓ Accept</button>
      </div>
    </div>
    ${renderReasoningDetailsHtml(ord.reasoning, ord.thoughts)}
    <div class="ai-cluster-card focused" style="border-left-color:${esc(group?.color || '#4f46e5')}">
      <div class="ai-cluster-top">
        <span class="group-dot" style="background:${esc(group?.color || '#4f46e5')}"></span>
        <span class="ai-cluster-name">${esc(group?.name || 'Group')}</span>
        <span class="ai-cluster-tag">${ord.orderedIds.length} stops</span>
      </div>
      ${ord.reason ? `<p class="ai-cluster-reason">${esc(ord.reason)}</p>` : ''}
      ${hasTimes ? `<label class="check-row"><input type="checkbox" data-ai-apply-times ${applyTimes ? 'checked' : ''} /><span>Apply suggested times</span></label>` : ''}
      <div class="ai-cluster-places">
        ${ord.orderedIds.map((pid, idx) => {
          const p = placeById.get(pid);
          if (!p) return '';
          const t = applyTimes ? (ord.suggestedTimes?.[pid] || p.time || '') : (p.time || '');
          return `<button type="button" class="ai-cluster-place-btn" data-focus-place="${esc(pid)}"><span class="ai-cluster-idx">#${idx + 1}</span><span class="ai-cluster-place-name">${getCategory(p.category).icon} ${esc(p.name)}</span>${t ? `<span class="meta-pill ai-time-pill">${esc(t)}</span>` : ''}</button>`;
        }).join('')}
      </div>
    </div>`;
}

function renderAll() {
  renderTopbar();
  renderGroupTabs();
  renderCategoryBar();
  renderFilterToggle();
  renderAiReview();
  renderPlacesList();
  renderExpenses();
  renderMap();
}

// ---------- Mutations & Modals ----------

function toggleHomePlace(placeId) {
  if (!state.adapter) { showToast('Still connecting — try again in a moment'); return null; }
  const cur = state.trip.places.find((p) => p.id === placeId);
  if (!cur) return null;
  const next = !cur.isHome;
  commitTrip((t) => { for (const p of t.places) p.isHome = p.id === placeId ? next : false; });
  showToast(next ? `Set "${cur.name}" as current home` : 'Cleared current home');
  return next;
}

function syncHomeToggleBtn(isHome) {
  el.btnToggleHome.textContent = isHome ? '🏠 Unset home' : '🏠 Set home';
  el.btnToggleHome.classList.toggle('home-active', isHome);
  el.btnToggleHome.title = isHome ? 'Remove current home status' : 'Always display this place on the map as current home';
}

function setRating(placeId, score) {
  const clamped = clamp(score, 0, 5);
  commitTrip((t) => {
    const p = t.places.find((x) => x.id === placeId);
    if (!p) return;
    p.ratings = p.ratings && typeof p.ratings === 'object' ? p.ratings : {};
    if (p.ratings[state.userName] === clamped) delete p.ratings[state.userName];
    else p.ratings[state.userName] = clamped;
  });
}

function reorderPlaceBefore(groupId, draggedId, targetId) {
  commitTrip((t) => {
    const stops = t.places.filter((p) => p.groupId === groupId).sort((a, b) => a.order - b.order);
    const from = stops.findIndex((p) => p.id === draggedId), to = stops.findIndex((p) => p.id === targetId);
    if (from < 0 || to < 0) return;
    stops.splice(to, 0, stops.splice(from, 1)[0]);
    stops.forEach((p, i) => { p.order = i; });
  });
}

function settlePairExpenses(a, b, currencies, summary = '') {
  const ak = normPerson(a), bk = normPerson(b);
  const curSet = new Set(currencies.map(normalizeCurrency));
  const matches = (state.trip.expenses || []).filter((e) => {
    if (e.settled) return false;
    const fk = normPerson(e.from), tk = normPerson(e.to);
    return ((fk === ak && tk === bk) || (fk === bk && tk === ak)) && curSet.has(normalizeCurrency(e.currency));
  });
  if (!matches.length) return;
  const n = matches.length;
  if (!window.confirm(`Settle "${a} owes ${b}${summary ? ` (${summary})` : ''}"?\nThis will mark ${plural(n, 'individual expense')} as paid.`)) return;
  const ids = new Set(matches.map((e) => e.id));
  commitTrip((t) => { for (const e of t.expenses || []) if (ids.has(e.id)) e.settled = true; });
  showToast(`Settled ${plural(n, 'expense')}`);
}

function getKnownPeople() {
  const byKey = new Map();
  const add = (raw, allowUser = false) => {
    const clean = String(raw || '').trim();
    if (!clean || (!allowUser && clean === 'User')) return;
    const k = clean.toLowerCase();
    const prev = byKey.get(k);
    if (!prev || (prev === k && clean !== k)) byKey.set(k, clean);
  };
  add(state.userName);
  for (const p of state.trip.places || []) {
    add(p.addedBy);
    if (p.ratings) for (const u of Object.keys(p.ratings)) add(u);
  }
  for (const e of state.trip.expenses || []) { add(e.from, true); add(e.to, true); }
  return [...byKey.values()].sort(cmpAlpha);
}

function openExpenseModal(exp = {}) {
  const isEdit = Boolean(exp.id);
  el.expenseModalTitle.textContent = isEdit ? 'Edit expense' : 'Add expense';
  el.expenseId.value = exp.id || '';
  el.expenseFrom.value = exp.from || '';
  el.expenseTo.value = exp.to || (!isEdit && state.userName !== 'User' ? state.userName : '');
  el.expenseAmount.value = Number.isFinite(+exp.amount) ? +exp.amount : '';

  const cur = normalizeCurrency(exp.currency || getDefaultCurrency(state.trip.expenses, 'EUR'));
  const isCommon = COMMON_CURRENCIES.some((c) => c.code === cur);
  el.expenseCurrency.value = isCommon ? cur : 'OTHER';
  el.expenseCurrencyCustom.value = isCommon ? '' : cur;
  el.expenseCurrencyCustomWrap.classList.toggle('hidden', isCommon);
  el.expenseNote.value = exp.note || '';
  setErr(el.expenseError);

  const people = getKnownPeople();
  el.expensePeopleChips.classList.toggle('hidden', !people.length);
  el.expensePeopleChips.innerHTML = people.map((n) => `<button class="person-chip" type="button" data-person="${esc(n)}">${esc(n)}</button>`).join('');

  const groupRank = (g) => {
    const d = getGroupDayDelta(g.name);
    return d !== null && d <= 0 ? [0, -d] : d !== null ? [1, d] : [2, 0];
  };
  const orderedGroups = [...state.trip.groups].sort((a, b) => {
    const [ba, da] = groupRank(a), [bb, db] = groupRank(b);
    return (ba - bb) || (da - db) || cmpAlpha(a.name, b.name);
  });
  const opt = (p) => `<option value="${esc(p.id)}">${getCategory(p.category).icon} ${esc(p.name)}</option>`;
  const sections = ['<option value="">None</option>'];
  for (const g of orderedGroups) {
    const gp = getPlacesForGroup(g.id);
    if (gp.length) sections.push(`<optgroup label="${esc(g.name)}">${gp.map(opt).join('')}</optgroup>`);
  }
  const inbox = state.trip.places.filter((p) => !p.groupId).sort((a, b) => cmpAlpha(a.name, b.name));
  if (inbox.length) sections.push(`<optgroup label="Inbox">${inbox.map(opt).join('')}</optgroup>`);

  el.expensePlace.innerHTML = sections.join('');
  el.expensePlace.value = exp.placeId || '';
  el.btnDeleteExpense.classList.toggle('hidden', !isEdit);
  el.expenseModal.classList.remove('hidden');
  activePersonInput = el.expenseFrom;
  el.expenseFrom.focus();
}

function openPlaceModal(p = {}) {
  placeModalToken++;
  const isEdit = Boolean(p.id);
  el.placeModalTitle.textContent = isEdit ? 'Edit place' : 'Add place';
  el.placeId.value = p.id || '';
  el.placeName.value = p.name || '';
  el.placeTime.value = p.time || '';
  el.placeLat.value = Number.isFinite(+p.lat) ? +p.lat : '';
  el.placeLng.value = Number.isFinite(+p.lng) ? +p.lng : '';
  el.placeUrl.value = p.sourceUrl || '';
  el.placeNotes.value = p.notes || '';
  el.placeGroup.innerHTML = ['<option value="">Inbox</option>', ...getSortedGroups().map((g) => `<option value="${esc(g.id)}">${esc(g.name)}</option>`)].join('');
  el.placeGroup.value = p.groupId || '';
  el.placeCategory.innerHTML = [...CATEGORIES].sort((a, b) => cmpAlpha(a.label, b.label)).map((c) => `<option value="${esc(c.id)}">${c.icon} ${esc(c.label)}</option>`).join('');
  el.placeCategory.value = p.category || 'sight';
  el.btnDeletePlace.classList.toggle('hidden', !isEdit);
  el.btnToggleHome.classList.toggle('hidden', !isEdit);
  if (isEdit) syncHomeToggleBtn(Boolean(p.isHome));
  el.placeModal.classList.remove('hidden');
  el.placeName.focus();
}

const closeModal = (m) => m.classList.add('hidden');

function openUserModal(onboarding = false) {
  userModalOnboarding = onboarding;
  el.userModalTitle.textContent = onboarding ? 'What’s your name?' : 'Display name';
  el.btnUserCancel.textContent = onboarding ? 'Skip' : 'Cancel';
  el.btnUserSave.textContent = onboarding ? 'Continue' : 'Save';
  el.userNameInput.value = onboarding ? '' : state.userName;
  el.userModal.classList.remove('hidden');
  el.userNameInput.focus();
  if (!onboarding) el.userNameInput.select();
}

function dismissUserModal() {
  const key = getTripUserKey(state.connection);
  if (userModalOnboarding && !hasSavedUserName(key)) {
    state.userName = saveUserName('User', key);
    renderTopbar();
  }
  closeModal(el.userModal);
}

// ---------- Smart Add (Google Maps URL + OSM Search) ----------

function hideSearchResults() {
  el.searchResults.classList.add('hidden');
  el.searchResults.innerHTML = '';
  lastSearchResults = [];
}

function clearSearchInput() {
  clearTimeout(searchTimer);
  searchSeq++;
  el.smartInput.value = '';
  el.btnClearSearch.classList.add('hidden');
  state.searchFilter = '';
  hideSearchResults();
  showSmartFeedback('');
  renderPlacesList();
  renderMap();
}

function renderSearchResults(results) {
  if (!results?.length) return hideSearchResults();
  lastSearchResults = results;
  el.searchResults.innerHTML = [
    '<div class="search-dropdown-header">Add from OpenStreetMap</div>',
    ...results.map((r, i) => `<button class="search-item" type="button" data-idx="${i}"><span class="search-item-title">${esc(r.name)}</span><span class="search-item-sub">${esc(r.subtitle || `${r.lat.toFixed(4)}, ${r.lng.toFixed(4)}`)}</span></button>`),
  ].join('');
  el.searchResults.classList.remove('hidden');
}

async function handleSmartAdd() {
  const val = el.smartInput.value.trim();
  if (!val) return;
  clearTimeout(searchTimer);
  const seq = ++searchSeq;
  showSmartFeedback('');
  hideSearchResults();

  if (isUrlOrCoords(val)) {
    const parsed = parseGoogleMapsInput(val);
    if (parsed.ok) {
      clearSearchInput();
      openPlaceModal({ name: parsed.name || '', lat: +parsed.lat.toFixed(6), lng: +parsed.lng.toFixed(6), sourceUrl: parsed.sourceUrl || '', groupId: activeGroupOrNull() });
      if (map) map.flyTo({ center: [parsed.lng, parsed.lat], zoom: 15, duration: 500, padding: getMapPadding() });
      if (!parsed.name) prefillPlaceName(parsed.lat, parsed.lng);
      return;
    }
    if (parsed.extractedQuery) {
      showSmartFeedback(parsed.reason, false);
      const results = await searchOsmPlaces(parsed.extractedQuery, getMapBias());
      if (seq !== searchSeq) return;
      return results.length ? renderSearchResults(results) : showSmartFeedback(`No OpenStreetMap matches for "${parsed.extractedQuery}".`, true);
    }
    return showSmartFeedback(parsed.reason, !parsed.isShortLink);
  }

  const results = await searchOsmPlaces(val, getMapBias());
  if (seq !== searchSeq) return;
  results.length ? renderSearchResults(results) : showSmartFeedback(`No OpenStreetMap matches for "${val}".`, true);
}

// ---------- Database Connection & Sharing ----------

function openDbModal() {
  setErr(el.fbError);
  el.shareLinkBox.classList.add('hidden');
  el.clearDbForm.classList.add('hidden');
  const fb = state.connection?.provider === 'firebase';
  el.dbModalTitle.textContent = fb ? 'Database' : 'Connect Database';
  el.dbConnectedView.classList.toggle('hidden', !fb);
  el.dbConnectView.classList.toggle('hidden', fb);
  if (fb) {
    const { tripId, config, encryptionKey } = state.connection;
    const meta = [tripId, config?.projectId, encryptionKey ? '🔒 Encrypted' : ''].filter(Boolean).join(' · ');
    el.connectedMeta.textContent = `(${meta})`;
    el.clearDbTarget.textContent = tripId;
    el.clearDbInput.value = '';
    el.clearDbInput.placeholder = tripId;
    el.btnConfirmClearDb.disabled = true;
    el.inviteLinkInput.value = buildInviteUrl(state.connection);
  }
  el.dbModal.classList.remove('hidden');
}

function handleExpiredSession(adapter) {
  if (state.adapter !== adapter) return;
  connectLocal().then(() => showToast('This link is expired.', 4200));
}

async function connectLocal() {
  const seq = ++connectSeq;
  const prev = state.adapter;
  state.adapter = null;
  if (prev) { try { await prev.disconnect(); } catch {} }
  if (seq !== connectSeq) return;
  pendingCommits = 0;
  latestRemoteTrip = null;
  closeModal(el.dbModal);
  resetTripViewState();
  state.connection = null;
  state.userName = getSavedUserName('local');
  saveConnection(null);
  const next = new LocalStorageAdapter();
  state.adapter = next;
  await next.connect((trip) => {
    if (state.adapter !== next) return;
    latestRemoteTrip = trip;
    if (pendingCommits === 0) { state.trip = trip; renderAll(); }
  });
  if (state.adapter === next) fitMapToVisible();
}

async function connectFirebase(config, tripId, encryptionKey = '', { allowCreate = true } = {}) {
  const cleanId = normalizeTripId(tripId);
  const cleanKey = String(encryptionKey || '').trim();
  const next = new FirebaseAdapter(config, cleanId, cleanKey);
  let initialTrip = null;
  await next.connect(
    (trip) => {
      if (state.adapter !== next) { initialTrip = trip; return; }
      latestRemoteTrip = trip;
      if (pendingCommits === 0) { state.trip = trip; renderAll(); }
    },
    (err) => {
      if (state.adapter !== next) return;
      if (isExpiredLinkErr(err)) return handleExpiredSession(next);
      showToast(`Live sync error: ${err?.message || 'connection lost'}`, 4500);
    },
    { allowCreate }
  );
  const seq = ++connectSeq;
  const prev = state.adapter;
  state.adapter = null;
  if (prev) { try { await prev.disconnect(); } catch {} }
  if (seq !== connectSeq) { try { await next.disconnect(); } catch {} return; }
  pendingCommits = 0;
  resetTripViewState();
  state.adapter = next;
  state.connection = { provider: 'firebase', tripId: cleanId, config, ...(cleanKey ? { encryptionKey: cleanKey } : {}) };
  const key = getTripUserKey(state.connection);
  state.userName = getSavedUserName(key);
  saveConnection(state.connection);
  if (initialTrip) { latestRemoteTrip = initialTrip; state.trip = initialTrip; }
  renderAll();
  fitMapToVisible();
  if (!hasSavedUserName(key)) { closeModal(el.dbModal); openUserModal(true); }
}

function downloadFile(filename, content, mime = 'application/json') {
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  Object.assign(document.createElement('a'), { href: url, download: filename }).click();
  URL.revokeObjectURL(url);
}

// ---------- AI Connection & Workflows ----------

const GEMINI_MAPS_TIP = 'Grounds nearby suggestions in real Google Maps places and verified links. May use separate Gemini Maps grounding quota/billing and slightly increase latency.';
const GEMINI_SEARCH_TIP = 'Searches the live web (e.g. Klook, GetYourGuide, Viator, Atlas Obscura, Time Out, Tabelog) for activities and reviews. May use separate Gemini Search quota/billing and some older models cannot combine Search + Maps.';
const CLAUDE_SEARCH_TIP = 'Uses Claude Web Search to scout live activities (e.g. Klook, GetYourGuide, Viator, Atlas Obscura, Time Out, Tabelog). Requires Web Search enabled in Anthropic Console and incurs per-search API fees.';

const clearAiReview = () => { state.aiClusterReview = state.aiClusterMeta = state.aiFocusedClusterId = state.aiOrderReview = null; };

function syncAiSearchCopy(provider, labelEl, tipEl, mapsTipEl) {
  const isClaude = provider === 'claude';
  labelEl.textContent = isClaude ? 'Use Web Search' : 'Use Google Search';
  tipEl.title = isClaude ? CLAUDE_SEARCH_TIP : GEMINI_SEARCH_TIP;
  if (mapsTipEl) mapsTipEl.title = GEMINI_MAPS_TIP;
}

function syncAiProviderFields() {
  const provider = el.aiProvider.value;
  const isGemini = provider === 'gemini', isClaude = provider === 'claude', isOpenAi = provider === 'openai';
  el.aiBaseUrlField.classList.toggle('hidden', !isOpenAi);
  el.aiBaseUrl.required = isOpenAi;
  el.aiMapsGroundingWrap.classList.toggle('hidden', isOpenAi);
  el.aiMapsRow.classList.toggle('hidden', !isGemini);
  syncAiSearchCopy(provider, el.aiSearchLabel, el.aiSearchTip, el.aiMapsTip);
  el.aiGuideGemini.classList.toggle('hidden', !isGemini);
  el.aiGuideClaude.classList.toggle('hidden', !isClaude);
  el.aiGuideOpenai.classList.toggle('hidden', !isOpenAi);
  el.aiApiKey.placeholder = isClaude ? 'sk-ant-...' : isOpenAi ? 'sk-or-...' : 'AIza...';
  if (isOpenAi && !el.aiBaseUrl.value.trim()) el.aiBaseUrl.value = 'https://openrouter.ai/api/v1';
}

function updateAiConnectedMeta() {
  const cfg = state.aiConfig;
  if (!cfg) return;
  const label = cfg.provider === 'claude' ? 'Claude' : cfg.provider === 'openai' ? (cfg.baseUrl || 'OpenAI-compatible') : 'Gemini';
  el.aiConnectedMeta.textContent = `(${label} · ${cfg.model || 'auto'})`;
}

function syncSelectedModelStatus(model, statuses = {}) {
  const st = statuses?.[model];
  setErr(el.aiModelError, st?.ok === false ? (st.error || 'This model is unavailable.') : '');
}

function getAiModelsCache(cfg = state.aiConfig) {
  if (!cfg) return null;
  const key = aiCacheKey(cfg);
  if (aiModelsCache?.key !== key) aiModelsCache = getSavedModelsCache(cfg);
  return aiModelsCache?.key === key ? aiModelsCache : null;
}

function setModelsCache(cache) {
  aiModelsCache = cache;
  saveModelsCache(cache);
}

function syncTestModelsBtn(models = [], statuses = {}) {
  const { targets, singleOnly, isRetest } = state.aiConfig
    ? getTestTargets(state.aiConfig, models, statuses)
    : { targets: [], singleOnly: false, isRetest: false };
  el.btnTestAiModels.disabled = !targets.length;
  el.btnTestAiModels.textContent = isRetest ? 'Re-test' : 'Test';
  el.aiTestTip.title = singleOnly
    ? 'Tests the selected model with a 1-output-token ping (may incur costs). Results are saved locally and you can re-test anytime.'
    : 'Tests each model that passed the free pre-check with a 1-output-token ping (may incur costs). Results are saved locally and you can re-test anytime.';
}

function renderAiModelOptions(models, current, statuses = {}) {
  const merged = models.includes(current) ? models : [current, ...models].filter(Boolean);
  const sorted = sortModelsByStatus(merged, statuses);
  el.aiModelSelect.innerHTML = sorted.map((m) => {
    const st = statuses[m];
    const prefix = st?.ok === false ? '⚠️ ' : st?.tested && st?.ok ? '✓ ' : '';
    return `<option value="${esc(m)}">${esc(prefix + m)}</option>`;
  }).join('');
  el.aiModelSelect.value = current;
  syncSelectedModelStatus(current, statuses);
  syncTestModelsBtn(sorted, statuses);
}

async function loadAiModelsForModal(cfg) {
  const cached = getAiModelsCache(cfg);
  if (cached) return renderAiModelOptions(cached.models, cfg.model, cached.statuses);
  const key = aiCacheKey(cfg);
  aiConnectAbort?.abort();
  const ctrl = new AbortController();
  aiConnectAbort = ctrl;
  el.aiModelSelect.innerHTML = `<option value="${esc(cfg.model)}">${esc(cfg.model)} (checking…)</option>`;
  el.aiModelSelect.disabled = true;
  el.btnTestAiModels.disabled = true;
  el.btnTestAiModels.textContent = 'Test';
  try {
    const { models, statuses } = await fetchAvailableModels(cfg, { signal: ctrl.signal });
    if (ctrl.signal.aborted) return;
    for (const [k, errMsg] of runtimeModelErrors) {
      if (k.startsWith(`${key}|`)) statuses[k.slice(key.length + 1)] = { ok: false, tested: true, precheckFailed: false, error: errMsg };
    }
    const sorted = sortModelsByStatus(models, statuses);
    setModelsCache({ key, models: sorted, statuses });
    if (state.aiConfig && aiCacheKey(state.aiConfig) === key) renderAiModelOptions(sorted, state.aiConfig.model, statuses);
  } catch (err) {
    if (err?.name === 'AbortError' || ctrl.signal.aborted || !state.aiConfig || aiCacheKey(state.aiConfig) !== key) return;
    renderAiModelOptions([cfg.model], cfg.model, {});
    setErr(el.aiModelError, err?.message || 'Could not load available models.');
  } finally {
    if (aiConnectAbort === ctrl) aiConnectAbort = null;
    el.aiModelSelect.disabled = false;
  }
}

function openAiModal() {
  setErr(el.aiError);
  setErr(el.aiModelError);
  const cfg = state.aiConfig, connected = Boolean(cfg);
  el.aiModalTitle.textContent = connected ? 'AI' : 'Connect AI';
  el.aiConnectedView.classList.toggle('hidden', !connected);
  el.aiConnectView.classList.toggle('hidden', connected);
  if (connected) {
    updateAiConnectedMeta();
    const isGemini = cfg.provider === 'gemini', showSearch = isGemini || cfg.provider === 'claude';
    el.aiConnectedGroundingWrap.classList.toggle('hidden', !showSearch);
    el.aiConnectedMapsRow.classList.toggle('hidden', !isGemini);
    if (showSearch) {
      el.aiConnectedGrounding.checked = cfg.mapsGrounding !== false;
      el.aiConnectedSearch.checked = Boolean(cfg.searchGrounding);
      syncAiSearchCopy(cfg.provider, el.aiConnectedSearchLabel, el.aiConnectedSearchTip, el.aiConnectedMapsTip);
    }
    loadAiModelsForModal(cfg);
  } else {
    syncAiProviderFields();
  }
  el.aiModal.classList.remove('hidden');
}

function closeAiModal() {
  aiConnectAbort?.abort();
  aiConnectAbort = null;
  aiTestAbort?.abort();
  aiTestAbort = null;
  closeModal(el.aiModal);
}

function cancelAiPromptReq() {
  clearTimeout(radiusFitTimer);
  aiReqSeq++;
  aiPromptAbort?.abort();
  aiPromptAbort = null;
}

function closeAiPrompt({ restoreSidebar = true } = {}) {
  cancelAiPromptReq();
  const wasCollapsed = aiPromptPrevCollapsed;
  aiPromptPrevCollapsed = null;
  aiPromptContext = null;
  el.btnAiPromptGo.disabled = false;
  el.btnAiPromptGo.textContent = '✨ Suggest';
  renderAiExploreOverlay();
  syncPlanViewPanels();
  if (isMobile()) {
    if (Number.isFinite(state.sheetHeight)) applySheetHeight(state.sheetHeight, { persist: false });
    else el.workspace?.style.removeProperty('--sheet-h');
  }
  if (restoreSidebar && wasCollapsed) setSidebarCollapsed(true);
}

const getActiveChips = (container) => [...container.querySelectorAll('.opt-chip.active')].map((b) => b.dataset.opt).filter(Boolean);

function showAiPrompt(ctx, { title, desc, label, placeholder, btnText }) {
  cancelAiPromptReq();
  if (state.selectMode) setSelectMode(false);
  if (state.dropPinMode) setDropPinMode(false);
  if (state.aiExploreMode) setAiExploreMode(false);
  const wasCollapsed = state.sidebarCollapsed;
  if (!aiPromptContext) aiPromptPrevCollapsed = wasCollapsed;
  aiPromptContext = ctx;
  el.aiPromptTitle.textContent = title;
  el.aiPromptDesc.textContent = desc;
  el.aiPromptLabel.textContent = label;
  el.aiPromptInput.value = '';
  el.aiPromptInput.placeholder = placeholder;
  const mode = ctx.mode;
  el.aiOptNearby.classList.toggle('hidden', mode !== 'nearby');
  el.aiOptCluster.classList.toggle('hidden', mode !== 'cluster');
  el.aiOptOrder.classList.toggle('hidden', mode !== 'order');
  el.aiOptDiverse.checked = state.aiDiverse;
  el.aiOptSparseRow.classList.toggle('hidden', mode !== 'nearby');
  el.aiOptSparse.checked = state.aiSparse;
  el.aiPromptForm.querySelectorAll('.opt-chip.active').forEach((b) => b.classList.remove('active'));
  if (mode === 'nearby') {
    el.aiPromptRadius.value = state.aiRadiusKm == null ? '' : String(state.aiRadiusKm);
    el.aiPromptCount.value = String(state.aiSuggestCount);
    const webOn = Boolean(state.aiConfig && (state.aiConfig.provider === 'gemini' || state.aiConfig.provider === 'claude') && state.aiConfig.searchGrounding);
    el.aiNearbySitesField.classList.toggle('hidden', !webOn);
    if (webOn) el.aiNearbySites.value = state.aiScoutSites;
    if (!el.aiNearbyCats.childElementCount) {
      el.aiNearbyCats.innerHTML = [...CATEGORIES].sort((a, b) => cmpAlpha(a.label, b.label))
        .map((c) => `<button type="button" class="opt-chip" data-opt="${esc(c.id)}">${c.icon} ${esc(c.label)}</button>`).join('');
    }
  } else if (mode === 'cluster') {
    el.aiClusterCount.value = '';
    el.aiClusterReuseRow.classList.toggle('hidden', !state.trip.groups.length);
    el.aiClusterReuse.checked = true;
  } else if (mode === 'order') {
    el.aiOrderStart.value = '';
    el.aiOrderEnd.value = '';
    el.aiOrderKeepTimes.checked = true;
  }
  setErr(el.aiPromptError);
  el.btnAiPromptGo.disabled = false;
  el.btnAiPromptGo.textContent = `✨ ${btnText}`;
  setActivePanel('plan');
  capMobileAiSheet();
  syncPlanViewPanels();
  el.aiPromptScroll.scrollTop = 0;
  renderAiExploreOverlay();
  const fitNow = () => {
    if (aiPromptContext !== ctx) return;
    if (mode === 'nearby') fitMapToExploreRadius(ctx, parsePromptRadius());
    else if (mode === 'cluster') fitMapToPoints(state.trip.places.filter((p) => !p.groupId));
    else if (mode === 'order') fitMapToPoints(getPlacesForGroup(ctx.groupId));
  };
  if (wasCollapsed) radiusFitTimer = setTimeout(fitNow, 280);
  else fitNow();
  if (!isMobile()) el.aiPromptInput.focus();
}

function openClusterPrompt() {
  if (!state.aiConfig) return openAiModal();
  const n = state.trip.places.filter((p) => !p.groupId).length;
  if (!n) return showToast('No places in Inbox to plan');
  showAiPrompt({ mode: 'cluster' }, { title: `Planning (${n})`, desc: 'Ask the connected model to suggest groups for places from your inbox.', label: 'Preferences', placeholder: 'e.g. Relaxed days by area, keeping indoor spots together…', btnText: 'Plan' });
}

function openOrderGroupPrompt(groupId) {
  if (!state.aiConfig) return openAiModal();
  const group = state.trip.groups.find((g) => g.id === groupId);
  if (!group || getPlacesForGroup(group.id).length < 2) return showToast('Need at least 2 places in this group');
  showAiPrompt({ mode: 'order', groupId }, { title: `Order "${group.name}"`, desc: 'Ask the connected model to suggest a visiting order for this group.', label: 'Preferences', placeholder: 'e.g. Beat crowds at shrines early and end near dinner…', btnText: 'Order' });
}

function openNearbyPrompt({ lat, lng, anchorName = '', targetGroupId = null }) {
  if (!state.aiConfig) return openAiModal();
  const ctx = { mode: 'nearby', lat: +lat.toFixed(6), lng: +lng.toFixed(6), anchorName, areaLabel: '', targetGroupId };
  showAiPrompt(ctx, { title: anchorName ? `Near ${anchorName}` : 'Suggest nearby', desc: 'Ask the connected model to suggest new activities nearby.', label: 'What are you looking for?', placeholder: 'e.g. Cozy late-night ramen spots away from tourist crowds…', btnText: 'Suggest' });
  reverseGeocodeExploreAnchor(ctx);
}

function commitClusters(clusters, toastMsg) {
  const prepared = clusters.map((c) => ({ ...c, newGroupId: uid('group') }));
  commitTrip((t) => {
    for (const c of prepared) {
      let gid = c.targetGroupId && t.groups.some((g) => g.id === c.targetGroupId) ? c.targetGroupId : null;
      if (!gid) { gid = c.newGroupId; t.groups.push({ id: gid, name: c.name.trim() || 'New Group', color: c.color }); }
      let nextOrder = nextGroupOrder(t.places, gid);
      for (const pid of c.placeIds) {
        const p = t.places.find((x) => x.id === pid && !x.groupId);
        if (p) { p.groupId = gid; p.order = nextOrder++; }
      }
    }
  });
  showToast(toastMsg);
}

function removeStagedCluster(clusterId) {
  const c = state.aiClusterReview?.find((x) => x.id === clusterId);
  if (!c) return null;
  const remaining = state.aiClusterReview.filter((x) => x.id !== clusterId);
  state.aiClusterReview = remaining.length ? remaining : null;
  if (state.aiFocusedClusterId === clusterId) state.aiFocusedClusterId = null;
  return c;
}

function acceptCluster(clusterId) {
  const c = removeStagedCluster(clusterId);
  if (c) commitClusters([c], `Accepted "${c.name}"`);
}

function declineCluster(clusterId) {
  if (removeStagedCluster(clusterId)) renderAll();
}

function acceptAllClusters() {
  const clusters = state.aiClusterReview;
  if (!clusters?.length) return;
  clearAiReview();
  commitClusters(clusters, `Applied ${plural(clusters.length, 'group')}`);
}

function acceptOrderReview() {
  const ord = state.aiOrderReview;
  if (!ord) return;
  const applyTimes = ord.applyTimes !== false;
  state.aiOrderReview = null;
  commitTrip((t) => {
    const rank = new Map(ord.orderedIds.map((id, i) => [id, i]));
    const stops = t.places.filter((p) => p.groupId === ord.groupId).sort((a, b) => (rank.get(a.id) ?? 9999) - (rank.get(b.id) ?? 9999));
    stops.forEach((p, i) => { p.order = i; if (applyTimes && ord.suggestedTimes?.[p.id]) p.time = ord.suggestedTimes[p.id]; });
  });
  showToast(applyTimes && ord.suggestedTimes && Object.keys(ord.suggestedTimes).length ? 'Updated itinerary order & times' : 'Updated group itinerary order');
}

function removeCandidate(candId) {
  const cand = state.aiCandidates.find((c) => c.id === candId);
  if (!cand) return null;
  state.aiCandidates = state.aiCandidates.filter((c) => c.id !== candId);
  if (!state.aiCandidates.length) state.aiLatestBatchId = null;
  return cand;
}

function acceptCandidate(candId) {
  const cand = removeCandidate(candId);
  if (!cand) return;
  const gid = cand.targetGroupId ?? activeGroupOrNull(), savedId = uid('p');
  commitTrip((t) => {
    const targetGid = gid && t.groups.some((g) => g.id === gid) ? gid : null;
    t.places.push({
      id: savedId, name: cand.name, lat: cand.lat, lng: cand.lng, groupId: targetGid,
      category: cand.category || 'sight', time: '', sourceUrl: cand.sourceUrl || '', notes: cand.notes || '',
      order: nextGroupOrder(t.places, targetGid), addedBy: state.userName, isHome: false, ratings: {},
    });
  });
  ensurePlaceVisible(state.trip.places.find((p) => p.id === savedId));
  focusPlaceOnMap(savedId);
  showToast(`Added "${cand.name}"`);
}

function declineCandidate(candId) {
  if (!removeCandidate(candId)) return;
  if (state.openPopupPlaceId === candId) state.openPopupPlaceId = null;
  renderMap();
}

// ---------- Panel Resize & Gestures ----------

function attachPanelResizeDrag(handleEl, onClick) {
  let ignoreClickUntil = 0, activePid = null;

  // Keyboard activation (Enter/Space) goes through click; pointer taps run directly on pointerup
  // so no drag, diagonal move, over-max drag, or pointercancel can ever leak a collapse click.
  handleEl.addEventListener('keydown', () => { ignoreClickUntil = 0; });
  handleEl.addEventListener('click', (e) => {
    if (e.detail !== 0 || e.pointerType || performance.now() < ignoreClickUntil) return e.preventDefault();
    onClick();
  });

  handleEl.addEventListener('pointerdown', (e) => {
    if ((e.pointerType === 'mouse' && e.button !== 0) || activePid !== null) return;
    activePid = e.pointerId;
    ignoreClickUntil = performance.now() + 1000;
    const pid = e.pointerId, startX = e.clientX, startY = e.clientY, mobile = isMobile(), wasCollapsed = state.sidebarCollapsed;
    const rect = el.sidebar.getBoundingClientRect();
    const wsH = el.workspace?.clientHeight || window.innerHeight;
    const startSize = wasCollapsed ? (mobile ? Math.max(0, wsH - startY) : 0) : (mobile ? rect.height : rect.width);
    let dragging = false, moved = false, ended = false;
    try { handleEl.setPointerCapture(pid); } catch {}

    const onMove = (ev) => {
      if (ev.pointerId !== pid) return;
      const dx = ev.clientX - startX, dy = ev.clientY - startY;
      if (!moved && Math.hypot(dx, dy) >= DRAG_THRESHOLD) moved = true;
      const delta = mobile ? -dy : dx;
      if (!dragging) {
        if (wasCollapsed ? delta < DRAG_THRESHOLD : Math.abs(delta) < DRAG_THRESHOLD) return;
        dragging = true;
        document.body.classList.add('resizing-sidebar');
        handleEl.classList.add('dragging');
        if (wasCollapsed) setSidebarCollapsed(false, { immediate: true });
      }
      if (mobile) applySheetHeight(startSize + delta);
      else {
        applySidebarWidth(startSize + delta);
        scheduleMapSizeSync();
      }
    };

    const finish = (ev) => {
      if (ended || (ev.pointerId !== undefined && ev.pointerId !== pid)) return;
      ended = true;
      activePid = null;
      ignoreClickUntil = performance.now() + 600;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      handleEl.removeEventListener('lostpointercapture', finish);
      try { if (handleEl.hasPointerCapture?.(pid)) handleEl.releasePointerCapture(pid); } catch {}

      if (dragging) {
        document.body.classList.remove('resizing-sidebar');
        handleEl.classList.remove('dragging');
        savePanelSizes();
        if (!mobile) syncMapSize();
        else if (aiPromptContext?.mode === 'nearby') scheduleExploreRadiusFit(0);
        return;
      }
      if (ev.type === 'pointerup' && !moved) onClick();
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    handleEl.addEventListener('lostpointercapture', finish);
  });
}

function bindBackdropClose(modal, onClose) {
  let downOnBackdrop = false;
  modal.addEventListener('pointerdown', (e) => { downOnBackdrop = e.target === modal; });
  modal.addEventListener('click', (e) => {
    if (downOnBackdrop && e.target === modal) onClose();
    downOnBackdrop = false;
  });
}

// ---------- Event Wiring ----------

function wireEvents() {
  const on = (t, ev, fn, opts) => t.addEventListener(ev, fn, opts);
  attachPanelResizeDrag(el.btnDrawerHandle, () => setSidebarCollapsed(!state.sidebarCollapsed));

  const onViewportResize = () => {
    if (Number.isFinite(state.sidebarWidth)) applySidebarWidth(state.sidebarWidth, { persist: false });
    if (Number.isFinite(state.sheetHeight)) applySheetHeight(state.sheetHeight, { persist: false });
    capMobileAiSheet();
    syncMapSize();
    if (!isMobile()) resetMapPadding();
    if (aiPromptContext?.mode === 'nearby') scheduleExploreRadiusFit(200);
  };
  on(window, 'resize', onViewportResize);
  window.visualViewport && on(window.visualViewport, 'resize', onViewportResize);
  on(el.sidebar, 'transitionend', (e) => {
    if (e.target === el.sidebar && (e.propertyName === 'margin-left' || e.propertyName === 'transform')) syncMapSize();
  });

  // Swipe gestures on sidebar & collapsed map edge
  let tx = null, ty = null, tScroll = null, tStartScrollTop = 0;
  on(el.sidebar, 'touchstart', (e) => {
    if (document.body.classList.contains('resizing-sidebar') || e.touches.length !== 1 || e.target.closest('input, textarea, select, .search-dropdown, .group-tabs, .category-bar, .drawer-handle')) { tx = ty = tScroll = null; return; }
    tx = e.touches[0].clientX; ty = e.touches[0].clientY;
    tScroll = e.target.closest('.places-list, .expenses-scroll, .ai-review-panel, .ai-prompt-scroll');
    tStartScrollTop = tScroll ? tScroll.scrollTop : 0;
  }, { passive: true });
  on(el.sidebar, 'touchcancel', () => { tx = ty = tScroll = null; }, { passive: true });
  on(el.sidebar, 'touchend', (e) => {
    if (tx === null) return;
    const dx = e.changedTouches[0].clientX - tx, dy = e.changedTouches[0].clientY - ty;
    const scrollEl = tScroll, startTop = tStartScrollTop;
    tx = ty = tScroll = null;
    if (isMobile()
      ? (!scrollEl || (startTop <= 2 && scrollEl.scrollTop <= 2)) && dy > 70 && Math.abs(dx) < 50 && dy > Math.abs(dx) * 1.5
      : dx < -65 && Math.abs(dy) < 50 && -dx > Math.abs(dy) * 1.5) setSidebarCollapsed(true);
  }, { passive: true });

  let ex = null, ey = null;
  on(el.mapStage, 'touchstart', (e) => {
    if (!state.sidebarCollapsed || e.touches.length !== 1 || e.target.closest('.drawer-handle, .map-toolbar, .maplibregl-popup')) { ex = ey = null; return; }
    const t = e.touches[0];
    if (isMobile() ? t.clientY >= window.innerHeight - 48 : t.clientX <= 36) { ex = t.clientX; ey = t.clientY; }
  }, { passive: true });
  on(el.mapStage, 'touchcancel', () => { ex = ey = null; }, { passive: true });
  on(el.mapStage, 'touchend', (e) => {
    if (ex === null) return;
    const dx = e.changedTouches[0].clientX - ex, dy = e.changedTouches[0].clientY - ey;
    ex = ey = null;
    if (isMobile() ? dy < -50 && Math.abs(dx) < 60 && -dy > Math.abs(dx) * 1.5 : dx > 55 && Math.abs(dy) < 50 && dx > Math.abs(dy) * 1.5) setSidebarCollapsed(false);
  }, { passive: true });

  // Delegated popup actions (capture phase so map popup handlers cannot swallow clicks)
  on(el.mapCanvas, 'click', (e) => {
    const box = e.target.closest('.popup-box'), candId = box?.dataset.candidateId;
    if (candId) {
      if (e.target.closest('.cand-accept-btn')) return acceptCandidate(candId);
      if (e.target.closest('.cand-decline-btn')) return declineCandidate(candId);
      return;
    }
    const placeId = box?.dataset.placeId;
    if (!placeId) return;
    if (e.target.closest('.popup-vote-toggle')) return box.querySelector('.popup-rating')?.classList.toggle('hidden');
    const rateBtn = e.target.closest('.rate-zero-btn, .rate-star-btn');
    if (rateBtn) return setRating(placeId, +rateBtn.dataset.score);
    const target = state.trip.places.find((p) => p.id === placeId);
    if (!target) return;
    if (e.target.closest('.popup-edit-btn')) return openPlaceModal(target);
    if (e.target.closest('.popup-nearby-btn')) {
      closeOtherPopups();
      openNearbyPrompt({ lat: target.lat, lng: target.lng, anchorName: target.name, targetGroupId: activeGroupOrNull() });
    }
  }, true);

  // Delegated list & bar clicks
  on(el.groupTabs, 'mousedown', (e) => { if (document.activeElement === el.groupNameInput && e.target.closest('.group-tab')) e.preventDefault(); });
  on(el.groupTabs, 'click', (e) => {
    const btn = e.target.closest('.group-tab');
    if (!btn) return;
    const next = btn.dataset.groupFilter;
    const changed = next !== state.activeGroupFilter;
    if (document.activeElement === el.groupNameInput) el.groupNameInput.blur();
    if (state.aiOrderReview && state.aiOrderReview.groupId !== next) state.aiOrderReview = null;
    state.activeGroupFilter = next;
    if (changed && state.selectMode) clearBulkSelection(true);
    renderAll();
    if (changed && state.selectMode) el.bulkMovePills.querySelector('.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    fitMapToVisible();
  });

  on(el.categoryBar, 'click', (e) => {
    const btn = e.target.closest('.cat-chip');
    if (btn) { state.activeCategoryFilter = btn.dataset.cat; renderAll(); }
  });

  on(el.placesList, 'click', (e) => {
    if (e.target.closest('.bulk-start-btn')) return setSelectMode(true);
    if (e.target.closest('button, a, .md-secret')) return;
    const card = e.target.closest('.place-card');
    if (!card) return;
    const pid = card.dataset.placeId;
    if (state.selectMode) {
      const visible = getVisiblePlaces();
      const willSelect = !state.selectedPlaceIds.has(pid);
      if (e.shiftKey && lastSelectedBulkId) {
        const ids = visible.map((p) => p.id);
        const a = ids.indexOf(lastSelectedBulkId), b = ids.indexOf(pid);
        if (a >= 0 && b >= 0) {
          for (let i = Math.min(a, b); i <= Math.max(a, b); i++) {
            willSelect ? state.selectedPlaceIds.add(ids[i]) : state.selectedPlaceIds.delete(ids[i]);
          }
        }
      } else {
        willSelect ? state.selectedPlaceIds.add(pid) : state.selectedPlaceIds.delete(pid);
      }
      lastSelectedBulkId = pid;
      renderPlacesList();
      return;
    }
    if (isMobile()) setSidebarCollapsed(true);
    focusPlaceOnMap(pid);
  });

  on(el.btnBulkDone, 'click', () => setSelectMode(false));
  on(el.bulkMovePills, 'click', (e) => {
    const pill = e.target.closest('[data-bulk-group]');
    if (!pill) return;
    state.bulkTargetGroupId = pill.dataset.bulkGroup;
    renderBulkBar();
  });
  on(el.btnBulkAll, 'click', () => {
    const visible = getVisiblePlaces();
    const allSelected = visible.length > 0 && visible.every((p) => state.selectedPlaceIds.has(p.id));
    visible.forEach((p) => (allSelected ? state.selectedPlaceIds.delete(p.id) : state.selectedPlaceIds.add(p.id)));
    lastSelectedBulkId = null;
    renderPlacesList();
  });
  on(el.btnBulkMove, 'click', () => {
    const selected = getVisibleSelectedPlaces();
    if (!selected.length) return;
    let targetVal = state.bulkTargetGroupId;
    let newGroup = null;
    if (targetVal === '__new__') {
      const name = (window.prompt('New group name:', nextGroupName(state.trip.groups)) || '').trim();
      if (!name) return;
      newGroup = { id: uid('group'), name: name.slice(0, 60), color: pickNextGroupColor(state.trip.groups) };
      targetVal = newGroup.id;
    }
    const targetGid = targetVal || null;
    const moveIds = selected.filter((p) => (p.groupId || null) !== targetGid).map((p) => p.id);
    if (!moveIds.length) return;
    const targetLabel = newGroup ? `"${newGroup.name}"` : targetGid ? `"${state.trip.groups.find((g) => g.id === targetGid)?.name || 'group'}"` : 'Inbox';
    setSelectMode(false);
    commitTrip((t) => {
      if (newGroup) t.groups.push(newGroup);
      let nextOrder = nextGroupOrder(t.places, targetGid);
      const byId = mapById(t.places);
      for (const id of moveIds) {
        const p = byId.get(id);
        if (p && (p.groupId || null) !== targetGid) { p.groupId = targetGid; p.order = nextOrder++; }
      }
    });
    showToast(`Moved ${plural(moveIds.length, 'place')} to ${targetLabel}`);
  });
  on(el.btnBulkDelete, 'click', () => {
    const selected = getVisibleSelectedPlaces();
    if (!selected.length) return;
    if (!window.confirm(`Delete ${plural(selected.length, 'selected place')}?`)) return;
    const delSet = new Set(selected.map((p) => p.id));
    setSelectMode(false);
    clearTimeout(focusTimer);
    commitTrip((t) => {
      t.places = t.places.filter((p) => !delSet.has(p.id));
      (t.expenses || []).forEach((x) => { if (x.placeId && delSet.has(x.placeId)) x.placeId = null; });
    });
    showToast(`Deleted ${plural(delSet.size, 'place')}`);
  });

  on(el.placesList, 'dragstart', (e) => {
    const card = e.target.closest('.place-card[draggable="true"]');
    if (!card) return;
    state.draggedPlaceId = card.dataset.placeId;
    if (e.dataTransfer) { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', state.draggedPlaceId); }
    card.classList.add('dragging');
  });
  on(el.placesList, 'dragend', () => {
    state.draggedPlaceId = null;
    el.placesList.querySelectorAll('.dragging, .drag-over').forEach((c) => c.classList.remove('dragging', 'drag-over'));
  });
  on(el.placesList, 'dragover', (e) => {
    const card = e.target.closest('.place-card[draggable="true"]');
    if (!card || !state.draggedPlaceId || state.draggedPlaceId === card.dataset.placeId) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    card.classList.add('drag-over');
  });
  on(el.placesList, 'dragleave', (e) => {
    const card = e.target.closest('.place-card');
    if (card && !card.contains(e.relatedTarget)) card.classList.remove('drag-over');
  });
  on(el.placesList, 'drop', (e) => {
    const card = e.target.closest('.place-card[draggable="true"]');
    if (!card) return;
    e.preventDefault();
    card.classList.remove('drag-over');
    const draggedId = state.draggedPlaceId;
    state.draggedPlaceId = null;
    if (draggedId && draggedId !== card.dataset.placeId) reorderPlaceBefore(state.activeGroupFilter, draggedId, card.dataset.placeId);
  });

  on(el.expensesSummary, 'click', (e) => {
    const btn = e.target.closest('.debt-settle-btn');
    if (btn) settlePairExpenses(btn.dataset.from, btn.dataset.to, (btn.dataset.currencies || '').split(',').filter(Boolean), btn.dataset.summary || '');
  });

  on(el.expensesList, 'click', (e) => {
    const settle = e.target.closest('.settle-btn');
    if (settle) {
      const targetId = settle.dataset.expenseId, cur = (state.trip.expenses || []).find((i) => i.id === targetId);
      if (!cur) return;
      const nextSettled = !cur.settled;
      return commitTrip((t) => { const x = t.expenses?.find((i) => i.id === targetId); if (x) x.settled = nextSettled; });
    }
    const pill = e.target.closest('.expense-place-pill');
    if (pill) {
      ensurePlaceVisible(state.trip.places.find((p) => p.id === pill.dataset.placeId));
      if (isMobile()) setSidebarCollapsed(true);
      return focusPlaceOnMap(pill.dataset.placeId);
    }
    const card = e.target.closest('.expense-card');
    const target = card && (state.trip.expenses || []).find((x) => x.id === card.dataset.expenseId);
    if (target) openExpenseModal(target);
  });

  on(el.expensePeopleChips, 'click', (e) => {
    const btn = e.target.closest('.person-chip');
    if (!btn) return;
    const target = activePersonInput || el.expenseFrom;
    target.value = btn.dataset.person;
    if (target === el.expenseFrom && !el.expenseTo.value.trim()) { activePersonInput = el.expenseTo; el.expenseTo.focus(); }
    else el.expenseAmount.focus();
  });

  on(el.searchResults, 'click', (e) => {
    const btn = e.target.closest('.search-item'), item = btn && lastSearchResults[+btn.dataset.idx];
    if (!item) return;
    clearSearchInput();
    openPlaceModal({ name: item.name, lat: +item.lat.toFixed(6), lng: +item.lng.toFixed(6), groupId: activeGroupOrNull() });
    if (map) map.flyTo({ center: [item.lng, item.lat], zoom: 15, duration: 500, padding: getMapPadding() });
  });

  // Menu popover & modals
  on(el.btnSettingsMenu, 'click', (e) => { e.stopPropagation(); setSettingsMenuOpen(el.settingsPopover.classList.contains('hidden')); });
  on(el.tabPlan, 'click', () => { clearTimeout(focusTimer); setActivePanel('plan'); setSettingsMenuOpen(false); });
  on(el.tabExpenses, 'click', () => { clearTimeout(focusTimer); setActivePanel('expenses'); setSettingsMenuOpen(false); });
  on(el.btnUser, 'click', () => { setSettingsMenuOpen(false); openUserModal(false); });
  on(el.btnConnectDb, 'click', () => { setSettingsMenuOpen(false); openDbModal(); });
  on(el.btnConnectAi, 'click', () => { setSettingsMenuOpen(false); openAiModal(); });
  on(el.btnBackup, 'click', () => {
    setSettingsMenuOpen(false);
    const connected = Boolean(state.connection);
    el.btnClearTrip.disabled = connected;
    el.btnClearTrip.title = connected ? 'Only clears local browser storage — disconnect first' : 'Clear locally saved trip in this browser';
    el.backupModal.classList.remove('hidden');
  });

  on(el.userForm, 'submit', (e) => {
    e.preventDefault();
    state.userName = saveUserName(el.userNameInput.value, getTripUserKey(state.connection));
    closeModal(el.userModal);
    renderAll();
  });
  on(el.btnUserCancel, 'click', dismissUserModal);
  on(el.btnUserModalClose, 'click', dismissUserModal);
  bindBackdropClose(el.userModal, dismissUserModal);

  on(el.btnAddExpense, 'click', () => openExpenseModal());
  on(el.expenseSort, 'change', () => { state.expenseSort = el.expenseSort.value === 'relevance' ? 'relevance' : 'insertion'; renderExpenses(); });

  on(document, 'pointerdown', (e) => {
    if (!e.target.closest('.menu-anchor')) setSettingsMenuOpen(false);
    if (!e.target.closest('.sort-anchor')) setSortMenuOpen(false);
    if (!e.target.closest('.add-panel')) hideSearchResults();
  });

  // Smart search / URL bar & filters
  on(el.btnSmartAdd, 'click', handleSmartAdd);
  on(el.btnSortPlaces, 'click', () => {
    hideSearchResults();
    setSortMenuOpen(el.sortPopover.classList.contains('hidden'));
  });
  on(el.sortPopover, 'click', (e) => {
    const opt = e.target.closest('[data-sort]');
    if (!opt || !PLACE_SORT_META[opt.dataset.sort]) return;
    state.placeSort = opt.dataset.sort;
    setSortMenuOpen(false);
    renderFilterToggle();
    renderPlacesList();
  });
  on(el.btnToggleFilters, 'click', () => { state.filtersVisible = !state.filtersVisible; renderFilterToggle(); });
  on(el.btnClearSearch, 'click', () => { clearSearchInput(); el.smartInput.focus(); });
  on(el.smartInput, 'keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); handleSmartAdd(); }
    else if (e.key === 'Escape') {
      if (!el.searchResults.classList.contains('hidden')) { e.stopPropagation(); hideSearchResults(); }
      else if (el.smartInput.value) { e.stopPropagation(); clearSearchInput(); }
    }
  });
  on(el.smartInput, 'input', () => {
    setSortMenuOpen(false);
    showSmartFeedback('');
    const val = el.smartInput.value.trim();
    el.btnClearSearch.classList.toggle('hidden', !el.smartInput.value);
    clearTimeout(searchTimer);
    const seq = ++searchSeq, nextFilter = val && !isUrlOrCoords(val) ? val : '';
    if (state.searchFilter !== nextFilter) { state.searchFilter = nextFilter; renderPlacesList(); renderMap(); }
    if (!val || isUrlOrCoords(val) || val.length < 3 || getVisiblePlaces().length) return hideSearchResults();
    searchTimer = setTimeout(async () => {
      const results = await searchOsmPlaces(val, getMapBias());
      if (seq === searchSeq && el.smartInput.value.trim() === val && !getVisiblePlaces().length) renderSearchResults(results);
    }, 320);
  });

  // Groups
  on(el.btnAddGroup, 'click', () => {
    const id = uid('group'), name = nextGroupName(state.trip.groups);
    state.activeGroupFilter = id;
    if (state.selectMode) clearBulkSelection();
    commitTrip((t) => t.groups.push({ id, name, color: pickNextGroupColor(t.groups) }));
    if (state.selectMode) { state.bulkTargetGroupId = pickDefaultBulkTarget(); renderBulkBar(); }
    showToast(`Added ${name}`);
  });
  on(el.groupHeaderDot, 'click', () => {
    const gid = state.activeGroupFilter;
    commitTrip((t) => { const g = t.groups.find((x) => x.id === gid); if (g) g.color = GROUP_COLORS[(GROUP_COLORS.indexOf(g.color) + 1) % GROUP_COLORS.length]; });
  });
  on(el.groupNameInput, 'keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); el.groupNameInput.blur(); }
    else if (e.key === 'Escape') {
      e.stopPropagation();
      const g = state.trip.groups.find((x) => x.id === state.activeGroupFilter);
      if (g) el.groupNameInput.value = g.name;
      el.groupNameInput.blur();
    }
  });
  on(el.groupNameInput, 'change', () => {
    const gid = state.activeGroupFilter, name = el.groupNameInput.value.trim(), cur = state.trip.groups.find((x) => x.id === gid);
    if (!cur) return;
    if (!name) { el.groupNameInput.value = cur.name; return; }
    if (name !== cur.name) commitTrip((t) => { const g = t.groups.find((x) => x.id === gid); if (g) g.name = name; });
  });
  on(el.btnDeleteGroup, 'click', () => {
    const gid = state.activeGroupFilter, group = state.trip.groups.find((g) => g.id === gid);
    if (!group || !window.confirm(`Remove "${group.name}"? Its places will be moved to Inbox.`)) return;
    state.activeGroupFilter = 'all';
    if (state.selectMode) clearBulkSelection();
    commitTrip((t) => { t.groups = t.groups.filter((g) => g.id !== gid); t.places.forEach((p) => { if (p.groupId === gid) p.groupId = null; }); });
    if (state.selectMode) { state.bulkTargetGroupId = pickDefaultBulkTarget(); renderBulkBar(); }
    showToast(`Removed ${group.name}`);
  });

  // Map toolbar & AI triggers
  on(el.btnDropPin, 'click', () => setDropPinMode(!state.dropPinMode));
  on(el.btnCancelDrop, 'click', () => setDropPinMode(false));
  on(el.btnAiExplore, 'click', () => setAiExploreMode(!state.aiExploreMode));
  on(el.btnCancelExplore, 'click', () => setAiExploreMode(false));
  on(el.btnClearCandidates, 'click', () => { clearAiCandidates(); closeOtherPopups(); renderMap(); });
  on(el.btnFitBounds, 'click', fitMapToVisible);
  on(el.btnAiPlan, 'click', () => { const gid = activeGroupOrNull(); gid ? openOrderGroupPrompt(gid) : openClusterPrompt(); });
  on(el.btnAiOrderGroup, 'click', () => { const gid = activeGroupOrNull(); if (gid) openOrderGroupPrompt(gid); });

  on(el.aiReviewPanel, 'input', (e) => {
    const inp = e.target.closest('.ai-cluster-name-input'), c = inp && state.aiClusterReview?.find((x) => x.id === inp.dataset.clusterName);
    if (c) c.name = inp.value;
  });
  on(el.aiReviewPanel, 'change', (e) => {
    const cb = e.target.closest('[data-ai-apply-times]');
    if (cb && state.aiOrderReview) { state.aiOrderReview.applyTimes = cb.checked; renderAiReview(); }
  });
  on(el.aiReviewPanel, 'click', (e) => {
    if (e.target.closest('.ai-cluster-name-input, .check-row, .ai-reasoning')) return;
    const act = e.target.closest('[data-ai-action]')?.dataset.aiAction;
    if (act === 'accept-all-clusters') return acceptAllClusters();
    if (act === 'accept-order') return acceptOrderReview();
    if (act === 'discard-review') { clearAiReview(); return renderAll(); }
    const acceptBtn = e.target.closest('[data-accept-cluster]');
    if (acceptBtn) return acceptCluster(acceptBtn.dataset.acceptCluster);
    const declineBtn = e.target.closest('[data-decline-cluster]');
    if (declineBtn) return declineCluster(declineBtn.dataset.declineCluster);
    const focusBtn = e.target.closest('[data-focus-place]');
    if (focusBtn) { if (isMobile()) setSidebarCollapsed(true); return focusPlaceOnMap(focusBtn.dataset.focusPlace); }

    const card = e.target.closest('.ai-cluster-card[data-cluster-id]');
    if (card && state.aiClusterReview) {
      const cid = card.dataset.clusterId;
      state.aiFocusedClusterId = state.aiFocusedClusterId === cid ? null : cid;
      renderAiReview();
      renderMap();
      const c = state.aiFocusedClusterId && state.aiClusterReview.find((x) => x.id === cid);
      if (c) {
        const placeById = mapById(state.trip.places);
        fitMapToPoints([...(c.targetGroupId ? getPlacesForGroup(c.targetGroupId) : []), ...c.placeIds.map((id) => placeById.get(id)).filter(Boolean)]);
      }
    }
  });

  // Info tips, secret spoilers & AI Connect / Prompt modals
  const toggleSecret = (node) => {
    const shown = node.classList.toggle('revealed');
    node.setAttribute('aria-pressed', String(shown));
    node.title = shown ? 'Click to hide' : 'Click to reveal';
  };
  on(document, 'click', (e) => {
    const tip = e.target.closest('.info-tip');
    if (tip?.title) { e.preventDefault(); e.stopPropagation(); showToast(tip.title, 4800); return; }
    const secret = e.target.closest('.md-secret');
    if (secret) {
      if (secret.classList.contains('revealed') && (e.target.closest('a') || window.getSelection()?.toString())) return;
      e.preventDefault();
      e.stopPropagation();
      toggleSecret(secret);
    }
  });
  on(document, 'keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.classList?.contains('md-secret')) {
      e.preventDefault();
      toggleSecret(e.target);
    }
  });
  on(el.aiProvider, 'change', syncAiProviderFields);
  on(el.aiForm, 'submit', async (e) => {
    e.preventDefault();
    setErr(el.aiError);
    el.btnAiConnect.disabled = true;
    el.btnAiConnect.textContent = 'Connecting…';
    aiConnectAbort?.abort();
    const ctrl = new AbortController();
    aiConnectAbort = ctrl;
    try {
      const provider = ['gemini', 'claude', 'openai'].includes(el.aiProvider.value) ? el.aiProvider.value : 'gemini';
      const draft = {
        provider, apiKey: el.aiApiKey.value.trim(),
        baseUrl: provider === 'openai' ? el.aiBaseUrl.value.trim().replace(/\/+$/, '') : '',
        model: '',
        mapsGrounding: provider === 'gemini' ? el.aiMapsGrounding.checked : false,
        searchGrounding: (provider === 'gemini' || provider === 'claude') ? el.aiSearchGrounding.checked : false,
      };
      const { models, recommended, statuses } = await fetchAvailableModels(draft, { signal: ctrl.signal });
      if (aiConnectAbort !== ctrl || ctrl.signal.aborted) return;
      if (!recommended) throw new Error('No compatible models were returned by this endpoint.');
      draft.model = recommended;
      setModelsCache({ key: aiCacheKey(draft), models, statuses });
      state.aiConfig = draft;
      saveAiConfig(draft);
      el.aiApiKey.value = '';
      renderAll();
      openAiModal();
      showToast(`AI connected (${draft.model})`);
    } catch (err) {
      if (err?.name !== 'AbortError' && !ctrl.signal.aborted) setErr(el.aiError, err?.message || 'Could not connect to AI provider.');
    } finally {
      if (aiConnectAbort === ctrl) aiConnectAbort = null;
      el.btnAiConnect.disabled = false;
      el.btnAiConnect.textContent = 'Connect';
    }
  });

  on(el.aiModelSelect, 'change', () => {
    const nextModel = el.aiModelSelect.value;
    if (!state.aiConfig || !nextModel) return;
    const changed = nextModel !== state.aiConfig.model;
    if (changed) {
      state.aiConfig = { ...state.aiConfig, model: nextModel };
      saveAiConfig(state.aiConfig);
      updateAiConnectedMeta();
      renderTopbar();
    }
    const cached = getAiModelsCache();
    const statuses = cached?.statuses || {};
    syncSelectedModelStatus(nextModel, statuses);
    if (cached) syncTestModelsBtn(cached.models, statuses);
    if (changed && statuses?.[nextModel]?.ok !== false) showToast(`Model set to ${nextModel}`);
  });

  on(el.btnTestAiModels, 'click', async () => {
    const cfg = state.aiConfig, cached = getAiModelsCache(cfg);
    if (!cfg || !cached) return;
    const { targets, singleOnly, isRetest } = getTestTargets(cfg, cached.models, cached.statuses);
    if (!targets.length) return;
    const confirmMsg = singleOnly
      ? `${isRetest ? 'Re-test' : 'Test'} "${targets[0]}" with a 1-output-token ping? This may incur costs. Results are saved locally.`
      : `${isRetest ? 'Re-test' : 'Test'} ${plural(targets.length, 'viable model')} with a 1-output-token ping each? This may incur costs. Results are saved locally.`;
    if (!window.confirm(confirmMsg)) return;

    aiTestAbort?.abort();
    const ctrl = new AbortController();
    aiTestAbort = ctrl;
    el.aiModelSelect.disabled = true;
    el.btnTestAiModels.disabled = true;
    el.btnTestAiModels.textContent = 'Testing…';
    try {
      const res = await testModels(cfg, aiModelsCache.models, aiModelsCache.statuses, {
        signal: ctrl.signal,
        force: isRetest,
        onProgress: (done, total) => { if (aiTestAbort === ctrl) el.btnTestAiModels.textContent = `Testing ${done}/${total}…`; },
      });
      if (!state.aiConfig || aiCacheKey(state.aiConfig) !== aiModelsCache.key) return;
      setModelsCache({ key: aiModelsCache.key, models: res.models, statuses: res.statuses });
      const cur = state.aiConfig.model;
      const firstWorking = res.models.find((m) => res.statuses[m]?.ok);
      if (res.statuses[cur]?.ok === false && firstWorking) {
        state.aiConfig = { ...state.aiConfig, model: firstWorking };
        saveAiConfig(state.aiConfig);
        updateAiConnectedMeta();
        renderTopbar();
        renderAiModelOptions(res.models, firstWorking, res.statuses);
        showToast(`Switched to ${firstWorking} (${cur} failed)`);
      } else {
        renderAiModelOptions(res.models, cur, res.statuses);
        if (!ctrl.signal.aborted && res.testedCount) {
          showToast(res.singleOnly
            ? (res.statuses[cur]?.ok ? `${cur} works` : `${cur} failed`)
            : `Tested ${plural(res.testedCount, 'model')}: ${res.workingCount} working`);
        }
      }
    } finally {
      if (aiTestAbort === ctrl) aiTestAbort = null;
      el.aiModelSelect.disabled = false;
      if (state.aiConfig && aiModelsCache?.key === aiCacheKey(state.aiConfig)) {
        syncTestModelsBtn(aiModelsCache.models, aiModelsCache.statuses);
      }
    }
  });

  const saveConnectedGrounding = () => {
    if (!state.aiConfig || !['gemini', 'claude'].includes(state.aiConfig.provider)) return;
    state.aiConfig = { ...state.aiConfig, mapsGrounding: state.aiConfig.provider === 'gemini' ? el.aiConnectedGrounding.checked : false, searchGrounding: el.aiConnectedSearch.checked };
    saveAiConfig(state.aiConfig);
    if (aiPromptContext?.mode === 'nearby') {
      const webOn = Boolean(state.aiConfig.searchGrounding);
      el.aiNearbySitesField.classList.toggle('hidden', !webOn);
      if (webOn && !el.aiNearbySites.value.trim()) el.aiNearbySites.value = state.aiScoutSites;
    }
  };
  on(el.aiConnectedGrounding, 'change', saveConnectedGrounding);
  on(el.aiConnectedSearch, 'change', saveConnectedGrounding);

  on(el.btnDisconnectAi, 'click', () => {
    state.aiConfig = aiModelsCache = null;
    saveAiConfig(null);
    setAiExploreMode(false);
    closeAiPrompt();
    clearAiCandidates();
    clearAiReview();
    closeAiModal();
    renderAll();
    showToast('AI disconnected');
  });

  on(el.btnAiPromptClose, 'click', () => closeAiPrompt());
  on(el.btnAiPromptCancel, 'click', () => closeAiPrompt());
  on(el.aiOptDiverse, 'change', () => { state.aiDiverse = el.aiOptDiverse.checked; });
  on(el.aiOptSparse, 'change', () => { state.aiSparse = el.aiOptSparse.checked; });
  on(el.aiPromptRadius, 'input', () => {
    if (aiPromptContext?.mode !== 'nearby') return;
    renderAiExploreOverlay();
    scheduleExploreRadiusFit(220);
  });
  on(el.aiPromptRadius, 'change', () => {
    if (aiPromptContext?.mode !== 'nearby') return;
    renderAiExploreOverlay();
    scheduleExploreRadiusFit(0);
  });
  on(el.aiPromptRadius, 'blur', () => {
    if (aiPromptContext?.mode !== 'nearby') return;
    scheduleExploreRadiusFit(220);
  });

  on(el.aiPromptForm, 'click', (e) => { e.target.closest('.opt-chip')?.classList.toggle('active'); });
  on(el.aiPromptForm, 'submit', async (e) => {
    e.preventDefault();
    if (!aiPromptContext || !state.aiConfig) return;
    const ctx = aiPromptContext, hint = el.aiPromptInput.value.trim(), seq = ++aiReqSeq;
    const diverse = el.aiOptDiverse.checked;
    state.aiDiverse = diverse;
    let radiusKm = state.aiRadiusKm, constraints = {};
    if (ctx.mode === 'nearby') {
      radiusKm = parsePromptRadius();
      if (radiusKm === undefined) return setErr(el.aiPromptError, 'Enter a radius greater than 0 km (or leave blank for Any).');
      const rawC = el.aiPromptCount.value.trim();
      const count = rawC === '' ? 5 : Number(rawC);
      if (!Number.isInteger(count) || count < 1) return setErr(el.aiPromptError, 'Enter a whole number of suggestions (at least 1).');
      state.aiRadiusKm = radiusKm;
      state.aiSuggestCount = count;
      const sparse = el.aiOptSparse.checked;
      state.aiSparse = sparse;
      const webOn = !el.aiNearbySitesField.classList.contains('hidden');
      const sites = webOn ? el.aiNearbySites.value.trim() : state.aiScoutSites;
      if (webOn) state.aiScoutSites = sites;
      constraints = { count, diverse, sparse, categories: getActiveChips(el.aiNearbyCats), sites };
    } else if (ctx.mode === 'cluster') {
      const rawN = el.aiClusterCount.value.trim(), targetGroups = rawN === '' ? null : Number(rawN);
      if (rawN !== '' && (!Number.isInteger(targetGroups) || targetGroups < 1 || targetGroups > 14)) return setErr(el.aiPromptError, 'Enter between 1 and 14 groups (or leave blank for Auto).');
      constraints = { targetGroups, diverse, reuseExisting: el.aiClusterReuse.checked, styles: getActiveChips(el.aiClusterStyles) };
    } else if (ctx.mode === 'order') {
      constraints = { startTime: el.aiOrderStart.value.trim().slice(0, 10), endTime: el.aiOrderEnd.value.trim().slice(0, 10), diverse, keepExistingTimes: el.aiOrderKeepTimes.checked, priorities: getActiveChips(el.aiOrderPriorities) };
    }
    aiPromptAbort?.abort();
    const ctrl = new AbortController();
    aiPromptAbort = ctrl;
    setErr(el.aiPromptError);
    el.btnAiPromptGo.disabled = true;
    el.btnAiPromptGo.textContent = 'Thinking…';
    try {
      if (ctx.mode === 'cluster') {
        const { clusters, reasoning, thoughts } = await suggestInboxClusters(state.aiConfig, {
          inboxPlaces: state.trip.places.filter((p) => !p.groupId), existingGroups: state.trip.groups,
          allPlaces: state.trip.places, userHint: hint, constraints, signal: ctrl.signal,
        });
        if (seq !== aiReqSeq) return;
        const usedColors = state.trip.groups.map((g) => ({ color: g.color }));
        const colored = clusters.map((c) => {
          const existing = c.targetGroupId && state.trip.groups.find((g) => g.id === c.targetGroupId);
          const color = existing ? existing.color : pickNextGroupColor(usedColors);
          if (!existing) usedColors.push({ color });
          return { ...c, color };
        });
        clearAiReview();
        state.aiClusterReview = colored;
        state.aiClusterMeta = { reasoning, thoughts };
        closeAiPrompt({ restoreSidebar: false });
        setActivePanel('plan');
        renderAll();
        const placeById = mapById(state.trip.places);
        fitMapToPoints(colored.flatMap((c) => c.placeIds.map((id) => placeById.get(id)).filter(Boolean)));
        showToast(`Proposed ${plural(colored.length, 'group')}`);
      } else if (ctx.mode === 'order') {
        const group = state.trip.groups.find((g) => g.id === ctx.groupId), groupPlaces = group ? getPlacesForGroup(group.id) : [];
        const proposal = await suggestGroupOrder(state.aiConfig, { group, groupPlaces, userHint: hint, constraints, signal: ctrl.signal });
        if (seq !== aiReqSeq) return;
        if (!state.trip.groups.some((g) => g.id === ctx.groupId)) { closeAiPrompt(); return showToast('That group was removed'); }
        clearAiReview();
        state.aiOrderReview = { groupId: ctx.groupId, applyTimes: true, ...proposal };
        closeAiPrompt({ restoreSidebar: false });
        setActivePanel('plan');
        renderAll();
        fitMapToPoints(groupPlaces);
        showToast('Proposed visiting order');
      } else if (ctx.mode === 'nearby') {
        const { candidates, reasoning, thoughts } = await suggestNearbyPlaces(state.aiConfig, {
          lat: ctx.lat, lng: ctx.lng, areaLabel: ctx.areaLabel, anchorName: ctx.anchorName,
          existingPlaces: [...state.trip.places, ...state.aiCandidates], interests: hint, radiusKm, constraints, signal: ctrl.signal,
        });
        if (seq !== aiReqSeq) return;
        const batchId = uid('batch');
        state.aiLatestBatchId = batchId;
        const tagged = candidates.map((c) => ({ ...c, batchId, targetGroupId: ctx.targetGroupId, batchReasoning: reasoning, batchThoughts: thoughts }));
        state.aiCandidates = [...state.aiCandidates, ...tagged];
        const collapseAfter = isMobile() || Boolean(aiPromptPrevCollapsed);
        closeAiPrompt({ restoreSidebar: false });
        if (collapseAfter) setSidebarCollapsed(true);
        renderMap();
        const pts = [{ lat: ctx.lat, lng: ctx.lng }, ...tagged];
        if (collapseAfter) radiusFitTimer = setTimeout(() => fitMapToPoints(pts), 280);
        else fitMapToPoints(pts);
        showToast(`Added ${plural(tagged.length, 'new suggestion')} — click pins to review`);
      }
    } catch (err) {
      if (seq !== aiReqSeq || err?.name === 'AbortError' || ctrl.signal.aborted) return;
      const msg = err?.message || 'AI request failed.';
      if ([400, 403, 404, 429].includes(err?.status) && state.aiConfig) {
        const ck = aiCacheKey(state.aiConfig);
        runtimeModelErrors.set(`${ck}|${state.aiConfig.model}`, msg);
        const cached = getAiModelsCache();
        if (cached) {
          const nextStatuses = { ...cached.statuses, [state.aiConfig.model]: { ok: false, tested: true, precheckFailed: false, error: msg } };
          setModelsCache({ key: ck, models: sortModelsByStatus(cached.models, nextStatuses), statuses: nextStatuses });
        }
      }
      setErr(el.aiPromptError, msg);
      el.btnAiPromptGo.disabled = false;
      el.btnAiPromptGo.textContent = `✨ ${{ cluster: 'Plan', order: 'Order', nearby: 'Suggest' }[ctx.mode]}`;
    } finally {
      if (aiPromptAbort === ctrl) aiPromptAbort = null;
    }
  });

  document.querySelectorAll('[data-close]').forEach((b) => on(b, 'click', () => {
    const id = b.dataset.close;
    if (id === 'ai-modal') return closeAiModal();
    const m = document.getElementById(id);
    if (m) closeModal(m);
  }));
  [el.placeModal, el.expenseModal, el.dbModal, el.backupModal].forEach((m) => bindBackdropClose(m, () => closeModal(m)));
  bindBackdropClose(el.aiModal, closeAiModal);

  on(document, 'keydown', (e) => {
    if (e.key === 'Escape') {
      const openModal = document.querySelector('.modal-backdrop:not(.hidden)');
      if (openModal) {
        [el.placeModal, el.expenseModal, el.dbModal, el.backupModal].forEach(closeModal);
        if (!el.aiModal.classList.contains('hidden')) closeAiModal();
        if (!el.userModal.classList.contains('hidden')) dismissUserModal();
        return;
      }
      if (aiPromptContext) closeAiPrompt();
      if (state.selectMode) setSelectMode(false);
      setSettingsMenuOpen(false);
      setSortMenuOpen(false);
      closeOtherPopups();
      setAiExploreMode(false);
      return setDropPinMode(false);
    }
    const active = document.activeElement, tag = active?.tagName;
    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT' && !active?.isContentEditable && !document.querySelector('.modal-backdrop:not(.hidden)') && !e.metaKey && !e.ctrlKey && !e.altKey && (e.key === 'b' || e.key === 'B')) {
      setSidebarCollapsed(!state.sidebarCollapsed);
    }
  });

  // Place modal submit & delete
  on(el.placeForm, 'submit', (e) => {
    e.preventDefault();
    if (!state.adapter) return showToast('Still connecting — try again in a moment');
    const id = el.placeId.value, name = el.placeName.value.trim(), lat = parseFloat(el.placeLat.value), lng = parseFloat(el.placeLng.value);
    if (!name || !validCoords(lat, lng)) return showToast('Enter a valid name and coordinates (lat -90..90, lng -180..180)');
    const fields = { name, lat, lng, groupId: el.placeGroup.value || null, category: el.placeCategory.value || 'sight', time: el.placeTime.value.trim(), sourceUrl: el.placeUrl.value.trim(), notes: el.placeNotes.value.trim() };
    const savedId = id || uid('p');
    commitTrip((t) => {
      const existing = id && t.places.find((p) => p.id === id);
      if (existing) {
        const moved = existing.groupId !== fields.groupId;
        Object.assign(existing, fields);
        if (moved) existing.order = nextGroupOrder(t.places, fields.groupId, id);
      } else {
        t.places.push({ id: savedId, ...fields, order: nextGroupOrder(t.places, fields.groupId), addedBy: state.userName, isHome: false, ratings: {} });
      }
    });
    closeModal(el.placeModal);
    ensurePlaceVisible(state.trip.places.find((p) => p.id === savedId));
    focusPlaceOnMap(savedId);
    showToast(id ? 'Place updated' : `Added "${name}"`);
  });

  on(el.btnToggleHome, 'click', () => {
    const id = el.placeId.value;
    if (!id) return;
    const next = toggleHomePlace(id);
    if (typeof next === 'boolean') syncHomeToggleBtn(next);
  });

  on(el.btnDeletePlace, 'click', () => {
    const id = el.placeId.value;
    if (!id) return;
    clearTimeout(focusTimer);
    commitTrip((t) => { t.places = t.places.filter((p) => p.id !== id); (t.expenses || []).forEach((x) => { if (x.placeId === id) x.placeId = null; }); });
    closeModal(el.placeModal);
    showToast('Place removed');
  });

  // Expense modal submit & delete
  on(el.expenseFrom, 'focus', () => { activePersonInput = el.expenseFrom; });
  on(el.expenseTo, 'focus', () => { activePersonInput = el.expenseTo; });
  on(el.expenseCurrency, 'change', () => {
    const other = el.expenseCurrency.value === 'OTHER';
    el.expenseCurrencyCustomWrap.classList.toggle('hidden', !other);
    if (other) el.expenseCurrencyCustom.focus();
  });

  on(el.expenseForm, 'submit', (e) => {
    e.preventDefault();
    if (!state.adapter) return showToast('Still connecting — try again in a moment');
    setErr(el.expenseError);
    const id = el.expenseId.value, from = el.expenseFrom.value.trim().slice(0, 30), to = el.expenseTo.value.trim().slice(0, 30), amount = parseFloat(el.expenseAmount.value);
    const isOtherCur = el.expenseCurrency.value === 'OTHER', rawCustomCur = el.expenseCurrencyCustom.value.trim();
    const currency = normalizeCurrency(isOtherCur ? rawCustomCur : el.expenseCurrency.value);
    const err = !from || !to ? 'Enter both names.'
      : from.toLowerCase() === to.toLowerCase() ? '“Who owes” and “Owes whom” must be different.'
      : !(amount > 0) ? 'Amount must be greater than 0.'
      : isOtherCur && !/^[A-Za-z]{2,4}$/.test(rawCustomCur) ? 'Enter a 2–4 letter currency code (e.g. SGD).' : '';
    if (err) return setErr(el.expenseError, err);

    const fields = { from, to, amount, currency, placeId: el.expensePlace.value || null, note: el.expenseNote.value.trim() };
    const newExpId = id || uid('e'), createdAt = Date.now();
    commitTrip((t) => {
      t.expenses = Array.isArray(t.expenses) ? t.expenses : [];
      const existing = id && t.expenses.find((x) => x.id === id);
      if (existing) Object.assign(existing, fields);
      else t.expenses.unshift({ id: newExpId, ...fields, settled: false, createdAt });
    });
    closeModal(el.expenseModal);
    showToast(id ? 'Expense updated' : 'Expense added');
  });

  on(el.btnDeleteExpense, 'click', () => {
    const id = el.expenseId.value;
    if (!id) return;
    commitTrip((t) => { t.expenses = (t.expenses || []).filter((x) => x.id !== id); });
    closeModal(el.expenseModal);
    showToast('Expense removed');
  });

  // Firebase Connect / Share / Disconnect / Clear
  on(el.btnRandomTripId, 'click', () => {
    const base = normalizeTripId(el.fbTripId.value).replace(/-[a-z0-9]{8}$/, '') || 'trip';
    el.fbTripId.value = `${base}-${randomToken(8)}`;
  });
  on(el.btnRandomEncKey, 'click', () => {
    el.fbEncryptionKey.value = [5, 5, 5, 5].map(randomToken).join('-');
  });

  on(el.firebaseForm, 'submit', async (e) => {
    e.preventDefault();
    setErr(el.fbError);
    el.btnFbConnect.disabled = true;
    el.btnFbConnect.textContent = 'Connecting…';
    try {
      const config = parseFirebaseConfigText(el.fbConfig.value), tripId = normalizeTripId(el.fbTripId.value);
      const encKey = el.fbEncryptionKey.value.trim();
      await connectFirebase(config, tripId, encKey);
      el.fbEncryptionKey.value = '';
      closeModal(el.dbModal);
      showToast(`Connected to ${tripId}${encKey ? ' (encrypted)' : ''}`);
    } catch (err) {
      setErr(el.fbError, err?.message || 'Failed to connect to Firebase.');
    } finally {
      el.btnFbConnect.disabled = false;
      el.btnFbConnect.textContent = 'Connect';
    }
  });

  const copyText = async (text, inputEl) => {
    try { await navigator.clipboard.writeText(text); return true; }
    catch { inputEl?.select(); try { return document.execCommand('copy'); } catch { return false; } }
  };

  on(el.btnGenerateShare, 'click', async () => {
    if (!state.connection) return;
    const link = buildInviteUrl(state.connection);
    el.inviteLinkInput.value = link;
    el.clearDbForm.classList.add('hidden');
    el.shareLinkBox.classList.remove('hidden');
    showToast((await copyText(link, el.inviteLinkInput)) ? 'Share link copied!' : 'Share link ready');
  });
  on(el.btnCopyInvite, 'click', async () => { showToast((await copyText(el.inviteLinkInput.value, el.inviteLinkInput)) ? 'Invite link copied!' : 'Select and copy the link'); });

  on(el.btnDisconnectDb, 'click', async () => {
    el.btnDisconnectDb.disabled = true;
    try {
      if (window.location.hash.startsWith('#connect=')) history.replaceState(null, '', window.location.pathname + window.location.search);
      await connectLocal();
      closeModal(el.dbModal);
      showToast('Switched back to Local Mode');
    } finally { el.btnDisconnectDb.disabled = false; }
  });

  on(el.btnClearDb, 'click', () => {
    const open = el.clearDbForm.classList.contains('hidden');
    el.shareLinkBox.classList.add('hidden');
    el.clearDbForm.classList.toggle('hidden', !open);
    if (open) { el.clearDbInput.value = ''; el.btnConfirmClearDb.disabled = true; el.clearDbInput.focus(); }
  });
  on(el.clearDbInput, 'input', () => { el.btnConfirmClearDb.disabled = el.clearDbInput.value.trim() !== el.clearDbTarget.textContent.trim(); });
  on(el.btnCancelClearDb, 'click', () => { el.clearDbForm.classList.add('hidden'); el.clearDbInput.value = ''; el.btnConfirmClearDb.disabled = true; });
  on(el.clearDbForm, 'submit', async (e) => {
    e.preventDefault();
    const expected = el.clearDbTarget.textContent.trim();
    if (!state.connection || el.clearDbInput.value.trim() !== expected) return;
    el.btnConfirmClearDb.disabled = true;
    try {
      resetTripViewState();
      const saved = await commitTrip((t) => Object.assign(t, createEmptyTrip()));
      fitMapToVisible();
      closeModal(el.dbModal);
      if (saved) showToast(`Cleared "${expected}"`);
    } finally { el.btnConfirmClearDb.disabled = el.clearDbInput.value.trim() !== expected; }
  });

  // Backup modal (Export / Import / Clear local)
  const exportTrip = (ext, payload, mime, label) => {
    downloadFile(`${normalizeTripId(state.connection?.tripId || 'trip')}.${ext}`, JSON.stringify(payload, null, 2), mime);
    closeModal(el.backupModal);
    showToast(label);
  };
  on(el.btnExportJson, 'click', () => exportTrip('json', state.trip, 'application/json', 'Exported trip JSON'));
  on(el.btnExportGeojson, 'click', () => exportTrip('geojson', tripToGeoJson(state.trip), 'application/geo+json', 'Exported GeoJSON'));

  on(el.inputImportFile, 'change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const imported = parseImportedFile(await file.text(), state.userName);
      let summary = null;
      const saved = await commitTrip((t) => { summary = mergeImportedData(t, imported); });
      fitMapToVisible();
      closeModal(el.backupModal);
      if (saved && summary) {
        const parts = [];
        if (summary.addedPlaces) parts.push(plural(summary.addedPlaces, 'place'));
        if (summary.addedGroups) parts.push(plural(summary.addedGroups, 'group'));
        if (summary.addedExpenses) parts.push(plural(summary.addedExpenses, 'expense'));
        const skipped = summary.skippedPlaces + summary.skippedExpenses;
        if (parts.length) showToast(`Imported ${parts.join(', ')}${skipped ? ` (${skipped} already existed)` : ''}`);
        else showToast('Nothing new to import (all items already exist)');
      }
    } catch (err) {
      showToast(err?.message || 'Could not import file');
    } finally { el.inputImportFile.value = ''; }
  });

  on(el.btnClearTrip, 'click', () => {
    if (state.connection || !window.confirm('Clear local storage? This removes your locally saved trip in this browser.')) return;
    clearLocalTrip();
    resetTripViewState();
    latestRemoteTrip = null;
    state.trip = createEmptyTrip();
    renderAll();
    fitMapToVisible();
    closeModal(el.backupModal);
    showToast('Cleared local storage');
  });
}

// ---------- Boot ----------

async function boot() {
  loadSavedPanelSizes();
  wireEvents();

  const mapReady = initMap().then(() => { renderMap(); fitMapToVisible(); });
  const hasInviteHash = window.location.hash.startsWith('#connect=');
  const invite = readInviteFromHash();
  if (hasInviteHash) {
    history.replaceState(null, '', window.location.pathname + window.location.search);
    if (invite) {
      try {
        await connectFirebase(invite.config, invite.tripId, invite.encryptionKey || '', { allowCreate: false });
        showToast(`Joined shared trip "${invite.tripId}"`);
        return await mapReady;
      } catch (err) {
        console.error('Invite link connect failed:', err);
      }
    }
    showToast('This link is expired.', 4200);
  }
  const saved = getSavedConnection();
  if (saved) {
    try { await connectFirebase(saved.config, saved.tripId, saved.encryptionKey || '', { allowCreate: false }); return await mapReady; }
    catch (err) {
      console.error('Saved Firebase connect failed:', err);
      const expired = isExpiredLinkErr(err);
      if (expired) saveConnection(null);
      if (!hasInviteHash) showToast(expired ? 'This link is expired.' : 'Could not reach Firebase — opened Local Mode', 4200);
    }
  }
  await connectLocal();
  await mapReady;
}

boot();
