import type { Spot } from './sql';

/** Newest cycle first. Spots of one cycle share a timestamp, so the longest paths lead inside each cycle. */
export function feedOrder(a: Spot, b: Spot): number {
  return b.t - a.t || b.dist - a.dist;
}

export const DX_KM = 3000;
