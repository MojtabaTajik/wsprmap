export const GLOBE_RADIUS = 100;
const D2R = Math.PI / 180;

/** Same convention as three-globe's polar2Cartesian, so custom layers line up with the globe. */
export function toCartesian(lat: number, lon: number, r = GLOBE_RADIUS): [number, number, number] {
  const phi = (90 - lat) * D2R;
  const theta = (90 - lon) * D2R;
  return [r * Math.sin(phi) * Math.cos(theta), r * Math.cos(phi), r * Math.sin(phi) * Math.sin(theta)];
}

/**
 * Great-circle arc from A to B as `segments + 1` xyz points, lifted off the
 * surface by a sine envelope of height `peak` (fraction of the globe radius).
 */
export function arcPoints(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
  segments: number,
  peak: number,
): Float32Array {
  const a = toCartesian(lat1, lon1, 1);
  const b = toCartesian(lat2, lon2, 1);
  const dot = Math.min(1, Math.max(-1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]));
  const omega = Math.acos(dot);
  const sinO = Math.sin(omega);
  const out = new Float32Array((segments + 1) * 3);
  for (let i = 0; i <= segments; i++) {
    const t = i / segments;
    let ka: number;
    let kb: number;
    if (sinO < 1e-6 && dot < 0) {
      // Antipodal: every great circle works, so rotate A about any perpendicular axis.
      const h: [number, number, number] = Math.abs(a[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
      let ax = a[1] * h[2] - a[2] * h[1];
      let ay = a[2] * h[0] - a[0] * h[2];
      let az = a[0] * h[1] - a[1] * h[0];
      const al = Math.hypot(ax, ay, az);
      ax /= al;
      ay /= al;
      az /= al;
      const c = Math.cos(t * Math.PI);
      const sn = Math.sin(t * Math.PI);
      const x = a[0] * c + (ay * a[2] - az * a[1]) * sn;
      const y = a[1] * c + (az * a[0] - ax * a[2]) * sn;
      const z = a[2] * c + (ax * a[1] - ay * a[0]) * sn;
      const r = GLOBE_RADIUS * (1.003 + peak * Math.sin(Math.PI * t));
      out[i * 3] = x * r;
      out[i * 3 + 1] = y * r;
      out[i * 3 + 2] = z * r;
      continue;
    }
    if (sinO < 1e-6) {
      ka = 1 - t;
      kb = t;
    } else {
      ka = Math.sin((1 - t) * omega) / sinO;
      kb = Math.sin(t * omega) / sinO;
    }
    const x = ka * a[0] + kb * b[0];
    const y = ka * a[1] + kb * b[1];
    const z = ka * a[2] + kb * b[2];
    const len = Math.hypot(x, y, z) || 1;
    const r = GLOBE_RADIUS * (1.003 + peak * Math.sin(Math.PI * t));
    out[i * 3] = (x / len) * r;
    out[i * 3 + 1] = (y / len) * r;
    out[i * 3 + 2] = (z / len) * r;
  }
  return out;
}

/** Subsolar point (where the sun is at zenith) for a given instant. Accurate to about a degree. */
export function subsolarPoint(date: Date): { lat: number; lon: number } {
  const start = Date.UTC(date.getUTCFullYear(), 0, 0);
  const day = (date.getTime() - start) / 86400000;
  const decl = -23.44 * Math.cos(((2 * Math.PI) / 365) * (day + 10));
  const B = ((2 * Math.PI) / 364) * (day - 81);
  const eotMin = 9.87 * Math.sin(2 * B) - 7.53 * Math.cos(B) - 1.5 * Math.sin(B);
  const hours = date.getUTCHours() + date.getUTCMinutes() / 60 + date.getUTCSeconds() / 3600;
  let lon = -15 * (hours - 12 + eotMin / 60);
  lon = ((((lon + 180) % 360) + 360) % 360) - 180;
  return { lat: decl, lon };
}

/** Points of a small circle of `distKm` radius around a centre, as xyz just above the surface. */
export function circlePoints(lat: number, lon: number, distKm: number, n = 128, alt = 1.002): Float32Array {
  const ang = distKm / 6371;
  const la = lat * D2R;
  const lo = lon * D2R;
  const out = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const brg = (i / n) * Math.PI * 2;
    const lat2 = Math.asin(Math.sin(la) * Math.cos(ang) + Math.cos(la) * Math.sin(ang) * Math.cos(brg));
    const lon2 = lo + Math.atan2(Math.sin(brg) * Math.sin(ang) * Math.cos(la), Math.cos(ang) - Math.sin(la) * Math.sin(lat2));
    out.set(toCartesian(lat2 / D2R, lon2 / D2R, GLOBE_RADIUS * alt), i * 3);
  }
  return out;
}

/** Inverse of toCartesian. */
export function fromCartesian(x: number, y: number, z: number): { lat: number; lon: number } {
  const r = Math.hypot(x, y, z) || 1;
  const lat = Math.asin(Math.max(-1, Math.min(1, y / r))) / D2R;
  let lon = 90 - Math.atan2(z, x) / D2R;
  lon = ((((lon + 180) % 360) + 360) % 360) - 180;
  return { lat, lon };
}

/** Great-circle distance in km. */
export function distanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const a = Math.sin(((lat2 - lat1) * D2R) / 2) ** 2 + Math.cos(lat1 * D2R) * Math.cos(lat2 * D2R) * Math.sin(((lon2 - lon1) * D2R) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(a)));
}
