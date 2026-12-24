// Contract tests — offline, zero dependencies (node:test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as T from '../src/index.mjs';
import { createServer, RateLimiter, rateKey, openApi } from '../src/server.mjs';
import { createHandler, TOOLS, PROTOCOL_VERSION, PROTOCOL_VERSIONS, serveStdio } from '../src/mcp.mjs';
import { run, parseArgs } from '../src/cli.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg ?? ''} expected ${b} ± ${tol}, got ${a}`);

// ----------------------------------------------------------- PNG codec ---
function rawChunk(type, body) {
  const head = Buffer.alloc(8); head.writeUInt32BE(body.length, 0); head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4); crc.writeUInt32BE(T.crc32(Buffer.concat([head.subarray(4), body])), 0);
  return Buffer.concat([head, body, crc]);
}
function handPng({ width, height, bitDepth, colorType, rows, plte, trns }) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = bitDepth; ihdr[9] = colorType;
  const raw = Buffer.concat(rows.map((r) => Buffer.from([0, ...r])));
  return Buffer.concat([T.PNG_SIGNATURE, rawChunk('IHDR', ihdr), ...(plte ? [rawChunk('PLTE', Buffer.from(plte))] : []), ...(trns ? [rawChunk('tRNS', Buffer.from(trns))] : []), rawChunk('IDAT', deflateSync(raw)), rawChunk('IEND', Buffer.alloc(0))]);
}

test('crc32 matches the PNG/zlib reference value', () => {
  assert.equal(T.crc32(Buffer.from('IEND')), 0xae426082);
  assert.equal(T.crc32(Buffer.from('123456789')), 0xcbf43926);
});

test('PNG roundtrip through every scanline filter 0–4 (RGB, RGBA, grey, grey+alpha)', () => {
  for (const channels of [1, 2, 3, 4]) {
    const width = 37, height = 23;
    const data = new Uint8Array(width * height * channels);
    for (let i = 0; i < data.length; i++) data[i] = (i * 31 + ((i / 7) | 0) * 17) & 0xff;
    for (const filter of [0, 1, 2, 3, 4, 'cycle', 'auto']) {
      const png = T.encodePng({ width, height, channels, data }, { filter });
      const out = T.decodePng(png);
      assert.equal(out.width, width); assert.equal(out.height, height); assert.equal(out.channels, channels);
      assert.deepEqual(Buffer.from(out.data), Buffer.from(data), `channels=${channels} filter=${filter}`);
    }
  }
});

test('PNG decoder handles palette (+tRNS) and 16-bit images', () => {
  const pal = handPng({ width: 3, height: 2, bitDepth: 8, colorType: 3, rows: [[0, 1, 2], [2, 1, 0]], plte: [255, 0, 0, 0, 255, 0, 0, 0, 255], trns: [128] });
  const p = T.decodePng(pal);
  assert.equal(p.channels, 4);
  assert.deepEqual([...p.data.subarray(0, 8)], [255, 0, 0, 128, 0, 255, 0, 255]);
  const sixteen = handPng({ width: 2, height: 1, bitDepth: 16, colorType: 0, rows: [[0x12, 0x34, 0xab, 0xcd]] });
  assert.deepEqual([...T.decodePng(sixteen).data], [0x12, 0xab]);
});

test('PNG decoder rejects bad signature, CRC corruption and unknown filters', () => {
  const png = T.encodePng({ width: 4, height: 4, channels: 3, data: new Uint8Array(48).fill(7) });
  assert.throws(() => T.decodePng(Buffer.from('not a png at all')), /signature/);
  const bad = Buffer.from(png); bad[29] ^= 0xff; // corrupt IHDR CRC without altering header fields
  assert.throws(() => T.decodePng(bad), /CRC/);
  assert.doesNotThrow(() => T.decodePng(bad, { checkCrc: false }));
  const weird = handPng({ width: 1, height: 1, bitDepth: 8, colorType: 2, rows: [[1, 2, 3]] });
  const ihdrEnd = 8 + 12 + 13; // patch the filter byte inside the compressed stream → rebuild instead
  const rawRow = Buffer.from([9, 1, 2, 3]);
  const patched = Buffer.concat([weird.subarray(0, ihdrEnd), rawChunk('IDAT', deflateSync(rawRow)), rawChunk('IEND', Buffer.alloc(0))]);
  assert.throws(() => T.decodePng(patched), /filter type 9/);
});

// ------------------------------------------------------------ Terrarium ---
test('Terrarium formula: (R*256 + G + B/256) - 32768', () => {
  assert.equal(T.terrariumToMeters(128, 0, 0), 0);
  assert.equal(T.terrariumToMeters(162, 144, 0), 8848);
  assert.equal(T.terrariumToMeters(126, 66, 128), -445.5);
  for (const m of [0, 1, -1, 8848.25, -10935, -430.5, 123.75, 32767.5, -32768]) near(T.terrariumToMeters(...T.metersToTerrarium(m)), m, 1 / 256 + 1e-9, `m=${m}`);
});

test('synthetic Terrarium tile: encode → valid PNG → decode roundtrip', () => {
  const W = 256, H = 256, el = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) el[y * W + x] = -500 + x * 13.25 + y * 7.5 - (x * y) / 64;
  const png = T.encodeTerrarium(W, H, el, { filter: 'cycle' });
  assert.ok(png.subarray(0, 8).equals(T.PNG_SIGNATURE));
  const head = T.decodePng(png);
  assert.equal(head.colorType, 2); assert.equal(head.bitDepth, 8);
  const back = T.decodeTerrarium(png);
  assert.equal(back.width, W);
  let maxErr = 0;
  for (let i = 0; i < el.length; i++) maxErr = Math.max(maxErr, Math.abs(back.elevations[i] - el[i]));
  assert.ok(maxErr <= 1 / 256 + 1e-6, `max error ${maxErr}`);
});

test('slippy-map tile math', () => {
  assert.deepEqual(T.tileFor(0, 0, 1), { z: 1, x: 1, y: 1, px: 0, py: 0 });
  const t = T.tileFor(27.9881, 86.925, 12);
  assert.equal(t.x, 3037); assert.equal(t.y, 1716);
  assert.equal(T.tileUrl(12, 3037, 1716), 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/12/3037/1716.png');
  near(T.metersPerPixel(0, 12), 38.22, 0.01);
});

// --------------------------------------------------------- data bundle ---
test('seed.json + dem.png bundle: grid integrity, landmarks, routes, sources', () => {
  const seed = T.loadSeed();
  const png = readFileSync(join(ROOT, 'data', seed.grid.file));
  assert.equal(createHash('sha256').update(png).digest('hex'), seed.grid.sha256);
  const g = T.loadGrid();
  assert.equal(g.elevations.length, g.width * g.height);
  assert.equal(g.width * g.resDeg, 360); assert.equal(g.height * g.resDeg, 180);
  assert.ok(seed.landmarks.length >= 500, `landmarks: ${seed.landmarks.length}`);
  assert.equal(new Set(seed.landmarks.map((l) => l.id)).size, seed.landmarks.length);
  for (const l of seed.landmarks) {
    assert.ok(T.LANDMARK_KINDS.includes(l.kind), l.id);
    assert.ok(Math.abs(l.lat) <= 90 && Math.abs(l.lng) <= 180, l.id);
    for (const k of ['elevationM', 'demElevationM', 'gridElevationM']) assert.equal(typeof l[k], 'number', `${l.id}.${k}`);
    assert.match(l.country, /^[A-Z]{2}$/);
    assert.match(l.id, /^[a-z0-9-]{1,64}$/);
    assert.equal(l.demZoom, 12, l.id);
    // a summit sits where the tiles say there is one: no feet for metres, no misplaced coordinates
    // Antarctica is only coarsely covered by the Terrain Tiles, summits there are flattened.
    if ((l.kind === 'peak' || l.kind === 'volcano') && l.country !== 'AQ') assert.ok(l.elevationM - l.demElevationM <= Math.max(350, 0.06 * l.elevationM) && l.demElevationM - l.elevationM <= 120, `${l.id}: published ${l.elevationM}, tiles ${l.demElevationM}`);
    if (l.kind === 'lake' && !/Caspian|Baikal|Titicaca/.test(l.name)) assert.ok(Math.abs(l.elevationM - l.demElevationM) <= 40, l.id);
    if (l.kind !== 'canyon') assert.doesNotMatch(l.name, /\b(River|Ocean|Channel|Bight|Gulf)\b/, 'rivers and seas have no single elevation');
  }
  assert.ok(seed.landmarks.filter((l) => l.demElevationM !== l.elevationM).length > seed.landmarks.length / 2, 'demElevationM is measured, not copied from the published figure');
  assert.equal(seed.routes.length, 24);
  assert.deepEqual(T.listSightlineRoutes(), seed.routes);
  for (const r of seed.routes) assert.ok(Math.abs(r.lat1) <= 90 && Math.abs(r.lat2) <= 90 && r.obsH >= 0 && r.tgtH >= 0 && r.en && r.de, r.id);
  assert.equal(T.loadWorldLandmarks().count, seed.landmarks.length);
  const ev = T.getLandmark('everest');
  assert.equal(ev.elevationM, 8849); assert.ok(ev.demElevationM > 8500, 'Terrain Tiles Everest summit sample');
  assert.ok(T.getLandmark('dead-sea').demElevationM < -300);
  const src = T.loadSources();
  const aws = src.sources.find((s) => s.id === 'aws-terrain-tiles');
  assert.deepEqual(aws.allowedHosts, ['s3.amazonaws.com']);
  for (const id of ['srtm', 'gmted2010', 'etopo1']) assert.ok(src.sources.find((s) => s.id === id), id);
});

test('mirrored data in docs/ and python/ has not drifted', () => {
  const r = spawnSync(process.execPath, [join(ROOT, 'tools', 'build-data.mjs'), '--check'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

test('package.json is zero-dependency', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, '@shadojus/open-elevation-terrain');
  assert.deepEqual(pkg.dependencies, {});
  assert.equal(pkg.devDependencies, undefined);
  // one version on every surface
  assert.equal(pkg.version, T.VERSION);
  assert.match(readFileSync(join(ROOT, 'python', 'pyproject.toml'), 'utf8'), new RegExp(`^version = "${T.VERSION}"$`, 'm'));
  assert.match(readFileSync(join(ROOT, 'python', 'shadojus_elevation_terrain', 'terrain.py'), 'utf8'), new RegExp(`^VERSION = "${T.VERSION}"$`, 'm'));
  assert.match(readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8'), new RegExp(`^## ${T.VERSION.replaceAll('.', '\\.')} `, 'm'));
});

// ------------------------------------------------------- offline lookups ---
test('getElevation (offline grid): Himalaya high, Pacific deep, validation', async () => {
  const ev = await T.getElevation(27.9881, 86.925);
  assert.equal(ev.source, 'grid');
  assert.ok(ev.elevationM > 3000, `Everest grid ${ev.elevationM}`);
  assert.ok((await T.getElevation(0, -150)).elevationM < -3000);
  assert.ok((await T.getElevation(-80, 0)).elevationM > 1500, 'Antarctic ice sheet');
  near((await T.getElevation(0, 180)).elevationM, (await T.getElevation(0, -180)).elevationM, 1e-6, 'antimeridian wraps');
  await assert.rejects(T.getElevation(91, 0), RangeError);
  await assert.rejects(T.getElevation(0, 'x'), RangeError);
});

test('gridElevation is exact at cell centres and bilinear between them', () => {
  const g = T.loadGrid(); const r = g.resDeg;
  const c = (i, j) => g.elevations[j * g.width + i];
  const lat = 90 - (40 + 0.5) * r, lng = -180 + (200 + 0.5) * r;
  near(T.gridElevation(lat, lng), c(200, 40), 1e-3);
  near(T.gridElevation(lat, lng + r / 2), (c(200, 40) + c(201, 40)) / 2, 1e-3);
});

test('elevationProfile: distance, gain/loss, min/max, grade', async () => {
  const p = await T.elevationProfile([[45, 7], [46, 7]], { samples: 11 });
  near(p.distanceM, 111195, 5);
  assert.equal(p.samples.length, 11);
  assert.equal(p.samples[0].distanceM, 0); near(p.samples.at(-1).distanceM, p.distanceM, 0.5);
  const zs = p.samples.map((s) => s.elevationM);
  assert.equal(p.minM, Math.min(...zs)); assert.equal(p.maxM, Math.max(...zs));
  near(p.gainM - p.lossM, p.endM - p.startM, 0.2, 'gain − loss = net');
  assert.ok(p.maxGradePct >= Math.abs(p.avgGradePct));
  const multi = await T.elevationProfile([{ lat: 0, lng: 0 }, { lat: 0, lon: 1 }, { latitude: 1, longitude: 1 }], { samples: 3 });
  near(multi.samples[1].lat, 0, 1e-6); near(multi.samples[1].lng, 1, 1e-6);
  await assert.rejects(T.elevationProfile([[0, 0]]), RangeError);
});

test('hornSlope: planes give exact slope and aspect', () => {
  // rises 1 m per 1 m eastward → 45°, faces west
  const east = [-1, 0, 1, -1, 0, 1, -1, 0, 1];
  let r = T.hornSlope(east, 1);
  near(r.slopeDeg, 45, 1e-9); near(r.aspectDeg, 270, 1e-9);
  // rises northward → faces south
  r = T.hornSlope([1, 1, 1, 0, 0, 0, -1, -1, -1], 1);
  near(r.aspectDeg, 180, 1e-9);
  r = T.hornSlope([0, 0, 0, 0, 0, 0, 1, 1, 1], 10); // higher in the south → faces north
  near(r.aspectDeg, 0, 1e-9);
  assert.equal(T.hornSlope(new Array(9).fill(5), 30).aspectDeg, null);
  assert.equal(T.cardinal(270), 'W'); assert.equal(T.cardinal(359), 'N');
});

// ------------------------------------------------------- line of sight ---
test('lineOfSight over a flat sea: horizon geometry with and without refraction', async () => {
  const h = 100;
  const dGeo = T.horizonDistanceM(h, 0); // ≈ 35.7 km each way
  near(dGeo, 35_696, 5);
  const a = { lat: 0, lng: 0 };
  const flat = (n) => new Array(n).fill(0);
  const within = T.destination(a, 90, 2 * dGeo * 0.95);
  const beyond = T.destination(a, 90, 2 * dGeo * 1.05);
  const o = { observerHeightM: h, targetHeightM: h, samples: 201, elevations: flat(201) };
  assert.equal((await T.lineOfSight(a, within, { ...o, refractionK: 0 })).visible, true);
  const blocked = await T.lineOfSight(a, beyond, { ...o, refractionK: 0 });
  assert.equal(blocked.visible, false);
  assert.ok(blocked.maxObstructionM > 0);
  // Standard refraction stretches the horizon: the same pair becomes visible.
  assert.equal((await T.lineOfSight(a, beyond, { ...o, refractionK: 0.13 })).visible, true);
  // Mid-path bulge equals D²/(8·Re).
  const r = await T.lineOfSight(a, T.destination(a, 0, 100_000), { refractionK: 0, samples: 3, elevations: [0, 0, 0], observerHeightM: 0, targetHeightM: 0 });
  near(r.profile[1].curvatureM, (r.distanceKm * 1000) ** 2 / (8 * 6371000), 0.01);
  near(r.maxObstructionM, r.profile[1].curvatureM, 0.06);
  near(r.horizonKm, 0, 1e-9);
  near(blocked.horizonKm, T.horizonDistanceM(100, 0) / 1000, 0.002);
});

test('lineOfSight: ridges block, heights clear, sea surface clamp', async () => {
  const a = { lat: 46, lng: 7 }, b = T.destination(a, 45, 10_000);
  const ridge = [500, 500, 500, 900, 500, 500, 500];
  const blocked = await T.lineOfSight(a, b, { samples: 7, elevations: ridge });
  assert.equal(blocked.visible, false);
  near(blocked.blockedAt.distanceKm, 5, 0.01);
  near(blocked.maxObstructionM, 900 + 5000 ** 2 / (2 * T.effectiveRadius(0.13)) - 502, 0.1);
  const clear = await T.lineOfSight(a, b, { samples: 7, elevations: ridge, observerHeightM: 450, targetHeightM: 450 });
  assert.equal(clear.visible, true);
  assert.ok(clear.maxObstructionM < 0);
  const sea = await T.lineOfSight(a, b, { samples: 3, elevations: [-4000, -4000, -4000], observerHeightM: 10, targetHeightM: 10 });
  assert.equal(sea.observer.eyeM, 10);
  assert.equal(sea.visible, true);
  const floor = await T.lineOfSight(a, b, { samples: 3, elevations: [-4000, -4000, -4000], seaSurface: false });
  assert.equal(floor.observer.groundM, -4000);
  await assert.rejects(T.lineOfSight(a, b, { refractionK: 1 }), RangeError);
});

test('lineOfSight defaults: R = 6371000 m, k = 0.13, 48 samples, 2 m heights', async () => {
  const r = await T.lineOfSight([45.8326, 6.8652], [45.9764, 7.6586]);
  assert.equal(r.profile.length, 48);
  assert.equal(r.refractionK, 0.13);
  assert.equal(r.effectiveRadiusM, Math.round(6371000 / 0.87));
  near(r.observer.eyeM - r.observer.groundM, 2, 0.11);
  assert.equal(typeof r.visible, 'boolean');
  for (const k of ['maxObstructionM', 'horizonKm', 'distanceKm', 'totalCurvatureDropM']) assert.equal(typeof r[k], 'number');
});

// ------------------------------------------------ live path (mocked fetch) ---
/** fetch stub serving synthetic Terrarium tiles: elevation = 500 + 2*(((x - 2040) & 15)*256 + px). */
function mockFetch(log = []) {
  return async (url) => {
    log.push(url);
    const m = url.match(/terrarium\/(\d+)\/(\d+)\/(\d+)\.png$/);
    if (!m) return new Response('nope', { status: 404 });
    const [, , x] = m.map(Number);
    const base = ((x - 2040) & 15) * 256;
    const el = new Float32Array(256 * 256);
    for (let py = 0; py < 256; py++) for (let px = 0; px < 256; px++) el[py * 256 + px] = 500 + 2 * (base + px);
    return new Response(T.encodeTerrarium(256, 256, el), { status: 200, headers: { 'content-type': 'image/png' } });
  };
}

test('live getElevation decodes Terrarium tiles fetched from the allowlisted bucket', async () => {
  const log = []; const cache = new T.TileCache();
  const lat = 0.01, lng = 0.01, z = 12;
  const r = await T.getElevation(lat, lng, { live: true, zoom: z, fetchImpl: mockFetch(log), cache });
  const t = T.tileFor(lat, lng, z);
  const expected = 500 + 2 * (((t.x - 2040) & 15) * 256 + (t.px - 0.5));
  assert.equal(r.source, 'terrarium'); assert.equal(r.zoom, 12);
  near(r.elevationM, expected, 0.1);
  assert.equal(log.length, 1);
  assert.match(log[0], /^https:\/\/s3\.amazonaws\.com\/elevation-tiles-prod\/terrarium\/12\/2048\/2047\.png$/);
  await T.getElevation(lat + 0.001, lng, { live: true, zoom: z, fetchImpl: mockFetch(log), cache });
  assert.equal(log.length, 1, 'second lookup on the same tile is served from cache');
});

test('live terrainSlope recovers the synthetic plane (rising east → faces west)', async () => {
  const z = 12, lat = 0.02, lng = 0.02;
  const s = await T.terrainSlope(lat, lng, { live: true, zoom: z, fetchImpl: mockFetch(), cache: new T.TileCache() });
  const mpp = T.metersPerPixel(lat, z); // ~38.2 m, rising 2 m per pixel
  near(s.slopeDeg, Math.atan(2 / mpp) * 180 / Math.PI, 0.05);
  near(s.aspectDeg, 270, 0.5); assert.equal(s.aspectCardinal, 'W');
});

test('node:sqlite TileCache persists tiles and serves later offline lookups', async () => {
  const cache = new T.TileCache({ path: ':memory:', maxMemoryTiles: 1 });
  const live = await T.getElevation(10, 10, { live: true, zoom: 9, fetchImpl: mockFetch(), cache });
  await T.getElevation(-10, -10, { live: true, zoom: 9, fetchImpl: mockFetch(), cache }); // evicts the first tile from memory
  const st = cache.stats();
  assert.equal(st.persistent, true); assert.equal(st.sqliteTiles, 2); assert.ok(st.sqlitePoints >= 2);
  const offline = await T.getElevation(10, 10, { zoom: 9, cache });
  assert.equal(offline.source, 'cache');
  assert.equal(offline.elevationM, live.elevationM);
  const other = await T.getElevation(10.05, 10.05, { zoom: 9, cache });
  assert.equal(other.source, 'cache', 'any point inside a cached tile works offline');
  cache.close();
});

test('upstream allowlist blocks everything except the Terrarium bucket, and live tile errors fall back to offline-grid', async () => {
  assert.throws(() => T.assertAllowedUrl('https://evil.example/elevation-tiles-prod/terrarium/1/1/1.png'), /blocked/);
  assert.throws(() => T.assertAllowedUrl('http://s3.amazonaws.com/elevation-tiles-prod/terrarium/1/1/1.png'), /blocked/);
  assert.throws(() => T.assertAllowedUrl('https://s3.amazonaws.com/other-bucket/x.png'), /blocked/);
  assert.ok(T.assertAllowedUrl(T.tileUrl(3, 1, 2)));
  const failing = async () => new Response('x', { status: 403 });
  await assert.rejects(T.fetchTile(5, 1, 1, { fetchImpl: failing, cache: new T.TileCache(), retries: 1 }), /HTTP 403/);
  const fb = await T.getElevation(27.9881, 86.925, { live: true, zoom: 5, fetchImpl: failing, cache: new T.TileCache() });
  assert.equal(fb.source, 'offline-grid');
  assert.equal(fb.fallback, true);
  assert.match(fb.liveError, /HTTP 403/);
  assert.ok(fb.elevationM > 3000);
});

// -------------------------------------------------------------- limits ---
test('PNG decoder never inflates past the size announced in IHDR', () => {
  const small = T.encodePng({ width: 4, height: 4, channels: 3, data: new Uint8Array(48) });
  const idat = small.indexOf('IDAT') - 4, len = small.readUInt32BE(idat);
  const body = deflateSync(Buffer.alloc(8 * 1024 * 1024));
  const head = Buffer.alloc(4); head.writeUInt32BE(body.length);
  const typed = Buffer.concat([Buffer.from('IDAT'), body]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(T.crc32(typed));
  const bomb = Buffer.concat([small.subarray(0, idat), head, typed, crc, small.subarray(idat + 12 + len)]);
  assert.throws(() => T.decodePng(bomb), RangeError);
  assert.equal(T.decodePng(small).width, 4);
  assert.throws(() => T.decodePng(small, { maxPixels: 15 }), /dimensions/);
});

test('a long live path stays within the tile limit by using a coarser zoom', async () => {
  const log = [];
  const r = await T.elevationProfile([[0, -170], [10, 170]], { samples: 512, live: true, zoom: 12, fetchImpl: mockFetch(log), cache: new T.TileCache() });
  assert.equal(r.samples.length, 512);
  assert.ok(log.length > 0 && log.length <= T.MAX_TILES_PER_PATH, `${log.length} tiles`);
  assert.equal(new Set(log).size, log.length, 'no tile is fetched twice');
});

test('SQLite cache drops its oldest points once full', () => {
  const cache = new T.TileCache({ path: ':memory:', maxDiskPoints: 50 });
  for (let i = 0; i < 400; i++) cache.putPoint(i / 10, 0, 12, i);
  assert.equal(cache.stats().sqlitePoints, 50);
  assert.equal(cache.getPoint(39.9, 0, 12), 399);
  assert.equal(cache.getPoint(0, 0, 12), null);
  cache.close();
});

test('RateLimiter memory is bounded', () => {
  const rl = new RateLimiter({ max: 1, maxClients: 100 });
  for (let i = 0; i < 1000; i++) rl.take(`10.0.${i >> 8}.${i & 255}`);
  assert.equal(rl.hits.size, 100);
  assert.equal(rl.take('10.0.3.231').ok, false, 'recent clients stay limited');
});

// -------------------------------------------------------------- server ---
async function withServer(opts, fn) {
  const server = createServer(opts);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { return await fn(base); } finally { server.close(); }
}

test('REST: health, OpenAPI 3.1.0, elevation, profile, slope, los, landmarks, ETag 304', async () => {
  await withServer({ fetchImpl: mockFetch() }, async (base) => {
    const get = async (p, h = {}) => { const r = await fetch(base + p, { headers: h }); return { r, body: r.status === 304 ? null : await r.json() }; };
    let { r, body } = await get('/health');
    assert.equal(r.status, 200); assert.equal(body.status, 'ok');
    ({ body } = await get('/openapi.json'));
    assert.equal(body.openapi, '3.1.0');
    for (const p of ['/health', '/openapi.json', '/v1/elevation', '/v1/profile', '/v1/slope', '/v1/los', '/v1/landmarks', '/v1/landmarks/{id}', '/v1/routes', '/v1/sources']) assert.ok(body.paths[p], p);
    for (const [, item] of Object.entries(body.paths)) for (const ref of JSON.stringify(item).match(/#\/components\/schemas\/\w+/g) ?? []) assert.ok(body.components.schemas[ref.split('/').pop()], ref);
    ({ r, body } = await get('/v1/elevation?lat=27.9881&lon=86.925'));
    assert.equal(r.status, 200); assert.equal(body.source, 'grid');
    const etag = r.headers.get('etag');
    ({ r } = await get('/v1/elevation?lat=27.9881&lon=86.925', { 'If-None-Match': etag }));
    assert.equal(r.status, 304);
    ({ body } = await get('/v1/elevation?lat=0.01&lng=0.01&live=1'));
    assert.equal(body.source, 'terrarium');
    ({ body } = await get('/v1/profile?path=45.8326,6.8652|45.9764,7.6586&samples=8'));
    assert.equal(body.samples.length, 8);
    ({ body } = await get('/v1/slope?lat=46&lng=7.5'));
    assert.equal(typeof body.slopeDeg, 'number');
    ({ body } = await get('/v1/los?from_lat=0&from_lng=0&to_lat=0&to_lng=0.5&observer_height_m=100&target_height_m=100'));
    assert.equal(typeof body.visible, 'boolean'); assert.equal(body.profile.length, 48);
    ({ body } = await get('/v1/landmarks?kind=volcano'));
    assert.ok(body.count > 5 && body.landmarks.every((l) => l.kind === 'volcano'));
    ({ body } = await get('/v1/landmarks?lat=47.27&lng=11.4&limit=1'));
    assert.equal(body.landmarks[0].id, 'innsbruck');
    ({ r, body } = await get('/v1/landmarks/everest'));
    assert.equal(body.elevationM, 8849);
    ({ r, body } = await get('/v1/routes'));
    assert.equal(body.count, 24); assert.equal(body.routes[0].id, 'zugspitze-muenchen');
    assert.match(r.headers.get('access-control-expose-headers'), /X-RateLimit-Remaining/);
  });
});

test('REST: validation errors, 404, 405 and CORS preflight', async () => {
  await withServer({}, async (base) => {
    for (const p of ['/v1/elevation?lat=95&lng=0', '/v1/elevation?lat=1', '/v1/profile?path=1,2', '/v1/los?from_lat=0&from_lng=0', '/v1/los?from_lat=0&from_lng=0&to_lat=1&to_lng=1&refraction_k=2', '/v1/landmarks?kind=moon', '/v1/slope?lat=1&lng=1&spacing_m=0']) {
      const r = await fetch(base + p); assert.equal(r.status, 400, p); assert.ok((await r.json()).error);
    }
    assert.equal((await fetch(base + '/v1/landmarks/atlantis')).status, 404);
    assert.equal((await fetch(base + '/nope')).status, 404);
    assert.equal((await fetch(base + '/health', { method: 'POST' })).status, 405);
    const pre = await fetch(base + '/v1/elevation', { method: 'OPTIONS' });
    assert.equal(pre.status, 204); assert.equal(pre.headers.get('access-control-allow-origin'), '*');
  });
});

test('RateLimiter keys IPv6 by /64 and returns 429', async () => {
  assert.equal(rateKey('2001:db8:1:2:aaaa::1'), '2001:0db8:0001:0002::/64');
  assert.equal(rateKey('2001:db8:1:2:bbbb:cccc:dddd:eeee'), '2001:0db8:0001:0002::/64');
  assert.equal(rateKey('::ffff:192.0.2.7'), '192.0.2.7');
  assert.equal(rateKey('fe80::1%eth0'), 'fe80:0000:0000:0000::/64');
  const rl = new RateLimiter({ max: 2, windowMs: 1000, now: () => 0 });
  assert.ok(rl.take('2001:db8:1:2::1').ok); assert.ok(rl.take('2001:db8:1:2::ffff').ok);
  assert.equal(rl.take('2001:db8:1:2:9::9').ok, false, 'same /64 shares a bucket');
  assert.ok(rl.take('2001:db8:1:3::1').ok, 'different /64');
  await withServer({ limiter: new RateLimiter({ max: 1 }) }, async (base) => {
    assert.equal((await fetch(base + '/health')).status, 200);
    const r = await fetch(base + '/health');
    assert.equal(r.status, 429); assert.ok(Number(r.headers.get('retry-after')) >= 1);
  });
  assert.equal(openApi().info.license.identifier, 'MIT');
});

// ------------------------------------------------------------------ MCP ---
test('MCP: initialize, tools/list and all seven tools', async () => {
  const h = createHandler({ fetchImpl: mockFetch() });
  const init = await h({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(init.result.protocolVersion, PROTOCOL_VERSION); assert.equal(PROTOCOL_VERSION, '2025-11-25');
  // the client's revision is echoed when the server speaks it, otherwise the newest one is offered
  for (const v of PROTOCOL_VERSIONS) assert.equal((await h({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: v } })).result.protocolVersion, v);
  assert.equal((await h({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } })).result.protocolVersion, PROTOCOL_VERSION);
  const list = await h({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map((t) => t.name), [
    'get_point_elevation', 'compute_elevation_profile', 'compute_terrain_slope', 'check_line_of_sight', 'list_landmarks', 'list_sightline_routes', 'list_elevation_sources',
  ]);
  assert.equal(TOOLS.length, 7);
  assert.ok(TOOLS.every((t) => t.annotations.readOnlyHint === true && t.inputSchema.type === 'object'));
  const call = async (name, args) => JSON.parse((await h({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: args } })).result.content[0].text);
  assert.equal((await call('get_point_elevation', { lat: 27.9881, lng: 86.925 })).source, 'grid');
  assert.equal((await call('get_point_elevation', { lat: 0.01, lng: 0.01, live: true })).source, 'terrarium');
  assert.equal((await call('compute_elevation_profile', { points: [{ lat: 45, lng: 7 }, { lat: 46, lng: 7 }], samples: 5 })).samples.length, 5);
  assert.equal(typeof (await call('compute_terrain_slope', { lat: 46, lng: 7.5 })).slopeDeg, 'number');
  const los = await call('check_line_of_sight', { observer: { lat: 0, lng: 0 }, target: { lat: 0, lng: 0.5 }, observer_height_m: 100, target_height_m: 100 });
  assert.equal(typeof los.visible, 'boolean'); assert.equal(typeof los.profile, 'string');
  const lm = await call('list_landmarks', { kind: 'peak', limit: 5 });
  assert.equal(lm.count, 5);
  const srcs = await call('list_elevation_sources', {});
  assert.ok(srcs.sources.length >= 4);
  assert.equal((await call('list_sightline_routes', {})).count, 24);
  assert.equal((await call('list_landmarks', { lat: 47.27, lng: 11.4, limit: 1 })).landmarks[0].id, 'innsbruck');
  for (const args of [{ lat: 47 }, { kind: 'moon' }, { limit: 'many' }]) assert.equal((await h({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_landmarks', arguments: args } })).result.isError, true, JSON.stringify(args));
  const bad = await h({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_point_elevation', arguments: { lat: 200, lng: 0 } } });
  assert.equal(bad.result.isError, true);
  assert.equal((await h({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'nope' } })).error.code, -32602);
  assert.equal((await h({ jsonrpc: '2.0', id: 6, method: 'bogus' })).error.code, -32601);
  assert.equal(await h({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
});

test('MCP stdio transport (in-process and subprocess)', async () => {
  const input = new PassThrough(), output = new PassThrough();
  serveStdio({ input, output });
  input.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\nnot json\n');
  const lines = [];
  output.on('data', (d) => lines.push(...d.toString().trim().split('\n')));
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(JSON.parse(lines[0]), { jsonrpc: '2.0', id: 1, result: {} });
  assert.equal(JSON.parse(lines[1]).error.code, -32700);
  input.end();

  const child = spawn(process.execPath, [join(ROOT, 'src', 'mcp.mjs')], { stdio: ['pipe', 'pipe', 'inherit'] });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' }) + '\n');
  const [chunk] = await once(child.stdout, 'data');
  child.kill();
  assert.equal(JSON.parse(chunk.toString().split('\n')[0]).result.tools.length, 7);
});

// ---------------------------------------------------------- input handling ---
test('missing or malformed numbers are errors, never 0', async () => {
  const handle = createHandler();
  const tool = async (name, args) => (await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).result;
  const los = { observer: { lat: 46, lng: 7 }, target: { lat: 46.5, lng: 7.5 } };
  for (const v of [null, '', ' ', 'abc', true, [], [5], {}, '0x10', NaN]) assert.equal((await tool('get_point_elevation', { lat: v, lng: 2 })).isError, true, `lat ${JSON.stringify(v)}`);
  for (const bad of [{ observer_height_m: 'abc' }, { observer_height_m: -1 }, { target_height_m: 1e308 }, { samples: 'abc' }, { refraction_k: '' }]) {
    assert.equal((await tool('check_line_of_sight', { ...los, ...bad })).isError, true, JSON.stringify(bad));
  }
  assert.equal((await tool('compute_terrain_slope', { lat: 1, lng: 2, spacing_m: 0 })).isError, true);
  assert.equal((await tool('get_point_elevation', 'x')).isError, true);
  assert.equal((await handle({ jsonrpc: '2.0', id: {}, method: 'ping' })).error.code, -32600);
  assert.equal((await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: { toString: 1 } } })).error.code, -32602);
  assert.equal((await T.getElevation('46.5', '7')).lat, 46.5);
});

test('line of sight never skips the terrain in between', async () => {
  const r = await T.lineOfSight([46, 7], [46, 11], { samples: 2 });
  assert.equal(r.profile.length, 16);
  assert.equal(r.visible, false);
});

test('poles and antipodal points give valid coordinates', async () => {
  for (const lat of [90, -90, 89.9999]) assert.ok(Number.isFinite((await T.terrainSlope(lat, 0)).slopeDeg));
  const r = await T.elevationProfile([[45, 10], [-45, -170]], { samples: 5 });
  assert.deepEqual(r.samples.map((s) => [s.lat, s.lng]), [[45, 10], [90, 10], [45, -170], [0, -170], [-45, -170]]);
});

test('live downloads are limited and failures stay generic', async () => {
  let active = 0, peak = 0;
  const fetchImpl = async () => {
    peak = Math.max(peak, ++active);
    await new Promise((r) => setTimeout(r, 5));
    active--;
    throw new Error('connect ECONNREFUSED 192.0.2.1:443');
  };
  const cache = new T.TileCache();
  const rs = await Promise.all(Array.from({ length: 60 }, (_, i) => T.getElevation(10, i, { live: true, fetchImpl, cache })));
  assert.ok(peak <= 16, `peak ${peak}`);
  assert.ok(rs.every((r) => r.fallback && /network error$/.test(r.liveError)));
});

// ------------------------------------------------------------------ CLI ---
test('CLI commands (both <lat>,<lng> and <lat> <lng>)', async () => {
  const lines = []; const out = (s) => lines.push(s);
  assert.equal(await run(['elevation', '27.9881', '86.925', '--json'], { out }), 0);
  assert.equal(JSON.parse(lines.pop()).source, 'grid');
  assert.equal(await run(['elevation', '47.421,10.985', '--json'], { out }), 0);
  assert.equal(JSON.parse(lines.pop()).source, 'grid');
  assert.equal(await run(['profile', '45,7', '46,7', '--samples', '4', '--json'], { out }), 0);
  assert.equal(JSON.parse(lines.pop()).samples.length, 4);
  assert.equal(await run(['profile', '45', '7', '46', '7', '--samples', '4', '--json'], { out }), 0);
  assert.equal(JSON.parse(lines.pop()).samples.length, 4);
  assert.equal(await run(['slope', '46', '7.5'], { out }), 0);
  assert.match(lines.pop(), /^slope /);
  assert.equal(await run(['slope', '46,7.5'], { out }), 0);
  assert.match(lines.pop(), /^slope /);
  assert.equal(await run(['los', '0,0', '0,0.3', '--observer-height', '50', '--target-height', '50'], { out }), 0);
  assert.match(lines.pop(), /^(VISIBLE|BLOCKED) /);
  assert.equal(await run(['los', '0', '0', '0', '0.3', '--observer-height', '50', '--target-height', '50'], { out }), 0);
  assert.match(lines.pop(), /^(VISIBLE|BLOCKED) /);
  assert.equal(await run(['landmarks', '--kind', 'depression', '--json'], { out }), 0);
  assert.ok(JSON.parse(lines.pop()).every((l) => l.kind === 'depression'));
  assert.equal(await run(['elevation', '0', '0', '--live', '--json'], { out, fetchImpl: mockFetch() }), 0);
  assert.equal(JSON.parse(lines.pop()).source, 'terrarium');
  assert.equal(await run(['los', '0,0', '--json'], { out }), 2);
  assert.equal(await run([], { out }), 1);
  lines.length = 0;
  assert.equal(await run(['routes', '--json'], { out }), 0);
  assert.equal(JSON.parse(lines.pop()).length, 24);
  assert.equal(await run(['landmarks', 'bodensee', '--json'], { out }), 0);
  assert.equal(JSON.parse(lines.pop())[0].id, 'lake-constance', 'German names are searched too');
  assert.equal(await run(['--version'], { out }), 0);
  assert.equal(lines.pop(), T.VERSION);
  // a mistyped or incomplete option is an error, it never silently changes what is computed
  for (const argv of [['elevation', '0', '0', '--lvie', '--json'], ['profile', '45,7', '46,7', '--samples', '--json'], ['elevation', '0', '0', '--zoom', 'abc', '--json'],
    ['landmarks', '--limit', 'many', '--json'], ['landmarks', '--kind', 'moon', '--json'], ['slope', '46,7.5', '--spacing', 'wide', '--json']]) {
    assert.equal(await run(argv, { out }), 2, argv.join(' '));
    assert.ok(JSON.parse(lines.pop()).error, argv.join(' '));
  }
  assert.throws(() => parseArgs(['--port']), /needs a value/);
  assert.deepEqual(parseArgs(['landmarks', '--near', '47.27', '11.4', '--json']).flags, { near: '47.27,11.4', json: true });
  assert.deepEqual(parseArgs(['los', '19.82', '-155.46', '19.47', '-155.6']).pos.length, 5, 'negative coordinates are positionals');
  const sub = spawnSync(process.execPath, [join(ROOT, 'src', 'cli.mjs'), 'elevation', '31.559', '35.4732'], { encoding: 'utf8' });
  assert.equal(sub.status, 0); assert.match(sub.stdout, / m /);
});

// ------------------------------------------------------------ consistency ---
test('a path is never a mix of tile and grid samples', async () => {
  // offline with a cache that holds one tile: inside it the tile answers, a path that leaves it uses the grid throughout
  const cache = new T.TileCache();
  await T.getElevation(0.01, 0.01, { live: true, zoom: 12, fetchImpl: mockFetch(), cache });
  const inside = await T.elevationProfile([[0.01, 0.01], [0.02, 0.02]], { samples: 6, zoom: 12, cache });
  assert.equal(inside.source, 'cache'); assert.equal(inside.zoom, 12);
  const leaving = await T.elevationProfile([[0.01, 0.01], [3, 3]], { samples: 6, zoom: 12, cache });
  assert.equal(leaving.source, 'grid'); assert.equal(leaving.zoom, null);
  assert.deepEqual(leaving.samples.map((s) => s.elevationM), (await T.elevationProfile([[0.01, 0.01], [3, 3]], { samples: 6, cache: new T.TileCache() })).samples.map((s) => s.elevationM));

  // live with one tile missing: the whole path falls back, and says so
  const log = [];
  const flaky = async (url, init) => (/\/2049\//.test(url) ? new Response('x', { status: 503 }) : mockFetch(log)(url, init));
  const los = await T.lineOfSight([0.01, 0.01], [0.01, 0.2], { live: true, zoom: 12, fetchImpl: flaky, cache: new T.TileCache() });
  assert.equal(los.source, 'offline-grid'); assert.equal(los.fallback, true); assert.match(los.liveError, /HTTP 503/);
  const gridLos = await T.lineOfSight([0.01, 0.01], [0.01, 0.2], { cache: new T.TileCache() });
  assert.deepEqual(los.profile, gridLos.profile);
  const slope = await T.terrainSlope(0.01, 0.0878, { live: true, zoom: 12, fetchImpl: flaky, cache: new T.TileCache() }); // kernel straddles the missing tile
  assert.equal(slope.source, 'offline-grid'); assert.equal(slope.fallback, true); near(slope.spacingM, 111320, 1);
});

test('live lookups use the same zoom on every surface and never follow redirects', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push(init); return mockFetch()(url, init); };
  const lib = await T.elevationProfile([[0.01, 0.01], [0.02, 0.05]], { samples: 8, live: true, fetchImpl, cache: new T.TileCache() });
  assert.equal(lib.zoom, 12, 'the library default is zoom 12, as documented for REST, MCP and Python');
  assert.ok(seen.length > 0 && seen.every((i) => i.redirect === 'error'));
  for (const zoom of ['abc', '', true, [], NaN]) await assert.rejects(T.getElevation(1, 1, { zoom }), RangeError, `zoom ${JSON.stringify(zoom)}`);
  assert.equal((await T.getElevation(0.01, 0.01, { live: true, zoom: null, fetchImpl: mockFetch(), cache: new T.TileCache() })).zoom, 12);
  assert.equal((await T.getElevation(0.01, 0.01, { live: true, zoom: 99, fetchImpl: mockFetch(), cache: new T.TileCache() })).zoom, 15);
});

test('lineOfSight with given elevations: the count is the sample count and bad values are errors', async () => {
  const flat = Array(20).fill(0);
  const r = await T.lineOfSight([0, 0], [0, 0.1], { elevations: flat, samples: 48, observerHeightM: 10, targetHeightM: 10 });
  assert.equal(r.profile.length, 20); assert.equal(r.source, 'given'); assert.equal(r.visible, true);
  const wall = flat.slice(); wall[10] = 500;
  assert.equal((await T.lineOfSight([0, 0], [0, 0.1], { elevations: wall })).visible, false);
  for (const elevations of [[0], 'abc', [0, NaN, 0], [0, null, 0], [0, 'x', 0], Array(2000).fill(0)]) {
    await assert.rejects(T.lineOfSight([0, 0], [0, 0.1], { elevations }), RangeError, JSON.stringify(elevations).slice(0, 30));
  }
  await assert.rejects(T.lineOfSight([0, 0], [0, 0.1], { observerElevationM: 'high' }), RangeError);
  assert.equal((await T.lineOfSight([0, 0], [0, 0.1], { observerElevationM: 250 })).observer.groundM, 250);
});

test('landmark filters reject what they do not understand', () => {
  assert.throws(() => T.listLandmarks({ kind: 'moon' }), RangeError);
  assert.throws(() => T.listLandmarks({ limit: 'many' }), RangeError);
  assert.throws(() => T.nearestLandmarks(47, 11, { limit: {} }), RangeError);
  assert.equal(T.listLandmarks({ kind: 'pass' }).length, 21);
  assert.ok(T.listLandmarks({ kind: 'pass' }).every((l) => /pass|col |paso|abra|joch/i.test(l.name)), 'passes are passes');
  assert.equal(T.listLandmarks({ q: 'bodensee' })[0].id, 'lake-constance');
  assert.equal(T.listLandmarks({ country: 'ch', kind: 'lake' }).every((l) => l.country === 'CH' && l.kind === 'lake'), true);
  assert.equal(T.listLandmarks({ limit: 3 }).length, 3);
  assert.equal(T.nearestLandmarks(47.27, 11.4).length, 5);
});

test('REST: live can be switched off, clients are told apart by clientAddress', async () => {
  await withServer({ allowLive: false, fetchImpl: async () => { throw new Error('must not be called'); } }, async (base) => {
    const body = await (await fetch(base + '/v1/elevation?lat=0.01&lng=0.01&live=1')).json();
    assert.equal(body.source, 'grid');
    assert.equal((await (await fetch(base + '/health')).json()).live, false);
  });
  let n = 0;
  await withServer({ limiter: new RateLimiter({ max: 1 }), clientAddress: () => `198.51.100.${++n}` }, async (base) => {
    assert.equal((await fetch(base + '/health')).status, 200);
    assert.equal((await fetch(base + '/health')).status, 200, 'a second client has its own budget');
  });
});

test('type declarations name exactly what each entry point exports', async () => {
  const { readFileSync } = await import('node:fs');
  for (const name of ['index', 'terrarium', 'server', 'mcp']) {
    const real = Object.keys(await import(`../src/${name}.mjs`)).sort();
    const text = readFileSync(new URL(`../src/${name}.d.ts`, import.meta.url), 'utf8');
    const declared = [...new Set([...text.matchAll(/^export (?:function|const|class) (\w+)/gm)].map((m) => m[1]))].sort();
    assert.deepEqual(declared, real, `${name}.d.ts`);
  }
});
