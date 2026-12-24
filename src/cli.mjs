#!/usr/bin/env node
// open-elevation-terrain CLI — zero dependencies.
import { pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
import {
  VERSION, getElevation, elevationProfile, terrainSlope, lineOfSight, listLandmarks, nearestLandmarks, listSightlineRoutes, toNumber, TileCache,
} from './index.mjs';

const HELP = `open-elevation-terrain ${VERSION}

Usage:
  open-elevation-terrain elevation <lat,lng | lat lng>                 [--live] [--zoom 12]
  open-elevation-terrain profile <lat,lng | lat lng> ...               [--samples 32] [--live] [--zoom 12]
  open-elevation-terrain slope <lat,lng | lat lng>                     [--spacing 90] [--live] [--zoom 12]
  open-elevation-terrain los <lat,lng | lat lng> <lat,lng | lat lng>   [--observer-height 2] [--target-height 2] [--k 0.13] [--samples 48] [--live] [--zoom 12]
  open-elevation-terrain landmarks [query]                             [--kind peak] [--country CH] [--near lat,lng] [--limit 20]
  open-elevation-terrain routes                                        (example sightlines to try with los)
  open-elevation-terrain serve                                         [--port 8787] [--host 127.0.0.1] [--no-live]
  open-elevation-terrain --mcp                                         (MCP stdio server)

Options:
  --live           decode live AWS Terrain Tiles (default: bundled offline 1° grid)
  --cache <file>   persist fetched tiles/points in a node:sqlite database (reused offline)
  --no-live        serve: answer from the bundled grid only, never contact AWS
  --json           machine-readable output
  --version        print the version
`;

const SWITCHES = ['live', 'no-live', 'json', 'mcp', 'help', 'version'];
const OPTIONS = ['zoom', 'samples', 'spacing', 'observer-height', 'target-height', 'k', 'kind', 'country', 'near', 'limit', 'port', 'host', 'cache'];

/** Splits argv into positionals and flags. An unknown flag or one without its value is an error, never ignored. */
export function parseArgs(argv) {
  const pos = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      if (SWITCHES.includes(k)) flags[k] = true;
      else if (!OPTIONS.includes(k)) throw new RangeError(`unknown option ${a} (see --help)`);
      else if (argv[i + 1] === undefined || String(argv[i + 1]).startsWith('--')) throw new RangeError(`option ${a} needs a value`);
      else if (k === 'near' && !String(argv[i + 1]).includes(',') && argv[i + 2] !== undefined && !String(argv[i + 2]).startsWith('--')) {
        flags[k] = `${argv[i + 1]},${argv[i + 2]}`;
        i += 2;
      } else {
        flags[k] = argv[++i];
      }
    } else if (a === '-h') flags.help = true;
    else pos.push(a);
  }
  return { pos, flags };
}

export function parsePoints(tokens) {
  const pts = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = String(tokens[i] ?? '').trim();
    if (!t) continue;
    if (t.includes(',')) {
      const [lat, lng] = t.split(',').map(toNumber);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw new RangeError(`expected "lat,lng", got "${tokens[i]}"`);
      pts.push({ lat, lng });
    } else if (i + 1 < tokens.length && !String(tokens[i + 1]).includes(',')) {
      const lat = toNumber(t), lng = toNumber(String(tokens[++i]));
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw new RangeError(`expected "<lat> <lng>", got "${t} ${tokens[i]}"`);
      pts.push({ lat, lng });
    } else {
      throw new RangeError(`expected "lat,lng" or "<lat> <lng>", got "${tokens[i]}"`);
    }
  }
  return pts;
}

const optNum = (v, d) => (v === undefined ? d : toNumber(v));

export async function run(argv, { out = (s) => process.stdout.write(s + '\n'), fetchImpl } = {}) {
  let pos, flags;
  try { ({ pos, flags } = parseArgs(argv)); } catch (e) {
    const json = argv.includes('--json');
    (json ? out : (s) => process.stderr.write(s + '\n'))(json ? JSON.stringify({ error: e.message }) : `error: ${e.message}`);
    return 2;
  }
  const [cmd, ...rest] = pos;
  if (flags.version) { out(VERSION); return 0; }
  if (flags.help || (!cmd && !flags.mcp)) { out(HELP); return flags.help ? 0 : 1; }
  const cache = new TileCache({ path: flags.cache ?? null });
  if (flags.mcp) { const { serveStdio } = await import('./mcp.mjs'); serveStdio({ cache }); return 0; }
  const o = { live: !!flags.live, zoom: flags.zoom, fetchImpl, cache };
  const show = (obj, line) => out(flags.json ? JSON.stringify(obj, null, 2) : line(obj));
  try {
    switch (cmd) {
      case 'elevation': {
        const pts = parsePoints(rest);
        if (pts.length !== 1) throw new RangeError('elevation needs one point (<lat>,<lng> or <lat> <lng>)');
        const r = await getElevation(pts[0].lat, pts[0].lng, o);
        show(r, (x) => `${x.elevationM} m  (${x.lat}, ${x.lng})  source=${x.source}${x.zoom !== null ? ` z${x.zoom}` : ''} ~${x.resolutionM} m`);
        break;
      }
      case 'profile': {
        const pts = parsePoints(rest);
        if (pts.length < 2) throw new RangeError('profile needs at least two points');
        const r = await elevationProfile(pts, { ...o, samples: optNum(flags.samples, 32) });
        show(r, (x) => [
          `distance ${x.distanceKm} km  gain +${x.gainM} m  loss -${x.lossM} m  min ${x.minM} m  max ${x.maxM} m  max grade ${x.maxGradePct}%  (${x.source})`,
          ...x.samples.map((s) => `${(s.distanceM / 1000).toFixed(3).padStart(10)} km ${String(s.elevationM).padStart(8)} m ${String(s.gradePct).padStart(8)} %`),
        ].join('\n'));
        break;
      }
      case 'slope': {
        const pts = parsePoints(rest);
        if (pts.length !== 1) throw new RangeError('slope needs one point (<lat>,<lng> or <lat> <lng>)');
        const r = await terrainSlope(pts[0].lat, pts[0].lng, { ...o, spacingM: optNum(flags.spacing, undefined) });
        show(r, (x) => `slope ${x.slopeDeg}° (${x.slopePct}%)  aspect ${x.aspectDeg ?? '—'}° ${x.aspectCardinal ?? 'flat'}  elevation ${x.elevationM} m  spacing ${x.spacingM} m  (${x.source})`);
        break;
      }
      case 'los': {
        const pts = parsePoints(rest);
        if (pts.length !== 2) throw new RangeError('los needs exactly two points (<lat>,<lng> or <lat> <lng>)');
        const r = await lineOfSight(pts[0], pts[1], {
          ...o, observerHeightM: optNum(flags['observer-height'], 2), targetHeightM: optNum(flags['target-height'], 2),
          refractionK: optNum(flags.k, 0.13), samples: optNum(flags.samples, 48),
        });
        show(r, (x) => `${x.visible ? 'VISIBLE' : 'BLOCKED'}  distance ${x.distanceKm} km  max obstruction ${x.maxObstructionM} m  horizon ${x.horizonKm} km  k=${x.refractionK}${x.blockedAt ? `  first block at ${x.blockedAt.distanceKm} km` : ''}  (${x.source})`);
        break;
      }
      case 'landmarks': {
        const limit = flags.limit ?? 20;
        let items;
        if (flags.near) {
          const nearPt = parsePoints([flags.near])[0];
          items = nearestLandmarks(nearPt.lat, nearPt.lng, { limit });
        } else {
          items = listLandmarks({ q: rest[0] ?? '', kind: flags.kind, country: flags.country, limit });
        }
        show(items, (xs) => xs.map((l) => `${l.id.padEnd(20)} ${String(l.elevationM).padStart(7)} m  dem ${String(l.demElevationM).padStart(7)} m  ${l.kind.padEnd(10)} ${l.country}  ${l.name}${l.distanceKm !== undefined ? `  ${l.distanceKm} km` : ''}`).join('\n'));
        break;
      }
      case 'routes': {
        const routes = listSightlineRoutes();
        show(routes, (xs) => xs.map((r) => `${r.id.padEnd(28)} ${r.lat1},${r.lon1} ${r.lat2},${r.lon2}  --observer-height ${r.obsH} --target-height ${r.tgtH}  ${r.en}`).join('\n'));
        break;
      }
      case 'serve': {
        const { listen } = await import('./server.mjs');
        const port = optNum(flags.port, optNum(process.env.PORT || undefined, 8787)), host = flags.host ?? '127.0.0.1';
        if (!(Number.isInteger(port) && port >= 0 && port <= 65535)) throw new RangeError('port must be an integer in 0..65535');
        await listen({ port, host, cache, allowLive: !flags['no-live'] });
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
