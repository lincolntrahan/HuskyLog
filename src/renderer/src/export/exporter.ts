import { buildMp4, copyAudioTrack, type MuxTrack, type Run } from '@core/pack/mp4mux';
import { buildPalette, GifEncoder, samplePixels } from '@core/export/gif';
import { mediaSource, useMedia } from '../data/media';
import { masterToLocal } from '../data/sync';
import { useTimeline } from '../data/timeline';
import { drawOverlays } from '../overlay/draw';
import { renderPipImages } from '../overlay/pip';
import { useOverlays } from '../overlay/model';
import { H264Sink } from '../video/h264';
import { encodeAac } from '../video/aac';
import { exportSource, isShown, setExporting, sourceAspect, type DrawOpts } from './registry';
import { fitBox } from '@core/video/adjust';
import { allNormal, outDuration, outToMaster, segments, type SpeedZone } from '@core/export/timemap';
import type { NRect } from '@core/overlay/rect';
import { startExportReaders, stopExportReaders } from './videoDraw';

/**
 * Export (DESIGN §10): a deterministic offline render, not screen capture.
 * For each frame time the windows draw themselves at exactly that time
 * (decoded video frame, rendered map once its tiles have loaded, graph,
 * instrument), overlays go on top, and the frame is encoded. The user's
 * playhead is restored afterwards.
 */
export type LayoutKind = 'screen' | 'grid' | 'pip';
/** How a window fills its box in the export: whole picture with bars (fit) or cropped to fill it (fill). */
export type FitMode = 'fit' | 'fill';
/** One window in the export frame: where (0–1 of the frame) and how. Later views draw on top. */
export interface ExportView { id: string; rect: NRect; fit: FitMode }
export interface ExportOptions {
  views: ExportView[];
  /** Exported master time range, and the parts of it that play at another speed. */
  t0: number; t1: number;
  zones: SpeedZone[];
  width: number; height: number; fps: number;
  format: 'mp4' | 'gif';
  /** Video stream whose audio goes into the MP4 (null: silent). Ignored when a zone changes speed. */
  audio: string | null;
}
export interface Placement { id: string; x: number; y: number; w: number; h: number; fit?: FitMode }
type Ctx = OffscreenCanvasRenderingContext2D;

export const GIF_MAX_SECONDS = 10;
export const GIF_MAX_WIDTH = 800;
const BG = '#0d1014';

const aspectOf = (id: string) => sourceAspect(id);

function gridLayout(ids: string[], W: number, H: number, gap: number): Placement[] {
  const n = ids.length;
  // Pick the column count that wastes the least area for these aspect ratios.
  let best: Placement[] = [], bestScore = -1;
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols);
    const cw = (W - gap * (cols + 1)) / cols, ch = (H - gap * (rows + 1)) / rows;
    let used = 0;
    const pl = ids.map((id, i) => {
      const a = aspectOf(id);
      const w = Math.min(cw, ch * a), h = w / a;
      used += w * h;
      const c = i % cols, r = Math.floor(i / cols);
      return { id, x: Math.round(gap + c * (cw + gap) + (cw - w) / 2), y: Math.round(gap + r * (ch + gap) + (ch - h) / 2), w: Math.round(w), h: Math.round(h) };
    });
    if (used > bestScore) { bestScore = used; best = pl; }
  }
  return best;
}

/** Pixel placements of the plan's views in a W×H frame. */
export function viewsToPlacements(views: ExportView[], W: number, H: number): Placement[] {
  return views.filter((v) => exportSource(v.id)).map((v) => {
    const x = Math.round(v.rect.x * W), y = Math.round(v.rect.y * H);
    return { id: v.id, x, y, w: Math.round((v.rect.x + v.rect.w) * W) - x, h: Math.round((v.rect.y + v.rect.h) * H) - y, fit: v.fit };
  });
}

/** A layout preset as views (normalized), e.g. to start the Export tab from. */
export function layoutViews(windows: string[], layout: LayoutKind, W: number, H: number): ExportView[] {
  return computeLayout({ windows, layout }, W, H).map((p, i) => ({
    id: p.id, rect: { x: p.x / W, y: p.y / H, w: p.w / W, h: p.h / H },
    // Picture-in-picture: the main window fills the frame.
    fit: layout === 'pip' && i === 0 ? 'fill' : 'fit',
  }));
}

/** Where each window goes in a W×H frame (layout presets). */
export function computeLayout(o: { windows: string[]; layout: LayoutKind }, W: number, H: number): Placement[] {
  const ids = o.windows.filter((id) => exportSource(id));
  if (!ids.length) return [];
  if (o.layout === 'pip' && ids.length > 1) {
    const [main, ...rest] = ids;
    const m = Math.round(W * 0.02);
    const out: Placement[] = [{ id: main!, x: 0, y: 0, w: W, h: H }];
    let y = H - m;
    for (const id of rest) {
      const w = Math.round(W * 0.3), h = Math.round(w / aspectOf(id));
      y -= h;
      out.push({ id, x: W - m - w, y, w, h });
      y -= m;
    }
    return out;
  }
  if (o.layout === 'screen') {
    const els = ids.map((id) => exportSource(id)!.content());
    const sameWindow = els.every((e) => isShown(e) && e!.ownerDocument === els[0]!.ownerDocument);
    if (sameWindow) {
      const rects = els.map((e) => e!.getBoundingClientRect());
      const x0 = Math.min(...rects.map((r) => r.left)), y0 = Math.min(...rects.map((r) => r.top));
      const bw = Math.max(...rects.map((r) => r.right)) - x0, bh = Math.max(...rects.map((r) => r.bottom)) - y0;
      const s = Math.min(W / bw, H / bh);
      const ox = (W - bw * s) / 2, oy = (H - bh * s) / 2;
      return ids.map((id, i) => {
        const r = rects[i]!;
        const x = Math.round(ox + (r.left - x0) * s), y = Math.round(oy + (r.top - y0) * s);
        return { id, x, y, w: Math.round(ox + (r.right - x0) * s) - x, h: Math.round(oy + (r.bottom - y0) * s) - y };
      });
    }
  }
  return gridLayout(ids, W, H, Math.round(Math.min(W, H) * 0.006));
}

/** Where export time went (ms, summed over frames): for diagnosing slow exports. */
export interface ExportTiming { render: number; encode: number; draw: Record<string, number> }

/** The box (relative to a w×h view) a picture of shape `a` takes: whole with bars (fit) or covering and cropped (fill). */
export function pictureBox(a: number, w: number, h: number, fit: FitMode = 'fit'): { x: number; y: number; w: number; h: number } {
  if (fit === 'fit') return fitBox(a, w, h);
  const bw = Math.max(w, h * a), bh = bw / a;
  return { x: (w - bw) / 2, y: (h - bh) / 2, w: bw, h: bh };
}

/**
 * Renders one composite frame at master time t. Each view draws its window's
 * picture at the picture's own shape (fit or fill), clipped to the view, and the
 * window's overlays keep their place relative to that picture.
 */
export async function renderComposite(ctx: Ctx, placements: Placement[], t: number, W: number, H: number, timing?: ExportTiming, opts?: DrawOpts): Promise<void> {
  ctx.fillStyle = BG; ctx.fillRect(0, 0, W, H);
  for (const p of placements) {
    const src = exportSource(p.id);
    if (!src || p.w < 2 || p.h < 2) continue;
    ctx.save();
    ctx.beginPath(); ctx.rect(p.x, p.y, p.w, p.h); ctx.clip();
    ctx.translate(p.x, p.y);
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, p.w, p.h);
    const stageA = sourceAspect(p.id), picA = src.aspect?.() ?? stageA;
    const box = pictureBox(picA, p.w, p.h, p.fit);
    const d0 = performance.now();
    ctx.save();
    ctx.translate(box.x, box.y);
    await src.draw(ctx, t, Math.round(box.w), Math.round(box.h), opts);
    ctx.restore();
    if (timing) timing.draw[p.id] = (timing.draw[p.id] ?? 0) + performance.now() - d0;
    const items = useOverlays.getState().byWindow[p.id] ?? [];
    if (items.length) {
      // Overlays are placed on the window (stage); the picture sits centred in it.
      const sw = stageA >= picA ? box.h * stageA : box.w, sh = stageA >= picA ? box.h : box.w / stageA;
      ctx.translate(box.x - (sw - box.w) / 2, box.y - (sh - box.h) / 2);
      // Picture-in-pictures: their windows drawn at exactly this time, then placed with the other overlays.
      const pips = items.some((it) => it.kind === 'pip') ? await renderPipImages(items, t, sw, sh, opts) : undefined;
      drawOverlays(ctx as unknown as CanvasRenderingContext2D, sw, sh, items, t, pips);
    }
    ctx.restore();
  }
}

/** Output frame count and the master time of each frame. */
export function frameTimes(o: Pick<ExportOptions, 't0' | 't1' | 'zones' | 'fps'>): { frames: number; at: (i: number) => number; duration: number; normal: boolean } {
  const segs = segments(o.t0, o.t1, o.zones);
  const duration = outDuration(segs);
  return { frames: Math.max(1, Math.round(duration * o.fps)), at: (i) => outToMaster(segs, i / o.fps), duration, normal: allNormal(segs) };
}

export interface ExportProgress { frame: number; frames: number; phase: 'render' | 'palette' | 'write'; etaS: number | null }

/** Renders and encodes the export; writes `out`. */
export async function runExport(o: ExportOptions, out: string, onProgress: (p: ExportProgress) => void, signal: { cancelled: boolean }): Promise<{ path: string; bytes: number; frames: number; encoder?: string; timing: ExportTiming }> {
  const ft = frameTimes(o);
  if (o.format === 'gif' && ft.duration > GIF_MAX_SECONDS + 1e-6) throw new Error(`GIF export is limited to ${GIF_MAX_SECONDS} s.`);
  const W = o.width & ~1, H = o.height & ~1;
  const frames = ft.frames;
  const canvas = new OffscreenCanvas(W, H);
  const ctx = canvas.getContext('2d', { willReadFrequently: o.format === 'gif' })!;
  const placements = viewsToPlacements(o.views, W, H);
  if (!placements.length) throw new Error('Choose at least one window to export.');
  const tl = useTimeline.getState();
  const saved = { t: tl.t, playing: tl.playing };
  tl.setPlaying(false);
  setExporting(true);
  // Video windows shown directly or inside a picture-in-picture each get a sequential reader.
  const shownIds = placements.flatMap((p) => [p.id, ...(useOverlays.getState().byWindow[p.id] ?? []).filter((it) => it.kind === 'pip' && it.source).map((it) => it.source!)]);
  startExportReaders(shownIds.map((id) => exportSource(id)?.videoStream?.()).filter((s): s is string => !!s), o.t0, o.t1);
  const started = performance.now();
  const timing: ExportTiming = { render: 0, encode: 0, draw: {} };
  const eta = (i: number) => (i > 2 ? ((performance.now() - started) / 1000 / i) * (frames - i) : null);
  try {
    if (o.format === 'mp4') {
      const temp = await window.huskylog.packTempCreate();
      const sink = await H264Sink.create({ width: W, height: H, fps: o.fps, bitsPerPixel: 0.12 }, async (b) => { await window.huskylog.packTempWrite(temp, b); });
      const keyEvery = Math.max(1, Math.round(o.fps * 2));
      for (let i = 0; i < frames; i++) {
        if (signal.cancelled) throw new Error('Export cancelled');
        const t = ft.at(i);
        const r0 = performance.now();
        useTimeline.getState().setT(t);
        await renderComposite(ctx, placements, t, W, H, timing);
        const r1 = performance.now();
        const f = new VideoFrame(canvas, { timestamp: Math.round((i * 1e6) / o.fps), duration: Math.round(1e6 / o.fps) });
        await sink.add(f, i % keyEvery === 0);
        f.close();
        timing.render += r1 - r0; timing.encode += performance.now() - r1;
        onProgress({ frame: i + 1, frames, phase: 'render', etaS: eta(i + 1) });
      }
      const video = await sink.finish();
      const tracks: MuxTrack[] = [video];
      const runs: Run[] = [{ from: 'enc', offset: 0, size: sink.bytes }];
      let srcPath = '';
      // Audio only when everything plays at normal speed (it can't be sped up or slowed down here).
      if (o.audio && ft.normal) {
        const src = mediaSource(o.audio);
        const L0 = masterToLocal(o.audio, o.t0), L1 = masterToLocal(o.audio, o.t1);
        const pcm = src?.hasPcmAudio ? await src.pcmRange(L0, L1) : null;
        const tables = src && !src.hasPcmAudio ? await src.muxSource() : null;
        if (pcm) {
          // Uncompressed camera audio: encode to AAC and append it to the temp file after the video.
          const aac = await encodeAac(pcm.planes, pcm.rate);
          await window.huskylog.packTempWrite(temp, aac.bytes);
          tracks.push({ ...aac.track, shift: pcm.start - L0 - aac.delay });
          runs.push({ from: 'enc', offset: sink.bytes, size: aac.bytes.length });
        } else if (tables?.audio) {
          // Output time 0 = master t0 = local L0 of that video.
          const a = copyAudioTrack(tables.audio, L0, L0, L1);
          if (a) { tracks.push(a.track); runs.push(...a.runs); srcPath = useMedia.getState().videos[o.audio]!.path; }
        }
      }
      onProgress({ frame: frames, frames, phase: 'write', etaS: 0 });
      const mp4 = buildMp4(tracks);
      const bytes = await window.huskylog.exportWriteMp4(out, { src: srcPath, enc: temp, head: mp4.head, moov: mp4.moov, runs });
      return { path: out, bytes, frames, encoder: sink.mode, timing };
    }
    // GIF: render all frames, then one palette for the whole clip, then encode.
    const rgba: Uint8ClampedArray[] = [];
    for (let i = 0; i < frames; i++) {
      if (signal.cancelled) throw new Error('Export cancelled');
      const t = ft.at(i);
      useTimeline.getState().setT(t);
      const r0 = performance.now();
      await renderComposite(ctx, placements, t, W, H, timing);
      timing.render += performance.now() - r0;
      rgba.push(ctx.getImageData(0, 0, W, H).data);
      onProgress({ frame: i + 1, frames, phase: 'render', etaS: eta(i + 1) });
    }
    onProgress({ frame: frames, frames, phase: 'palette', etaS: null });
    const enc = new GifEncoder(W, H, buildPalette(samplePixels(rgba)), o.fps);
    for (let i = 0; i < rgba.length; i++) {
      if (signal.cancelled) throw new Error('Export cancelled');
      enc.addFrame(rgba[i]!);
      if (i % 5 === 4) await new Promise((r) => setTimeout(r, 0));
    }
    onProgress({ frame: frames, frames, phase: 'write', etaS: 0 });
    const bytes = await window.huskylog.exportWriteFile(out, enc.finish());
    return { path: out, bytes, frames, timing };
  } finally {
    stopExportReaders();
    setExporting(false);
    const s = useTimeline.getState();
    s.setT(saved.t);
    s.setPlaying(saved.playing);
  }
}

// Test hook: render composites directly (scripts/e2e-pip-sync.mjs).
(window.__hl as Record<string, unknown>)['exporter'] = { renderComposite, computeLayout, viewsToPlacements, layoutViews, frameTimes };
