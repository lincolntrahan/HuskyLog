import type { OpenedFile } from '../../../shared/ipc';
import { cornerFreeCrop, clampCrop, NO_ADJUST, orientedSize, type VideoAdjust } from '@core/video/adjust';
import { crossings, envelopeOnsets } from '@core/agent/signal';
import { snapEdge, smooth } from '@core/timesync/snap';
import { lowerBound, upperBound } from '@core/series/series';
import { useApp } from '../store';
import { useLogs } from '../data/logs';
import { mediaSource, setAdjust, useMedia } from '../data/media';
import { removalImpact, removeStream } from '../data/remove';
import { allAligned, allStreams, localToMaster, masterToLocal, useSync } from '../data/sync';
import { provideMissing, useSession } from '../data/workspace';
import { enqueueCompress, setAutoCompress, useCompress, type CompressOptions } from '../video/compress';
import { drawPicture } from '../export/videoDraw';
import { startJob, startedJob } from './jobs';
import {
  AgentError, blobToBase64, bool, clampInt, loadItemLocal, logOf, need, num, ok, r6, rangeOf, rt, str, streamOf, timeContext, timeOf, videoOf, withImage, type Args,
} from './util';

/** Import and Sync tools (docs/MCP.md W1, W2). */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- import
function streamByPath(path: string) {
  const p = path.toLowerCase();
  const l = Object.values(useLogs.getState().logs).find((x) => x.path.toLowerCase() === p);
  if (l) return { id: l.id, kind: 'log' as const, name: l.name, status: l.status, error: l.error, progress: l.progress };
  const v = Object.values(useMedia.getState().videos).find((x) => x.path.toLowerCase() === p);
  if (v) return { id: v.id, kind: 'video' as const, name: v.name, status: v.status, error: v.error, progress: v.status === 'ready' ? 1 : 0 };
  return null;
}

function describeStream(id: string) {
  const l = useLogs.getState().logs[id];
  if (l) {
    const s = l.summary;
    return { id, kind: 'log', name: l.name, status: l.status, ...(s ? { vehicle: s.vehicle, firmware: s.firmware, duration_s: rt(s.timeRange[1] - s.timeRange[0]), flights: s.armed.length, master_range: [rt(localToMaster(id, s.timeRange[0])), rt(localToMaster(id, s.timeRange[1]))] } : {}), ...(l.error ? { error: l.error } : {}) };
  }
  const v = useMedia.getState().videos[id];
  if (v) {
    const vi = v.video;
    return { id, kind: 'video', name: v.name, status: v.status, ...(vi ? { duration_s: rt(vi.durationS), size: `${vi.width}x${vi.height}`, fps: r6(vi.fpsAvg), codec: vi.codec, decodable: vi.supported, audio: v.audio ? v.audio.codec : null } : {}), sync: useSync.getState().solution.streams[id]?.status ?? 'unsynced', ...(v.error ? { error: v.error } : {}) };
  }
  return { id, status: 'unknown' };
}

export async function addFiles(a: Args) {
  const files = (a['files'] ?? []) as OpenedFile[];
  if (!files.length) throw new AgentError('Give paths.');
  const supported = files.filter((f) => /\.(bin|mp4|mov|m4v)$/i.test(f.name));
  const unsupported = files.filter((f) => !supported.includes(f)).map((f) => f.name);
  useApp.getState().addFiles(supported);
  if (a['wait'] !== false) {
    const until = Date.now() + 180_000;
    while (Date.now() < until) {
      const st = supported.map((f) => streamByPath(f.path));
      if (st.every((s) => s && s.status !== 'loading')) break;
      await sleep(150);
    }
  }
  const streams = supported.map((f) => { const s = streamByPath(f.path); return s ? describeStream(s.id) : { path: f.path, status: 'not added' }; });
  return ok({ streams, ...(unsupported.length ? { unsupported, note: '.tlog and CSV importers are not built yet.' } : {}) });
}

export async function removeStreamTool(a: Args) {
  const s = streamOf(need(str(a, 'stream'), 'stream'));
  const impact = removalImpact(s.id);
  removeStream(s.id);
  return ok({ removed: s.id, ...impact });
}

export async function locateMissing(a: Args) {
  const id = need(str(a, 'stream'), 'stream');
  const m = useSession.getState().missing.find((x) => x.id === id || x.name.toLowerCase() === id.toLowerCase());
  if (!m) throw new AgentError(`No missing stream "${id}". Missing: ${useSession.getState().missing.map((x) => x.id).join(', ') || 'none'}.`);
  const file = a['file'] as OpenedFile;
  const matches = file.size === m.ref.size && (!m.ref.quickHash || m.ref.quickHash === a['quickHash']);
  provideMissing(m.id, file);
  return ok({ stream: m.id, located: file.path, matches, ...(matches ? {} : { warning: 'Size or content differs from the file the workspace was saved with: sync may not line up.' }) });
}

export async function adjustVideo(a: Args) {
  const v = videoOf(need(str(a, 'stream'), 'stream'));
  const cur: VideoAdjust = bool(a, 'reset') ? { ...NO_ADJUST } : { ...NO_ADJUST, ...(v.adjust ?? {}) };
  const rot = num(a, 'rotate');
  if (rot !== undefined) { if (![0, 90, 180, 270].includes(rot)) throw new AgentError('rotate is 0, 90, 180 or 270.'); cur.rot = rot as VideoAdjust['rot']; }
  if (bool(a, 'mirror') !== undefined) cur.flipH = !!a['mirror'];
  if (bool(a, 'flip') !== undefined) cur.flipV = !!a['flip'];
  const fine = num(a, 'straighten');
  if (fine !== undefined) cur.fine = Math.max(-45, Math.min(45, fine));
  const crop = a['crop'] as VideoAdjust['crop'] | undefined;
  if (crop) cur.crop = clampCrop({ x: crop.x ?? 0, y: crop.y ?? 0, w: crop.w ?? 1, h: crop.h ?? 1 });
  if (bool(a, 'crop_corners') && v.video) {
    const o = orientedSize(v.video.width, v.video.height, v.video.rotation, cur);
    cur.crop = cornerFreeCrop(o.w, o.h, cur.fine);
  }
  setAdjust(v.id, cur);
  return ok({ stream: v.id, adjust: useMedia.getState().videos[v.id]?.adjust ?? null });
}

export async function compressVideo(a: Args) {
  const v = videoOf(need(str(a, 'stream'), 'stream'));
  const opts: CompressOptions = { quality: (str(a, 'quality') ?? '1080') as CompressOptions['quality'], trim: !!bool(a, 'trim') };
  enqueueCompress(v.id, opts);
  const job = startJob('compress', async (j, signal) => {
    for (;;) {
      const cj = useCompress.getState().jobs[v.id];
      if (signal.cancelled) return null;
      if (cj) { j.progress = cj.progress; j.detail = cj.status; }
      if (cj?.status === 'done') {
        const nv = useMedia.getState().videos[v.id];
        return { stream: v.id, path: nv?.path, bytes_before: cj.before, bytes_after: cj.after };
      }
      if (cj?.status === 'error') throw new Error(cj.error ?? 'Compression failed');
      await sleep(300);
    }
  }, () => { const cj = useCompress.getState().jobs[v.id]; if (cj) cj.signal.cancelled = true; });
  return startedJob(job, { stream: v.id });
}

export async function autoCompress(a: Args) {
  const on = !!bool(a, 'enabled');
  setAutoCompress(on ? { quality: (str(a, 'quality') ?? '1080') as CompressOptions['quality'], trim: !!bool(a, 'trim') } : null);
  return ok({ auto_compress: useCompress.getState().auto });
}

// ---------------------------------------------------------------- sync
function eventOf(spec: string, create: boolean): string {
  const s = useSync.getState();
  const e = s.events.find((x) => x.id === spec) ?? s.events.find((x) => x.name.toLowerCase() === spec.toLowerCase());
  if (e) return e.id;
  if (!create) throw new AgentError(`No sync event "${spec}". Events: ${s.events.map((x) => `${x.name} (${x.id})`).join(', ') || 'none'}.`);
  return s.addEvent(spec);
}

function syncView(only?: string) {
  const s = useSync.getState();
  const evName = (id: string) => s.events.find((e) => e.id === id)?.name ?? id;
  const streams = allStreams().filter((x) => !only || x.id === only).map((x) => {
    const sol = s.solution.streams[x.id];
    return {
      id: x.id, kind: x.kind, name: x.name,
      status: sol?.status ?? 'unsynced', ...(sol?.manual ? { placed_by_hand: true } : {}),
      offset_s: sol ? rt(sol.b) : null, scale: sol ? r6(sol.a) : null, drift_ppm: sol ? r6(sol.driftPpm) : null, drift_solved: sol?.usedDrift ?? false,
      residuals_ms: (sol?.residuals ?? []).map((r) => ({ event: evName(r.eventId), ms: r6(r.ms) })),
      markers: (s.markers[x.id] ?? []).map((m) => ({ event: evName(m.eventId), local: rt(m.t), master: rt(localToMaster(x.id, m.t)) })),
      options: s.options[x.id] ?? {},
      ...(sol?.warning ? { warning: sol.warning } : {}),
    };
  });
  return {
    reference: Object.values(s.solution.streams).find((x) => x.status === 'reference')?.id ?? null,
    events: s.events.map((e) => ({ id: e.id, name: e.name, master: rt(s.solution.eventTimes[e.id] ?? NaN) })),
    streams,
    trim: s.trim ? s.trim.map(rt) : null,
    all_lined_up: allAligned(),
  };
}

export async function getSync() { return ok(syncView()); }

export async function syncEvent(a: Args) {
  const s = useSync.getState();
  const op = need(str(a, 'op'), 'op');
  if (op === 'add') {
    const name = need(str(a, 'name'), 'name');
    if (s.events.some((e) => e.name.toLowerCase() === name.toLowerCase())) throw new AgentError(`Event "${name}" already exists.`);
    return ok({ added: s.addEvent(name), name });
  }
  const id = eventOf(need(str(a, 'event'), 'event'), false);
  if (op === 'rename') { s.renameEvent(id, need(str(a, 'name'), 'name')); return ok({ renamed: id, name: str(a, 'name') }); }
  if (op === 'remove') { s.removeEvent(id); return ok({ removed: id }); }
  throw new AgentError('op is add, rename or remove.');
}

const ACC_MAG = 'sqrt(IMU.AccX^2 + IMU.AccY^2 + IMU.AccZ^2)';
function defaultLogSource(stream: string): string {
  const ch = useLogs.getState().logs[stream]?.summary?.channels ?? [];
  if (ch.some((c) => c.id === 'ESC.RPM' || c.id === 'ESC[0].RPM')) return 'ESC.RPM';
  if (ch.some((c) => c.id === 'RPM.rpm1')) return 'RPM.rpm1';
  return ACC_MAG;
}

async function snapAt(stream: { id: string; kind: 'log' | 'video' }, local: number, source?: string): Promise<{ t: number; on: string } | null> {
  if (stream.kind === 'video') {
    const wf = await mediaSource(stream.id)?.getWaveform();
    if (!wf) return null;
    const t = Float64Array.from({ length: wf.rms.length }, (_, i) => wf.start + i * wf.binDt);
    const r = snapEdge(t, smooth(wf.rms, 5), local, 1.5, 0.25);
    return r === null ? null : { t: r, on: 'audio onset' };
  }
  const src = source ?? defaultLogSource(stream.id);
  const d = await loadItemLocal(stream.id, src);
  const r = snapEdge(d.t, d.v, local, 1.5, 0.5);
  return r === null ? null : { t: r, on: src };
}

export async function setMarker(a: Args) {
  const st = streamOf(need(str(a, 'stream'), 'stream'));
  const time = a['time'] === 'master' ? 'master' : 'local';
  let t = timeOf(a['t'], timeContext(st.kind === 'log' ? st.id : undefined, time));
  if (time === 'master') t = masterToLocal(st.id, t);
  const ev = eventOf(need(str(a, 'event'), 'event'), true);
  let snapped: { t: number; on: string } | null = null;
  if (bool(a, 'snap')) {
    snapped = await snapAt(st, t, str(a, 'snap_source'));
    if (snapped) t = snapped.t;
  }
  useSync.getState().setMarker(st.id, ev, t);
  const name = useSync.getState().events.find((e) => e.id === ev)?.name;
  const hint = st.kind === 'log' && /prop|spin|motor/i.test(name ?? '') && /RCOU|ThO|Thr/i.test(str(a, 'snap_source') ?? '')
    ? 'A video shows the physical prop: pair it with RPM or vibration, not the throttle command.' : undefined;
  return ok({
    stream: st.id, event: name, local: rt(t), ...(bool(a, 'snap') ? { snapped: snapped ? `to ${snapped.on}` : 'nothing to snap to within ±1.5 s; kept as given' } : {}),
    ...(hint ? { hint } : {}), sync: syncView(st.id).streams[0],
  });
}

export async function removeMarker(a: Args) {
  const st = streamOf(need(str(a, 'stream'), 'stream'));
  const ev = eventOf(need(str(a, 'event'), 'event'), false);
  useSync.getState().removeMarker(st.id, ev);
  return ok({ removed: true, sync: syncView(st.id).streams[0] });
}

export async function setSyncOptions(a: Args) {
  const st = streamOf(need(str(a, 'stream'), 'stream'));
  const s = useSync.getState();
  if (bool(a, 'reference')) s.setReference(st.id);
  const o: Record<string, unknown> = {};
  if (bool(a, 'offset_only') !== undefined) o['offsetOnly'] = a['offset_only'];
  if (num(a, 'nudge') !== undefined) o['nudge'] = a['nudge'];
  if ('offset' in a) o['offset'] = a['offset'] === null ? undefined : a['offset'];
  if (Object.keys(o).length) s.setOptions(st.id, o);
  return ok(syncView(st.id));
}

export async function setTrim(a: Args) {
  const s = useSync.getState();
  if (a['range'] === null) { s.setTrim(null); return ok({ trim: null }); }
  if (!allAligned()) throw new AgentError('Every stream must be lined up before trimming (see get_sync).');
  const r = rangeOf(a['range'], timeContext());
  s.setTrim(r);
  return ok({ trim: useSync.getState().trim?.map(rt) });
}

export async function findOnsets(a: Args) {
  const st = streamOf(str(a, 'stream') ?? logOf().id);
  const time = a['time'] === 'master' ? 'master' : 'local';
  const max = clampInt(num(a, 'max'), 20, 1, 200);
  const minGap = num(a, 'min_gap') ?? 1;
  const toOut = (t: number) => rt(time === 'master' ? localToMaster(st.id, t) : t);
  if (st.kind === 'video') {
    const v = videoOf(st.id);
    const wf = await mediaSource(st.id)?.getWaveform();
    if (!wf) throw new AgentError(`${st.id} has no decodable audio. Use video_frames to look for the event.`);
    const full: [number, number] = [v.video!.startS, v.video!.endS];
    const r = a['range'] !== undefined ? localRange(st.id, a['range'], time) : full;
    const list = envelopeOnsets(wf.start, wf.binDt, wf.rms, r, { minGap }).sort((x, y) => y.strength - x.strength).slice(0, max);
    return ok({ stream: st.id, source: 'audio', time, onsets: list.map((o) => ({ t: toOut(o.t), strength_db: r6(o.strength) })), note: 'Times are the 25 % point of each rise (as Snap). Check with video_frames.' });
  }
  const src = str(a, 'source') ?? defaultLogSource(st.id);
  const d = await loadItemLocal(st.id, src);
  const r = a['range'] !== undefined ? localRange(st.id, a['range'], time) : [d.t[0]!, d.t[d.t.length - 1]!] as [number, number];
  const res = crossings(d.t as Float64Array, d.v as Float64Array, r, { level: num(a, 'level'), direction: (str(a, 'direction') ?? 'rising') as 'rising', minGap });
  const list = [...res.list].sort((x, y) => y.strength - x.strength).slice(0, max);
  return ok({ stream: st.id, source: src, level: r6(res.level), time, onsets: list.map((c) => ({ t: toOut(c.t), direction: c.direction, strength: r6(c.strength) })) });
}

function localRange(stream: string, spec: unknown, time: 'local' | 'master'): [number, number] {
  const kind = useLogs.getState().logs[stream] ? 'log' : 'video';
  const r = rangeOf(spec, timeContext(kind === 'log' ? stream : undefined, time));
  return time === 'master' ? [masterToLocal(stream, r[0]), masterToLocal(stream, r[1])] : r;
}

export async function audioEnvelope(a: Args) {
  const v = videoOf(need(str(a, 'stream'), 'stream'));
  const wf = await mediaSource(v.id)?.getWaveform();
  if (!wf) throw new AgentError(`${v.id} has no decodable audio.`);
  const time = a['time'] === 'master' ? 'master' : 'local';
  const r = a['range'] !== undefined ? localRange(v.id, a['range'], time) : [v.video!.startS, v.video!.endS] as [number, number];
  const n = clampInt(num(a, 'points'), 200, 2, 2000);
  const t = Float64Array.from({ length: wf.rms.length }, (_, i) => wf.start + i * wf.binDt);
  const lines = ['t,rms,dbfs'];
  for (let i = 0; i < n; i++) {
    const a0 = r[0] + ((r[1] - r[0]) * i) / n, a1 = r[0] + ((r[1] - r[0]) * (i + 1)) / n;
    const j0 = lowerBound(t, a0), j1 = Math.max(j0 + 1, upperBound(t, a1));
    let m = 0;
    for (let j = j0; j < Math.min(j1, wf.rms.length); j++) m = Math.max(m, wf.rms[j]!);
    const tc = (a0 + a1) / 2;
    lines.push(`${rt(time === 'master' ? localToMaster(v.id, tc) : tc)},${r6(m)},${r6(20 * Math.log10(Math.max(1e-6, m)))}`);
  }
  return ok(`{"stream":"${v.id}","time":"${time}","bucket_s":${r6((r[1] - r[0]) / n)}}\n${lines.join('\n')}`);
}

export async function videoFrames(a: Args) {
  const v = videoOf(need(str(a, 'stream'), 'stream'));
  const src = mediaSource(v.id);
  if (!src || !v.video) throw new AgentError(`${v.id} can't be decoded.`);
  if (!v.video.supported) throw new AgentError(`This computer can't decode ${v.video.codec}. Make a compressed copy first (compress_video).`);
  const time = a['time'] === 'master' ? 'master' : 'local';
  const ctx = timeContext(undefined, time);
  const times = (Array.isArray(a['times']) ? a['times'] : []).slice(0, 16).map((x) => timeOf(x, ctx));
  if (!times.length) throw new AgentError('Give times.');
  const many = times.length > 1;
  const w = clampInt(num(a, 'width'), many ? 360 : 640, 80, 1920);
  const ar = (() => { const o = orientedSize(v.video.width, v.video.height, v.video.rotation, v.adjust ?? NO_ADJUST); const c = (v.adjust ?? NO_ADJUST).crop; return (o.w * c.w) / (o.h * c.h); })();
  const h = Math.round(w / ar);
  const cols = many ? Math.min(4, Math.ceil(Math.sqrt(times.length))) : 1;
  const rows = Math.ceil(times.length / cols);
  const label = many ? 18 : 0;
  const canvas = new OffscreenCanvas(cols * w, rows * (h + label));
  const g = canvas.getContext('2d')!;
  g.fillStyle = '#14171c'; g.fillRect(0, 0, canvas.width, canvas.height);
  const info = [];
  for (let k = 0; k < times.length; k++) {
    const local = time === 'master' ? masterToLocal(v.id, times[k]!) : times[k]!;
    const x = (k % cols) * w, y = Math.floor(k / cols) * (h + label);
    if (local < v.video.startS - 0.5 || local > v.video.endS + 0.5) {
      info.push({ asked: rt(times[k]!), note: 'outside the video' });
      continue;
    }
    const i = Math.max(0, Math.min(src.frameCount - 1, src.indexAt(local + 1e-6)));
    const bmp = await src.frame(i);
    g.save(); g.translate(x, y + label);
    drawPicture(g, `agent:${v.id}`, bmp, bmp.width, bmp.height, v.video.rotation, v.adjust, w, h);
    g.restore();
    const pts = src.ptsUs(i) / 1e6;
    info.push({ asked: rt(times[k]!), frame: i, local: rt(pts), master: rt(localToMaster(v.id, pts)) });
    if (many) {
      g.fillStyle = '#d7dce3'; g.font = '12px Segoe UI, sans-serif'; g.textBaseline = 'middle';
      g.fillText(`#${k + 1}  ${time} ${rt(times[k]!)} s  (frame ${i})`, x + 6, y + label / 2);
    }
  }
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
  return withImage({ stream: v.id, frames: info, ...(many ? { layout: `${cols} columns, left to right, top to bottom` } : {}) }, { data: await blobToBase64(blob), mimeType: 'image/jpeg' });
}
