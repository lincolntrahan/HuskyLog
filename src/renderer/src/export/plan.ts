import { create } from 'zustand';
import { cleanZones, type SpeedZone } from '@core/export/timemap';
import { useMedia } from '../data/media';
import { streamSolution } from '../data/sync';
import { timeDomain, useTimeline } from '../data/timeline';
import { useApp } from '../store';
import { frameTimes, GIF_MAX_SECONDS, GIF_MAX_WIDTH, layoutViews, type ExportOptions, type ExportView, type LayoutKind } from './exporter';
import { exportSource, exportSources, isShown } from './registry';

/**
 * The export plan (Export tab, DESIGN Appendix Q): which windows go where in
 * the frame, the exported range and its speed zones, and the output settings.
 * Kept while the app runs and saved with the workspace.
 */
export const RES: [string, number, number][] = [['720p', 1280, 720], ['1080p', 1920, 1080], ['4K', 3840, 2160], ['Square 1080', 1080, 1080], ['Vertical 1080', 1080, 1920]];
export const GIF_W = [480, 640, 800];
export const SPEEDS = [0.1, 0.25, 0.5, 2, 4, 8];

export interface ExportPlanData {
  views: ExportView[];
  range: [number, number] | null;
  zones: SpeedZone[];
  format: 'mp4' | 'gif';
  res: string;
  custom: { w: number; h: number };
  fps: number;
  gifW: number;
  gifFps: number;
  /** Video whose audio goes in ('' none, null: pick a default). */
  audio: string | null;
  /** Range follows the workspace crop. */
  useCrop: boolean;
}
interface PlanState extends ExportPlanData {
  set: (p: Partial<ExportPlanData>) => void;
  patchView: (id: string, p: Partial<ExportView>) => void;
  removeView: (id: string) => void;
  addView: (id: string) => void;
  /** Moves a view up (+1, drawn later = on top) or down (−1). */
  restack: (id: string, dir: 1 | -1) => void;
  setZones: (z: SpeedZone[]) => void;
}

const DEFAULTS: ExportPlanData = { views: [], range: null, zones: [], format: 'mp4', res: '1080p', custom: { w: 1920, h: 1080 }, fps: 30, gifW: 640, gifFps: 15, audio: null, useCrop: false };

export const useExportPlan = create<PlanState>((set, get) => ({
  ...DEFAULTS,
  set: (p) => set(p),
  patchView: (id, p) => set({ views: get().views.map((v) => (v.id === id ? { ...v, ...p } : v)) }),
  removeView: (id) => set({ views: get().views.filter((v) => v.id !== id) }),
  addView: (id) => {
    if (get().views.some((v) => v.id === id)) return;
    // A new view goes on top, as a quarter-size inset in the bottom-right corner.
    const n = get().views.length;
    set({ views: [...get().views, { id, rect: { x: 0.62 - 0.03 * (n % 4), y: 0.6 - 0.03 * (n % 4), w: 0.35, h: 0.35 }, fit: 'fit' }] });
  },
  restack: (id, dir) => {
    const v = [...get().views], i = v.findIndex((x) => x.id === id), j = i + dir;
    if (i < 0 || j < 0 || j >= v.length) return;
    [v[i], v[j]] = [v[j]!, v[i]!];
    set({ views: v });
  },
  setZones: (z) => set({ zones: cleanZones(z) }),
}));

/** Output size in pixels. */
export function outputSize(p: Pick<ExportPlanData, 'format' | 'res' | 'custom' | 'gifW'>): { W: number; H: number } {
  const preset = RES.find((r) => r[0] === p.res);
  const [w, h] = preset ? [preset[1], preset[2]] : [p.custom.w, p.custom.h];
  if (p.format === 'gif') { const W = Math.min(GIF_MAX_WIDTH, p.gifW); return { W, H: Math.round((W * h) / w / 2) * 2 }; }
  return { W: w & ~1, H: h & ~1 };
}

/** The plan as export options (null when nothing can be exported yet). */
/** The format that will be written: GIF only while the output fits its length limit. */
export function effectiveFormat(p: ExportPlanData = useExportPlan.getState()): 'mp4' | 'gif' {
  return p.format === 'gif' && planDuration(p) > GIF_MAX_SECONDS + 1e-6 ? 'mp4' : p.format;
}

export function planOptions(p0: ExportPlanData = useExportPlan.getState()): ExportOptions | null {
  const p = { ...p0, format: effectiveFormat(p0) };
  const views = p.views.filter((v) => exportSource(v.id));
  if (!views.length || !p.range || p.range[1] - p.range[0] <= 0) return null;
  const { W, H } = outputSize(p);
  const zones = cleanZones(p.zones, p.range[0], p.range[1]);
  const normal = zones.every((z) => Math.abs(z.speed - 1) < 1e-9);
  return {
    views, t0: p.range[0], t1: p.range[1], zones, width: W, height: H,
    fps: p.format === 'gif' ? p.gifFps : p.fps, format: p.format,
    audio: p.format === 'mp4' && normal && p.audio ? p.audio : null,
  };
}

// ---- "As on screen": the Review layout as it was last seen ----
interface ScreenRect { id: string; l: number; t: number; r: number; b: number }
let screenSnap: ScreenRect[] = [];
/** Remembers where the Review windows are (call while Review is shown). */
export function snapshotScreen(): void {
  const doc = document;
  const rects = exportSources().map((s) => ({ s, el: s.content() })).filter(({ el }) => isShown(el) && el!.ownerDocument === doc)
    .map(({ s, el }) => { const r = el!.getBoundingClientRect(); return { id: s.id, l: r.left, t: r.top, r: r.right, b: r.bottom }; });
  if (rects.length) screenSnap = rects;
}
/** The remembered Review layout fitted into a W×H frame. */
export function screenViews(W: number, H: number): ExportView[] {
  const rs = screenSnap.filter((r) => exportSource(r.id));
  if (!rs.length) return layoutViews(exportSources().map((s) => s.id), 'grid', W, H);
  const x0 = Math.min(...rs.map((r) => r.l)), y0 = Math.min(...rs.map((r) => r.t));
  const bw = Math.max(...rs.map((r) => r.r)) - x0, bh = Math.max(...rs.map((r) => r.b)) - y0;
  const s = Math.min(W / bw, H / bh), ox = (W - bw * s) / 2, oy = (H - bh * s) / 2;
  return rs.map((r) => ({ id: r.id, fit: 'fill', rect: { x: (ox + (r.l - x0) * s) / W, y: (oy + (r.t - y0) * s) / H, w: ((r.r - r.l) * s) / W, h: ((r.b - r.t) * s) / H } }));
}
// Leaving Review: remember its layout for "As on screen".
export const watchScreenLayout = () => useApp.subscribe((s, p) => { if (p.tab === 'review' && s.tab !== 'review') snapshotScreen(); });

/** A layout preset applied to the plan (the windows in the plan, or every window). */
export function applyPreset(kind: LayoutKind | 'screen'): void {
  const p = useExportPlan.getState();
  const { W, H } = outputSize(p);
  const ids = p.views.length ? p.views.map((v) => v.id) : exportSources().map((s) => s.id);
  p.set({ views: kind === 'screen' ? screenViews(W, H).filter((v) => !p.views.length || ids.includes(v.id)) : layoutViews(ids, kind, W, H) });
}

let lastCrop = '';
/** Fills in what the plan doesn't have yet when the Export tab opens. */
export function ensurePlanDefaults(): void {
  const p = useExportPlan.getState();
  const tl = useTimeline.getState();
  const patch: Partial<ExportPlanData> = {};
  if (!p.views.some((v) => exportSource(v.id))) {
    const { W, H } = outputSize(p);
    patch.views = screenSnap.length ? screenViews(W, H) : layoutViews(exportSources().map((s) => s.id), 'grid', W, H);
  }
  // A new workspace crop becomes the range ("Crop to range" ticked).
  const cropKey = JSON.stringify(tl.crop);
  if (tl.crop && cropKey !== lastCrop) { patch.range = [...tl.crop]; patch.useCrop = true; }
  else if (!p.range) patch.range = tl.range ? [...tl.range] : tl.crop ? [...tl.crop] : timeDomain();
  lastCrop = cropKey;
  if (p.audio === null) {
    const m = useMedia.getState();
    patch.audio = m.order.find((id) => m.videos[id]?.audio && streamSolution(id)?.status !== 'unsynced') ?? '';
  }
  if (Object.keys(patch).length) p.set(patch);
}

/** Restores a saved plan (workspace); unknown windows are dropped later. */
export function restorePlan(saved: Partial<ExportPlanData> | undefined | null): void {
  useExportPlan.setState({ ...DEFAULTS, ...(saved ?? {}) });
  lastCrop = JSON.stringify(useTimeline.getState().crop);
}
export function savedPlan(): ExportPlanData {
  const { set: _s, patchView: _p, removeView: _r, addView: _a, restack: _k, setZones: _z, ...data } = useExportPlan.getState();
  return data;
}

/** Output length in seconds of the plan. */
export function planDuration(p: ExportPlanData = useExportPlan.getState()): number {
  return p.range ? frameTimes({ t0: p.range[0], t1: p.range[1], zones: p.zones, fps: 30 }).duration : 0;
}

export function parseTime(s: string): number | null {
  const m = /^\s*(-)?(?:(\d+):)?(\d+(?:\.\d*)?)\s*$/.exec(s);
  if (!m) return null;
  const v = (m[2] ? Number(m[2]) * 60 : 0) + Number(m[3]);
  return m[1] ? -v : v;
}
