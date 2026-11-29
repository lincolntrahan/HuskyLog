import { fitBox } from '@core/video/adjust';
import { drawMessage, exportSource, isExporting, isShown, sourceAspect, type DrawOpts } from '../export/registry';
import { useOverlays, type OverlayItem } from './model';
import { drawOverlays, hexA } from './draw';

type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/**
 * Picture-in-picture widget: another window drawn inside this one, so one
 * export frame can carry several views (3D map, other cameras, a rolling graph).
 *
 * Live, a shown source is copied straight from its screen pixels (live()); a
 * hidden one (an inactive tab) renders with its export draw() in the
 * background and the latest finished picture is shown. Export always uses
 * draw() at the exact frame time (renderPipImages). The source's own
 * overlays are drawn on top, except its picture-in-pictures (no nesting).
 */

/** The box the source's picture fills inside the widget (its own shape, centred). */
export function pipBox(item: OverlayItem, w: number, h: number): { x: number; y: number; w: number; h: number } {
  if (!item.source) return { x: 0, y: 0, w, h };
  return fitBox(sourceAspect(item.source), w, h);
}

const nestedOverlays = (source: string, t: number, ctx: Ctx, w: number, h: number) => {
  const items = (useOverlays.getState().byWindow[source] ?? []).filter((o) => o.kind !== 'pip');
  if (items.length) drawOverlays(ctx as CanvasRenderingContext2D, w, h, items, t);
};

/** Renders a source window at time t into a new canvas of w×h (export, hidden sources). */
async function renderSource(source: string, t: number, w: number, h: number, opts?: DrawOpts): Promise<OffscreenCanvas | null> {
  const src = exportSource(source);
  if (!src || w < 2 || h < 2) return null;
  const c = new OffscreenCanvas(Math.round(w), Math.round(h));
  const ctx = c.getContext('2d')!;
  await src.draw(ctx, t, c.width, c.height, opts);
  nestedOverlays(source, t, ctx, c.width, c.height);
  return c;
}

/** Export: every picture-in-picture of these overlays rendered at master time t (keyed by overlay id). */
export async function renderPipImages(items: OverlayItem[], t: number, w: number, h: number, opts?: DrawOpts): Promise<Map<string, CanvasImageSource>> {
  const out = new Map<string, CanvasImageSource>();
  for (const it of items) {
    if (it.kind !== 'pip' || !it.source) continue;
    const bw = it.rect.w * w, bh = it.rect.h * h;
    const b = pipBox(it, bw, bh);
    const img = await renderSource(it.source, t, b.w, b.h, opts);
    if (img) out.set(it.id, img);
  }
  return out;
}

// ---- hidden sources, live: background renders, latest wins ----
interface Cached { img: OffscreenCanvas | null; t: number; w: number; h: number; busy: boolean }
const cache = new Map<string, Cached>();
const listeners = new Set<() => void>();
/** Called when a background picture finished (the overlay layer redraws). */
export function onPipReady(l: () => void): () => void { listeners.add(l); return () => listeners.delete(l); }

function requestRender(item: OverlayItem, t: number, w: number, h: number): void {
  const key = `${item.id}|${item.source}`;
  const c = cache.get(key) ?? { img: null, t: NaN, w: 0, h: 0, busy: false };
  cache.set(key, c);
  if (c.busy || isExporting() || (c.t === t && Math.abs(c.w - w) < 1 && Math.abs(c.h - h) < 1)) return;
  c.busy = true;
  void renderSource(item.source!, t, w, h).then((img) => {
    c.img = img; c.t = t; c.w = w; c.h = h;
  }).catch(() => undefined).finally(() => {
    c.busy = false;
    listeners.forEach((l) => l());
  });
}

/** Live drawing (overlay layer) or export (with `img` from renderPipImages). */
export function drawPip(ctx: CanvasRenderingContext2D, item: OverlayItem, x: number, y: number, w: number, h: number, t: number, img?: CanvasImageSource, dpr = 1): void {
  const st = item.style;
  ctx.save();
  if (st.opacity > 0) { ctx.fillStyle = hexA(st.bg, st.opacity); ctx.fillRect(x, y, w, h); }
  const src = item.source ? exportSource(item.source) : undefined;
  const b = pipBox(item, w, h);
  ctx.translate(x + b.x, y + b.y);
  ctx.beginPath(); ctx.rect(0, 0, b.w, b.h); ctx.clip();
  if (!item.source || !src) {
    ctx.fillStyle = 'rgba(0,0,0,0.5)'; ctx.fillRect(0, 0, b.w, b.h);
    ctx.fillStyle = '#c8ced6'; ctx.font = `${Math.max(10, Math.min(14, b.h * 0.08))}px Segoe UI, sans-serif`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(item.source ? 'That window was closed' : 'Pick a window in the widget menu', b.w / 2, b.h / 2);
  } else if (img) {
    ctx.drawImage(img, 0, 0, b.w, b.h);
  } else if (isShown(src.content()) && src.live?.(ctx, b.w, b.h)) {
    nestedOverlays(item.source, t, ctx, b.w, b.h);
  } else {
    // Hidden window: show the last background render, ask for a fresh one.
    const c = cache.get(`${item.id}|${item.source}`);
    if (c?.img) ctx.drawImage(c.img, 0, 0, b.w, b.h);
    else drawMessage(ctx, b.w, b.h, 'Rendering…');
    requestRender(item, t, Math.round(b.w * dpr), Math.round(b.h * dpr));
  }
  ctx.restore();
  if (item.border ?? true) {
    ctx.save();
    ctx.strokeStyle = hexA(st.color, 0.85); ctx.lineWidth = Math.max(1, Math.min(w, h) * 0.006);
    ctx.strokeRect(x + b.x + ctx.lineWidth / 2, y + b.y + ctx.lineWidth / 2, b.w - ctx.lineWidth, b.h - ctx.lineWidth);
    ctx.restore();
  }
}

/** Forgets background renders (a widget was removed or its source changed). */
export function dropPipCache(id: string): void { for (const k of [...cache.keys()]) if (k.startsWith(`${id}|`)) cache.delete(k); }
