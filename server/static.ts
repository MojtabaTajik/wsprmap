import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

export const SECURITY_HEADERS = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' } as const;

/**
 * Content Security Policy for the page. The client talks to this server (same origin), or directly to
 * WSPR.live and NOAA SWPC. Styles need 'unsafe-inline' because the client sets style attributes. `extraConnect`
 * adds the proxy origin when the client was built with a VITE_API_BASE on another origin.
 */
export function csp(extraConnect: string[] = []): string {
  const connect = ["'self'", 'https://db1.wspr.live', 'https://services.swpc.noaa.gov', ...extraConnect];
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    `connect-src ${connect.join(' ')}`,
    "font-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/** Serve files from `root` with SPA fallback to index.html. Refuses paths that escape `root`. */
export async function serveStatic(root: string, pathname: string, extra: Record<string, string> = {}): Promise<Response | null> {
  const base = resolve(root);
  let rel: string;
  try {
    rel = normalize(decodeURIComponent(pathname));
  } catch {
    return new Response('Bad request', { status: 400, headers: SECURITY_HEADERS });
  }
  let file = join(base, rel);
  if (file !== base && !file.startsWith(base + sep)) return new Response('Forbidden', { status: 403 });
  try {
    if ((await stat(file)).isDirectory()) file = join(file, 'index.html');
    await stat(file);
  } catch {
    if (extname(rel)) return new Response('Not found', { status: 404 });
    file = join(base, 'index.html');
  }
  try {
    const body = await readFile(file);
    const hashed = file.includes(`${sep}assets${sep}`);
    return new Response(body, {
      headers: { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache', ...SECURITY_HEADERS, ...extra },
    });
  } catch {
    return null;
  }
}
