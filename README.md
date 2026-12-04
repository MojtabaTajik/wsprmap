# WSPR Map

Live worldwide [WSPR](https://wsprnet.org) radio propagation on an interactive 3D globe.

**Live: <https://wsprmap.com>**

![WSPR Map: arcs for one hour of WSPR spots on the globe](public/og.png)

Each arc is one report: a low-power beacon was decoded by a receiver somewhere else in a 2-minute cycle. Colour is the band,
brightness is signal strength, and the shaded half of the globe is night. Features: live Explore view, My station,
Path explorer, space weather strip and a pico balloon tracker (details below).

## Quick start

```sh
npm install
npm run dev      # http://localhost:5173, the browser queries WSPR.live directly
npm test         # unit tests
npm run build    # type-check + production build into dist/
npm run dev:full # optional: also start the cache proxy on :8787 and use it
```

Node 22 or newer.

## Architecture

```
browser (Vite + TypeScript + globe.gl/three.js)
   |  direct mode: SQL built in the browser           proxy mode: typed requests
   v                                                          v
WSPR.live (ClickHouse over HTTP)  <----------  optional Node cache proxy (server/)
```

- **Direct mode (`npm run dev`).** The browser builds its own queries and talks to WSPR.live and NOAA SWPC. Nothing else is needed to run it locally.
- **Cache proxy (production default).** A production build talks to the proxy on its own origin, so many visitors share a few upstream queries instead of each sending their own.
  It exposes typed endpoints, not SQL: every query is built on the server from whitelisted windows and sanitized callsigns.
  It caches by WSPR cycle, coalesces identical requests, serves stale data on upstream errors, keeps separate upstream budgets
  for the shared feeds and for user lookups, caps what one client can cause, and backs off for 10 minutes at most after a 429.
  It also serves the built client with a Content-Security-Policy and security headers.
- `src/sql.ts` and `src/balloon.ts` are shared by both modes, so the browser and the server run the same query and decode code.

## Cache proxy and deployment

`server/` is a small Node server with no framework. `npm start` compiles it to `dist-server/index.js` with esbuild and runs that.
Its typed endpoints are `/api/stats`, `/api/spots`, `/api/call`, `/api/station`, `/api/stationagg`, `/api/activity`, `/api/path` and `/api/balloon`.
The server builds every query itself from whitelisted windows and sanitized callsigns, so clients never send SQL.

Protection of the proxy and of WSPR.live:

- Client IP: behind a reverse proxy set `TRUST_PROXY=1` and `TRUST_PROXY_HOPS` (default 1) to the number of proxies that append to
  `X-Forwarded-For`. The address used is that many entries from the RIGHT, because everything to the left is client-controlled.
  Without `TRUST_PROXY` the header is ignored. IPv6 clients are limited by their /64.
- Limits: 120 requests/min per client overall; `/api/call`, `/api/station` and `/api/stationagg` share a stricter 20/min;
  `/api/path` and `/api/balloon` have 10/min. One client may cause 7 cache misses per minute (hits are free); beyond that it gets `429`.
  Upstream calls have two budgets: the shared feeds (`/api/stats`, `/api/spots`, `/api/activity`: 12/min, burst 24) and user lookups
  (30/min, burst 40), so a client that spends the lookup budget cannot starve the feeds. When a budget is spent the answer is `503`
  with `Retry-After`, or stale data when there is some. The server does not retry failed upstream queries.
- When WSPR.live answers 429 the server stops calling it for the time it asked (60 s if it did not say, at most 10 min) and serves stale data or `503`.
- Heavy queries (`/api/path`, `/api/balloon`) run 2 at a time with at most 10 waiting; a waiter gives up with `503` after 15 s.
  An upstream query is aborted when the last client waiting for it disconnects. A failing key is remembered for 15 s.
- The cache holds serialized responses, at most 96 MB, evicting the least recently used. Entries expire 15 s before the browser polls
  (browsers poll at 45 s past the cycle, the server at 30 s), so a client clock up to 15 s fast still gets the new cycle.
- Responses carry `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`. The page is served with a
  `Content-Security-Policy` (scripts from self only; connections to self, `db1.wspr.live` and `services.swpc.noaa.gov`; no framing).
  It was checked in Chrome with no violations, in report-only mode first and then enforced. Set `CSP_REPORT_ONLY=1` to trial a change,
  and `CSP_CONNECT` to add the proxy origin if the client was built with a `VITE_API_BASE` on another origin.
- `/api/health` returns only `{"ok":true}` (unless `DEBUG_CLIENT_IP=1`). Header and request timeouts are 15 s.

```sh
npm run dev:full          # API on :8787 plus Vite on :5173 using it (VITE_API_BASE=http://localhost:8787)
npm run dev               # no server: the browser queries WSPR.live directly
```

Deploy as a single process: build the client and the server, then start the server, which also serves `dist/`.
A production build talks to the proxy on the same origin by default, so no build variable is needed.
`npm run dev` still queries WSPR.live directly with no setup.

```sh
npm run build && npm run build:server
node dist-server/index.js      # PORT=8787 by default
```

| Variable | Where | Meaning |
| --- | --- | --- |
| `VITE_API_BASE` | build time | Unset: a production build uses the same-origin proxy and `npm run dev` queries WSPR.live directly. A URL: that proxy. Empty string: same-origin proxy, also in dev. `direct`: query WSPR.live from the browser, also in a production build (for static hosting). |
| `PORT` | server | Listen port (default 8787) |
| `CORS_ORIGIN` | server | `Access-Control-Allow-Origin` value (default `*`). In production set it to the site origin, for example `CORS_ORIGIN=https://wsprmap.com`. |
| `TRUST_PROXY` | server | `1` to read the client IP from `X-Forwarded-For` (behind nginx, Caddy, etc.) |
| `CLIENT_IP_HEADER` | server | Header the edge proxy sets to the client IP, for example `x-real-ip` on Railway. Takes precedence over `TRUST_PROXY`. Use it only when the proxy overwrites that header. A missing or invalid value falls back to the socket address. |
| `DEBUG_CLIENT_IP` | server | `1` makes `/api/health` also return the client key derived for the caller and the `x-real-ip` / `x-forwarded-for` values it sent. Off by default; turn it off after checking. |
| `TRUST_PROXY_HOPS` | server | Proxies that append to `X-Forwarded-For` (default 1). The client IP is that many entries from the right. |
| `CSP_REPORT_ONLY` | server | `1` sends the CSP as `Content-Security-Policy-Report-Only` |
| `CSP_CONNECT` | server | Extra `connect-src` origins, comma separated |
| `RATE_LIMIT` | server | Requests per minute per IP (default 120) |
| `STATIC_DIR` | server | Built client to serve (default `dist/`) |

## Deploy on Railway

The repo has a `railway.json`. Railway builds with Railpack. Railpack installs the dependencies itself, then the build command runs
(`npm install --include=dev --no-audit --no-fund && npm run build && npm run build:server`). The build command must not use `npm ci`:
`npm ci` deletes `node_modules`, and Railpack mounts `node_modules/.cache` as a cache, so the delete fails with EBUSY. `npm install` does not delete it.
The `--include=dev` is a no-op when the dev dependencies are already there and keeps the build working if they were skipped.
The service starts `node dist-server/index.js` and checks `/api/health`. The Node version comes from `engines.node` (22 or newer) and `.nvmrc`.
`railway.json` ("config as code") is marked deprecated by Railway but is supported for existing services until 2027-01-01.

**Keep one replica.** The cache, the rate limits and the upstream budgets live in the memory of one process.
Two replicas would each allow the full budget and cache separately. Do not add replicas or multi-region copies.

1. In Railway, **New Project > Deploy from GitHub repo**, and pick `MojtabaTajik/wsprmap`. Railway reads `railway.json`.
2. Under **Variables**, set:

   | Variable | Value |
   | --- | --- |
   | `CORS_ORIGIN` | `https://wsprmap.com` |
   | `CLIENT_IP_HEADER` | `x-real-ip` |
   | `DEBUG_CLIENT_IP` | `1` (only for the first check, then delete it) |

   Do not set `TRUST_PROXY` together with `CLIENT_IP_HEADER`. `CSP_CONNECT` is not needed, because the client and the API share an origin.
   `PORT` is set by Railway. Optional: `RAILPACK_NODE_VERSION=22` to pin the Node version.
3. **Settings > Networking > Public Networking > + Custom Domain**: add `wsprmap.com`, then add `www.wsprmap.com` separately
   (Railway treats `www` as its own domain). For each, Railway shows a CNAME target (an `*.up.railway.app` host) and a TXT
   verification record. Create **both** records at your DNS provider exactly as shown; the domain does not verify with only the CNAME.
4. DNS at the registrar:
   - `www`: a CNAME to the host Railway shows, plus the TXT record.
   - Apex `wsprmap.com`: a CNAME is not allowed at the apex by plain DNS. Use a record type your provider offers for it: CNAME flattening
     (Cloudflare), ALIAS or ANAME (DNSimple, bunny.net and others). Providers without that (Route 53, Azure DNS, GoDaddy and others) cannot do it;
     move the nameservers to Cloudflare and add the CNAME there. If you proxy through Cloudflare, use SSL/TLS mode **Full** (not Full strict),
     and note that behind a CDN `x-real-ip` can show the CDN's address instead of the visitor's (see below).
   - Certificates are issued by Railway (Let's Encrypt) once DNS verifies, usually within an hour. DNS changes can take up to 72 hours.
5. Verify (replace the host with the Railway URL until the domain works):

   ```sh
   curl -s https://wsprmap.com/api/health                      # {"ok":true,"client":{...}} while DEBUG_CLIENT_IP=1
   curl -sI https://wsprmap.com/ | grep -i content-security    # the CSP header
   curl -sI "https://wsprmap.com/api/stats?window=1h" | grep -i x-cache   # MISS
   curl -sI "https://wsprmap.com/api/stats?window=1h" | grep -i x-cache   # HIT on the repeat
   ```

   In the health answer, `client.ip` must be your own public address (check it against what a "what is my IP" page says) and
   `client.key` the same address (IPv6 shows as a /64). If it shows a Railway or CDN address, or `x-real-ip` is null, do not use
   `CLIENT_IP_HEADER=x-real-ip`: see the next section.
6. **Turn the diagnostic off:** delete `DEBUG_CLIENT_IP` in Railway (or set it to `0`) and redeploy; `/api/health` goes back to `{"ok":true}`.

### Which header gives the client IP on Railway

Railway's [specs and limits page](https://docs.railway.com/networking/public-networking/specs-and-limits) lists `X-Real-IP` as the header
"for identifying client's remote IP". It does not document `X-Forwarded-For`. Railway staff answers in the
[support forum](https://station.railway.com/questions/which-header-should-i-rely-on-for-real-c-d78a6f96) disagree on whether the edge strips or appends to
`X-Forwarded-For` and say the hop count is not fixed, so the `TRUST_PROXY_HOPS` approach (a fixed number of entries from the right) is not safe there.
Several answers say the edge replaces a client-sent `X-Real-IP`, and one community test confirmed it. That is why the setup uses `CLIENT_IP_HEADER=x-real-ip`.
This is not a written guarantee, which is why the first deploy checks it with `DEBUG_CLIENT_IP`: send your own `X-Real-IP: 1.2.3.4` to the
Railway URL and confirm `client.ip` is still your real address.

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

**Balloon tracker.** Enter a pico balloon callsign and band, and ideally the channel number (0 to 599) the tracker is set to.
The channel gives the start minute, the frequency lane and the two-character channel id, so tracking is faster and more reliable;
without it the start minute is found from the callsign's spots. The tracker pairs the regular WSPR message with the telemetry message two minutes later,
decodes position, altitude, speed, temperature and battery voltage, draws the track with altitude as height above the surface, and shows a card with the latest fix.
The period is the last 1, 3 or 7 days, or a range of UTC dates, so past flights can be viewed. A link in the style of the Traquito flight search opens a flight directly:
`https://wsprmap.com/?band=20m&channel=7&callsign=KM4VXF&dtGte=2025-11-08&dtLte=2025-11-22`. The Balloon tab keeps the same state in the URL hash
(`#v=balloon&call=KM4VXF&band=20m&channel=7&from=2025-11-08&to=2025-11-22`), so the address bar can be shared.

### Balloon protocol and checks

Implemented from the QRP Labs U4B and Traquito "Basic Telemetry" documents (`src/balloon.ts`) and the Traquito channel scheme (`src/channel.ts`).

**Channel map.** `channelDetails(band, channel)` returns the id13, the start minute and the 40 Hz lane for a band and a channel from 0 to 599.
The channel scheme is Traquito's ([channel map help](https://traquito.github.io/channelmap/help/), [channels](https://traquito.github.io/pro/telemetry/channels/)).
`src/channel.ts` is an independent implementation of the layout those pages describe. The tests pin the example published on the
[channel map API page](https://traquito.github.io/pro/telemetry/code/channelmap/) (20m, channel 123: id13 06, minute 4, 14097020 Hz) and three flights whose
channel was confirmed on live data (10m channel 138, 20m channel 316, 30m channel 77).

**Decoder against references.** The decoder was checked against SondeHub and Traquito tracks for five flights (GOL11/SQ9GOL on 10m, KJ6MEL-6 on 20m, KJ6MEL-107 on 30m,
WF9DHS-253 on 20m, AE4ZZ-30 on 20m). Across 101 matched fixes, position, altitude and speed were identical to the references. The temperature and voltage
differences come from the references' own calibration: SondeHub's sp0lnd reports temperature 1 degree C low, and the goltech tracker uses the old `3.00 + 0.05 * index`
voltage mapping. `src/balloon.real.test.ts` repeats the position and altitude comparison on recorded WSPR.live rows. `npx tsx scripts/balloon-fixtures.mts` records them again (about 20 queries); the tests only answer the exact SQL that was recorded, so a change to a query needs new fixtures.
For KM4VXF (20m, channel 7, 2025-11-08 to 2025-11-22) 33 of the 34 telemetry rows of the Traquito dashboard were decoded with the same altitude (within 0.5 ft of rounding),
the same temperature (within 0.4 F), the same voltage and the same speed.

Other published checks:

- The decoder reproduces the Traquito published example exactly (`0Y6RLQ EI27 33` gives grid56 `XS`, 12,360 m, -28 C, 3.35 V, 72 kn, GPS valid),
  and encode and decode round-trip over 300 random messages.
- For KR4OGH (20m, 2026-12-03) the decoded speeds agree with the speeds implied by consecutive positions
  (mean 69.3 kn reported against 69.9 kn from positions, over windows where speed was below the scale limit of 82 kn).
- S-4 example (`0C0QQE RG74 43`, qrp-labs.com/flights/s4.html, 2015): grid, altitude, speed and GPS agree, and the decoder gives
  38 C and 4.85 V against the page's 36 C and 3.8 V. The page's 36 C contradicts its own formula (index 88 is 38 C), and its voltage used the old mapping.

**How tracking works.**

- With a channel, the regular query reads only that start minute, and the telemetry query reads only that minute plus two and the channel's id13.
  Without one, the regular query reads all minutes. Every even minute with at least 3 distinct transmit times is a candidate, one telemetry query covers all candidates
  (limited to receivers that heard the callsign), and the minute with the most decoded fixes is used. A callsign that flies several balloons on one band (KJ6MEL on 20m
  has four start minutes) cannot be told apart this way, so the card lists the other minutes and asks for the channel.
- A telemetry message belongs to the flight when a receiver reported both messages within 12 Hz of each other. Calibration errors are the same for both messages,
  so a receiver that is 169 Hz off still matches. The query has no frequency window; a regular message outside the lane counts when its receiver also reported
  telemetry that matches it.
- Without an id13, the first pass finds the dominant id13 and a second pass over the same rows keeps only that id13, so other flights' telemetry cannot take slots.
- With the id13 known (from the channel, the form, or the first pass), a slot where no receiver heard both messages still gives a fix when it holds exactly one
  decodable telemetry message within 20 Hz of the lane centre, after correcting for that receiver's own offset. The receiver needs an offset measured on this flight
  (from a slot where it did report both messages): lanes of one id13 and minute are only 40 Hz apart, so an uncalibrated receiver could be hearing the next lane's flight.
  The track marks these fixes (`single`).
- Telemetry heard without its regular message has no 4-character grid. It is placed on the grid of the nearest fix within 10 minutes: of the 3 x 3 grids around that fix,
  the one whose position is nearest, accepted only when it is within 45 km and under half the grid spacing at that latitude (grids are 111 km tall and 222 km times the cosine of the latitude wide),
  so only one grid can fit. The same lane rule as above applies. These fixes are marked `anchored`. On GOL11, 3 such positions matched SondeHub exactly.
- A date range reads telemetry up to 2 minutes past its last day, so a regular message at 23:58 keeps its telemetry; telemetry at 00:00 of the first day, whose regular message is outside the range, is not counted.
- The track keeps the dominant channel id and drops jumps faster than 700 km/h. A card with fewer than 3 fixes is marked low confidence.
- A temperature index of 90 or 91 is above the 39 C top of the scale. Position and altitude of such a message are valid, so the fix is kept and the temperature shows as "40 C or more".
- Voltage index 0 to 19 is read as 4.00 to 4.95 V and 20 to 39 as 3.00 to 3.95 V (the voltage table runs 2.0 to 3.95 V and wraps, and Traquito selects the 3.0 to 4.95 V window).
- Position is the centre of a 6-character grid square (about 6.5 by 4.6 km at mid-latitudes), shown as a point.
- Extended telemetry (user-defined, GPS and tracker fields) is not decoded; such messages are skipped.

**Date range and limits.** `/api/balloon` takes `call`, `band`, optional `channel` (0 to 599) or `id13`, and either `days` (1, 3 or 7, the old parameter) or `from` and `to`
(UTC dates, year-month-day, both ends included; `to` defaults to today). The server checks that `from` is not after `to`, that `to` is not in the future, and that `from`
is not before 2008-01-01. A channel that disagrees with a given id13 is refused. The longest range is 7 days without a channel and 365 days with one: with a channel the
queries are narrow (callsign, one minute, one id13), without it they read every minute and every telemetry-shaped callsign.
Measured on WSPR.live (rows read and time from the `X-ClickHouse-Summary` header):

| Query | Rows read | Time | Rows returned |
| --- | --- | --- | --- |
| KM4VXF 20m, channel 7, 14 days: regular + telemetry | 24M + 23M | 43 ms + 99 ms | 812 + 1,030 |
| KM4VXF 20m, channel 7, 60 days | 118M + 105M | 244 ms + 435 ms | 1,042 + 4,513 |
| KJ6MEL-6 20m, channel 316, 30 days (a busy flight) | 56M + 56M | 171 ms + 188 ms | 8,699 + 7,059 |
| GOL11 10m, channel 138, 30 days | 5M + 5M | 60 ms + 32 ms | 5,000 + 5,060 |
| KJ6MEL 20m, no channel, 7 days, 4 candidate minutes | 11M + 16M | 276 ms + 272 ms | 10,234 + 120,000 (limit hit; 157,683 rows exist within 300 Hz of the band) |

Cost grows with the number of days read (about 1.7 million spots a day over all bands, read for every query because `time` is the only filter that prunes).
A channel query is narrow, so a long range stays affordable. A year on a busy band such as 20m takes a few seconds (KM4VXF 20m, channel 7, 360 days: two queries of 1.3 to 3 s each, every one reading about 655M rows, 11,000 telemetry rows); a quieter flight such as SQ9GOL on 10m takes under a second. Without a channel a callsign with several balloons can
exceed the telemetry row limit even at 7 days; the card then says the result is cut off. A frequency window does not help: nearly every row lies within 300 Hz of the band, and a narrower
window would drop receivers with large calibration errors.
Row limits are 40,000 (regular) and 120,000 (telemetry) for ranges up to 30 days, and 150,000 and 250,000 for longer ranges (a busy flight sends about 290 regular rows a day), newest rows first. If a limit is hit the card says so, and the oldest part of the range is missing.
A range that ended more than 2 days ago cannot change (late uploads included), so the proxy caches it for 24 hours and the page stops polling it for a day. A range that touches
the last 2 days is cached for 3 minutes, or for 28 minutes when it is longer than 30 days, and the page polls every 10 minutes, or every 30 minutes for ranges over 30 days. The cache entry expires 2 minutes before the next poll, so each poll gets fresh data. A client may cause 3 cache misses on ranges over 30 days every 10 minutes; cache hits do not count. The cache key holds the call, band, channel, id13 and the days or the dates. The two queries of a request share the heavy-query
semaphore, per-IP limits and upstream budget of the other lookups.

**Not verified.**

- The start-minute rotation was checked on 10m, 20m and 30m only (plus the published 20m example). The other bands use the same rule, with a rotation that depends on the band's
  place in the list. 2190m, 40m, 12m, 70cm, 80m, 17m, 4m, 60m, 15m and 2m use rotation values that no real flight has confirmed yet.
- Positions were compared with SondeHub and Traquito for five flights over a few days and for one older flight. Other bands, other trackers and non-standard timing were not.
- Phones, Safari and Firefox were not tried.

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
src/balloon.ts   pico balloon telemetry decoder, matching, parameters and queries
src/channel.ts   balloon channel map (band + channel -> id13, start minute, lane)
src/station.ts   My station summaries and polar plot maths
src/path.ts      path explorer grid and color ramp
src/space.ts     NOAA space weather parsing
src/bands.ts     band names, palette and open/closed status
src/main.ts      state, polling, panels, search, feed
src/format.ts    number, time and unit formatting
server/app.ts    proxy routes: stats, spots, call, station, stationagg, activity, path, balloon
```

## Data credits

- Spots: [WSPR.live](https://wspr.live), a public ClickHouse mirror of the [WSPRnet](https://wsprnet.org) database. Spots are reported by volunteer stations.
- Space weather (solar flux and Kp): [NOAA Space Weather Prediction Center](https://www.swpc.noaa.gov/).
- Balloon telemetry decoding follows the [QRP Labs U4B](https://qrp-labs.com/u4b) and [Traquito](https://traquito.github.io/pro/telemetry/) "Basic Telemetry" descriptions. The channel map (`src/channel.ts`) implements the scheme described by [Traquito](https://traquito.github.io/channelmap/help/); the track checks used positions from [SondeHub](https://sondehub.org).
- Country outlines: [world-atlas](https://github.com/topojson/world-atlas) (Natural Earth).

## Limitations

- The globe draws a sample of the spots (about 3,500, an even sample per band). Totals and the band table are exact.
- The station view's globe, feed and polar plot use the latest 3,000 spots; its totals are exact.
- Balloon tracking does not decode extended telemetry. Without a channel number, a callsign that flies several balloons on one band is tracked as one of them. A callsign that is not a balloon can match another flight by chance; the card then shows low confidence.
- Positions are grid-square centres, so they are accurate to a few kilometres at best.
- Tested in desktop Chrome and with unit tests. Not tested on real phones or in Safari and Firefox; the layout was only checked at narrow widths in a desktop browser.
- The proxy keeps its cache in memory in one process. There is no persistence and no horizontal scaling.
- Lines are 1 px wide (a WebGL limit); brightness and glow carry the emphasis.
- WSPR.live is an unofficial mirror and can be slow or rate limit; the app shows stale data or a message when that happens.

## Author

Moji Tajik. [GitHub](https://github.com/MojtabaTajik), [LinkedIn](https://www.linkedin.com/in/mojitajik/).

Licensed under the [MIT License](LICENSE).
