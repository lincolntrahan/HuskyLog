import type { McpCallResult } from '../../../shared/ipc';
import { resolveRange, resolveTime, type RangeSpec, type TimeContext, type TimeSpec } from '@core/agent/time';
import { medianDt } from '@core/series/series';
import { channelExists, loadChannel, primaryLog, useLogs, type LoadedChannel, type LogStream } from '../data/logs';
import { loadExpression, useExpressions } from '../data/expressions';
import { useMedia, type VideoStream } from '../data/media';
import { localToMaster, masterToLocal, useSync } from '../data/sync';
import { timeDomain, useTimeline } from '../data/timeline';
import { useNotes } from '../data/notes';

/** Shared helpers for the MCP tools (docs/MCP.md). */

export class AgentError extends Error {}
export type Args = Record<string, unknown>;

// ---------------------------------------------------------------- results
/** Rounds numbers for output: 6 significant digits, times to 0.1 ms. */
export const r6 = (x: number): number | null => (Number.isFinite(x) ? Number(x.toPrecision(6)) : null);
export const rt = (x: number): number | null => (Number.isFinite(x) ? Math.round(x * 1e4) / 1e4 : null);

export function ok(data: unknown, note?: string): McpCallResult {
  const text = typeof data === 'string' ? data : JSON.stringify(data, (_k, v: unknown) => (typeof v === 'number' && !Number.isFinite(v) ? null : v));
  return { content: [{ type: 'text', text: note ? `${text}\n${note}` : text }] };
}
export function withImage(data: unknown, image: { data: string; mimeType: string } | null): McpCallResult {
  const r = ok(data);
  if (image) r.content.unshift({ type: 'image', ...image });
  return r;
}

export async function blobToBase64(b: Blob): Promise<string> {
  const bytes = new Uint8Array(await b.arrayBuffer());
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export async function writeBytes(path: string, data: Uint8Array): Promise<number> {
  return window.huskylog.exportWriteFile(path, data);
}
export const writeText = (path: string, text: string) => writeBytes(path, new TextEncoder().encode(text));

// ---------------------------------------------------------------- args
export const str = (a: Args, k: string): string | undefined => (typeof a[k] === 'string' && (a[k] as string).trim() !== '' ? (a[k] as string) : undefined);
export const num = (a: Args, k: string): number | undefined => (typeof a[k] === 'number' && Number.isFinite(a[k]) ? (a[k] as number) : undefined);
export const bool = (a: Args, k: string): boolean | undefined => (typeof a[k] === 'boolean' ? (a[k] as boolean) : undefined);
export function need<T>(v: T | undefined, what: string): T {
  if (v === undefined || v === null || v === '') throw new AgentError(`Missing ${what}.`);
  return v;
}
export const clampInt = (v: number | undefined, def: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.round(v ?? def)));

// ---------------------------------------------------------------- streams
export function readyLogs(): LogStream[] {
  const s = useLogs.getState();
  return s.order.map((id) => s.logs[id]!).filter((l) => l.status === 'ready');
}

/** A log by id or name; default the primary log. */
export function logOf(spec?: string): LogStream {
  const s = useLogs.getState();
  if (!spec) {
    const p = primaryLog();
    if (!p) throw new AgentError(Object.keys(s.logs).length ? 'The log is still loading.' : 'No log is loaded. Use add_files with a .bin log.');
    return p;
  }
  const l = s.logs[spec] ?? Object.values(s.logs).find((x) => x.name.toLowerCase() === spec.toLowerCase());
  if (!l) {
    if (useMedia.getState().videos[spec]) throw new AgentError(`${spec} is a video, not a log.`);
    throw new AgentError(`No log "${spec}". Logs: ${s.order.map((id) => `${id} (${s.logs[id]!.name})`).join(', ') || 'none'}.`);
  }
  if (l.status === 'loading') throw new AgentError(`${l.id} is still loading.`);
  if (l.status === 'error') throw new AgentError(`${l.id} failed to load: ${l.error}`);
  return l;
}

export function videoOf(spec?: string): VideoStream {
  const m = useMedia.getState();
  const v = spec ? m.videos[spec] ?? Object.values(m.videos).find((x) => x.name.toLowerCase() === spec.toLowerCase()) : m.order.map((id) => m.videos[id]!).find((x) => x.status === 'ready');
  if (!v) {
    if (spec && useLogs.getState().logs[spec]) throw new AgentError(`${spec} is a log, not a video.`);
    throw new AgentError(`No video "${spec ?? ''}". Videos: ${m.order.map((id) => `${id} (${m.videos[id]!.name})`).join(', ') || 'none'}.`);
  }
  if (v.status === 'loading') throw new AgentError(`${v.id} is still loading.`);
  if (v.status === 'error') throw new AgentError(`${v.id} failed to load: ${v.error}`);
  return v;
}

/** Any stream (log or video) by id or name. */
export function streamOf(spec: string): { id: string; kind: 'log' | 'video'; name: string } {
  const l = useLogs.getState().logs[spec] ?? Object.values(useLogs.getState().logs).find((x) => x.name.toLowerCase() === spec.toLowerCase());
  if (l) return { id: l.id, kind: 'log', name: l.name };
  const v = useMedia.getState().videos[spec] ?? Object.values(useMedia.getState().videos).find((x) => x.name.toLowerCase() === spec.toLowerCase());
  if (v) return { id: v.id, kind: 'video', name: v.name };
  throw new AgentError(`No stream "${spec}". Call session for the stream ids.`);
}

// ---------------------------------------------------------------- time
/** Anchors of a log, in master time (time = 'master') or its own time. */
export function timeContext(stream?: string, time: 'master' | 'local' = 'master'): TimeContext {
  const log = (() => { try { return logOf(stream); } catch { return undefined; } })();
  const conv = (t: number) => (time === 'master' && log ? localToMaster(log.id, t) : t);
  const tl = useTimeline.getState();
  const sync = useSync.getState();
  const events: Record<string, number> = {};
  for (const e of sync.events) {
    const tm = sync.solution.eventTimes[e.id];
    if (tm === undefined) continue;
    events[e.name.toLowerCase()] = time === 'master' || !log ? tm : masterToLocal(log.id, tm);
  }
  const sum = log?.summary;
  let domain: [number, number];
  if (time === 'master') domain = timeDomain();
  else if (sum) domain = sum.timeRange;
  else domain = [0, 0];
  const toLocal = (r: [number, number] | null) => (r && log && time === 'local' ? [masterToLocal(log.id, r[0]), masterToLocal(log.id, r[1])] as [number, number] : r);
  return {
    domain,
    armed: (sum?.armed ?? []).map(([a, b]) => [conv(a), conv(b)] as [number, number]),
    modes: (sum?.modes ?? []).map((m) => ({ t0: conv(m.t0), t1: conv(m.t1), name: m.name })),
    events,
    marks: useNotes.getState().marks.map((m) => ({ name: m.name, t: time === 'master' || !log ? m.t : masterToLocal(log.id, m.t) })),
    selection: toLocal(tl.range),
    crop: toLocal(tl.crop),
  };
}

export const timeOf = (spec: unknown, ctx: TimeContext) => resolveTime(spec as TimeSpec, ctx);
export const rangeOf = (spec: unknown, ctx: TimeContext) => resolveRange(spec as RangeSpec | null | undefined, ctx);

// ---------------------------------------------------------------- items (channels / expressions)
export interface ItemData { label: string; stream: string; src: string; unit: string; t: Float64Array; v: Float64Array; maxGap: number }

/** Splits "log2:ATT.Roll" into stream and source when the prefix names a stream. */
export function splitItem(item: string, defaultStream?: string): { stream: string; src: string } {
  const m = /^([A-Za-z_][\w -]*?):(?!:)(.+)$/.exec(item.trim());
  if (m) {
    const l = useLogs.getState().logs[m[1]!] ?? Object.values(useLogs.getState().logs).find((x) => x.name.toLowerCase() === m[1]!.toLowerCase());
    if (l) return { stream: logOf(l.id).id, src: m[2]!.trim() };
  }
  return { stream: logOf(defaultStream).id, src: item.trim() };
}

const loadCache = new Map<string, Promise<LoadedChannel>>();
let cacheVersion = -1;

/** Loads a channel or expression in a log's own time. */
export async function loadItemLocal(stream: string, src: string): Promise<LoadedChannel> {
  const ex = useExpressions.getState();
  if (ex.version !== cacheVersion) { loadCache.clear(); cacheVersion = ex.version; }
  const key = `${stream}|${src}`;
  let p = loadCache.get(key);
  if (!p) {
    p = (async () => {
      if (channelExists({ stream, id: src })) {
        const c = await loadChannel({ stream, id: src });
        if (!c) throw new AgentError(`${src} has no data in ${stream}.`);
        return c;
      }
      const named = ex.named;
      try {
        return await loadExpression(stream, src in named ? named[src]! : src, named);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        throw new AgentError(`"${src}": ${msg}`);
      }
    })();
    loadCache.set(key, p);
    p.catch(() => loadCache.delete(key));
  }
  return p;
}

/** Loads items; times in master (default) or the log's own clock. */
export async function loadItems(items: unknown, opts: { stream?: string; time?: 'master' | 'local' } = {}): Promise<ItemData[]> {
  if (!Array.isArray(items) || !items.length) throw new AgentError('Give items: channels or expressions, e.g. ["ATT.Roll", "BAT.Volt*BAT.Curr"].');
  return Promise.all(items.map(async (it) => {
    if (typeof it !== 'string') throw new AgentError('Each item is a string (channel or expression).');
    const { stream, src } = splitItem(it, opts.stream);
    const d = await loadItemLocal(stream, src);
    let t = d.t;
    if (opts.time !== 'local') {
      const s = useSync.getState().solution.streams[stream];
      if (s && !(s.a === 1 && s.b === 0)) t = Float64Array.from(d.t, (x) => s.a * x + s.b);
    }
    return { label: it, stream, src, unit: d.unit, t, v: d.v as Float64Array, maxGap: 5 * medianDt(d.t) || Infinity };
  }));
}

export function isTime(v: unknown): v is number | string { return typeof v === 'number' || typeof v === 'string'; }
