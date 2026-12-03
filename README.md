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
It is not a SQL passthrough: it exposes typed endpoints (`/api/stats`, `/api/spots`, `/api/call`, `/api/station`, `/api/stationagg`, `/api/activity`, `/api/path`, `/api/balloon`) and builds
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

**Explore**
- Globe with arcs colored by band; brightness follows SNR; new arcs draw in with a ping at the receiver.
  Click or tap an arc (or a feed row) to pin a card with grids, SNR, distance, bearing and power.
- Windows: 15 min, 1 h, 6 h, 24 h. Live mode refreshes on WSPR cycles. Click the Live pill to pause.
- Band table: spots, longest path and a paths status per band (DX when 3 or more transmitters were heard over
  3,000 km). Click hides a band, double-click or the `only` button shows just that one, and pointing at a row
  previews it alone.
- Stats exclude callsigns starting with 0, 1 or Q (balloon telemetry and false decodes) from "longest path".
- The hero line says how many of the window's spots are drawn (an even sample per band). Totals are exact.
- Callsign search (press `/`), a `km | mi` toggle, a UTC clock, and a `?` card that explains the picture.
- The URL hash keeps the window, the solo band and the selected callsign (`#w=1h&b=14&c=VK6XT`), so a view can be shared.

**Station** (callsign saved on this device only). Who heard you and who you heard, over 6 h, 24 h or 7 d.
Totals, best DX and per-band counts come from a server-side aggregate (`/api/stationagg`), so they are exact even
when more than 3,000 spots exist. The globe, feed and polar plot use the latest 3,000 spots, and the panel says so.

**Space weather strip.** SFI and Kp from NOAA SWPC (fetched by the browser), plus spots per hour. Context only.

**Path explorer** (button in the controls). Band by UTC hour between two regions over 30 days, one aggregate query.
Brightness is a single hue (lightness carries the value); the current UTC hour is marked. Blank cells cannot tell a
closed path from no transmitters, so each filled cell reports how many transmitters were heard.

**Balloon tracker.** Enter a pico balloon callsign and band (optionally the two-character channel id, such as `06` or `Q6`).
It finds the regular WSPR message and the telemetry message two minutes later, decodes position, altitude, speed,
temperature and battery voltage, draws the track with altitude as height above the surface, and shows a card with the latest fix.

### Balloon protocol: what is verified

Implemented from the QRP Labs U4B and Traquito "Basic Telemetry" documents (`src/balloon.ts`).

- Verified: the decoder reproduces the Traquito published example exactly (`0Y6RLQ EI27 33` gives grid56 `XS`, 12,360 m,
  -28 C, 3.35 V, 72 kn, GPS valid), and encode and decode round-trip over 300 random messages.
- Verified live: for KR4OGH (20m, 2026-12-03) the decoded speeds agree with the speeds implied by consecutive positions
  (mean 69.3 kn reported against 69.9 kn from positions, over windows where speed was below the scale limit of 82 kn).
  Other flights decoded to plausible altitudes (11,880 to 14,100 m). This is a consistency check, not ground truth from a tracker.
- Not matched: the older QRP Labs S-4 example (`0C0QQE RG74 43`). Grid, altitude, speed and GPS agree, but the page lists
  36 C and 3.8 V and the decoder gives 38 C and 4.85 V. The voltage encoding was revised after that page, and the temperature gap is unexplained.
- Not specified in the sources I could read: the formula from a channel number (0 to 599) to start minute and frequency segment.
  So the form takes the callsign and band, finds the start minute from the callsign's own spots, and uses the optional
  `id13` (callsign characters 1 and 3) only to narrow which telemetry callsigns count. It does not accept a channel number.
- Extended telemetry (user-defined, GPS and tracker fields) is not decoded; such messages are skipped.
- Position is the centre of a 6-character grid square (about 6.5 by 4.6 km at mid-latitudes), shown as a point.
- Matching uses the receiver and a 12 Hz frequency tolerance between the two messages. A callsign that is not a balloon can match
  another flight by chance; the track keeps only the dominant channel id and drops jumps faster than 700 km/h, and a card with
  fewer than 3 fixes is marked low confidence. Voltage index 0 to 19 is read as 4.00 to 4.95 V and 20 to 39 as 3.00 to 3.95 V (the table in the Traquito page lists a 2.0 V base, which I could not reconcile; the published example, 3.35 V, does not exercise the wrapped half, so that half is unverified).

## How it stays light on the server and the browser

- Every query filters on `time` and `distance > 0` (self-spots dropped).
- Two small aggregate queries give exact counts for the whole window. The spot query then samples each band
  with `cityHash64(id) % N`, so the drawn set is stable between polls. Budget: about 3,500 spots, hard cap 4,500 arcs.
- All arcs are one `LineSegments` draw call with a custom shader (animation runs on the GPU). Stations and pings are `Points`.
- Hover uses screen-space picking over stations and arc midpoints, not raycasting.

## Layout

```
src/sql.ts       pure SQL builders and row parsers, shared with the server
src/api.ts       client queries (direct or through the proxy)
src/globe.ts     globe.gl scene, arc/station/ping/track layers, picking
src/balloon.ts   pico balloon telemetry decoder, matching and queries
src/station.ts   My station summaries and polar plot maths
src/path.ts      path explorer grid and color ramp
src/space.ts     NOAA space weather parsing
src/bands.ts     band names, palette and open/closed status
src/main.ts      state, polling, panels, search, feed
src/format.ts    number, time and unit formatting
server/app.ts    proxy routes: stats, spots, call, station, stationagg, activity, path, balloon
```

## Known limits

- Arcs are a sample of the window (about 3.5k of up to millions). Counts and stats are exact.
- Lines are 1 px wide (WebGL limit); brightness and glow carry the emphasis.
- The server is shared and free: on 429/5xx the app retries with backoff and keeps the last data.
