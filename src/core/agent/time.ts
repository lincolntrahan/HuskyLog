/**
 * Time specs for the MCP tools (docs/MCP.md): a number of seconds, "m:ss.sss",
 * or an anchor in the log ("armed#1+30", "mode:AUTO#2.end", "event:Touchdown").
 * Ranges: [from, to] or a span name ("armed#1", "flight#2", "mode:FBWA",
 * "selection", "crop", "all"). Everything is resolved in one time base: the
 * caller builds the context in master or in a log's own time.
 */

export interface Span { t0: number; t1: number }
export interface TimeContext {
  /** Visible / whole time domain (start, end, all). */
  domain: [number, number];
  armed: [number, number][];
  modes: { t0: number; t1: number; name: string }[];
  /** Sync events by name (lower case) → time. */
  events: Record<string, number>;
  /** Timeline markers in time order. */
  marks?: { name: string; t: number }[];
  selection?: [number, number] | null;
  crop?: [number, number] | null;
}

export type TimeSpec = number | string;
export type RangeSpec = [TimeSpec, TimeSpec] | string;

export class TimeSpecError extends Error {}

/** "m:ss.sss" or "h:mm:ss" → seconds; plain numbers too. */
function clock(s: string): number | null {
  const t = s.trim();
  if (/^[+-]?\d+(\.\d+)?$/.test(t)) return Number(t);
  const m = /^([+-])?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(t);
  if (!m) return null;
  const v = Number(m[2] ?? 0) * 3600 + Number(m[3]) * 60 + Number(m[4]);
  return m[1] === '-' ? -v : v;
}

/** Splits "anchor+12.5" into the anchor and the offset. */
function splitOffset(s: string): { base: string; offset: number } {
  const m = /^(.*?)([+-]\s*\d+(?:\.\d+)?)\s*s?$/.exec(s.trim());
  if (m && m[1]!.trim() && !/^[+-]?\d+(\.\d+)?$/.test(m[1]!.trim())) return { base: m[1]!.trim(), offset: Number(m[2]!.replace(/\s/g, '')) };
  return { base: s.trim(), offset: 0 };
}

/** "#3" suffix (1-based), default 1. Returns the name and index. */
function indexed(s: string): { name: string; n: number } {
  const m = /^(.*?)(?:#(\d+))?$/.exec(s);
  return { name: m![1]!.trim(), n: m![2] ? Number(m![2]) : 1 };
}

function pick<T>(list: T[], n: number, what: string): T {
  const v = list[n - 1];
  if (!v) throw new TimeSpecError(`${what}#${n} does not exist (there ${list.length === 1 ? 'is 1' : `are ${list.length}`}).`);
  return v;
}

function modeSpans(ctx: TimeContext, name: string): Span[] {
  const want = name.toLowerCase();
  const spans = ctx.modes.filter((m) => m.name.toLowerCase() === want);
  if (!spans.length) {
    const names = [...new Set(ctx.modes.map((m) => m.name))];
    throw new TimeSpecError(`No flight mode "${name}" in this log. Modes: ${names.join(', ') || 'none'}.`);
  }
  return spans;
}

/** A named span: armed#n / flight#n, mode:NAME#n, selection, crop, all. */
export function resolveSpan(spec: string, ctx: TimeContext): Span {
  const s = spec.trim();
  const low = s.toLowerCase();
  if (low === 'all' || low === 'domain') return { t0: ctx.domain[0], t1: ctx.domain[1] };
  if (low === 'selection') {
    if (!ctx.selection) throw new TimeSpecError('There is no selection.');
    return { t0: ctx.selection[0], t1: ctx.selection[1] };
  }
  if (low === 'crop') {
    if (!ctx.crop) throw new TimeSpecError('There is no crop.');
    return { t0: ctx.crop[0], t1: ctx.crop[1] };
  }
  if (/^(armed|flight)(#\d+)?$/.test(low)) {
    const { n } = indexed(low);
    const a = pick(ctx.armed, n, 'armed');
    return { t0: a[0], t1: a[1] };
  }
  if (low.startsWith('mode:')) {
    const { name, n } = indexed(s.slice(5));
    return pick(modeSpans(ctx, name), n, `mode:${name}`);
  }
  throw new TimeSpecError(`Unknown span "${spec}". Use armed#n, flight#n, mode:NAME#n, selection, crop or all, or [from, to].`);
}

/** "marker:NAME" or "marker:NAME#n" (the nth marker of that name), or null if there is none. */
function markerTime(spec: string, ctx: TimeContext): number | null {
  if (!/^marker:/i.test(spec)) return null;
  const rest = spec.slice(7).trim().toLowerCase();
  const named = (name: string) => (ctx.marks ?? []).filter((m) => m.name.trim().toLowerCase() === name);
  const exact = named(rest);
  if (exact.length) return exact[0]!.t;
  const { name, n } = indexed(rest);
  return named(name)[n - 1]?.t ?? null;
}

/** One time. */
export function resolveTime(spec: TimeSpec, ctx: TimeContext): number {
  if (typeof spec === 'number') {
    if (!Number.isFinite(spec)) throw new TimeSpecError('Time is not a finite number.');
    return spec;
  }
  const c = clock(spec);
  if (c !== null) return c;
  // A marker's own name may end in something like "-2": try the whole name first.
  const whole = markerTime(spec.trim(), ctx);
  if (whole !== null) return whole;
  const { base, offset } = splitOffset(spec);
  const low = base.toLowerCase();
  let t: number;
  if (low === 'start') t = ctx.domain[0];
  else if (low === 'end') t = ctx.domain[1];
  else if (low === 'playhead' || low === 'now') throw new TimeSpecError('Use a number for the playhead time (session gives it).');
  else if (/^(armed|flight)(#\d+)?(\.end)?$/.test(low)) {
    const end = low.endsWith('.end');
    const a = pick(ctx.armed, indexed(low.replace(/\.end$/, '')).n, 'armed');
    t = end ? a[1] : a[0];
  } else if (/^disarmed(#\d+)?$/.test(low)) t = pick(ctx.armed, indexed(low).n, 'disarmed')[1];
  else if (low.startsWith('mode:')) {
    const end = /\.end$/i.test(base);
    const { name, n } = indexed(base.slice(5).replace(/\.end$/i, ''));
    const sp = pick(modeSpans(ctx, name), n, `mode:${name}`);
    t = end ? sp.t1 : sp.t0;
  } else if (low.startsWith('marker:')) {
    const v = markerTime(base, ctx);
    if (v === null) throw new TimeSpecError(`No timeline marker "${base.slice(7).trim()}". Markers: ${(ctx.marks ?? []).map((m) => m.name).join(', ') || 'none'}.`);
    t = v;
  } else if (low.startsWith('event:')) {
    const name = base.slice(6).trim().toLowerCase();
    const v = ctx.events[name];
    if (v === undefined) throw new TimeSpecError(`No solved sync event "${base.slice(6).trim()}". Events: ${Object.keys(ctx.events).join(', ') || 'none'}.`);
    t = v;
  } else {
    throw new TimeSpecError(`Can't read the time "${spec}". Use seconds, "m:ss.s", or an anchor like armed#1+30, mode:AUTO#1, event:NAME.`);
  }
  return t + offset;
}

/** A range: [from, to] or a span name; null/undefined → the domain. */
export function resolveRange(spec: RangeSpec | null | undefined, ctx: TimeContext): [number, number] {
  if (spec === null || spec === undefined) return [ctx.domain[0], ctx.domain[1]];
  if (typeof spec === 'string') {
    const sp = resolveSpan(spec, ctx);
    return [sp.t0, sp.t1];
  }
  if (!Array.isArray(spec) || spec.length !== 2) throw new TimeSpecError('A range is [from, to] or a span name like armed#1.');
  const a = resolveTime(spec[0], ctx), b = resolveTime(spec[1], ctx);
  if (!(b > a)) throw new TimeSpecError(`The range ends (${b}) before it starts (${a}).`);
  return [a, b];
}
