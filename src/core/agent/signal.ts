import { lowerBound, upperBound } from '../series/series';
import { smooth } from '../timesync/snap';

/**
 * Signal helpers for the MCP tools (docs/MCP.md): where a condition holds,
 * crossings of a level, and sound onsets in an audio envelope.
 */

/** Intervals where v is true (non-zero, not NaN). A gap longer than maxGap between samples ends an interval. */
export function trueIntervals(t: ArrayLike<number>, v: ArrayLike<number>, opts: { minDuration?: number; mergeGap?: number; maxGap?: number } = {}): [number, number][] {
  const out: [number, number][] = [];
  const maxGap = opts.maxGap ?? Infinity;
  let start: number | null = null, last = NaN;
  for (let i = 0; i < t.length; i++) {
    const on = !Number.isNaN(v[i]!) && v[i] !== 0;
    const ti = t[i]!;
    if (start !== null && ti - last > maxGap) { out.push([start, last]); start = null; }
    if (on && start === null) start = ti;
    else if (!on && start !== null) { out.push([start, ti]); start = null; }
    last = ti;
  }
  if (start !== null) out.push([start, last]);
  // Merge close ones, then drop short ones.
  const merged: [number, number][] = [];
  for (const iv of out) {
    const prev = merged[merged.length - 1];
    if (prev && iv[0] - prev[1] <= (opts.mergeGap ?? 0)) prev[1] = Math.max(prev[1], iv[1]);
    else merged.push([iv[0], iv[1]]);
  }
  return merged.filter(([a, b]) => b - a >= (opts.minDuration ?? 0));
}

/** Value at percentile p (0–1) of the finite samples in [i0, i1). */
export function percentile(v: ArrayLike<number>, p: number, i0 = 0, i1 = v.length): number {
  const xs: number[] = [];
  for (let i = i0; i < i1; i++) { const x = v[i]!; if (Number.isFinite(x)) xs.push(x); }
  if (!xs.length) return NaN;
  xs.sort((a, b) => a - b);
  return xs[Math.min(xs.length - 1, Math.max(0, Math.round(p * (xs.length - 1))))]!;
}

export interface Crossing { t: number; direction: 'rising' | 'falling'; strength: number }

/**
 * Times where v crosses `level` (linear interpolation), at least minGap apart.
 * Default level: halfway between the 5th and 95th percentile of the range.
 * Strength: the change across the crossing (window ±0.5 s) relative to the spread.
 */
export function crossings(t: Float64Array, v: Float64Array, range: [number, number], opts: { level?: number; direction?: 'rising' | 'falling' | 'both'; minGap?: number } = {}): { level: number; list: Crossing[] } {
  const i0 = lowerBound(t, range[0]), i1 = upperBound(t, range[1]);
  const lo = percentile(v, 0.05, i0, i1), hi = percentile(v, 0.95, i0, i1);
  const level = opts.level ?? (lo + hi) / 2;
  const spread = Math.max(1e-12, hi - lo);
  const dir = opts.direction ?? 'rising';
  const minGap = opts.minGap ?? 1;
  // Hysteresis: a crossing counts once the signal has been on the other side by 10 % of the spread.
  const hyst = 0.1 * spread;
  const list: Crossing[] = [];
  let side: -1 | 1 | 0 = 0;
  for (let i = i0; i < i1; i++) {
    const x = v[i]!;
    if (!Number.isFinite(x)) continue;
    if (x <= level - hyst) {
      if (side === 1 && (dir === 'falling' || dir === 'both')) push(i, 'falling');
      side = -1;
    } else if (x >= level + hyst) {
      if (side === -1 && (dir === 'rising' || dir === 'both')) push(i, 'rising');
      side = 1;
    }
  }
  function push(i: number, d: 'rising' | 'falling') {
    // Walk back to the sample pair that straddles the level.
    let j = i;
    while (j > i0 + 1 && (d === 'rising' ? v[j - 1]! >= level : v[j - 1]! <= level)) j--;
    const y0 = v[j - 1]!, y1 = v[j]!;
    const tc = Number.isFinite(y0) && y1 !== y0 ? t[j - 1]! + ((t[j]! - t[j - 1]!) * (level - y0)) / (y1 - y0) : t[j]!;
    const prev = list[list.length - 1];
    if (prev && tc - prev.t < minGap) return;
    const before = meanIn(t, v, tc - 0.5, tc), after = meanIn(t, v, tc, tc + 0.5);
    list.push({ t: tc, direction: d, strength: Math.abs(after - before) / spread });
  }
  return { level, list };
}

function meanIn(t: Float64Array, v: Float64Array, a: number, b: number): number {
  const i0 = lowerBound(t, a), i1 = upperBound(t, b);
  let s = 0, n = 0;
  for (let i = i0; i < i1; i++) if (Number.isFinite(v[i]!)) { s += v[i]!; n++; }
  return n ? s / n : NaN;
}

export interface Onset { t: number; strength: number; level: number }

/**
 * Sound onsets in an RMS envelope (bins of binDt from start): points where the
 * smoothed loudness rises above the noise floor by a clear margin. The time is
 * the 25 % point of the rise (as Snap does). Strength: loudness after / floor (dB).
 */
export function envelopeOnsets(start: number, binDt: number, rms: Float32Array | Float64Array, range: [number, number], opts: { minGap?: number } = {}): Onset[] {
  const s = smooth(rms, 5);
  const b0 = Math.max(0, Math.floor((range[0] - start) / binDt)), b1 = Math.min(s.length, Math.ceil((range[1] - start) / binDt));
  if (b1 - b0 < 8) return [];
  const minGap = opts.minGap ?? 1;
  const look = Math.max(2, Math.round(0.3 / binDt)); // 0.3 s windows before / after
  const out: Onset[] = [];
  let i = b0 + look;
  while (i < b1 - look) {
    let before = 0, after = 0;
    for (let k = 1; k <= look; k++) { before += s[i - k]!; after += s[i + k]!; }
    before /= look; after /= look;
    const floor = Math.max(1e-5, before);
    const ratio = after / floor;
    if (ratio > 2 && after - before > 0.01) {
      // Refine: the 25 % point of the rise between the floor and the peak after it.
      let peak = s[i]!, pk = i;
      for (let k = i; k < Math.min(b1, i + look * 2); k++) if (s[k]! > peak) { peak = s[k]!; pk = k; }
      const th = before + 0.25 * (peak - before);
      let j = pk;
      while (j > b0 && s[j - 1]! > th) j--;
      const y0 = s[j - 1] ?? before, y1 = s[j]!;
      const frac = y1 !== y0 ? (th - y0) / (y1 - y0) : 0;
      const t = start + (j - 1 + frac) * binDt;
      const prev = out[out.length - 1];
      if (!prev || t - prev.t >= minGap) out.push({ t, strength: 20 * Math.log10(Math.max(1e-5, peak) / floor), level: peak });
      i = pk + Math.round(minGap / binDt);
      continue;
    }
    i++;
  }
  return out;
}

/** Evenly spaced bucket edges over [a, b]. */
export function buckets(a: number, b: number, n: number): number[] {
  const out: number[] = [];
  for (let i = 0; i <= n; i++) out.push(a + ((b - a) * i) / n);
  return out;
}
