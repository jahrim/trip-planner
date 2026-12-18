import { CATEGORIES, createEmptyTrip, GROUP_COLORS, pickNextGroupColor } from './sampleData.js?v=75';
import { normalizeCurrency } from './expenses.js?v=75';
import { validCoords } from './gmaps.js?v=75';
import { createTripCipher, cryptoError, isEncryptedDoc } from './crypto.js?v=75';

const LOCAL_TRIP_KEY = 'trip_planner_local_v1';
const CONNECTION_KEY = 'trip_planner_connection_v1';
const USER_NAMES_KEY = 'trip_planner_users_v1';
const FIREBASE_CDN = 'https://www.gstatic.com/firebasejs/10.14.1';
const CONFIG_KEYS = ['apiKey', 'authDomain', 'projectId', 'storageBucket', 'messagingSenderId', 'appId', 'databaseURL'];
const VALID_CATEGORIES = new Set(CATEGORIES.map((c) => c.id));
const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
let fbAppSeq = 0;

const readStore = (key, fallback = null) => {
  try { const raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : fallback; }
  catch { return fallback; }
};

const writeStore = (key, val) => {
  try { val == null ? localStorage.removeItem(key) : localStorage.setItem(key, JSON.stringify(val)); }
  catch {}
};

function validateFirebaseConfig(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('Firebase config must be an object.');
  if (!obj.apiKey || !obj.projectId) throw new Error('Firebase config must include "apiKey" and "projectId".');
  const clean = {};
  for (const k of CONFIG_KEYS) if (typeof obj[k] === 'string' && obj[k].trim()) clean[k] = obj[k].trim();
  return clean;
}

export function parseFirebaseConfigText(rawText) {
  const text = (rawText || '').trim();
  if (!text) throw new Error('Please paste your Firebase config.');
  const start = text.indexOf('{'), end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('Could not find a `{ ... }` configuration object.');
  let body = text.slice(start, end + 1);
  try { return validateFirebaseConfig(JSON.parse(body)); } catch {}
  body = body
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
    .replace(/'([^'\\]*(?:\\.[^'\\]*)*)'/g, (_, s) => JSON.stringify(s.replace(/\\'/g, "'")))
    .replace(/([{,]\s*)([a-zA-Z_$][\w$]*)(\s*:)/g, '$1"$2"$3')
    .replace(/,\s*([}\]])/g, '$1');
  try { return validateFirebaseConfig(JSON.parse(body)); }
  catch { throw new Error('Could not parse Firebase config. Paste the `{ apiKey: "...", projectId: "..." }` object.'); }
}

export const normalizeTripId = (raw) =>
  (raw || 'my-trip').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'my-trip';

function normalizeTripData(data) {
  const base = createEmptyTrip();
  if (!data || typeof data !== 'object') return base;
  const rawGroups = Array.isArray(data.groups) ? data.groups : Array.isArray(data.days) ? data.days : null;
  const seenGroups = new Set();
  const groups = Array.isArray(rawGroups)
    ? rawGroups
        .filter((g) => g && typeof g === 'object')
        .map((g, i) => ({
          id: String(g.id || `group-${i + 1}`),
          name: String(g.name || `Group ${i + 1}`),
          color: /^#[0-9a-fA-F]{6}$/.test(g.color) ? g.color : GROUP_COLORS[i % GROUP_COLORS.length],
        }))
        .filter((g) => !seenGroups.has(g.id) && seenGroups.add(g.id))
    : base.groups;
  const groupIds = new Set(groups.map((g) => g.id));

  let hasHome = false;
  const places = Array.isArray(data.places)
    ? data.places
        .filter((p) => p && validCoords(+p.lat, +p.lng))
        .map((p, i) => {
          const gid = p.groupId !== undefined ? p.groupId : p.dayId;
          const cleanGid = gid ? String(gid) : null;
          const ratings = {};
          if (p.ratings && typeof p.ratings === 'object' && !Array.isArray(p.ratings)) {
            for (const [u, s] of Object.entries(p.ratings)) {
              const n = Math.round(+s);
              if (u && !BAD_KEYS.has(u) && Number.isFinite(n) && n >= 0 && n <= 5) ratings[String(u)] = n;
            }
          } else if (Array.isArray(p.votes)) {
            for (const u of p.votes) if (u && !BAD_KEYS.has(String(u))) ratings[String(u)] = 5;
          }
          const cat = String(p.category || 'sight');
          const isHome = Boolean(p.isHome) && !hasHome;
          if (isHome) hasHome = true;
          return {
            id: String(p.id || `p-${Date.now()}-${i}`),
            name: String(p.name || 'Untitled place'),
            lat: +p.lat,
            lng: +p.lng,
            groupId: cleanGid && groupIds.has(cleanGid) ? cleanGid : null,
            order: Number.isFinite(+p.order) ? +p.order : i,
            category: VALID_CATEGORIES.has(cat) ? cat : 'sight',
            notes: String(p.notes || ''),
            time: String(p.time || ''),
            sourceUrl: String(p.sourceUrl || ''),
            addedBy: String(p.addedBy || ''),
            isHome,
            ratings,
          };
        })
    : [];

  const expenses = Array.isArray(data.expenses)
    ? data.expenses
        .map((e, i) => {
          if (!e || typeof e !== 'object') return null;
          const from = String(e.from || '').trim().slice(0, 30);
          const to = String(e.to || '').trim().slice(0, 30);
          if (!from || !to || from.toLowerCase() === to.toLowerCase() || !(+e.amount > 0)) return null;
          return {
            id: String(e.id || `e-${Date.now()}-${i}`),
            from,
            to,
            amount: +e.amount,
            currency: normalizeCurrency(e.currency),
            note: String(e.note || ''),
            placeId: e.placeId ? String(e.placeId) : null,
            settled: Boolean(e.settled),
            createdAt: Number(e.createdAt || Date.now()),
          };
        })
        .filter(Boolean)
    : [];

  const cLat = +data.center?.lat, cLng = +data.center?.lng;
  return {
    title: String(data.title || 'Trip'),
    center: validCoords(cLat, cLng) ? { lat: cLat, lng: cLng, zoom: Number.isFinite(+data.center.zoom) ? +data.center.zoom : 12 } : base.center,
    groups, places, expenses, updatedAt: Number(data.updatedAt || Date.now()),
  };
}

function encodeSharePayload(payload) {
  let bin = '';
  for (const b of new TextEncoder().encode(JSON.stringify(payload))) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeSharePayload(encoded) {
  const padded = encoded.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
}

export function buildInviteUrl(connection) {
  const url = new URL(window.location.href);
  const payload = { provider: 'firebase', tripId: connection.tripId, config: connection.config };
  if (connection.encryptionKey) payload.key = connection.encryptionKey;
  url.hash = `connect=${encodeSharePayload(payload)}`;
  return url.toString();
}

export function readInviteFromHash() {
  const match = (window.location.hash || '').match(/^#connect=([A-Za-z0-9_-]+)$/);
  if (!match) return null;
  try {
    const p = decodeSharePayload(match[1]);
    if (p?.provider === 'firebase' && p.config && p.tripId) {
      const encryptionKey = typeof p.key === 'string' ? p.key.trim() : '';
      return {
        provider: 'firebase',
        tripId: normalizeTripId(p.tripId),
        config: validateFirebaseConfig(p.config),
        ...(encryptionKey ? { encryptionKey } : {}),
      };
    }
  } catch {}
  return null;
}

export const getTripUserKey = (conn) =>
  conn?.provider === 'firebase' && conn.tripId
    ? `${conn.config?.projectId || 'firebase'}:${normalizeTripId(conn.tripId)}`
    : 'local';

const readUsersMap = () => {
  const m = readStore(USER_NAMES_KEY, {});
  return m && typeof m === 'object' && !Array.isArray(m) ? m : {};
};

export const hasSavedUserName = (tripKey = 'local') => Boolean((readUsersMap()[tripKey] || '').trim());
export const getSavedUserName = (tripKey = 'local') => (readUsersMap()[tripKey] || '').trim() || 'User';

export function saveUserName(name, tripKey = 'local') {
  const clean = (name || 'User').trim().slice(0, 30) || 'User';
  const map = readUsersMap();
  map[tripKey] = clean;
  writeStore(USER_NAMES_KEY, map);
  return clean;
}

export function getSavedConnection() {
  const p = readStore(CONNECTION_KEY);
  return p?.provider === 'firebase' && p.config && p.tripId ? p : null;
}

export const saveConnection = (conn) => writeStore(CONNECTION_KEY, conn || null);
export const clearLocalTrip = () => writeStore(LOCAL_TRIP_KEY, null);

export class LocalStorageAdapter {
  constructor() {
    this._listeners = new Set();
    this._onStorage = (e) => {
      if (e.key === LOCAL_TRIP_KEY) {
        try {
          const trip = e.newValue ? normalizeTripData(JSON.parse(e.newValue)) : createEmptyTrip();
          this._listeners.forEach((fn) => fn(trip));
        } catch {}
      }
    };
  }

  async connect(onUpdate) {
    this._listeners.add(onUpdate);
    window.addEventListener('storage', this._onStorage);
    const saved = readStore(LOCAL_TRIP_KEY);
    const trip = saved ? normalizeTripData(saved) : createEmptyTrip();
    if (!saved) writeStore(LOCAL_TRIP_KEY, trip);
    onUpdate(trip);
    return trip;
  }

  async commit(mutator) {
    const saved = readStore(LOCAL_TRIP_KEY);
    const draft = saved ? normalizeTripData(saved) : createEmptyTrip();
    mutator(draft);
    const next = { ...draft, updatedAt: Date.now() };
    writeStore(LOCAL_TRIP_KEY, next);
    return next;
  }

  async disconnect() {
    window.removeEventListener('storage', this._onStorage);
    this._listeners.clear();
  }
}

export class FirebaseAdapter {
  constructor(config, tripId, encryptionKey = '') {
    this.config = config;
    this.tripId = normalizeTripId(tripId);
    this._cipher = createTripCipher(encryptionKey);
    this._unsub = this._app = this._db = this._docRef = this._runTransaction = this._deleteApp = this._wrapBytes = null;
    this._closed = false;
    this._snapSeq = 0;
    this._writeQueue = Promise.resolve();
  }

  async _packDoc(trip) {
    return this._cipher ? this._cipher.encrypt(trip, this._wrapBytes) : trip;
  }

  async _unpackDoc(data) {
    if (isEncryptedDoc(data)) {
      if (!this._cipher) throw cryptoError('ENC_REQUIRED', 'This trip is encrypted. Enter the encryption key.');
      return normalizeTripData(await this._cipher.decrypt(data));
    }
    return normalizeTripData(data);
  }

  async connect(onUpdate, onError, { allowCreate = true } = {}) {
    let appMod, fsMod;
    try {
      [appMod, fsMod] = await Promise.all([
        import(`${FIREBASE_CDN}/firebase-app.js`),
        import(`${FIREBASE_CDN}/firebase-firestore.js`),
      ]);
    } catch {
      throw new Error('Could not load the Firebase SDK. Check your internet connection.');
    }
    if (this._closed) return null;

    this._app = appMod.initializeApp(this.config, `trip-planner-${Date.now()}-${++fbAppSeq}`);
    this._deleteApp = appMod.deleteApp;
    this._db = fsMod.getFirestore(this._app);
    this._docRef = fsMod.doc(this._db, 'trips', this.tripId);
    this._runTransaction = fsMod.runTransaction;
    this._wrapBytes = (u8) => fsMod.Bytes.fromUint8Array(u8);

    try {
      const snap = await fsMod.getDoc(this._docRef);
      if (this._closed) return null;
      let trip;
      if (!snap.exists()) {
        if (!allowCreate) throw cryptoError('DOC_DELETED', 'This trip no longer exists.');
        trip = createEmptyTrip();
        await fsMod.setDoc(this._docRef, await this._packDoc(trip));
      } else {
        const raw = snap.data();
        if (isEncryptedDoc(raw)) {
          trip = await this._unpackDoc(raw);
        } else if (this._cipher) {
          if (!allowCreate) throw cryptoError('ENC_WRONG_KEY', 'This trip is not encrypted with this key.');
          await this._runTransaction(this._db, async (tx) => {
            const cur = await tx.get(this._docRef);
            if (!cur.exists()) throw cryptoError('DOC_DELETED', 'This trip no longer exists.');
            const curData = cur.data();
            if (isEncryptedDoc(curData)) {
              trip = await this._unpackDoc(curData);
            } else {
              trip = normalizeTripData(curData);
              tx.set(this._docRef, await this._packDoc(trip));
            }
          });
        } else {
          trip = normalizeTripData(raw);
        }
      }
      if (this._closed) return null;
      onUpdate(trip);

      this._unsub = fsMod.onSnapshot(
        this._docRef,
        (docSnap) => {
          if (this._closed) return;
          if (!docSnap.exists()) { onError?.(cryptoError('DOC_DELETED', 'This trip no longer exists.')); return; }
          const seq = ++this._snapSeq;
          this._unpackDoc(docSnap.data())
            .then((next) => { if (!this._closed && seq === this._snapSeq) onUpdate(next); })
            .catch((err) => { if (!this._closed && seq === this._snapSeq) onError?.(err); });
        },
        (err) => { console.error('Firestore live sync error:', err); onError?.(err); }
      );
      return trip;
    } catch (err) {
      await this.disconnect();
      throw err;
    }
  }

  commit(mutator) {
    const run = async () => {
      if (this._closed) throw new Error('Disconnected from Firebase.');
      let saved;
      await this._runTransaction(this._db, async (tx) => {
        const snap = await tx.get(this._docRef);
        if (!snap.exists()) throw cryptoError('DOC_DELETED', 'This trip no longer exists.');
        const draft = await this._unpackDoc(snap.data());
        mutator(draft);
        saved = { ...draft, updatedAt: Date.now() };
        tx.set(this._docRef, await this._packDoc(saved));
      });
      return saved;
    };
    const p = this._writeQueue.then(run, run);
    this._writeQueue = p.catch(() => {});
    return p;
  }

  async disconnect() {
    this._closed = true;
    this._unsub?.();
    this._unsub = null;
    if (this._app && this._deleteApp) {
      try { await this._deleteApp(this._app); } catch {}
      this._app = null;
    }
  }
}

export function tripToGeoJson(trip) {
  return {
    type: 'FeatureCollection',
    name: trip.title,
    features: trip.places.map((p) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [p.lng, p.lat] },
      properties: {
        name: p.name,
        category: p.category,
        group: trip.groups.find((g) => g.id === p.groupId)?.name || 'Inbox',
        time: p.time || '',
        notes: p.notes || '',
        sourceUrl: p.sourceUrl || '',
        ...(p.isHome ? { isHome: true } : {}),
      },
    })),
  };
}

export function parseImportedFile(rawText, addedBy = 'User') {
  const parsed = JSON.parse(rawText);
  if (parsed?.type === 'FeatureCollection' && Array.isArray(parsed.features)) {
    const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const groupByKey = new Map();
    const groups = [];
    const places = parsed.features
      .filter((f) => f?.geometry?.type === 'Point' && Array.isArray(f.geometry.coordinates) && validCoords(+f.geometry.coordinates[1], +f.geometry.coordinates[0]))
      .map((f, i) => {
        const [lng, lat] = f.geometry.coordinates.map(Number);
        const props = f.properties || {};
        const groupName = typeof props.group === 'string' ? props.group.trim() : '';
        let groupId = null;
        if (groupName && groupName.toLowerCase() !== 'inbox') {
          const key = groupName.toLowerCase();
          let grp = groupByKey.get(key);
          if (!grp) {
            grp = { id: `imp-g-${stamp}-${groups.length}`, name: groupName.slice(0, 60), color: null };
            groupByKey.set(key, grp);
            groups.push(grp);
          }
          groupId = grp.id;
        }
        return {
          id: `imp-${stamp}-${i}`,
          name: String(props.name || props.Name || props.title || `Imported Place ${i + 1}`),
          lat,
          lng,
          groupId,
          order: i,
          category: VALID_CATEGORIES.has(String(props.category || '')) ? String(props.category) : 'sight',
          notes: String(props.notes || props.description || props.Description || ''),
          time: String(props.time || ''),
          sourceUrl: String(props.sourceUrl || ''),
          addedBy: String(addedBy || 'User'),
          isHome: Boolean(props.isHome),
          ratings: {},
        };
      });
    if (!places.length) throw new Error('No valid Point features found in GeoJSON.');
    return { kind: 'places', places, groups };
  }
  if (parsed && Array.isArray(parsed.places)) return { kind: 'trip', trip: normalizeTripData(parsed) };
  throw new Error('Unrecognized file format. Expected a Trip JSON backup or GeoJSON FeatureCollection.');
}

export function mergeImportedData(target, imported) {
  const isTrip = imported?.kind === 'trip';
  const src = isTrip ? imported.trip : imported;
  const inGroups = Array.isArray(src?.groups) ? src.groups : [];
  const inPlaces = Array.isArray(src?.places) ? src.places : [];
  const inExpenses = isTrip && Array.isArray(src?.expenses) ? src.expenses : [];

  target.groups = Array.isArray(target.groups) ? target.groups : [];
  target.places = Array.isArray(target.places) ? target.places : [];
  target.expenses = Array.isArray(target.expenses) ? target.expenses : [];

  const wasEmpty = !target.places.length && !target.groups.length && !target.expenses.length;
  const byId = new Map(target.groups.map((g) => [g.id, g]));
  const byName = new Map(target.groups.map((g) => [String(g.name || '').trim().toLowerCase(), g]));
  const groupIdMap = new Map();
  let addedGroups = 0;

  for (const g of inGroups) {
    const cleanName = String(g.name || 'Group').trim().slice(0, 60) || 'Group';
    const nameKey = cleanName.toLowerCase();
    const existing = byId.get(g.id) || byName.get(nameKey);
    if (existing) {
      groupIdMap.set(g.id, existing.id);
      continue;
    }
    const nextGroup = {
      id: g.id,
      name: cleanName,
      color: /^#[0-9a-fA-F]{6}$/.test(g.color) ? g.color : pickNextGroupColor(target.groups),
    };
    target.groups.push(nextGroup);
    byId.set(nextGroup.id, nextGroup);
    if (!byName.has(nameKey)) byName.set(nameKey, nextGroup);
    groupIdMap.set(g.id, nextGroup.id);
    addedGroups++;
  }

  const existingPlaceIds = new Set(target.places.map((p) => p.id));
  let hasHome = target.places.some((p) => p.isHome);
  const nextOrderByGroup = new Map();
  for (const p of target.places) {
    const k = p.groupId || '__inbox__';
    const ord = Number.isFinite(+p.order) ? +p.order : -1;
    if (ord + 1 > (nextOrderByGroup.get(k) ?? 0)) nextOrderByGroup.set(k, ord + 1);
  }

  let addedPlaces = 0;
  let skippedPlaces = 0;
  const sortedPlaces = [...inPlaces].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  for (const p of sortedPlaces) {
    if (existingPlaceIds.has(p.id)) {
      skippedPlaces++;
      continue;
    }
    const mappedGid = p.groupId ? (groupIdMap.get(p.groupId) ?? null) : null;
    let isHome = Boolean(p.isHome);
    if (isHome) {
      if (hasHome) isHome = false;
      else hasHome = true;
    }
    const k = mappedGid || '__inbox__';
    const order = nextOrderByGroup.get(k) ?? 0;
    nextOrderByGroup.set(k, order + 1);
    target.places.push({
      ...p,
      groupId: mappedGid,
      order,
      isHome,
      ratings: { ...(p.ratings || {}) },
    });
    existingPlaceIds.add(p.id);
    addedPlaces++;
  }

  const existingExpenseIds = new Set(target.expenses.map((e) => e.id));
  let addedExpenses = 0;
  let skippedExpenses = 0;
  for (const ex of inExpenses) {
    if (existingExpenseIds.has(ex.id)) {
      skippedExpenses++;
      continue;
    }
    const placeId = ex.placeId && existingPlaceIds.has(ex.placeId) ? ex.placeId : null;
    target.expenses.push({ ...ex, placeId });
    existingExpenseIds.add(ex.id);
    addedExpenses++;
  }

  if (wasEmpty && isTrip) {
    if (typeof src.title === 'string' && src.title.trim()) target.title = src.title;
    if (src.center) target.center = { ...src.center };
  }

  return { addedGroups, addedPlaces, skippedPlaces, addedExpenses, skippedExpenses };
}
