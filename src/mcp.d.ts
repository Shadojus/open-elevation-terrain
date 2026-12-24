// Type declarations for @shadojus/open-elevation-terrain/mcp
import type { Interface } from 'node:readline';
import type { TileCache } from './index.js';

/** Newest protocol revision this server speaks. */
export const PROTOCOL_VERSION: string;
/** Every revision this server speaks, newest first. */
export const PROTOCOL_VERSIONS: string[];

export interface McpTool { name: string; description: string; inputSchema: Record<string, unknown>; annotations: { readOnlyHint: boolean; openWorldHint: boolean } }
export const TOOLS: McpTool[];

export interface JsonRpcMessage { jsonrpc: '2.0'; id?: string | number | null; method?: string; params?: unknown; result?: unknown; error?: { code: number; message: string } }

/** One JSON-RPC message in, one response out (null for notifications). */
export function createHandler(options?: { fetchImpl?: typeof fetch; cache?: TileCache }): (msg: unknown) => Promise<JsonRpcMessage | null>;
/** Newline-delimited JSON-RPC over stdio. */
export function serveStdio(options?: { input?: NodeJS.ReadableStream; output?: NodeJS.WritableStream; fetchImpl?: typeof fetch; cache?: TileCache }): Interface;
