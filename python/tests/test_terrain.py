"""Comprehensive test suite for shadojus-elevation-terrain.

Covers:
- PNG codec: filters 0-4 roundtrip, palette, 16-bit, CRC corruption detection.
- Terrarium codec: encode/decode roundtrip incl. negative and fractional metres.
- Offline DEM grid: Everest > 3000 m, Pacific < -3000 m.
- Node parity: hardcoded fixtures verified against Node reference implementation.
- Line of sight physics: flat sea horizon, ridge blocking, refraction k effect, sea surface option.
- Live path: mocked fetch callable, allowlist checks, tile cache.
- CLI: subprocess execution of all subcommands with and without --json.
"""

from __future__ import annotations

import json
import math
import os
import shutil
import struct
import subprocess
import sys
import unittest
import zlib
from pathlib import Path

# Prevent bytecode generation
sys.dont_write_bytecode = True

# Add package directory to sys.path
_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_PYTHON_DIR = _REPO_ROOT / "python"
if str(_PYTHON_DIR) not in sys.path:
    sys.path.insert(0, str(_PYTHON_DIR))

import shadojus_elevation_terrain as terrain  # noqa: E402
import shadojus_elevation_terrain.png as png  # noqa: E402


def tearDownModule():
    """Remove any __pycache__ directories created during testing."""
    for p in _PYTHON_DIR.rglob("__pycache__"):
        if p.is_dir():
            shutil.rmtree(p, ignore_errors=True)


class TestPNGCodec(unittest.TestCase):
    def test_crc32(self):
        self.assertEqual(png.crc32(b"123456789"), 3421780262)
        self.assertEqual(png.crc32(b""), 0)

    def test_filters_roundtrip(self):
        width, height = 8, 8
        channels = 3
        # Synthetic RGB pattern
        data = bytes(((x * 23 + y * 41) % 256) for y in range(height) for x in range(width * channels))

        for ft in [0, 1, 2, 3, 4, "auto", "cycle"]:
            with self.subTest(filter=ft):
                encoded = png.encode_png(width, height, channels, data, filter=ft)
                decoded = png.decode_png(encoded)
                self.assertEqual(decoded["width"], width)
                self.assertEqual(decoded["height"], height)
                self.assertEqual(decoded["channels"], channels)
                self.assertEqual(decoded["data"], data)

    def test_palette_png(self):
        palette = bytes(i % 256 for i in range(768))
        indices = bytes(y * 4 + x for y in range(4) for x in range(4))
        raw = b"".join(b"\x00" + indices[y * 4 : (y + 1) * 4] for y in range(4))

        ihdr = struct.pack(">IIBBBBB", 4, 4, 8, 3, 0, 0, 0)
        png_bytes = (
            png.PNG_SIGNATURE
            + png._chunk("IHDR", ihdr)
            + png._chunk("PLTE", palette)
            + png._chunk("IDAT", zlib.compress(raw))
            + png._chunk("IEND", b"")
        )

        dec = png.decode_png(png_bytes)
        self.assertEqual(dec["channels"], 3)
        self.assertEqual(len(dec["data"]), 16 * 3)
        for i in range(16):
            p = indices[i]
            expected_rgb = palette[p * 3 : p * 3 + 3]
            actual_rgb = dec["data"][i * 3 : i * 3 + 3]
            self.assertEqual(actual_rgb, expected_rgb)

    def test_palette_png_with_trns(self):
        palette = bytes(i % 256 for i in range(768))
        trns = bytes([128, 255, 0, 64])
        indices = bytes([0, 1, 2, 3])
        raw = b"\x00" + indices

        ihdr = struct.pack(">IIBBBBB", 4, 1, 8, 3, 0, 0, 0)
        png_bytes = (
            png.PNG_SIGNATURE
            + png._chunk("IHDR", ihdr)
            + png._chunk("PLTE", palette)
            + png._chunk("tRNS", trns)
            + png._chunk("IDAT", zlib.compress(raw))
            + png._chunk("IEND", b"")
        )

        dec = png.decode_png(png_bytes)
        self.assertEqual(dec["channels"], 4)
        self.assertEqual(dec["data"][3], 128)
        self.assertEqual(dec["data"][7], 255)
        self.assertEqual(dec["data"][11], 0)
        self.assertEqual(dec["data"][15], 64)

    def test_16bit_png(self):
        # 2x2 grayscale (color_type 0, 1 channel), 16-bit
        raw16 = bytearray()
        values = [1000, 25000, 50000, 65535]
        for y in range(2):
            raw16.append(0)  # filter 0
            for x in range(2):
                v = values[y * 2 + x]
                raw16.extend(struct.pack(">H", v))

        ihdr = struct.pack(">IIBBBBB", 2, 2, 16, 0, 0, 0, 0)
        png_bytes = (
            png.PNG_SIGNATURE
            + png._chunk("IHDR", ihdr)
            + png._chunk("IDAT", zlib.compress(bytes(raw16)))
            + png._chunk("IEND", b"")
        )

        dec = png.decode_png(png_bytes)
        self.assertEqual(dec["bit_depth"], 16)
        self.assertEqual(dec["channels"], 1)
        # Should be reduced to 8-bit (high byte)
        for i in range(4):
            self.assertEqual(dec["data"][i], values[i] >> 8)

    def test_crc_corruption_error(self):
        encoded = png.encode_png(2, 2, 3, b"\x00" * 12)
        corrupted = bytearray(encoded)
        corrupted[-6] ^= 0xFF
        with self.assertRaises(ValueError) as ctx:
            png.decode_png(corrupted, check_crc=True)
        self.assertIn("CRC mismatch", str(ctx.exception))

    def test_bad_signature(self):
        with self.assertRaises(ValueError) as ctx:
            png.decode_png(b"NOTAPNG!")
        self.assertIn("bad signature", str(ctx.exception))


class TestTerrariumCodec(unittest.TestCase):
    def test_terrarium_meters_roundtrip(self):
        test_values = [-32768.0, -1000.5, 0.0, 1.25, 3602.1, 8848.86, 32767.996]
        for val in test_values:
            r, g, b = png.meters_to_terrarium(val)
            restored = png.terrarium_to_meters(r, g, b)
            self.assertAlmostEqual(val, restored, delta=0.005)

    def test_encode_decode_terrarium_image(self):
        width, height = 4, 4
        elevations = [
            -32768.0, -100.0, 0.0, 10.5,
            250.25, 500.0, 1200.75, 2500.0,
            3602.1, 4807.0, 6000.0, 7500.5,
            8848.86, 12000.0, 20000.0, 32767.996,
        ]
        encoded = png.encode_terrarium(width, height, elevations)
        decoded = png.decode_terrarium(encoded)
        self.assertEqual(decoded["width"], width)
        self.assertEqual(decoded["height"], height)
        self.assertEqual(len(decoded["elevations"]), len(elevations))
        for orig, dec in zip(elevations, decoded["elevations"]):
            self.assertAlmostEqual(orig, dec, delta=0.01)

    def test_slippy_map_math(self):
        pt = png.lnglat_to_pixel(27.9881, 86.9250, 12)
        self.assertAlmostEqual(pt["x"], 777475.413, delta=0.1)
        self.assertAlmostEqual(pt["y"], 439316.786, delta=0.1)

        t = png.tile_for(27.9881, 86.9250, 12)
        self.assertEqual(t["z"], 12)
        self.assertEqual(t["x"], 3037)
        self.assertEqual(t["y"], 1716)
        self.assertAlmostEqual(t["px"], 3.413, delta=0.01)
        self.assertAlmostEqual(t["py"], 20.786, delta=0.01)

        mpp = png.meters_per_pixel(27.9881, 12)
        self.assertAlmostEqual(mpp, 33.74867, delta=0.01)

        url = png.tile_url(12, 3037, 1716)
        self.assertEqual(
            url,
            "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/12/3037/1716.png",
        )


class TestGridDEM(unittest.TestCase):
    def test_load_seed_and_sources(self):
        seed = terrain.load_seed()
        self.assertIn("grid", seed)
        self.assertIn("landmarks", seed)
        self.assertEqual(seed["grid"]["width"], 360)
        self.assertEqual(seed["grid"]["height"], 180)

        sources = terrain.load_sources()
        self.assertIn("sources", sources)

    def test_load_dem_grid(self):
        grid = terrain.load_grid()
        self.assertEqual(grid["width"], 360)
        self.assertEqual(grid["height"], 180)
        self.assertEqual(len(grid["elevations"]), 360 * 180)

    def test_everest_and_pacific_elevations(self):
        # Everest: lat ~27.9881, lng ~86.9250
        everest = terrain.get_elevation(27.9881, 86.9250)
        self.assertGreater(everest["elevation_m"], 3000.0)
        self.assertEqual(everest["source"], "grid")

        # Mid-Pacific: lat 0, lng -160
        pacific = terrain.get_elevation(0, -160)
        self.assertLess(pacific["elevation_m"], -3000.0)
        self.assertEqual(pacific["source"], "grid")


class TestNodeParity(unittest.TestCase):
    """Hardcoded fixtures verified against reference Node implementation (src/index.mjs)."""

    def test_get_elevation_parity(self):
        everest = terrain.get_elevation(27.9881, 86.9250)
        self.assertEqual(everest["elevation_m"], 3602.1)
        self.assertEqual(everest["source"], "grid")
        self.assertEqual(everest["zoom"], None)
        self.assertEqual(everest["resolution_m"], 111320)
        self.assertEqual(everest["attribution"], terrain.ATTRIBUTION)

        pacific = terrain.get_elevation(0, -160)
        self.assertEqual(pacific["elevation_m"], -5198.2)

    def test_elevation_profile_parity(self):
        prof = terrain.elevation_profile([(27.9881, 86.9250), (28.0, 87.0)], samples=5)
        self.assertEqual(prof["distance_m"], 7481.8)
        self.assertEqual(prof["distance_km"], 7.482)
        self.assertEqual(prof["gain_m"], 15.4)
        self.assertEqual(prof["loss_m"], 0.0)
        self.assertEqual(prof["min_m"], 3602.1)
        self.assertEqual(prof["max_m"], 3617.5)
        self.assertEqual(prof["start_m"], 3602.1)
        self.assertEqual(prof["end_m"], 3617.5)
        self.assertEqual(prof["avg_grade_pct"], 0.21)
        self.assertEqual(prof["max_grade_pct"], 0.21)
        self.assertEqual(len(prof["samples"]), 5)

        first = prof["samples"][0]
        self.assertEqual(first["elevation_m"], 3602.1)
        self.assertEqual(first["distance_m"], 0.0)
        last = prof["samples"][-1]
        self.assertEqual(last["elevation_m"], 3617.5)
        self.assertEqual(last["distance_m"], 7481.8)

    def test_terrain_slope_parity(self):
        slp = terrain.terrain_slope(27.9881, 86.9250)
        self.assertEqual(slp["elevation_m"], 3602.1)
        self.assertEqual(slp["slope_deg"], 0.94)
        self.assertEqual(slp["slope_pct"], 1.64)
        self.assertEqual(slp["aspect_deg"], 179.5)
        self.assertEqual(slp["aspect_cardinal"], "S")
        self.assertEqual(slp["spacing_m"], 111320.0)

    def test_line_of_sight_parity(self):
        los = terrain.line_of_sight(
            (27.9881, 86.9250),
            (28.0, 87.0),
            samples=5,
            elevations=[3600, 3700, 3500, 3800, 3900],
        )
        self.assertEqual(los["visible"], False)
        self.assertEqual(los["max_obstruction_m"], 23.7)
        self.assertEqual(los["horizon_km"], 229.712)
        self.assertEqual(los["distance_km"], 7.482)
        self.assertEqual(los["effective_radius_m"], 7322989)
        self.assertEqual(los["total_curvature_drop_m"], 3.8)
        self.assertIsNotNone(los["blocked_at"])
        self.assertEqual(los["blocked_at"]["distance_km"], 1.87)
        self.assertEqual(los["blocked_at"]["elevation_m"], 3700.0)

    def test_nearest_landmarks_parity(self):
        near = terrain.nearest_landmarks(27.9881, 86.9250, limit=2)
        self.assertEqual(len(near), 2)
        self.assertEqual(near[0]["id"], "everest")
        self.assertEqual(near[0]["distance_km"], 0.0)
        self.assertEqual(near[1]["id"], "lhotse")
        self.assertEqual(near[1]["distance_km"], 3.047)


class TestLOSPhysics(unittest.TestCase):
    def test_sea_short_visible(self):
        # 5.5 km over flat sea, observer & target eye height 2m
        # Horizon from 2m is ~5.4 km each, so combined horizon is ~10.8 km
        los = terrain.line_of_sight(
            [0, 0], [0, 0.05],
            observer_height_m=2, target_height_m=2,
            elevations=[0.0] * 10,
            samples=10,
        )
        self.assertTrue(los["visible"])
        self.assertLessEqual(los["max_obstruction_m"], 0.0)

    def test_sea_long_blocked(self):
        # 22 km over flat sea (exceeds combined horizon of ~10.8 km)
        los = terrain.line_of_sight(
            [0, 0], [0, 0.2],
            observer_height_m=2, target_height_m=2,
            elevations=[0.0] * 10,
            samples=10,
        )
        self.assertFalse(los["visible"])
        self.assertGreater(los["max_obstruction_m"], 0.0)
        self.assertAlmostEqual(los["max_obstruction_m"], 6.4, delta=0.2)

    def test_ridge_blocking(self):
        # Ridge in the middle blocks line of sight
        los = terrain.line_of_sight(
            [0, 0], [0, 0.02],
            elevations=[100, 100, 500, 100, 100],
            samples=5,
        )
        self.assertFalse(los["visible"])
        self.assertIsNotNone(los["blocked_at"])
        self.assertEqual(los["blocked_at"]["elevation_m"], 500.0)

    def test_refraction_k_effect(self):
        # Higher k -> larger effective radius -> smaller obstruction
        los_k0 = terrain.line_of_sight([0, 0], [0, 0.1], elevations=[0.0] * 10, samples=10, refraction_k=0.0)
        los_k25 = terrain.line_of_sight([0, 0], [0, 0.1], elevations=[0.0] * 10, samples=10, refraction_k=0.25)

        self.assertEqual(los_k0["effective_radius_m"], 6371000)
        self.assertEqual(los_k25["effective_radius_m"], 8494667)
        self.assertGreater(los_k0["max_obstruction_m"], los_k25["max_obstruction_m"])

    def test_sea_surface_option(self):
        # With sea_surface=True (default), negative bathymetry is clamped to 0m (water surface)
        los_sea = terrain.line_of_sight(
            [0, 0], [0, 0.05],
            elevations=[-100.0] * 10,
            samples=10,
            sea_surface=True,
        )
        self.assertEqual(los_sea["observer"]["ground_m"], 0.0)
        self.assertEqual(los_sea["profile"][0]["elevation_m"], 0.0)

        # With sea_surface=False, raw negative elevations are retained
        los_raw = terrain.line_of_sight(
            [0, 0], [0, 0.05],
            elevations=[-100.0] * 10,
            samples=10,
            sea_surface=False,
        )
        self.assertEqual(los_raw["observer"]["ground_m"], -100.0)
        self.assertEqual(los_raw["profile"][0]["elevation_m"], -100.0)


class TestLiveMockFetch(unittest.TestCase):
    def test_live_fetch_mocked(self):
        tile_bytes = png.encode_terrarium(256, 256, [1500.25] * (256 * 256))
        called_urls = []

        def mock_fetch(url: str) -> bytes:
            called_urls.append(url)
            return tile_bytes

        cache = terrain.TileCache()
        res = terrain.get_elevation(
            27.9881, 86.9250,
            live=True,
            zoom=12,
            fetch=mock_fetch,
            cache=cache,
        )

        self.assertEqual(len(called_urls), 1)
        self.assertIn("s3.amazonaws.com/elevation-tiles-prod/terrarium/12/3037/1716.png", called_urls[0])
        self.assertEqual(res["source"], "terrarium")
        self.assertAlmostEqual(res["elevation_m"], 1500.2, delta=0.2)
        self.assertEqual(res["tile"], {"z": 12, "x": 3037, "y": 1716})

        # Second call with live=False should hit cache
        res2 = terrain.get_elevation(27.9881, 86.9250, live=False, zoom=12, cache=cache)
        self.assertEqual(res2["source"], "cache")
        self.assertAlmostEqual(res2["elevation_m"], 1500.2, delta=0.2)

    def test_url_allowlist(self):
        with self.assertRaises(ValueError):
            terrain.assert_allowed_url("http://s3.amazonaws.com/elevation-tiles-prod/terrarium/1/1/1.png")
        with self.assertRaises(ValueError):
            terrain.assert_allowed_url("https://malicious.com/elevation-tiles-prod/terrarium/1/1/1.png")
        with self.assertRaises(ValueError):
            terrain.assert_allowed_url("https://s3.amazonaws.com/other-path/1/1/1.png")


class TestSameRulesAsNode(unittest.TestCase):
    def test_failed_live_lookup_falls_back_to_the_grid(self):
        def broken(url: str) -> bytes:
            raise OSError("HTTP 503")

        r = terrain.get_elevation(27.9881, 86.9250, live=True, fetch=broken, cache=terrain.TileCache())
        self.assertEqual((r["source"], r["fallback"], r["zoom"]), ("offline-grid", True, None))
        self.assertIn("503", r["live_error"])
        self.assertEqual(r["elevation_m"], terrain.get_elevation(27.9881, 86.9250)["elevation_m"])

    def test_a_path_is_never_a_mix_of_tile_and_grid_samples(self):
        tile = png.encode_terrarium(8, 8, [1234.0] * 64)
        calls = []

        def flaky(url: str) -> bytes:
            calls.append(url)
            if len(calls) == 2:
                raise OSError("HTTP 500")
            return tile

        a, b = (46.0, 7.0), (46.0, 7.5)
        live = terrain.elevation_profile([a, b], samples=12, live=True, fetch=flaky, cache=terrain.TileCache())
        grid = terrain.elevation_profile([a, b], samples=12)
        self.assertEqual(live["source"], "offline-grid")
        self.assertTrue(live["fallback"])
        self.assertEqual([s["elevation_m"] for s in live["samples"]], [s["elevation_m"] for s in grid["samples"]])

        # offline: tiles in the cache are used only when they cover every sample
        cache = terrain.TileCache()
        terrain.get_elevation(46.0, 7.0, live=True, fetch=lambda u: tile, cache=cache)
        part = terrain.elevation_profile([a, b], samples=12, cache=cache)
        self.assertEqual((part["source"], part["zoom"]), ("grid", None))
        ok = terrain.line_of_sight(a, b, live=True, fetch=lambda u: tile, cache=terrain.TileCache())
        self.assertEqual((ok["source"], ok["zoom"]), ("terrarium", 12))
        self.assertEqual({s["elevation_m"] for s in ok["profile"]}, {1234.0})

    def test_input_is_checked_not_guessed(self):
        a, b = (46, 7), (46.5, 7.5)
        for kw in ({"zoom": "abc"}, {"zoom": True}, {"zoom": float("nan")}):
            with self.assertRaises(ValueError):
                terrain.get_elevation(1, 2, **kw)
        self.assertEqual(terrain.get_elevation(1, 2, zoom=99)["source"], "grid")
        for kw in ({"elevations": [1, 2, "x"]}, {"elevations": [1]}, {"elevations": "12"},
                   {"elevations": [1, float("nan")]}, {"refraction_k": "abc"}, {"refraction_k": 1},
                   {"observer_elevation_m": float("inf")}):
            with self.assertRaises(ValueError):
                terrain.line_of_sight(a, b, **kw)
        r = terrain.line_of_sight(a, b, elevations=[100, 0, 5000, 0, 100])
        self.assertEqual((len(r["profile"]), r["source"], r["zoom"], r["visible"]), (5, "given", None, False))
        with self.assertRaises(ValueError):
            terrain.list_landmarks(kind="mountain")
        with self.assertRaises(ValueError):
            terrain.list_landmarks(limit="many")
        self.assertEqual(len(terrain.list_landmarks(limit=0)), 1)

    def test_rounding_is_half_up_like_javascript(self):
        self.assertEqual(terrain.terrain.round1(0.25), 0.3)
        self.assertEqual(terrain.terrain.round1(-0.25), -0.2)
        self.assertEqual(terrain.terrain.round2(1.005), 1.0)  # 1.005 is 1.00499… in binary
        self.assertEqual(terrain.cardinal(11.25), "NNE")

    def test_landmarks_and_routes_match_the_bundle(self):
        seed = terrain.load_seed()
        self.assertEqual(len(terrain.list_landmarks(limit=500)), min(500, len(seed["landmarks"])))
        self.assertEqual(sorted({l["kind"] for l in seed["landmarks"]} - set(terrain.LANDMARK_KINDS)), [])
        self.assertTrue(all(l["kind"] == "pass" for l in terrain.list_landmarks(kind="pass")))
        self.assertGreater(len(terrain.list_landmarks(kind="pass")), 5)
        de = next(l for l in seed["landmarks"] if l.get("nameDe"))
        self.assertIn(de["id"], [l["id"] for l in terrain.list_landmarks(q=de["nameDe"])])
        routes = terrain.list_sightline_routes()
        self.assertEqual(len(routes), len(seed["routes"]))
        r = routes[0]
        los = terrain.line_of_sight((r["lat1"], r["lon1"]), (r["lat2"], r["lon2"]),
                                    observer_height_m=r["observer_height_m"],
                                    target_height_m=r["target_height_m"], samples=r["samples"])
        self.assertIn("visible", los)

    def test_version_matches_the_node_package(self):
        with open(_REPO_ROOT / "package.json", encoding="utf-8") as f:
            self.assertEqual(terrain.VERSION, json.load(f)["version"])
        self.assertEqual(terrain.__version__, terrain.VERSION)


class TestLimits(unittest.TestCase):
    def test_png_never_inflates_past_header_size(self):
        small = png.encode_terrarium(4, 4, [0.0] * 16)
        i = small.index(b"IDAT") - 4
        (length,) = struct.unpack(">I", small[i:i + 4])
        typed = b"IDAT" + zlib.compress(bytes(8 * 1024 * 1024))
        chunk = struct.pack(">I", len(typed) - 4) + typed + struct.pack(">I", zlib.crc32(typed))
        with self.assertRaises(ValueError):
            png.decode_png(small[:i] + chunk + small[i + 12 + length:])
        with self.assertRaises(ValueError):
            png.decode_png(small, max_pixels=15)

    def test_long_live_path_stays_within_tile_limit(self):
        tile = png.encode_terrarium(8, 8, [10.0] * 64)
        urls = []

        def fetch(url: str) -> bytes:
            urls.append(url)
            return tile

        terrain.line_of_sight((0, -170), (10, 170), samples=512, live=True, zoom=12,
                              fetch=fetch, cache=terrain.TileCache())
        self.assertGreater(len(urls), 0)
        self.assertLessEqual(len(urls), terrain.terrain.MAX_TILES_PER_PATH)

    def test_redirects_are_refused_and_points_bounded(self):
        self.assertIsNone(terrain.terrain._NoRedirect().redirect_request(
            None, None, 302, "Found", {}, "https://example.com/"))
        cache = terrain.TileCache(max_points=10)
        for i in range(50):
            cache.put_point(i, 0, 12, i)
        self.assertEqual(len(cache.points), 10)


class TestCLI(unittest.TestCase):
    def _run_cli(self, *args: str) -> subprocess.CompletedProcess:
        env = dict(os.environ)
        current_pythonpath = env.get("PYTHONPATH", "")
        env["PYTHONPATH"] = (
            f"{_PYTHON_DIR}{os.pathsep}{current_pythonpath}"
            if current_pythonpath
            else str(_PYTHON_DIR)
        )
        cmd = [sys.executable, "-B", "-m", "shadojus_elevation_terrain"] + list(args)
        return subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            cwd=str(_REPO_ROOT),
            env=env,
        )

    def test_cli_elevation(self):
        res = self._run_cli("elevation", "27.9881", "86.9250", "--json")
        self.assertEqual(res.returncode, 0, res.stderr)
        data = json.loads(res.stdout)
        self.assertEqual(data["elevation_m"], 3602.1)
        self.assertEqual(data["source"], "grid")

    def test_cli_profile(self):
        res = self._run_cli("profile", "27.9881", "86.9250", "28.0", "87.0", "--samples", "5", "--json")
        self.assertEqual(res.returncode, 0, res.stderr)
        data = json.loads(res.stdout)
        self.assertEqual(data["distance_km"], 7.482)
        self.assertEqual(len(data["samples"]), 5)

    def test_cli_slope(self):
        res = self._run_cli("slope", "27.9881", "86.9250", "--json")
        self.assertEqual(res.returncode, 0, res.stderr)
        data = json.loads(res.stdout)
        self.assertEqual(data["slope_deg"], 0.94)
        self.assertEqual(data["aspect_cardinal"], "S")

    def test_malformed_numbers_are_errors(self):
        for bad in (None, "", "abc", True, [], {}, float("nan"), float("inf")):
            with self.assertRaises(ValueError):
                terrain.get_elevation(bad, 2)
        a, b = (46, 7), (46.5, 7.5)
        for kw in ({"observer_height_m": -1}, {"target_height_m": float("nan")}, {"samples": "abc"}):
            with self.assertRaises(ValueError):
                terrain.line_of_sight(a, b, **kw)
        with self.assertRaises(ValueError):
            terrain.terrain_slope(1, 2, spacing_m=0)

    def test_los_minimum_samples_poles_and_antipodes(self):
        r = terrain.line_of_sight((46, 7), (46, 11), samples=2)
        self.assertEqual(len(r["profile"]), 16)
        self.assertFalse(r["visible"])
        self.assertTrue(math.isfinite(terrain.terrain_slope(90, 0)["slope_deg"]))
        p = terrain.elevation_profile([(45, 10), (-45, -170)], samples=5)
        self.assertEqual([(s["lat"], s["lng"]) for s in p["samples"]], [(45, 10), (90, 10), (45, -170), (0, -170), (-45, -170)])

    def test_cli_los(self):
        res = self._run_cli("los", "27.9881", "86.9250", "28.0", "87.0", "--json")
        self.assertEqual(res.returncode, 0, res.stderr)
        data = json.loads(res.stdout)
        self.assertIn("visible", data)
        self.assertIn("distance_km", data)

    def test_cli_landmarks_id(self):
        res = self._run_cli("landmarks", "--id", "everest", "--json")
        self.assertEqual(res.returncode, 0, res.stderr)
        data = json.loads(res.stdout)
        self.assertEqual(data["id"], "everest")
        self.assertEqual(data["name"], "Mount Everest")

    def test_cli_landmarks_near(self):
        res = self._run_cli("landmarks", "--near", "27.9881", "86.9250", "--limit", "2", "--json")
        self.assertEqual(res.returncode, 0, res.stderr)
        data = json.loads(res.stdout)
        self.assertEqual(len(data), 2)
        self.assertEqual(data[0]["id"], "everest")

    def test_cli_routes_and_bad_input(self):
        res = self._run_cli("routes", "--json")
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(len(json.loads(res.stdout)), len(terrain.list_sightline_routes()))
        self.assertEqual(self._run_cli("elevation", "91", "0").returncode, 2)
        self.assertEqual(self._run_cli("landmarks", "--kind", "mountain").returncode, 2)
        self.assertEqual(self._run_cli("landmarks", "--id", "no-such-place").returncode, 1)
        self.assertEqual(self._run_cli("--version").stdout.strip(), terrain.VERSION)

    def test_cli_human_output(self):
        res = self._run_cli("elevation", "27.9881", "86.9250")
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("Elevation:", res.stdout)
        self.assertIn("3602.1 m", res.stdout)

    def test_cli_southern_hemisphere_comma_coords(self):
        res_el = self._run_cli("elevation", "-32.6531,-70.0109", "--json")
        self.assertEqual(res_el.returncode, 0, res_el.stderr)
        self.assertEqual(json.loads(res_el.stdout)["lat"], -32.6531)

        res_los = self._run_cli("los", "-32.6531,-70.0109", "-33.0472,-71.6127", "--obs-height", "2", "--target-height", "20", "--json")
        self.assertEqual(res_los.returncode, 0, res_los.stderr)
        self.assertIn("visible", json.loads(res_los.stdout))

        res_near = self._run_cli("landmarks", "--near", "-33.8592,151.2047", "--limit", "1", "--json")
        self.assertEqual(res_near.returncode, 0, res_near.stderr)
        self.assertEqual(json.loads(res_near.stdout)[0]["id"], "sydney")


if __name__ == "__main__":
    unittest.main()
