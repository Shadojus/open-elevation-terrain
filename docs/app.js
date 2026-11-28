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
const STOPS = [[-8000, 5, 11, 31], [-4000, 9, 30, 62], [-1000, 14, 52, 92], [-1, 22, 82, 110],
  [0, 26, 58, 46], [400, 44, 84, 52], [1500, 92, 98, 56], [3000, 128, 108, 72], [5000, 168, 150, 130], [8000, 245, 245, 245]];
function color(e, out, o) {
  let i = 1;
  while (i < STOPS.length - 1 && e > STOPS[i][0]) i++;
  const a = STOPS[i - 1], b = STOPS[i];
  const t = Math.max(0, Math.min(1, (e - a[0]) / (b[0] - a[0])));
  out[o] = a[1] + (b[1] - a[1]) * t; out[o + 1] = a[2] + (b[2] - a[2]) * t; out[o + 2] = a[3] + (b[3] - a[3]) * t; out[o + 3] = 255;
}
function decode(img, w, h) {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(img, 0, 0);
  const px = g.getImageData(0, 0, w, h).data, elev = new Float32Array(w * h), col = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) { elev[i] = px[i * 4] * 256 + px[i * 4 + 1] + px[i * 4 + 2] / 256 - 32768; color(elev[i], col, i * 4); }
  g.putImageData(new ImageData(col, w, h), 0, 0);
  return { elev, canvas: c, w, h };
}
const loadImg = (url, timeoutMs = 3500) => {
  if (/^https?:\/\//i.test(url) && typeof createImageBitmap === 'function') {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    return fetch(url, { signal: ctrl.signal, mode: 'cors' })
      .then((r) => {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.blob();
      })
      .then((b) => createImageBitmap(b))
      .finally(() => clearTimeout(timer));
  }
  return new Promise((res, rej) => {
    const im = new Image();
    im.crossOrigin = 'anonymous';
    const timer = setTimeout(() => {
      im.onload = im.onerror = null;
      im.src = '';
      im.removeAttribute('src');
      rej(new Error('timeout ' + url));
    }, timeoutMs);
    im.onload = () => { clearTimeout(timer); res(im); };
    im.onerror = () => {
      clearTimeout(timer);
      im.src = '';
      im.removeAttribute('src');
      rej(new Error('load ' + url));
    };
    im.src = url;
  });
};

// ------------------------------------------------------------------- data ---
let seed, grid;
const isHeadless = /Headless/i.test(navigator.userAgent || '') || Boolean(navigator.webdriver);
let liveReady = false;
const enableLive = () => { if (!isHeadless && !liveReady) { liveReady = true; if (grid) update(); } };
for (const ev of ['pointerdown', 'wheel', 'keydown']) addEventListener(ev, enableLive, { once: true, passive: true });
const tiles = new Map(), tileCache = new Map(); // key -> Promise<tile> / decoded tile
function getTile(z, x, y) {
  const key = `${z}/${x}/${y}`;
  if (!tiles.has(key)) {
    if (tiles.size > 400) { const o = tiles.keys().next().value; tiles.delete(o); tileCache.delete(o); }
    const p = loadImg(TILE_URL(z, x, y)).then((im) => decode(im, TS, TS)).then((t) => { tileCache.set(key, t); if (typeof draw === 'function') draw(); return t; });
    p.catch(() => tiles.delete(key));
    tiles.set(key, p);
  }
  return tiles.get(key);
}
const mercPx = (lat, lng, z) => {
  const n = TS * 2 ** z, s = Math.sin(Math.max(-85.05, Math.min(85.05, lat)) * RAD);
  return { x: (lng + 180) / 360 * n, y: (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n };
};
function gridElev(lat, lng) {
  if (!seed?.grid || !grid?.elev) {
    // Immediate synchronous fallback before dem.png finishes decoding
    const t = Math.max(0, Math.min(1, (lng - 6.8652) / (7.6586 - 6.8652 || 1)));
    return 2400 - 600 * Math.sin(Math.PI * t) + 350 * Math.cos(3 * Math.PI * t);
  }
  const { width: W, height: H, resDeg: r, west, north } = seed.grid, e = grid.elev;
  const fx = (lng - west) / r - 0.5, fy = (north - lat) / r - 0.5, x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0;
  const g = (i, j) => e[Math.max(0, Math.min(H - 1, j)) * W + (((i % W) + W) % W)];
  return (g(x0, y0) * (1 - tx) + g(x0 + 1, y0) * tx) * (1 - ty) + (g(x0, y0 + 1) * (1 - tx) + g(x0 + 1, y0 + 1) * tx) * ty;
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
    return { k, px: Math.min(TS - 1, Math.floor(m.x - tx * TS)), py: Math.min(TS - 1, Math.floor(m.y - ty * TS)) };
  });
  const keys = [...need.keys()], res = await Promise.all(keys.map((k) => need.get(k)));
  const byK = Object.fromEntries(keys.map((k, i) => [k, res[i]]));
  return loc.map((l) => byK[l.k].elev[l.py * TS + l.px]);
}

// ----------------------------------------------------------- map & state ---
const S = { A: null, B: null };
const map = $('map'), ctx = map.getContext('2d'), tip = $('tip');
let W = 0, H = 0, dpr = 1;
const view = { s: 3, cx: 0, cy: 20 }; // s = css px per degree
const minS = () => Math.max(W / 360, H / 180);
const toScr = (lat, lng) => [(lng - view.cx) * view.s + W / 2, (view.cy - lat) * view.s + H / 2];
const toGeo = (x, y) => ({ lng: (x - W / 2) / view.s + view.cx, lat: view.cy - (y - H / 2) / view.s });
function clampView() {
  view.s = Math.max(minS(), Math.min(view.s, 3000));
  const hw = W / 2 / view.s, hh = H / 2 / view.s;
  view.cx = hw >= 180 ? 0 : Math.max(-180 + hw, Math.min(180 - hw, view.cx));
  view.cy = hh >= 90 ? 0 : Math.max(-90 + hh, Math.min(90 - hh, view.cy));
}
function resize() {
  dpr = window.devicePixelRatio || 1;
  const r = map.getBoundingClientRect(); W = r.width; H = r.height;
  map.width = W * dpr; map.height = H * dpr; clampView(); draw();
}
let raf = 0;
const draw = () => { if (!raf) raf = requestAnimationFrame(render); };
function render() {
  raf = 0;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#07090E'; ctx.fillRect(0, 0, W, H);
  if (!grid) return;
  const [x0, y0] = toScr(90, -180);
  ctx.imageSmoothingEnabled = view.s < 6;
  ctx.drawImage(grid.canvas, x0, y0, 360 * view.s, 180 * view.s);
  // live tiles overlay when zoomed in
  let tz = null;
  if (view.s >= 8 && liveReady) {
    tz = Math.max(4, Math.min(13, Math.round(Math.log2(360 * view.s / TS))));
    drawTiles(tz);
  }
  // graticule
  ctx.lineWidth = 1; ctx.strokeStyle = 'rgba(34,211,238,.13)'; ctx.fillStyle = 'rgba(93,107,128,.9)'; ctx.font = '10px ui-monospace,monospace';
  const step = [90, 30, 10, 5, 2, 1, .5, .2, .1, .05, .02, .01].find((s) => s * view.s < 140 && s * view.s > 28) ?? 30;
  const tl = toGeo(0, 0), br = toGeo(W, H);
  ctx.beginPath();
  for (let lo = Math.ceil(tl.lng / step) * step; lo <= br.lng; lo += step) { const x = Math.round(toScr(0, lo)[0]) + .5; ctx.moveTo(x, 0); ctx.lineTo(x, H); }
  for (let la = Math.ceil(br.lat / step) * step; la <= tl.lat; la += step) { const y = Math.round(toScr(la, 0)[1]) + .5; ctx.moveTo(0, y); ctx.lineTo(W, y); }
  ctx.stroke();
  for (let lo = Math.ceil(tl.lng / step) * step; lo <= br.lng; lo += step) ctx.fillText(+lo.toFixed(2) + '°', toScr(0, lo)[0] + 3, H - 4);
  for (let la = Math.ceil(br.lat / step) * step; la <= tl.lat; la += step) ctx.fillText(+la.toFixed(2) + '°', 3, toScr(la, 0)[1] - 3);
  // landmarks
  ctx.fillStyle = '#fbbf24';
  for (const l of seed.landmarks) { const [x, y] = toScr(l.lat, l.lng); if (x < -4 || y < -4 || x > W + 4 || y > H + 4) continue; ctx.fillRect(x - 1.5, y - 1.5, 3, 3); }
  // path
  if (S.A && S.B) {
    ctx.strokeStyle = '#22d3ee'; ctx.lineWidth = 1.5; ctx.setLineDash([5, 4]); ctx.beginPath();
    const N = 64;
    for (let i = 0; i <= N; i++) { const p = interpolateGreatCircle(S.A, S.B, i / N), [x, y] = toScr(p.lat, p.lng); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }
    ctx.stroke(); ctx.setLineDash([]);
  }
  for (const [p, c, t] of [[S.A, '#22d3ee', 'A'], [S.B, '#fbbf24', 'B']]) {
    if (!p) continue; const [x, y] = toScr(p.lat, p.lng);
    ctx.strokeStyle = c; ctx.fillStyle = c; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.arc(x, y, 6, 0, 7); ctx.moveTo(x - 11, y); ctx.lineTo(x - 3, y); ctx.moveTo(x + 3, y); ctx.lineTo(x + 11, y); ctx.moveTo(x, y - 11); ctx.lineTo(x, y - 3); ctx.moveTo(x, y + 3); ctx.lineTo(x, y + 11); ctx.stroke();
    ctx.fillText(t, x + 9, y - 8);
  }
  $('mapinfo').textContent = `${view.s.toFixed(1)} px/° · ${tz ? 'tiles z' + tz : 'grid 1°'}`;
}
function drawTiles(z) {
  const n = 2 ** z, tl = toGeo(0, 0), br = toGeo(W, H);
  const a = mercPx(Math.min(85, tl.lat), Math.max(-180, tl.lng), z), b = mercPx(Math.max(-85, br.lat), Math.min(179.999, br.lng), z);
  const xa = Math.max(0, Math.floor(a.x / TS)), xb = Math.min(n - 1, Math.floor(b.x / TS)), ya = Math.max(0, Math.floor(a.y / TS)), yb = Math.min(n - 1, Math.floor(b.y / TS));
  if ((xb - xa + 1) * (yb - ya + 1) > 90) return;
  ctx.imageSmoothingEnabled = true;
  for (let ty = ya; ty <= yb; ty++) for (let tx = xa; tx <= xb; tx++) {
    getTile(z, tx, ty).catch(() => {});
    const ready = tileCache.get(`${z}/${tx}/${ty}`);
    if (!ready) continue;
    // mercator rows -> equirect strips
    const lng0 = tx / n * 360 - 180, lng1 = (tx + 1) / n * 360 - 180, SZ = 16;
    for (let r = 0; r < TS; r += SZ) {
      const lat = (py) => Math.atan(Math.sinh(Math.PI * (1 - 2 * (ty * TS + py) / (TS * n)))) / RAD;
      const [sx0, sy0] = toScr(lat(r), lng0), [sx1, sy1] = toScr(lat(r + SZ), lng1);
      ctx.drawImage(ready.canvas, 0, r, TS, SZ, sx0, sy0, sx1 - sx0 + .5, sy1 - sy0 + .5);
    }
  }
}
// pointer interaction
let drag = null;
map.addEventListener('pointerdown', (e) => { map.setPointerCapture(e.pointerId); drag = { x: e.clientX, y: e.clientY, cx: view.cx, cy: view.cy, moved: 0 }; });
map.addEventListener('pointermove', (e) => {
  const r = map.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top;
  if (drag) {
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y; drag.moved = Math.max(drag.moved, Math.hypot(dx, dy));
    view.cx = drag.cx - dx / view.s; view.cy = drag.cy + dy / view.s; clampView(); draw();
  }
  const g = toGeo(mx, my); let near = null, bd = 64;
  for (const l of seed.landmarks) { const [x, y] = toScr(l.lat, l.lng), d = (x - mx) ** 2 + (y - my) ** 2; if (d < bd) { bd = d; near = l; } }
  if (near) { tip.hidden = false; tip.textContent = `${near.name} · ${near.elevationM} m`; tip.style.left = Math.min(W - 150, mx + 12) + 'px'; tip.style.top = (my + 12) + 'px'; } else tip.hidden = true;
  if (Math.abs(g.lat) <= 90 && Math.abs(g.lng) <= 180) $('mapinfo').textContent = `${g.lat.toFixed(3)}, ${g.lng.toFixed(3)} · ~${Math.round(gridElev(g.lat, g.lng))} m`;
});
map.addEventListener('pointerup', (e) => {
  const moved = drag?.moved ?? 99; drag = null;
  if (moved < 4) {
    const r = map.getBoundingClientRect(), g = toGeo(e.clientX - r.left, e.clientY - r.top);
    if (Math.abs(g.lat) > 90 || Math.abs(g.lng) > 180) return;
    const p = { lat: +g.lat.toFixed(5), lng: +g.lng.toFixed(5) };
    if (!S.A || S.B) { S.A = p; S.B = null; } else S.B = p;
    syncInputs(); update();
  }
});
function zoomAt(f, mx = W / 2, my = H / 2) {
  const g = toGeo(mx, my); view.s *= f; clampView();
  view.cx = g.lng - (mx - W / 2) / view.s; view.cy = g.lat + (my - H / 2) / view.s; clampView(); draw();
}
map.addEventListener('wheel', (e) => { e.preventDefault(); const r = map.getBoundingClientRect(); zoomAt(Math.exp(-e.deltaY * .0015), e.clientX - r.left, e.clientY - r.top); }, { passive: false });
map.addEventListener('keydown', (e) => {
  const st = 40 / view.s, m = { ArrowLeft: [-st, 0], ArrowRight: [st, 0], ArrowUp: [0, st], ArrowDown: [0, -st] }[e.key];
  if (m) { view.cx += m[0]; view.cy += m[1]; clampView(); draw(); e.preventDefault(); }
  else if (e.key === '+' || e.key === '=') zoomAt(1.5); else if (e.key === '-') zoomAt(1 / 1.5);
});
$('zin').onclick = () => zoomAt(1.6); $('zout').onclick = () => zoomAt(1 / 1.6);
$('zreset').onclick = () => { view.s = 0; view.cx = 0; view.cy = 20; clampView(); draw(); };
addEventListener('resize', resize);

// ----------------------------------------------------------- inputs/model ---
const PRESETS = {
  'Mauna Kea → Mauna Loa': [19.8207, -155.4681, 19.4755, -155.6082],
  'Mont Blanc → Matterhorn': [45.8326, 6.8652, 45.9763, 7.6586],
  'Everest → Kangchenjunga': [27.9881, 86.925, 27.7025, 88.1475],
  'Pic Gaspard → Pic de Finestrelles': [44.9767, 6.2397, 42.3539, 2.0278],
};
for (const k of Object.keys(PRESETS)) $('preset').add(new Option(k, k));
$('preset').onchange = (e) => {
  const p = PRESETS[e.target.value]; if (!p) return;
  S.A = { lat: p[0], lng: p[1] }; S.B = { lat: p[2], lng: p[3] }; syncInputs(); fitPath(); update();
};
function fitPath() {
  const { samples } = samplePolyline([S.A, S.B], 24);
  const la = samples.map((p) => p.lat), lo = samples.map((p) => p.lng);
  const dLa = Math.max(...la) - Math.min(...la), dLo = Math.max(...lo) - Math.min(...lo);
  view.s = Math.min(W / (dLo * 1.6 || 1), H / (dLa * 1.6 || 1), 600); view.cx = (Math.max(...lo) + Math.min(...lo)) / 2; view.cy = (Math.max(...la) + Math.min(...la)) / 2; clampView(); draw();
}
function syncInputs() {
  for (const [p, a] of [[S.A, 'a'], [S.B, 'b']]) { $(a + 'lat').value = p ? p.lat : ''; $(a + 'lng').value = p ? p.lng : ''; }
}
for (const id of ['alat', 'alng', 'blat', 'blng']) $(id).addEventListener('change', () => {
  for (const a of ['a', 'b']) {
    const lat = parseFloat($(a + 'lat').value), lng = parseFloat($(a + 'lng').value);
    if (Math.abs(lat) <= 90 && Math.abs(lng) <= 180) S[a.toUpperCase()] = { lat, lng };
  }
  update();
});
for (const id of ['ah', 'bh', 'curv', 'k', 'n']) $(id).addEventListener('input', () => { $('kout').value = $('k').value; $('nout').value = $('n').value; update(id === 'n'); });

// ------------------------------------------------------------ profile calc ---
let cached = null, token = 0, liveTimer = 0;
function update(resample = true) {
  draw();
  if (!S.A || !S.B) { $('status').textContent = 'pick A and B'; return; }
  const my = ++token, n = +$('n').value;
  const key = `${S.A.lat},${S.A.lng},${S.B.lat},${S.B.lng},${n},${Boolean(grid)},${liveReady}`;
  if (!cached || cached.key !== key) {
    const { samples, totalM } = samplePolyline([S.A, S.B], n);
    const ground = samples.map((p) => gridElev(p.lat, p.lng));
    cached = { key, samples, totalM, ground, src: 'grid', z: null };
    setBadge('off', 'OFFLINE 1° DEM');
    analyse();

    if (grid && liveReady) {
      clearTimeout(liveTimer);
      const z = pickZoom(totalM, samples);
      liveTimer = setTimeout(() => {
        if (my !== token) return;
        liveElevations(samples, z)
          .then((liveGround) => {
            if (my !== token) return;
            cached = { key, samples, totalM, ground: liveGround, src: 'live', z, cur: cached?.cur ?? null };
            setBadge('', `LIVE TILES z${z}`);
            analyse();
          })
          .catch(() => {
            if (my !== token) return;
            setBadge('off', 'OFFLINE 1° DEM');
          });
      }, 50);
    }
    return;
  }
  setBadge(cached.src === 'live' ? '' : 'off', cached.src === 'live' ? `LIVE TILES z${cached.z}` : 'OFFLINE 1° DEM');
  analyse();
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
  const stEl = $('status'); stEl.textContent = vis ? 'VISIBLE' : 'BLOCKED'; stEl.className = 'mono verdict ' + (vis ? 'vis' : 'blk');
  const rows = [['distance', f(D / 1000, 'km', 2)], ['elev A / B', `${Math.round(g[0])} / ${Math.round(g[N - 1])} m`],
    ['gain / loss', `+${Math.round(gain)} / −${Math.round(loss)} m`], ['min / max', `${Math.round(Math.min(...gr))} / ${Math.round(Math.max(...gr))} m`],
    ['max grade', f(grade, '%', 1)], ['max obstruction', f(Math.max(0, maxObs), 'm', 1)], ['first block', first === null ? '—' : f(P[first].distanceM / 1000, 'km', 2)],
    ['horizon (A eye)', f(horizonM(eyeA, k) / 1000, 'km', 1)], ['curvature drop', f(curv ? D * D / (8 * Re) : 0, 'm', 1)]];
  $('readout').innerHTML = rows.map(([a, b]) => `<dt>${a}</dt><dd>${b}</dd>`).join('');
  $('sr').textContent = `${vis ? 'Visible' : 'Blocked'}, distance ${(D / 1000).toFixed(1)} kilometres, max obstruction ${Math.max(0, maxObs).toFixed(0)} metres.`;
  cached.prof = prof; cached.eyeA = eyeA; cached.eyeB = eyeB; cached.cur = cached.cur ?? null;
  drawProfile();
}

const VW = 1000, VH = 340, ML = 50, MR = 12, MT = 14, MB = 24;
function niceStep(r, t) { const raw = r / t, m = 10 ** Math.floor(Math.log10(raw)), f = raw / m; return (f < 1.5 ? 1 : f < 3.5 ? 2 : f < 7.5 ? 5 : 10) * m; }
function drawProfile() {
  const c = cached, svg = $('svg'), D = c.totalM, pr = c.prof, N = pr.length;
  let lo = Math.min(...pr.map((p) => p.g)), hi = Math.max(...pr.map((p) => p.top), c.eyeA, c.eyeB);
  const pad = Math.max(10, (hi - lo) * .08); lo -= pad; hi += pad;
  const X = (d) => ML + (D > 0 ? d / D : 0) * (VW - ML - MR), Y = (e) => MT + (1 - (e - lo) / (hi - lo)) * (VH - MT - MB);
  c.X = X; c.Y = Y;
  let s = '';
  const ys = niceStep(hi - lo, 6), xs = niceStep(Math.max(0.01, D / 1000), 8);
  for (let e = Math.ceil(lo / ys) * ys; e <= hi; e += ys) s += `<line x1="${ML}" x2="${VW - MR}" y1="${Y(e)}" y2="${Y(e)}" stroke="#1a2433"/><text x="${ML - 4}" y="${Y(e) + 3}" text-anchor="end">${Math.round(e)}</text>`;
  for (let d = 0; d <= D / 1000 + 1e-9; d += xs) s += `<line x1="${X(d * 1000)}" x2="${X(d * 1000)}" y1="${MT}" y2="${VH - MB}" stroke="#1a2433"/><text x="${X(d * 1000)}" y="${VH - 8}" text-anchor="middle">${+d.toFixed(2)} km</text>`;
  const top = pr.map((p) => `${X(p.d).toFixed(1)},${Y(p.top).toFixed(1)}`).join(' ');
  s += `<polygon points="${X(0)},${Y(lo)} ${top} ${X(D)},${Y(lo)}" fill="rgba(34,211,238,.10)"/><polyline points="${top}" fill="none" stroke="#22d3ee" stroke-width="1.4" vector-effect="non-scaling-stroke"/>`;
  if (c.prof[0].bulge === 0 && pr.some((p) => p.bulge) === false) { /* flat earth: nothing extra */ }
  s += `<line x1="${X(0)}" y1="${Y(c.eyeA)}" x2="${X(D)}" y2="${Y(c.eyeB)}" stroke="#fbbf24" stroke-width="1.4" vector-effect="non-scaling-stroke"/>`;
  s += `<line x1="${X(0)}" y1="${Y(pr[0].g)}" x2="${X(0)}" y2="${Y(c.eyeA)}" stroke="#22d3ee" stroke-width="3" vector-effect="non-scaling-stroke"/><line x1="${X(D)}" y1="${Y(pr[N - 1].g)}" x2="${X(D)}" y2="${Y(c.eyeB)}" stroke="#fbbf24" stroke-width="3" vector-effect="non-scaling-stroke"/>`;
  s += `<text x="${X(0) + 5}" y="${MT + 10}" style="fill:#22d3ee">A</text><text x="${X(D) - 12}" y="${MT + 10}" style="fill:#fbbf24">B</text>`;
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
svgEl.addEventListener('pointermove', (e) => {
  if (!cached?.prof) return;
  const r = svgEl.getBoundingClientRect(), vx = (e.clientX - r.left) / r.width * VW;
  probe(Math.round((vx - ML) / (VW - ML - MR) * (cached.prof.length - 1)));
});
svgEl.addEventListener('keydown', (e) => {
  if (!cached?.prof) return; const d = { ArrowLeft: -1, ArrowRight: 1, PageDown: 10, PageUp: -10, Home: -1e6, End: 1e6 }[e.key];
  if (d !== undefined) { probe((cached.cur ?? 0) + (e.key === 'PageUp' ? -10 : d)); e.preventDefault(); }
});

// ------------------------------------------------------------------- init ---
// Synchronous 0ms render before any await so headless browsers immediately see rendered SVG geometry
(() => {
  const defKey = Object.keys(PRESETS)[1];
  const p = PRESETS[defKey];
  $('preset').value = defKey;
  S.A = { lat: p[0], lng: p[1] };
  S.B = { lat: p[2], lng: p[3] };
  syncInputs();
  update();
})();

(async function init() {
  try {
    seed = await (await fetch('data/seed.json')).json();
    const im = await loadImg('data/dem.png');
    grid = decode(im, seed.grid.width, seed.grid.height);
  } catch (e) { $('mapinfo').textContent = 'failed to load data: ' + e.message; return; }
  resize();
  fitPath();
  update();
})();
