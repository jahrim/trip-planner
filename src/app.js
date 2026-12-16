import {
  parseGoogleMapsInput, buildGoogleMapsLink, buildGoogleMapsRouteLink, searchOsmPlaces, reverseGeocode,
} from './gmaps.js';
import { isGroupForToday, getGroupDayDelta } from './dates.js';
import { COMMON_CURRENCIES, formatMoney, getDefaultCurrency, normalizeCurrency, summarizeExpenses } from './expenses.js';
import { CATEGORIES, GROUP_COLORS, getCategory, getGroupColor, pickNextGroupColor, createEmptyTrip } from './sampleData.js';
import {
  LocalStorageAdapter, FirebaseAdapter, parseFirebaseConfigText, normalizeTripId, buildInviteUrl,
  readInviteFromHash, getSavedConnection, saveConnection, clearLocalTrip, getTripUserKey,
  hasSavedUserName, getSavedUserName, saveUserName, tripToGeoJson, parseImportedFile,
} from './storage.js';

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
  filtersVisible: false,
  searchFilter: '',
  selectedPlaceId: null,
  dropPinMode: false,
  sidebarCollapsed: true,
  sidebarWidth: null,
  sheetHeight: null,
  openPopupPlaceId: null,
  draggedPlaceId: null,
};

let map = null, searchTimer = null, toastTimer = null, focusTimer = null, resizeTimer = null;
let searchSeq = 0, placeModalToken = 0;
let lastSearchResults = [], activePersonInput = null, userModalOnboarding = false;
const markerById = new Map();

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
  const draft = structuredClone(state.trip);
  mutator(draft);
  state.trip = draft;
  renderAll();
  if (!state.adapter) return true;
  try {
    await state.adapter.save(draft);
    return true;
  } catch (err) {
    console.error('Save failed:', err);
    showToast(`Save failed: ${err.message || err}`);
    return false;
  }
}

function resetFilters() {
  state.activeGroupFilter = 'all';
  state.activeCategoryFilter = 'all';
  state.searchFilter = '';
  el.smartInput.value = '';
  el.btnClearSearch.classList.add('hidden');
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
    const q = normText(state.searchFilter);
    const gMap = new Map(state.trip.groups.map((g) => [g.id, g.name]));
    list = list.filter((p) =>
      normText([p.name, p.notes, getCategory(p.category).label, gMap.get(p.groupId) || 'inbox', p.addedBy].join(' ')).includes(q)
    );
  }
  const rank = new Map(getSortedGroups().map((g, i) => [g.id, (isGroupForToday(g.name) ? 0 : 10000) + i]));
  return list.sort((a, b) => ((rank.get(a.groupId) ?? 99999) - (rank.get(b.groupId) ?? 99999)) || (a.order - b.order));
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

  map.on('click', (e) => {
    clearTimeout(focusTimer);
    if (!state.dropPinMode || e.originalEvent?.target?.closest('.custom-pin-wrap, .maplibregl-popup, .maplibregl-ctrl')) return;
    setDropPinMode(false);
    openAddAtCoords(e.lngLat.lat, e.lngLat.lng);
  });
  map.on('contextmenu', (e) => {
    if (document.body.classList.contains('resizing-sidebar') || e.originalEvent?.target?.closest('.custom-pin-wrap, .maplibregl-popup, .maplibregl-ctrl')) return;
    openAddAtCoords(e.lngLat.lat, e.lngLat.lng);
  });
}

function setDropPinMode(on) {
  state.dropPinMode = on;
  el.btnDropPin.classList.toggle('drop-active', on);
  el.dropPinBanner.classList.toggle('hidden', !on);
  el.mapCanvas.classList.toggle('crosshair', on);
}

const getMapBias = () => (map && map.getZoom() >= 6 ? map.getCenter() : null);

async function openAddAtCoords(lat, lng) {
  openPlaceModal({ lat: +lat.toFixed(6), lng: +lng.toFixed(6), groupId: activeGroupOrNull() });
  const token = placeModalToken;
  const guessed = await reverseGeocode(lat, lng);
  if (token === placeModalToken && guessed && !el.placeName.value.trim() && !el.placeModal.classList.contains('hidden')) el.placeName.value = guessed;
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
  if (map && !immediate) {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => map.resize(), 260);
  }
}

function getRatingStats(place) {
  const ratings = place.ratings && typeof place.ratings === 'object' ? place.ratings : {};
  const entries = Object.entries(ratings).filter(([, v]) => Number.isFinite(+v) && +v >= 0 && +v <= 5);
  const count = entries.length;
  const avg = count ? entries.reduce((s, [, v]) => s + +v, 0) / count : null;
  const formatted = avg !== null ? String(+avg.toFixed(1)) : '';
  const myScore = Object.hasOwn(ratings, state.userName) ? +ratings[state.userName] : null;
  const tooltip = count
    ? `${formatted}/5 (${count} ${count === 1 ? 'vote' : 'votes'}): ${entries.map(([u, s]) => `${u} ${s}★`).join(', ')}`
    : 'Not rated yet';
  return { count, avg, formatted, myScore, tooltip };
}

function closeOtherPopups(keepId = null) {
  for (const [id, entry] of markerById) {
    if (id !== keepId && entry.popup.isOpen()) entry.popup.remove();
  }
}

function renderMap() {
  if (!map) return;
  const reopenId = state.openPopupPlaceId;
  for (const { marker } of markerById.values()) marker.remove();
  markerById.clear();

  const { stopNumberById, todayGroupIds } = getGroupMeta();
  for (const place of getVisiblePlaces()) {
    const color = getGroupColor(state.trip.groups, place.groupId);
    const cat = getCategory(place.category);
    const stopNum = stopNumberById.get(place.id);
    const group = state.trip.groups.find((g) => g.id === place.groupId);
    const isToday = Boolean(place.groupId && todayGroupIds.has(place.groupId));
    const stats = getRatingStats(place);
    const starDisplay = stats.myScore !== null ? stats.myScore : Math.round(stats.avg || 0);
    const starsHtml = [1, 2, 3, 4, 5]
      .map((n) => `<button type="button" class="rate-star-btn ${n <= starDisplay ? 'filled' : ''}" data-score="${n}" title="Rate ${n}/5" aria-label="Rate ${n} out of 5">★</button>`)
      .join('');

    const popupHtml = `
      <div class="popup-box" data-place-id="${esc(place.id)}">
        <div class="popup-title">${cat.icon} ${esc(place.name)}</div>
        <div class="popup-sub">${group ? `${stopNum ? `#${stopNum} · ` : ''}${esc(group.name)}` : 'Inbox'}${place.time ? ` · ${esc(place.time)}` : ''}${place.addedBy ? ` · ${esc(place.addedBy)}` : ''}</div>
        ${place.notes ? `<div class="popup-notes">${esc(place.notes)}</div>` : ''}
        <div class="popup-actions">
          <button class="mini-btn popup-vote-toggle" type="button" title="${esc(stats.tooltip)}">${stats.count ? `★ ${stats.formatted}` : '★ Vote'}</button>
          <a class="mini-btn" href="${esc(buildGoogleMapsLink(place))}" target="_blank" rel="noopener noreferrer">↗ Maps</a>
          <button class="mini-btn popup-edit-btn" type="button">✎ Edit</button>
        </div>
        <div class="popup-rating hidden">
          <button type="button" class="rate-zero-btn ${stats.myScore === 0 ? 'active' : ''}" data-score="0" title="Rate 0/5">0</button>
          ${starsHtml}
          <span class="popup-rating-avg">${stats.myScore !== null ? `Yours: ${stats.myScore}` : '0–5'}</span>
        </div>
      </div>`;

    const pinEl = document.createElement('div');
    pinEl.className = `custom-pin-wrap ${isToday ? 'is-today' : ''}`;
    pinEl.innerHTML = `<div class="custom-pin" style="background:${color}"><span class="custom-pin-inner">${esc(cat.icon)}</span></div>${stopNum ? `<span class="custom-pin-num">${esc(stopNum)}</span>` : ''}`;

    const popup = new maplibregl.Popup({ offset: [0, -34], maxWidth: '280px', focusAfterOpen: false }).setHTML(popupHtml);
    popup.on('open', () => { state.openPopupPlaceId = place.id; });
    popup.on('close', () => { if (state.openPopupPlaceId === place.id) state.openPopupPlaceId = null; });

    const marker = new maplibregl.Marker({ element: pinEl, anchor: 'bottom' })
      .setLngLat([place.lng, place.lat])
      .setPopup(popup)
      .addTo(map);
    if (isToday) marker.getElement().style.zIndex = '10';

    pinEl.addEventListener('click', () => {
      clearTimeout(focusTimer);
      state.selectedPlaceId = place.id;
      highlightSelectedCard();
      closeOtherPopups(place.id);
    });
    markerById.set(place.id, { marker, popup });
  }

  if (reopenId && markerById.has(reopenId)) {
    state.openPopupPlaceId = reopenId;
    const entry = markerById.get(reopenId);
    if (!entry.popup.isOpen()) entry.marker.togglePopup();
  }
}

const getMapPadding = () => ({
  top: 64,
  bottom: isMobile() && !state.sidebarCollapsed ? (el.sidebar?.offsetHeight || 0) + 40 : 52,
  left: 52,
  right: 52,
});

function fitMapToVisible() {
  if (!map) return;
  const visible = getVisiblePlaces();
  if (!visible.length) return map.jumpTo({ center: [10, 20], zoom: 2 });
  if (visible.length === 1) return map.flyTo({ center: [visible[0].lng, visible[0].lat], zoom: 15, duration: 600, padding: getMapPadding() });
  const bounds = new maplibregl.LngLatBounds();
  for (const p of visible) bounds.extend([p.lng, p.lat]);
  map.fitBounds(bounds, { padding: getMapPadding(), maxZoom: 15, duration: 500 });
}

function focusPlaceOnMap(placeId) {
  const place = state.trip.places.find((p) => p.id === placeId);
  if (!place || !map) return;
  state.selectedPlaceId = placeId;
  highlightSelectedCard();
  map.flyTo({ center: [place.lng, place.lat], zoom: Math.max(map.getZoom(), 14), duration: 500, padding: getMapPadding() });
  clearTimeout(focusTimer);
  focusTimer = setTimeout(() => {
    closeOtherPopups(placeId);
    const entry = markerById.get(placeId);
    if (entry && !entry.popup.isOpen()) entry.marker.togglePopup();
  }, 260);
}

// ---------- UI Rendering ----------

function setActivePanel(panel) {
  state.activePanel = panel === 'expenses' ? 'expenses' : 'plan';
  const exp = state.activePanel === 'expenses';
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
  el.menuConnectedDot.classList.toggle('hidden', !fb);
  el.btnConnectDb.classList.toggle('connected-item', fb);
  el.connectDot.classList.toggle('hidden', !fb);
  el.connectIcon.classList.toggle('hidden', fb);
  el.connectLabel.textContent = fb ? state.connection.tripId : 'Connect';
  el.btnConnectDb.title = fb ? `Connected (${state.connection.config.projectId} / ${state.connection.tripId})` : 'Connect to a database';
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

function renderPlacesList() {
  const visible = getVisiblePlaces();
  if (!visible.length) {
    el.placesList.innerHTML = state.searchFilter
      ? `<div class="empty-state"><strong>No saved matches for “${esc(state.searchFilter)}”</strong>Press <strong>Add</strong> (or Enter) to search OpenStreetMap and add it.</div>`
      : '<div class="empty-state"><strong>No places yet</strong>Search, paste a URL, or drop a pin.</div>';
    return;
  }

  const draggable = state.activeGroupFilter !== 'all' && state.activeGroupFilter !== 'unassigned' && state.activeCategoryFilter === 'all' && !state.searchFilter;
  const { stopNumberById, todayGroupIds } = getGroupMeta();

  el.placesList.innerHTML = visible.map((p) => {
    const color = getGroupColor(state.trip.groups, p.groupId);
    const cat = getCategory(p.category);
    const isToday = Boolean(p.groupId && todayGroupIds.has(p.groupId));
    const stopNum = stopNumberById.get(p.id);
    const stats = getRatingStats(p);
    const meta = [
      p.time ? `<span class="meta-pill">${esc(p.time)}</span>` : '',
      stats.count ? `<span class="score-chip" title="${esc(stats.tooltip)}"><span class="star-icon">★</span> ${stats.formatted}</span>` : '',
    ].filter(Boolean).join('');

    return `<article class="place-card ${state.selectedPlaceId === p.id ? 'selected' : ''} ${isToday ? 'is-today' : ''}" style="border-left-color:${esc(color)}" data-place-id="${esc(p.id)}" draggable="${draggable}">
      <div class="place-card-top"><div class="place-title-group">
        <span class="stop-badge" style="background:${esc(color)}">${stopNum ? `<span>${stopNum}</span>` : ''}<span class="stop-badge-icon">${cat.icon}</span></span>
        <div class="place-header-col">
          <div class="place-name">${esc(p.name)}</div>
          ${meta ? `<div class="place-meta">${meta}</div>` : ''}
          ${p.notes ? `<p class="place-notes">${esc(p.notes)}</p>` : ''}
        </div>
      </div></div>
    </article>`;
  }).join('');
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

  const placeById = new Map(state.trip.places.map((p) => [p.id, p]));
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

function renderFilterToggle() {
  const v = state.filtersVisible;
  el.planFilters.classList.toggle('hidden', !v);
  el.btnToggleFilters.classList.toggle('active', v);
  el.btnToggleFilters.setAttribute('aria-pressed', String(v));
  el.btnToggleFilters.title = v ? 'Hide filters' : 'Show filters';
  el.btnToggleFilters.setAttribute('aria-label', v ? 'Hide filters' : 'Show filters');
  el.filterActiveDot.classList.toggle('hidden', v || (state.activeGroupFilter === 'all' && state.activeCategoryFilter === 'all'));
}

function renderAll() {
  renderTopbar();
  renderGroupTabs();
  renderCategoryBar();
  renderFilterToggle();
  renderPlacesList();
  renderExpenses();
  renderMap();
}

// ---------- Mutations & Modals ----------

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
  const curSet = new Set(currencies.map(normalizeCurrency));
  const matches = (state.trip.expenses || []).filter(
    (e) => !e.settled && ((e.from === a && e.to === b) || (e.from === b && e.to === a)) && curSet.has(normalizeCurrency(e.currency))
  );
  if (!matches.length) return;
  const n = matches.length;
  if (!window.confirm(`Settle "${a} owes ${b}${summary ? ` (${summary})` : ''}"?\nThis will mark ${n} individual expense${n === 1 ? '' : 's'} as paid.`)) return;
  const ids = new Set(matches.map((e) => e.id));
  commitTrip((t) => { for (const e of t.expenses || []) if (ids.has(e.id)) e.settled = true; });
  showToast(`Settled ${n} expense${n === 1 ? '' : 's'}`);
}

function getKnownPeople() {
  const names = new Set();
  const add = (n) => { if (n && n !== 'User') names.add(n); };
  add(state.userName);
  for (const p of state.trip.places || []) {
    add(p.addedBy);
    if (p.ratings) for (const u of Object.keys(p.ratings)) add(u);
  }
  for (const e of state.trip.expenses || []) { if (e.from) names.add(e.from); if (e.to) names.add(e.to); }
  return [...names].sort(cmpAlpha);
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
  el.expenseError.classList.add('hidden');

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
      const token = placeModalToken;
      if (map) map.flyTo({ center: [parsed.lng, parsed.lat], zoom: 15, duration: 500, padding: getMapPadding() });
      if (!parsed.name) {
        const guessed = await reverseGeocode(parsed.lat, parsed.lng);
        if (token === placeModalToken && guessed && !el.placeName.value.trim() && !el.placeModal.classList.contains('hidden')) el.placeName.value = guessed;
      }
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
  el.fbError.classList.add('hidden');
  el.shareLinkBox.classList.add('hidden');
  el.clearDbForm.classList.add('hidden');
  const fb = state.connection?.provider === 'firebase';
  el.dbModalTitle.textContent = fb ? 'Database' : 'Connect Database';
  el.dbConnectedView.classList.toggle('hidden', !fb);
  el.dbConnectView.classList.toggle('hidden', fb);
  if (fb) {
    const { tripId, config } = state.connection;
    el.connectedMeta.textContent = config?.projectId ? `(${tripId} · ${config.projectId})` : `(${tripId})`;
    el.clearDbTarget.textContent = tripId;
    el.clearDbInput.value = '';
    el.clearDbInput.placeholder = tripId;
    el.btnConfirmClearDb.disabled = true;
    el.inviteLinkInput.value = buildInviteUrl(state.connection);
  }
  el.dbModal.classList.remove('hidden');
}

async function connectLocal() {
  if (state.adapter) { try { await state.adapter.disconnect(); } catch {} }
  state.connection = null;
  state.userName = getSavedUserName('local');
  saveConnection(null);
  state.adapter = new LocalStorageAdapter();
  await state.adapter.connect((trip) => { state.trip = trip; renderAll(); });
  fitMapToVisible();
}

async function connectFirebase(config, tripId) {
  const cleanId = normalizeTripId(tripId);
  const next = new FirebaseAdapter(config, cleanId);
  await next.connect((trip) => { state.trip = trip; renderAll(); });
  if (state.adapter) { try { await state.adapter.disconnect(); } catch {} }
  state.adapter = next;
  state.connection = { provider: 'firebase', tripId: cleanId, config };
  const key = getTripUserKey(state.connection);
  state.userName = getSavedUserName(key);
  saveConnection(state.connection);
  renderAll();
  fitMapToVisible();
  if (!hasSavedUserName(key)) { closeModal(el.dbModal); openUserModal(true); }
}

function downloadFile(filename, content, mime = 'application/json') {
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  Object.assign(document.createElement('a'), { href: url, download: filename }).click();
  URL.revokeObjectURL(url);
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
    let dragging = false, moved = false, ended = false, rafId = null;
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
        if (map && rafId === null) rafId = requestAnimationFrame(() => { rafId = null; map.resize(); });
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
      if (rafId !== null) cancelAnimationFrame(rafId);

      if (dragging) {
        document.body.classList.remove('resizing-sidebar');
        handleEl.classList.remove('dragging');
        savePanelSizes();
        if (map && !mobile) map.resize();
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
  attachPanelResizeDrag(el.btnDrawerHandle, () => setSidebarCollapsed(!state.sidebarCollapsed));

  const onViewportResize = () => {
    if (Number.isFinite(state.sidebarWidth)) applySidebarWidth(state.sidebarWidth, { persist: false });
    if (Number.isFinite(state.sheetHeight)) applySheetHeight(state.sheetHeight, { persist: false });
    map?.resize();
  };
  window.addEventListener('resize', onViewportResize);
  window.visualViewport?.addEventListener('resize', onViewportResize);

  // Swipe gestures on sidebar & collapsed map edge
  let tx = null, ty = null, tScroll = null, tStartScrollTop = 0;
  el.sidebar.addEventListener('touchstart', (e) => {
    if (document.body.classList.contains('resizing-sidebar') || e.touches.length !== 1 || e.target.closest('input, textarea, select, .search-dropdown, .group-tabs, .category-bar, .drawer-handle')) {
      tx = ty = tScroll = null;
      return;
    }
    tx = e.touches[0].clientX; ty = e.touches[0].clientY;
    tScroll = e.target.closest('.places-list, .expenses-scroll');
    tStartScrollTop = tScroll ? tScroll.scrollTop : 0;
  }, { passive: true });
  el.sidebar.addEventListener('touchcancel', () => { tx = ty = tScroll = null; }, { passive: true });
  el.sidebar.addEventListener('touchend', (e) => {
    if (tx === null) return;
    const dx = e.changedTouches[0].clientX - tx, dy = e.changedTouches[0].clientY - ty;
    const scrollEl = tScroll, startTop = tStartScrollTop;
    tx = ty = tScroll = null;
    if (isMobile()
      ? (!scrollEl || (startTop <= 2 && scrollEl.scrollTop <= 2)) && dy > 70 && Math.abs(dx) < 50 && dy > Math.abs(dx) * 1.5
      : dx < -65 && Math.abs(dy) < 50 && -dx > Math.abs(dy) * 1.5) {
      setSidebarCollapsed(true);
    }
  }, { passive: true });

  let ex = null, ey = null;
  el.mapStage.addEventListener('touchstart', (e) => {
    if (!state.sidebarCollapsed || e.touches.length !== 1 || e.target.closest('.drawer-handle, .map-toolbar, .maplibregl-popup')) {
      ex = ey = null;
      return;
    }
    const t = e.touches[0];
    if (isMobile() ? t.clientY >= window.innerHeight - 48 : t.clientX <= 36) { ex = t.clientX; ey = t.clientY; }
  }, { passive: true });
  el.mapStage.addEventListener('touchcancel', () => { ex = ey = null; }, { passive: true });
  el.mapStage.addEventListener('touchend', (e) => {
    if (ex === null) return;
    const dx = e.changedTouches[0].clientX - ex, dy = e.changedTouches[0].clientY - ey;
    ex = ey = null;
    if (isMobile() ? dy < -50 && Math.abs(dx) < 60 && -dy > Math.abs(dx) * 1.5 : dx > 55 && Math.abs(dy) < 50 && dx > Math.abs(dy) * 1.5) {
      setSidebarCollapsed(false);
    }
  }, { passive: true });

  // Delegated popup actions (capture phase so map popup handlers cannot swallow clicks)
  el.mapCanvas.addEventListener('click', (e) => {
    const box = e.target.closest('.popup-box');
    const placeId = box?.dataset.placeId;
    if (!placeId) return;
    if (e.target.closest('.popup-vote-toggle')) {
      box.querySelector('.popup-rating')?.classList.toggle('hidden');
      return;
    }
    const rateBtn = e.target.closest('.rate-zero-btn, .rate-star-btn');
    if (rateBtn) {
      setRating(placeId, +rateBtn.dataset.score);
      return;
    }
    if (e.target.closest('.popup-edit-btn')) {
      const target = state.trip.places.find((p) => p.id === placeId);
      if (target) openPlaceModal(target);
    }
  }, true);

  // Delegated list & bar clicks
  el.groupTabs.addEventListener('mousedown', (e) => {
    if (document.activeElement === el.groupNameInput && e.target.closest('.group-tab')) e.preventDefault();
  });
  el.groupTabs.addEventListener('click', (e) => {
    const btn = e.target.closest('.group-tab');
    if (!btn) return;
    const next = btn.dataset.groupFilter;
    if (document.activeElement === el.groupNameInput) el.groupNameInput.blur();
    state.activeGroupFilter = next;
    renderAll();
    fitMapToVisible();
  });

  el.categoryBar.addEventListener('click', (e) => {
    const btn = e.target.closest('.cat-chip');
    if (!btn) return;
    state.activeCategoryFilter = btn.dataset.cat;
    renderAll();
  });

  el.placesList.addEventListener('click', (e) => {
    if (e.target.closest('button, a')) return;
    const card = e.target.closest('.place-card');
    if (!card) return;
    if (isMobile()) setSidebarCollapsed(true);
    focusPlaceOnMap(card.dataset.placeId);
  });

  el.placesList.addEventListener('dragstart', (e) => {
    const card = e.target.closest('.place-card[draggable="true"]');
    if (!card) return;
    state.draggedPlaceId = card.dataset.placeId;
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', state.draggedPlaceId);
    }
    card.classList.add('dragging');
  });
  el.placesList.addEventListener('dragend', () => {
    state.draggedPlaceId = null;
    el.placesList.querySelectorAll('.dragging, .drag-over').forEach((c) => c.classList.remove('dragging', 'drag-over'));
  });
  el.placesList.addEventListener('dragover', (e) => {
    const card = e.target.closest('.place-card[draggable="true"]');
    if (!card || !state.draggedPlaceId || state.draggedPlaceId === card.dataset.placeId) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    card.classList.add('drag-over');
  });
  el.placesList.addEventListener('dragleave', (e) => {
    const card = e.target.closest('.place-card');
    if (card && !card.contains(e.relatedTarget)) card.classList.remove('drag-over');
  });
  el.placesList.addEventListener('drop', (e) => {
    const card = e.target.closest('.place-card[draggable="true"]');
    if (!card) return;
    e.preventDefault();
    card.classList.remove('drag-over');
    const draggedId = state.draggedPlaceId;
    state.draggedPlaceId = null;
    if (draggedId && draggedId !== card.dataset.placeId) {
      reorderPlaceBefore(state.activeGroupFilter, draggedId, card.dataset.placeId);
    }
  });

  el.expensesSummary.addEventListener('click', (e) => {
    const btn = e.target.closest('.debt-settle-btn');
    if (!btn) return;
    settlePairExpenses(btn.dataset.from, btn.dataset.to, (btn.dataset.currencies || '').split(',').filter(Boolean), btn.dataset.summary || '');
  });

  el.expensesList.addEventListener('click', (e) => {
    const settle = e.target.closest('.settle-btn');
    if (settle) return commitTrip((t) => { const x = t.expenses?.find((i) => i.id === settle.dataset.expenseId); if (x) x.settled = !x.settled; });
    const pill = e.target.closest('.expense-place-pill');
    if (pill) {
      if (state.activeGroupFilter !== 'all' || state.activeCategoryFilter !== 'all' || state.searchFilter) { resetFilters(); renderAll(); }
      if (isMobile()) setSidebarCollapsed(true);
      focusPlaceOnMap(pill.dataset.placeId);
      return;
    }
    const card = e.target.closest('.expense-card');
    const target = card && (state.trip.expenses || []).find((x) => x.id === card.dataset.expenseId);
    if (target) openExpenseModal(target);
  });

  el.expensePeopleChips.addEventListener('click', (e) => {
    const btn = e.target.closest('.person-chip');
    if (!btn) return;
    const target = activePersonInput || el.expenseFrom;
    target.value = btn.dataset.person;
    if (target === el.expenseFrom && !el.expenseTo.value.trim()) { activePersonInput = el.expenseTo; el.expenseTo.focus(); }
    else el.expenseAmount.focus();
  });

  el.searchResults.addEventListener('click', (e) => {
    const btn = e.target.closest('.search-item');
    const item = btn && lastSearchResults[+btn.dataset.idx];
    if (!item) return;
    clearSearchInput();
    openPlaceModal({ name: item.name, lat: +item.lat.toFixed(6), lng: +item.lng.toFixed(6), groupId: activeGroupOrNull() });
    if (map) map.flyTo({ center: [item.lng, item.lat], zoom: 15, duration: 500, padding: getMapPadding() });
  });

  // Menu popover & modals
  el.btnSettingsMenu.addEventListener('click', (e) => { e.stopPropagation(); setSettingsMenuOpen(el.settingsPopover.classList.contains('hidden')); });
  el.tabPlan.addEventListener('click', () => { clearTimeout(focusTimer); setActivePanel('plan'); setSettingsMenuOpen(false); });
  el.tabExpenses.addEventListener('click', () => { clearTimeout(focusTimer); setActivePanel('expenses'); setSettingsMenuOpen(false); });
  el.btnUser.addEventListener('click', () => { setSettingsMenuOpen(false); openUserModal(false); });
  el.btnConnectDb.addEventListener('click', () => { setSettingsMenuOpen(false); openDbModal(); });
  el.btnBackup.addEventListener('click', () => {
    setSettingsMenuOpen(false);
    const connected = Boolean(state.connection);
    el.btnClearTrip.disabled = connected;
    el.btnClearTrip.title = connected ? 'Only clears local browser storage — disconnect first' : 'Clear locally saved trip in this browser';
    el.backupModal.classList.remove('hidden');
  });

  el.userForm.addEventListener('submit', (e) => {
    e.preventDefault();
    state.userName = saveUserName(el.userNameInput.value, getTripUserKey(state.connection));
    closeModal(el.userModal);
    renderAll();
  });
  el.btnUserCancel.addEventListener('click', dismissUserModal);
  el.btnUserModalClose.addEventListener('click', dismissUserModal);
  bindBackdropClose(el.userModal, dismissUserModal);

  el.btnAddExpense.addEventListener('click', () => openExpenseModal());
  el.expenseSort.addEventListener('change', () => { state.expenseSort = el.expenseSort.value === 'relevance' ? 'relevance' : 'insertion'; renderExpenses(); });

  document.addEventListener('pointerdown', (e) => {
    if (!e.target.closest('.menu-anchor')) setSettingsMenuOpen(false);
    if (!e.target.closest('.add-panel')) hideSearchResults();
  });

  // Smart search / URL bar & filters
  el.btnSmartAdd.addEventListener('click', handleSmartAdd);
  el.btnToggleFilters.addEventListener('click', () => { state.filtersVisible = !state.filtersVisible; renderFilterToggle(); });
  el.btnClearSearch.addEventListener('click', () => { clearSearchInput(); el.smartInput.focus(); });
  el.smartInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); handleSmartAdd(); }
    else if (e.key === 'Escape') {
      if (!el.searchResults.classList.contains('hidden')) { e.stopPropagation(); hideSearchResults(); }
      else if (el.smartInput.value) { e.stopPropagation(); clearSearchInput(); }
    }
  });
  el.smartInput.addEventListener('input', () => {
    showSmartFeedback('');
    const val = el.smartInput.value.trim();
    el.btnClearSearch.classList.toggle('hidden', !el.smartInput.value);
    clearTimeout(searchTimer);
    const seq = ++searchSeq;
    const nextFilter = val && !isUrlOrCoords(val) ? val : '';
    if (state.searchFilter !== nextFilter) { state.searchFilter = nextFilter; renderPlacesList(); renderMap(); }
    if (!val || isUrlOrCoords(val) || val.length < 3 || getVisiblePlaces().length) return hideSearchResults();
    searchTimer = setTimeout(async () => {
      const results = await searchOsmPlaces(val, getMapBias());
      if (seq === searchSeq && el.smartInput.value.trim() === val && !getVisiblePlaces().length) renderSearchResults(results);
    }, 320);
  });

  // Groups
  el.btnAddGroup.addEventListener('click', () => {
    const used = new Set(state.trip.groups.map((g) => g.name));
    let n = state.trip.groups.length + 1;
    while (used.has(`Group ${n}`)) n++;
    const id = uid('group');
    state.activeGroupFilter = id;
    commitTrip((t) => t.groups.push({ id, name: `Group ${n}`, color: pickNextGroupColor(t.groups) }));
    showToast(`Added Group ${n}`);
  });
  el.groupHeaderDot.addEventListener('click', () => {
    const gid = state.activeGroupFilter;
    commitTrip((t) => { const g = t.groups.find((x) => x.id === gid); if (g) g.color = GROUP_COLORS[(GROUP_COLORS.indexOf(g.color) + 1) % GROUP_COLORS.length]; });
  });
  el.groupNameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); el.groupNameInput.blur(); }
    else if (e.key === 'Escape') {
      e.stopPropagation();
      const g = state.trip.groups.find((x) => x.id === state.activeGroupFilter);
      if (g) el.groupNameInput.value = g.name;
      el.groupNameInput.blur();
    }
  });
  el.groupNameInput.addEventListener('change', () => {
    const gid = state.activeGroupFilter, name = el.groupNameInput.value.trim();
    const cur = state.trip.groups.find((x) => x.id === gid);
    if (!cur) return;
    if (!name) { el.groupNameInput.value = cur.name; return; }
    if (name !== cur.name) commitTrip((t) => { const g = t.groups.find((x) => x.id === gid); if (g) g.name = name; });
  });
  el.btnDeleteGroup.addEventListener('click', () => {
    const gid = state.activeGroupFilter, group = state.trip.groups.find((g) => g.id === gid);
    if (!group || !window.confirm(`Remove "${group.name}"? Its places will be moved to Inbox.`)) return;
    state.activeGroupFilter = 'all';
    commitTrip((t) => {
      t.groups = t.groups.filter((g) => g.id !== gid);
      t.places.forEach((p) => { if (p.groupId === gid) p.groupId = null; });
    });
    showToast(`Removed ${group.name}`);
  });

  // Map toolbar & global modals/keys
  el.btnDropPin.addEventListener('click', () => setDropPinMode(!state.dropPinMode));
  el.btnCancelDrop.addEventListener('click', () => setDropPinMode(false));
  el.btnFitBounds.addEventListener('click', fitMapToVisible);

  document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => { const m = document.getElementById(b.dataset.close); if (m) closeModal(m); }));
  [el.placeModal, el.expenseModal, el.dbModal, el.backupModal].forEach((m) => bindBackdropClose(m, () => closeModal(m)));

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      [el.placeModal, el.expenseModal, el.dbModal, el.backupModal].forEach(closeModal);
      setSettingsMenuOpen(false);
      if (!el.userModal.classList.contains('hidden')) dismissUserModal();
      closeOtherPopups();
      return setDropPinMode(false);
    }
    const active = document.activeElement;
    const tag = active?.tagName;
    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT' && !active?.isContentEditable && !document.querySelector('.modal-backdrop:not(.hidden)') && !e.metaKey && !e.ctrlKey && !e.altKey && (e.key === 'b' || e.key === 'B')) {
      setSidebarCollapsed(!state.sidebarCollapsed);
    }
  });

  // Place modal submit & delete
  el.placeForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const id = el.placeId.value, name = el.placeName.value.trim(), lat = parseFloat(el.placeLat.value), lng = parseFloat(el.placeLng.value);
    if (!name || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return showToast('Enter a valid name and coordinates (lat -90..90, lng -180..180)');
    }
    const fields = { name, lat, lng, groupId: el.placeGroup.value || null, category: el.placeCategory.value || 'sight', time: el.placeTime.value.trim(), sourceUrl: el.placeUrl.value.trim(), notes: el.placeNotes.value.trim() };
    let savedId = id;
    commitTrip((t) => {
      const existing = id && t.places.find((p) => p.id === id);
      if (existing) {
        const moved = existing.groupId !== fields.groupId;
        Object.assign(existing, fields);
        if (moved) existing.order = t.places.filter((p) => p.groupId === fields.groupId && p.id !== id).length;
      } else {
        savedId = uid('p');
        t.places.push({ id: savedId, ...fields, order: t.places.filter((p) => p.groupId === fields.groupId).length, addedBy: state.userName, ratings: {} });
      }
    });
    closeModal(el.placeModal);
    focusPlaceOnMap(savedId);
    showToast(id ? 'Place updated' : `Added "${name}"`);
  });

  el.btnDeletePlace.addEventListener('click', () => {
    const id = el.placeId.value;
    if (!id) return;
    clearTimeout(focusTimer);
    commitTrip((t) => {
      t.places = t.places.filter((p) => p.id !== id);
      (t.expenses || []).forEach((x) => { if (x.placeId === id) x.placeId = null; });
    });
    closeModal(el.placeModal);
    showToast('Place removed');
  });

  // Expense modal submit & delete
  el.expenseFrom.addEventListener('focus', () => { activePersonInput = el.expenseFrom; });
  el.expenseTo.addEventListener('focus', () => { activePersonInput = el.expenseTo; });
  el.expenseCurrency.addEventListener('change', () => {
    const other = el.expenseCurrency.value === 'OTHER';
    el.expenseCurrencyCustomWrap.classList.toggle('hidden', !other);
    if (other) el.expenseCurrencyCustom.focus();
  });

  el.expenseForm.addEventListener('submit', (e) => {
    e.preventDefault();
    el.expenseError.classList.add('hidden');
    const id = el.expenseId.value, from = el.expenseFrom.value.trim().slice(0, 30), to = el.expenseTo.value.trim().slice(0, 30), amount = parseFloat(el.expenseAmount.value);
    const isOtherCur = el.expenseCurrency.value === 'OTHER';
    const rawCustomCur = el.expenseCurrencyCustom.value.trim();
    const currency = normalizeCurrency(isOtherCur ? rawCustomCur : el.expenseCurrency.value);
    const err = !from || !to
      ? 'Enter both names.'
      : from.toLowerCase() === to.toLowerCase()
      ? '“Who owes” and “Owes whom” must be different.'
      : !(amount > 0)
      ? 'Amount must be greater than 0.'
      : isOtherCur && !/^[A-Za-z]{2,4}$/.test(rawCustomCur)
      ? 'Enter a 2–4 letter currency code (e.g. SGD).'
      : '';
    if (err) { el.expenseError.textContent = err; el.expenseError.classList.remove('hidden'); return; }

    const fields = { from, to, amount, currency, placeId: el.expensePlace.value || null, note: el.expenseNote.value.trim() };
    commitTrip((t) => {
      t.expenses = Array.isArray(t.expenses) ? t.expenses : [];
      const existing = id && t.expenses.find((x) => x.id === id);
      if (existing) Object.assign(existing, fields);
      else t.expenses.unshift({ id: uid('e'), ...fields, settled: false, createdAt: Date.now() });
    });
    closeModal(el.expenseModal);
    showToast(id ? 'Expense updated' : 'Expense added');
  });

  el.btnDeleteExpense.addEventListener('click', () => {
    const id = el.expenseId.value;
    if (!id) return;
    commitTrip((t) => { t.expenses = (t.expenses || []).filter((x) => x.id !== id); });
    closeModal(el.expenseModal);
    showToast('Expense removed');
  });

  // Firebase Connect / Share / Disconnect / Clear
  el.btnRandomTripId.addEventListener('click', () => {
    const base = normalizeTripId(el.fbTripId.value).replace(/-[a-z0-9]{8}$/, '') || 'trip';
    el.fbTripId.value = `${base}-${randomToken(8)}`;
  });

  el.firebaseForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    el.fbError.classList.add('hidden');
    el.btnFbConnect.disabled = true;
    el.btnFbConnect.textContent = 'Connecting…';
    try {
      const config = parseFirebaseConfigText(el.fbConfig.value), tripId = normalizeTripId(el.fbTripId.value);
      await connectFirebase(config, tripId);
      closeModal(el.dbModal);
      showToast(`Connected to ${tripId}`);
    } catch (err) {
      el.fbError.textContent = err?.message || 'Failed to connect to Firebase.';
      el.fbError.classList.remove('hidden');
    } finally {
      el.btnFbConnect.disabled = false;
      el.btnFbConnect.textContent = 'Connect';
    }
  });

  const copyText = async (text, inputEl) => {
    try { await navigator.clipboard.writeText(text); return true; }
    catch {
      inputEl?.select();
      try { return document.execCommand('copy'); } catch { return false; }
    }
  };

  el.btnGenerateShare.addEventListener('click', async () => {
    if (!state.connection) return;
    const link = buildInviteUrl(state.connection);
    el.inviteLinkInput.value = link;
    el.clearDbForm.classList.add('hidden');
    el.shareLinkBox.classList.remove('hidden');
    showToast((await copyText(link, el.inviteLinkInput)) ? 'Share link copied!' : 'Share link ready');
  });

  el.btnCopyInvite.addEventListener('click', async () => {
    showToast((await copyText(el.inviteLinkInput.value, el.inviteLinkInput)) ? 'Invite link copied!' : 'Select and copy the link');
  });

  el.btnDisconnectDb.addEventListener('click', async () => {
    el.btnDisconnectDb.disabled = true;
    try {
      if (window.location.hash.startsWith('#connect=')) history.replaceState(null, '', window.location.pathname + window.location.search);
      await connectLocal();
      closeModal(el.dbModal);
      showToast('Switched back to Local Mode');
    } finally {
      el.btnDisconnectDb.disabled = false;
    }
  });

  el.btnClearDb.addEventListener('click', () => {
    const open = el.clearDbForm.classList.contains('hidden');
    el.shareLinkBox.classList.add('hidden');
    el.clearDbForm.classList.toggle('hidden', !open);
    if (open) { el.clearDbInput.value = ''; el.btnConfirmClearDb.disabled = true; el.clearDbInput.focus(); }
  });
  el.clearDbInput.addEventListener('input', () => { el.btnConfirmClearDb.disabled = el.clearDbInput.value.trim() !== el.clearDbTarget.textContent.trim(); });
  el.btnCancelClearDb.addEventListener('click', () => { el.clearDbForm.classList.add('hidden'); el.clearDbInput.value = ''; el.btnConfirmClearDb.disabled = true; });
  el.clearDbForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const expected = el.clearDbTarget.textContent.trim();
    if (!state.connection || el.clearDbInput.value.trim() !== expected) return;
    el.btnConfirmClearDb.disabled = true;
    try {
      resetFilters();
      const saved = await commitTrip((t) => Object.assign(t, createEmptyTrip()));
      fitMapToVisible();
      closeModal(el.dbModal);
      if (saved) showToast(`Cleared "${expected}"`);
    } finally {
      el.btnConfirmClearDb.disabled = el.clearDbInput.value.trim() !== expected;
    }
  });

  // Backup modal (Export / Import / Clear local)
  el.btnExportJson.addEventListener('click', () => {
    downloadFile(`${normalizeTripId(state.connection?.tripId || 'trip')}.json`, JSON.stringify(state.trip, null, 2));
    closeModal(el.backupModal);
    showToast('Exported trip JSON');
  });
  el.btnExportGeojson.addEventListener('click', () => {
    downloadFile(`${normalizeTripId(state.connection?.tripId || 'trip')}.geojson`, JSON.stringify(tripToGeoJson(state.trip), null, 2), 'application/geo+json');
    closeModal(el.backupModal);
    showToast('Exported GeoJSON');
  });

  el.inputImportFile.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const imported = parseImportedFile(await file.text(), state.userName);
      if (imported.kind === 'trip') {
        const hasData = state.trip.places.length || state.trip.expenses.length || state.trip.groups.length;
        if (hasData) {
          const msg = state.connection?.tripId
            ? `Replace the connected trip "${state.connection.tripId}" with this JSON backup? This overwrites places, groups, and expenses in the database for everyone.`
            : 'Replace your current local trip with this JSON backup?';
          if (!window.confirm(msg)) return;
        }
        resetFilters();
        const saved = await commitTrip((t) => Object.assign(t, imported.trip));
        fitMapToVisible();
        closeModal(el.backupModal);
        if (saved) showToast('Imported trip');
      } else {
        const saved = await commitTrip((t) => {
          const base = t.places.filter((p) => !p.groupId).length;
          imported.places.forEach((p, i) => { p.order = base + i; });
          t.places.push(...imported.places);
        });
        fitMapToVisible();
        closeModal(el.backupModal);
        if (saved) showToast(`Imported ${imported.places.length} places from GeoJSON`);
      }
    } catch (err) {
      showToast(err?.message || 'Could not import file');
    } finally {
      el.inputImportFile.value = '';
    }
  });

  el.btnClearTrip.addEventListener('click', () => {
    if (state.connection || !window.confirm('Clear local storage? This removes your locally saved trip in this browser.')) return;
    clearLocalTrip();
    resetFilters();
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
  const invite = readInviteFromHash();
  if (invite) {
    try {
      await connectFirebase(invite.config, invite.tripId);
      history.replaceState(null, '', window.location.pathname + window.location.search);
      showToast(`Joined shared trip "${invite.tripId}"`);
      return await mapReady;
    }
    catch (err) { console.error('Invite link connect failed:', err); showToast('Could not connect via invite link — opened Local Mode'); }
  }
  const saved = getSavedConnection();
  if (saved) {
    try { await connectFirebase(saved.config, saved.tripId); return await mapReady; }
    catch (err) { console.error('Saved Firebase connect failed:', err); showToast('Could not reach Firebase — opened Local Mode'); }
  }
  await connectLocal();
  await mapReady;
}

boot();
