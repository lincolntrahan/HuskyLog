/**
 * Export timeline with speed zones (DESIGN Appendix Q). The export covers
 * master time t0..t1; zones inside it play at another speed (0.25× slow
 * motion, 4× fast forward). Output time u runs from 0 to the output duration;
 * each output frame i shows master time outToMaster(i / fps).
 */
export interface SpeedZone { a: number; b: number; speed: number }
export interface Segment { a: number; b: number; speed: number; u0: number }

export const MIN_SPEED = 0.05, MAX_SPEED = 64;
const MIN_ZONE = 1e-3;

/** Zones sorted, clipped to t0..t1, without overlaps (later zones win where they overlap earlier ones). */
export function cleanZones(zones: SpeedZone[], t0 = -Infinity, t1 = Infinity): SpeedZone[] {
  let out: SpeedZone[] = [];
  for (const z0 of zones) {
    const z = { a: Math.max(t0, Math.min(z0.a, z0.b)), b: Math.min(t1, Math.max(z0.a, z0.b)), speed: Math.max(MIN_SPEED, Math.min(MAX_SPEED, z0.speed || 1)) };
    if (z.b - z.a < MIN_ZONE) continue;
    out = cutOut(out, z.a, z.b);
    out.push(z);
  }
  return out.sort((x, y) => x.a - y.a);
}

/** Removes a..b from the zones (splitting a zone that spans it). */
export function cutOut(zones: SpeedZone[], a: number, b: number): SpeedZone[] {
  const out: SpeedZone[] = [];
  for (const z of zones) {
    if (z.b <= a || z.a >= b) { out.push(z); continue; }
    if (z.a < a && a - z.a >= MIN_ZONE) out.push({ ...z, b: a });
    if (z.b > b && z.b - b >= MIN_ZONE) out.push({ ...z, a: b });
  }
  return out;
}

/** Adds a zone, replacing whatever it overlaps. */
export const addZone = (zones: SpeedZone[], z: SpeedZone): SpeedZone[] => cleanZones([...zones, z]);

/** The export as consecutive segments covering t0..t1 (speed 1 between zones), with each segment's output start. */
export function segments(t0: number, t1: number, zones: SpeedZone[]): Segment[] {
  const segs: Segment[] = [];
  let t = t0, u = 0;
  const push = (a: number, b: number, speed: number) => {
    if (b - a <= 0) return;
    segs.push({ a, b, speed, u0: u });
    u += (b - a) / speed;
  };
  for (const z of cleanZones(zones, t0, t1)) {
    push(t, z.a, 1);
    push(z.a, z.b, z.speed);
    t = z.b;
  }
  push(t, t1, 1);
  return segs;
}

/** Output length (s) of the export. */
export function outDuration(segs: Segment[]): number {
  const s = segs[segs.length - 1];
  return s ? s.u0 + (s.b - s.a) / s.speed : 0;
}

/** Master time shown at output time u. */
export function outToMaster(segs: Segment[], u: number): number {
  if (!segs.length) return 0;
  let lo = 0, hi = segs.length - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (segs[m]!.u0 <= u) lo = m; else hi = m - 1; }
  const s = segs[lo]!;
  return Math.max(s.a, Math.min(s.b, s.a + (u - s.u0) * s.speed));
}

/** Output time at which master time t is shown (clamped to the export). */
export function masterToOut(segs: Segment[], t: number): number {
  if (!segs.length) return 0;
  if (t <= segs[0]!.a) return 0;
  for (const s of segs) if (t <= s.b) return s.u0 + (t - s.a) / s.speed;
  return outDuration(segs);
}

/** True when every part plays at normal speed (audio can be kept). */
export const allNormal = (segs: Segment[]) => segs.every((s) => Math.abs(s.speed - 1) < 1e-9);
