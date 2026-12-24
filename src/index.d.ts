// Type declarations for @shadojus/open-elevation-terrain

export type LatLngInput = [number, number] | { lat: number; lng: number } | { lat: number; lon: number } | { latitude: number; longitude: number };
export interface LatLng { lat: number; lng: number }

export interface LiveOptions {
  /** Decode live AWS Terrain Tiles (default false → bundled offline 1° grid, or a tile already in `cache`). */
  live?: boolean;
  /** Tile zoom 0..15 (default 12). A path that would touch more than MAX_TILES_PER_PATH tiles uses a coarser zoom. */
  zoom?: number | null;
  /** Injectable fetch (tests, proxies). */
  fetchImpl?: typeof fetch;
  /** Tile/point cache (in-memory LRU, optionally persisted in node:sqlite). */
  cache?: TileCache;
}

/**
 * Where the elevations came from: the bundled grid ('grid'), the grid because live tiles
 * could not be loaded ('offline-grid', with `fallback` and `liveError`), freshly fetched
 * tiles ('terrarium'), tiles already in the cache ('cache') or the caller ('given').
 * A profile, slope or line of sight never mixes sources.
 */
export type ElevationSource = 'grid' | 'offline-grid' | 'terrarium' | 'cache' | 'given';

/** Present on every result that could have used live tiles. */
export interface SourceInfo {
  source: ElevationSource;
  /** Tile zoom the elevations were read at; null for the grid and for given elevations. */
  zoom: number | null;
  /** True when live tiles were asked for but the grid had to answer. */
  fallback?: boolean;
  /** Short reason for the fallback, e.g. "Terrain tile 12/2048/2047: HTTP 503". */
  liveError?: string;
  attribution: string;
}

export interface ElevationResult extends SourceInfo {
  lat: number; lng: number;
  /** Metres above mean sea level; negative below sea level / bathymetry. */
  elevationM: number;
  tile?: { z: number; x: number; y: number };
  /** Ground size of one sample in metres. */
  resolutionM: number;
}

export interface ProfileSample { lat: number; lng: number; distanceM: number; elevationM: number; gradePct: number }
export interface ProfileResult extends SourceInfo {
  distanceM: number; distanceKm: number;
  gainM: number; lossM: number; minM: number; maxM: number; startM: number; endM: number;
  avgGradePct: number; maxGradePct: number;
  samples: ProfileSample[];
}

export interface SlopeResult extends SourceInfo {
  lat: number; lng: number; elevationM: number;
  slopeDeg: number; slopePct: number;
  /** Compass bearing the slope faces (direction of steepest descent); null when flat. */
  aspectDeg: number | null;
  aspectCardinal: string | null;
  /** Kernel spacing in metres: one tile pixel, one grid cell, or what the caller asked for. */
  spacingM: number;
}

export interface LosSample { distanceKm: number; lat: number; lng: number; elevationM: number; curvatureM: number; sightlineM: number; clearanceM: number }
export interface LosResult extends SourceInfo {
  visible: boolean;
  /** Highest terrain (+ curvature bulge) above the sightline; ≤ 0 means clear by that margin. */
  maxObstructionM: number;
  /** Distance to the sea-level horizon from the observer's eye. */
  horizonKm: number;
  distanceKm: number;
  observer: LatLng & { groundM: number; eyeM: number };
  target: LatLng & { groundM: number; eyeM: number };
  refractionK: number; effectiveRadiusM: number; totalCurvatureDropM: number;
  blockedAt: { distanceKm: number; lat: number; lng: number; elevationM: number } | null;
  profile: LosSample[];
}

export interface LosOptions extends LiveOptions {
  observerHeightM?: number; targetHeightM?: number;
  /** Atmospheric refraction coefficient (default 0.13). */
  refractionK?: number;
  /** Number of samples including both endpoints (default 48, at least 16, at most 1024). */
  samples?: number;
  /** Ground elevation under the observer / target, replacing the sampled one. */
  observerElevationM?: number; targetElevationM?: number;
  /** Your own ground elevations, evenly spaced from observer to target (2..1024). Their count is the sample count. */
  elevations?: number[];
  /** Treat bathymetry as the 0 m sea surface (default true). */
  seaSurface?: boolean;
}

export type LandmarkKind = 'peak' | 'volcano' | 'pass' | 'canyon' | 'city' | 'lake' | 'depression' | 'ocean' | 'landmark';

export interface Landmark {
  id: string; name: string;
  /** German name, where it differs from `name`. */
  nameDe?: string;
  /** ISO 3166-1 alpha-2. */
  country: string;
  kind: LandmarkKind;
  lat: number; lng: number;
  /** Published reference elevation. */
  elevationM: number;
  /** What the Terrain Tiles say at this coordinate (zoom demZoom). Always measured, never copied from elevationM. */
  demElevationM: number; demZoom: number;
  /** Bundled offline grid sample. */
  gridElevationM: number;
  distanceKm?: number;
}

/** A bundled example sightline: observer (1) and target (2), their heights above ground, labels. */
export interface SightlineRoute {
  id: string; lat1: number; lon1: number; lat2: number; lon2: number;
  obsH: number; tgtH: number; samples: number;
  /** AF, AS, EU, NA, OC or SA. */
  continent: string; en: string; de: string;
}

export interface Grid { file: string; encoding: 'terrarium'; width: number; height: number; resDeg: number; west: number; north: number; registration: 'cell-center'; sourceZoom: number; sha256: string; elevations: Float32Array }

export interface DecodedPng { width: number; height: number; channels: number; colorType: number; bitDepth: number; data: Uint8Array }
export interface TerrariumTile { width: number; height: number; elevations: Float32Array }

export const VERSION: string;
export const EARTH_RADIUS_M: 6371000;
export const DEFAULT_ZOOM: number;
export const DEFAULT_REFRACTION_K: number;
export const ALLOWED_HOSTS: string[];
export const ALLOWED_PATH_PREFIX: string;
export const MAX_TILES_PER_PATH: number;
/** Fewest terrain samples a line of sight is judged on. */
export const MIN_LOS_SAMPLES: number;
/** A finite number or decimal string as a number; anything else is NaN. */
export function toNumber(v: unknown): number;
export const ATTRIBUTION: string;
export const LANDMARK_KINDS: LandmarkKind[];
export const PNG_SIGNATURE: Uint8Array;
export const TERRARIUM_URL: string;
export const TILE_SIZE: 256;
export const MAX_ZOOM: 15;

/** Numbers may also be given as decimal strings; anything else throws a RangeError. */
export function getElevation(lat: number | string, lng: number | string, options?: LiveOptions): Promise<ElevationResult>;
export function elevationProfile(points: LatLngInput[], options?: LiveOptions & { samples?: number }): Promise<ProfileResult>;
export function terrainSlope(lat: number | string, lng: number | string, options?: LiveOptions & { spacingM?: number }): Promise<SlopeResult>;
export function lineOfSight(observer: LatLngInput, target: LatLngInput, options?: LosOptions): Promise<LosResult>;

export function hornSlope(z: number[], spacingM: number): { slopeDeg: number; slopePct: number; aspectDeg: number | null; dzdx: number; dzdy: number };
export function cardinal(deg: number | null): string | null;
export function samplePolyline(points: LatLngInput[], samples: number): { samples: Array<LatLng & { distanceM: number }>; totalM: number };
export function toPoint(p: LatLngInput): LatLng;
export function validLatLng(lat: number, lng: number): LatLng;
export function haversineM(a: LatLng, b: LatLng): number;
export function interpolateGreatCircle(a: LatLng, b: LatLng, f: number): LatLng;
export function destination(p: LatLng, bearingDeg: number, distM: number): LatLng;
export function effectiveRadius(k?: number, R?: number): number;
export function horizonDistanceM(h: number, k?: number): number;
export function curvatureDropM(d: number, k?: number): number;

export function loadSeed(): { version: number; generatedAt: string; sourceId: string; attribution: string; grid: Omit<Grid, 'elevations'>; landmarks: Landmark[]; routes: SightlineRoute[] };
export function loadSources(): { version: number; sources: Array<Record<string, unknown>> };
export function loadGrid(): Grid;
export function gridElevation(lat: number, lng: number, grid?: Grid): number;
/** `q` matches id, name and German name; an unknown `kind` or a `limit` that is not a number throws a RangeError. */
export function listLandmarks(options?: { q?: string; kind?: LandmarkKind; country?: string; limit?: number }): Landmark[];
export function getLandmark(id: string): Landmark | null;
export function nearestLandmarks(lat: number, lng: number, options?: { limit?: number }): Array<Landmark & { distanceKm: number }>;
export function listSightlineRoutes(): SightlineRoute[];
/** @deprecated Use loadSeed(). */
export function loadWorldLandmarks(): { count: number; landmarks: Landmark[]; routes: SightlineRoute[] };

export class TileCache {
  constructor(options?: { path?: string | null; maxMemoryTiles?: number; maxDiskTiles?: number; maxDiskPoints?: number });
  getTile(z: number, x: number, y: number): TerrariumTile | null;
  putTile(z: number, x: number, y: number, png: Uint8Array): TerrariumTile;
  getPoint(lat: number, lng: number, zoom: number): number | null;
  putPoint(lat: number, lng: number, zoom: number, elevationM: number): void;
  stats(): { memoryTiles: number; sqliteTiles: number; sqlitePoints: number; hits: number; misses: number; persistent: boolean };
  close(): void;
}
export function assertAllowedUrl(url: string): URL;
export function fetchTile(z: number, x: number, y: number, options?: { fetchImpl?: typeof fetch; cache?: TileCache; timeoutMs?: number; retries?: number }): Promise<TerrariumTile>;

// PNG / Terrarium codec (also available from "@shadojus/open-elevation-terrain/terrarium")
export function crc32(buf: Uint8Array, crc?: number): number;
export function decodePng(input: Uint8Array | ArrayBuffer, options?: { checkCrc?: boolean; maxPixels?: number }): DecodedPng;
export function encodePng(image: { width: number; height: number; channels?: 1 | 2 | 3 | 4; data: Uint8Array }, options?: { filter?: 0 | 1 | 2 | 3 | 4 | 'auto' | 'cycle'; level?: number }): Buffer;
export function terrariumToMeters(r: number, g: number, b: number): number;
export function metersToTerrarium(m: number): [number, number, number];
export function decodeTerrarium(png: Uint8Array, options?: { checkCrc?: boolean; maxPixels?: number }): TerrariumTile;
export function encodeTerrarium(width: number, height: number, elevations: ArrayLike<number>, options?: { filter?: 0 | 1 | 2 | 3 | 4 | 'auto' | 'cycle'; level?: number }): Buffer;
export function lngLatToPixel(lat: number, lng: number, z: number): { x: number; y: number };
export function tileFor(lat: number, lng: number, z: number): { z: number; x: number; y: number; px: number; py: number };
export function tileUrl(z: number, x: number, y: number, template?: string): string;
export function metersPerPixel(lat: number, z: number): number;
