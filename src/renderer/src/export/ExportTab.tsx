import { useEffect, useRef, useState } from 'react';
import { dragRect, type Handle, type NRect } from '@core/overlay/rect';
import { masterToOut, outDuration, outToMaster, segments } from '@core/export/timemap';
import { useMedia } from '../data/media';
import { streamSolution, useSync } from '../data/sync';
import { fmtTime, useTimeline } from '../data/timeline';
import { sessionName, useSession } from '../data/workspace';
import { useOverlays } from '../overlay/model';
import { useNotes } from '../data/notes';
import { useApp } from '../store';
import { frameTimes, GIF_MAX_SECONDS, layoutViews, renderComposite, runExport, viewsToPlacements, type ExportProgress, type FitMode, type LayoutKind } from './exporter';
import { applyPreset, effectiveFormat, ensurePlanDefaults, GIF_W, outputSize, planOptions, RES, screenViews, useExportPlan, watchScreenLayout } from './plan';
import { exportSource, exportSources, onExportSourcesChange, setExporting, sourceAspect } from './registry';
import { ExportTrack } from './ExportTrack';

const HANDLES: Handle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
const TYPE_NAMES: Record<string, string> = { video: 'Video', map3d: '3D map', graph: 'Graph', adi: 'Horizon' };
const fmtBytes = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
const SNAP_PX = 7;

/** Snaps a dragged rect's edges to the frame, its centre lines and the other views' edges (within SNAP_PX). */
function snapTo(r: NRect, handle: Handle, others: NRect[], pw: number, ph: number): NRect {
  const xs = [0, 0.5, 1, ...others.flatMap((o) => [o.x, o.x + o.w])], ys = [0, 0.5, 1, ...others.flatMap((o) => [o.y, o.y + o.h])];
  const near = (v: number, cands: number[], px: number) => { let best: number | null = null, d = SNAP_PX / px; for (const c of cands) if (Math.abs(c - v) < d) { d = Math.abs(c - v); best = c; } return best; };
  const out = { ...r };
  if (handle === 'move') {
    const dx0 = near(r.x, xs, pw), dx1 = near(r.x + r.w, xs, pw), dy0 = near(r.y, ys, ph), dy1 = near(r.y + r.h, ys, ph);
    if (dx0 !== null) out.x = dx0; else if (dx1 !== null) out.x = dx1 - r.w;
    if (dy0 !== null) out.y = dy0; else if (dy1 !== null) out.y = dy1 - r.h;
    return out;
  }
  if (handle.includes('w')) { const s = near(r.x, xs, pw); if (s !== null) { out.w += out.x - s; out.x = s; } }
  if (handle.includes('e')) { const s = near(r.x + r.w, xs, pw); if (s !== null) out.w = s - out.x; }
  if (handle.includes('n')) { const s = near(r.y, ys, ph); if (s !== null) { out.h += out.y - s; out.y = s; } }
  if (handle.includes('s')) { const s = near(r.y + r.h, ys, ph); if (s !== null) out.h = s - out.y; }
  return out;
}

/**
 * Export tab (DESIGN Appendix Q): a preview of the exported frame where the
 * windows can be dragged and resized, output settings, and a track below to
 * trim the export and give parts of it another speed.
 */
export function ExportTab() {
  const plan = useExportPlan();
  const tab = useApp((s) => s.tab);
  const active = tab === 'export';
  const media = useMedia();
  const [, bump] = useState(0);
  useEffect(() => onExportSourcesChange(() => bump((n) => n + 1)), []);
  const sources = exportSources();
  const [selected, setSelected] = useState<string | null>(null);
  const [progress, setProgress] = useState<ExportProgress | null>(null);
  const [result, setResult] = useState<{ path: string; bytes: number; frames: number; encoder?: string } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const signal = useRef({ cancelled: false });
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [stage, setStage] = useState({ w: 0, h: 0 });

  useEffect(() => watchScreenLayout(), []);
  useEffect(() => { if (active) ensurePlanDefaults(); else setPlaying(false); }, [active]);

  const fmt = effectiveFormat(plan);
  const { W, H } = outputSize({ ...plan, format: fmt });
  const opts = planOptions(plan);
  const ft = plan.range ? frameTimes({ t0: plan.range[0], t1: plan.range[1], zones: plan.zones, fps: opts?.fps ?? plan.fps }) : null;
  const gifOk = !!ft && ft.duration <= GIF_MAX_SECONDS + 1e-6;

  // Preview size: the output's shape, as large as the stage allows.
  useEffect(() => {
    const el = stageRef.current!;
    const ro = new ResizeObserver(() => setStage({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const pad = 12;
  const s = Math.max(0.01, Math.min((stage.w - 2 * pad) / W, (stage.h - 2 * pad) / H));
  const pw = Math.max(1, Math.floor(W * s)), ph = Math.max(1, Math.floor(H * s));
  const sizeRef = useRef({ pw, ph });
  sizeRef.current = { pw, ph };

  // ---- preview rendering: latest wins; skipped while an export runs ----
  const renderState = useRef({ busy: false, again: false });
  const renderPreview = async () => {
    const c = canvasRef.current;
    const rs = renderState.current;
    if (!c || !active || progress) return;
    if (rs.busy) { rs.again = true; return; }
    rs.busy = true;
    try {
      do {
        rs.again = false;
        const p = useExportPlan.getState();
        const { W: ow, H: oh } = outputSize({ ...p, format: effectiveFormat(p) });
        const dpr = window.devicePixelRatio || 1;
        if (sizeRef.current.pw < 40) return; // not laid out yet
        const rw = Math.max(2, Math.min(ow, Math.round(sizeRef.current.pw * dpr))), rh = Math.max(2, Math.round((rw * oh) / ow));
        const off = new OffscreenCanvas(rw, rh);
        const t = useTimeline.getState().t;
        await renderComposite(off.getContext('2d')!, viewsToPlacements(p.views, rw, rh), t, rw, rh, undefined, { preview: true });
        if (c.width !== rw || c.height !== rh) { c.width = rw; c.height = rh; }
        c.getContext('2d')!.drawImage(off, 0, 0);
        (window.__hl as Record<string, unknown>)['exportPreview'] = { t, w: rw, h: rh, renders: (((window.__hl as Record<string, { renders?: number }>)['exportPreview']?.renders) ?? 0) + 1 };
      } while (rs.again);
    } finally { rs.busy = false; }
  };
  const renderRef = useRef(renderPreview);
  renderRef.current = renderPreview;
  useEffect(() => {
    if (!active) return;
    const go = () => { if (!playingRef.current) void renderRef.current(); };
    go();
    const u = [
      useTimeline.subscribe((a, b) => { if (a.t !== b.t) go(); }),
      useExportPlan.subscribe((a, b) => { if (a.views !== b.views || a.res !== b.res || a.custom !== b.custom || a.format !== b.format || a.gifW !== b.gifW) go(); }),
      useOverlays.subscribe((a, b) => { if (a.byWindow !== b.byWindow) go(); }),
      useSync.subscribe(go), useMedia.subscribe(go), useNotes.subscribe((a, b) => { if (a.marks !== b.marks) go(); }),
    ];
    return () => u.forEach((f) => f());
  }, [active, pw, ph, !!progress]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- preview playback over the export (its speeds included) ----
  const playingRef = useRef(false);
  playingRef.current = playing;
  useEffect(() => {
    if (!playing) return;
    const p = useExportPlan.getState();
    if (!p.range) { setPlaying(false); return; }
    const segs = segments(p.range[0], p.range[1], p.zones);
    const dur = outDuration(segs);
    let u0 = masterToOut(segs, useTimeline.getState().t);
    if (u0 >= dur - 1e-3) u0 = 0;
    const start = performance.now();
    let stop = false;
    setExporting(true); // the hidden Review windows stop decoding meanwhile
    void (async () => {
      while (!stop) {
        const u = u0 + (performance.now() - start) / 1000;
        useTimeline.getState().setT(outToMaster(segs, Math.min(u, dur)));
        await renderRef.current();
        if (u >= dur) { setPlaying(false); break; }
        await new Promise((r) => setTimeout(r, 0));
      }
    })();
    return () => { stop = true; setExporting(false); };
  }, [playing]);

  // ---- dragging views in the preview ----
  const startDrag = (e: React.MouseEvent, id: string, handle: Handle) => {
    if (e.button !== 0 || progress) return;
    e.preventDefault(); e.stopPropagation();
    setSelected(id);
    const v = useExportPlan.getState().views.find((x) => x.id === id);
    if (!v) return;
    const x0 = e.clientX, y0 = e.clientY, r0 = v.rect;
    const others = useExportPlan.getState().views.filter((x) => x.id !== id).map((x) => x.rect);
    const move = (ev: MouseEvent) => {
      let r = dragRect(r0, handle, (ev.clientX - x0) / pw, (ev.clientY - y0) / ph, 0.04);
      // Shift while resizing: keep the box's shape.
      if (handle !== 'move' && ev.shiftKey) { const a = (r0.w * W) / (r0.h * H); if (handle === 'n' || handle === 's') r = { ...r, w: (r.h * H * a) / W }; else r = { ...r, h: (r.w * W) / a / H }; }
      if (!ev.altKey) r = snapTo(r, handle, others, pw, ph);
      useExportPlan.getState().patchView(id, { rect: r });
    };
    const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  };
  // Arrow keys nudge the selected view; Delete takes it out of the export.
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || !selected) return;
      const v = useExportPlan.getState().views.find((x) => x.id === selected);
      if (!v) return;
      const st = e.shiftKey ? 0.02 : 0.004;
      const d: Record<string, [number, number]> = { ArrowLeft: [-st, 0], ArrowRight: [st, 0], ArrowUp: [0, -st], ArrowDown: [0, st] };
      if (d[e.key]) { useExportPlan.getState().patchView(v.id, { rect: dragRect(v.rect, 'move', d[e.key]![0], d[e.key]![1]) }); e.preventDefault(); e.stopImmediatePropagation(); }
      if (e.key === 'Delete' && document.activeElement?.closest('.export-stage')) { useExportPlan.getState().removeView(v.id); setSelected(null); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [active, selected]);

  /** Resizes the box to the picture's shape (no bars, nothing cropped), keeping its centre and area. */
  const fitBoxToPicture = (id: string) => {
    const v = plan.views.find((x) => x.id === id), src = exportSource(id);
    if (!v || !src) return;
    const a = src.aspect?.() ?? sourceAspect(id);
    const area = v.rect.w * W * v.rect.h * H;
    let bw = Math.sqrt(area * a), bh = bw / a;
    const k = Math.min(1, W / bw, H / bh); bw *= k; bh *= k;
    const cx = v.rect.x + v.rect.w / 2, cy = v.rect.y + v.rect.h / 2;
    const w = bw / W, h = bh / H;
    plan.patchView(id, { rect: { x: Math.max(0, Math.min(1 - w, cx - w / 2)), y: Math.max(0, Math.min(1 - h, cy - h / 2)), w, h } });
  };

  const start = async () => {
    if (!opts) return;
    setPlaying(false);
    const base = sessionName(useSession.getState()).replace(/\.(hlws|hlpack)$/i, '').replace(/^Untitled$/, 'export');
    const out = await window.huskylog.exportPickPath(`${base} ${fmtTime(opts.t0).replace(/:/g, '-')}.${opts.format}`, opts.format);
    if (!out) return;
    signal.current = { cancelled: false };
    setErr(null); setResult(null);
    setProgress({ frame: 0, frames: frameTimes(opts).frames, phase: 'render', etaS: null });
    try { setResult(await runExport(opts, out, setProgress, signal.current)); }
    catch (e) { setErr(e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(e)); }
    setProgress(null);
  };

  (window.__hl as Record<string, unknown>)['export'] = {
    open: () => useApp.getState().setTab('export'),
    set: (p: { windows?: string[]; layout?: LayoutKind; format?: 'mp4' | 'gif'; res?: string; fps?: number; gifFps?: number; gifW?: number; range?: [number, number]; audio?: string; zones?: { a: number; b: number; speed: number }[]; views?: typeof plan.views }) => {
      const st = useExportPlan.getState();
      const patch: Partial<typeof st> = {};
      if (p.format) patch.format = p.format; if (p.res) patch.res = p.res; if (p.fps) patch.fps = p.fps;
      if (p.gifFps) patch.gifFps = p.gifFps; if (p.gifW) patch.gifW = p.gifW; if (p.audio !== undefined) patch.audio = p.audio;
      if (p.range) { patch.range = [...p.range]; patch.useCrop = false; }
      if (p.zones) patch.zones = p.zones;
      st.set(patch);
      const { W: ow, H: oh } = outputSize(useExportPlan.getState());
      if (p.views) st.set({ views: p.views });
      else if (p.windows && p.layout === 'screen') st.set({ views: screenViews(ow, oh).filter((v) => p.windows!.includes(v.id)) });
      else if (p.windows) st.set({ views: layoutViews(p.windows, p.layout ?? 'grid', ow, oh) });
    },
    getOptions: () => planOptions(), getResult: () => result, getError: () => err, getProgress: () => progress,
    layout: () => { const o = planOptions(); return o ? viewsToPlacements(o.views, o.width, o.height) : []; },
    select: setSelected, play: setPlaying, isPlaying: () => playing,
  };

  const sel = plan.views.find((v) => v.id === selected);
  const inPlan = (id: string) => plan.views.some((v) => v.id === id);
  const audioVideos = media.order.filter((id) => media.videos[id]?.audio);
  const speedChanged = !!ft && !ft.normal;
  return (
    <div className="export-tab">
      <div className="export-main">
        <div className="export-stage" ref={stageRef} tabIndex={0} onMouseDown={() => setSelected(null)}>
          <div className="export-frame" style={{ width: pw, height: ph }}>
            <canvas ref={canvasRef} aria-label="Export preview" style={{ width: pw, height: ph }} />
            {plan.views.map((v) => {
              const src = exportSource(v.id);
              if (!src) return null;
              return (
                <div key={v.id} className={`export-view${v.id === selected ? ' sel' : ''}`} data-view={v.id}
                  style={{ left: v.rect.x * pw, top: v.rect.y * ph, width: v.rect.w * pw, height: v.rect.h * ph }}
                  onMouseDown={(e) => startDrag(e, v.id, 'move')} title="Drag to move · handles resize (Shift: keep shape, Alt: no snapping) · arrows nudge">
                  <span className="export-view-tag">{src.title}{v.fit === 'fill' ? ' · fill' : ''}</span>
                  {v.id === selected && HANDLES.map((h) => <span key={h} className={`overlay-handle h-${h}`} data-handle={h} onMouseDown={(e) => startDrag(e, v.id, h)} />)}
                </div>
              );
            })}
          </div>
          {!plan.views.length && <div className="placeholder">Tick windows on the right to put them in the export.</div>}
        </div>

        <aside className="export-side">
          <section>
            <h4>Windows</h4>
            {sources.length === 0 && <div className="muted small">No exportable windows (3D Map, Video, Graph, Horizon) on the Review tab.</div>}
            {sources.map((src) => {
              const v = plan.views.find((x) => x.id === src.id);
              const idx = plan.views.findIndex((x) => x.id === src.id);
              return (
                <div key={src.id} className={`export-win${selected === src.id ? ' sel' : ''}`} onClick={() => v && setSelected(src.id)}>
                  <label className="chk" onClick={(e) => e.stopPropagation()}>
                    <input type="checkbox" checked={inPlan(src.id)} aria-label={`Export ${src.title} (${src.id})`}
                      onChange={(e) => { if (e.target.checked) { plan.addView(src.id); setSelected(src.id); } else plan.removeView(src.id); }} />
                    {src.title} {(TYPE_NAMES[src.type] ?? src.type).toLowerCase() !== src.title.toLowerCase() && <span className="muted small">{TYPE_NAMES[src.type] ?? src.type}</span>}
                  </label>
                  {v && (
                    <span className="export-win-tools" onClick={(e) => e.stopPropagation()}>
                      <select value={v.fit} onChange={(e) => plan.patchView(src.id, { fit: e.target.value as FitMode })} aria-label={`${src.title} fit`} title="Fit: whole picture, bars if the shapes differ · Fill: covers the box, cropping the edges">
                        <option value="fit">Fit</option><option value="fill">Fill</option>
                      </select>
                      <button title="Bring forward (drawn on top)" aria-label={`Bring ${src.title} forward`} disabled={idx === plan.views.length - 1} onClick={() => plan.restack(src.id, 1)}>▲</button>
                      <button title="Send backward" aria-label={`Send ${src.title} backward`} disabled={idx === 0} onClick={() => plan.restack(src.id, -1)}>▼</button>
                    </span>
                  )}
                </div>
              );
            })}
            {sel && (
              <div className="tool-row export-sel-tools">
                <button onClick={() => fitBoxToPicture(sel.id)} title="Resize the box to the picture's shape: no bars, nothing cropped">Fit box to picture</button>
                <button onClick={() => plan.patchView(sel.id, { rect: { x: 0, y: 0, w: 1, h: 1 } })} title="The whole frame (put it at the back for a background)">Full frame</button>
              </div>
            )}
            <div className="tool-row">
              <span className="muted small">Layout</span>
              <button onClick={() => applyPreset('screen')} title="Like the Review tab's windows">As on screen</button>
              <button onClick={() => applyPreset('grid')}>Grid</button>
              <button onClick={() => applyPreset('pip')} title="The first window fills the frame; the others are insets">Picture-in-picture</button>
            </div>
          </section>

          <section>
            <h4>Output</h4>
            <fieldset disabled={!!progress} className="export-out">
              <div className="tool-row">
                <label className="chk"><input type="radio" name="ex-format" checked={fmt === 'mp4'} onChange={() => plan.set({ format: 'mp4' })} /> MP4 (H.264)</label>
                <label className="chk" title={gifOk ? '' : `GIF is limited to ${GIF_MAX_SECONDS} s of output`}><input type="radio" name="ex-format" checked={fmt === 'gif'} disabled={!gifOk} onChange={() => plan.set({ format: 'gif' })} /> GIF {gifOk ? '' : `(≤ ${GIF_MAX_SECONDS} s)`}</label>
              </div>
              {fmt === 'mp4' ? (
                <>
                  <div className="tool-row">
                    <select value={plan.res} onChange={(e) => plan.set({ res: e.target.value })} aria-label="Resolution">
                      {RES.map(([n, w, h]) => <option key={n} value={n}>{n} ({w}×{h})</option>)}
                      <option value="custom">Custom…</option>
                    </select>
                    {plan.res === 'custom' && (
                      <>
                        <input type="number" value={plan.custom.w} min={160} max={7680} step={2} onChange={(e) => plan.set({ custom: { ...plan.custom, w: Number(e.target.value) } })} aria-label="Width" style={{ width: 66 }} />×
                        <input type="number" value={plan.custom.h} min={120} max={4320} step={2} onChange={(e) => plan.set({ custom: { ...plan.custom, h: Number(e.target.value) } })} aria-label="Height" style={{ width: 66 }} />
                      </>
                    )}
                    <select value={plan.fps} onChange={(e) => plan.set({ fps: Number(e.target.value) })} aria-label="Frame rate">
                      {[24, 25, 30, 50, 60].map((f) => <option key={f} value={f}>{f} fps</option>)}
                    </select>
                  </div>
                  <div className="tool-row">
                    <span className="muted small">Audio</span>
                    <select value={plan.audio ?? ''} onChange={(e) => plan.set({ audio: e.target.value })} aria-label="Audio source" disabled={speedChanged}>
                      <option value="">None</option>
                      {audioVideos.map((id) => <option key={id} value={id} disabled={streamSolution(id)?.status === 'unsynced'}>{media.videos[id]!.name}{streamSolution(id)?.status === 'unsynced' ? ' (not synced)' : ''}</option>)}
                    </select>
                    {speedChanged && <span className="muted small">off: parts play at another speed</span>}
                  </div>
                </>
              ) : (
                <div className="tool-row">
                  <select value={plan.gifW} onChange={(e) => plan.set({ gifW: Number(e.target.value) })} aria-label="GIF width">
                    {GIF_W.map((w) => <option key={w} value={w}>{w} wide</option>)}
                  </select>
                  <select value={plan.gifFps} onChange={(e) => plan.set({ gifFps: Number(e.target.value) })} aria-label="GIF frame rate">
                    {[10, 12, 15, 20].map((f) => <option key={f} value={f}>{f} fps</option>)}
                  </select>
                </div>
              )}
            </fieldset>
            <div className="muted small">{W}×{H} · {ft ? `${fmtTime(ft.duration)} long · ${ft.frames} frames` : 'no range'}</div>
          </section>

          <section>
            {progress && (
              <div className="pack-progress">
                <progress max={progress.frames} value={progress.frame} />
                <span className="small">{progress.phase === 'render' ? `Frame ${progress.frame} / ${progress.frames}` : progress.phase === 'palette' ? 'Building the palette' : 'Writing file'}{progress.etaS !== null && progress.etaS > 0 ? ` · ${Math.ceil(progress.etaS)} s left` : ''}</span>
              </div>
            )}
            {result && <div className="ok small">Exported {result.frames} frames: {result.path} ({fmtBytes(result.bytes)})</div>}
            {err && <div className="err small">{err}</div>}
            <div className="tool-row">
              {!progress && <button className="primary" onClick={() => void start()} disabled={!opts}>Export…</button>}
              {progress && <button onClick={() => { signal.current.cancelled = true; }}>Cancel</button>}
              <button onClick={() => { setResult(null); setErr(null); useApp.getState().setTab('review'); }} disabled={!!progress} aria-label="Back to Review">Done</button>
            </div>
          </section>
        </aside>
      </div>
      <ExportTrack playing={playing} onPlay={setPlaying} disabled={!!progress} />
    </div>
  );
}

