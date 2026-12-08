import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { fitBox } from '@core/video/adjust';
import { dragRect, snapRect, type Handle, type NRect } from '@core/overlay/rect';
import { useTimeline } from '../data/timeline';
import { drawOverlays, markerText } from './draw';
import { useNotes } from '../data/notes';
import { newWidget, quietChange, useOverlays, type OverlayItem } from './model';
import { lineValue, useOverlayData } from './values';
import { OverlayEditor } from './OverlayEditor';

/** The bit of dockview's panel api the layer needs (parameters round-trip). */
export interface ParamsApi {
  id: string;
  updateParameters: (p: Record<string, unknown>) => void;
}

const EMPTY: OverlayItem[] = [];
const HANDLES: Handle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

/**
 * Overlay layer for one window (DESIGN §7.7). A canvas on top of the window's
 * content draws every overlay at the master playhead. In edit mode, boxes on
 * top of the canvas can be dragged, resized and edited; positions are
 * normalized (0–1), so they survive resizes and export resolutions.
 * The parent element must be position: relative.
 *
 * `picture`: shape of a letterboxed picture (video windows). The layer then
 * covers just the picture, so overlays move and scale with it (also in export);
 * older overlays placed on the whole window are converted once.
 */
export function OverlayLayer({ api, initial, picture }: { api: ParamsApi; initial?: OverlayItem[]; picture?: number }) {
  const win = api.id;
  const items = useOverlays((s) => s.byWindow[win] ?? EMPTY);
  const editing = useOverlays((s) => s.editing === win);
  const selected = useOverlays((s) => s.selected);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  /** The area overlays are placed in: the picture (video) or the whole window. */
  const frameRef = useRef<HTMLDivElement>(null);

  // Restore from the panel's saved parameters once (the removed picture-in-picture widget is dropped), then mirror changes back.
  useEffect(() => {
    const st = useOverlays.getState();
    const keep = (initial ?? []).filter((o) => (o as { kind: string }).kind !== 'pip');
    if (!st.byWindow[win] && keep.length) st.set(win, keep);
  }, [win]); // eslint-disable-line react-hooks/exhaustive-deps

  // Where the picture sits in the window (the layer covers it), from the parent's size.
  const [box, setBox] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  useLayoutEffect(() => {
    const parent = rootRef.current?.parentElement;
    if (!parent || !picture) { setBox(null); return; }
    const upd = () => {
      const W = parent.clientWidth, H = parent.clientHeight;
      if (!W || !H) return;
      const b = fitBox(picture, W, H);
      setBox((o) => (o && Math.abs(o.x - b.x) < 0.5 && Math.abs(o.y - b.y) < 0.5 && Math.abs(o.w - b.w) < 0.5 && Math.abs(o.h - b.h) < 0.5 ? o : b));
      // Older overlays were placed on the whole window: move them onto the picture, same place on screen.
      const st = useOverlays.getState(), list = st.byWindow[win] ?? [];
      if (list.some((o) => o.space !== 'picture')) {
        // Same widgets in the same places: not an edit (a saved workspace stays saved).
        quietChange.run(() => st.set(win, list.map((o) => (o.space === 'picture' ? o : {
          ...o, space: 'picture' as const,
          rect: { x: (o.rect.x * W - b.x) / b.w, y: (o.rect.y * H - b.y) / b.h, w: (o.rect.w * W) / b.w, h: (o.rect.h * H) / b.h },
        }))));
      }
    };
    upd();
    const ro = new ResizeObserver(upd);
    ro.observe(parent);
    return () => ro.disconnect();
  }, [picture, win, items.length]);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    api.updateParameters({ overlays: items });
  }, [items]); // eslint-disable-line react-hooks/exhaustive-deps

  // Live drawing: playhead, data arrival, item edits and resizes.
  useEffect(() => {
    const canvas = canvasRef.current!, root = frameRef.current!;
    const hl = window.__hl as Record<string, unknown>;
    const diag = { draws: 0, lines: [] as string[][], w: 0, h: 0 };
    hl[`overlay:${win}`] = diag;
    const draw = () => {
      const w = root.clientWidth, h = root.clientHeight;
      const dpr = (root.ownerDocument.defaultView ?? window).devicePixelRatio || 1;
      if (!w || !h) return;
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
      }
      const ctx = canvas.getContext('2d')!;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const t = useTimeline.getState().t;
      drawOverlays(ctx, w, h, items, t, editing);
      diag.draws++; diag.w = w; diag.h = h;
      diag.lines = items.map((it) => {
        if (it.kind === 'marker') { const m = markerText(it, t); return m ? [m.name, m.time] : []; }
        return (it.lines ?? []).map((l) => { const v = lineValue(l, it, t); return `${v.label} ${v.text}`.trim(); });
      });
    };
    draw();
    const u1 = useTimeline.subscribe((s, p) => { if (s.t !== p.t) draw(); });
    const u2 = useOverlayData.subscribe(draw);
    const u3 = useNotes.subscribe((s, p) => { if (s.marks !== p.marks) draw(); });
    const ro = new ResizeObserver(draw);
    ro.observe(root);
    return () => { u1(); u2(); u3(); ro.disconnect(); };
  }, [items, win, editing]);

  // Edit-mode keys on the host window (works inside pop-outs too).
  useEffect(() => {
    if (!editing) return;
    const host = rootRef.current!.ownerDocument.defaultView ?? window;
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement).tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      const st = useOverlays.getState();
      if (e.key === 'Escape') { st.setEditing(null); return; }
      const sel = (st.byWindow[win] ?? []).find((o) => o.id === st.selected);
      if (!sel) return;
      if (e.key === 'Delete' || e.key === 'Backspace') { st.remove(win, sel.id); e.preventDefault(); return; }
      const step = e.shiftKey ? 0.02 : 0.004;
      const d: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
      const m = d[e.key];
      if (m) { st.patch(win, sel.id, { rect: dragRect(sel.rect, 'move', m[0], m[1]) }); e.preventDefault(); e.stopPropagation(); }
    };
    host.addEventListener('keydown', onKey, true);
    return () => host.removeEventListener('keydown', onKey, true);
  }, [editing, win]);

  const startDrag = (e: React.MouseEvent, item: OverlayItem, handle: Handle) => {
    e.stopPropagation(); e.preventDefault();
    // preventDefault keeps focus where it was; drop it so arrow keys nudge this overlay.
    (e.currentTarget.ownerDocument.activeElement as HTMLElement | null)?.blur?.();
    const st = useOverlays.getState();
    st.select(item.id);
    const root = frameRef.current!;
    const host = root.ownerDocument.defaultView ?? window;
    const W = root.clientWidth, H = root.clientHeight;
    const x0 = e.clientX, y0 = e.clientY, r0: NRect = item.rect;
    const onMove = (ev: MouseEvent) => {
      let r = dragRect(r0, handle, (ev.clientX - x0) / W, (ev.clientY - y0) / H);
      if (handle === 'move' && !ev.altKey) r = snapRect(r);
      useOverlays.getState().patch(win, item.id, { rect: r });
    };
    const onUp = () => { host.removeEventListener('mousemove', onMove); host.removeEventListener('mouseup', onUp); };
    host.addEventListener('mousemove', onMove);
    host.addEventListener('mouseup', onUp);
  };

  const st = useOverlays.getState;
  const sel = items.find((o) => o.id === selected);
  // The editor panel sits on the side of the window away from the widget (the picture may be letterboxed).
  const rootW = rootRef.current?.clientWidth || 0;
  const selCentre = sel ? (box && rootW ? (box.x + (sel.rect.x + sel.rect.w / 2) * box.w) / rootW : sel.rect.x + sel.rect.w / 2) : 0.5;
  return (
    <div ref={rootRef} className={`overlay-layer${editing ? ' editing' : ''}`} data-window={win}>
      {editing && <div className="overlay-backdrop" onMouseDown={() => st().select(null)} />}
      {/* Overlays live on the picture (video) or the whole window; the editing panels use the whole window. */}
      <div ref={frameRef} className="overlay-frame" style={box ? { left: box.x, top: box.y, width: box.w, height: box.h } : { inset: 0 }}>
        <canvas ref={canvasRef} className="overlay-canvas" />
        {editing && items.map((it) => (
            <div key={it.id} className={`overlay-box${it.id === selected ? ' sel' : ''}`} data-overlay={it.id}
              style={{ left: `${it.rect.x * 100}%`, top: `${it.rect.y * 100}%`, width: `${it.rect.w * 100}%`, height: `${it.rect.h * 100}%` }}
              onMouseDown={(e) => startDrag(e, it, 'move')}>
              <span className="overlay-tag">{it.kind === 'adi' ? 'Horizon' : it.kind === 'sticks' ? 'Sticks' : it.kind === 'marker' ? 'Marker' : 'Readout'}</span>
              {it.id === selected && HANDLES.map((h) => (
                <span key={h} className={`overlay-handle h-${h}`} data-handle={h} onMouseDown={(e) => startDrag(e, it, h)} />
              ))}
            </div>
          ))}
      </div>
      {editing && (
        <>
          <div className="overlay-toolbar" onMouseDown={(e) => e.stopPropagation()}>
            <button onClick={() => st().add(win, picture ? { ...newWidget(), space: 'picture' } : newWidget())} title="Add a widget, then pick its type (readout, horizon, pilot sticks, marker) in its menu">＋ Widget</button>
            <span className="muted small" title="drag to move (Alt: no snap) · handles resize · arrows nudge · Del removes">drag to move (Alt: no snap) · handles resize · arrows nudge · Del removes</span>
            <button className="primary" onClick={() => st().setEditing(null)}>Done</button>
          </div>
          {sel && <OverlayEditor win={win} item={sel} side={selCentre < 0.5 ? 'right' : 'left'} />}
        </>
      )}
    </div>
  );
}
