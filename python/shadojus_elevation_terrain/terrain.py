"""Elevation, profiles, slope, and curvature/refraction-aware line of sight.

Offline by default (bundled global 1° grid); live Terrarium tiles from the AWS Open Data
bucket on request, behind a host/path allowlist and a tile cache. Same rules and the same
numbers as the Node library; results use snake_case keys.
"""

from __future__ import annotations

import json
import math
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple, Union

from .png import (
    DEFAULT_ZOOM,
    MAX_ZOOM,
    TERRARIUM_URL,
    TILE_SIZE,
    decode_terrarium,
    meters_per_pixel,
    tile_for,
    tile_url,
)

VERSION = "1.1.0"
EARTH_RADIUS_M = 6371000
DEFAULT_REFRACTION_K = 0.13
ALLOWED_HOSTS = ["s3.amazonaws.com"]
ALLOWED_PATH_PREFIX = "/elevation-tiles-prod/terrarium/"
# One profile / line of sight reads at most this many live tiles; longer paths use a coarser zoom.
MAX_TILES_PER_PATH = 48
# Fewest terrain samples a line of sight is judged on.
MIN_LOS_SAMPLES = 16
MAX_TILE_BYTES = 4 * 1024 * 1024
MAX_TILE_PIXELS = 1024 * 1024
ATTRIBUTION = (
    "Terrain Tiles: Mapzen / AWS Open Data — SRTM (NASA/USGS), "
    "GMTED2010 (USGS/NGA), ETOPO1 (NOAA NCEI)"
)
LANDMARK_KINDS = ["peak", "volcano", "pass", "canyon", "city", "lake", "depression", "ocean", "landmark"]

RAD = math.pi / 180.0

# Path to bundled data directory
_DATA_DIR = Path(__file__).parent / "data"
if not _DATA_DIR.exists():
    _DATA_DIR = Path(__file__).resolve().parent.parent.parent / "data"


class RangeError(ValueError):
    """Out-of-range value error matching Node RangeError semantics."""
    pass


# ------------------------------------------------------------------ data ---

_seed: Optional[Dict[str, Any]] = None
_sources: Optional[Dict[str, Any]] = None
_grid: Optional[Dict[str, Any]] = None


def load_seed() -> Dict[str, Any]:
    """Load and return bundled seed.json metadata."""
    global _seed
    if _seed is None:
        with open(_DATA_DIR / "seed.json", "r", encoding="utf-8") as f:
            _seed = json.load(f)
    return _seed


def load_sources() -> Dict[str, Any]:
    """Load and return bundled SOURCES.json metadata."""
    global _sources
    if _sources is None:
        with open(_DATA_DIR / "SOURCES.json", "r", encoding="utf-8") as f:
            _sources = json.load(f)
    return _sources


def load_grid() -> Dict[str, Any]:
    """Load and decode the bundled global DEM grid (Terrarium PNG)."""
    global _grid
    if _grid is not None:
        return _grid

    meta = load_seed()["grid"]
    dem_path = _DATA_DIR / meta["file"]
    with open(dem_path, "rb") as f:
        decoded = decode_terrarium(f.read())

    if decoded["width"] != meta["width"] or decoded["height"] != meta["height"]:
        raise ValueError("dem.png does not match seed.json grid metadata")

    _grid = dict(meta)
    _grid["elevations"] = decoded["elevations"]
    return _grid


def grid_elevation(lat: float, lng: float, grid: Optional[Dict[str, Any]] = None) -> float:
    """Bilinear sample of the cell-centred global grid (longitude wraps, latitude clamps)."""
    if grid is None:
        grid = load_grid()

    W = int(grid["width"])
    H = int(grid["height"])
    r = float(grid.get("resDeg", grid.get("res_deg", 1.0)))
    west = float(grid["west"])
    north = float(grid["north"])
    e: Sequence[float] = grid["elevations"]

    fx = (float(lng) - west) / r - 0.5
    fy = (north - float(lat)) / r - 0.5
    x0 = int(math.floor(fx))
    y0 = int(math.floor(fy))
    tx = fx - x0
    ty = fy - y0

    def g(i: int, j: int) -> float:
        clamped_j = max(0, min(H - 1, j))
        wrapped_i = ((i % W) + W) % W
        return e[clamped_j * W + wrapped_i]

    top = g(x0, y0) * (1.0 - tx) + g(x0 + 1, y0) * tx
    bottom = g(x0, y0 + 1) * (1.0 - tx) + g(x0 + 1, y0 + 1) * tx
    return top * (1.0 - ty) + bottom * ty


# --------------------------------------------------------------- geodesy ---

def _number(v: Any, name: str, lo: float, hi: float) -> float:
    """A finite number in lo..hi; booleans and other types are rejected."""
    try:
        n = math.nan if isinstance(v, bool) else float(v)
    except (ValueError, TypeError, OverflowError):
        n = math.nan
    if not lo <= n <= hi:
        raise RangeError(f"{name} must be a number in {lo:g}..{hi:g}")
    return n


def valid_lat_lng(lat: Any, lng: Any) -> Dict[str, float]:
    """Validate latitude [-90, 90] and longitude [-180, 180]."""
    try:
        if isinstance(lat, bool) or isinstance(lng, bool):
            raise TypeError("booleans are not coordinates")
        flat = float(lat)
        flng = float(lng)
    except (ValueError, TypeError, OverflowError):
        raise RangeError("lat must be in -90..90 and lng in -180..180")

    if not (math.isfinite(flat) and math.isfinite(flng)):
        raise RangeError("lat must be in -90..90 and lng in -180..180")
    if abs(flat) > 90.0 or abs(flng) > 180.0:
        raise RangeError("lat must be in -90..90 and lng in -180..180")
    return {"lat": flat, "lng": flng}


def to_point(p: Any) -> Dict[str, float]:
    """Convert [lat, lng], (lat, lng), or dict to {'lat': float, 'lng': float}."""
    if isinstance(p, (list, tuple)):
        if len(p) < 2:
            raise RangeError("point must have at least 2 components")
        return valid_lat_lng(p[0], p[1])
    if isinstance(p, dict):
        lat = p.get("lat") if "lat" in p else p.get("latitude")
        lng = p.get("lng") if "lng" in p else (p.get("lon") if "lon" in p else p.get("longitude"))
        return valid_lat_lng(lat, lng)
    if hasattr(p, "lat") and hasattr(p, "lng"):
        return valid_lat_lng(getattr(p, "lat"), getattr(p, "lng"))
    raise TypeError(f"cannot convert {p!r} to point")


def haversine_m(a: Any, b: Any) -> float:
    """Great-circle distance in metres between two points using the Haversine formula."""
    pt_a = to_point(a)
    pt_b = to_point(b)
    d_lat = (pt_b["lat"] - pt_a["lat"]) * RAD
    d_lng = (pt_b["lng"] - pt_a["lng"]) * RAD
    h = (
        math.sin(d_lat / 2.0) ** 2
        + math.cos(pt_a["lat"] * RAD)
        * math.cos(pt_b["lat"] * RAD)
        * (math.sin(d_lng / 2.0) ** 2)
    )
    return 2.0 * EARTH_RADIUS_M * math.asin(min(1.0, math.sqrt(h)))


def interpolate_great_circle(a: Any, b: Any, f: float) -> Dict[str, float]:
    """Point at fraction f (0..1) along the great circle a -> b."""
    pt_a = to_point(a)
    pt_b = to_point(b)
    d = haversine_m(pt_a, pt_b) / EARTH_RADIUS_M
    if d < 1e-12:
        return {"lat": pt_a["lat"], "lng": pt_a["lng"]}
    if math.pi - d < 1e-9:
        # Antipodal: every direction is a shortest path, so go north over the pole.
        up = pt_a["lat"] + 180.0 * f
        if up <= 90.0:
            return {"lat": up, "lng": pt_a["lng"]}
        return {"lat": 180.0 - up, "lng": (pt_a["lng"] + 360.0) % 360.0 - 180.0}

    A = math.sin((1.0 - f) * d) / math.sin(d)
    B = math.sin(f * d) / math.sin(d)
    la1, lo1 = pt_a["lat"] * RAD, pt_a["lng"] * RAD
    la2, lo2 = pt_b["lat"] * RAD, pt_b["lng"] * RAD

    x = A * math.cos(la1) * math.cos(lo1) + B * math.cos(la2) * math.cos(lo2)
    y = A * math.cos(la1) * math.sin(lo1) + B * math.cos(la2) * math.sin(lo2)
    z = A * math.sin(la1) + B * math.sin(la2)

    return {
        "lat": math.atan2(z, math.hypot(x, y)) / RAD,
        "lng": math.atan2(y, x) / RAD,
    }


def destination(p: Any, bearing_deg: float, dist_m: float) -> Dict[str, float]:
    """Destination from start point given bearing (degrees) and distance (metres)."""
    pt = to_point(p)
    d = float(dist_m) / EARTH_RADIUS_M
    t = float(bearing_deg) * RAD
    la = pt["lat"] * RAD
    lo = pt["lng"] * RAD
    la2 = math.asin(
        math.sin(la) * math.cos(d) + math.cos(la) * math.sin(d) * math.cos(t)
    )
    lo2 = lo + math.atan2(
        math.sin(t) * math.sin(d) * math.cos(la),
        math.cos(d) - math.sin(la) * math.sin(la2),
    )
    return {
        "lat": la2 / RAD,
        "lng": ((lo2 / RAD + 540.0) % 360.0) - 180.0,
    }


def effective_radius(k: float = DEFAULT_REFRACTION_K, R: float = EARTH_RADIUS_M) -> float:
    """Effective Earth radius for refraction coefficient k: R / (1 - k)."""
    return R / (1.0 - k)


def horizon_distance_m(h: float, k: float = DEFAULT_REFRACTION_K) -> float:
    """Distance (m) to the sea-level horizon from height h (m), with refraction k."""
    re = effective_radius(k)
    hh = max(0.0, float(h))
    return math.sqrt(2.0 * re * hh + hh * hh)


def curvature_drop_m(d: float, k: float = DEFAULT_REFRACTION_K) -> float:
    """Apparent drop (m) of a point d metres away below the observer's tangent plane."""
    fd = float(d)
    return (fd * fd) / (2.0 * effective_radius(k))


# ------------------------------------------------------- tile cache & fetch ---

class TileCache:
    """In-memory LRU tile and point cache."""

    def __init__(self, max_memory_tiles: int = 64, max_points: int = 200_000):
        self.mem: Dict[str, Dict[str, Any]] = {}
        self.points: Dict[Tuple[float, float, int], float] = {}
        self.max_memory_tiles = max_memory_tiles
        self.max_points = max_points
        self.hits = 0
        self.misses = 0

    def get_tile(self, z: int, x: int, y: int) -> Optional[Dict[str, Any]]:
        key = f"{z}/{x}/{y}"
        if key in self.mem:
            self.hits += 1
            val = self.mem.pop(key)
            self.mem[key] = val
            return val
        self.misses += 1
        return None

    def put_tile(self, z: int, x: int, y: int, png_bytes: bytes) -> Dict[str, Any]:
        tile = decode_terrarium(png_bytes, max_pixels=MAX_TILE_PIXELS)
        key = f"{z}/{x}/{y}"
        if key in self.mem:
            del self.mem[key]
        self.mem[key] = tile
        while len(self.mem) > self.max_memory_tiles:
            oldest = next(iter(self.mem))
            del self.mem[oldest]
        return tile

    def get_point(self, lat: float, lng: float, zoom: int) -> Optional[float]:
        key = (round(lat, 6), round(lng, 6), zoom)
        return self.points.get(key)

    def put_point(self, lat: float, lng: float, zoom: int, m: float) -> None:
        key = (round(lat, 6), round(lng, 6), zoom)
        self.points[key] = float(m)
        while len(self.points) > self.max_points:
            del self.points[next(iter(self.points))]


_default_cache = TileCache()


def assert_allowed_url(u: str) -> str:
    """Only the AWS Terrain Tiles Terrarium bucket may be contacted."""
    parsed = urllib.parse.urlparse(u)
    if (
        parsed.scheme != "https"
        or parsed.hostname not in ALLOWED_HOSTS
        or not parsed.path.startswith(ALLOWED_PATH_PREFIX)
    ):
        raise ValueError(f"blocked upstream URL: {parsed.scheme}://{parsed.netloc}{parsed.path}")
    return u


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect would leave the allowlisted bucket, so it is treated as an HTTP error."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[no-untyped-def]
        return None


_opener = urllib.request.build_opener(_NoRedirect)


def fetch_tile(
    z: int,
    x: int,
    y: int,
    *,
    fetch: Optional[Callable[[str], bytes]] = None,
    cache: Optional[TileCache] = None,
    timeout: float = 15.0,
) -> Dict[str, Any]:
    """Fetch and decode one Terrarium tile with caching and URL safety checks."""
    if cache is None:
        cache = _default_cache

    hit = cache.get_tile(z, x, y)
    if hit is not None:
        return hit

    url = assert_allowed_url(tile_url(z, x, y, TERRARIUM_URL))
    if fetch is not None:
        png_data = fetch(url)
    else:
        req = urllib.request.Request(
            url,
            headers={"User-Agent": f"open-elevation-terrain/{VERSION}"},
        )
        with _opener.open(req, timeout=timeout) as resp:
            png_data = resp.read(MAX_TILE_BYTES + 1)

    if len(png_data) > MAX_TILE_BYTES:
        raise ValueError(f"Terrain tile {z}/{x}/{y}: response too large")

    return cache.put_tile(z, x, y, png_data)


def sample_tile(tile: Dict[str, Any], px: float, py: float) -> float:
    """Bilinear sample within a single Terrarium tile."""
    W = int(tile["width"])
    H = int(tile["height"])
    e: Sequence[float] = tile["elevations"]

    fx = max(0.0, min(W - 1.0, px - 0.5))
    fy = max(0.0, min(H - 1.0, py - 0.5))
    x0 = min(W - 2, int(math.floor(fx)))
    y0 = min(H - 2, int(math.floor(fy)))
    tx = fx - x0
    ty = fy - y0

    def g(i: int, j: int) -> float:
        return e[j * W + i]

    top = g(x0, y0) * (1.0 - tx) + g(x0 + 1, y0) * tx
    bottom = g(x0, y0 + 1) * (1.0 - tx) + g(x0 + 1, y0 + 1) * tx
    return top * (1.0 - ty) + bottom * ty


def _clamp_zoom(z: Any) -> int:
    """None means the default zoom; a number is cut to 0..MAX_ZOOM; anything else is an error."""
    if z is None:
        return DEFAULT_ZOOM
    try:
        n = math.nan if isinstance(z, bool) else float(z)
    except (ValueError, TypeError, OverflowError):
        n = math.nan
    if not math.isfinite(n):
        raise RangeError(f"zoom must be a number in 0..{MAX_ZOOM}")
    return max(0, min(MAX_ZOOM, int(n)))


def _bounded_zoom(points: Sequence[Dict[str, float]], zoom: Any) -> int:
    """Lower ``zoom`` until the path touches at most MAX_TILES_PER_PATH tiles."""
    z = _clamp_zoom(zoom)
    while z > 0:
        tiles = {(t["x"], t["y"]) for t in (tile_for(p["lat"], p["lng"], z) for p in points)}
        if len(tiles) <= MAX_TILES_PER_PATH:
            break
        z -= 1
    return z


def _count_of(v: Any, name: str, default: int, maximum: int) -> int:
    """A count: None means ``default``, a number is cut to 1..maximum, anything else is an error."""
    if v is None:
        return default
    try:
        n = math.nan if isinstance(v, bool) else float(v)
    except (ValueError, TypeError, OverflowError):
        n = math.nan
    if not math.isfinite(n):
        raise RangeError(f"{name} must be a number")
    return max(1, min(maximum, int(n)))


def _js_round(v: float) -> int:
    """Round half up, like JavaScript's Math.round (Python's round() rounds half to even)."""
    return int(math.floor(float(v) + 0.5))


def round1(v: float) -> float:
    return _js_round(float(v) * 10.0) / 10.0


def round2(v: float) -> float:
    return _js_round(float(v) * 100.0) / 100.0


# ------------------------------------------------------------ public API ---

def _grid_result(lat: float, lng: float, fallback: Optional[str] = None) -> Dict[str, Any]:
    """A sample of the bundled grid; ``fallback`` is the reason when live tiles were asked for."""
    grid = load_grid()
    res_deg = float(grid.get("resDeg", grid.get("res_deg", 1.0)))
    out: Dict[str, Any] = {
        "lat": lat,
        "lng": lng,
        "elevation_m": round1(grid_elevation(lat, lng, grid)),
        "source": "offline-grid" if fallback else "grid",
    }
    if fallback:
        out["fallback"] = True
        out["live_error"] = fallback
    out.update(zoom=None, resolution_m=_js_round(res_deg * 111320.0), attribution=ATTRIBUTION)
    return out


def _point_elevation(
    lat: float,
    lng: float,
    *,
    live: bool,
    z: int,
    fetch: Optional[Callable[[str], bytes]],
    cache: "TileCache",
) -> Dict[str, Any]:
    t = tile_for(lat, lng, z)
    tile = cache.get_tile(z, t["x"], t["y"])
    if not live and tile is None:
        return _grid_result(lat, lng)

    base = {"lat": lat, "lng": lng}
    tail = {"zoom": z, "resolution_m": round1(meters_per_pixel(lat, z)), "attribution": ATTRIBUTION}
    if not live:
        point_hit = cache.get_point(lat, lng, z)
        if point_hit is not None:
            return {**base, "elevation_m": round1(point_hit), "source": "cache", **tail}

    if tile is None:
        try:
            tile = fetch_tile(z, t["x"], t["y"], fetch=fetch, cache=cache)
        except Exception as ex:  # network, HTTP status, blocked URL, broken PNG
            return _grid_result(lat, lng, str(ex) or type(ex).__name__)

    m = sample_tile(tile, t["px"], t["py"])
    cache.put_point(lat, lng, z, m)
    return {
        **base,
        "elevation_m": round1(m),
        "source": "terrarium" if live else "cache",
        "tile": {"z": z, "x": t["x"], "y": t["y"]},
        **tail,
    }


def get_elevation(
    lat: float,
    lng: float,
    *,
    live: bool = False,
    zoom: Optional[int] = None,
    fetch: Optional[Callable[[str], bytes]] = None,
    cache: Optional[TileCache] = None,
) -> Dict[str, Any]:
    """Elevation (m above mean sea level; negative for bathymetry) at a point.

    Without ``live`` the bundled 1° grid answers, or a tile that is already in ``cache``.
    With ``live`` a failed download falls back to the grid and says so
    (``source == "offline-grid"``, ``fallback``, ``live_error``).
    """
    pt = valid_lat_lng(lat, lng)
    return _point_elevation(
        pt["lat"], pt["lng"], live=live is True, z=_clamp_zoom(zoom), fetch=fetch,
        cache=_default_cache if cache is None else cache,
    )


def _elevations(
    points: Sequence[Dict[str, float]],
    *,
    live: bool = False,
    zoom: Any = None,
    fetch: Optional[Callable[[str], bytes]] = None,
    cache: Optional[TileCache] = None,
) -> List[Dict[str, Any]]:
    """Elevations for the samples of one path.

    A path is never a mix of sources: it is read from tiles only when every sample has one,
    and from the bundled grid otherwise.
    """
    if cache is None:
        cache = _default_cache
    z = _clamp_zoom(zoom)
    if live:
        z = _bounded_zoom(points, z)
    else:
        for p in points:
            t = tile_for(p["lat"], p["lng"], z)
            if cache.get_tile(z, t["x"], t["y"]) is None:
                return [_grid_result(q["lat"], q["lng"]) for q in points]

    out: List[Dict[str, Any]] = []
    for p in points:
        e = _point_elevation(p["lat"], p["lng"], live=live, z=z, fetch=fetch, cache=cache)
        if e.get("fallback"):
            return [_grid_result(q["lat"], q["lng"], e["live_error"]) for q in points]
        out.append(e)
    return out


def _source_info(first: Dict[str, Any]) -> Dict[str, Any]:
    info: Dict[str, Any] = {"source": first["source"], "zoom": first.get("zoom")}
    if first.get("fallback"):
        info["fallback"] = True
        info["live_error"] = first["live_error"]
    info["attribution"] = ATTRIBUTION
    return info


def sample_polyline(points: Sequence[Any], samples: int = 32) -> Dict[str, Any]:
    """Evenly spaced samples (by distance) along a great-circle polyline."""
    pts = [to_point(p) for p in points]
    if len(pts) < 2:
        raise RangeError("at least two points are required")

    try:
        want = math.nan if isinstance(samples, bool) else float(samples)
    except (ValueError, TypeError, OverflowError):
        want = math.nan
    if math.isnan(want):
        raise RangeError("samples must be a number")
    n = int(max(2, min(1024, want)))
    seg = [0.0]
    for i in range(1, len(pts)):
        seg.append(seg[i - 1] + haversine_m(pts[i - 1], pts[i]))
    total = seg[-1]

    out = []
    for s in range(n):
        d = (total * s) / (n - 1)
        i = 1
        while i < len(pts) - 1 and seg[i] < d:
            i += 1
        length = seg[i] - seg[i - 1]
        f = min(1.0, max(0.0, (d - seg[i - 1]) / length)) if length > 0 else 0.0
        pt = interpolate_great_circle(pts[i - 1], pts[i], f)
        pt["distance_m"] = d
        out.append(pt)

    return {"samples": out, "total_m": total}


def elevation_profile(
    points: Sequence[Any],
    *,
    samples: int = 32,
    live: bool = False,
    zoom: Optional[int] = None,
    fetch: Optional[Callable[[str], bytes]] = None,
    cache: Optional[TileCache] = None,
) -> Dict[str, Any]:
    """Elevation profile along a polyline: distance, cumulative gain/loss, min/max, grade %."""
    if not isinstance(points, (list, tuple)):
        raise TypeError("points must be an array")

    poly = sample_polyline(points, samples)
    path = poly["samples"]
    total_m = poly["total_m"]
    els = _elevations(path, live=live is True, zoom=zoom, fetch=fetch, cache=cache)

    gain = 0.0
    loss = 0.0
    max_grade = 0.0
    rows = []

    for i, p in enumerate(path):
        e = els[i]["elevation_m"]
        grade_pct = 0.0
        if i > 0:
            dz = e - els[i - 1]["elevation_m"]
            dx = p["distance_m"] - path[i - 1]["distance_m"]
            if dz > 0:
                gain += dz
            else:
                loss -= dz
            grade_pct = (dz / dx) * 100.0 if dx > 0 else 0.0
            max_grade = max(max_grade, abs(grade_pct))
        rows.append({
            "lat": round(p["lat"], 6),
            "lng": round(p["lng"], 6),
            "distance_m": round1(p["distance_m"]),
            "elevation_m": e,
            "grade_pct": round2(grade_pct),
        })

    zs = [r["elevation_m"] for r in rows]
    return {
        "distance_m": round1(total_m),
        "distance_km": _js_round(total_m) / 1000.0,
        "gain_m": round1(gain),
        "loss_m": round1(loss),
        "min_m": min(zs),
        "max_m": max(zs),
        "start_m": zs[0],
        "end_m": zs[-1],
        "avg_grade_pct": round2(((zs[-1] - zs[0]) / total_m) * 100.0) if total_m > 0 else 0.0,
        "max_grade_pct": round2(max_grade),
        **_source_info(els[0]),
        "samples": rows,
    }


CARDINALS = [
    "N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE",
    "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"
]


def cardinal(deg: Optional[float]) -> Optional[str]:
    """Compass cardinal direction from bearing in degrees."""
    if deg is None:
        return None
    return CARDINALS[_js_round(float(deg) / 22.5) % 16]


def horn_slope(z: Sequence[float], spacing_m: float) -> Dict[str, Any]:
    """Horn (1981) 3x3 slope and aspect from a row-major 3x3 grid (north row first).

    Aspect is the compass bearing the slope faces (direction of steepest descent), None when flat.
    """
    a, b, c, d, _, f, g, h, i = z
    dzdx = ((c + 2.0 * f + i) - (a + 2.0 * d + g)) / (8.0 * float(spacing_m))
    dzdy = ((a + 2.0 * b + c) - (g + 2.0 * h + i)) / (8.0 * float(spacing_m))
    grad = math.hypot(dzdx, dzdy)
    slope_deg = math.atan(grad) / RAD
    aspect_deg = None if grad < 1e-9 else ((math.atan2(-dzdx, -dzdy) / RAD) + 360.0) % 360.0
    return {
        "slope_deg": slope_deg,
        "slope_pct": grad * 100.0,
        "aspect_deg": aspect_deg,
        "dzdx": dzdx,
        "dzdy": dzdy,
    }


def _is_grid(e: Dict[str, Any]) -> bool:
    return e["source"] in ("grid", "offline-grid")


def terrain_slope(
    lat: float,
    lng: float,
    *,
    live: bool = False,
    zoom: Optional[int] = None,
    spacing_m: Optional[float] = None,
    fetch: Optional[Callable[[str], bytes]] = None,
    cache: Optional[TileCache] = None,
) -> Dict[str, Any]:
    """Slope and aspect calculated via Horn's method at a given lat/lng."""
    pt = valid_lat_lng(lat, lng)
    flat, flng = pt["lat"], pt["lng"]
    if spacing_m is not None:
        spacing_m = _number(spacing_m, "spacing_m", 1.0, 200_000.0)
    if cache is None:
        cache = _default_cache
    live = live is True
    z = _clamp_zoom(zoom)
    probe = _point_elevation(flat, flng, live=live, z=z, fetch=fetch, cache=cache)
    on_grid = _is_grid(probe)
    fb = probe if probe.get("fallback") else None

    while True:
        # the kernel spans one grid cell or one tile pixel, unless the caller names a spacing
        if spacing_m is not None:
            s = spacing_m
        elif on_grid:
            grid = load_grid()
            s = float(grid.get("resDeg", grid.get("res_deg", 1.0))) * 111320.0
        else:
            s = max(10.0, meters_per_pixel(flat, z))

        d_lat = (s / EARTH_RADIUS_M) / RAD
        d_lng = d_lat / max(1e-6, math.cos(flat * RAD))
        pts = []
        for dy in (1, 0, -1):
            for dx in (-1, 0, 1):
                plat = max(-90.0, min(90.0, flat + dy * d_lat))
                plng = ((flng + dx * d_lng + 540.0) % 360.0) - 180.0
                pts.append({"lat": plat, "lng": plng})

        if on_grid:
            els = [_grid_result(p["lat"], p["lng"], fb["live_error"] if fb else None) for p in pts]
        else:
            els = _elevations(pts, live=live, zoom=z, fetch=fetch, cache=cache)
        if on_grid or not _is_grid(els[0]):
            break
        # a neighbour had no tile: use the grid for the whole kernel
        on_grid = True
        fb = els[0] if els[0].get("fallback") else None

    r = horn_slope([e["elevation_m"] for e in els], s)
    return {
        "lat": flat,
        "lng": flng,
        "elevation_m": els[4]["elevation_m"],
        "slope_deg": round2(r["slope_deg"]),
        "slope_pct": round2(r["slope_pct"]),
        "aspect_deg": round1(r["aspect_deg"]) if r["aspect_deg"] is not None else None,
        "aspect_cardinal": cardinal(r["aspect_deg"]),
        "spacing_m": round1(s),
        **_source_info(els[4]),
    }


def line_of_sight(
    observer: Any,
    target: Any,
    *,
    observer_height_m: float = 2.0,
    target_height_m: float = 2.0,
    refraction_k: float = DEFAULT_REFRACTION_K,
    samples: int = 48,
    elevations: Optional[Sequence[float]] = None,
    observer_elevation_m: Optional[float] = None,
    target_elevation_m: Optional[float] = None,
    sea_surface: bool = True,
    live: bool = False,
    zoom: Optional[int] = None,
    fetch: Optional[Callable[[str], bytes]] = None,
    cache: Optional[TileCache] = None,
) -> Dict[str, Any]:
    """Line of sight between two points over terrain, with Earth curvature and atmospheric refraction.

    Terrain at distance d along a path of length D is raised by d·(D − d) / (2·Re) relative to
    the straight chord between the two eye points (Re = R / (1 − k)).
    With sea_surface=True (default), negative ground (bathymetry) is treated as 0 m sea surface.
    ``elevations`` are your own ground elevations, evenly spaced from observer to target
    (2..1024 numbers); their count is the sample count.
    """
    o = to_point(observer)
    t = to_point(target)

    try:
        refraction_k = math.nan if isinstance(refraction_k, bool) else float(refraction_k)
    except (ValueError, TypeError, OverflowError):
        refraction_k = math.nan
    if not (0.0 <= refraction_k < 1.0):
        raise RangeError("refraction_k must be in [0, 1)")
    observer_height_m = _number(observer_height_m, "observer_height_m", 0.0, 100_000.0)
    target_height_m = _number(target_height_m, "target_height_m", 0.0, 100_000.0)

    given: Optional[List[float]] = None
    if elevations is not None:
        if isinstance(elevations, (str, bytes)) or not isinstance(elevations, (list, tuple)) \
                or not 2 <= len(elevations) <= 1024:
            raise RangeError("elevations must be an array of 2..1024 numbers")
        given = [_number(e, "elevations[]", -12_000.0, 100_000.0) for e in elevations]
        samples = len(given)
    else:
        # Too few samples would skip the terrain in between and report a clear view.
        try:
            want = math.nan if isinstance(samples, bool) else float(samples)
        except (ValueError, TypeError, OverflowError):
            want = math.nan
        if math.isnan(want):
            raise RangeError("samples must be a number")
        samples = max(MIN_LOS_SAMPLES, want)  # type: ignore[assignment]

    poly = sample_polyline([o, t], samples)
    path = poly["samples"]
    D = poly["total_m"]

    if given is not None:
        els: List[Dict[str, Any]] = [{"elevation_m": e, "source": "given", "zoom": None} for e in given]
    else:
        els = _elevations(path, live=live is True, zoom=zoom, fetch=fetch, cache=cache)

    ground = [
        (max(0.0, float(e["elevation_m"])) if sea_surface else float(e["elevation_m"]))
        for e in els
    ]
    if observer_elevation_m is not None:
        ground[0] = _number(observer_elevation_m, "observer_elevation_m", -12_000.0, 100_000.0)
    if target_elevation_m is not None:
        ground[-1] = _number(target_elevation_m, "target_elevation_m", -12_000.0, 100_000.0)

    re = effective_radius(refraction_k)
    eye_o = ground[0] + observer_height_m
    eye_t = ground[-1] + target_height_m

    max_obs = float("-inf")
    blocked_at: Optional[Dict[str, Any]] = None
    profile_rows = []

    for i, p in enumerate(path):
        d = p["distance_m"]
        bulge = (d * (D - d)) / (2.0 * re) if D > 0 else 0.0
        sight = eye_o + ((eye_t - eye_o) * d) / D if D > 0 else eye_o
        clearance = sight - (ground[i] + bulge)

        if 0 < i < len(path) - 1:
            if -clearance > max_obs:
                max_obs = -clearance
            if clearance < 0 and blocked_at is None:
                blocked_at = {
                    "distance_km": _js_round(d) / 1000.0,
                    "lat": round(p["lat"], 6),
                    "lng": round(p["lng"], 6),
                    "elevation_m": ground[i],
                }

        profile_rows.append({
            "distance_km": _js_round(d) / 1000.0,
            "lat": round(p["lat"], 6),
            "lng": round(p["lng"], 6),
            "elevation_m": round1(ground[i]),
            "curvature_m": round2(bulge),
            "sightline_m": round1(sight),
            "clearance_m": round1(clearance),
        })

    if max_obs == float("-inf"):
        max_obs = 0.0

    return {
        "visible": max_obs <= 0,
        "max_obstruction_m": round1(max_obs),
        "horizon_km": _js_round(horizon_distance_m(eye_o, refraction_k)) / 1000.0,
        "distance_km": _js_round(D) / 1000.0,
        "observer": {
            "lat": o["lat"],
            "lng": o["lng"],
            "ground_m": round1(ground[0]),
            "eye_m": round1(eye_o),
        },
        "target": {
            "lat": t["lat"],
            "lng": t["lng"],
            "ground_m": round1(ground[-1]),
            "eye_m": round1(eye_t),
        },
        "refraction_k": refraction_k,
        "effective_radius_m": _js_round(re),
        "total_curvature_drop_m": round1(curvature_drop_m(D, refraction_k)),
        "blocked_at": blocked_at,
        **_source_info(els[0]),
        "profile": profile_rows,
    }


# -------------------------------------------------------------- landmarks ---

def _format_landmark(l: Dict[str, Any]) -> Dict[str, Any]:
    out = {"id": l["id"], "name": l["name"]}
    if l.get("nameDe"):
        out["name_de"] = l["nameDe"]
    out.update(
        country=l["country"],
        kind=l["kind"],
        lat=l["lat"],
        lng=l["lng"],
        elevation_m=l.get("elevationM"),
        dem_elevation_m=l.get("demElevationM"),
        dem_zoom=l.get("demZoom"),
        grid_elevation_m=l.get("gridElevationM"),
    )
    return out


def list_landmarks(
    *,
    q: str = "",
    kind: Optional[str] = None,
    country: Optional[str] = None,
    limit: Optional[int] = None,
) -> List[Dict[str, Any]]:
    """Bundled landmarks filtered by text (id, name or German name), kind and ISO country code."""
    if kind not in (None, "") and kind not in LANDMARK_KINDS:
        raise RangeError(f"kind must be one of {', '.join(LANDMARK_KINDS)}")
    needle = str(q or "").lower()
    cc = str(country).upper() if country else ""
    out = []
    for l in load_seed()["landmarks"]:
        if kind and l["kind"] != kind:
            continue
        if cc and l["country"] != cc:
            continue
        if needle and needle not in l["id"] and needle not in l["name"].lower() \
                and needle not in l.get("nameDe", "").lower():
            continue
        out.append(_format_landmark(l))
    return out[: _count_of(limit, "limit", 200, 500)]


def get_landmark(id: str) -> Optional[Dict[str, Any]]:
    """Retrieve a landmark by its unique ID."""
    for l in load_seed()["landmarks"]:
        if l["id"] == id:
            return _format_landmark(l)
    return None


def nearest_landmarks(
    lat: float,
    lng: float,
    *,
    limit: Optional[int] = None,
) -> List[Dict[str, Any]]:
    """Find the nearest bundled landmarks to a given coordinate."""
    p = valid_lat_lng(lat, lng)
    annotated = []
    for l in load_seed()["landmarks"]:
        item = _format_landmark(l)
        item["distance_km"] = _js_round(haversine_m(p, l)) / 1000.0
        annotated.append(item)
    annotated.sort(key=lambda x: x["distance_km"])
    return annotated[: _count_of(limit, "limit", 5, 100)]


def list_sightline_routes() -> List[Dict[str, Any]]:
    """Bundled example sightlines: observer (1) and target (2), heights above ground, labels."""
    return [
        {
            "id": r["id"],
            "lat1": r["lat1"], "lon1": r["lon1"], "lat2": r["lat2"], "lon2": r["lon2"],
            "observer_height_m": r["obsH"], "target_height_m": r["tgtH"],
            "samples": r["samples"], "continent": r["continent"], "en": r["en"], "de": r["de"],
        }
        for r in load_seed().get("routes", [])
    ]
