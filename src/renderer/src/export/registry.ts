/**
 * Export sources (DESIGN §7 "drawFrame", §10): every exportable window
 * registers how to draw itself onto a canvas at an exact master time.
 * Overlays are drawn on top by the compositor, relative to `content()`.
 */
export interface ExportSource {
  id: string;            // dockview panel id
  type: string;          // map3d, video, graph, adi
  title: string;
  /** The element overlays are positioned in (also used for "as on screen"). */
  content(): HTMLElement | null;
  /** Draws the window at master time t into (0, 0, w, h) of ctx. `preview`: a quick
   *  draft is fine (the 3D map doesn't wait long for tiles). */
  draw(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, t: number, w: number, h: number, opts?: DrawOpts): Promise<void>;
  /** Shape (width / height) of the picture itself when it is letterboxed inside the
   *  window (a video); export fits or fills views to this. Default: the window's shape. */
  aspect?(): number | undefined;
  /** Video windows: the stream they show (export reads it sequentially). */
  videoStream?(): string | undefined;
  /**
   * Draws what the window shows on screen right now into (0, 0, w, h), at once
   * (no decoding): picture-in-picture widgets use it while the window is shown.
   * Returns false when it can't (then the widget renders with draw()).
   */
  live?(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, w: number, h: number): boolean;
}

export interface DrawOpts { preview?: boolean }

/** True while an export runs: live Video windows stop decoding so frames aren't decoded twice. */
let exporting = false;
export const isExporting = () => exporting;
export function setExporting(on: boolean) { exporting = on; }

const sources = new Map<string, ExportSource>();
const listeners = new Set<() => void>();

export function registerExportSource(s: ExportSource): () => void {
  sources.set(s.id, s);
  listeners.forEach((l) => l());
  return () => {
    if (sources.get(s.id) === s) sources.delete(s.id);
    listeners.forEach((l) => l());
  };
}
export const exportSources = (): ExportSource[] => [...sources.values()];
export const exportSource = (id: string) => sources.get(id);
export function onExportSourcesChange(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** Width / height of a window's content: measured while it is shown, remembered while it's hidden. */
const aspects = new Map<string, number>();
export function sourceAspect(id: string): number {
  const el = sources.get(id)?.content();
  if (el && el.isConnected && el.clientWidth > 0 && el.clientHeight > 0) aspects.set(id, el.clientWidth / el.clientHeight);
  return aspects.get(id) ?? 16 / 9;
}

/** True when the element is actually shown (an inactive tab has no size). */
export function isShown(el: HTMLElement | null): boolean {
  return !!el && el.isConnected && el.clientWidth > 0 && el.clientHeight > 0;
}

/** Draws "message" centred on a dark background (out of range, not synced…). */
export function drawMessage(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, w: number, h: number, msg: string): void {
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = '#8a94a3'; ctx.font = `${Math.max(11, Math.round(h * 0.04))}px Segoe UI, sans-serif`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText(msg, w / 2, h / 2);
  ctx.textAlign = 'left';
}
