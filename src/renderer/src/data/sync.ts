import { create } from 'zustand';
import { solve, toLocal, toMaster, type SyncSolution, type StreamSolution } from '@core/timesync/solver';
import { useLogs } from './logs';
import { useMedia } from './media';

/**
 * Sync state (DESIGN §5): named events, markers per stream, per-stream options,
 * and the solved mapping (master = a · local + b). Re-solved on every change.
 * Phase 6 saves this in the workspace file.
 */
export interface SyncEvent { id: string; name: string; color: string }
export interface StreamOptions {
  offsetOnly?: boolean;
  nudge?: number;
  /** Placed by hand (dragged on the Sync tab): master = local + offset. Align points override it. */
  offset?: number;
  /** Old per-stream trim (its own time). Read from older workspaces only: the trim is now one master range. */
  trim?: [number, number];
}

const EVENT_COLORS = ['#ffb000', '#ff5c8a', '#3ddc97', '#c792ea', '#7fdbff', '#ff7a45', '#e6db74'];

interface SyncState {
  events: SyncEvent[];
  markers: Record<string, { eventId: string; t: number }[]>;
  options: Record<string, StreamOptions>;
  reference: string | null;
  /** Kept part of the session in master time (one trim for every stream), or null. */
  trim: [number, number] | null;
  solution: SyncSolution;
  addEvent: (name: string) => string;
  renameEvent: (id: string, name: string) => void;
  removeEvent: (id: string) => void;
  setMarker: (stream: string, eventId: string, t: number) => void;
  removeMarker: (stream: string, eventId: string) => void;
  setOptions: (stream: string, o: StreamOptions) => void;
  setReference: (stream: string) => void;
  setTrim: (r: [number, number] | null) => void;
  /** Drops a removed stream's markers and options. */
  forgetStream: (stream: string) => void;
}

/** All stream ids: logs first (in load order), then videos. */
export function allStreams(): { id: string; kind: 'log' | 'video'; name: string }[] {
  const l = useLogs.getState(), m = useMedia.getState();
  return [
    ...l.order.filter((id) => l.logs[id]?.status === 'ready').map((id) => ({ id, kind: 'log' as const, name: l.logs[id]!.name })),
    ...m.order.filter((id) => m.videos[id]?.status === 'ready').map((id) => ({ id, kind: 'video' as const, name: m.videos[id]!.name })),
  ];
}

function resolve(s: Pick<SyncState, 'markers' | 'options' | 'reference'>): SyncSolution {
  const streams = allStreams();
  const reference = s.reference && streams.some((x) => x.id === s.reference) ? s.reference : streams[0]?.id ?? '';
  return solve({
    reference,
    streams: streams.map((x) => ({ id: x.id, markers: s.markers[x.id] ?? [], ...s.options[x.id] })),
  });
}

let nextEvent = 1;
export const useSync = create<SyncState>((set, get) => {
  const update = (p: Partial<SyncState>) => {
    const next = { ...get(), ...p };
    set({ ...p, solution: resolve(next) });
  };
  return {
    events: [],
    markers: {},
    options: {},
    reference: null,
    trim: null,
    solution: { streams: {}, eventTimes: {} },
    addEvent: (name) => {
      const id = `ev${nextEvent++}`;
      update({ events: [...get().events, { id, name, color: EVENT_COLORS[(get().events.length) % EVENT_COLORS.length]! }] });
      return id;
    },
    renameEvent: (id, name) => update({ events: get().events.map((e) => (e.id === id ? { ...e, name } : e)) }),
    removeEvent: (id) => {
      const markers = Object.fromEntries(Object.entries(get().markers).map(([k, v]) => [k, v.filter((m) => m.eventId !== id)]));
      update({ events: get().events.filter((e) => e.id !== id), markers });
    },
    setMarker: (stream, eventId, t) => {
      const list = (get().markers[stream] ?? []).filter((m) => m.eventId !== eventId);
      update({ markers: { ...get().markers, [stream]: [...list, { eventId, t }].sort((a, b) => a.t - b.t) } });
    },
    removeMarker: (stream, eventId) => update({ markers: { ...get().markers, [stream]: (get().markers[stream] ?? []).filter((m) => m.eventId !== eventId) } }),
    setOptions: (stream, o) => update({ options: { ...get().options, [stream]: { ...get().options[stream], ...o } } }),
    setReference: (stream) => update({ reference: stream }),
    setTrim: (r) => set({ trim: r ? [Math.min(r[0], r[1]), Math.max(r[0], r[1])] : null }),
    forgetStream: (stream) => {
      const { [stream]: _m, ...markers } = get().markers;
      const { [stream]: _o, ...options } = get().options;
      update({ markers, options, reference: get().reference === stream ? null : get().reference });
    },
  };
});

// Re-solve when streams appear (a log or video finishes loading).
const resync = () => useSync.setState((s) => ({ solution: resolve(s) }));
useLogs.subscribe((s, p) => { if (s.logs !== p.logs) resync(); });
useMedia.subscribe((s, p) => { if (s.videos !== p.videos) resync(); });

export function streamSolution(id: string): StreamSolution | undefined {
  return useSync.getState().solution.streams[id];
}
export const referenceId = () => Object.values(useSync.getState().solution.streams).find((s) => s.status === 'reference')?.id ?? null;
export const isSynced = (id: string) => { const s = streamSolution(id); return !!s && s.status !== 'unsynced'; };
export const localToMaster = (id: string, t: number) => { const s = streamSolution(id); return s ? toMaster(s, t) : t; };
export const masterToLocal = (id: string, t: number) => { const s = streamSolution(id); return s ? toLocal(s, t) : t; };

/** Restores saved sync state (workspace) and keeps new event ids unique. */
export function restoreSync(s: { events: SyncEvent[]; markers: Record<string, { eventId: string; t: number }[]>; options: Record<string, StreamOptions>; reference: string | null; trim?: [number, number] | null }): void {
  for (const e of s.events) { const k = /^ev(\d+)$/.exec(e.id); if (k) nextEvent = Math.max(nextEvent, Number(k[1]) + 1); }
  // Older workspaces trimmed each stream on its own: keep the part every trim keeps, in master time.
  const options: Record<string, StreamOptions> = {};
  const old: [string, [number, number]][] = [];
  for (const [id, o] of Object.entries(s.options ?? {})) {
    const { trim, ...rest } = o;
    options[id] = rest;
    if (trim) old.push([id, trim]);
  }
  const next = { events: s.events, markers: s.markers, options, reference: s.reference };
  const solution = resolve(next);
  let trim = s.trim ?? null;
  if (!trim && old.length) {
    let a = -Infinity, b = Infinity;
    for (const [id, [t0, t1]] of old) {
      const ss = solution.streams[id];
      if (!ss || ss.status === 'unsynced') continue;
      a = Math.max(a, toMaster(ss, t0)); b = Math.min(b, toMaster(ss, t1));
    }
    if (Number.isFinite(a) && Number.isFinite(b) && b > a) trim = [a, b];
  }
  useSync.setState({ ...next, trim, solution });
}

/** True when every stream is lined up (by align points or by hand): trimming needs that. */
export function allAligned(): boolean {
  const st = useSync.getState().solution.streams;
  const ids = allStreams().map((x) => x.id);
  return ids.length > 0 && ids.every((id) => !!st[id] && st[id]!.status !== 'unsynced');
}
/** The session trim mapped into a stream's own time, or null (no trim, or the stream isn't lined up). */
export function trimOf(id: string): [number, number] | null {
  const { trim, solution } = useSync.getState();
  const s = solution.streams[id];
  if (!trim || !s || s.status === 'unsynced') return null;
  return [toLocal(s, trim[0]), toLocal(s, trim[1])];
}
/** True when stream-local time t is inside the stream's trim (or there is none). */
export const inTrim = (id: string, local: number): boolean => { const r = trimOf(id); return !r || (local >= r[0] - 1e-9 && local <= r[1] + 1e-9); };
