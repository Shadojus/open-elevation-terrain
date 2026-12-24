# shadojus-elevation-terrain

Python port of [open-elevation-terrain](https://github.com/Shadojus/open-elevation-terrain): global elevation,
great-circle elevation profiles, Horn 3×3 slope/aspect and line of sight with Earth curvature and
atmospheric refraction. Python 3.9+, standard library only (no GDAL, no numpy, no Pillow).

It follows the same rules and returns the same numbers as the Node library; result keys are `snake_case`.

- **Offline by default:** a bundled global 1° grid answers every call without network.
- **Live on request:** `live=True` reads AWS Terrain Tiles (~30 m at zoom 12). Only that bucket is contacted,
  redirects are refused. If a tile cannot be loaded, the whole result comes from the offline grid and says so
  (`source == "offline-grid"`, `fallback`, `live_error`). A profile or line of sight never mixes the two.
- **PNG/Terrarium codec** in pure Python (filters 0–4, 8/16 bit, palette, CRC check).

## Installation

Not on PyPI. Install from a clone:

```bash
git clone https://github.com/Shadojus/open-elevation-terrain.git
pip install ./open-elevation-terrain/python
```

## API

```python
from shadojus_elevation_terrain import (
    get_elevation, elevation_profile, terrain_slope, line_of_sight,
    list_landmarks, nearest_landmarks, list_sightline_routes, TileCache,
)

get_elevation(27.9881, 86.9250)["elevation_m"]            # 3602.1, from the 1° grid
get_elevation(27.9881, 86.9250, live=True)["elevation_m"]  # ~8700, from a zoom-12 tile

prof = elevation_profile([(45.8326, 6.8652), (45.9764, 7.6586)], samples=64, live=True)
print(prof["distance_km"], prof["gain_m"], prof["source"], prof["zoom"])

slope = terrain_slope(45.9764, 7.6586, live=True)
print(slope["slope_deg"], slope["aspect_cardinal"])

los = line_of_sight((45.8326, 6.8652), (45.9764, 7.6586), observer_height_m=2, target_height_m=2,
                    refraction_k=0.13, live=True)
print(los["visible"], los["max_obstruction_m"], los["blocked_at"])

# your own terrain: one ground elevation per sample, observer to target
line_of_sight((46, 7), (46.5, 7.5), elevations=[400, 380, 900, 420, 410])

list_landmarks(kind="pass", country="CH")      # kinds: see LANDMARK_KINDS
nearest_landmarks(47.27, 11.40, limit=3)
list_sightline_routes()                         # 24 example sightlines
```

`cache=TileCache()` keeps tiles for one object; without it a module-wide in-memory cache is used.
Invalid input raises `RangeError` (a `ValueError`); numbers are never guessed.

## CLI

```bash
shadojus-elevation elevation 27.9881 86.9250 --live
shadojus-elevation profile 45.8326,6.8652 45.9764,7.6586 --samples 64 --live
shadojus-elevation slope 45.9764 7.6586 --live
shadojus-elevation los 45.8326,6.8652 45.9764,7.6586 --live
shadojus-elevation landmarks --near 47.27 11.40 --limit 5
shadojus-elevation landmarks -q matterhorn
shadojus-elevation routes
```

`--json` gives structured output. Exit codes: 0 ok, 1 not found or failure, 2 invalid input.
Without installing: `python -m shadojus_elevation_terrain …` from the `python/` folder.

## Licence

Code: MIT. Elevation data: Terrain Tiles (Mapzen / AWS Open Data; SRTM, GMTED2010, ETOPO1 and others);
landmark names in part from Wikidata (CC0) and GeoNames (CC BY 4.0). See `NOTICE` and `data/SOURCES.json` in the repository.
