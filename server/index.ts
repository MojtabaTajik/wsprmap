import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { query } from '../src/upstream';
import { createApp } from './app';
import { clientIp, clientIpFromHeader } from './ip';
import { csp, SECURITY_HEADERS, serveStatic } from './static';

// Environment:
//   PORT          listen port (default 8787)
//   CORS_ORIGIN   Access-Control-Allow-Origin value (default *)
//   CORS_ORIGIN   in production set this to the site origin (https://example.com), not *
//   TRUST_PROXY   set to 1 when behind a reverse proxy that appends to X-Forwarded-For
//   TRUST_PROXY_HOPS  how many proxies append to it (default 1). The client IP is the entry that many places
//                 from the RIGHT, because everything further left is client-controlled.
//   CLIENT_IP_HEADER  name of a header the edge proxy sets to the client IP (Railway: x-real-ip). Takes precedence
//                 over TRUST_PROXY. Use it only when the proxy overwrites that header.
//   DEBUG_CLIENT_IP  1 makes /api/health also return the client key this server derived for the caller. Off by default.
//   CSP_REPORT_ONLY  set to 1 to send the policy as Content-Security-Policy-Report-Only
//   CSP_CONNECT   extra connect-src origins, comma separated (the proxy origin if it is not this server)
//   RATE_LIMIT    requests per minute per IP (default 120)
//   STATIC_DIR    built client to serve (default ../dist)
const port = Number(process.env.PORT ?? 8787);
const ipHeader = process.env.CLIENT_IP_HEADER?.trim().toLowerCase() || '';
const hops = process.env.TRUST_PROXY === '1' ? Math.max(1, Number(process.env.TRUST_PROXY_HOPS ?? 1) || 1) : 0;
const cspHeader = { [process.env.CSP_REPORT_ONLY === '1' ? 'content-security-policy-report-only' : 'content-security-policy']: csp((process.env.CSP_CONNECT ?? '').split(',').map((x) => x.trim()).filter(Boolean)) };
const staticDir = process.env.STATIC_DIR ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');

const app = createApp({
  // No retries here: a retry would be an upstream call outside the token buckets.
  upstream: (sql, signal) => query(sql, signal, { retries: [], timeoutMs: 25000 }),
  rateLimit: { max: Number(process.env.RATE_LIMIT ?? 120), windowMs: 60000 },
  corsOrigin: process.env.CORS_ORIGIN,
  debugClientIp: process.env.DEBUG_CLIENT_IP === '1',
});

const server = createServer(async (req, res) => {
  const abort = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) abort.abort(); // the client left: stop work nobody waits for
  });
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const fwd = req.headers['x-forwarded-for'];
    const remote = req.socket.remoteAddress ?? 'unknown';
    const one = (h: string | string[] | undefined) => (Array.isArray(h) ? h.join(',') : h);
    const ip = ipHeader ? clientIpFromHeader(remote, one(req.headers[ipHeader])) : clientIp(remote, one(fwd), hops);
    const request = new Request(url, { method: req.method, headers: req.headers as Record<string, string>, signal: abort.signal });
    let response: Response | null;
    if (url.pathname.startsWith('/api/')) response = await app.handle(request, ip);
    else if (existsSync(staticDir) && (req.method === 'GET' || req.method === 'HEAD')) response = await serveStatic(staticDir, url.pathname, cspHeader);
    else response = new Response('WSPR Map API server. Build the client (npm run build) to serve the UI from here.', { status: 404, headers: SECURITY_HEADERS });
    response ??= new Response('Not found', { status: 404, headers: SECURITY_HEADERS });
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(req.method === 'HEAD' ? undefined : Buffer.from(await response.arrayBuffer()));
  } catch (err) {
    console.error(err);
    if (!res.headersSent) res.writeHead(500, SECURITY_HEADERS);
    res.end('Internal error');
  }
});
// Slow-header and slow-body connections must not pile up.
server.headersTimeout = 15000;
server.requestTimeout = 15000;
setInterval(() => app.sweep(), 30000).unref();
server.listen(port, () => console.log(`WSPR Map server on http://localhost:${port}`));
