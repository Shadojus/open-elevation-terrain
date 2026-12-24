// Zero-dependency REST server (node:http) for elevation, profiles, slope and line of sight.
import http from 'node:http';
import { createHash } from 'node:crypto';
import {
  VERSION, getElevation, elevationProfile, terrainSlope, lineOfSight, listLandmarks, getLandmark,
  nearestLandmarks, listSightlineRoutes, loadSources, loadSeed, toNumber, LANDMARK_KINDS, TileCache, MAX_ZOOM, DEFAULT_ZOOM,
} from './index.mjs';

export { VERSION };

/** Rate-limit key: IPv4 as-is, IPv6 collapsed to its /64. */
export function rateKey(addr = '') {
  let a = String(addr).replace(/^::ffff:/i, '');
  if (!a.includes(':')) return a;
  a = a.split('%')[0];
  if (a.includes('::')) {
    const [h, t] = a.split('::');
    const hs = h ? h.split(':') : [], ts = t ? t.split(':') : [];
    a = [...hs, ...Array(Math.max(0, 8 - hs.length - ts.length)).fill('0'), ...ts].join(':');
  }
  return a.split(':').slice(0, 4).map((g) => g.toLowerCase().padStart(4, '0')).join(':') + '::/64';
}

export class RateLimiter {
  constructor({ max = 120, windowMs = 60_000, now = Date.now, maxClients = 10_000 } = {}) {
    this.maxClients = maxClients; this.max = max; this.windowMs = windowMs; this.now = now; this.hits = new Map();
  }
  take(addr, cost = 1) {
    const k = rateKey(addr), t = this.now();
    let e = this.hits.get(k);
    if (!e || t - e.start >= this.windowMs) {
      e = { start: t, n: 0 };
      this.hits.delete(k); this.hits.set(k, e); // oldest window first
      if (this.hits.size > this.maxClients) this.hits.delete(this.hits.keys().next().value);
    }
    e.n += cost;
    return { ok: e.n <= this.max, remaining: Math.max(0, this.max - e.n), resetMs: e.start + this.windowMs - t };
  }
}

export function openApi() {
  const q = (name, schema, description, required = false) => ({ name, in: 'query', required, schema, description });
  const ok = (description, ref) => ({
    200: { description, content: { 'application/json': { schema: ref ? { $ref: `#/components/schemas/${ref}` } : { type: 'object' } } } },
    400: { description: 'Invalid parameters', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    429: { description: 'Rate limit exceeded (see Retry-After)', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
  });
  const lat = (n = 'lat') => q(n, { type: 'number', minimum: -90, maximum: 90 }, 'Latitude (WGS84 degrees)', true);
  const lng = (n = 'lng') => q(n, { type: 'number', minimum: -180, maximum: 180 }, 'Longitude (WGS84 degrees); `lon` is accepted too', true);
  const live = q('live', { type: 'boolean', default: false }, 'Decode live AWS Terrain Tiles (Terrarium PNG) instead of the bundled 1° grid. If a tile cannot be loaded the answer comes from the grid and carries fallback: true');
  const src = { source: { type: 'string', enum: ['grid', 'offline-grid', 'terrarium', 'cache'] }, zoom: { type: ['integer', 'null'], description: 'Tile zoom the answer was read at; null for the grid' }, fallback: { type: 'boolean' }, liveError: { type: 'string' }, attribution: { type: 'string' } };
  const point = { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' }, groundM: { type: 'number' }, eyeM: { type: 'number' } } };
  const zoom = q('zoom', { type: 'integer', minimum: 0, maximum: MAX_ZOOM, default: DEFAULT_ZOOM }, 'Tile zoom for live lookups; paths that would touch more than 48 tiles use a coarser zoom');
  return {
    openapi: '3.1.0',
    info: {
      title: 'Open Elevation Terrain API', version: VERSION,
      description: 'Global elevation, elevation profiles, Horn terrain slope/aspect and Earth-curvature + refraction aware line of sight. Offline 1° grid by default; live mode decodes AWS Terrain Tiles (SRTM, GMTED2010, ETOPO1).',
      license: { name: 'MIT', identifier: 'MIT' },
    },
    paths: {
      '/health': { get: { summary: 'Liveness', responses: ok('OK') } },
      '/openapi.json': { get: { summary: 'This document', responses: ok('OpenAPI 3.1 document') } },
      '/v1/sources': { get: { summary: 'Data sources, licences, attribution and allowed upstream hosts', responses: ok('Sources') } },
      '/v1/elevation': { get: { summary: 'Elevation at a point', parameters: [lat(), lng(), live, zoom], responses: ok('Elevation', 'Elevation') } },
      '/v1/profile': {
        get: {
          summary: 'Elevation profile along a polyline',
          parameters: [q('path', { type: 'string', example: '45.8326,6.8652|45.9764,7.6586' }, 'lat,lng pairs separated by |', true), q('samples', { type: 'integer', minimum: 2, maximum: 512, default: 32 }), live, zoom],
          responses: ok('Profile', 'Profile'),
        },
      },
      '/v1/slope': { get: { summary: 'Terrain slope and aspect (Horn 3×3)', parameters: [lat(), lng(), live, zoom, q('spacing_m', { type: 'number', minimum: 1 }, 'Kernel spacing in metres')], responses: ok('Slope', 'Slope') } },
      '/v1/los': {
        get: {
          summary: 'Line of sight between two points (Earth curvature + atmospheric refraction)',
          parameters: [lat('from_lat'), lng('from_lng'), lat('to_lat'), lng('to_lng'),
            q('observer_height_m', { type: 'number', minimum: 0, maximum: 100_000, default: 2 }), q('target_height_m', { type: 'number', minimum: 0, maximum: 100_000, default: 2 }),
            q('refraction_k', { type: 'number', minimum: 0, maximum: 0.99, default: 0.13 }), q('samples', { type: 'integer', minimum: 16, maximum: 512, default: 48 }), live, zoom],
          responses: ok('Line of sight', 'LineOfSight'),
        },
      },
      '/v1/landmarks': {
        get: {
          summary: 'Reference landmarks (published elevation vs DEM samples); filter or find nearest',
          parameters: [q('q', { type: 'string' }), q('kind', { type: 'string', enum: LANDMARK_KINDS }), q('country', { type: 'string' }), q('lat', { type: 'number' }, 'With lng: nearest-first'), q('lng', { type: 'number' }), q('limit', { type: 'integer', minimum: 1, maximum: 500, default: 200 })],
          responses: ok('Landmarks', 'Landmarks'),
        },
      },
      '/v1/landmarks/{id}': { get: { summary: 'One landmark', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', pattern: '^[a-z0-9-]{1,64}$' } }], responses: { ...ok('Landmark', 'Landmark'), 404: { description: 'Not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } } } } },
      '/v1/routes': { get: { summary: 'Example sightlines (observer, target, heights, labels) to try with /v1/los', responses: ok('Routes', 'Routes') } },
    },
    components: {
      schemas: {
        Error: { type: 'object', properties: { error: { type: 'string' } }, required: ['error'] },
        Elevation: { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' }, elevationM: { type: 'number', description: 'Metres above mean sea level; negative below' }, ...src, tile: { type: 'object' }, resolutionM: { type: 'number' } }, required: ['lat', 'lng', 'elevationM', 'source'] },
        Profile: { type: 'object', properties: { distanceM: { type: 'number' }, distanceKm: { type: 'number' }, gainM: { type: 'number' }, lossM: { type: 'number' }, minM: { type: 'number' }, maxM: { type: 'number' }, startM: { type: 'number' }, endM: { type: 'number' }, avgGradePct: { type: 'number' }, maxGradePct: { type: 'number' }, ...src, samples: { type: 'array', items: { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' }, distanceM: { type: 'number' }, elevationM: { type: 'number' }, gradePct: { type: 'number' } } } } }, required: ['distanceM', 'gainM', 'lossM', 'minM', 'maxM', 'source', 'samples'] },
        Slope: { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' }, elevationM: { type: 'number' }, slopeDeg: { type: 'number' }, slopePct: { type: 'number' }, aspectDeg: { type: ['number', 'null'], description: 'Compass bearing the slope faces; null on flat ground' }, aspectCardinal: { type: ['string', 'null'] }, spacingM: { type: 'number' }, ...src }, required: ['slopeDeg', 'aspectDeg', 'source'] },
        LineOfSight: { type: 'object', properties: { visible: { type: 'boolean' }, maxObstructionM: { type: 'number', description: 'Highest terrain above the sightline; zero or negative means clear by that margin' }, horizonKm: { type: 'number' }, distanceKm: { type: 'number' }, observer: point, target: point, refractionK: { type: 'number' }, effectiveRadiusM: { type: 'number' }, totalCurvatureDropM: { type: 'number' }, blockedAt: { type: ['object', 'null'] }, ...src, profile: { type: 'array', items: { type: 'object', properties: { distanceKm: { type: 'number' }, lat: { type: 'number' }, lng: { type: 'number' }, elevationM: { type: 'number' }, curvatureM: { type: 'number' }, sightlineM: { type: 'number' }, clearanceM: { type: 'number' } } } } }, required: ['visible', 'maxObstructionM', 'horizonKm', 'source', 'profile'] },
        Landmark: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' }, nameDe: { type: 'string' }, country: { type: 'string', description: 'ISO 3166-1 alpha-2' }, kind: { type: 'string', enum: LANDMARK_KINDS }, lat: { type: 'number' }, lng: { type: 'number' }, elevationM: { type: 'number', description: 'Published reference elevation' }, demElevationM: { type: 'number', description: 'Terrain Tiles sample at demZoom' }, demZoom: { type: 'integer' }, gridElevationM: { type: 'number', description: 'Bundled 1° grid sample' }, distanceKm: { type: 'number' } }, required: ['id', 'name', 'country', 'kind', 'lat', 'lng', 'elevationM', 'demElevationM', 'gridElevationM'] },
        Landmarks: { type: 'object', properties: { count: { type: 'integer' }, landmarks: { type: 'array', items: { $ref: '#/components/schemas/Landmark' } } }, required: ['count', 'landmarks'] },
        Routes: { type: 'object', properties: { count: { type: 'integer' }, routes: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, lat1: { type: 'number' }, lon1: { type: 'number' }, lat2: { type: 'number' }, lon2: { type: 'number' }, obsH: { type: 'number' }, tgtH: { type: 'number' }, samples: { type: 'integer' }, continent: { type: 'string' }, en: { type: 'string' }, de: { type: 'string' } } } } }, required: ['count', 'routes'] },
      },
    },
  };
}

class BadRequest extends Error {}
const num = (v, d) => (v === null || v === '' || v === undefined ? d : toNumber(v));
const bool = (v) => v === '1' || v === 'true' || v === 'yes';
const clampInt = (v, d, lo, hi) => { const n = Math.trunc(num(v, d)); if (!Number.isFinite(n)) throw new BadRequest('integer parameter is not a number'); return Math.min(hi, Math.max(lo, n)); };
function coord(sp, latKey, lngKeys) {
  const la = sp.get(latKey), lo = lngKeys.map((k) => sp.get(k)).find((v) => v !== null);
  const lat = toNumber(la), lng = toNumber(lo);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw new BadRequest(`${latKey} (-90..90) and ${lngKeys[0]} (-180..180) are required`);
  }
  return { lat, lng };
}

/**
 * `clientAddress(req)` names the client for the rate limit. The default is the socket
 * address, which behind a reverse proxy is the proxy itself: pass a function that reads
 * the address your own proxy sets (and only that one) when you run behind one.
 */
export function createServer({ limiter = new RateLimiter(), fetchImpl, cache = new TileCache(), allowLive = true, clientAddress = (req) => req.socket.remoteAddress } = {}) {
  const sources = loadSources();
  const json = (req, res, status, body, extra = {}) => {
    const payload = JSON.stringify(body);
    const etag = `"${createHash('sha256').update(payload).digest('base64url').slice(0, 27)}"`;
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': 'ETag, Retry-After, X-RateLimit-Limit, X-RateLimit-Remaining',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'public, max-age=300',
      ETag: etag, ...extra,
    };
    const inm = req.headers['if-none-match'];
    if (status === 200 && inm && inm.split(',').map((t) => t.trim()).some((t) => t === etag || t === `W/${etag}` || t === '*')) { res.writeHead(304, headers); return res.end(); }
    res.writeHead(status, headers);
    res.end(req.method === 'HEAD' ? undefined : payload);
  };
  const err = (req, res, status, message) => json(req, res, status, { error: message }, { 'Cache-Control': 'no-store' });

  return http.createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (req, res) => {
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS', 'Access-Control-Allow-Headers': 'If-None-Match', 'Access-Control-Max-Age': '86400' });
        return res.end();
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return err(req, res, 405, 'method not allowed');
      const url = new URL(req.url, 'http://localhost');
      let end = url.pathname.length;
      while (end > 1 && url.pathname[end - 1] === '/') end--;
      const p = url.pathname.slice(0, end);
      const sp = url.searchParams;
      const live = allowLive && bool(sp.get('live'));
      const rl = limiter.take(clientAddress(req), live ? 5 : 1);
      res.setHeader('X-RateLimit-Limit', String(limiter.max));
      res.setHeader('X-RateLimit-Remaining', String(rl.remaining));
      if (!rl.ok) { res.setHeader('Retry-After', String(Math.ceil(rl.resetMs / 1000))); return err(req, res, 429, 'rate limit exceeded'); }
      const zoom = clampInt(sp.get('zoom'), DEFAULT_ZOOM, 0, MAX_ZOOM);
      const opts = { live, zoom, fetchImpl, cache };

      if (p === '/' || p === '/health') return json(req, res, 200, { status: 'ok', version: VERSION, landmarks: loadSeed().landmarks.length, grid: `${loadSeed().grid.width}x${loadSeed().grid.height}@${loadSeed().grid.resDeg}°`, live: allowLive }, { 'Cache-Control': 'no-store' });
      if (p === '/openapi.json') return json(req, res, 200, openApi());
      if (p === '/v1/sources') return json(req, res, 200, sources);
      if (p === '/v1/elevation') {
        const { lat, lng } = coord(sp, 'lat', ['lng', 'lon']);
        return json(req, res, 200, await getElevation(lat, lng, opts));
      }
      if (p === '/v1/profile') {
        const raw = sp.get('path') ?? '';
        const pts = raw.split('|').filter(Boolean).map((s) => s.split(',').map(toNumber));
        if (pts.length < 2 || pts.length > 100 || pts.some((x) => x.length !== 2 || !x.every(Number.isFinite) || Math.abs(x[0]) > 90 || Math.abs(x[1]) > 180)) {
          throw new BadRequest('path must be 2..100 "lat,lng" pairs separated by |');
        }
        return json(req, res, 200, await elevationProfile(pts, { ...opts, samples: clampInt(sp.get('samples'), 32, 2, 512) }));
      }
      if (p === '/v1/slope') {
        const { lat, lng } = coord(sp, 'lat', ['lng', 'lon']);
        const spacingM = sp.get('spacing_m') === null ? undefined : toNumber(sp.get('spacing_m'));
        if (spacingM !== undefined && !(spacingM >= 1 && spacingM <= 200_000)) throw new BadRequest('spacing_m must be 1..200000');
        return json(req, res, 200, await terrainSlope(lat, lng, { ...opts, spacingM }));
      }
      if (p === '/v1/los') {
        const from = coord(sp, 'from_lat', ['from_lng', 'from_lon']);
        const to = coord(sp, 'to_lat', ['to_lng', 'to_lon']);
        const observerHeightM = num(sp.get('observer_height_m'), 2), targetHeightM = num(sp.get('target_height_m'), 2), refractionK = num(sp.get('refraction_k'), 0.13);
        if (![observerHeightM, targetHeightM].every((h) => Number.isFinite(h) && h >= 0 && h <= 100_000)) throw new BadRequest('heights must be 0..100000 m');
        if (!(refractionK >= 0 && refractionK < 1)) throw new BadRequest('refraction_k must be in [0, 1)');
        return json(req, res, 200, await lineOfSight(from, to, { ...opts, observerHeightM, targetHeightM, refractionK, samples: clampInt(sp.get('samples'), 48, 16, 512) }));
      }
      if (p === '/v1/landmarks') {
        const limit = clampInt(sp.get('limit'), 200, 1, 500);
        if (sp.get('lat') !== null || sp.get('lng') !== null || sp.get('lon') !== null) {
          const { lat, lng } = coord(sp, 'lat', ['lng', 'lon']);
          const items = nearestLandmarks(lat, lng, { limit });
          return json(req, res, 200, { count: items.length, landmarks: items });
        }
        const kind = sp.get('kind');
        if (kind && !LANDMARK_KINDS.includes(kind)) throw new BadRequest(`kind must be one of ${LANDMARK_KINDS.join(', ')}`);
        const items = listLandmarks({ q: sp.get('q') ?? '', kind, country: sp.get('country'), limit });
        return json(req, res, 200, { count: items.length, landmarks: items });
      }
      if (p === '/v1/routes') { const routes = listSightlineRoutes(); return json(req, res, 200, { count: routes.length, routes }); }
      const m = p.match(/^\/v1\/landmarks\/([a-z0-9-]{1,64})$/);
      if (m) { const l = getLandmark(m[1]); return l ? json(req, res, 200, l) : err(req, res, 404, 'landmark not found'); }
      return err(req, res, 404, 'not found');
    } catch (e) {
      if (e instanceof BadRequest || e instanceof RangeError) return err(req, res, 400, e.message);
      if (/Terrain tile|fetch|abort|timeout/i.test(String(e?.message ?? e?.name))) return err(req, res, 502, 'upstream terrain tile unavailable');
      return err(req, res, 500, 'internal error');
    }
  });
}

export function listen({ port = 8787, host = '127.0.0.1', ...opts } = {}) {
  const server = createServer(opts);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}
