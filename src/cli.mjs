#!/usr/bin/env node
// open-elevation-terrain CLI — zero dependencies.
import { pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
import {
  VERSION, getElevation, elevationProfile, terrainSlope, lineOfSight, listLandmarks, nearestLandmarks, TileCache,
} from './index.mjs';

const HELP = `open-elevation-terrain ${VERSION}

Usage:
  open-elevation-terrain elevation <lat> <lng>             [--live] [--zoom 12]
  open-elevation-terrain profile <lat,lng> <lat,lng> ...   [--samples 32] [--live]
  open-elevation-terrain slope <lat> <lng>                 [--spacing 90] [--live]
  open-elevation-terrain los <lat,lng> <lat,lng>           [--observer-height 2] [--target-height 2] [--k 0.13] [--samples 48] [--live]
  open-elevation-terrain landmarks [query]                 [--kind peak] [--near lat,lng] [--limit 20]
  open-elevation-terrain serve                             [--port 8787] [--host 127.0.0.1]
  open-elevation-terrain --mcp                             (MCP stdio server, protocol 2024-11-05)

Options:
  --live           decode live AWS Terrain Tiles (default: bundled offline 1° grid)
  --cache <file>   persist fetched tiles/points in a node:sqlite database (reused offline)
  --json           machine-readable output
`;

export function parseArgs(argv) {
  const pos = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      if (['live', 'json', 'mcp', 'help'].includes(k)) flags[k] = true;
      else flags[k] = argv[++i];
    } else if (a === '-h') flags.help = true;
    else pos.push(a);
  }
  return { pos, flags };
}

const pair = (s) => {
  const [lat, lng] = String(s).split(',').map(Number);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw new RangeError(`expected "lat,lng", got "${s}"`);
  return { lat, lng };
};
const optNum = (v, d) => (v === undefined ? d : Number(v));

export async function run(argv, { out = (s) => process.stdout.write(s + '\n'), fetchImpl } = {}) {
  const { pos, flags } = parseArgs(argv);
  const [cmd, ...rest] = pos;
  if (flags.mcp) { const { serveStdio } = await import('./mcp.mjs'); serveStdio(); return 0; }
  if (flags.help || !cmd) { out(HELP); return cmd || flags.help ? 0 : 1; }
  const cache = new TileCache({ path: flags.cache ?? null });
  const o = { live: !!flags.live, zoom: optNum(flags.zoom, 12), fetchImpl, cache };
  const show = (obj, line) => out(flags.json ? JSON.stringify(obj, null, 2) : line(obj));
  try {
    switch (cmd) {
      case 'elevation': {
        const r = await getElevation(Number(rest[0]), Number(rest[1]), o);
        show(r, (x) => `${x.elevationM} m  (${x.lat}, ${x.lng})  source=${x.source}${x.zoom !== null ? ` z${x.zoom}` : ''} ~${x.resolutionM} m`);
        break;
      }
      case 'profile': {
        const r = await elevationProfile(rest.map(pair), { ...o, samples: optNum(flags.samples, 32) });
        show(r, (x) => [
          `distance ${x.distanceKm} km  gain +${x.gainM} m  loss -${x.lossM} m  min ${x.minM} m  max ${x.maxM} m  max grade ${x.maxGradePct}%  (${x.source})`,
          ...x.samples.map((s) => `${(s.distanceM / 1000).toFixed(3).padStart(10)} km ${String(s.elevationM).padStart(8)} m ${String(s.gradePct).padStart(8)} %`),
        ].join('\n'));
        break;
      }
      case 'slope': {
        const r = await terrainSlope(Number(rest[0]), Number(rest[1]), { ...o, spacingM: flags.spacing === undefined ? undefined : Number(flags.spacing) });
        show(r, (x) => `slope ${x.slopeDeg}° (${x.slopePct}%)  aspect ${x.aspectDeg ?? '—'}° ${x.aspectCardinal ?? 'flat'}  elevation ${x.elevationM} m  spacing ${x.spacingM} m  (${x.source})`);
        break;
      }
      case 'los': {
        if (rest.length !== 2) throw new RangeError('los needs exactly two "lat,lng" points');
        const r = await lineOfSight(pair(rest[0]), pair(rest[1]), {
          ...o, observerHeightM: optNum(flags['observer-height'], 2), targetHeightM: optNum(flags['target-height'], 2),
          refractionK: optNum(flags.k, 0.13), samples: optNum(flags.samples, 48),
        });
        show(r, (x) => `${x.visible ? 'VISIBLE' : 'BLOCKED'}  distance ${x.distanceKm} km  max obstruction ${x.maxObstructionM} m  horizon ${x.horizonKm} km  k=${x.refractionK}${x.blockedAt ? `  first block at ${x.blockedAt.distanceKm} km` : ''}  (${x.source})`);
        break;
      }
      case 'landmarks': {
        const limit = optNum(flags.limit, 20);
        const items = flags.near ? nearestLandmarks(pair(flags.near).lat, pair(flags.near).lng, { limit }) : listLandmarks({ q: rest[0] ?? '', kind: flags.kind, country: flags.country, limit });
        show(items, (xs) => xs.map((l) => `${l.id.padEnd(20)} ${String(l.elevationM).padStart(7)} m  dem ${String(l.demElevationM).padStart(7)} m  ${l.kind.padEnd(10)} ${l.country}  ${l.name}${l.distanceKm !== undefined ? `  ${l.distanceKm} km` : ''}`).join('\n'));
        break;
      }
      case 'serve': {
        const { listen } = await import('./server.mjs');
        const port = optNum(flags.port, Number(process.env.PORT) || 8787), host = flags.host ?? '127.0.0.1';
        await listen({ port, host, cache });
        out(`open-elevation-terrain ${VERSION} listening on http://${host.includes(':') ? `[${host}]` : host}:${port}`);
        return 0;
      }
      default: out(HELP); return 1;
    }
    cache.close();
    return 0;
  } catch (e) {
    cache.close();
    (flags.json ? out : (s) => process.stderr.write(s + '\n'))(flags.json ? JSON.stringify({ error: e.message }) : `error: ${e.message}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  run(process.argv.slice(2)).then((code) => { if (code) process.exitCode = code; });
}
