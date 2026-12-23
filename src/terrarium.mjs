// Zero-dependency PNG codec + Mapzen/AWS "Terrarium" elevation encoding.
// Only node:zlib is used (inflateSync / deflateSync). No native addons, no npm.
//
//   elevation_m = (R * 256 + G + B / 256) - 32768
//
import { inflateSync, deflateSync } from 'node:zlib';

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const TERRARIUM_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
export const TILE_SIZE = 256;
export const MAX_ZOOM = 15;

// ---------------------------------------------------------------- CRC-32 ---
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf, crc = 0) {
  let c = ~crc >>> 0;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

// Channels per PNG colour type.
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/**
 * Decode a non-interlaced PNG (bit depth 8 or 16; colour types 0, 2, 3, 4, 6).
 * Palette images are expanded to RGB(A). 16-bit samples are reduced to 8 bit.
 * @param {Uint8Array} input
 * @param {{ checkCrc?: boolean, maxPixels?: number }} [opts] `maxPixels` bounds the memory an image may claim
 * @returns {{ width: number, height: number, channels: number, colorType: number, bitDepth: number, data: Uint8Array }}
 */
export function decodePng(input, { checkCrc = true, maxPixels = 64e6 } = {}) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer ?? input, input.byteOffset ?? 0, input.byteLength ?? input.length);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error('not a PNG (bad signature)');
  let off = 8;
  let ihdr = null, palette = null, trns = null;
  const idat = [];
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    if (off + 12 + len > buf.length) throw new Error(`truncated PNG chunk ${type}`);
    const body = buf.subarray(off + 8, off + 8 + len);
    if (checkCrc) {
      const want = buf.readUInt32BE(off + 8 + len);
      if (crc32(buf.subarray(off + 4, off + 8 + len)) !== want) throw new Error(`CRC mismatch in ${type}`);
    }
    if (type === 'IHDR') {
      ihdr = {
        width: body.readUInt32BE(0), height: body.readUInt32BE(4), bitDepth: body[8],
        colorType: body[9], compression: body[10], filter: body[11], interlace: body[12],
      };
    } else if (type === 'PLTE') palette = body;
    else if (type === 'tRNS') trns = body;
    else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (!ihdr) throw new Error('PNG missing IHDR');
  const { width, height, bitDepth, colorType, interlace } = ihdr;
  if (!(colorType in CHANNELS)) throw new Error(`unsupported PNG colour type ${colorType}`);
  if (bitDepth !== 8 && bitDepth !== 16) throw new Error(`unsupported PNG bit depth ${bitDepth}`);
  if (interlace !== 0) throw new Error('interlaced PNG not supported');
  if (ihdr.compression !== 0 || ihdr.filter !== 0) throw new Error('unsupported PNG compression/filter method');
  if (!idat.length) throw new Error('PNG missing IDAT');
  if (width === 0 || height === 0 || width * height > maxPixels) throw new Error('PNG dimensions out of range');

  const ch = CHANNELS[colorType];
  const bpp = ch * (bitDepth / 8); // bytes per pixel (filter unit)
  const stride = width * bpp;
  // Never inflate past what IHDR announces.
  const raw = inflateSync(Buffer.concat(idat), { maxOutputLength: height * (stride + 1) + 1 });
  if (raw.length < height * (stride + 1)) throw new Error('PNG image data too short');

  // Undo scanline filters 0..4 in place into `px`.
  const px = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const prev = dst - stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[src + i];
      const a = i >= bpp ? px[dst + i - bpp] : 0;
      const b = y > 0 ? px[prev + i] : 0;
      const c = i >= bpp && y > 0 ? px[prev + i - bpp] : 0;
      let v;
      switch (ft) {
        case 0: v = x; break;
        case 1: v = x + a; break;
        case 2: v = x + b; break;
        case 3: v = x + ((a + b) >> 1); break;
        case 4: v = x + paeth(a, b, c); break;
        default: throw new Error(`bad PNG filter type ${ft} on row ${y}`);
      }
      px[dst + i] = v & 0xff;
    }
  }

  // Normalise to 8-bit samples.
  let samples = px;
  if (bitDepth === 16) {
    samples = new Uint8Array(width * height * ch);
    for (let i = 0; i < samples.length; i++) samples[i] = px[i * 2];
  }
  if (colorType === 3) {
    if (!palette) throw new Error('palette PNG missing PLTE');
    const outCh = trns ? 4 : 3;
    const out = new Uint8Array(width * height * outCh);
    for (let i = 0; i < width * height; i++) {
      const p = samples[i];
      out[i * outCh] = palette[p * 3]; out[i * outCh + 1] = palette[p * 3 + 1]; out[i * outCh + 2] = palette[p * 3 + 2];
      if (outCh === 4) out[i * 4 + 3] = p < trns.length ? trns[p] : 255;
    }
    return { width, height, channels: outCh, colorType, bitDepth, data: out };
  }
  return { width, height, channels: ch, colorType, bitDepth, data: samples };
}

function chunk(type, body) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
  return Buffer.concat([head, body, crc]);
}

/**
 * Encode 8-bit RGB / RGBA / grey pixels as PNG. `filter` may be 0..4 or 'cycle'
 * (rotates 0..4 per row — handy for exercising every decoder path) or 'auto'.
 */
export function encodePng({ width, height, channels = 3, data }, { filter = 'auto', level = 9 } = {}) {
  const colorType = { 1: 0, 2: 4, 3: 2, 4: 6 }[channels];
  if (colorType === undefined) throw new Error('channels must be 1..4');
  const stride = width * channels;
  const raw = Buffer.alloc(height * (stride + 1));
  const row = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const cur = y * stride, prev = cur - stride;
    const candidates = filter === 'auto' ? [0, 1, 2, 3, 4] : [filter === 'cycle' ? y % 5 : filter];
    let best = null, bestScore = Infinity;
    for (const ft of candidates) {
      let score = 0;
      for (let i = 0; i < stride; i++) {
        const x = data[cur + i];
        const a = i >= channels ? data[cur + i - channels] : 0;
        const b = y > 0 ? data[prev + i] : 0;
        const c = i >= channels && y > 0 ? data[prev + i - channels] : 0;
        const p = ft === 0 ? 0 : ft === 1 ? a : ft === 2 ? b : ft === 3 ? (a + b) >> 1 : paeth(a, b, c);
        row[i] = (x - p) & 0xff;
        score += row[i] < 128 ? row[i] : 256 - row[i];
      }
      if (score < bestScore) { bestScore = score; best = { ft, bytes: Uint8Array.from(row) }; }
    }
    raw[y * (stride + 1)] = best.ft;
    raw.set(best.bytes, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = colorType; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([PNG_SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level })), chunk('IEND', Buffer.alloc(0))]);
}

// ------------------------------------------------------------- Terrarium ---
export const terrariumToMeters = (r, g, b) => r * 256 + g + b / 256 - 32768;

export function metersToTerrarium(m) {
  const v = Math.min(32767.996, Math.max(-32768, m)) + 32768;
  const r = Math.floor(v / 256);
  const g = Math.floor(v - r * 256);
  const b = Math.min(255, Math.round((v - r * 256 - g) * 256));
  return [r, g, b];
}

/** Decode a Terrarium PNG to a Float32Array of metres (row-major, north-up). */
export function decodeTerrarium(png, opts) {
  const img = decodePng(png, opts);
  if (img.channels < 3) throw new Error('Terrarium tiles must be RGB/RGBA');
  const n = img.width * img.height;
  const elevations = new Float32Array(n);
  for (let i = 0, p = 0; i < n; i++, p += img.channels) elevations[i] = terrariumToMeters(img.data[p], img.data[p + 1], img.data[p + 2]);
  return { width: img.width, height: img.height, elevations };
}

/** Encode metres (row-major) as a Terrarium RGB PNG. */
export function encodeTerrarium(width, height, elevations, opts) {
  const data = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; i++) data.set(metersToTerrarium(elevations[i]), i * 3);
  return encodePng({ width, height, channels: 3, data }, opts);
}

// ------------------------------------------------------- Slippy-map math ---
const MERC_LAT = 85.05112878;

/** Fractional global pixel coordinates (Web Mercator) for a lat/lng at zoom z. */
export function lngLatToPixel(lat, lng, z) {
  const n = 2 ** z * TILE_SIZE;
  const la = Math.max(-MERC_LAT, Math.min(MERC_LAT, lat)) * Math.PI / 180;
  const x = ((((lng + 180) / 360) % 1) + 1) % 1 * n;
  const y = (1 - Math.log(Math.tan(la) + 1 / Math.cos(la)) / Math.PI) / 2 * n;
  return { x, y: Math.min(n - 1e-9, Math.max(0, y)) };
}

export function tileFor(lat, lng, z) {
  const { x, y } = lngLatToPixel(lat, lng, z);
  return { z, x: Math.floor(x / TILE_SIZE), y: Math.floor(y / TILE_SIZE), px: x % TILE_SIZE, py: y % TILE_SIZE };
}

export function tileUrl(z, x, y, template = TERRARIUM_URL) {
  return template.replace('{z}', z).replace('{x}', x).replace('{y}', y);
}

/** Ground resolution (metres per pixel) of a 256px Web-Mercator tile pyramid. */
export const metersPerPixel = (lat, z) => (40075016.686 * Math.cos(lat * Math.PI / 180)) / (TILE_SIZE * 2 ** z);
