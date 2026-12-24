// @shadojus/open-elevation-terrain — zero-dependency elevation, profiles, slope and
// curvature/refraction-aware line of sight. Offline by default (bundled global grid);
// `live: true` decodes AWS Terrain Tiles (Terrarium PNG) with the in-repo PNG decoder.
import { readFileSync } from 'node:fs';
import https from 'node:https';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  decodeTerrarium, tileFor, tileUrl, metersPerPixel, TILE_SIZE, MAX_ZOOM, TERRARIUM_URL,
} from './terrarium.mjs';

export * from './terrarium.mjs';

export const VERSION = '1.1.0';
export const EARTH_RADIUS_M = 6371000;
export const DEFAULT_ZOOM = 12;
export const DEFAULT_REFRACTION_K = 0.13;
export const ALLOWED_HOSTS = ['s3.amazonaws.com'];
export const ALLOWED_PATH_PREFIX = '/elevation-tiles-prod/terrarium/';
/** One profile / line of sight reads at most this many live tiles; longer paths use a coarser zoom. */
export const MAX_TILES_PER_PATH = 48;
/** Fewest terrain samples a line of sight is judged on. */
export const MIN_LOS_SAMPLES = 16;
/** Live tile downloads that may run or wait at the same time, across all callers. */
const MAX_UPSTREAM = 16, MAX_UPSTREAM_QUEUE = 512;
const MAX_TILE_BYTES = 4 * 1024 * 1024;
const TILE_LIMITS = { maxPixels: 1024 * 1024 };

/** GET over HTTPS without following redirects; the body is capped at MAX_TILE_BYTES. */
function httpsGetBuffer(urlObj, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      {
        hostname: urlObj.hostname,
        port: 443,
        servername: urlObj.hostname,
        path: urlObj.pathname + urlObj.search,
        agent: false,
        headers: {
          Host: urlObj.hostname,
          Connection: 'close',
          'User-Agent': `open-elevation-terrain/${VERSION}`,
        },
      },
      (res) => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          res.socket?.unref();
          clearTimeout(timer);
          const err = new Error(`HTTP ${res.statusCode}`);
          err.status = res.statusCode;
          return reject(err);
        }
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > MAX_TILE_BYTES) return req.destroy(new Error('response too large'));
          chunks.push(c);
        });
        res.on('error', (e) => { clearTimeout(timer); reject(e); });
        res.on('end', () => {
          clearTimeout(timer);
          const buf = Buffer.concat(chunks);
          res.socket?.unref();
          req.destroy();
          resolve(buf);
        });
      },
    );
    const timer = setTimeout(() => {
      req.destroy(new Error('timeout'));
    }, timeoutMs);
    timer.unref?.();
    req.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

const DATA_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'data');
const RAD = Math.PI / 180;

// ------------------------------------------------------------------ data ---
let _seed, _sources, _grid;
export function loadSeed() { return (_seed ??= JSON.parse(readFileSync(join(DATA_DIR, 'seed.json'), 'utf8'))); }
export function loadSources() { return (_sources ??= JSON.parse(readFileSync(join(DATA_DIR, 'SOURCES.json'), 'utf8'))); }
export const ATTRIBUTION = 'Terrain Tiles: Mapzen / AWS Open Data — SRTM (NASA/USGS), GMTED2010 (USGS/NGA), ETOPO1 (NOAA NCEI)';

/** The bundled global DEM grid (Terrarium PNG decoded by our own decoder). */
export function loadGrid() {
  if (_grid) return _grid;
  const meta = loadSeed().grid;
  const { width, height, elevations } = decodeTerrarium(readFileSync(join(DATA_DIR, meta.file)));
  if (width !== meta.width || height !== meta.height) throw new Error('dem.png does not match seed.json grid metadata');
  return (_grid = { ...meta, elevations });
}

/** Bilinear sample of the cell-centred global grid (longitude wraps, latitude clamps). */
export function gridElevation(lat, lng, grid = loadGrid()) {
  const { width: W, height: H, resDeg: r, west, north, elevations: e } = grid;
  const fx = (lng - west) / r - 0.5, fy = (north - lat) / r - 0.5;
  const x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0;
  const g = (i, j) => e[Math.max(0, Math.min(H - 1, j)) * W + (((i % W) + W) % W)];
  return (g(x0, y0) * (1 - tx) + g(x0 + 1, y0) * tx) * (1 - ty) + (g(x0, y0 + 1) * (1 - tx) + g(x0 + 1, y0 + 1) * tx) * ty;
}

// --------------------------------------------------------------- geodesy ---
/** A finite number, or a string that spells one in decimal; anything else is NaN (null, '' and [] are not 0). */
export function toNumber(v) {
  if (typeof v === 'number') return v;
  return typeof v === 'string' && /^\s*[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d{1,3})?\s*$/i.test(v) ? Number(v) : NaN;
}

function numberIn(v, name, lo, hi) {
  const n = toNumber(v);
  if (!(n >= lo && n <= hi)) throw new RangeError(`${name} must be a number in ${lo}..${hi}`);
  return n;
}

/** Accepts [lat, lng], {lat, lng}, {lat, lon} or {latitude, longitude}. */
export function toPoint(p) {
  const lat = Array.isArray(p) ? p[0] : p?.lat ?? p?.latitude;
  const lng = Array.isArray(p) ? p[1] : p?.lng ?? p?.lon ?? p?.longitude;
  return validLatLng(lat, lng);
}

export function validLatLng(lat, lng) {
  lat = toNumber(lat); lng = toNumber(lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw new RangeError('lat must be in -90..90 and lng in -180..180');
  }
  return { lat, lng };
}

const wrapLng = (lng) => ((((lng + 180) % 360) + 360) % 360) - 180;

export function haversineM(a, b) {
  const dLat = (b.lat - a.lat) * RAD, dLng = (b.lng - a.lng) * RAD;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Point at fraction f (0..1) along the great circle a→b (over a pole when a and b are antipodal). */
export function interpolateGreatCircle(a, b, f) {
  const d = haversineM(a, b) / EARTH_RADIUS_M;
  if (d < 1e-12) return { lat: a.lat, lng: a.lng };
  if (Math.PI - d < 1e-9) {
    const up = a.lat + 180 * f; // every direction is a shortest path; go north
    return up <= 90 ? { lat: up, lng: a.lng } : { lat: 180 - up, lng: wrapLng(a.lng + 180) };
  }
  const A = Math.sin((1 - f) * d) / Math.sin(d), B = Math.sin(f * d) / Math.sin(d);
  const [la1, lo1, la2, lo2] = [a.lat * RAD, a.lng * RAD, b.lat * RAD, b.lng * RAD];
  const x = A * Math.cos(la1) * Math.cos(lo1) + B * Math.cos(la2) * Math.cos(lo2);
  const y = A * Math.cos(la1) * Math.sin(lo1) + B * Math.cos(la2) * Math.sin(lo2);
  const z = A * Math.sin(la1) + B * Math.sin(la2);
  return { lat: Math.atan2(z, Math.hypot(x, y)) / RAD, lng: Math.atan2(y, x) / RAD };
}

/** Destination from a start point given bearing (deg) and distance (m). */
export function destination(p, bearingDeg, distM) {
  const d = distM / EARTH_RADIUS_M, t = bearingDeg * RAD, la = p.lat * RAD, lo = p.lng * RAD;
  const la2 = Math.asin(Math.sin(la) * Math.cos(d) + Math.cos(la) * Math.sin(d) * Math.cos(t));
  const lo2 = lo + Math.atan2(Math.sin(t) * Math.sin(d) * Math.cos(la), Math.cos(d) - Math.sin(la) * Math.sin(la2));
  return { lat: la2 / RAD, lng: ((lo2 / RAD + 540) % 360) - 180 };
}

/** Effective Earth radius for refraction coefficient k (R / (1 - k)). */
export const effectiveRadius = (k = DEFAULT_REFRACTION_K, R = EARTH_RADIUS_M) => R / (1 - k);

/** Distance (m) to the sea-level horizon from height h (m), with refraction k. */
export function horizonDistanceM(h, k = DEFAULT_REFRACTION_K) {
  const Re = effectiveRadius(k), hh = Math.max(0, h);
  return Math.sqrt(2 * Re * hh + hh * hh);
}

/** Apparent drop (m) of a point d metres away below the observer's tangent plane. */
export const curvatureDropM = (d, k = DEFAULT_REFRACTION_K) => (d * d) / (2 * effectiveRadius(k));

// ------------------------------------------------------- tile cache (SQL) ---
/**
 * Two-level cache: an in-memory LRU of decoded tiles plus an optional node:sqlite
 * store of raw tile PNGs and point lookups. With `path` set, cached tiles keep
 * working offline on later runs. The store is bounded: the oldest entries go first.
 */
export class TileCache {
  constructor({ path = null, maxMemoryTiles = 64, maxDiskTiles = 10_000, maxDiskPoints = 200_000 } = {}) {
    this.mem = new Map();
    this.maxMemoryTiles = maxMemoryTiles;
    this.maxDisk = { tiles: maxDiskTiles, points: maxDiskPoints };
    this.writes = { tiles: 0, points: 0 };
    this.hits = 0; this.misses = 0;
    this.db = null;
    if (path) {
      const sqlite = process.getBuiltinModule?.('node:sqlite');
      if (!sqlite) throw new Error('node:sqlite is unavailable (Node >= 22.5 required)');
      this.db = new sqlite.DatabaseSync(path);
      this.db.exec(`PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS tiles (z INTEGER, x INTEGER, y INTEGER, png BLOB NOT NULL, fetched_at INTEGER NOT NULL, PRIMARY KEY (z, x, y));
        CREATE TABLE IF NOT EXISTS points (lat REAL, lng REAL, zoom INTEGER, elevation_m REAL NOT NULL, fetched_at INTEGER NOT NULL, PRIMARY KEY (lat, lng, zoom));`);
      this._getTile = this.db.prepare('SELECT png FROM tiles WHERE z = ? AND x = ? AND y = ?');
      this._putTile = this.db.prepare('INSERT OR REPLACE INTO tiles (z, x, y, png, fetched_at) VALUES (?, ?, ?, ?, ?)');
      this._getPoint = this.db.prepare('SELECT elevation_m FROM points WHERE lat = ? AND lng = ? AND zoom = ?');
      this._putPoint = this.db.prepare('INSERT OR REPLACE INTO points (lat, lng, zoom, elevation_m, fetched_at) VALUES (?, ?, ?, ?, ?)');
    }
  }
  _prune(table) {
    if (!this.db || ++this.writes[table] % 200) return;
    const over = this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n - this.maxDisk[table];
    if (over > 0) this.db.prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} ORDER BY fetched_at, rowid LIMIT ?)`).run(over);
  }
  _remember(key, tile) {
    this.mem.delete(key); this.mem.set(key, tile);
    while (this.mem.size > this.maxMemoryTiles) this.mem.delete(this.mem.keys().next().value);
    return tile;
  }
  /** Decoded tile from memory or SQLite, or null. */
  getTile(z, x, y) {
    const key = `${z}/${x}/${y}`;
    const m = this.mem.get(key);
    if (m) { this.hits++; return this._remember(key, m); }
    const row = this._getTile?.get(z, x, y);
    if (row) {
      try {
        const tile = decodeTerrarium(Buffer.from(row.png), TILE_LIMITS);
        this.hits++;
        return this._remember(key, tile);
      } catch { /* damaged entry: fetch it again */ }
    }
    this.misses++;
    return null;
  }
  putTile(z, x, y, png) {
    const tile = decodeTerrarium(png, TILE_LIMITS);
    this._putTile?.run(z, x, y, png, Date.now());
    this._prune('tiles');
    return this._remember(`${z}/${x}/${y}`, tile);
  }
  getPoint(lat, lng, zoom) { return this._getPoint?.get(+lat.toFixed(6), +lng.toFixed(6), zoom)?.elevation_m ?? null; }
  putPoint(lat, lng, zoom, m) { this._putPoint?.run(+lat.toFixed(6), +lng.toFixed(6), zoom, m, Date.now()); this._prune('points'); }
  stats() {
    const c = (t) => this.db?.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n ?? 0;
    return { memoryTiles: this.mem.size, sqliteTiles: c('tiles'), sqlitePoints: c('points'), hits: this.hits, misses: this.misses, persistent: !!this.db };
  }
  close() { this.db?.close(); this.db = null; this._getTile = this._putTile = this._getPoint = this._putPoint = null; }
}

const defaultCache = new TileCache();
const inflight = new WeakMap(); // cache -> Map(tile key -> pending download)

const upstream = { active: 0, waiting: [] };
/** Run `job` once fewer than MAX_UPSTREAM downloads are active. */
async function withUpstreamSlot(job) {
  if (upstream.active >= MAX_UPSTREAM) {
    if (upstream.waiting.length >= MAX_UPSTREAM_QUEUE) throw new Error('too many live lookups');
    await new Promise((resolve) => upstream.waiting.push(resolve)); // the slot is handed over
  } else upstream.active++;
  try { return await job(); } finally {
    const next = upstream.waiting.shift();
    if (next) next(); else upstream.active--;
  }
}

/** Short reason for a failed download, without addresses or other details of this machine's network. */
const upstreamReason = (e) => (e?.status ? `HTTP ${e.status}`
  : /^(timeout|response too large)$/.test(e?.message) ? e.message
    : e?.name === 'TimeoutError' ? 'timeout' : 'network error');

/** Only the AWS Terrain Tiles Terrarium bucket may be contacted. */
export function assertAllowedUrl(u) {
  const url = new URL(u);
  if (url.protocol !== 'https:' || !ALLOWED_HOSTS.includes(url.hostname) || !url.pathname.startsWith(ALLOWED_PATH_PREFIX)) {
    throw new Error(`blocked upstream URL: ${url.origin}${url.pathname}`);
  }
  return url;
}

/** Fetch + decode one Terrarium tile (deduplicated, cached). */
export async function fetchTile(z, x, y, { fetchImpl = globalThis.fetch, cache = defaultCache, timeoutMs = 8_000, retries = 2 } = {}) {
  const hit = cache.getTile(z, x, y);
  if (hit) return hit;
  const key = `${z}/${x}/${y}`;
  let pending = inflight.get(cache);
  if (!pending) inflight.set(cache, (pending = new Map()));
  if (pending.has(key)) return pending.get(key);
  const p = withUpstreamSlot(async () => {
    const url = assertAllowedUrl(tileUrl(z, x, y, TERRARIUM_URL));
    if (!fetchImpl || fetchImpl === globalThis.fetch) {
      let png;
      for (let attempt = 1; ; attempt++) {
        try {
          png = await httpsGetBuffer(url, timeoutMs);
          break;
        } catch (e) {
          if ((e.status && e.status < 500) || attempt >= retries) throw new Error(`Terrain tile ${key}: ${upstreamReason(e)}`);
        }
      }
      return cache.putTile(z, x, y, png);
    }
    let res;
    for (let attempt = 1; ; attempt++) {
      try {
        res = await fetchImpl(url.href, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': `open-elevation-terrain/${VERSION}` } });
        if (res.status >= 500 && attempt < retries) continue;
        break;
      } catch (e) {
        if (attempt >= retries) throw new Error(`Terrain tile ${key}: ${upstreamReason(e)}`);
      }
    }
    if (!res.ok) throw new Error(`Terrain tile ${key}: HTTP ${res.status}`);
    if (Number(res.headers?.get?.('content-length')) > MAX_TILE_BYTES) throw new Error(`Terrain tile ${key}: response too large`);
    const png = Buffer.from(await res.arrayBuffer());
    if (png.length > MAX_TILE_BYTES) throw new Error(`Terrain tile ${key}: response too large`);
    return cache.putTile(z, x, y, png);
  });
  pending.set(key, p);
  try { return await p; } finally { pending.delete(key); }
}

function sampleTile(tile, px, py) {
  const W = tile.width, H = tile.height, e = tile.elevations;
  const fx = Math.max(0, Math.min(W - 1, px - 0.5)), fy = Math.max(0, Math.min(H - 1, py - 0.5));
  const x0 = Math.min(W - 2, Math.floor(fx)), y0 = Math.min(H - 2, Math.floor(fy)), tx = fx - x0, ty = fy - y0;
  const g = (i, j) => e[j * W + i];
  return (g(x0, y0) * (1 - tx) + g(x0 + 1, y0) * tx) * (1 - ty) + (g(x0, y0 + 1) * (1 - tx) + g(x0 + 1, y0 + 1) * tx) * ty;
}

/** Zoom 0..MAX_ZOOM; undefined or null means the default, anything that is not a number is an error. */
function clampZoom(z) {
  if (z === undefined || z === null) return DEFAULT_ZOOM;
  const n = toNumber(z);
  if (!Number.isFinite(n)) throw new RangeError(`zoom must be a number in 0..${MAX_ZOOM}`);
  return Math.max(0, Math.min(MAX_ZOOM, Math.trunc(n)));
}

/** Lower `zoom` until the path touches at most MAX_TILES_PER_PATH tiles. */
function boundedZoom(points, zoom) {
  let z = clampZoom(zoom);
  const count = () => new Set(points.map((p) => { const t = tileFor(p.lat, p.lng, z); return `${t.x}/${t.y}`; })).size;
  while (z > 0 && count() > MAX_TILES_PER_PATH) z--;
  return z;
}

/** A count: undefined or null means `dflt`, a number is cut to 1..max, anything else is an error. */
function countOf(v, name, dflt, max) {
  if (v === undefined || v === null) return dflt;
  const n = toNumber(v);
  if (!Number.isFinite(n)) throw new RangeError(`${name} must be a number`);
  return Math.max(1, Math.min(max, Math.trunc(n)));
}

// ------------------------------------------------------------ public API ---
const round1 = (v) => Math.round(v * 10) / 10;
const round2 = (v) => Math.round(v * 100) / 100;

/** A sample of the bundled grid; `fallback` carries the reason when live tiles were asked for but unavailable. */
function gridResult(lat, lng, fallback) {
  const grid = loadGrid();
  return {
    lat, lng, elevationM: round1(gridElevation(lat, lng, grid)),
    source: fallback ? 'offline-grid' : 'grid',
    ...(fallback ? { fallback: true, liveError: fallback } : {}),
    zoom: null, resolutionM: Math.round(grid.resDeg * 111320), attribution: ATTRIBUTION,
  };
}

async function pointElevation(lat, lng, { live, z, fetchImpl, cache }) {
  const t = tileFor(lat, lng, z);
  const cachedTile = cache.getTile(z, t.x, t.y);
  if (!live && !cachedTile) return gridResult(lat, lng);
  const base = { lat, lng, zoom: z, resolutionM: round1(metersPerPixel(lat, z)), attribution: ATTRIBUTION };
  if (!live) {
    const pointHit = cache.getPoint(lat, lng, z);
    if (pointHit !== null) return { ...base, elevationM: round1(pointHit), source: 'cache' };
  }
  let tile;
  try { tile = cachedTile ?? (await fetchTile(z, t.x, t.y, { fetchImpl, cache })); } catch (e) { return gridResult(lat, lng, e.message); }
  const m = sampleTile(tile, t.px, t.py);
  cache.putPoint(lat, lng, z, m);
  return { ...base, elevationM: round1(m), source: live ? 'terrarium' : 'cache', tile: { z, x: t.x, y: t.y } };
}

/**
 * Elevation (m above mean sea level; negative for bathymetry) at a point.
 * Without `live` the bundled 1° grid answers, or a tile that is already in `cache`.
 * With `live` a failed download falls back to the grid and says so (`fallback`, `liveError`).
 * @param {number} lat @param {number} lng
 * @param {{ live?: boolean, zoom?: number, fetchImpl?: typeof fetch, cache?: TileCache }} [opts]
 */
export async function getElevation(lat, lng, { live = false, zoom, fetchImpl, cache = defaultCache } = {}) {
  ({ lat, lng } = validLatLng(lat, lng));
  return pointElevation(lat, lng, { live: live === true, z: clampZoom(zoom), fetchImpl, cache });
}

async function prefetchTiles(points, { z, fetchImpl, cache, concurrency = 8 }) {
  const unique = new Map();
  for (const p of points) {
    const t = tileFor(p.lat, p.lng, z);
    const key = `${t.x}/${t.y}`;
    if (!unique.has(key) && !cache.getTile(z, t.x, t.y)) unique.set(key, t);
  }
  const list = [...unique.values()];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, async () => {
    while (next < list.length) {
      const { x, y } = list[next++];
      try { await fetchTile(z, x, y, { fetchImpl, cache }); } catch { /* reported per sample below */ }
    }
  }));
}

/**
 * Elevations for the samples of one path. A path is never a mix of sources: it is read
 * from tiles only when every sample has one, and from the bundled grid otherwise.
 */
async function elevations(points, { live = false, zoom, fetchImpl, cache = defaultCache } = {}) {
  let z = clampZoom(zoom);
  if (live) {
    z = boundedZoom(points, z);
    await prefetchTiles(points, { z, fetchImpl, cache });
  } else if (!points.every((p) => { const t = tileFor(p.lat, p.lng, z); return cache.getTile(z, t.x, t.y); })) {
    return points.map((p) => gridResult(p.lat, p.lng));
  }
  const out = [];
  for (const p of points) out.push(await pointElevation(p.lat, p.lng, { live, z, fetchImpl, cache }));
  const fb = out.find((e) => e.fallback);
  return fb ? points.map((p) => gridResult(p.lat, p.lng, fb.liveError)) : out;
}

/** Evenly spaced samples (by distance) along a great-circle polyline. */
export function samplePolyline(points, samples) {
  const pts = points.map(toPoint);
  if (pts.length < 2) throw new RangeError('at least two points are required');
  const want = toNumber(samples);
  if (Number.isNaN(want)) throw new RangeError('samples must be a number');
  const n = Math.max(2, Math.min(1024, Math.trunc(want)));
  const seg = [0];
  for (let i = 1; i < pts.length; i++) seg.push(seg[i - 1] + haversineM(pts[i - 1], pts[i]));
  const total = seg.at(-1);
  const out = [];
  for (let s = 0; s < n; s++) {
    const d = (total * s) / (n - 1);
    let i = 1;
    while (i < pts.length - 1 && seg[i] < d) i++;
    const len = seg[i] - seg[i - 1];
    const f = len > 0 ? Math.min(1, Math.max(0, (d - seg[i - 1]) / len)) : 0;
    out.push({ ...interpolateGreatCircle(pts[i - 1], pts[i], f), distanceM: d });
  }
  return { samples: out, totalM: total };
}

/**
 * Elevation profile along a polyline: distance, cumulative gain/loss, min/max and grade %.
 * @param {Array} points [[lat,lng], ...] or [{lat,lng}, ...]
 */
export async function elevationProfile(points, { samples = 32, live = false, zoom, fetchImpl, cache } = {}) {
  if (!Array.isArray(points)) throw new TypeError('points must be an array');
  const { samples: path, totalM } = samplePolyline(points, samples);
  const els = await elevations(path, { live: live === true, zoom, fetchImpl, cache });
  let gain = 0, loss = 0, maxGrade = 0;
  const rows = path.map((p, i) => {
    const e = els[i].elevationM;
    let gradePct = 0;
    if (i > 0) {
      const dz = e - els[i - 1].elevationM, dx = p.distanceM - path[i - 1].distanceM;
      if (dz > 0) gain += dz; else loss -= dz;
      gradePct = dx > 0 ? (dz / dx) * 100 : 0;
      maxGrade = Math.max(maxGrade, Math.abs(gradePct));
    }
    return { lat: +p.lat.toFixed(6), lng: +p.lng.toFixed(6), distanceM: round1(p.distanceM), elevationM: e, gradePct: round2(gradePct) };
  });
  const zs = rows.map((r) => r.elevationM);
  const fb = els[0].fallback ? els[0] : null;
  return {
    distanceM: round1(totalM), distanceKm: Math.round(totalM) / 1000,
    gainM: round1(gain), lossM: round1(loss),
    minM: Math.min(...zs), maxM: Math.max(...zs), startM: zs[0], endM: zs.at(-1),
    avgGradePct: totalM > 0 ? round2(((zs.at(-1) - zs[0]) / totalM) * 100) : 0,
    maxGradePct: round2(maxGrade),
    source: els[0].source, zoom: els[0].zoom,
    ...(fb ? { fallback: true, liveError: fb.liveError } : {}),
    attribution: ATTRIBUTION,
    samples: rows,
  };
}

const CARDINALS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
export const cardinal = (deg) => (deg === null ? null : CARDINALS[Math.round(deg / 22.5) % 16]);

/**
 * Horn (1981) 3×3 slope and aspect. Aspect is the compass bearing the slope faces
 * (direction of steepest descent), null on flat ground.
 */
export function hornSlope(z, spacingM) {
  const [a, b, c, d, , f, g, h, i] = z; // row-major, north row first
  const dzdx = ((c + 2 * f + i) - (a + 2 * d + g)) / (8 * spacingM); // + = rises eastward
  const dzdy = ((a + 2 * b + c) - (g + 2 * h + i)) / (8 * spacingM); // + = rises northward
  const grad = Math.hypot(dzdx, dzdy);
  const slopeDeg = Math.atan(grad) / RAD;
  const aspectDeg = grad < 1e-9 ? null : ((Math.atan2(-dzdx, -dzdy) / RAD) + 360) % 360;
  return { slopeDeg, slopePct: grad * 100, aspectDeg, dzdx, dzdy };
}

export async function terrainSlope(lat, lng, { live = false, zoom, spacingM, fetchImpl, cache = defaultCache } = {}) {
  ({ lat, lng } = validLatLng(lat, lng));
  if (spacingM !== undefined && spacingM !== null) spacingM = numberIn(spacingM, 'spacingM', 1, 200_000);
  const z = clampZoom(zoom), isGrid = (e) => e.source === 'grid' || e.source === 'offline-grid';
  const probe = await pointElevation(lat, lng, { live: live === true, z, fetchImpl, cache });
  let onGrid = isGrid(probe), fb = probe.fallback ? probe : null, s, els;
  for (;;) {
    // the kernel spans one grid cell or one tile pixel, unless the caller names a spacing
    s = spacingM ?? (onGrid ? loadGrid().resDeg * 111320 : Math.max(10, metersPerPixel(lat, z)));
    const dLat = (s / EARTH_RADIUS_M) / RAD;
    const dLng = dLat / Math.max(1e-6, Math.cos(lat * RAD));
    const pts = [];
    for (const dy of [1, 0, -1]) for (const dx of [-1, 0, 1]) pts.push({ lat: Math.max(-90, Math.min(90, lat + dy * dLat)), lng: wrapLng(lng + dx * dLng) });
    els = onGrid ? pts.map((p) => gridResult(p.lat, p.lng, fb?.liveError)) : await elevations(pts, { live: live === true, zoom: z, fetchImpl, cache });
    if (onGrid || !isGrid(els[0])) break;
    onGrid = true; fb = els[0].fallback ? els[0] : null; // a neighbour had no tile: use the grid for the whole kernel
  }
  const r = hornSlope(els.map((e) => e.elevationM), s);
  return {
    lat, lng, elevationM: els[4].elevationM,
    slopeDeg: round2(r.slopeDeg), slopePct: round2(r.slopePct),
    aspectDeg: r.aspectDeg === null ? null : round1(r.aspectDeg), aspectCardinal: cardinal(r.aspectDeg),
    spacingM: round1(s),
    source: els[4].source, zoom: els[4].zoom,
    ...(fb ? { fallback: true, liveError: fb.liveError } : {}),
    attribution: ATTRIBUTION,
  };
}

/**
 * Line of sight between two points over terrain, accounting for Earth curvature
 * (R = 6 371 000 m) and atmospheric refraction (effective radius R / (1 − k)).
 * Terrain at distance d along a path of length D is raised by d·(D − d) / (2·Re)
 * relative to the straight chord between the two eye points.
 * With `seaSurface` (default true) negative ground (bathymetry) is treated as the
 * 0 m sea surface, since sightlines travel over water, not along the sea floor.
 */
export async function lineOfSight(observer, target, {
  observerHeightM = 2, targetHeightM = 2, refractionK = DEFAULT_REFRACTION_K, samples = 48,
  live = false, zoom, fetchImpl, cache, observerElevationM, targetElevationM, elevations: given, seaSurface = true,
} = {}) {
  const o = toPoint(observer), t = toPoint(target);
  refractionK = toNumber(refractionK);
  if (!(refractionK >= 0 && refractionK < 1)) throw new RangeError('refractionK must be in [0, 1)');
  observerHeightM = numberIn(observerHeightM, 'observerHeightM', 0, 100_000);
  targetHeightM = numberIn(targetHeightM, 'targetHeightM', 0, 100_000);
  const hasGiven = given !== undefined && given !== null;
  if (hasGiven) {
    // one ground elevation per sample, both ends included; their count is the sample count
    if (!Array.isArray(given) || given.length < 2 || given.length > 1024) throw new RangeError('elevations must be an array of 2..1024 numbers');
    given = given.map((e) => numberIn(e, 'elevations[]', -12_000, 100_000));
    samples = given.length;
  } else {
    // Too few samples would skip the terrain in between and report a clear view.
    samples = Math.max(MIN_LOS_SAMPLES, toNumber(samples));
  }
  const { samples: path, totalM: D } = samplePolyline([o, t], samples);
  const els = hasGiven
    ? given.map((e) => ({ elevationM: e, source: 'given', zoom: null }))
    : await elevations(path, { live: live === true, zoom, fetchImpl, cache });
  const ground = els.map((e) => (seaSurface ? Math.max(0, e.elevationM) : e.elevationM));
  if (observerElevationM !== undefined && observerElevationM !== null) ground[0] = numberIn(observerElevationM, 'observerElevationM', -12_000, 100_000);
  if (targetElevationM !== undefined && targetElevationM !== null) ground[ground.length - 1] = numberIn(targetElevationM, 'targetElevationM', -12_000, 100_000);
  const Re = effectiveRadius(refractionK);
  const eyeO = ground[0] + observerHeightM, eyeT = ground.at(-1) + targetHeightM;
  let maxObs = -Infinity, blockedAt = null;
  const profile = path.map((p, i) => {
    const d = p.distanceM;
    const bulge = D > 0 ? (d * (D - d)) / (2 * Re) : 0;
    const sight = D > 0 ? eyeO + ((eyeT - eyeO) * d) / D : eyeO;
    const clearance = sight - (ground[i] + bulge);
    if (i > 0 && i < path.length - 1) {
      if (-clearance > maxObs) maxObs = -clearance;
      if (clearance < 0 && !blockedAt) blockedAt = { distanceKm: Math.round(d) / 1000, lat: +p.lat.toFixed(6), lng: +p.lng.toFixed(6), elevationM: ground[i] };
    }
    return { distanceKm: Math.round(d) / 1000, lat: +p.lat.toFixed(6), lng: +p.lng.toFixed(6), elevationM: round1(ground[i]), curvatureM: round2(bulge), sightlineM: round1(sight), clearanceM: round1(clearance) };
  });
  if (maxObs === -Infinity) maxObs = 0;
  const fb = els[0].fallback ? els[0] : null;
  return {
    visible: maxObs <= 0,
    maxObstructionM: round1(maxObs),
    horizonKm: Math.round(horizonDistanceM(eyeO, refractionK)) / 1000,
    distanceKm: Math.round(D) / 1000,
    observer: { ...o, groundM: round1(ground[0]), eyeM: round1(eyeO) },
    target: { ...t, groundM: round1(ground.at(-1)), eyeM: round1(eyeT) },
    refractionK, effectiveRadiusM: Math.round(Re),
    totalCurvatureDropM: round1(curvatureDropM(D, refractionK)),
    blockedAt,
    source: els[0].source, zoom: els[0].zoom,
    ...(fb ? { fallback: true, liveError: fb.liveError } : {}),
    attribution: ATTRIBUTION,
    profile,
  };
}

// -------------------------------------------------------------- landmarks ---
export const LANDMARK_KINDS = ['peak', 'volcano', 'pass', 'canyon', 'city', 'lake', 'depression', 'ocean', 'landmark'];

/** Bundled landmarks filtered by text (id, name or German name), kind and ISO country code. */
export function listLandmarks({ q = '', kind, country, limit } = {}) {
  if (kind !== undefined && kind !== null && kind !== '' && !LANDMARK_KINDS.includes(kind)) throw new RangeError(`kind must be one of ${LANDMARK_KINDS.join(', ')}`);
  const needle = String(q ?? '').toLowerCase(), cc = country ? String(country).toUpperCase() : '';
  return loadSeed().landmarks
    .filter((l) => (!kind || l.kind === kind) && (!cc || l.country === cc)
      && (!needle || l.id.includes(needle) || l.name.toLowerCase().includes(needle) || (l.nameDe ?? '').toLowerCase().includes(needle)))
    .slice(0, countOf(limit, 'limit', 200, 500));
}

export function getLandmark(id) { return loadSeed().landmarks.find((l) => l.id === id) ?? null; }

export function nearestLandmarks(lat, lng, { limit } = {}) {
  const p = validLatLng(lat, lng);
  return loadSeed().landmarks
    .map((l) => ({ ...l, distanceKm: Math.round(haversineM(p, l)) / 1000 }))
    .sort((a, b) => a.distanceKm - b.distanceKm)
    .slice(0, countOf(limit, 'limit', 5, 100));
}

/** Bundled example sightlines (observer, target, heights and labels). */
export function listSightlineRoutes() { return loadSeed().routes ?? []; }

/** @deprecated The landmarks and routes of `loadSeed()` under their former name. */
export function loadWorldLandmarks() {
  const s = loadSeed();
  return { count: s.landmarks.length, landmarks: s.landmarks, routes: s.routes ?? [] };
}

export { TILE_SIZE };
