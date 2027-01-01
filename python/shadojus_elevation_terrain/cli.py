"""Command-line interface for shadojus-elevation-terrain."""

from __future__ import annotations

import argparse
import json
import re
import sys
from typing import List, Optional, Tuple

from .terrain import (
    DEFAULT_REFRACTION_K,
    DEFAULT_ZOOM,
    LANDMARK_KINDS,
    VERSION,
    elevation_profile,
    get_elevation,
    get_landmark,
    line_of_sight,
    list_landmarks,
    list_sightline_routes,
    nearest_landmarks,
    terrain_slope,
)


def _parse_points(tokens: List[str]) -> List[Tuple[float, float]]:
    pts: List[Tuple[float, float]] = []
    i = 0
    while i < len(tokens):
        t = str(tokens[i]).strip()
        if not t:
            i += 1
            continue
        if "," in t:
            lat_s, lng_s = t.split(",", 1)
            pts.append((float(lat_s), float(lng_s)))
            i += 1
        elif i + 1 < len(tokens) and "," not in str(tokens[i + 1]):
            pts.append((float(t), float(str(tokens[i + 1]).strip())))
            i += 2
        else:
            raise ValueError(f'expected "<lat>,<lng>" or "<lat> <lng>", got "{tokens[i]}"')
    return pts


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="shadojus-elevation",
        description="Zero-dependency global elevation, profiles, slope, and line of sight.",
    )
    parser.add_argument("--version", action="version", version=VERSION)
    subparsers = parser.add_subparsers(dest="command", help="Sub-command to run")

    # elevation
    p_elev = subparsers.add_parser("elevation", help="Get elevation at a coordinate")
    p_elev.add_argument("coords", nargs="+", help="<lat> <lng> or <lat>,<lng>")
    p_elev.add_argument("--live", action="store_true", help="Read live AWS Terrain Tiles (falls back to the offline grid)")
    p_elev.add_argument("--zoom", type=int, default=None, help=f"Tile zoom 0..15 (default {DEFAULT_ZOOM})")
    p_elev.add_argument("--json", action="store_true", help="Output JSON")

    # profile
    p_prof = subparsers.add_parser("profile", help="Elevation profile along a polyline")
    p_prof.add_argument(
        "coords",
        nargs="+",
        help="Coordinates as lat1 lng1 lat2 lng2 or lat1,lng1 lat2,lng2",
    )
    p_prof.add_argument("--samples", type=int, default=32, help="Number of samples (default 32)")
    p_prof.add_argument("--live", action="store_true", help="Read live AWS Terrain Tiles (falls back to the offline grid)")
    p_prof.add_argument("--zoom", type=int, default=None, help=f"Tile zoom 0..15 (default {DEFAULT_ZOOM})")
    p_prof.add_argument("--json", action="store_true", help="Output JSON")

    # slope
    p_slope = subparsers.add_parser("slope", help="Horn slope and aspect at a coordinate")
    p_slope.add_argument("coords", nargs="+", help="<lat> <lng> or <lat>,<lng>")
    p_slope.add_argument("--spacing", "--spacing-m", dest="spacing_m", type=float, default=None, help="Sample spacing in metres")
    p_slope.add_argument("--live", action="store_true", help="Read live AWS Terrain Tiles (falls back to the offline grid)")
    p_slope.add_argument("--zoom", type=int, default=None, help=f"Tile zoom 0..15 (default {DEFAULT_ZOOM})")
    p_slope.add_argument("--json", action="store_true", help="Output JSON")

    # los
    p_los = subparsers.add_parser("los", help="Line of sight between observer and target")
    p_los.add_argument("coords", nargs="+", help="Observer and target as <lat1> <lng1> <lat2> <lng2> or <lat1>,<lng1> <lat2>,<lng2>")
    p_los.add_argument("--obs-height", "--observer-height", dest="obs_height", type=float, default=2.0, help="Observer height in metres (default 2.0)")
    p_los.add_argument("--target-height", type=float, default=2.0, help="Target height in metres (default 2.0)")
    p_los.add_argument("--refraction-k", "--k", dest="refraction_k", type=float, default=DEFAULT_REFRACTION_K, help="Refraction coefficient k (default 0.13)")
    p_los.add_argument("--samples", type=int, default=48, help="Sample count (default 48)")
    p_los.add_argument("--no-sea-surface", action="store_true", help="Do not clamp negative elevation to sea surface (0m)")
    p_los.add_argument("--live", action="store_true", help="Read live AWS Terrain Tiles (falls back to the offline grid)")
    p_los.add_argument("--zoom", type=int, default=None, help=f"Tile zoom 0..15 (default {DEFAULT_ZOOM})")
    p_los.add_argument("--json", action="store_true", help="Output JSON")

    # landmarks
    p_land = subparsers.add_parser("landmarks", help="Search or query bundled landmarks")
    p_land.add_argument("-q", "--query", default="", help="Search query string")
    p_land.add_argument("--kind", default=None, choices=LANDMARK_KINDS, help="Landmark kind")
    p_land.add_argument("--country", default=None, help="Country code (e.g. NP, US)")
    p_land.add_argument("--near", nargs="+", metavar="COORD", help="Find landmarks nearest to lat lng or lat,lng")
    p_land.add_argument("--id", default=None, help="Get landmark by ID")
    p_land.add_argument("--limit", type=int, default=20, help="Max results (default 20)")
    p_land.add_argument("--json", action="store_true", help="Output JSON")

    # routes
    p_routes = subparsers.add_parser("routes", help="Example sightlines to try with los")
    p_routes.add_argument("--json", action="store_true", help="Output JSON")

    return parser


def _dump(res: object) -> None:
    print(json.dumps(res, indent=2, ensure_ascii=False))


def _source(res: dict) -> str:
    """'terrarium, zoom 12' or 'offline-grid (live tiles unavailable: …)'."""
    text = res["source"]
    if res.get("zoom") is not None:
        text += f", zoom {res['zoom']}"
    if res.get("fallback"):
        text += f" (live tiles unavailable: {res['live_error']})"
    return text


_NEG_COORD_PAIR_RE = re.compile(r"^(-(?:\d+(?:\.\d+)?|\.\d+))\s*,\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))$")
_TEXT_FLAGS = frozenset({"-q", "--query", "--id", "--country", "--kind"})


def _normalize_argv(argv: Optional[List[str]]) -> List[str]:
    tokens = list(sys.argv[1:] if argv is None else argv)
    out: List[str] = []
    prev = ""
    for tok in tokens:
        m = None if prev in _TEXT_FLAGS else _NEG_COORD_PAIR_RE.match(tok.strip())
        if m:
            out.extend((m.group(1), m.group(2)))
        else:
            out.append(tok)
        prev = tok
    return out


def main(argv: Optional[List[str]] = None) -> int:
    # Names and labels are not ASCII; a pipe on Windows would otherwise use the legacy code page.
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    parser = _build_parser()
    args = parser.parse_args(_normalize_argv(argv))

    if not args.command:
        parser.print_help()
        return 0

    try:
        if args.command == "elevation":
            pts = _parse_points(args.coords)
            if len(pts) != 1:
                raise ValueError("elevation requires exactly 1 coordinate pair")
            res = get_elevation(pts[0][0], pts[0][1], live=args.live, zoom=args.zoom)
            if args.json:
                _dump(res)
            else:
                print(f"Coordinates: {res['lat']}, {res['lng']}")
                print(f"Elevation:   {res['elevation_m']} m")
                print(f"Source:      {_source(res)} (resolution ~{res['resolution_m']} m)")
                print(f"Attribution: {res['attribution']}")

        elif args.command == "profile":
            pts = _parse_points(args.coords)
            if len(pts) < 2:
                raise ValueError("profile requires at least 2 coordinate pairs")
            res = elevation_profile(pts, samples=args.samples, live=args.live, zoom=args.zoom)
            if args.json:
                _dump(res)
            else:
                print(f"Distance:     {res['distance_km']} km ({res['distance_m']} m)")
                print(f"Elevation:    min {res['min_m']} m, max {res['max_m']} m (start {res['start_m']} m, end {res['end_m']} m)")
                print(f"Gain / Loss:  +{res['gain_m']} m / -{res['loss_m']} m")
                print(f"Grades:       avg {res['avg_grade_pct']}%, max {res['max_grade_pct']}%")
                print(f"Samples:      {len(res['samples'])} points")
                print(f"Source:       {_source(res)}")

        elif args.command == "slope":
            pts = _parse_points(args.coords)
            if len(pts) != 1:
                raise ValueError("slope requires exactly 1 coordinate pair")
            res = terrain_slope(pts[0][0], pts[0][1], live=args.live, zoom=args.zoom, spacing_m=args.spacing_m)
            if args.json:
                _dump(res)
            else:
                print(f"Coordinates:  {res['lat']}, {res['lng']}")
                print(f"Elevation:    {res['elevation_m']} m")
                print(f"Slope:        {res['slope_deg']} deg ({res['slope_pct']}%)")
                print(f"Aspect:       {res['aspect_deg']} deg ({res['aspect_cardinal']})")
                print(f"Spacing:      {res['spacing_m']} m")
                print(f"Source:       {_source(res)}")

        elif args.command == "los":
            pts = _parse_points(args.coords)
            if len(pts) != 2:
                raise ValueError("los requires exactly 2 coordinate pairs")
            res = line_of_sight(
                pts[0],
                pts[1],
                observer_height_m=args.obs_height,
                target_height_m=args.target_height,
                refraction_k=args.refraction_k,
                samples=args.samples,
                sea_surface=not args.no_sea_surface,
                live=args.live,
                zoom=args.zoom,
            )
            if args.json:
                _dump(res)
            else:
                status = "VISIBLE" if res["visible"] else "BLOCKED"
                print(f"Line of Sight: {status}")
                print(f"Distance:      {res['distance_km']} km (horizon: {res['horizon_km']} km)")
                print(f"Obstruction:   {res['max_obstruction_m']} m")
                if res["blocked_at"]:
                    b = res["blocked_at"]
                    print(f"Blocked at:    {b['distance_km']} km ({b['lat']}, {b['lng']} at {b['elevation_m']} m)")
                print(f"Refraction k:  {res['refraction_k']} (effective radius: {res['effective_radius_m']} m)")
                print(f"Source:        {_source(res)}")

        elif args.command == "landmarks":
            if args.id:
                res = get_landmark(args.id)
                if args.json:
                    _dump(res)
                elif res:
                    print(f"{res['name']} ({res['id']}): {res['kind']}, {res['country']}, elev {res['elevation_m']} m, coords: {res['lat']}, {res['lng']}")
                else:
                    print(f"Landmark not found: {args.id}", file=sys.stderr)
                    return 1
            elif args.near:
                pts = _parse_points(args.near)
                if len(pts) != 1:
                    raise ValueError("--near requires exactly 1 coordinate pair")
                res = nearest_landmarks(pts[0][0], pts[0][1], limit=args.limit)
                if args.json:
                    _dump(res)
                else:
                    for l in res:
                        print(f"{l['name']} ({l['id']}): {l['distance_km']} km away, {l['kind']}, elev {l['elevation_m']} m")
            else:
                res = list_landmarks(q=args.query, kind=args.kind, country=args.country, limit=args.limit)
                if args.json:
                    _dump(res)
                else:
                    for l in res:
                        print(f"{l['name']} ({l['id']}): {l['kind']}, {l['country']}, elev {l['elevation_m']} m")

        elif args.command == "routes":
            res = list_sightline_routes()
            if args.json:
                _dump(res)
            else:
                for r in res:
                    print(
                        f"{r['id']:<28} {r['lat1']},{r['lon1']} {r['lat2']},{r['lon2']}"
                        f"  --obs-height {r['observer_height_m']} --target-height {r['target_height_m']}  {r['en']}"
                    )
    except ValueError as ex:  # bad input, like argparse's own usage errors
        print(f"Error: {ex}", file=sys.stderr)
        return 2
    except Exception as ex:
        print(f"Error: {ex}", file=sys.stderr)
        return 1

    return 0


if __name__ == "__main__":
    sys.exit(main())
