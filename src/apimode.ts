/**
 * Where the client gets its data.
 *  - VITE_API_BASE unset: a production build uses the cache proxy on the same origin (the server also serves the
 *    client), `npm run dev` queries WSPR.live directly so it works with no setup.
 *  - VITE_API_BASE=https://host: that proxy. Empty string: same-origin proxy, also in dev.
 *  - VITE_API_BASE=direct: query WSPR.live from the browser, also in a production build (static hosting).
 */
export function resolveApiMode(raw: string | undefined, prod: boolean): { base: string; proxy: boolean } {
  const v = raw?.trim();
  if (v === 'direct') return { base: '', proxy: false };
  if (v === undefined) return { base: '', proxy: prod };
  return { base: v.replace(/\/+$/, ''), proxy: true };
}
