# Skywave: live WSPR on a 3D globe

A frontend-only web app that shows live worldwide [WSPR](https://wsprnet.org) spots as animated
great-circle arcs on an interactive globe, with a real-time day/night terminator.
Data comes straight from the public [WSPR.live](https://wspr.live) ClickHouse API (CORS enabled, no key).

## Run

```sh
npm install
npm run dev      # http://localhost:5173
npm run build    # type-check + production build into dist/
npm test         # unit tests (sampling, geometry, sun position)
```

## Cache proxy (optional)

`server/` is a small Node server (no framework, run with `tsx`) that sits between visitors and WSPR.live.
It is not a SQL passthrough: it exposes typed endpoints (`/api/stats`, `/api/spots`, `/api/call`) and builds
every query itself from whitelisted windows and sanitized callsigns. It caches in memory with a TTL aligned to
WSPR cycles, coalesces identical in-flight requests, serves stale data when WSPR.live fails or rate limits,
and rate limits per IP.

```sh
npm run dev:full          # API on :8787 plus Vite on :5173 using it (VITE_API_BASE=http://localhost:8787)
npm run dev               # no server: the browser queries WSPR.live directly
```

Deploy as a single process: build the client with the proxy base URL, then start the server, which also serves `dist/`.

```sh
VITE_API_BASE=https://example.com npm run build   # the URL the proxy is served from (an empty value means direct mode)
npm start                      # PORT=8787 by default
```

| Variable | Where | Meaning |
| --- | --- | --- |
| `VITE_API_BASE` | build time | Proxy base URL. Unset: direct WSPR.live. Empty string does the same, so for same-origin use set it to the site URL. |
| `PORT` | server | Listen port (default 8787) |
| `CORS_ORIGIN` | server | `Access-Control-Allow-Origin` value (default `*`) |
| `TRUST_PROXY` | server | `1` to read the client IP from `X-Forwarded-For` (behind nginx, Caddy, etc.) |
| `RATE_LIMIT` | server | Requests per minute per IP (default 120) |
| `STATIC_DIR` | server | Built client to serve (default `dist/`) |

## Features

- Globe with arcs colored by band; brightness follows SNR; new arcs draw in with a ping at the receiver.
- Windows: 15m, 1h, 6h, 24h. Live mode refreshes on WSPR cycles (every 2 min for 15m/1h, every 6 min for 6h/24h). Click the Live pill to pause.
- Band chips with counts and share bars. Click toggles a band, Shift/Alt-click solos it.
- Stats: spots, unique TX/RX, longest path, activity sparkline.
- Hover stations or arcs for details; click a station (or feed row) to follow its TX and RX paths.
- Callsign search (press `/`). If the call is not in the sampled set, it is looked up in the window.

## How it stays light on the server and the browser

- Every query filters on `time` and `distance > 0` (self-spots dropped).
- Two small aggregate queries give exact counts for the whole window. The spot query then samples each band
  with `cityHash64(id) % N`, so the drawn set is stable between polls. Budget: about 3,500 spots, hard cap 4,500 arcs.
- All arcs are one `LineSegments` draw call with a custom shader (animation runs on the GPU). Stations and pings are `Points`.
- Hover uses screen-space picking over stations and arc midpoints, not raycasting.

## Layout

```
src/api.ts      queries, retry/backoff, sampling plan
src/globe.ts    globe.gl scene, arc/station/ping layers, picking
src/earth.ts    dotted-land texture and day/night globe shader
src/geo.ts      projection, great-circle arcs, subsolar point
src/bands.ts    band names and palette
src/main.ts     state, polling, panels, search, feed
src/format.ts   number/time formatting
```

## Known limits

- Arcs are a sample of the window (about 3.5k of up to millions). Counts and stats are exact.
- Lines are 1 px wide (WebGL limit); brightness and glow carry the emphasis.
- The server is shared and free: on 429/5xx the app retries with backoff and keeps the last data.
