export const GMAPS_URL_RE = /^https?:\/\/(www\.)?(google\.[^/]+\/maps|maps\.google\.[^/]+|maps\.app\.goo\.gl|goo\.gl\/maps)/i;
const SHORT_LINK_RE = /^https?:\/\/(maps\.app\.goo\.gl|goo\.gl\/maps|g\.co\/kgs)\//i;
const RAW_COORDS_RE = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/;

export const validCoords = (lat, lng) =>
  Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;

function decodeSegment(raw) {
  if (!raw) return '';
  try { return decodeURIComponent(raw.replace(/\+/g, ' ')).trim(); }
  catch { return raw.replace(/\+/g, ' ').trim(); }
}

export function parseGoogleMapsInput(input) {
  const trimmed = (input || '').trim();
  if (!trimmed) return { ok: false, isShortLink: false, reason: 'Empty input.' };

  const raw = trimmed.match(RAW_COORDS_RE);
  if (raw) {
    const [lat, lng] = [parseFloat(raw[1]), parseFloat(raw[2])];
    return validCoords(lat, lng)
      ? { ok: true, lat, lng, name: '', sourceUrl: '' }
      : { ok: false, isShortLink: false, reason: 'Coordinates out of range.' };
  }

  if (SHORT_LINK_RE.test(trimmed)) {
    return {
      ok: false,
      isShortLink: true,
      reason: 'Short Google Maps links (maps.app.goo.gl) cannot be expanded directly in a browser due to CORS. Open the link once and copy the full URL, or search by place name.',
    };
  }

  let url;
  try { url = new URL(trimmed); }
  catch { return { ok: false, isShortLink: false, reason: 'Not a recognized Google Maps URL or "lat, lng" coordinate pair.' }; }

  const full = url.href;
  let name = '';
  const placeMatch = url.pathname.match(/\/maps\/place\/([^/]+)/i);
  if (placeMatch?.[1]) {
    const decoded = decodeSegment(placeMatch[1]);
    if (!RAW_COORDS_RE.test(decoded)) name = decoded;
  }

  const dataPairs = [...full.matchAll(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/g)];
  if (dataPairs.length) {
    const last = dataPairs.at(-1);
    const [lat, lng] = [parseFloat(last[1]), parseFloat(last[2])];
    if (validCoords(lat, lng)) return { ok: true, lat, lng, name, sourceUrl: trimmed };
  }

  for (const param of ['q', 'query', 'll', 'center', 'destination']) {
    const val = url.searchParams.get(param);
    if (!val) continue;
    const cm = val.match(RAW_COORDS_RE);
    if (cm) {
      const [lat, lng] = [parseFloat(cm[1]), parseFloat(cm[2])];
      if (validCoords(lat, lng)) return { ok: true, lat, lng, name, sourceUrl: trimmed };
    } else if (!name && (param === 'q' || param === 'query')) {
      name = decodeSegment(val);
    }
  }

  const atMatch = full.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/);
  if (atMatch) {
    const [lat, lng] = [parseFloat(atMatch[1]), parseFloat(atMatch[2])];
    if (validCoords(lat, lng)) return { ok: true, lat, lng, name, sourceUrl: trimmed };
  }

  if (name) {
    return { ok: false, isShortLink: false, extractedQuery: name, reason: `Found "${name}" without coordinates. Searching OpenStreetMap…` };
  }
  return { ok: false, isShortLink: false, reason: 'Could not find coordinates in that URL. Copy the full URL after the pin loads on Google Maps.' };
}

export function buildGoogleMapsLink(place) {
  const url = (place.sourceUrl || '').trim();
  const isTruncated = /\/maps\/place\//i.test(url) && !/\/data=!/i.test(url);
  if (GMAPS_URL_RE.test(url) && !isTruncated) return url;
  return `https://www.google.com/maps/search/?api=1&query=${Number(place.lat).toFixed(6)},${Number(place.lng).toFixed(6)}`;
}

export function buildGoogleMapsRouteLink(places, travelmode = 'walking') {
  if (!places?.length) return '';
  if (places.length === 1) return buildGoogleMapsLink(places[0]);
  const coord = (p) => `${Number(p.lat).toFixed(6)},${Number(p.lng).toFixed(6)}`;
  const params = new URLSearchParams({ api: '1', origin: coord(places[0]), destination: coord(places.at(-1)), travelmode });
  if (places.length > 2) params.set('waypoints', places.slice(1, -1).map(coord).join('|'));
  return `https://www.google.com/maps/dir/?${params}`;
}

export async function fetchWithTimeout(url, { timeoutMs = 4500, signal, ...rest } = {}) {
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
  try {
    return await fetch(url, { ...rest, signal: ctrl.signal });
  } catch (err) {
    if (timedOut) { const t = new Error('Request timed out.'); t.isTimeout = true; throw t; }
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

export async function searchOsmPlaces(query, biasCenter = null, { signal } = {}) {
  const q = (query || '').trim();
  if (q.length < 2 || signal?.aborted) return [];
  try {
    const params = new URLSearchParams({ q, limit: '6', lang: 'en' });
    if (biasCenter && validCoords(biasCenter.lat, biasCenter.lng)) {
      params.set('lat', biasCenter.lat.toFixed(4));
      params.set('lon', biasCenter.lng.toFixed(4));
    }
    const res = await fetchWithTimeout(`https://photon.komoot.io/api/?${params}`, { timeoutMs: 4500, signal });
    if (res.ok) {
      const { features } = await res.json();
      if (features?.length) {
        return features
          .filter((f) => Array.isArray(f?.geometry?.coordinates) && f.geometry.coordinates.length >= 2)
          .map((f) => {
            const p = f.properties || {}, [lng, lat] = f.geometry.coordinates;
            const parts = [...new Set([p.district, p.city || p.county, p.state, p.country].filter(Boolean))];
            return { name: p.name || parts[0] || q, subtitle: parts.join(', '), lat, lng };
          });
      }
    }
  } catch {}
  if (signal?.aborted) return [];
  try {
    const params = new URLSearchParams({ q, format: 'jsonv2', limit: '6', 'accept-language': 'en' });
    const res = await fetchWithTimeout(`https://nominatim.openstreetmap.org/search?${params}`, { timeoutMs: 6000, signal });
    if (!res.ok) return [];
    return (await res.json()).map((item) => {
      const parts = (item.display_name || '').split(',').map((s) => s.trim());
      return { name: item.name || parts[0] || q, subtitle: parts.slice(1, 4).join(', '), lat: +item.lat, lng: +item.lon };
    });
  } catch { return []; }
}

export async function reverseGeocode(lat, lng, { signal } = {}) {
  try {
    const res = await fetchWithTimeout(`https://photon.komoot.io/reverse?lat=${lat.toFixed(6)}&lon=${lng.toFixed(6)}&lang=en`, { timeoutMs: 4500, signal });
    if (!res.ok) return '';
    const p = (await res.json()).features?.[0]?.properties;
    return p ? p.name || [p.street, p.district || p.city].filter(Boolean).join(', ') : '';
  } catch { return ''; }
}
