// Zero-dependency MCP server: JSON-RPC 2.0 over stdio (newline-delimited).
// Speaks the handshake revisions 2024-11-05 to 2025-11-25 (tools only, no batching).
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
import {
  VERSION, getElevation, elevationProfile, terrainSlope, lineOfSight,
  listLandmarks, nearestLandmarks, listSightlineRoutes, loadSources, toNumber, LANDMARK_KINDS, TileCache, MAX_ZOOM,
} from './index.mjs';

/** Revisions this server speaks, newest first. A client that asks for another one is offered the newest. */
export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
export const PROTOCOL_VERSION = PROTOCOL_VERSIONS[0];

const latP = { type: 'number', minimum: -90, maximum: 90 };
const lngP = { type: 'number', minimum: -180, maximum: 180 };
const pointP = { type: 'object', properties: { lat: latP, lng: lngP }, required: ['lat', 'lng'] };
const liveP = { type: 'boolean', default: false, description: 'Decode live AWS Terrain Tiles (needs network); default uses the bundled offline 1° grid' };
const zoomP = { type: 'integer', minimum: 0, maximum: MAX_ZOOM, default: 12, description: 'Tile zoom for live lookups (≈38 m/px at z12 on the equator); long paths use a coarser zoom' };

export const TOOLS = [
  {
    name: 'get_point_elevation',
    description: 'Elevation in metres above mean sea level (negative = below sea level / bathymetry) at a WGS84 coordinate.',
    inputSchema: { type: 'object', properties: { lat: latP, lng: lngP, live: liveP, zoom: zoomP }, required: ['lat', 'lng'] },
  },
  {
    name: 'compute_elevation_profile',
    description: 'Elevation profile along a great-circle polyline: distance, cumulative gain/loss, min/max elevation and grade %.',
    inputSchema: { type: 'object', properties: { points: { type: 'array', items: pointP, minItems: 2, maxItems: 100 }, samples: { type: 'integer', minimum: 2, maximum: 512, default: 32 }, live: liveP, zoom: zoomP }, required: ['points'] },
  },
  {
    name: 'compute_terrain_slope',
    description: 'Terrain slope (degrees and %) and aspect (compass direction the slope faces) using Horn\'s 3×3 method.',
    inputSchema: { type: 'object', properties: { lat: latP, lng: lngP, spacing_m: { type: 'number', minimum: 1, maximum: 200_000 }, live: liveP, zoom: zoomP }, required: ['lat', 'lng'] },
  },
  {
    name: 'check_line_of_sight',
    description: 'Whether a target is visible from an observer over terrain, accounting for Earth curvature (R = 6 371 km) and atmospheric refraction k. Returns visible, maxObstructionM, horizonKm and the sampled profile.',
    inputSchema: {
      type: 'object',
      properties: {
        observer: pointP, target: pointP,
        observer_height_m: { type: 'number', minimum: 0, maximum: 100_000, default: 2 }, target_height_m: { type: 'number', minimum: 0, maximum: 100_000, default: 2 },
        refraction_k: { type: 'number', minimum: 0, maximum: 0.99, default: 0.13 }, samples: { type: 'integer', minimum: 16, maximum: 512, default: 48 },
        include_profile: { type: 'boolean', default: false }, live: liveP, zoom: zoomP,
      },
      required: ['observer', 'target'],
    },
  },
  {
    name: 'list_landmarks',
    description: 'List or search bundled reference landmarks (peaks, volcanoes, depressions, lakes, ocean deeps, high cities), or find landmarks nearest to coordinates.',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: 'Optional search substring matching landmark id or name' },
        kind: { type: 'string', enum: LANDMARK_KINDS, description: 'Optional kind filter' },
        country: { type: 'string', description: 'Optional ISO-3166-1 alpha-2 country code' },
        lat: latP,
        lng: lngP,
        limit: { type: 'integer', minimum: 1, maximum: 500, default: 50 },
      },
    },
  },
  {
    name: 'list_sightline_routes',
    description: 'Bundled example sightlines (observer, target, heights in metres, English and German labels) to try with check_line_of_sight.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_elevation_sources',
    description: 'List elevation data sources (AWS Terrain Tiles Terrarium, SRTM, GMTED2010, ETOPO1), licenses, attribution, and allowed upstream hosts.',
    inputSchema: { type: 'object', properties: {} },
  },
].map((t) => ({ ...t, annotations: { readOnlyHint: true, openWorldHint: t.name.startsWith('list_') ? false : true } })); // nothing here changes anything; live lookups reach AWS

const capSamples = (v, d) => Math.min(512, toNumber(v ?? d)); // NaN is rejected by the library

export function createHandler({ fetchImpl, cache = new TileCache() } = {}) {
  const text = (obj, isError = false) => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }], ...(isError ? { isError: true } : {}) });
  const callTool = async (name, a) => {
    if (a === null || typeof a !== 'object' || Array.isArray(a)) return text({ error: 'arguments must be an object' }, true);
    const o = { live: a.live === true, zoom: a.zoom, fetchImpl, cache };
    try {
      switch (name) {
        case 'get_point_elevation': return text(await getElevation(a.lat, a.lng, o));
        case 'compute_elevation_profile': {
          if (!Array.isArray(a.points) || a.points.length > 100) return text({ error: 'points must be an array of 2..100 {lat,lng}' }, true);
          const r = await elevationProfile(a.points, { ...o, samples: capSamples(a.samples, 32) });
          return text(r);
        }
        case 'compute_terrain_slope': return text(await terrainSlope(a.lat, a.lng, { ...o, spacingM: a.spacing_m }));
        case 'check_line_of_sight': {
          const r = await lineOfSight(a.observer, a.target, {
            ...o, observerHeightM: a.observer_height_m ?? 2, targetHeightM: a.target_height_m ?? 2,
            refractionK: a.refraction_k ?? 0.13, samples: capSamples(a.samples, 48),
          });
          if (!a.include_profile) r.profile = `${r.profile.length} samples (set include_profile: true to return them)`;
          return text(r);
        }
        case 'list_landmarks': {
          const limit = a.limit ?? 50;
          if ((a.lat === undefined) !== (a.lng === undefined)) return text({ error: 'lat and lng must be given together' }, true);
          const items = a.lat !== undefined
            ? nearestLandmarks(a.lat, a.lng, { limit })
            : listLandmarks({ q: a.q ?? '', kind: a.kind, country: a.country, limit });
          return text({ count: items.length, landmarks: items });
        }
        case 'list_sightline_routes': { const routes = listSightlineRoutes(); return text({ count: routes.length, routes }); }
        case 'list_elevation_sources':
          return text(loadSources());
        default: return null;
      }
    } catch (e) {
      return text({ error: e.message }, true);
    }
  };
  return async function handle(msg) {
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid Request' } };
    if (msg.id !== undefined && msg.id !== null && !['string', 'number'].includes(typeof msg.id)) return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    const isNote = msg.id === undefined || msg.id === null;
    const ok = (result) => (isNote ? null : { jsonrpc: '2.0', id: msg.id, result });
    const fail = (code, message) => (isNote ? null : { jsonrpc: '2.0', id: msg.id, error: { code, message } });
    switch (msg.method) {
      case 'initialize': return ok({ protocolVersion: PROTOCOL_VERSIONS.includes(msg.params?.protocolVersion) ? msg.params.protocolVersion : PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: 'open-elevation-terrain', version: VERSION } });
      case 'ping': return ok({});
      case 'tools/list': return ok({ tools: TOOLS });
      case 'tools/call': {
        const r = await callTool(msg.params?.name, msg.params?.arguments ?? {});
        return r ? ok(r) : fail(-32602, `Unknown tool: ${typeof msg.params?.name === 'string' ? msg.params.name.slice(0, 100) : '(no name)'}`);
      }
      default: return msg.method.startsWith('notifications/') ? null : fail(-32601, `Method not found: ${msg.method.slice(0, 100)}`);
    }
  };
}

export function serveStdio({ input = process.stdin, output = process.stdout, ...opts } = {}) {
  const handle = createHandler(opts);
  const rl = createInterface({ input });
  const send = (o) => output.write(JSON.stringify(o) + '\n');
  let queue = Promise.resolve();
  rl.on('line', (line) => {
    if (!line.trim()) return;
    queue = queue.then(async () => {
      let msg;
      try { msg = JSON.parse(line); } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
      try { const r = await handle(msg); if (r) send(r); } catch { send({ jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32603, message: 'Internal error' } }); }
    });
  });
  return rl;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) serveStdio();
