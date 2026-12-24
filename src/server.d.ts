// Type declarations for @shadojus/open-elevation-terrain/server
import type { Server, IncomingMessage } from 'node:http';
import type { TileCache } from './index.js';

export const VERSION: string;

/** Rate-limit key: IPv4 as it is, IPv6 collapsed to its /64. */
export function rateKey(addr?: string): string;

export class RateLimiter {
  constructor(options?: { max?: number; windowMs?: number; now?: () => number; maxClients?: number });
  max: number; windowMs: number;
  take(addr: string, cost?: number): { ok: boolean; remaining: number; resetMs: number };
}

export interface ServerOptions {
  limiter?: RateLimiter;
  fetchImpl?: typeof fetch;
  cache?: TileCache;
  /** false: `live=1` is ignored and AWS is never contacted. */
  allowLive?: boolean;
  /** Names the client for the rate limit. Default: the socket address (behind a reverse proxy that is the proxy). */
  clientAddress?: (req: IncomingMessage) => string | undefined;
}

/** The OpenAPI 3.1 document served at /openapi.json. */
export function openApi(): Record<string, unknown>;
export function createServer(options?: ServerOptions): Server;
/** Listens on 127.0.0.1:8787 unless told otherwise. */
export function listen(options?: ServerOptions & { port?: number; host?: string }): Promise<Server>;
