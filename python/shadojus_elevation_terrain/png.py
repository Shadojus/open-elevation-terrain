"""Zero-dependency PNG codec + Mapzen/AWS Terrarium elevation encoding.

Uses only the Python standard library (zlib, struct, math).
"""

from __future__ import annotations

import math
import struct
import zlib
from typing import Any, Dict, List, Optional, Sequence, Tuple, Union

PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
TERRARIUM_URL = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"
TILE_SIZE = 256
MAX_ZOOM = 15
DEFAULT_ZOOM = 12
MERC_LAT = 85.05112878

# Channels per PNG colour type
CHANNELS = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}


def crc32(buf: bytes, crc: int = 0) -> int:
    """Compute PNG CRC-32 checksum."""
    return zlib.crc32(buf, crc) & 0xFFFFFFFF


def paeth(a: int, b: int, c: int) -> int:
    """Paeth filter predictor."""
    p = a + b - c
    pa = abs(p - a)
    pb = abs(p - b)
    pc = abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    return b if pb <= pc else c


def decode_png(
    input_bytes: Union[bytes, bytearray, memoryview],
    *,
    check_crc: bool = True,
    max_pixels: int = 64_000_000,
) -> Dict[str, Any]:
    """Decode a non-interlaced PNG (bit depth 8 or 16; colour types 0, 2, 3, 4, 6).

    Palette images (type 3) are expanded to RGB(A). 16-bit samples are reduced to 8-bit.
    """
    buf = bytes(input_bytes)
    if len(buf) < 8 or buf[:8] != PNG_SIGNATURE:
        raise ValueError("not a PNG (bad signature)")

    off = 8
    ihdr = None
    palette: Optional[bytes] = None
    trns: Optional[bytes] = None
    idat_chunks: List[bytes] = []

    while off + 12 <= len(buf):
        (length,) = struct.unpack(">I", buf[off : off + 4])
        type_bytes = buf[off + 4 : off + 8]
        type_str = type_bytes.decode("latin1", errors="replace")

        if off + 12 + length > len(buf):
            raise ValueError(f"truncated PNG chunk {type_str}")

        body = buf[off + 8 : off + 8 + length]

        if check_crc:
            (want_crc,) = struct.unpack(">I", buf[off + 8 + length : off + 12 + length])
            calc_crc = crc32(buf[off + 4 : off + 8 + length])
            if calc_crc != want_crc:
                raise ValueError(f"CRC mismatch in {type_str}")

        if type_str == "IHDR":
            width, height, bit_depth, color_type, compression, filter_method, interlace = (
                struct.unpack(">IIBBBBB", body)
            )
            ihdr = {
                "width": width,
                "height": height,
                "bit_depth": bit_depth,
                "color_type": color_type,
                "compression": compression,
                "filter": filter_method,
                "interlace": interlace,
            }
        elif type_str == "PLTE":
            palette = body
        elif type_str == "tRNS":
            trns = body
        elif type_str == "IDAT":
            idat_chunks.append(body)
        elif type_str == "IEND":
            break

        off += 12 + length

    if ihdr is None:
        raise ValueError("PNG missing IHDR")

    width = ihdr["width"]
    height = ihdr["height"]
    bit_depth = ihdr["bit_depth"]
    color_type = ihdr["color_type"]
    interlace = ihdr["interlace"]

    if color_type not in CHANNELS:
        raise ValueError(f"unsupported PNG colour type {color_type}")
    if bit_depth not in (8, 16):
        raise ValueError(f"unsupported PNG bit depth {bit_depth}")
    if interlace != 0:
        raise ValueError("interlaced PNG not supported")
    if ihdr["compression"] != 0 or ihdr["filter"] != 0:
        raise ValueError("unsupported PNG compression/filter method")
    if not idat_chunks:
        raise ValueError("PNG missing IDAT")
    if width == 0 or height == 0 or width * height > max_pixels:
        raise ValueError("PNG dimensions out of range")

    ch = CHANNELS[color_type]
    bpp = ch * (bit_depth // 8)  # bytes per pixel
    stride = width * bpp

    # Never inflate past what IHDR announces.
    expected = height * (stride + 1)
    inflater = zlib.decompressobj()
    raw = inflater.decompress(b"".join(idat_chunks), expected + 1)
    if len(raw) > expected:
        raise ValueError("PNG image data too long")
    if len(raw) == expected and not inflater.eof:
        raise ValueError("PNG image data truncated or corrupt")
    if len(raw) < height * (stride + 1):
        raise ValueError("PNG image data too short")

    # Undo scanline filters 0..4 in place into px
    px = bytearray(height * stride)
    for y in range(height):
        row_start = y * (stride + 1)
        ft = raw[row_start]
        src = row_start + 1
        dst = y * stride
        prev = dst - stride

        for i in range(stride):
            x = raw[src + i]
            a = px[dst + i - bpp] if i >= bpp else 0
            b = px[prev + i] if y > 0 else 0
            c = px[prev + i - bpp] if (i >= bpp and y > 0) else 0

            if ft == 0:
                v = x
            elif ft == 1:
                v = x + a
            elif ft == 2:
                v = x + b
            elif ft == 3:
                v = x + ((a + b) >> 1)
            elif ft == 4:
                v = x + paeth(a, b, c)
            else:
                raise ValueError(f"bad PNG filter type {ft} on row {y}")

            px[dst + i] = v & 0xFF

    # Normalise to 8-bit samples
    if bit_depth == 16:
        samples = bytearray(width * height * ch)
        for i in range(len(samples)):
            samples[i] = px[i * 2]
    else:
        samples = px

    if color_type == 3:
        if palette is None:
            raise ValueError("palette PNG missing PLTE")
        out_ch = 4 if trns is not None else 3
        out = bytearray(width * height * out_ch)
        trns_len = len(trns) if trns is not None else 0
        for i in range(width * height):
            p = samples[i]
            out[i * out_ch] = palette[p * 3]
            out[i * out_ch + 1] = palette[p * 3 + 1]
            out[i * out_ch + 2] = palette[p * 3 + 2]
            if out_ch == 4:
                out[i * 4 + 3] = trns[p] if p < trns_len else 255
        return {
            "width": width,
            "height": height,
            "channels": out_ch,
            "color_type": color_type,
            "bit_depth": bit_depth,
            "data": bytes(out),
        }

    return {
        "width": width,
        "height": height,
        "channels": ch,
        "color_type": color_type,
        "bit_depth": bit_depth,
        "data": bytes(samples),
    }


def _chunk(type_str: str, body: bytes) -> bytes:
    head = struct.pack(">I4s", len(body), type_str.encode("latin1"))
    crc_val = crc32(head[4:] + body)
    crc_bytes = struct.pack(">I", crc_val)
    return head + body + crc_bytes


def encode_png(
    *args: Any,
    filter: Union[str, int] = "auto",
    level: int = 9,
    **kwargs: Any,
) -> bytes:
    """Encode 8-bit RGB / RGBA / grayscale pixels as PNG.

    Accepts either (width, height, channels, data) or a dict {'width', 'height', 'channels', 'data'}.
    filter: 'auto', 'cycle' (rotates 0..4 per row), or int 0..4.
    """
    if args and isinstance(args[0], dict):
        d = args[0]
        width = int(d["width"])
        height = int(d["height"])
        channels = int(d.get("channels", 3))
        data = bytes(d["data"])
        if len(args) > 1 and isinstance(args[1], dict):
            filter = args[1].get("filter", filter)
            level = args[1].get("level", level)
    elif len(args) >= 4:
        width = int(args[0])
        height = int(args[1])
        channels = int(args[2])
        data = bytes(args[3])
        if len(args) >= 5:
            filter = args[4]
        if len(args) >= 6:
            level = int(args[5])
    else:
        width = int(kwargs["width"])
        height = int(kwargs["height"])
        channels = int(kwargs.get("channels", 3))
        data = bytes(kwargs["data"])

    color_type_map = {1: 0, 2: 4, 3: 2, 4: 6}
    if channels not in color_type_map:
        raise ValueError("channels must be 1..4")
    color_type = color_type_map[channels]

    stride = width * channels
    raw = bytearray(height * (stride + 1))
    row = bytearray(stride)

    fixed_filter: Optional[int] = None
    if filter not in ("auto", "cycle"):
        fixed_filter = int(filter)

    for y in range(height):
        cur = y * stride
        prev = cur - stride

        if filter == "auto":
            candidates = (0, 1, 2, 3, 4)
        elif filter == "cycle":
            candidates = (y % 5,)
        else:
            candidates = (fixed_filter,)  # type: ignore

        best_ft = 0
        best_bytes = None
        best_score = float("inf")

        for ft in candidates:
            score = 0
            for i in range(stride):
                x = data[cur + i]
                a = data[cur + i - channels] if i >= channels else 0
                b = data[prev + i] if y > 0 else 0
                c = data[prev + i - channels] if (i >= channels and y > 0) else 0

                if ft == 0:
                    p = 0
                elif ft == 1:
                    p = a
                elif ft == 2:
                    p = b
                elif ft == 3:
                    p = (a + b) >> 1
                else:
                    p = paeth(a, b, c)

                v = (x - p) & 0xFF
                row[i] = v
                score += v if v < 128 else 256 - v

            if score < best_score:
                best_score = score
                best_ft = ft
                best_bytes = bytes(row)

        row_dest = y * (stride + 1)
        raw[row_dest] = best_ft
        raw[row_dest + 1 : row_dest + 1 + stride] = best_bytes  # type: ignore

    ihdr = struct.pack(">IIBBBBB", width, height, 8, color_type, 0, 0, 0)
    compressed = zlib.compress(bytes(raw), level=level)

    return (
        PNG_SIGNATURE
        + _chunk("IHDR", ihdr)
        + _chunk("IDAT", compressed)
        + _chunk("IEND", b"")
    )


# ------------------------------------------------------------- Terrarium ---

def terrarium_to_meters(r: int, g: int, b: int) -> float:
    """Convert Terrarium RGB components to elevation in metres."""
    return (int(r) * 256 + int(g) + int(b) / 256.0) - 32768.0


def meters_to_terrarium(m: float) -> Tuple[int, int, int]:
    """Convert elevation in metres to Terrarium (R, G, B) tuple."""
    v = min(32767.996, max(-32768.0, float(m))) + 32768.0
    r = int(v // 256)
    g = int(v - r * 256)
    b = min(255, int(round((v - r * 256 - g) * 256.0)))
    return (r, g, b)


def decode_terrarium(
    png_bytes: Union[bytes, bytearray, memoryview],
    *,
    max_pixels: int = 64_000_000,
) -> Dict[str, Any]:
    """Decode a Terrarium PNG into a list of elevations in metres (row-major)."""
    img = decode_png(png_bytes, max_pixels=max_pixels)
    channels = img["channels"]
    if channels < 3:
        raise ValueError("Terrarium tiles must be RGB/RGBA")

    width = img["width"]
    height = img["height"]
    n = width * height
    data = img["data"]

    elevations = [0.0] * n
    p = 0
    for i in range(n):
        elevations[i] = terrarium_to_meters(data[p], data[p + 1], data[p + 2])
        p += channels

    return {"width": width, "height": height, "elevations": elevations}


def encode_terrarium(
    width: int,
    height: int,
    elevations: Sequence[float],
    filter: Union[str, int] = "auto",
    level: int = 9,
) -> bytes:
    """Encode elevations (row-major in metres) as a Terrarium RGB PNG."""
    n = width * height
    data = bytearray(n * 3)
    for i in range(n):
        r, g, b = meters_to_terrarium(elevations[i])
        data[i * 3] = r
        data[i * 3 + 1] = g
        data[i * 3 + 2] = b

    return encode_png(width, height, 3, bytes(data), filter=filter, level=level)


# ------------------------------------------------------- Slippy-map math ---

def lnglat_to_pixel(lat: float, lng: float, z: int) -> Dict[str, float]:
    """Fractional global pixel coordinates (Web Mercator) for a lat/lng at zoom z."""
    n = (2 ** int(z)) * TILE_SIZE
    la = max(-MERC_LAT, min(MERC_LAT, float(lat))) * math.pi / 180.0
    x = ((((float(lng) + 180.0) / 360.0) % 1.0) + 1.0) % 1.0 * n
    sec_la = 1.0 / math.cos(la)
    tan_la = math.tan(la)
    y = (1.0 - math.log(tan_la + sec_la) / math.pi) / 2.0 * n
    return {"x": x, "y": min(n - 1e-9, max(0.0, y))}


def tile_for(lat: float, lng: float, z: int) -> Dict[str, Any]:
    """Tile coordinates (x, y) and pixel offset (px, py) for lat/lng at zoom z."""
    pt = lnglat_to_pixel(lat, lng, z)
    x = pt["x"]
    y = pt["y"]
    return {
        "z": int(z),
        "x": int(math.floor(x / TILE_SIZE)),
        "y": int(math.floor(y / TILE_SIZE)),
        "px": x % TILE_SIZE,
        "py": y % TILE_SIZE,
    }


def tile_url(z: int, x: int, y: int, template: str = TERRARIUM_URL) -> str:
    """Format tile URL from template."""
    return template.replace("{z}", str(z)).replace("{x}", str(x)).replace("{y}", str(y))


def meters_per_pixel(lat: float, z: int) -> float:
    """Ground resolution (metres per pixel) of a 256px Web-Mercator tile pyramid."""
    return (40075016.686 * math.cos(float(lat) * math.pi / 180.0)) / (TILE_SIZE * (2 ** int(z)))
