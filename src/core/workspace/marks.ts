/** Named timeline markers: points in master time the user wants to find again. */
export interface TimeMark {
  id: string;
  name: string;
  t: number;   // master seconds
}

/** Valid markers of a saved list, in time order. */
export function parseMarks(raw: unknown): TimeMark[] {
  if (!Array.isArray(raw)) return [];
  return (raw as Partial<TimeMark>[])
    .filter((m): m is TimeMark => !!m && typeof m.id === 'string' && typeof m.name === 'string' && Number.isFinite(m.t))
    .map((m) => ({ id: m.id, name: m.name, t: m.t }))
    .sort((a, b) => a.t - b.t);
}

/** The marker closest to t and no more than `within` seconds away (either side), or null. */
export function nearestMark(marks: TimeMark[], t: number, within: number): TimeMark | null {
  let best: TimeMark | null = null;
  let dist = Math.max(0, within) + 1e-9;
  for (const m of marks) {
    const d = Math.abs(m.t - t);
    if (d <= dist) { best = m; dist = d; }
  }
  return best;
}
