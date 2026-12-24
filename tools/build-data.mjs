#!/usr/bin/env node
// Rebuilds the offline data bundle from AWS Open Data Terrain Tiles (Terrarium):
//   data/dem.png    global equirectangular grid, itself Terrarium-encoded (decoded by src/terrarium.mjs)
//   data/seed.json  grid metadata, reference landmarks (published elevation + DEM samples) and sightline routes
// and mirrors them into docs/ and python/ so every surface reads identical bytes.
//
// Landmarks come from the LANDMARKS table below (hand-picked) and data/landmarks-extra.json
// (national and regional high points, passes, canyons, lakes and depressions); routes from data/routes.json.
// Every landmark is sampled from the tiles here, so demElevationM is always a measured value.
//
//   node tools/build-data.mjs [--res 1] [--grid-zoom 3] [--landmark-zoom 12]   rebuild everything
//   node tools/build-data.mjs --landmarks                                      keep dem.png, re-sample the landmarks
//   node tools/build-data.mjs --sync                                           copy data/ into the mirrors
//   node tools/build-data.mjs --check                                          verify the mirrors (no network)
import { readFileSync, writeFileSync, mkdirSync, existsSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { decodeTerrarium, encodeTerrarium, lngLatToPixel, tileUrl, TILE_SIZE } from '../src/terrarium.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const MIRRORS = [join(ROOT, 'docs', 'data'), join(ROOT, 'python', 'shadojus_elevation_terrain', 'data')];
const FILES = ['seed.json', 'dem.png', 'SOURCES.json'];
export const KINDS = ['peak', 'volcano', 'pass', 'canyon', 'city', 'lake', 'depression', 'ocean', 'landmark'];
const sha = (b) => createHash('sha256').update(b).digest('hex');

// id, name, country (ISO-3166 alpha-2), kind, lat, lng, published elevation (m; surface for lakes, depth for deeps)
export const LANDMARKS = [
  ['everest', 'Mount Everest', 'NP', 'peak', 27.9881, 86.9250, 8849],
  ['k2', 'K2', 'PK', 'peak', 35.8825, 76.5133, 8611],
  ['kangchenjunga', 'Kangchenjunga', 'NP', 'peak', 27.7025, 88.1475, 8586],
  ['lhotse', 'Lhotse', 'NP', 'peak', 27.9617, 86.9333, 8516],
  ['makalu', 'Makalu', 'NP', 'peak', 27.8897, 87.0888, 8485],
  ['cho-oyu', 'Cho Oyu', 'NP', 'peak', 28.0942, 86.6608, 8188],
  ['dhaulagiri', 'Dhaulagiri I', 'NP', 'peak', 28.6967, 83.4875, 8167],
  ['nanga-parbat', 'Nanga Parbat', 'PK', 'peak', 35.2375, 74.5892, 8126],
  ['annapurna', 'Annapurna I', 'NP', 'peak', 28.5958, 83.8203, 8091],
  ['kailash', 'Mount Kailash', 'CN', 'peak', 31.0669, 81.3119, 6638],
  ['aconcagua', 'Aconcagua', 'AR', 'peak', -32.6531, -70.0109, 6961],
  ['ojos-del-salado', 'Ojos del Salado', 'AR', 'volcano', -27.1092, -68.5414, 6893],
  ['huascaran', 'Huascarán Sur', 'PE', 'peak', -9.1217, -77.6044, 6768],
  ['illimani', 'Illimani', 'BO', 'peak', -16.6541, -67.7848, 6438],
  ['chimborazo', 'Chimborazo', 'EC', 'volcano', -1.4692, -78.8175, 6263],
  ['cotopaxi', 'Cotopaxi', 'EC', 'volcano', -0.6806, -78.4378, 5897],
  ['denali', 'Denali', 'US', 'peak', 63.0692, -151.0063, 6190],
  ['logan', 'Mount Logan', 'CA', 'peak', 60.5672, -140.4050, 5959],
  ['kilimanjaro', 'Kilimanjaro (Uhuru Peak)', 'TZ', 'volcano', -3.0674, 37.3556, 5895],
  ['elbrus', 'Mount Elbrus', 'RU', 'volcano', 43.3550, 42.4392, 5642],
  ['orizaba', 'Pico de Orizaba', 'MX', 'volcano', 19.0306, -97.2683, 5636],
  ['damavand', 'Mount Damavand', 'IR', 'volcano', 35.9556, 52.1097, 5610],
  ['popocatepetl', 'Popocatépetl', 'MX', 'volcano', 19.0225, -98.6278, 5426],
  ['mount-kenya', 'Mount Kenya (Batian)', 'KE', 'peak', -0.1521, 37.3084, 5199],
  ['ararat', 'Mount Ararat', 'TR', 'volcano', 39.7019, 44.2983, 5137],
  ['puncak-jaya', 'Puncak Jaya', 'ID', 'peak', -4.0789, 137.1583, 4884],
  ['vinson', 'Vinson Massif', 'AQ', 'peak', -78.5254, -85.6171, 4892],
  ['mont-blanc', 'Mont Blanc', 'FR', 'peak', 45.8326, 6.8652, 4806],
  ['ras-dashen', 'Ras Dashen', 'ET', 'peak', 13.2360, 38.3720, 4550],
  ['matterhorn', 'Matterhorn', 'CH', 'peak', 45.9764, 7.6586, 4478],
  ['whitney', 'Mount Whitney', 'US', 'peak', 36.5785, -118.2923, 4421],
  ['elbert', 'Mount Elbert', 'US', 'peak', 39.1178, -106.4454, 4401],
  ['rainier', 'Mount Rainier', 'US', 'volcano', 46.8528, -121.7603, 4392],
  ['pikes-peak', 'Pikes Peak', 'US', 'peak', 38.8405, -105.0442, 4302],
  ['mauna-kea', 'Mauna Kea', 'US', 'volcano', 19.8207, -155.4681, 4207],
  ['mauna-loa', 'Mauna Loa', 'US', 'volcano', 19.4753, -155.6083, 4169],
  ['toubkal', 'Jbel Toubkal', 'MA', 'peak', 31.0596, -7.9154, 4167],
  ['kinabalu', 'Mount Kinabalu', 'MY', 'peak', 6.0750, 116.5583, 4095],
  ['grossglockner', 'Großglockner', 'AT', 'peak', 47.0742, 12.6947, 3798],
  ['erebus', 'Mount Erebus', 'AQ', 'volcano', -77.5297, 167.1533, 3794],
  ['fuji', 'Mount Fuji', 'JP', 'volcano', 35.3606, 138.7274, 3776],
  ['aoraki', 'Aoraki / Mount Cook', 'NZ', 'peak', -43.5950, 170.1418, 3724],
  ['teide', 'Teide', 'ES', 'volcano', 28.2724, -16.6425, 3715],
  ['gunnbjorn', 'Gunnbjørn Fjeld', 'GL', 'peak', 68.9190, -29.8990, 3694],
  ['aneto', 'Aneto', 'ES', 'peak', 42.6315, 0.6567, 3404],
  ['etna', 'Mount Etna', 'IT', 'volcano', 37.7510, 14.9934, 3357],
  ['zugspitze', 'Zugspitze', 'DE', 'peak', 47.4211, 10.9853, 2962],
  ['musala', 'Musala', 'BG', 'peak', 42.1794, 23.5852, 2925],
  ['olympus', 'Mount Olympus', 'GR', 'peak', 40.0856, 22.3586, 2918],
  ['triglav', 'Triglav', 'SI', 'peak', 46.3783, 13.8367, 2864],
  ['st-helens', 'Mount St. Helens', 'US', 'volcano', 46.1914, -122.1956, 2549],
  ['rysy', 'Rysy', 'PL', 'peak', 49.1795, 20.0881, 2499],
  ['galdhopiggen', 'Galdhøpiggen', 'NO', 'peak', 61.6364, 8.3125, 2469],
  ['sinai', 'Mount Sinai', 'EG', 'peak', 28.5392, 33.9750, 2285],
  ['kosciuszko', 'Mount Kosciuszko', 'AU', 'peak', -36.4561, 148.2635, 2228],
  ['hvannadalshnukur', 'Hvannadalshnúkur', 'IS', 'volcano', 64.0147, -16.6750, 2110],
  ['kebnekaise', 'Kebnekaise', 'SE', 'peak', 67.9046, 18.5284, 2097],
  ['mitchell', 'Mount Mitchell', 'US', 'peak', 35.7650, -82.2653, 2037],
  ['washington', 'Mount Washington', 'US', 'peak', 44.2705, -71.3033, 1917],
  ['schneekoppe', 'Sněžka / Schneekoppe', 'CZ', 'peak', 50.7359, 15.7397, 1603],
  ['feldberg', 'Feldberg (Black Forest)', 'DE', 'peak', 47.8739, 8.0044, 1493],
  ['ben-nevis', 'Ben Nevis', 'GB', 'peak', 56.7969, -5.0036, 1345],
  ['vesuvius', 'Mount Vesuvius', 'IT', 'volcano', 40.8223, 14.4293, 1281],
  ['brocken', 'Brocken', 'DE', 'peak', 51.7991, 10.6156, 1141],
  ['snowdon', 'Snowdon / Yr Wyddfa', 'GB', 'peak', 53.0685, -4.0762, 1085],
  ['table-mountain', 'Table Mountain', 'ZA', 'peak', -33.9628, 18.4098, 1085],
  ['uluru', 'Uluru', 'AU', 'landmark', -25.3444, 131.0369, 863],
  ['grand-canyon', 'Grand Canyon Village (South Rim)', 'US', 'landmark', 36.0544, -112.1401, 2134],
  ['titicaca', 'Lake Titicaca (surface)', 'PE', 'lake', -15.9200, -69.3300, 3812],
  ['baikal', 'Lake Baikal (surface)', 'RU', 'lake', 53.5000, 108.0000, 456],
  ['caspian', 'Caspian Sea (surface)', 'KZ', 'lake', 42.0000, 50.5000, -28],
  ['dead-sea', 'Dead Sea (shore)', 'JO', 'depression', 31.5590, 35.4732, -430],
  ['lake-assal', 'Lake Assal', 'DJ', 'depression', 11.6550, 42.4070, -155],
  ['turpan', 'Turpan Depression (Aydingkol)', 'CN', 'depression', 42.6667, 89.2500, -154],
  ['laguna-del-carbon', 'Laguna del Carbón', 'AR', 'depression', -49.5780, -68.3500, -105],
  ['badwater', 'Badwater Basin, Death Valley', 'US', 'depression', 36.2297, -116.7672, -86],
  ['salton-sea', 'Salton Sea (surface)', 'US', 'depression', 33.3100, -115.8400, -71],
  ['lake-eyre', 'Kati Thanda–Lake Eyre', 'AU', 'depression', -28.3667, 137.3667, -15],
  ['zuidplaspolder', 'Zuidplaspolder', 'NL', 'depression', 51.9660, 4.6150, -7],
  ['challenger-deep', 'Challenger Deep', 'PG', 'ocean', 11.3733, 142.5917, -10935],
  ['horizon-deep', 'Horizon Deep (Tonga Trench)', 'TO', 'ocean', -23.2583, -174.7258, -10800],
  ['milwaukee-deep', 'Milwaukee Deep (Puerto Rico Trench)', 'PR', 'ocean', 19.7700, -66.9300, -8376],
  ['la-paz', 'La Paz (Plaza Murillo)', 'BO', 'city', -16.4997, -68.1461, 3640],
  ['lhasa', 'Lhasa', 'CN', 'city', 29.6500, 91.1167, 3656],
  ['cusco', 'Cusco', 'PE', 'city', -13.5319, -71.9675, 3399],
  ['quito', 'Quito', 'EC', 'city', -0.2200, -78.5125, 2850],
  ['bogota', 'Bogotá', 'CO', 'city', 4.5981, -74.0758, 2640],
  ['addis-ababa', 'Addis Ababa', 'ET', 'city', 9.0300, 38.7400, 2355],
  ['sanaa', "Sana'a", 'YE', 'city', 15.3694, 44.1910, 2250],
  ['mexico-city', 'Mexico City', 'MX', 'city', 19.4326, -99.1332, 2240],
  ['nairobi', 'Nairobi', 'KE', 'city', -1.2864, 36.8172, 1795],
  ['kabul', 'Kabul', 'AF', 'city', 34.5553, 69.2075, 1791],
  ['johannesburg', 'Johannesburg', 'ZA', 'city', -26.2041, 28.0473, 1753],
  ['denver', 'Denver', 'US', 'city', 39.7392, -104.9903, 1609],
  ['kathmandu', 'Kathmandu', 'NP', 'city', 27.7172, 85.3240, 1400],
  ['ulaanbaatar', 'Ulaanbaatar', 'MN', 'city', 47.8864, 106.9057, 1350],
  ['salt-lake-city', 'Salt Lake City', 'US', 'city', 40.7608, -111.8910, 1288],
  ['tehran', 'Tehran', 'IR', 'city', 35.6892, 51.3890, 1189],
  ['calgary', 'Calgary', 'CA', 'city', 51.0447, -114.0719, 1045],
  ['madrid', 'Madrid', 'ES', 'city', 40.4168, -3.7038, 657],
  ['innsbruck', 'Innsbruck', 'AT', 'city', 47.2692, 11.4041, 574],
  ['munich', 'Munich', 'DE', 'city', 48.1371, 11.5754, 519],
  ['zurich', 'Zurich', 'CH', 'city', 47.3769, 8.5417, 408],
  ['tokyo', 'Tokyo', 'JP', 'city', 35.6895, 139.6917, 40],
  ['sydney', 'Sydney (Observatory Hill)', 'AU', 'city', -33.8592, 151.2047, 43],
  ['london', 'London', 'GB', 'city', 51.5074, -0.1278, 11],
  ['new-york', 'New York City', 'US', 'city', 40.7128, -74.0060, 10],
  ['amsterdam', 'Amsterdam', 'NL', 'city', 52.3702, 4.8952, 0],
];

/** Hand-picked table plus data/landmarks-extra.json, checked for shape and unique ids. */
export function landmarkSources() {
  const extra = JSON.parse(readFileSync(join(ROOT, 'data', 'landmarks-extra.json'), 'utf8'));
  const all = [...LANDMARKS.map(([id, name, country, kind, lat, lng, elevationM]) => ({ id, name, country, kind, lat, lng, elevationM })), ...extra];
  const seen = new Set();
  for (const l of all) {
    const ok = /^[a-z0-9-]{1,64}$/.test(l.id) && !seen.has(l.id) && typeof l.name === 'string' && l.name && /^[A-Z]{2}$/.test(l.country) && KINDS.includes(l.kind)
      && Math.abs(l.lat) <= 90 && Math.abs(l.lng) <= 180 && Number.isFinite(l.elevationM) && (l.nameDe === undefined || (typeof l.nameDe === 'string' && l.nameDe));
    if (!ok) throw new Error(`bad or duplicate landmark: ${JSON.stringify(l)}`);
    seen.add(l.id);
  }
  return all;
}

export function routeSources() {
  const routes = JSON.parse(readFileSync(join(ROOT, 'data', 'routes.json'), 'utf8'));
  const seen = new Set();
  for (const r of routes) {
    const ok = /^[a-z0-9-]{1,64}$/.test(r.id) && !seen.has(r.id) && [r.lat1, r.lat2].every((v) => Math.abs(v) <= 90) && [r.lon1, r.lon2].every((v) => Math.abs(v) <= 180)
      && [r.obsH, r.tgtH].every((v) => v >= 0 && v <= 100_000) && typeof r.en === 'string' && typeof r.de === 'string';
    if (!ok) throw new Error(`bad or duplicate route: ${JSON.stringify(r)}`);
    seen.add(r.id);
  }
  return routes;
}

function sync({ check = false } = {}) {
  let drift = 0;
  const pairs = [];
  for (const dir of MIRRORS) for (const f of FILES) pairs.push([join(ROOT, 'data', f), join(dir, f)]);
  pairs.push([join(ROOT, 'LICENSE'), join(ROOT, 'python', 'LICENSE')]); // the Python package ships its own copy
  for (const [from, dst] of pairs) {
    const src = readFileSync(from);
    if (existsSync(dst) && sha(readFileSync(dst)) === sha(src)) continue;
    if (check) { console.error(`drift: ${dst}`); drift++; } else { mkdirSync(dirname(dst), { recursive: true }); writeFileSync(dst, src); console.log(`mirrored ${dst}`); }
  }
  if (check) {
    // seed.json must hold exactly the landmarks and routes of the source lists
    const seed = JSON.parse(readFileSync(join(ROOT, 'data', 'seed.json'), 'utf8'));
    const want = landmarkSources(), key = (l) => [l.id, l.name, l.nameDe, l.country, l.kind, l.lat, l.lng, l.elevationM].join('|');
    if (seed.landmarks.length !== want.length || seed.landmarks.some((l, i) => key(l) !== key(want[i]) || !Number.isFinite(l.demElevationM) || !Number.isFinite(l.gridElevationM))) { console.error('drift: data/seed.json landmarks differ from the source lists (run --landmarks)'); drift++; }
    if (JSON.stringify(seed.routes) !== JSON.stringify(routeSources())) { console.error('drift: data/seed.json routes differ from data/routes.json (run --landmarks)'); drift++; }
    if (seed.grid.sha256 !== sha(readFileSync(join(ROOT, 'data', seed.grid.file)))) { console.error('drift: data/dem.png does not match the sha256 in seed.json'); drift++; }
  }
  return drift;
}

async function fetchTile(z, x, y, tries = 3) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(tileUrl(z, x, y), { signal: AbortSignal.timeout(20_000), headers: { 'User-Agent': 'open-elevation-terrain build-data' } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return decodeTerrarium(Buffer.from(await r.arrayBuffer()));
    } catch (e) { if (i >= tries) throw new Error(`tile ${z}/${x}/${y}: ${e.message}`); }
  }
}

async function pool(items, n, fn) {
  const out = new Array(items.length); let next = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } }));
  return out;
}

function sampler(tiles, z) {
  const n = 2 ** z * TILE_SIZE;
  const at = (gx, gy) => {
    gx = ((gx % n) + n) % n; gy = Math.max(0, Math.min(n - 1, gy));
    const t = tiles.get(`${Math.floor(gx / TILE_SIZE)}/${Math.floor(gy / TILE_SIZE)}`);
    return t.elevations[(gy % TILE_SIZE) * TILE_SIZE + (gx % TILE_SIZE)];
  };
  return (lat, lng) => {
    const { x, y } = lngLatToPixel(lat, lng, z);
    const fx = x - 0.5, fy = y - 0.5, x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0;
    return (at(x0, y0) * (1 - tx) + at(x0 + 1, y0) * tx) * (1 - ty) + (at(x0, y0 + 1) * (1 - tx) + at(x0 + 1, y0 + 1) * tx) * ty;
  };
}

async function build({ landmarksOnly = false } = {}) {
  const lz = Number(arg('landmark-zoom', '12'));
  let W, H, res, grid, gridMeta;
  if (landmarksOnly) {
    gridMeta = JSON.parse(readFileSync(join(ROOT, 'data', 'seed.json'), 'utf8')).grid;
    ({ width: W, height: H, resDeg: res } = gridMeta);
    grid = decodeTerrarium(readFileSync(join(ROOT, 'data', gridMeta.file))).elevations;
  } else {
    res = Number(arg('res', '1'));
    const gz = Number(arg('grid-zoom', '3'));
    W = Math.round(360 / res); H = Math.round(180 / res);
    const n = 2 ** gz; const coords = [];
    for (let x = 0; x < n; x++) for (let y = 0; y < n; y++) coords.push([x, y]);
    console.log(`fetching ${coords.length} z${gz} tiles…`);
    const tiles = new Map();
    await pool(coords, 8, async ([x, y]) => tiles.set(`${x}/${y}`, await fetchTile(gz, x, y)));
    const sample = sampler(tiles, gz);
    grid = new Float32Array(W * H);
    for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) grid[j * W + i] = Math.round(sample(90 - (j + 0.5) * res, -180 + (i + 0.5) * res));
    const png = encodeTerrarium(W, H, grid);
    writeFileSync(join(ROOT, 'data', 'dem.png'), png);
    console.log(`dem.png ${W}x${H} @ ${res}° = ${png.length} bytes`);
    gridMeta = { file: 'dem.png', encoding: 'terrarium', width: W, height: H, resDeg: res, west: -180, north: 90, registration: 'cell-center', sourceZoom: gz, sha256: sha(png) };
  }

  const gridSample = (lat, lng) => {
    const fx = (lng + 180) / res - 0.5, fy = (90 - lat) / res - 0.5;
    const x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0;
    const g = (i, j) => grid[Math.max(0, Math.min(H - 1, j)) * W + (((i % W) + W) % W)];
    return (g(x0, y0) * (1 - tx) + g(x0 + 1, y0) * tx) * (1 - ty) + (g(x0, y0 + 1) * (1 - tx) + g(x0 + 1, y0 + 1) * tx) * ty;
  };

  const sources = landmarkSources();
  console.log(`sampling ${sources.length} landmarks at z${lz}…`);
  const tileJobs = new Map(); // landmarks that share a tile download it once
  const landmarks = await pool(sources, 8, async (l) => {
    const { x, y } = lngLatToPixel(l.lat, l.lng, lz);
    const tx = Math.floor(x / TILE_SIZE), ty = Math.floor(y / TILE_SIZE), key = `${tx}/${ty}`;
    if (!tileJobs.has(key)) tileJobs.set(key, fetchTile(lz, tx, ty));
    const t = await tileJobs.get(key);
    const px = Math.min(255, Math.floor(x % TILE_SIZE)), py = Math.min(255, Math.floor(y % TILE_SIZE));
    return { ...l, demElevationM: Math.round(t.elevations[py * TILE_SIZE + px]), demZoom: lz, gridElevationM: Math.round(gridSample(l.lat, l.lng)) };
  });

  const seed = {
    version: 2,
    generatedAt: new Date().toISOString().slice(0, 10),
    sourceId: 'aws-terrain-tiles',
    attribution: 'Terrain Tiles: Mapzen / AWS Open Data — SRTM, GMTED2010, ETOPO1 and other sources (see data/SOURCES.json)',
    grid: gridMeta,
    landmarks,
    routes: routeSources(),
  };
  writeFileSync(join(ROOT, 'data', 'seed.json'), JSON.stringify(seed, null, 1) + '\n');
  console.log(`seed.json: ${landmarks.length} landmarks, ${seed.routes.length} routes`);
  sync();
}

export { sync, build };

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  if (process.argv.includes('--check')) process.exit(sync({ check: true }) ? 1 : 0);
  else if (process.argv.includes('--sync')) sync();
  else await build({ landmarksOnly: process.argv.includes('--landmarks') });
}
