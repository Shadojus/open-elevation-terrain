// Type declarations for @shadojus/open-elevation-terrain

export type LatLngInput = [number, number] | { lat: number; lng: number } | { lat: number; lon: number } | { latitude: number; longitude: number };
export interface LatLng { lat: number; lng: number }

export interface LiveOptions {
  /** Decode live AWS Terrain Tiles (default false → bundled offline 1° grid). */
  live?: boolean;
  /** Tile zoom 0..15 for live lookups (default 12). */
  zoom?: number;
  /** Injectable fetch (tests, proxies). */
  fetchImpl?: typeof fetch;
  /** Tile/point cache (in-memory LRU, optionally persisted in node:sqlite). */
  cache?: TileCache;
}

export type ElevationSource = 'grid' | 'offline-grid' | 'terrarium' | 'cache' | 'given';

export interface ElevationResult {
  lat: number; lng: number;
  /** Metres above mean sea level; negative below sea level / bathymetry. */
  elevationM: number;
  source: ElevationSource;
  fallback?: boolean;
  liveError?: string;
  zoom: number | null;
  tile?: { z: number; x: number; y: number };
  resolutionM: number;
  attribution: string;
}

export interface ProfileSample { lat: number; lng: number; distanceM: number; elevationM: number; gradePct: number }
export interface ProfileResult {
  distanceM: number; distanceKm: number;
  gainM: number; lossM: number; minM: number; maxM: number; startM: number; endM: number;
  avgGradePct: number; maxGradePct: number;
  source: ElevationSource; attribution: string;
  samples: ProfileSample[];
}

export interface SlopeResult {
  lat: number; lng: number; elevationM: number;
  slopeDeg: number; slopePct: number;
  /** Compass bearing the slope faces (direction of steepest descent); null when flat. */
  aspectDeg: number | null;
  aspectCardinal: string | null;
  spacingM: number; source: ElevationSource; attribution: string;
}

export interface LosSample { distanceKm: number; lat: number; lng: number; elevationM: number; curvatureM: number; sightlineM: number; clearanceM: number }
export interface LosResult {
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
  source: ElevationSource; attribution: string;
  profile: LosSample[];
}

export interface LosOptions extends LiveOptions {
  observerHeightM?: number; targetHeightM?: number;
  /** Atmospheric refraction coefficient (default 0.13). */
  refractionK?: number;
  /** Number of samples including both endpoints (default 48). */
  samples?: number;
  observerElevationM?: number; targetElevationM?: number;
  /** Pre-computed ground elevations, one per sample. */
  elevations?: number[];
  /** Treat bathymetry as the 0 m sea surface (default true). */
  seaSurface?: boolean;
}

export interface Landmark {
  id: string; name: string; country: string;
  kind: 'peak' | 'volcano' | 'city' | 'lake' | 'depression' | 'ocean' | 'landmark';
  lat: number; lng: number;
  /** Published reference elevation. */
  elevationM: number;
  /** Terrain Tiles sample at demZoom. */
  demElevationM: number; demZoom: number;
  /** Bundled offline grid sample. */
  gridElevationM: number;
  distanceKm?: number;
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
export const LANDMARK_KINDS: string[];
export const PNG_SIGNATURE: Uint8Array;
export const TERRARIUM_URL: string;
export const TILE_SIZE: 256;
export const MAX_ZOOM: 15;

export function getElevation(lat: number, lng: number, options?: LiveOptions): Promise<ElevationResult>;
export function elevationProfile(points: LatLngInput[], options?: LiveOptions & { samples?: number }): Promise<ProfileResult>;
export function terrainSlope(lat: number, lng: number, options?: LiveOptions & { spacingM?: number }): Promise<SlopeResult>;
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

export function loadSeed(): { version: number; generatedAt: string; sourceId: string; attribution: string; grid: Omit<Grid, 'elevations'>; landmarks: Landmark[] };
export function loadSources(): { version: number; sources: Array<Record<string, unknown>> };
export function loadGrid(): Grid;
export function gridElevation(lat: number, lng: number, grid?: Grid): number;
export function listLandmarks(options?: { q?: string; kind?: string; country?: string; limit?: number }): Landmark[];
export function getLandmark(id: string): Landmark | null;
export function nearestLandmarks(lat: number, lng: number, options?: { limit?: number }): Landmark[];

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
export function decodePng(input: Uint8Array | ArrayBuffer, options?: { checkCrc?: boolean }): DecodedPng;
export function encodePng(image: { width: number; height: number; channels?: 1 | 2 | 3 | 4; data: Uint8Array }, options?: { filter?: 0 | 1 | 2 | 3 | 4 | 'auto' | 'cycle'; level?: number }): Buffer;
export function terrariumToMeters(r: number, g: number, b: number): number;
export function metersToTerrarium(m: number): [number, number, number];
export function decodeTerrarium(png: Uint8Array): TerrariumTile;
export function encodeTerrarium(width: number, height: number, elevations: ArrayLike<number>, options?: { filter?: 0 | 1 | 2 | 3 | 4 | 'auto' | 'cycle'; level?: number }): Buffer;
export function lngLatToPixel(lat: number, lng: number, z: number): { x: number; y: number };
export function tileFor(lat: number, lng: number, z: number): { z: number; x: number; y: number; px: number; py: number };
export function tileUrl(z: number, x: number, y: number, template?: string): string;
export function metersPerPixel(lat: number, z: number): number;
