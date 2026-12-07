import type { BBox } from '@core/maps/tiles';
import { padBBox } from '@core/maps/tiles';
import type { MapDownloadRequest, MapProgress } from '../../../shared/ipc';
import { useApp } from '../store';
import { useMedia } from '../data/media';
import { loadTrack } from '../data/track';
import { saveSessionTo, useSession } from '../data/workspace';
import { frameTimes, GIF_MAX_SECONDS, layoutViews, renderComposite, runExport, viewsToPlacements, type ExportView, type LayoutKind } from '../export/exporter';
import { effectiveFormat, ensurePlanDefaults, outputSize, planDuration, planOptions, RES, screenViews, useExportPlan } from '../export/plan';
import { exportSources } from '../export/registry';
import { estimatePack, packAndGo, type VideoMode } from '../pack/packer';
import { startJob, startedJob } from './jobs';
import { renderAt } from './windows';
import { AgentError, blobToBase64, bool, clampInt, logOf, need, num, ok, r6, rangeOf, rt, str, timeContext, timeOf, withImage, type Args } from './util';

/** Video export, workspace, Pack & Go and map cache tools (docs/MCP.md W6–W8). */

function planView() {
  const p = useExportPlan.getState();
  const fmt = effectiveFormat(p);
  const { W, H } = outputSize(p);
  return {
    views: p.views.map((v) => ({ window: v.id, rect: { x: r6(v.rect.x), y: r6(v.rect.y), w: r6(v.rect.w), h: r6(v.rect.h) }, fit: v.fit })),
    range: p.range?.map(rt) ?? null, use_crop: p.useCrop,
    zones: p.zones.map((z) => ({ from: rt(z.a), to: rt(z.b), speed: z.speed })),
    format: fmt, size: `${W}x${H}`, ...(fmt === 'mp4' ? { res: p.res, fps: p.fps, audio: p.audio || null } : { gif_width: p.gifW, gif_fps: p.gifFps }),
    output_duration_s: rt(planDuration(p)),
    exportable_windows: exportSources().map((s) => ({ window: s.id, type: s.type, title: s.title })),
    ready: !!planOptions(),
  };
}

export async function getExportPlan() {
  ensurePlanDefaults();
  return ok(planView());
}

export async function setExportPlan(a: Args) {
  ensurePlanDefaults();
  const st = useExportPlan.getState();
  const patch: Partial<ReturnType<typeof useExportPlan.getState>> = {};
  const fmt = str(a, 'format');
  if (fmt) { if (fmt !== 'mp4' && fmt !== 'gif') throw new AgentError('format is mp4 or gif.'); patch.format = fmt; }
  const res = str(a, 'res');
  if (res) {
    if (res === 'custom') {
      const w = num(a, 'width'), h = num(a, 'height');
      if (!w || !h) throw new AgentError('res custom needs width and height.');
      patch.res = 'Custom'; patch.custom = { w: Math.round(w), h: Math.round(h) };
    } else if (RES.some(([n]) => n === res)) patch.res = res;
    else throw new AgentError(`res is one of ${RES.map(([n]) => n).join(', ')}, custom.`);
  } else if (num(a, 'width') && num(a, 'height')) { patch.res = 'Custom'; patch.custom = { w: Math.round(num(a, 'width')!), h: Math.round(num(a, 'height')!) }; }
  if (num(a, 'fps')) patch.fps = clampInt(num(a, 'fps'), 30, 1, 60);
  if (num(a, 'gif_width')) patch.gifW = clampInt(num(a, 'gif_width'), 640, 160, 800);
  if (num(a, 'gif_fps')) patch.gifFps = clampInt(num(a, 'gif_fps'), 15, 5, 30);
  if (typeof a['audio'] === 'string') {
    const id = a['audio'] as string;
    if (id && !useMedia.getState().videos[id]) throw new AgentError(`No video "${id}" for audio.`);
    patch.audio = id;
  }
  const ctx = timeContext();
  if (a['range'] !== undefined) { patch.range = rangeOf(a['range'], ctx); patch.useCrop = false; }
  if (bool(a, 'use_crop') !== undefined) {
    patch.useCrop = !!a['use_crop'];
    const crop = ctx.crop;
    if (patch.useCrop && crop) patch.range = [crop[0], crop[1]];
  }
  if (Array.isArray(a['zones'])) {
    patch.zones = (a['zones'] as { from: unknown; to: unknown; speed: number }[]).map((z) => {
      const za = timeOf(z.from, ctx), zb = timeOf(z.to, ctx);
      if (!(zb > za)) throw new AgentError('A speed zone ends before it starts.');
      return { a: za, b: zb, speed: Math.max(0.1, Math.min(8, Number(z.speed))) };
    });
  }
  st.set(patch);
  if (patch.zones) st.setZones(patch.zones);
  const { W, H } = outputSize(useExportPlan.getState());
  const known = new Set(exportSources().map((s) => s.id));
  if (Array.isArray(a['views'])) {
    const views: ExportView[] = (a['views'] as { window: string; rect: ExportView['rect']; fit?: 'fit' | 'fill' }[]).map((v) => {
      if (!known.has(v.window)) throw new AgentError(`${v.window} can't be exported. Exportable: ${[...known].join(', ')}.`);
      return { id: v.window, rect: { x: v.rect.x ?? 0, y: v.rect.y ?? 0, w: v.rect.w ?? 1, h: v.rect.h ?? 1 }, fit: v.fit === 'fill' ? 'fill' : 'fit' };
    });
    st.set({ views });
  } else if (Array.isArray(a['windows'])) {
    const ids = a['windows'] as string[];
    const bad = ids.filter((id) => !known.has(id));
    if (bad.length) throw new AgentError(`${bad.join(', ')} can't be exported. Exportable: ${[...known].join(', ')}.`);
    const layout = (str(a, 'layout') ?? 'grid') as LayoutKind;
    st.set({ views: layout === 'screen' ? screenViews(W, H).filter((v) => ids.includes(v.id)) : layoutViews(ids, layout, W, H) });
  } else if (str(a, 'layout')) {
    const ids = st.views.length ? st.views.map((v) => v.id) : [...known];
    const layout = str(a, 'layout') as LayoutKind;
    st.set({ views: layout === 'screen' ? screenViews(W, H).filter((v) => ids.includes(v.id)) : layoutViews(ids, layout, W, H) });
  }
  const v = planView();
  const warn = v.format === 'gif' && v.output_duration_s !== null && v.output_duration_s > GIF_MAX_SECONDS ? `GIF export is limited to ${GIF_MAX_SECONDS} s; this plan lasts ${v.output_duration_s} s.` : undefined;
  return ok({ ...v, ...(warn ? { warning: warn } : {}) });
}

export async function previewExport(a: Args) {
  ensurePlanDefaults();
  const o = planOptions();
  if (!o) throw new AgentError('The plan has no windows or no range (set_export_plan).');
  const t = a['t'] !== undefined ? timeOf(a['t'], timeContext()) : o.t0;
  const w = clampInt(num(a, 'width'), 1280, 160, 1920);
  const k = w / o.width;
  const W = Math.round(o.width * k) & ~1, H = Math.round(o.height * k) & ~1;
  const canvas = new OffscreenCanvas(W, H);
  const ctx = canvas.getContext('2d')!;
  await renderAt(t, () => renderComposite(ctx, viewsToPlacements(o.views, W, H), t, W, H, undefined, { preview: true }));
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.88 });
  return withImage({ t: rt(t), output: `${o.width}x${o.height}`, format: o.format }, { data: await blobToBase64(blob), mimeType: 'image/jpeg' });
}

export async function runExportTool(a: Args) {
  ensurePlanDefaults();
  const o = planOptions();
  if (!o) throw new AgentError('The plan has no windows or no range (set_export_plan).');
  const path = need(str(a, 'path'), 'path');
  const ext = path.toLowerCase().endsWith('.gif') ? 'gif' : path.toLowerCase().endsWith('.mp4') ? 'mp4' : null;
  if (ext && ext !== o.format) throw new AgentError(`The plan makes a ${o.format.toUpperCase()}, but the path ends in .${ext}. Change one.`);
  const ft = frameTimes(o);
  if (o.format === 'gif' && ft.duration > GIF_MAX_SECONDS + 1e-6) throw new AgentError(`GIF export is limited to ${GIF_MAX_SECONDS} s (this is ${rt(ft.duration)} s).`);
  useApp.getState().setTab('export');
  const job = startJob('export', async (j, signal) => {
    const r = await runExport(o, path, (p) => { j.progress = p.frames ? p.frame / p.frames : 0; j.detail = `${p.phase} frame ${p.frame}/${p.frames}`; }, signal);
    return { path: r.path, bytes: r.bytes, frames: r.frames, encoder: r.encoder, seconds: rt(ft.duration) };
  });
  return startedJob(job, { frames: ft.frames, output_duration_s: rt(ft.duration), size: `${o.width}x${o.height}` });
}

// ---------------------------------------------------------------- workspace & pack
export async function workspaceSave(a: Args) {
  const path = str(a, 'path') ?? null;
  const s = useSession.getState();
  if (!path && s.kind === 'none') throw new AgentError('This session has never been saved: give path (an absolute .hlws path).');
  if (path && !/\.hlws$/i.test(path)) throw new AgentError('Save as a .hlws workspace (packs are made with pack).');
  const okSave = await saveSessionTo(path ?? s.path);
  const n = useSession.getState();
  if (!okSave) throw new AgentError(n.error ?? 'Saving failed.');
  return ok({ saved: n.path, kind: n.kind });
}

export async function packEstimate(a: Args) {
  const mode = (str(a, 'mode') ?? 'full') as VideoMode;
  const e = await estimatePack(mode, a['include_maps'] !== false);
  return ok({ mode, bytes: e.bytes, mb: r6(e.bytes / 1e6), exact: e.exact, files: e.perStream.map((p) => ({ stream: p.id, name: p.name, mb: r6(p.bytes / 1e6), note: p.note })), map_areas: e.mapAreas.map((m) => m.name), map_mb: r6(e.mapBytes / 1e6) });
}

export async function packTool(a: Args) {
  const mode = (str(a, 'mode') ?? 'full') as VideoMode;
  if (!['full', 'trim', 'reencode'].includes(mode)) throw new AgentError('mode is full, trim or reencode.');
  const path = need(str(a, 'path'), 'path');
  if (!/\.hlpack$/i.test(path)) throw new AgentError('The pack path must end in .hlpack.');
  if (useSession.getState().missing.length) throw new AgentError('Some files of this session are missing: locate them first (locate_missing).');
  const job = startJob('pack', async (j, signal) => {
    const r = await packAndGo(path, mode, a['include_maps'] !== false, (p) => { j.progress = p.fraction; j.detail = `${p.phase}: ${p.label}`; }, signal);
    return { path: r.path, bytes: r.bytes, mb: r6(r.bytes / 1e6) };
  });
  return startedJob(job, { mode });
}

// ---------------------------------------------------------------- map cache
export async function mapCache(a: Args) {
  const op = need(str(a, 'op'), 'op');
  if (op === 'list') {
    const areas = await window.huskylog.mapAreas();
    return ok({ areas: areas.map((m) => ({ id: m.id, name: m.name, bbox: m.bbox, imagery_max_zoom: m.imageryMaxZoom, terrain: m.terrain, tiles: m.tiles, complete: m.complete, mb: r6(m.bytes / 1e6) })) });
  }
  if (op === 'cancel') { await window.huskylog.mapCancel(need(str(a, 'id'), 'id')); return ok({ cancelled: str(a, 'id') }); }
  if (op === 'delete') { await window.huskylog.mapDelete(need(str(a, 'id'), 'id')); return ok({ deleted: str(a, 'id') }); }
  let bbox: BBox;
  const given = a['bbox'] as number[] | undefined;
  if (Array.isArray(given) && given.length === 4) bbox = given as unknown as BBox;
  else {
    const log = logOf(str(a, 'stream'));
    const tr = await loadTrack(log.id);
    if (!tr) throw new AgentError(`${log.id} has no GPS track; give bbox.`);
    bbox = padBBox(tr.bbox, num(a, 'margin_m') ?? 2000);
  }
  const provider = str(a, 'provider') === 'custom' ? 'custom' : 'usgs';
  if (provider === 'custom' && !str(a, 'custom_url')) throw new AgentError('provider custom needs custom_url.');
  const req: MapDownloadRequest = {
    id: str(a, 'id'), name: str(a, 'name') ?? (() => { try { return logOf(str(a, 'stream')).name; } catch { return 'Area'; } })(), bbox, provider,
    customUrl: str(a, 'custom_url'), imageryMaxZoom: clampInt(num(a, 'imagery_max_zoom'), 16, 1, 20),
    terrain: a['terrain'] !== false, terrainMaxZoom: clampInt(num(a, 'terrain_max_zoom'), 15, 1, 16),
  };
  if (op === 'estimate') {
    const e = await window.huskylog.mapEstimate(req);
    return ok({ bbox: bbox.map((x) => r6(x)), imagery_tiles: e.imagery, terrain_tiles: e.terrain, mb: r6(e.bytes / 1e6) });
  }
  if (op !== 'download') throw new AgentError('op is list, estimate, download, cancel or delete.');
  let areaId: string | undefined = req.id;
  const job = startJob('map download', async (j) => {
    const off = window.huskylog.onMapProgress((p: MapProgress) => {
      if (areaId && p.id !== areaId) return;
      areaId ??= p.id;
      j.progress = p.total ? p.done / p.total : 0;
      j.detail = `${p.done}/${p.total} tiles${p.failed ? `, ${p.failed} failed` : ''}`;
    });
    try {
      const area = await window.huskylog.mapDownload(req);
      return { id: area.id, name: area.name, tiles: area.tiles, failed: area.failed, complete: area.complete, mb: r6(area.bytes / 1e6) };
    } finally { off(); }
  }, () => { if (areaId) void window.huskylog.mapCancel(areaId); });
  return startedJob(job, { bbox: bbox.map((x) => r6(x)) });
}
