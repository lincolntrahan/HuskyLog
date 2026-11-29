import { useEffect, useRef } from 'react';
import type { Waveform } from '../video/MediaSource';
import type { SyncEvent } from '../data/sync';
import { fmtTime } from '../data/timeline';

export interface LaneSignal { label: string; color: string; t: Float64Array; v: Float64Array }

export interface LaneProps {
  /** Local time → x position mapping is given by the view (in the lane's own time). */
  view: [number, number];
  signals?: LaneSignal[];
  waveform?: Waveform | null;
  markers: { eventId: string; t: number }[];
  events: SyncEvent[];
  cursor: number | null;
  suggestion: number | null;
  selected: boolean;
  dim?: string | null;          // overlay text (e.g. "not synced")
  /** Trimmed range (stream time): outside it is shaded. */
  trim?: [number, number] | null;
  /** Lane time → displayed time for tick labels (Aligned mode shows master time). */
  toDisplay?: (t: number) => number;
  fromDisplay?: (t: number) => number;
  onCursor: (t: number) => void;
  /** Scrubbing started (true) / ended (false), e.g. to pause playback. */
  onScrub?: (active: boolean) => void;
  onMarkerDrag: (eventId: string, t: number) => void;
  onView: (v: [number, number]) => void;
  onSelect: () => void;
  /** The clip's extent (lane time): drawn as a bar along the top that drags the clip. */
  clip?: [number, number];
  clipLabel?: string;
  clipColor?: string;
  /** Why the clip can't be dragged (reference, lined up by align points), or null. */
  clipLock?: string | null;
  /** Clip bar dragged: dt in lane time since the drag started. */
  onClipDrag?: (phase: 'start' | 'move' | 'end', dt: number) => void;
}

const H = 86;
/** Height of the clip bar strip above the plot. */
export const STRIP = 16;

/** One stream's lane: a signal or audio waveform, markers, cursor, zoom/pan. */
export function Lane(p: LaneProps) {
  const ref = useRef<HTMLCanvasElement>(null);
  const props = useRef(p);
  props.current = p;

  useEffect(() => {
    const c = ref.current!;
    const dpr = window.devicePixelRatio || 1;
    const w = c.clientWidth;
    if (!w) return;
    c.width = Math.round(w * dpr); c.height = Math.round((H + STRIP) * dpr);
    const ctx = c.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, H + STRIP);
    ctx.fillStyle = '#0f1318';
    ctx.fillRect(0, 0, w, STRIP);
    const [v0, v1] = p.view;
    const X = (t: number) => ((t - v0) / (v1 - v0)) * w;
    // Clip bar: where the clip sits on the shared timeline (drag it to line it up).
    if (p.clip) {
      const xa = Math.max(-4, X(p.clip[0])), xb = Math.min(w + 4, X(p.clip[1]));
      if (xb > xa) {
        ctx.fillStyle = p.clipLock ? '#2a3442' : (p.clipColor ?? '#2f6fb3');
        ctx.beginPath(); ctx.roundRect(xa, 2, xb - xa, STRIP - 4, 3); ctx.fill();
        ctx.save(); ctx.beginPath(); ctx.rect(xa, 0, xb - xa, STRIP); ctx.clip();
        ctx.fillStyle = p.clipLock ? '#9aa5b3' : '#ffffff'; ctx.font = '10px Segoe UI'; ctx.textBaseline = 'middle';
        ctx.fillText(`${p.clipLock ? '🔒 ' : '⇔ '}${p.clipLabel ?? ''}`, Math.max(xa, 0) + 5, STRIP / 2 + 0.5);
        ctx.restore();
      }
    }
    ctx.translate(0, STRIP);
    ctx.fillStyle = p.selected ? '#18222e' : '#141a21';
    ctx.fillRect(0, 0, w, H);
    // Outside the clip there is no data: darker.
    if (p.clip) {
      ctx.fillStyle = 'rgba(0,0,0,0.35)';
      const xa = X(p.clip[0]), xb = X(p.clip[1]);
      if (xa > 0) ctx.fillRect(0, 0, Math.min(w, xa), H - 14);
      if (xb < w) ctx.fillRect(Math.max(0, xb), 0, w - Math.max(0, xb), H - 14);
    }
    const plotTop = 14, plotH = H - 30;

    // Time ticks.
    ctx.fillStyle = '#5d6672'; ctx.strokeStyle = '#232b35'; ctx.font = '10px Segoe UI'; ctx.textBaseline = 'bottom';
    const span = v1 - v0;
    // Ticks are chosen in displayed time (master time in Aligned mode).
    const toD = p.toDisplay ?? ((t: number) => t), fromD = p.fromDisplay ?? ((t: number) => t);
    const d0 = toD(v0), d1 = toD(v1);
    const step = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 30, 60, 120, 300].find((s) => (d1 - d0) / s < w / 70) ?? 600;
    for (let td = Math.ceil(d0 / step) * step; td <= d1; td += step) {
      const x = X(fromD(td));
      ctx.beginPath(); ctx.moveTo(x, plotTop); ctx.lineTo(x, H - 14); ctx.stroke();
      ctx.fillText(step < 1 ? `${fmtTime(td)}` : fmtTime(td).replace(/\.000$/, ''), x + 2, H - 1);
    }

    // Signals: min/max per pixel column, each normalised to its visible range.
    for (const s of p.signals ?? []) {
      let lo = Infinity, hi = -Infinity;
      let i0 = 0;
      while (i0 < s.t.length && s.t[i0]! < v0) i0++;
      let i1 = i0;
      while (i1 < s.t.length && s.t[i1]! <= v1) { const x = s.v[i1]!; if (x < lo) lo = x; if (x > hi) hi = x; i1++; }
      if (!(hi > lo)) { lo -= 1; hi += 1; }
      const Y = (x: number) => plotTop + plotH - ((x - lo) / (hi - lo)) * plotH;
      ctx.strokeStyle = s.color; ctx.lineWidth = 1.2; ctx.beginPath();
      let col = -1, mn = 0, mx = 0, started = false;
      const flush = () => { if (col < 0) return; if (!started) { ctx.moveTo(col, Y(mn)); started = true; } ctx.lineTo(col, Y(mn)); ctx.lineTo(col, Y(mx)); };
      for (let i = Math.max(0, i0 - 1); i < Math.min(s.t.length, i1 + 1); i++) {
        const x = Math.round(X(s.t[i]!)), val = s.v[i]!;
        if (Number.isNaN(val)) continue;
        if (x !== col) { flush(); col = x; mn = mx = val; } else { if (val < mn) mn = val; if (val > mx) mx = val; }
      }
      flush();
      ctx.stroke();
    }

    // Audio waveform.
    const wf = p.waveform;
    if (wf) {
      const mid = plotTop + plotH / 2, amp = plotH / 2;
      ctx.fillStyle = '#4ea1ff99';
      for (let x = 0; x < w; x++) {
        const ta = v0 + (x / w) * span, tb = v0 + ((x + 1) / w) * span;
        const ba = Math.max(0, Math.floor((ta - wf.start) / wf.binDt)), bb = Math.min(wf.min.length - 1, Math.ceil((tb - wf.start) / wf.binDt));
        if (bb < 0 || ba >= wf.min.length) continue;
        let mn = 0, mx = 0;
        for (let b = ba; b <= bb; b++) { if (wf.min[b]! < mn) mn = wf.min[b]!; if (wf.max[b]! > mx) mx = wf.max[b]!; }
        ctx.fillRect(x, mid - mx * amp, 1, Math.max(1, (mx - mn) * amp));
      }
    }

    // Trim: shade what is cut, bracket the kept range.
    if (p.trim) {
      const xa = X(p.trim[0]), xb = X(p.trim[1]);
      ctx.fillStyle = 'rgba(6,8,12,0.72)';
      if (xa > 0) ctx.fillRect(0, 0, Math.min(w, xa), H - 14);
      if (xb < w) ctx.fillRect(Math.max(0, xb), 0, w - Math.max(0, xb), H - 14);
      ctx.strokeStyle = '#ff9f43'; ctx.lineWidth = 2;
      for (const [x, d] of [[xa, 1], [xb, -1]] as const) {
        if (x < -5 || x > w + 5) continue;
        ctx.beginPath(); ctx.moveTo(x + d * 6, 1); ctx.lineTo(x, 1); ctx.lineTo(x, H - 15); ctx.lineTo(x + d * 6, H - 15); ctx.stroke();
      }
    }

    // Markers.
    for (const m of p.markers) {
      const ev = p.events.find((e) => e.id === m.eventId);
      const x = X(m.t);
      if (x < -50 || x > w + 50) continue;
      ctx.strokeStyle = ev?.color ?? '#fff'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H - 14); ctx.stroke();
      ctx.fillStyle = ev?.color ?? '#fff';
      ctx.beginPath(); ctx.moveTo(x - 5, 0); ctx.lineTo(x + 5, 0); ctx.lineTo(x, 8); ctx.closePath(); ctx.fill();
      ctx.font = 'bold 11px Segoe UI'; ctx.textBaseline = 'top';
      ctx.fillText(ev?.name ?? '?', x + 6, 1);
    }
    if (p.suggestion !== null) {
      const x = X(p.suggestion);
      ctx.strokeStyle = '#7fdbff'; ctx.setLineDash([4, 3]); ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H - 14); ctx.stroke(); ctx.setLineDash([]);
    }
    if (p.cursor !== null) {
      const x = X(p.cursor);
      ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H - 14); ctx.stroke();
    }
    if (p.dim) {
      ctx.fillStyle = 'rgba(10,12,16,0.65)'; ctx.fillRect(0, 0, w, H);
      ctx.fillStyle = '#c8ced6'; ctx.font = '12px Segoe UI'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(p.dim, w / 2, H / 2); ctx.textAlign = 'left';
    }
    if (!p.signals?.length && !wf && !p.dim) {
      ctx.fillStyle = '#5d6672'; ctx.font = '12px Segoe UI'; ctx.textBaseline = 'middle';
      ctx.fillText(p.waveform === null ? 'No audio track' : 'Loading…', 10, H / 2);
    }
  });

  // Interaction: press/drag = scrub the cursor, drag a marker head = move it, wheel = zoom, Alt/middle drag = pan.
  useEffect(() => {
    const c = ref.current!;
    const tOf = (x: number) => { const [a, b] = props.current.view; return a + (x / c.clientWidth) * (b - a); };
    let mode: null | { kind: 'marker'; eventId: string } | { kind: 'pan'; x: number; view: [number, number] } | { kind: 'scrub' } | { kind: 'clip'; x: number; span: number } = null;
    const onDown = (e: MouseEvent) => {
      props.current.onSelect();
      const x = e.offsetX;
      if (e.button === 1 || e.altKey) { mode = { kind: 'pan', x: e.clientX, view: props.current.view }; e.preventDefault(); return; }
      const [a, b] = props.current.view;
      if (e.offsetY < STRIP) {
        // The clip bar: drag the whole clip along the timeline (unless it's locked).
        const cl = props.current.clip;
        const onBar = cl && x >= ((cl[0] - a) / (b - a)) * c.clientWidth - 4 && x <= ((cl[1] - a) / (b - a)) * c.clientWidth + 4;
        if (onBar && !props.current.clipLock && props.current.onClipDrag) {
          mode = { kind: 'clip', x: e.clientX, span: b - a };
          props.current.onClipDrag('start', 0);
        }
        e.preventDefault();
        return;
      }
      const near = props.current.markers.find((m) => Math.abs(((m.t - a) / (b - a)) * c.clientWidth - x) < 6);
      if (near && e.offsetY < STRIP + 26) { mode = { kind: 'marker', eventId: near.eventId }; return; }
      mode = { kind: 'scrub' };
      props.current.onScrub?.(true);
      props.current.onCursor(tOf(x));
      e.preventDefault();
    };
    const onMove = (e: MouseEvent) => {
      if (!mode) return;
      const r = c.getBoundingClientRect();
      if (mode.kind === 'clip') { props.current.onClipDrag?.('move', ((e.clientX - mode.x) / c.clientWidth) * mode.span); return; }
      if (mode.kind === 'marker') props.current.onMarkerDrag(mode.eventId, tOf(e.clientX - r.left));
      if (mode.kind === 'scrub') props.current.onCursor(tOf(Math.max(0, Math.min(c.clientWidth, e.clientX - r.left))));
      if (mode.kind === 'pan') {
        const [a, b] = mode.view;
        const dt = ((e.clientX - mode.x) / c.clientWidth) * (b - a);
        props.current.onView([a - dt, b - dt]);
      }
    };
    const onUp = (e: MouseEvent) => {
      if (mode?.kind === 'scrub') props.current.onScrub?.(false);
      if (mode?.kind === 'clip') props.current.onClipDrag?.('end', ((e.clientX - mode.x) / c.clientWidth) * mode.span);
      mode = null;
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const [a, b] = props.current.view;
      const xm = tOf(e.offsetX);
      const f = e.deltaY < 0 ? 0.75 : 1.33;
      props.current.onView([xm - (xm - a) * f, xm + (b - xm) * f]);
    };
    const win = c.ownerDocument.defaultView ?? window;
    c.addEventListener('mousedown', onDown);
    c.addEventListener('wheel', onWheel, { passive: false });
    win.addEventListener('mousemove', onMove);
    win.addEventListener('mouseup', onUp);
    return () => {
      c.removeEventListener('mousedown', onDown);
      c.removeEventListener('wheel', onWheel);
      win.removeEventListener('mousemove', onMove);
      win.removeEventListener('mouseup', onUp);
    };
  }, []);

  // Hover hint on the clip bar (why it's locked, or that it drags).
  const onHover = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const el = e.currentTarget;
    const top = e.nativeEvent.offsetY < STRIP;
    el.style.cursor = top ? (p.clipLock ? 'not-allowed' : p.clip ? 'grab' : 'default') : '';
    const tip = top ? (p.clipLock ?? 'Drag to slide this clip along the timeline') : '';
    if (el.title !== tip) el.title = tip;
  };
  return <canvas ref={ref} className="lane-canvas" style={{ width: '100%', height: H + STRIP }} onMouseMove={onHover} />;
}
