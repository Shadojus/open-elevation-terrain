# shadojus-elevation-terrain

Zero-dependency Python 3.9+ library and CLI for global elevation queries, great-circle elevation profiles, Horn 3x3 slope/aspect calculations, and curvature/refraction-aware line of sight.

- **Offline by default**: Bundled global DEM grid derived from SRTM, GMTED2010, and ETOPO1.
- **Pure Python standard library**: Zero external dependencies (no GDAL, no numpy, no Pillow).
- **Terrarium tile codec**: Built-in pure-Python PNG decoder & encoder supporting filters 0-4, 8/16-bit, and palette images, with Mapzen/AWS Terrarium elevation decoding.
- **Atmospheric refraction & Earth curvature**: Physically grounded line-of-sight analysis with adjustable refraction coefficient `k` (default 0.13) and sea surface modeling.

## Installation

```bash
pip install .
```

## Python API

```python
from shadojus_elevation_terrain import (
    get_elevation,
    elevation_profile,
    terrain_slope,
    line_of_sight,
    list_landmarks,
    nearest_landmarks,
)

# 1. Point elevation
res = get_elevation(27.9881, 86.9250)
print(res["elevation_m"])  # ~3602.1 m (from bundled grid)

# 2. Elevation profile
prof = elevation_profile([(27.9881, 86.9250), (28.0, 87.0)], samples=10)
print(f"Distance: {prof['distance_km']} km, Gain: {prof['gain_m']} m")

# 3. Terrain slope & aspect
slp = terrain_slope(27.9881, 86.9250)
print(f"Slope: {slp['slope_deg']} deg, Aspect: {slp['aspect_cardinal']}")

# 4. Line of sight
los = line_of_sight((27.9881, 86.9250), (28.0, 87.0))
print(f"Visible: {los['visible']}, Max obstruction: {los['max_obstruction_m']} m")

# 5. Landmarks
peaks = list_landmarks(kind="peak", limit=5)
nearest = nearest_landmarks(27.9881, 86.9250, limit=3)
```

## CLI Usage

```bash
# Point elevation
shadojus-elevation elevation 27.9881 86.9250

# Profile
shadojus-elevation profile 27.9881 86.9250 28.0 87.0 --samples 16

# Slope
shadojus-elevation slope 27.9881 86.9250

# Line of sight
shadojus-elevation los 27.9881 86.9250 28.0 87.0

# Landmarks
shadojus-elevation landmarks --near 27.9881 86.9250 --limit 5
```

Pass `--json` to any command for structured JSON output.
