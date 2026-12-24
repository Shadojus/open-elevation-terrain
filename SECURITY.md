# Security

## Reporting a vulnerability

Please report security problems privately, not in a public issue:
use **Security → Report a vulnerability** on the
[repository page](https://github.com/Shadojus/open-elevation-terrain/security).
If that button is not offered, open an issue that only asks for a private contact, without details.

You can expect a first answer within a week. Fixes land on `main`; only the latest version is supported.

## What this software does and does not do

- **Network:** only with `live`, only `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/…`
  (host and path are checked, redirects are refused, responses are capped at 4 MiB and 1024 × 1024 px,
  a PNG is never inflated past the size its header announces). No telemetry, no other host.
- **Files:** the bundled data and, if you name one, the SQLite cache file. Nothing else is read or written.
- **Processes:** none are started. There is no `eval` and no dynamic import of user input.
- **REST server:** binds to `127.0.0.1` by default, GET/HEAD/OPTIONS only, rate limited per client
  (IPv6 per /64), no authentication. To expose it, put a reverse proxy with TLS in front and pass the
  real client address with `createServer({ clientAddress })`; never trust `X-Forwarded-For` from the open internet.
  `serve --no-live` keeps it from contacting AWS at all.
- **MCP server:** stdio only, opens no port, all tools are read-only.
- **Dependencies:** none at runtime (`"dependencies": {}`), the Python package uses the standard library only.
  The GitHub Actions in this repository are pinned to commit hashes.

## Installing

This project is **not published on npm or PyPI**. A package of this name on a registry is not ours.
Install from a clone of this repository (see the README).
