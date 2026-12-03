import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { query } from '../src/upstream';
import { createApp } from './app';
import { serveStatic } from './static';

// Environment:
//   PORT          listen port (default 8787)
//   CORS_ORIGIN   Access-Control-Allow-Origin value (default *)
//   TRUST_PROXY   set to 1 when behind a reverse proxy that sets X-Forwarded-For
//   RATE_LIMIT    requests per minute per IP (default 120)
//   STATIC_DIR    built client to serve (default ../dist)
const port = Number(process.env.PORT ?? 8787);
const trustProxy = process.env.TRUST_PROXY === '1';
const staticDir = process.env.STATIC_DIR ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');

const app = createApp({
  // One retry at most: the server should be gentler with WSPR.live than a browser is.
  upstream: (sql, signal) => query(sql, signal, { retries: [2000], timeoutMs: 25000 }),
  rateLimit: { max: Number(process.env.RATE_LIMIT ?? 120), windowMs: 60000 },
  corsOrigin: process.env.CORS_ORIGIN,
});

createServer(async (req, res) => {
  try {
    const origin = `http://${req.headers.host ?? 'localhost'}`;
    const url = new URL(req.url ?? '/', origin);
    let ip = req.socket.remoteAddress ?? 'unknown';
    if (trustProxy) {
      const fwd = req.headers['x-forwarded-for'];
      const first = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(',')[0]?.trim();
      if (first) ip = first;
    }
    const request = new Request(url, { method: req.method, headers: req.headers as Record<string, string> });
    let response: Response | null;
    if (url.pathname.startsWith('/api/')) response = await app.handle(request, ip);
    else if (existsSync(staticDir) && (req.method === 'GET' || req.method === 'HEAD')) response = await serveStatic(staticDir, url.pathname);
    else response = new Response('Skywave API server. Build the client (npm run build) to serve the UI from here.', { status: 404 });
    response ??= new Response('Not found', { status: 404 });
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (err) {
    console.error(err);
    res.writeHead(500).end('Internal error');
  }
}).listen(port, () => console.log(`Skywave server on http://localhost:${port}`));
