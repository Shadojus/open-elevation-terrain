// Type declarations for @shadojus/open-elevation-terrain/terrarium — PNG codec, Terrarium encoding, tile math.

export interface DecodedPng { width: number; height: number; channels: number; colorType: number; bitDepth: number; data: Uint8Array }
export interface TerrariumTile { width: number; height: number; elevations: Float32Array }

export const PNG_SIGNATURE: Uint8Array;
export const TERRARIUM_URL: string;
export const TILE_SIZE: 256;
export const MAX_ZOOM: 15;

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
