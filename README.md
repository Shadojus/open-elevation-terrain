# Open Elevation Terrain

[![CI](https://github.com/shadojus/open-elevation-terrain/actions/workflows/ci.yml/badge.svg)](https://github.com/shadojus/open-elevation-terrain/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/code-MIT-blue.svg)](LICENSE)
[![deps: 0](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)

Zero-dependency global **elevation**, **elevation profiles**, **terrain slope & aspect**, and **Earth-curvature + refraction aware line of sight** — with an in-repo PNG/Terrarium decoder (`node:zlib` only), a bundled offline global DEM grid, a `node:sqlite` tile & point cache, a REST server, CLI, MCP server and a pure-stdlib Python port.

**Live Tool:** <https://open-elevation-terrain.shadojus.com> (part of [shadojus.com/open](https://shadojus.com/open)) · Static Visualizer: [`docs/`](docs/index.html) — dark-instrument world map, two-point great-circle cross-section, Earth-curvature bulge, sightline ray and live AWS Terrain Tiles decoded on `<canvas>`.

## Quick start

```bash
git clone https://github.com/Shadojus/open-elevation-terrain.git
cd open-elevation-terrain

# CLI (Node >= 22.5; offline 1° grid by default, --live for AWS Terrain Tiles)
node src/cli.mjs elevation 27.9881 86.925 --live
node src/cli.mjs profile 45.8326,6.8652 45.9764,7.6586 --samples 64 --live
node src/cli.mjs slope 45.9764 7.6586 --live
node src/cli.mjs los 19.8207,-155.4681 19.4753,-155.6083 --live
node src/cli.mjs landmarks --near 47.27,11.40 --limit 5

# Persist fetched tiles/points to SQLite so later runs stay fast and offline
node src/cli.mjs elevation 47.4211 10.9853 --live --cache terrain.sqlite

# REST API on 127.0.0.1:8787
node src/cli.mjs serve
curl "http://localhost:8787/v1/los?from_lat=45.8326&from_lng=6.8652&to_lat=45.9764&to_lng=7.6586"

# MCP (stdio, JSON-RPC 2.0, protocolVersion 2024-11-05)
node src/cli.mjs --mcp
```

MCP client config:

```json
{ "mcpServers": { "elevation-terrain": { "command": "node", "args": ["/absolute/path/to/open-elevation-terrain/src/cli.mjs", "--mcp"] } } }
```

Library (Node ESM), after `npm install /path/to/open-elevation-terrain`:

```js
import {
  getElevation, elevationProfile, terrainSlope, lineOfSight,
  TileCache, decodeTerrarium, encodeTerrarium,
} from '@shadojus/open-elevation-terrain';

const cache = new TileCache({ path: 'terrain.sqlite' }); // optional; in-memory LRU without path
const pt = await getElevation(45.8326, 6.8652, { live: true, zoom: 12, cache });
const prof = await elevationProfile([[45.8326, 6.8652], [45.9764, 7.6586]], { samples: 32, live: true, cache });
const slope = await terrainSlope(45.9764, 7.6586, { live: true, zoom: 12, cache });
const los = await lineOfSight([45.8326, 6.8652], [45.9764, 7.6586], {
  observerHeightM: 2, targetHeightM: 2, refractionK: 0.13, samples: 48, live: true, cache,
});
// -> { visible, maxObstructionM, horizonKm, distanceKm, blockedAt, profile }
```

Python (`>= 3.9`, stdlib `zlib` + `urllib` only):

```python
from shadojus_elevation_terrain import get_elevation, elevation_profile, terrain_slope, line_of_sight

print(get_elevation(27.9881, 86.925))
print(line_of_sight((45.8326, 6.8652), (45.9764, 7.6586), refraction_k=0.13))
```

## How it works

### Pure-Node / pure-Python PNG & Terrarium codec

[Terrain Tiles on AWS](https://registry.opendata.aws/terrain-tiles/) serves global Web-Mercator PNG tiles (`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png`, zooms 0–15, ~3.8 km/px at `z=5` down to ~5 m/px at `z=15`) in Mapzen's **Terrarium** format:

$$\text{elevation\_m} = \left(R \cdot 256 + G + \frac{B}{256}\right) - 32768$$

giving `[−32 768 m, +32 768 m)` at `1/256 m` (`3.9 mm`) vertical precision — covering Challenger Deep through Everest in one unsigned 24-bit integer without no-data sentinels.

`src/terrarium.mjs` (and `python/shadojus_elevation_terrain/png.py`) parses PNG `IHDR`/`PLTE`/`tRNS`/`IDAT`/`IEND` chunks, verifies CRC-32, inflates the `IDAT` stream with `node:zlib` `inflateSync` (`zlib` in Python) and reconstructs all five PNG scanline filters (`None`, `Sub`, `Up`, `Average`, `Paeth`). `encodeTerrarium` / `decodeTerrarium` round-trip arbitrary elevation rasters without touching native bindings or npm packages.

### Offline grid & landmarks

`data/dem.png` is a `360 × 180` (`1°` cell-centred) global equirectangular grid built from zoom-3 Terrain Tiles and stored **itself as a Terrarium PNG**, decoded at startup by the same decoder (~106 KB). Every function works offline out of the box (`live: false`, the default) with bilinear interpolation across the antimeridian; `data/seed.json` carries grid metadata (`sha256` verified) plus 108 global reference landmarks (peaks, volcanoes, depressions, lakes, ocean deeps, high cities) comparing published elevations against `z=12` Terrain Tiles and the `1°` grid. Note: Terrain Tiles clamp deep ocean bathymetry to `0 m` at high zooms (`z ≥ 10`); use `zoom <= 8` (or the offline grid) for abyssal trenches.

### Geodesy, slope & curvature-aware line of sight

- **Profiles** (`elevationProfile`): `samples` points spaced evenly by haversine distance along great-circle segments, returning `distanceM`, `gainM`, `lossM`, `minM`, `maxM`, `avgGradePct`, `maxGradePct` and per-sample grades.
- **Slope & aspect** (`terrainSlope`): Horn's (1981) weighted `3 × 3` finite-difference kernel on local ground spacing, returning `slopeDeg`, `slopePct`, compass `aspectDeg` (`0° = N`, direction of steepest descent; `null` when flat) and `aspectCardinal`.
- **Line of sight** (`lineOfSight`): models Earth curvature ($R = 6\,371\,000\text{ m}$) and standard atmospheric refraction ($k = 0.13$ by default) via an effective radius $R_e = R / (1 - k)$. Along a path of total ground length $D$, intermediate terrain at distance $d$ rises above the straight eye-to-eye chord by the mid-chord bulge

$$b(d) = \frac{d\,(D - d)}{2\,R_e}$$

  `clearanceM = sightlineM - (groundM + bulge)` at every interior sample; `maxObstructionM` is $\max(- \text{clearanceM})$ (`≤ 0` when clear) and `horizonKm` is $\sqrt{2 R_e h + h^2}/1000$ from the observer's eye. Negative ground (bathymetry) defaults to the `0 m` sea surface (`seaSurface: true`), because sightlines cross water rather than the ocean floor.

## Surfaces

| Surface | Entry | Highlights |
| --- | --- | --- |
| Node ESM + TypeScript types | `src/index.mjs`, `src/index.d.ts`, `src/terrarium.mjs` | `getElevation`, `elevationProfile`, `terrainSlope`, `lineOfSight`, `TileCache`, PNG/Terrarium codec |
| REST server | `src/server.mjs` | `/health`, `/openapi.json` (OpenAPI `3.1.0`), `/v1/elevation`, `/v1/profile`, `/v1/slope`, `/v1/los`, `/v1/landmarks`, `/v1/sources`, SHA-256 `ETag` / `304`, CORS `*`, IPv6 `/64` `RateLimiter` |
| CLI | `src/cli.mjs` | `elevation`, `profile`, `slope`, `los`, `landmarks`, `serve`, `--mcp`, `--live`, `--cache`, `--json` |
| MCP server | `src/mcp.mjs` | stdio JSON-RPC `2.0` (`2024-11-05`): `get_point_elevation`, `compute_elevation_profile`, `compute_terrain_slope`, `check_line_of_sight` |
| Python package | `python/` (`shadojus-elevation-terrain`) | Pure Python `>= 3.9` stdlib (`zlib`, `urllib`), CLI `shadojus-elevation` |
| Web visualizer | `docs/` | Static GitHub Pages app (`#07090E`), world DEM canvas + live tile overlay + SVG LOS cross-section |

Upstream network requests in `live` mode are gated by `assertAllowedUrl`: HTTPS only, host `s3.amazonaws.com`, path prefix `/elevation-tiles-prod/terrarium/`, no redirects.

### Limits

- Tiles are capped at 4 MiB and 1024 × 1024 px, and a PNG is never inflated past the size its header announces.
- One profile or line of sight reads at most 48 live tiles; longer paths automatically use a coarser zoom. At most 16 tile downloads run at once.
- A line of sight is always judged on at least 16 terrain samples. Missing or malformed numbers are errors and never count as 0.
- The SQLite cache keeps the newest 10,000 tiles and 200,000 points (`maxDiskTiles`, `maxDiskPoints`).
- `serve` listens on `127.0.0.1` and allows 120 requests per minute and client (a live request counts as 5). Put a reverse proxy with TLS in front before exposing it.
- The MCP server speaks stdio only. It opens no port, runs no commands and reads no files besides the bundled data and the cache file you name.

## Development

```bash
node --test test/*.test.mjs                  # offline Node contract tests
python -m unittest discover -s python/tests  # offline Python tests
node tools/build-data.mjs --check            # verify docs/ & python/ data mirrors
node tools/build-data.mjs --res 1            # rebuild data/dem.png + data/seed.json from AWS
```

## Sources & attribution

Terrain Tiles are hosted on [AWS Open Data](https://registry.opendata.aws/terrain-tiles/) (`s3://elevation-tiles-prod/terrarium/`), originally assembled by Mapzen ([Tilezen `joerd`](https://github.com/tilezen/joerd)) from public elevation datasets including **SRTM** (NASA / USGS / NGA), **GMTED2010** (USGS / NGA), **ETOPO1** (NOAA NCEI), USGS 3DEP/NED, Copernicus EU-DEM and national open DEMs — see [`data/SOURCES.json`](data/SOURCES.json) and the [upstream attribution list](https://github.com/tilezen/joerd/blob/master/docs/attribution.md).

Code in this repository is released under the [MIT License](LICENSE). Elevation data remains subject to its upstream licences and attribution terms.
