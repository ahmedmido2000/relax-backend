export type Ring = [number, number][];

/** Ray casting: is [lng, lat] inside the ring? Points on the edge may go either way (fine for pricing). */
export function pointInRing(lng: number, lat: number, ring: Ring): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]!;
    const [xj, yj] = ring[j]!;
    if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** A usable ring: 3–500 finite [lng, lat] pairs in range. A closing point equal to the first is dropped. */
export function cleanRing(raw: unknown): Ring | null {
  if (!Array.isArray(raw)) return null;
  const pts = raw.filter((p): p is [number, number] => Array.isArray(p) && p.length === 2 && p.every((n) => typeof n === 'number' && Number.isFinite(n)));
  if (pts.length !== raw.length) return null;
  if (pts.length > 1 && pts[0]![0] === pts.at(-1)![0] && pts[0]![1] === pts.at(-1)![1]) pts.pop();
  if (pts.length < 3 || pts.length > 500) return null;
  if (pts.some(([lng, lat]) => lng < -180 || lng > 180 || lat < -90 || lat > 90)) return null;
  return pts.map(([a, b]) => [a, b]);
}
