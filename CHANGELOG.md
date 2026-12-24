# Changelog

## 1.1.0 (2026-12-24)

A review of everything: data, library, the five programmatic surfaces and the map.

### Data

- The landmark list is now 600 entries from one source of truth (`tools/build-data.mjs` and
  `data/landmarks-extra.json`), every one with an elevation **measured** from the Terrain Tiles.
  The former `data/landmarks-world.json.gz` is gone: its 685 extra entries carried a "DEM elevation"
  that was a copy of the published figure, 79 of its 100 "passes" were rivers, seas and oceans,
  lakes were filed as peaks, and some figures were in feet. 193 entries were dropped,
  59 summits were moved onto the actual summit.
- Illimani, Kebnekaise and Vesuvius pointed beside the mountain; corrected.
- The 24 example sightlines live in `data/routes.json` and ship in `seed.json`
  (`listSightlineRoutes()`, `GET /v1/routes`, `routes`, MCP `list_sightline_routes`).
- `build-data --landmarks` re-measures the landmarks without rebuilding the grid;
  `--check` also verifies that `seed.json` matches the source lists.

### Fixed

- A profile, slope or line of sight is never a mix of tile and grid elevations any more. If one
  live tile fails, the whole path comes from the offline grid and says so (`fallback`, `liveError`).
  Before, a single failed tile put a 1°-grid value between 30 m samples: cliffs of several thousand metres.
- `zoom` means the same on every surface (default 12). The library used to pick another zoom than
  the server for the same request.
- Results state the `zoom` they were read at.
- `lineOfSight({ elevations })` validates what it is given instead of computing with NaN.
- `listLandmarks({ kind })` rejects an unknown kind instead of returning an empty list;
  the search also matches German names.
- REST: only invalid input is a 400; a programming error is a 500 and no longer blamed on the caller.
  `Access-Control-Expose-Headers` makes the rate-limit headers readable from a browser.
- CLI: an unknown option or a missing value is an error (exit 2) instead of being ignored;
  `--mcp` uses the tile cache; `--version`; `serve --no-live`.
- MCP: negotiates protocol revisions 2025-11-25, 2025-06-18, 2025-03-26 and 2024-11-05
  (it used to answer 2024-11-05 to everyone); tools carry `readOnlyHint`/`openWorldHint`.
- A custom `fetchImpl` is told not to follow redirects, like the built-in transport.
- The in-flight tile table no longer keeps caches alive.
- Python: same rules as Node (fallback, never-mix, strict input), `list_sightline_routes()`,
  `routes` command, rounding identical to JavaScript.

### Added

- `createServer({ clientAddress })` to name the client behind a reverse proxy for the rate limit.
- Type declarations for `./server`, `./mcp` and `./terrarium`.
- Map: example sightlines come from the bundled data, the view can be shared as a link.
- `NOTICE` with the data attributions; `LICENSE` is the plain MIT text.

## 1.0.0 (2026-12-23)

First public version.
