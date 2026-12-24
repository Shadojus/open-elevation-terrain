// Terrain cross-section & line-of-sight visualizer — zero dependencies.
const R = 6371000, RAD = Math.PI / 180, TS = 256;
const TILE_URL = (z, x, y) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------- geodesy ---
const haversineM = (a, b) => {
  const dl = (b.lat - a.lat) * RAD, dn = (b.lng - a.lng) * RAD;
  const h = Math.sin(dl / 2) ** 2 + Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.sin(dn / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
};
function interpolateGreatCircle(a, b, f) {
  const d = haversineM(a, b) / R;
  if (d < 1e-12) return { lat: a.lat, lng: a.lng };
  if (Math.PI - d < 1e-9) { // antipodal: every direction is a shortest path, so go north over the pole
    const up = a.lat + 180 * f;
    return up <= 90 ? { lat: up, lng: a.lng } : { lat: 180 - up, lng: a.lng > 0 ? a.lng - 180 : a.lng + 180 };
  }
  const A = Math.sin((1 - f) * d) / Math.sin(d), B = Math.sin(f * d) / Math.sin(d);
  const [la1, lo1, la2, lo2] = [a.lat * RAD, a.lng * RAD, b.lat * RAD, b.lng * RAD];
  const x = A * Math.cos(la1) * Math.cos(lo1) + B * Math.cos(la2) * Math.cos(lo2);
  const y = A * Math.cos(la1) * Math.sin(lo1) + B * Math.cos(la2) * Math.sin(lo2);
  const z = A * Math.sin(la1) + B * Math.sin(la2);
  return { lat: Math.atan2(z, Math.hypot(x, y)) / RAD, lng: Math.atan2(y, x) / RAD };
}
function samplePolyline(pts, n) {
  n = Math.max(2, Math.min(1024, Math.trunc(n)));
  const seg = [0];
  for (let i = 1; i < pts.length; i++) seg.push(seg[i - 1] + haversineM(pts[i - 1], pts[i]));
  const total = seg.at(-1), out = [];
  for (let s = 0; s < n; s++) {
    const d = total * s / (n - 1);
    let i = 1;
    while (i < pts.length - 1 && seg[i] < d) i++;
    const len = seg[i] - seg[i - 1];
    const f = len > 0 ? Math.min(1, Math.max(0, (d - seg[i - 1]) / len)) : 0;
    out.push({ ...interpolateGreatCircle(pts[i - 1], pts[i], f), distanceM: d });
  }
  return { samples: out, totalM: total };
}
const effR = (k) => R / (1 - k);
const horizonM = (h, k) => { const Re = effR(k), hh = Math.max(0, h); return Math.sqrt(2 * Re * hh + hh * hh); };

// -------------------------------------------------------------- colouring ---
const STOPS = [[-8000, 5, 11, 31], [-4000, 9, 30, 62], [-1000, 14, 52, 92], [0, 22, 82, 110],
  [0.01, 26, 58, 46], [400, 44, 84, 52], [1500, 92, 98, 56], [3000, 128, 108, 72], [5000, 168, 150, 130], [8000, 245, 245, 245]];
function color(e, out, o, shade = 1) {
  let i = 1;
  while (i < STOPS.length - 1 && e > STOPS[i][0]) i++;
  const a = STOPS[i - 1], b = STOPS[i];
  const t = Math.max(0, Math.min(1, (e - a[0]) / (b[0] - a[0])));
  for (let c = 1; c < 4; c++) out[o + c - 1] = (a[c] + (b[c] - a[c]) * t) * shade;
  out[o + 3] = 255;
}
/** Terrarium pixels -> metres. */
function decodeElev(img, w, h) {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(img, 0, 0);
  const px = g.getImageData(0, 0, w, h).data, elev = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) elev[i] = px[i * 4] * 256 + px[i * 4 + 1] + px[i * 4 + 2] / 256 - 32768;
  return elev;
}
function paint(w, h, elevAt, shadeAt) {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const col = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) color(elevAt(x, y), col, (y * w + x) * 4, shadeAt ? shadeAt(x, y) : 1);
  c.getContext('2d').putImageData(new ImageData(col, w, h), 0, 0);
  return c;
}
/** One Web-Mercator tile: elevations plus a hill-shaded picture (light from the north-west). */
function decodeTile(img, z, y) {
  const elev = decodeElev(img, TS, TS);
  const lat = mercLat((y + 0.5) / 2 ** z), cell = 2 * Math.PI * R * Math.cos(lat * RAD) / (TS * 2 ** z);
  const k = (z < 10 ? 1 + (10 - z) * 0.9 : 1) / cell;
  const at = (i, j) => Math.max(0, elev[Math.max(0, Math.min(TS - 1, j)) * TS + Math.max(0, Math.min(TS - 1, i))]);
  const shade = (i, j) => {
    const dx = (at(i + 1, j) - at(i - 1, j)) * k / (i % (TS - 1) ? 2 : 1), dy = (at(i, j + 1) - at(i, j - 1)) * k / (j % (TS - 1) ? 2 : 1);
    const lit = (0.7 + 0.5 * dx + 0.5 * dy) / Math.sqrt(1 + dx * dx + dy * dy); // 0.7 on flat ground
    return Math.max(0.35, Math.min(1.7, 0.3 + lit));
  };
  return { elev, canvas: paint(TS, TS, (i, j) => elev[j * TS + i], shade) };
}
async function loadImg(url, timeoutMs = 10000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), mode: 'cors', credentials: 'omit' });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return createImageBitmap(await r.blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
}

// ------------------------------------------------------------------- data ---
let seed = null, grid = null; // grid: { elev, canvas (Mercator picture) }
const MAX_TILES = 160, RETRY_MS = 20000;
const tiles = new Map(), tileCache = new Map(), failed = new Map(); // key -> Promise<tile> / decoded tile / time of failure
function getTile(z, x, y) {
  const key = `${z}/${x}/${y}`;
  if (!tiles.has(key)) {
    while (tiles.size >= MAX_TILES) { const o = tiles.keys().next().value; tiles.delete(o); tileCache.delete(o); }
    const p = loadImg(TILE_URL(z, x, y)).then((im) => decodeTile(im, z, y)).then((t) => { if (tiles.get(key) === p) tileCache.set(key, t); failed.delete(key); draw(); return t; });
    p.catch(() => { if (tiles.get(key) === p) tiles.delete(key); failed.set(key, Date.now()); });
    tiles.set(key, p);
  }
  const hit = tiles.get(key); tiles.delete(key); tiles.set(key, hit); // most recently used last
  return hit;
}
// Map tiles go through a small queue so that panning never floods the network;
// only tiles of the current view stay queued.
let queue = [], running = 0;
function pump() {
  while (running < 8 && queue.length) {
    const [z, x, y] = queue.shift();
    running++;
    getTile(z, x, y).catch(() => {}).finally(() => { running--; pump(); });
  }
}
// Web Mercator in world units: x and y run 0..1, y southwards.
const MAXLAT = 85.0511;
const mercX = (lng) => (lng + 180) / 360;
const mercY = (lat) => { const s = Math.sin(Math.max(-MAXLAT, Math.min(MAXLAT, lat)) * RAD); return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI); };
const mercLat = (y) => Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) / RAD;
const mercPx = (lat, lng, z) => { const n = TS * 2 ** z; return { x: mercX(lng) * n, y: mercY(lat) * n }; };
function gridElev(lat, lng) {
  const { width: W, height: H, resDeg: r, west, north } = seed.grid, e = grid.elev;
  const fx = (lng - west) / r - 0.5, fy = (north - lat) / r - 0.5, x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0;
  const g = (i, j) => e[Math.max(0, Math.min(H - 1, j)) * W + (((i % W) + W) % W)];
  return (g(x0, y0) * (1 - tx) + g(x0 + 1, y0) * tx) * (1 - ty) + (g(x0, y0 + 1) * (1 - tx) + g(x0 + 1, y0 + 1) * tx) * ty;
}
function sampleTile(t, px, py) {
  const fx = Math.max(0, Math.min(TS - 1, px - 0.5)), fy = Math.max(0, Math.min(TS - 1, py - 0.5));
  const x0 = Math.min(TS - 2, Math.floor(fx)), y0 = Math.min(TS - 2, Math.floor(fy)), tx = fx - x0, ty = fy - y0, e = t.elev, i = y0 * TS + x0;
  return (e[i] * (1 - tx) + e[i + 1] * tx) * (1 - ty) + (e[i + TS] * (1 - tx) + e[i + TS + 1] * tx) * ty;
}
/** Best elevation already in memory: the finest loaded tile, else the 1° grid. */
function elevHere(lat, lng) {
  for (let z = Math.min(MAXTZ, Math.ceil(view.z)); z >= 1; z--) {
    const m = mercPx(lat, lng, z), tx = Math.min(2 ** z - 1, Math.floor(m.x / TS)), ty = Math.min(2 ** z - 1, Math.floor(m.y / TS)), t = tileCache.get(`${z}/${tx}/${ty}`);
    if (t) return { m: sampleTile(t, m.x - tx * TS, m.y - ty * TS), src: 'z' + z };
  }
  return grid ? { m: gridElev(lat, lng), src: '1° grid' } : null;
}
function pickZoom(D, pts) {
  let z = D < 5e3 ? 14 : D < 2e4 ? 13 : D < 8e4 ? 12 : D < 3e5 ? 10 : D < 1e6 ? 8 : D < 3e6 ? 6 : 4;
  for (; z > 2; z--) {
    const set = new Set(pts.map((p) => { const m = mercPx(p.lat, p.lng, z); return `${Math.floor(m.x / TS)}/${Math.floor(m.y / TS)}`; }));
    if (set.size <= 24) break;
  }
  return z;
}
async function liveElevations(pts, z) {
  const n = 2 ** z, need = new Map(), loc = pts.map((p) => {
    const m = mercPx(p.lat, p.lng, z);
    const tx = Math.min(n - 1, Math.floor(m.x / TS)), ty = Math.min(n - 1, Math.floor(m.y / TS));
    const k = `${tx}/${ty}`;
    if (!need.has(k)) need.set(k, getTile(z, tx, ty));
    return { k, px: m.x - tx * TS, py: m.y - ty * TS };
  });
  const keys = [...need.keys()], res = await Promise.all(keys.map((k) => need.get(k)));
  const byK = Object.fromEntries(keys.map((k, i) => [k, res[i]]));
  return loc.map((l) => sampleTile(byK[l.k], l.px, l.py));
}

// ----------------------------------------------------------- map & state ---
const S = { A: null, B: null };
const map = $('map'), ctx = map.getContext('2d'), tip = $('tip');
const MAXTZ = 14, MAXZ = 15;
let W = 0, H = 0, dpr = 1;
const view = { z: 1, cx: 0.5, cy: 0.4 }; // zoom level and centre in world units
const size = () => TS * 2 ** view.z; // css px of the whole world
const minZ = () => Math.log2(Math.max(W, H, 64) / TS); // the world always fills the panel
const near = (dx) => dx - Math.round(dx); // shortest way around the globe
const toScr = (lat, lng) => [near(mercX(lng) - view.cx) * size() + W / 2, (mercY(lat) - view.cy) * size() + H / 2];
const toGeo = (x, y) => {
  const wx = view.cx + (x - W / 2) / size();
  return { lng: (wx - Math.floor(wx)) * 360 - 180, lat: mercLat(view.cy + (y - H / 2) / size()) };
};
function clampView() {
  view.z = Math.max(minZ(), Math.min(MAXZ, view.z));
  view.cx -= Math.floor(view.cx);
  const hh = H / 2 / size();
  view.cy = hh >= 0.5 ? 0.5 : Math.max(hh, Math.min(1 - hh, view.cy));
}
function resize() {
  const r = map.parentElement.getBoundingClientRect();
  if (!r.width || !r.height) return;
  dpr = window.devicePixelRatio || 1; W = r.width; H = r.height;
  map.width = Math.round(W * dpr); map.height = Math.round(H * dpr); clampView(); draw();
}
let raf = 0;
function draw() { if (!raf) raf = requestAnimationFrame(render); }
function render() {
  raf = 0;
  if (!W) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#07090E'; ctx.fillRect(0, 0, W, H);
  const px = size(), left = W / 2 - view.cx * px, top = H / 2 - view.cy * px;
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
  if (grid?.canvas) for (let c = Math.floor(-left / px); c * px + left < W; c++) ctx.drawImage(grid.canvas, left + c * px, top, px, px);
  drawTiles(left, top, px);
  drawGraticule();
  ctx.fillStyle = '#fbbf24';
  for (const l of seed?.landmarks ?? []) { const [x, y] = toScr(l.lat, l.lng); if (x < -4 || y < -4 || x > W + 4 || y > H + 4) continue; ctx.fillRect(x - 1.5, y - 1.5, 3, 3); }
  if (S.A && S.B) {
    ctx.strokeStyle = '#22d3ee'; ctx.lineWidth = 2; ctx.setLineDash([5, 4]); ctx.beginPath();
    let prev = null;
    for (let i = 0; i <= 128; i++) {
      const p = interpolateGreatCircle(S.A, S.B, i / 128), [x, y] = toScr(p.lat, p.lng);
      if (prev === null || Math.abs(x - prev) > px / 2) ctx.moveTo(x, y); else ctx.lineTo(x, y); // no streak across the map edge
      prev = x;
    }
    ctx.stroke(); ctx.setLineDash([]);
  }
  ctx.font = 'bold 12px ui-monospace,monospace';
  for (const [p, c, t] of [[S.A, '#22d3ee', 'A'], [S.B, '#fbbf24', 'B']]) {
    if (!p) continue;
    const [x, y] = toScr(p.lat, p.lng);
    const cross = () => { ctx.beginPath(); ctx.arc(x, y, 6, 0, 7); for (const [a, b] of [[-11, -3], [3, 11]]) { ctx.moveTo(x + a, y); ctx.lineTo(x + b, y); ctx.moveTo(x, y + a); ctx.lineTo(x, y + b); } ctx.stroke(); };
    ctx.strokeStyle = 'rgba(0,0,0,.7)'; ctx.lineWidth = 4; cross(); ctx.strokeText(t, x + 9, y - 8);
    ctx.strokeStyle = c; ctx.fillStyle = c; ctx.lineWidth = 2; cross(); ctx.fillText(t, x + 9, y - 8);
  }
}
function drawTiles(left, top, px) {
  const z = Math.max(1, Math.min(MAXTZ, Math.round(view.z + Math.log2(Math.min(2, dpr)) / 2))), n = 2 ** z, s = px / n, want = [];
  const y0 = Math.max(0, Math.floor(-top / s)), y1 = Math.min(n - 1, Math.floor((H - top) / s));
  for (let ty = y0; ty <= y1; ty++) for (let c = Math.floor(-left / s); c * s + left < W; c++) {
    const tx = ((c % n) + n) % n, key = `${z}/${tx}/${ty}`, x = left + c * s, y = top + ty * s;
    if (!tileCache.has(key) && !tiles.has(key) && Date.now() - (failed.get(key) ?? -Infinity) > RETRY_MS) want.push([z, tx, ty, Math.hypot(x + s / 2 - W / 2, y + s / 2 - H / 2)]);
    for (let u = 0; u <= Math.min(z - 1, 5); u++) { // own tile, else the sharpest parent in memory
      const t = tileCache.get(`${z - u}/${tx >> u}/${ty >> u}`);
      if (!t) continue;
      if (!u) getTile(z, tx, ty); // keep what is on screen in the cache
      const w = TS / 2 ** u;
      ctx.drawImage(t.canvas, (tx % 2 ** u) * w, (ty % 2 ** u) * w, w, w, x, y, s + 0.6, s + 0.6);
      break;
    }
  }
  queue = want.sort((a, b) => a[3] - b[3]);
  pump();
}
function drawGraticule() {
  const perDeg = size() / 360, step = [30, 10, 5, 2, 1, .5, .2, .1, .05, .02, .01, .005, .002, .001].findLast((g) => g * perDeg >= 70) ?? 30;
  const dg = Math.max(0, -Math.floor(Math.log10(step))), tl = toGeo(0, 0), br = toGeo(W, H);
  const lng0 = (view.cx - W / 2 / size()) * 360 - 180, lng1 = lng0 + W / perDeg;
  ctx.lineWidth = 1; ctx.strokeStyle = 'rgba(200,235,255,.13)'; ctx.font = '10px ui-monospace,monospace';
  const label = (t, x, y) => { ctx.strokeStyle = 'rgba(0,0,0,.6)'; ctx.lineWidth = 3; ctx.strokeText(t, x, y); ctx.fillStyle = 'rgba(200,214,232,.9)'; ctx.fillText(t, x, y); };
  const xs = [], ys = [];
  for (let i = Math.ceil(lng0 / step); i * step <= lng1; i++) xs.push([(i * step - lng0) * perDeg, ((i * step + 540) % 360 + 360) % 360 - 180]);
  for (let i = Math.ceil(br.lat / step); i * step <= tl.lat; i++) ys.push([toScr(i * step, 0)[1], i * step]);
  ctx.beginPath();
  for (const [x] of xs) { ctx.moveTo(Math.round(x) + .5, 0); ctx.lineTo(Math.round(x) + .5, H); }
  for (const [y] of ys) { ctx.moveTo(0, Math.round(y) + .5); ctx.lineTo(W, Math.round(y) + .5); }
  ctx.stroke();
  for (const [x, v] of xs) if (x > 34) label(v.toFixed(dg) + '°', x + 3, H - 5);
  for (const [y, v] of ys) if (y > 12 && y < H - 18) label(v.toFixed(dg) + '°', 3, y - 3);
}

// pointer interaction: one finger or the mouse pans, two fingers zoom, a tap sets a point
const fingers = new Map();
let gesture = null, lastTap = null;
const local = (e) => { const r = map.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
function startGesture(moved) {
  const f = [...fingers.values()];
  gesture = f.length ? { x: f.reduce((a, p) => a + p.x, 0) / f.length, y: f.reduce((a, p) => a + p.y, 0) / f.length, d: f.length > 1 ? Math.hypot(f[0].x - f[1].x, f[0].y - f[1].y) : 0, moved } : null;
}
map.addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  try { map.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
  fingers.set(e.pointerId, local(e)); startGesture(fingers.size > 1 ? 99 : 0); tip.hidden = true;
});
map.addEventListener('pointermove', (e) => {
  const p = local(e);
  if (fingers.has(e.pointerId)) {
    fingers.set(e.pointerId, p);
    const was = gesture, travelled = was.moved; startGesture(0);
    gesture.moved = travelled + Math.hypot(gesture.x - was.x, gesture.y - was.y);
    if (gesture.moved < 5) return;
    if (was.d > 8 && gesture.d > 8) zoomAt(gesture.d / was.d, was.x, was.y);
    view.cx -= (gesture.x - was.x) / size(); view.cy -= (gesture.y - was.y) / size(); clampView(); draw();
    return;
  }
  const hit = landmarkAt(p);
  tip.hidden = !hit;
  if (hit) { tip.textContent = `${hit.name} · ${hit.elevationM} m · ${hit.kind} · click to use`; tip.style.left = Math.max(4, Math.min(W - tip.offsetWidth - 4, p.x + 12)) + 'px'; tip.style.top = Math.min(H - 26, p.y + 12) + 'px'; }
  const g = toGeo(p.x, p.y), el = elevHere(g.lat, g.lng);
  $('mapinfo').textContent = `${g.lat.toFixed(3)}, ${g.lng.toFixed(3)}${el ? ` · ${Math.round(el.m)} m (${el.src})` : ''}`;
});
map.addEventListener('pointerleave', () => { tip.hidden = true; });
/** The bundled landmark within 8 px of a point on the map, if any. */
function landmarkAt(p) {
  let hit = null, bd = 64;
  for (const l of seed?.landmarks ?? []) { const [x, y] = toScr(l.lat, l.lng), d = (x - p.x) ** 2 + (y - p.y) ** 2; if (d < bd) { bd = d; hit = l; } }
  return hit;
}
map.addEventListener('pointerup', (e) => {
  if (!fingers.delete(e.pointerId)) return;
  const moved = gesture?.moved ?? 99; startGesture(99);
  if (moved >= 5) return;
  const p = local(e), now = performance.now();
  if (lastTap && now - lastTap.t < 350 && Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < 24) { lastTap = null; zoomAt(2, p.x, p.y); return; } // double tap zooms, it never sets B onto A
  lastTap = { t: now, ...p };
  const g = landmarkAt(p) ?? toGeo(p.x, p.y), q = { lat: +g.lat.toFixed(5), lng: +g.lng.toFixed(5) }; // a tap on a landmark means the landmark
  if (!S.A || S.B) { S.A = q; S.B = null; } else S.B = q;
  $('preset').value = ''; syncInputs(); update();
});
map.addEventListener('pointercancel', (e) => { fingers.delete(e.pointerId); startGesture(99); });
function zoomAt(f, mx = W / 2, my = H / 2) {
  const wx = view.cx + (mx - W / 2) / size(), wy = view.cy + (my - H / 2) / size();
  view.z = Math.max(minZ(), Math.min(MAXZ, view.z + Math.log2(f)));
  view.cx = wx - (mx - W / 2) / size(); view.cy = wy - (my - H / 2) / size(); clampView(); draw();
}
map.addEventListener('wheel', (e) => { e.preventDefault(); const p = local(e); zoomAt(Math.exp(-Math.max(-200, Math.min(200, e.deltaMode ? e.deltaY * 30 : e.deltaY)) * .0025), p.x, p.y); }, { passive: false });
map.addEventListener('keydown', (e) => {
  const st = 60 / size(), m = { ArrowLeft: [-st, 0], ArrowRight: [st, 0], ArrowUp: [0, -st], ArrowDown: [0, st] }[e.key];
  if (m) { view.cx += m[0]; view.cy += m[1]; clampView(); draw(); e.preventDefault(); }
  else if (e.key === '+' || e.key === '=') zoomAt(1.5); else if (e.key === '-') zoomAt(1 / 1.5);
});
$('zin').onclick = () => zoomAt(1.6); $('zout').onclick = () => zoomAt(1 / 1.6);
$('zreset').onclick = () => { view.z = 0; view.cx = 0.5; view.cy = 0.4; clampView(); draw(); };
new ResizeObserver(resize).observe(map.parentElement);

// ----------------------------------------------------------- inputs/model ---
// Example sightlines: one to start with, the rest from the bundled data (the same list every other surface serves).
const START = { id: 'mont-blanc-matterhorn', en: 'Mont Blanc → Matterhorn', lat1: 45.8326, lon1: 6.8652, lat2: 45.9763, lon2: 7.6586, obsH: 2, tgtH: 2 };
const PRESETS = new Map([[START.id, START]]);
$('preset').add(new Option(START.en, START.id));
const CONTINENTS = { EU: 'Europe', AS: 'Asia', AF: 'Africa', NA: 'North America', SA: 'South America', OC: 'Oceania' };
function addRoutes(routes) {
  const groups = new Map();
  for (const r of routes) {
    if (PRESETS.has(r.id)) continue;
    PRESETS.set(r.id, r);
    const label = CONTINENTS[r.continent] ?? 'Other';
    if (!groups.has(label)) { const g = document.createElement('optgroup'); g.label = label; groups.set(label, g); $('preset').append(g); }
    groups.get(label).append(new Option(r.en, r.id));
  }
}
function usePreset(p) {
  S.A = { lat: p.lat1, lng: p.lon1 }; S.B = { lat: p.lat2, lng: p.lon2 };
  $('ah').value = p.obsH; $('bh').value = p.tgtH;
}
$('preset').onchange = (e) => {
  const p = PRESETS.get(e.target.value); if (!p) return;
  usePreset(p); syncInputs(); fitPath(); update();
};
function fitPath() {
  if (!S.A || !S.B || !W) return;
  const { samples } = samplePolyline([S.A, S.B], 48);
  const x0 = mercX(samples[0].lng), xs = samples.map((p) => x0 + near(mercX(p.lng) - x0)), ys = samples.map((p) => mercY(p.lat));
  const [xa, xb, ya, yb] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  view.z = Math.min(13, Math.log2(Math.min((W - 90) / Math.max(1e-9, xb - xa), (H - 90) / Math.max(1e-9, yb - ya)) / TS));
  view.cx = (xa + xb) / 2; view.cy = (ya + yb) / 2; clampView(); draw();
}
function syncInputs() {
  for (const [p, a] of [[S.A, 'a'], [S.B, 'b']]) { $(a + 'lat').value = p ? p.lat : ''; $(a + 'lng').value = p ? p.lng : ''; }
}
for (const id of ['alat', 'alng', 'blat', 'blng']) $(id).addEventListener('change', () => {
  for (const a of ['a', 'b']) {
    const lat = parseFloat($(a + 'lat').value), lng = parseFloat($(a + 'lng').value);
    if (Math.abs(lat) <= 90 && Math.abs(lng) <= 180) S[a.toUpperCase()] = { lat, lng };
  }
  $('preset').value = ''; syncInputs(); fitPath(); update();
});
const syncOutputs = () => { $('kout').value = $('k').value; $('nout').value = $('n').value; };
for (const id of ['ah', 'bh', 'curv', 'k', 'n']) $(id).addEventListener('input', () => { syncOutputs(); update(); });

// The address carries the whole state (#a=lat,lng&b=lat,lng&ah=2&bh=2&k=0.13&n=200&curv=1), so a view can be shared.
const num = (v, lo, hi) => { const n = v === null || v === '' ? NaN : Number(v); return n >= lo && n <= hi ? n : null; };
function readHash() {
  const q = new URLSearchParams(location.hash.slice(1)), pt = (key) => {
    const [lat, lng, more] = (q.get(key) ?? '').split(',');
    const p = { lat: num(lat, -90, 90), lng: num(lng, -180, 180) };
    return more === undefined && p.lat !== null && p.lng !== null ? p : null;
  };
  const A = pt('a'), B = pt('b');
  if (!A || !B) return false;
  S.A = A; S.B = B;
  for (const [key, id, lo, hi] of [['ah', 'ah', 0, 1e5], ['bh', 'bh', 0, 1e5], ['k', 'k', 0, 0.25], ['n', 'n', 32, 512]]) { const v = num(q.get(key), lo, hi); if (v !== null) $(id).value = v; }
  if (q.has('curv')) $('curv').checked = q.get('curv') !== '0';
  return true;
}
function writeHash() {
  const pt = (p) => `${p.lat},${p.lng}`;
  const h = S.A && S.B ? `#a=${pt(S.A)}&b=${pt(S.B)}&ah=${+$('ah').value || 0}&bh=${+$('bh').value || 0}&k=${$('k').value}&n=${$('n').value}&curv=${$('curv').checked ? 1 : 0}` : ' ';
  if (h !== location.hash) history.replaceState(null, '', h === ' ' ? location.pathname + location.search : h);
}
addEventListener('hashchange', () => { if (readHash()) { $('preset').value = ''; syncOutputs(); syncInputs(); fitPath(); update(); } });
$('share').onclick = async () => {
  writeHash();
  try { await navigator.clipboard.writeText(location.href); $('share').textContent = 'link copied'; } catch { $('share').textContent = 'link is in the address bar'; }
  setTimeout(() => { $('share').textContent = 'copy link to this view'; }, 2500);
};
$('swap').onclick = () => {
  if (!S.A || !S.B) return;
  [S.A, S.B] = [S.B, S.A]; [$('ah').value, $('bh').value] = [$('bh').value, $('ah').value];
  $('preset').value = ''; syncInputs(); update();
};

// ------------------------------------------------------------ profile calc ---
let cached = null, token = 0;
/** Shows the result for A and B. The verdict waits for the terrain tiles; the coarse 1° grid only steps in when they fail. */
async function update() {
  draw(); writeHash();
  const my = ++token;
  if (!S.A || !S.B) { cached = null; clearResult(S.A ? 'now pick B on the map' : 'pick A on the map'); return; }
  const n = +$('n').value, key = [S.A.lat, S.A.lng, S.B.lat, S.B.lng, n].join();
  if (cached?.key === key) { showBadge(); analyse(); return; }
  const { samples, totalM } = samplePolyline([S.A, S.B], n), z = pickZoom(totalM, samples);
  setBadge('busy', 'LOADING TERRAIN'); $('status').textContent = '…'; $('status').className = 'mono verdict'; $('profile').classList.add('busy');
  let next;
  try { next = { key, samples, totalM, ground: await liveElevations(samples, z), src: 'live', z }; } catch {
    // key null: try the live tiles again on the next change
    if (grid) next = { key: null, samples, totalM, ground: samples.map((p) => gridElev(p.lat, p.lng)), src: 'grid', z: null };
  }
  if (my !== token) return;
  $('profile').classList.remove('busy');
  if (!next) { cached = null; setBadge('off', 'NO TERRAIN DATA'); clearResult('terrain data could not be loaded'); return; }
  cached = next; showBadge(); analyse();
}
const showBadge = () => (cached.src === 'live' ? setBadge('', `LIVE TILES z${cached.z}`) : setBadge('off', 'OFFLINE · ROUGH 1° GRID'));
function clearResult(hint) {
  $('status').textContent = hint; $('status').className = 'mono verdict'; $('readout').replaceChildren(); $('sr').textContent = hint;
  $('svg').replaceChildren(); $('profile').classList.remove('busy'); $('cursor').textContent = hint;
}
function setBadge(cls, t) { const b = $('badge'); b.className = 'badge ' + cls; b.textContent = t; }

function analyse() {
  const { samples: P, totalM: D, ground: raw } = cached, g = raw.map((e) => Math.max(0, e)); // sea surface: sightlines cross the sea, not the sea floor
  const k = +$('k').value, curv = $('curv').checked, Re = effR(k);
  const hA = +$('ah').value || 0, hB = +$('bh').value || 0, N = P.length;
  const eyeA = g[0] + hA, eyeB = g[N - 1] + hB;
  let maxObs = -Infinity, first = null;
  const prof = P.map((p, i) => {
    const d = p.distanceM, bulge = curv && D > 0 ? d * (D - d) / (2 * Re) : 0;
    const sight = D > 0 ? eyeA + (eyeB - eyeA) * d / D : eyeA, top = g[i] + bulge, clr = sight - top;
    if (i > 0 && i < N - 1) { if (-clr > maxObs) maxObs = -clr; if (clr < 0 && first === null) first = i; }
    return { d, top, sight, clr, g: g[i], bulge };
  });
  if (maxObs === -Infinity) maxObs = 0;
  let gain = 0, loss = 0, grade = 0;
  const gr = raw;
  for (let i = 1; i < N; i++) {
    const dh = gr[i] - gr[i - 1], dd = P[i].distanceM - P[i - 1].distanceM;
    if (dh > 0) gain += dh; else loss -= dh;
    if (dd > 0) grade = Math.max(grade, Math.abs(dh / dd) * 100);
  }
  const vis = maxObs <= 0, f = (v, u = 'm', dg = 0) => v.toFixed(dg) + ' ' + u;
  const stEl = $('status'); stEl.textContent = (vis ? 'VISIBLE' : 'BLOCKED') + (cached.src === 'live' ? '' : ' (ROUGH)'); stEl.className = 'mono verdict ' + (vis ? 'vis' : 'blk');
  const rows = [['distance', f(D / 1000, 'km', 2)], ['elev A / B', `${Math.round(g[0])} / ${Math.round(g[N - 1])} m`],
    ['gain / loss', `+${Math.round(gain)} / −${Math.round(loss)} m`], ['min / max', `${Math.round(Math.min(...gr))} / ${Math.round(Math.max(...gr))} m`],
    ['max grade', f(grade, '%', 1)], ['max obstruction', f(Math.max(0, maxObs), 'm', 1)], ['first block', first === null ? '—' : f(P[first].distanceM / 1000, 'km', 2)],
    ['horizon (A eye)', f(horizonM(eyeA, k) / 1000, 'km', 1)], ['curvature drop', f(curv ? D * D / (2 * Re) : 0, 'm', 1)]];
  $('readout').innerHTML = rows.map(([a, b]) => `<dt>${a}</dt><dd>${b}</dd>`).join('');
  $('sr').textContent = `${vis ? 'Visible' : 'Blocked'}, distance ${(D / 1000).toFixed(1)} kilometres, max obstruction ${Math.max(0, maxObs).toFixed(0)} metres.`;
  $('cursor').textContent = 'hover / ←→ to probe'; $('cursor').style.color = '';
  cached.prof = prof; cached.eyeA = eyeA; cached.eyeB = eyeB; cached.cur = cached.cur ?? null;
  drawProfile();
}

let VW = 1000, VH = 340; // follows the panel, so labels are never squeezed
const ML = 50, MR = 12, MT = 14, MB = 24;
function niceStep(r, t) { const raw = r / t, m = 10 ** Math.floor(Math.log10(raw)), f = raw / m; return (f < 1.5 ? 1 : f < 3.5 ? 2 : f < 7.5 ? 5 : 10) * m; }
function drawProfile() {
  const c = cached, svg = $('svg'), D = c.totalM, pr = c.prof, N = pr.length;
  VW = Math.max(260, svg.clientWidth); VH = Math.max(180, svg.clientHeight);
  svg.setAttribute('viewBox', `0 0 ${VW} ${VH}`);
  let lo = Math.min(...pr.map((p) => p.g)), hi = Math.max(...pr.map((p) => p.top), c.eyeA, c.eyeB);
  const pad = Math.max(10, (hi - lo) * .08); lo -= pad; hi += pad;
  const X = (d) => ML + (D > 0 ? d / D : 0) * (VW - ML - MR), Y = (e) => MT + (1 - (e - lo) / (hi - lo)) * (VH - MT - MB);
  c.X = X; c.Y = Y;
  let s = '';
  const ys = niceStep(hi - lo, 6), xs = niceStep(Math.max(0.01, D / 1000), Math.max(3, Math.min(8, VW / 110)));
  for (let e = Math.ceil(lo / ys) * ys; e <= hi; e += ys) s += `<line x1="${ML}" x2="${VW - MR}" y1="${Y(e)}" y2="${Y(e)}" stroke="#1a2433"/><text x="${ML - 4}" y="${Y(e) + 3}" text-anchor="end">${Math.round(e)}</text>`;
  for (let d = 0; d <= D / 1000 + 1e-9; d += xs) s += `<line x1="${X(d * 1000)}" x2="${X(d * 1000)}" y1="${MT}" y2="${VH - MB}" stroke="#1a2433"/><text x="${X(d * 1000)}" y="${VH - 8}" text-anchor="middle">${+d.toFixed(2)} km</text>`;
  const top = pr.map((p) => `${X(p.d).toFixed(1)},${Y(p.top).toFixed(1)}`).join(' ');
  s += `<polygon points="${X(0)},${Y(lo)} ${top} ${X(D)},${Y(lo)}" fill="rgba(34,211,238,.10)"/><polyline points="${top}" fill="none" stroke="#22d3ee" stroke-width="1.4" vector-effect="non-scaling-stroke"/>`;
  s += `<line x1="${X(0)}" y1="${Y(c.eyeA)}" x2="${X(D)}" y2="${Y(c.eyeB)}" stroke="#fbbf24" stroke-width="1.4" vector-effect="non-scaling-stroke"/>`;
  s += `<line x1="${X(0)}" y1="${Y(pr[0].g)}" x2="${X(0)}" y2="${Y(c.eyeA)}" stroke="#22d3ee" stroke-width="3" vector-effect="non-scaling-stroke"/><line x1="${X(D)}" y1="${Y(pr[N - 1].g)}" x2="${X(D)}" y2="${Y(c.eyeB)}" stroke="#fbbf24" stroke-width="3" vector-effect="non-scaling-stroke"/>`;
  s += `<text x="${X(0) + 5}" y="${MT + 10}" class="ta">A</text><text x="${X(D) - 12}" y="${MT + 10}" class="tb">B</text>`;
  for (let i = 1; i < N - 1; i++) if (pr[i].clr < 0) s += `<line x1="${X(pr[i].d)}" x2="${X(pr[i].d)}" y1="${Y(pr[i].sight)}" y2="${Y(pr[i].top)}" stroke="#ff4d4d" stroke-opacity=".55" vector-effect="non-scaling-stroke"/>`;
  s += `<g id="cur"></g>`;
  svg.innerHTML = s;
  // obstruction dots are drawn as rects to avoid non-uniform ellipse stretching
  let dots = '';
  for (let i = 1; i < N - 1; i++) if (pr[i].clr < 0) dots += `<rect x="${X(pr[i].d) - 1.5}" y="${Y(pr[i].top) - 1.5}" width="3" height="3" fill="#ff4d4d"/>`;
  svg.querySelector('#cur').insertAdjacentHTML('beforebegin', dots);
  if (c.cur !== null) probe(c.cur);
}
function probe(i) {
  const c = cached; if (!c?.prof) return; i = Math.max(0, Math.min(c.prof.length - 1, i)); c.cur = i;
  const p = c.prof[i], s = c.samples[i];
  $('cur').innerHTML = `<line x1="${c.X(p.d)}" x2="${c.X(p.d)}" y1="${MT}" y2="${VH - MB}" stroke="#fff" stroke-opacity=".5" stroke-dasharray="3 3" vector-effect="non-scaling-stroke"/>`;
  $('cursor').textContent = `${(p.d / 1000).toFixed(2)} km · ${Math.round(p.g)} m · clearance ${p.clr.toFixed(1)} m · ${s.lat.toFixed(4)},${s.lng.toFixed(4)}`;
  $('cursor').style.color = p.clr < 0 ? '#ff4d4d' : '';
}
const svgEl = $('svg');
new ResizeObserver(() => { if (cached?.prof) drawProfile(); }).observe(svgEl);
svgEl.addEventListener('pointermove', (e) => {
  if (!cached?.prof) return;
  const r = svgEl.getBoundingClientRect(), vx = (e.clientX - r.left) / r.width * VW;
  probe(Math.round((vx - ML) / (VW - ML - MR) * (cached.prof.length - 1)));
});
svgEl.addEventListener('keydown', (e) => {
  if (!cached?.prof) return; const d = { ArrowLeft: -1, ArrowRight: 1, PageDown: 10, PageUp: -10, Home: -1e6, End: 1e6 }[e.key];
  if (d !== undefined) { probe((cached.cur ?? 0) + d); e.preventDefault(); }
});

// ------------------------------------------------------------------- init ---
if (readHash()) $('preset').value = ''; else { $('preset').value = START.id; usePreset(START); }
syncOutputs(); syncInputs(); resize(); fitPath(); update();

(async function loadGrid() {
  try {
    const meta = await (await fetch('data/seed.json')).json();
    const elev = decodeElev(await loadImg('data/dem.png'), meta.grid.width, meta.grid.height);
    seed = meta; grid = { elev };
    addRoutes(meta.routes ?? []);
    const N = 720; // Mercator picture of the 1° grid, shown until tiles arrive
    const lats = Array.from({ length: N }, (_, y) => mercLat((y + 0.5) / N));
    grid.canvas = paint(N, N, (x, y) => gridElev(lats[y], (x + 0.5) / N * 360 - 180));
    draw();
    if (!cached) update();
  } catch (e) { $('mapinfo').textContent = 'offline grid unavailable: ' + e.message; }
})();
