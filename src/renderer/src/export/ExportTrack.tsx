import { useEffect, useRef, useState } from 'react';
import { cleanZones, masterToOut, outDuration, segments, type SpeedZone } from '@core/export/timemap';
import { primaryLog, useLogs } from '../data/logs';
import { fmtTime, fullDomain, timeDomain, useTimeline } from '../data/timeline';
import { modeColor } from '../windows/graph/model';
import { parseTime, SPEEDS, useExportPlan } from './plan';

const H = 78, RULER = 16, ZTOP = 22, ZH = 36;
const fmtSpeed = (s: number) => `${s < 1 ? +s.toFixed(2) : +s.toFixed(1)}×`;

/**
 * The export track: the master timeline with the exported range (drag its
 * orange ends to trim) and speed zones inside it (drag across the range to
 * make one, then pick its speed). Click to move the playhead.
 */
export function ExportTrack({ playing, onPlay, disabled }: { playing: boolean; onPlay: (p: boolean) => void; disabled: boolean }) {
  const plan = useExportPlan();
  const t = useTimeline((s) => s.t);
  const crop = useTimeline((s) => s.crop);
  useLogs((s) => s.logs);
  const [view, setView] = useState<[number, number] | null>(null);
  const [selZone, setSelZone] = useState<number | null>(null);
  // Typed text while editing a field; otherwise the fields show the range.
  const [startText, setStartText] = useState<string | null>(null);
  const [endText, setEndText] = useState<string | null>(null);
  const [customSpeed, setCustomSpeed] = useState('');
  const ref = useRef<HTMLCanvasElement>(null);

  const full = (): [number, number] => { const [a, b] = fullDomain(); const m = (b - a) * 0.01; return [a - m, b + m]; };
  const v = view ?? full();
  const range = plan.range;
  const zones = range ? cleanZones(plan.zones, range[0], range[1]) : [];
  const segs = range ? segments(range[0], range[1], zones) : [];
  const dur = outDuration(segs);
  useEffect(() => { if (selZone !== null && selZone >= zones.length) setSelZone(null); }, [zones.length, selZone]);

  const stateRef = useRef({ v, range, zones, selZone });
  stateRef.current = { v, range, zones, selZone };

  // ---- drawing ----
  useEffect(() => {
    const c = ref.current!;
    const w = c.clientWidth;
    if (!w) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.round(w * dpr); c.height = Math.round(H * dpr);
    const g = c.getContext('2d')!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = '#10141a'; g.fillRect(0, 0, w, H);
    const X = (x: number) => ((x - v[0]) / (v[1] - v[0])) * w;
    // Flight modes as faint bands, for orientation.
    const modes = primaryLog()?.summary?.modes ?? [];
    for (const m of modes) {
      const a = Math.max(0, X(m.t0)), b = Math.min(w, X(m.t1));
      if (b <= a) continue;
      g.globalAlpha = 0.12; g.fillStyle = modeColor(m.name); g.fillRect(a, RULER, b - a, H - RULER);
      g.globalAlpha = 0.7; g.font = '10px Segoe UI'; g.textBaseline = 'bottom';
      if (b - a > 40) g.fillText(m.name, a + 3, H - 2);
    }
    g.globalAlpha = 1;
    // Ruler.
    g.fillStyle = '#6b7480'; g.strokeStyle = '#26303b'; g.font = '10px Segoe UI'; g.textBaseline = 'top';
    const span = v[1] - v[0];
    const step = [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 30, 60, 120, 300, 600].find((s) => span / s < w / 80) ?? 1200;
    for (let x = Math.ceil(v[0] / step) * step; x <= v[1]; x += step) {
      const px = X(x);
      g.beginPath(); g.moveTo(px, RULER - 4); g.lineTo(px, H); g.stroke();
      g.fillText(fmtTime(x).replace(/\.000$/, ''), px + 2, 2);
    }
    if (range) {
      const a = X(range[0]), b = X(range[1]);
      // Outside the export: dimmed.
      g.fillStyle = 'rgba(4,6,9,0.7)';
      if (a > 0) g.fillRect(0, RULER, Math.min(w, a), H - RULER);
      if (b < w) g.fillRect(Math.max(0, b), RULER, w - Math.max(0, b), H - RULER);
      g.fillStyle = 'rgba(255,159,67,0.10)'; g.fillRect(a, ZTOP, b - a, ZH);
      // Speed zones.
      zones.forEach((z, i) => {
        const za = X(z.a), zb = X(z.b);
        const slow = z.speed < 1;
        g.fillStyle = slow ? 'rgba(78,161,255,0.45)' : 'rgba(61,220,151,0.40)';
        g.fillRect(za, ZTOP, zb - za, ZH);
        g.strokeStyle = i === selZone ? '#ffffff' : slow ? '#4ea1ff' : '#3ddc97'; g.lineWidth = i === selZone ? 2 : 1;
        g.strokeRect(za + 0.5, ZTOP + 0.5, zb - za - 1, ZH - 1);
        g.fillStyle = '#ffffff'; g.font = 'bold 12px Segoe UI'; g.textBaseline = 'middle';
        const label = fmtSpeed(z.speed);
        if (zb - za > g.measureText(label).width + 6) g.fillText(label, za + 4, ZTOP + ZH / 2);
      });
      // Trim ends.
      g.fillStyle = '#ff9f43';
      for (const [x, d] of [[a, 1], [b, -1]] as const) {
        g.fillRect(x - (d > 0 ? 0 : 3), RULER, 3, H - RULER);
        g.beginPath(); g.roundRect(x - 6, RULER, 12, 14, 3); g.fill();
      }
    }
    // Playhead.
    const px = X(t);
    g.strokeStyle = '#ffcc00'; g.lineWidth = 1.5;
    g.beginPath(); g.moveTo(px, RULER); g.lineTo(px, H); g.stroke();
  });

  // ---- mouse ----
  useEffect(() => {
    const c = ref.current!;
    const tOf = (clientX: number) => { const r = c.getBoundingClientRect(); const [a, b] = stateRef.current.v; return a + ((clientX - r.left) / r.width) * (b - a); };
    const pxOf = (x: number) => { const [a, b] = stateRef.current.v; return ((x - a) / (b - a)) * c.clientWidth; };
    type Mode = { kind: 'edge'; i: 0 | 1 } | { kind: 'zoneEdge'; z: number; i: 0 | 1 } | { kind: 'zoneMove'; z: number; t0: number; zone: SpeedZone } | { kind: 'new'; t0: number; x0: number } | { kind: 'pan'; x0: number; v: [number, number] } | null;
    let mode: Mode = null;
    const onDown = (e: MouseEvent) => {
      if (c.dataset.disabled === '1') return;
      const { range, zones } = stateRef.current;
      const x = e.offsetX, y = e.offsetY, tm = tOf(e.clientX);
      e.preventDefault();
      if (e.button === 1 || e.altKey) { mode = { kind: 'pan', x0: e.clientX, v: stateRef.current.v }; return; }
      if (e.button !== 0) return;
      if (range) {
        for (const i of [0, 1] as const) if (Math.abs(pxOf(range[i]) - x) <= 7) { mode = { kind: 'edge', i }; return; }
        if (y >= ZTOP && y <= ZTOP + ZH) {
          for (let k = zones.length - 1; k >= 0; k--) {
            const z = zones[k]!;
            if (Math.abs(pxOf(z.a) - x) <= 5) { setSelZone(k); mode = { kind: 'zoneEdge', z: k, i: 0 }; return; }
            if (Math.abs(pxOf(z.b) - x) <= 5) { setSelZone(k); mode = { kind: 'zoneEdge', z: k, i: 1 }; return; }
            if (tm > z.a && tm < z.b) { setSelZone(k); mode = { kind: 'zoneMove', z: k, t0: tm, zone: z }; return; }
          }
        }
        if (tm > range[0] && tm < range[1]) { mode = { kind: 'new', t0: tm, x0: e.clientX }; return; }
      }
      useTimeline.getState().setT(tm);
    };
    const onMove = (e: MouseEvent) => {
      if (!mode) return;
      const st = useExportPlan.getState(), { range, zones } = stateRef.current;
      const tm = tOf(e.clientX);
      if (mode.kind === 'pan') {
        const [a, b] = mode.v, dt = ((e.clientX - mode.x0) / c.clientWidth) * (b - a);
        setView([a - dt, b - dt]); return;
      }
      if (!range) return;
      if (mode.kind === 'edge') {
        const [d0, d1] = fullDomain();
        const r: [number, number] = mode.i === 0 ? [Math.max(d0, Math.min(tm, range[1] - 0.1)), range[1]] : [range[0], Math.min(d1, Math.max(tm, range[0] + 0.1))];
        st.set({ range: r, useCrop: false });
        useTimeline.getState().setT(r[mode.i]);
      } else if (mode.kind === 'zoneEdge') {
        const z = zones[mode.z]!;
        const lo = mode.z > 0 ? zones[mode.z - 1]!.b : range[0], hi = mode.z < zones.length - 1 ? zones[mode.z + 1]!.a : range[1];
        const nz = mode.i === 0 ? { ...z, a: Math.max(lo, Math.min(tm, z.b - 0.05)) } : { ...z, b: Math.min(hi, Math.max(tm, z.a + 0.05)) };
        const zi = mode.z; st.set({ zones: zones.map((x, k) => (k === zi ? nz : x)) });
      } else if (mode.kind === 'zoneMove') {
        const len = mode.zone.b - mode.zone.a;
        const lo = mode.z > 0 ? zones[mode.z - 1]!.b : range[0], hi = mode.z < zones.length - 1 ? zones[mode.z + 1]!.a : range[1];
        const a = Math.max(lo, Math.min(hi - len, mode.zone.a + tm - mode.t0));
        const zi = mode.z; st.set({ zones: zones.map((x, k) => (k === zi ? { ...x, a, b: a + len } : x)) });
      } else if (mode.kind === 'new' && Math.abs(e.clientX - mode.x0) > 4) {
        // Dragging across the range makes a zone (half speed to start with).
        const a = Math.max(range[0], Math.min(mode.t0, tm)), b = Math.min(range[1], Math.max(mode.t0, tm));
        const others = zones.filter((z) => z !== (stateRef.current as { draft?: SpeedZone }).draft);
        const draft = { a, b, speed: 0.5 };
        (stateRef.current as { draft?: SpeedZone }).draft = draft;
        const next = cleanZones([...others, draft], range[0], range[1]);
        st.set({ zones: next });
        setSelZone(next.findIndex((z) => z.a === draft.a && z.b === draft.b));
      }
    };
    const onUp = (e: MouseEvent) => {
      if (mode?.kind === 'new' && Math.abs(e.clientX - mode.x0) <= 4) { useTimeline.getState().setT(mode.t0); setSelZone(null); }
      (stateRef.current as { draft?: SpeedZone }).draft = undefined;
      mode = null;
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const [a, b] = stateRef.current.v, tm = tOf(e.clientX), f = e.deltaY < 0 ? 0.75 : 1.33;
      const [d0, d1] = fullDomain();
      const na = tm - (tm - a) * f, nb = tm + (b - tm) * f;
      setView(nb - na >= (d1 - d0) * 1.02 ? null : [na, nb]);
    };
    const onHover = (e: MouseEvent) => {
      const { range, zones } = stateRef.current;
      const x = e.offsetX, y = e.offsetY;
      let cur = 'pointer';
      if (range && [0, 1].some((i) => Math.abs(pxOf(range[i]!) - x) <= 7)) cur = 'ew-resize';
      else if (y >= ZTOP && y <= ZTOP + ZH && zones.some((z) => Math.abs(pxOf(z.a) - x) <= 5 || Math.abs(pxOf(z.b) - x) <= 5)) cur = 'col-resize';
      else if (y >= ZTOP && y <= ZTOP + ZH && zones.some((z) => { const tm = tOf(e.clientX); return tm > z.a && tm < z.b; })) cur = 'grab';
      else if (range) { const tm = tOf(e.clientX); if (tm > range[0] && tm < range[1]) cur = 'crosshair'; }
      c.style.cursor = cur;
    };
    c.addEventListener('mousedown', onDown);
    c.addEventListener('mousemove', onHover);
    c.addEventListener('wheel', onWheel, { passive: false });
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      c.removeEventListener('mousedown', onDown); c.removeEventListener('mousemove', onHover); c.removeEventListener('wheel', onWheel);
      window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp);
    };
  }, []);

  // Delete / Backspace removes the selected zone.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || selZone === null || !document.activeElement?.closest('.export-track')) return;
      if (e.key === 'Delete' || e.key === 'Backspace') { removeZone(selZone); e.preventDefault(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const setSpeed = (speed: number) => {
    if (selZone === null) return;
    plan.set({ zones: zones.map((z, k) => (k === selZone ? { ...z, speed } : z)) });
  };
  const removeZone = (k: number) => { plan.set({ zones: zones.filter((_, j) => j !== k) }); setSelZone(null); };
  const commitRange = (i: 0 | 1, text: string) => {
    const x = parseTime(text);
    if (x === null || !range) return;
    const r: [number, number] = i === 0 ? [x, Math.max(x + 0.1, range[1])] : [Math.min(range[0], x - 0.1), x];
    plan.set({ range: r, useCrop: false });
  };
  const z = selZone !== null ? zones[selZone] : undefined;
  const outNow = masterToOut(segs, t);
  (window.__hl as Record<string, unknown>)['exportTrack'] = { setView, getView: () => v, selectZone: setSelZone };

  return (
    <div className="export-track" tabIndex={0}>
      <div className="export-track-bar">
        <button className={playing ? 'primary' : ''} onClick={() => onPlay(!playing)} disabled={disabled || !range} aria-label={playing ? 'Pause preview' : 'Play preview'} title="Play the export (its speeds included)" style={{ width: 40 }}>{playing ? '❚❚' : '▶'}</button>
        <span className="mono small" title="Output time / output length">{fmtTime(outNow)} / {fmtTime(dur)}</span>
        <span className="muted small mono" title="Master time at the playhead">@ {fmtTime(t)}</span>
        <span className="sep" />
        <span className="muted small">Export</span>
        <input value={startText ?? (range ? fmtTime(range[0]) : '')} onChange={(e) => setStartText(e.target.value)} onBlur={(e) => { commitRange(0, e.target.value); setStartText(null); }} onKeyDown={(e) => { if (e.key === 'Enter') { commitRange(0, (e.target as HTMLInputElement).value); setStartText(null); } }} aria-label="Export start" style={{ width: 84 }} disabled={disabled} />
        →
        <input value={endText ?? (range ? fmtTime(range[1]) : '')} onChange={(e) => setEndText(e.target.value)} onBlur={(e) => { commitRange(1, e.target.value); setEndText(null); }} onKeyDown={(e) => { if (e.key === 'Enter') { commitRange(1, (e.target as HTMLInputElement).value); setEndText(null); } }} aria-label="Export end" style={{ width: 84 }} disabled={disabled} />
        <button onClick={() => { const r = useTimeline.getState().range; if (r) plan.set({ range: [...r], useCrop: false }); }} disabled={disabled || !useTimeline.getState().range} title="Use the selected range (Review)">Selection</button>
        <button onClick={() => plan.set({ range: timeDomain(), useCrop: false })} disabled={disabled} title="The whole log (or the workspace crop)">Whole</button>
        {crop && <label className="chk"><input type="checkbox" checked={plan.useCrop} disabled={disabled} onChange={(e) => plan.set(e.target.checked ? { range: [...crop], useCrop: true } : { useCrop: false, range: useTimeline.getState().range ? [...useTimeline.getState().range!] : [useTimeline.getState().t, Math.min(fullDomain()[1], useTimeline.getState().t + 10)] })} aria-label="Crop to range" /> Crop to range</label>}
        <span className="sep" />
        {z ? (
          <span className="tool-row export-speed">
            <span className="muted small">Zone {fmtTime(z.a)} → {fmtTime(z.b)}</span>
            {SPEEDS.map((s) => <button key={s} className={Math.abs(z.speed - s) < 1e-9 ? 'primary' : ''} onClick={() => setSpeed(s)} aria-label={`Speed ${s}x`}>{fmtSpeed(s)}</button>)}
            <input value={customSpeed} placeholder="×" onChange={(e) => setCustomSpeed(e.target.value)} aria-label="Custom speed" style={{ width: 44 }}
              onKeyDown={(e) => { if (e.key === 'Enter') { const s = Number(customSpeed); if (s > 0) setSpeed(s); setCustomSpeed(''); } }} title="Any speed, e.g. 0.3 or 16 (Enter)" />
            <button onClick={() => removeZone(selZone!)} aria-label="Remove zone" title="Back to normal speed (Del)">✕ Normal speed</button>
          </span>
        ) : (
          <span className="muted small">drag across the range: speed zone · drag the orange ends: trim · click: playhead · wheel: zoom · Alt-drag: pan</span>
        )}
        <span className="spacer" />
        <button onClick={() => setView(null)} disabled={!view} title="Show the whole log">Fit</button>
        <button onClick={() => { if (range) { const m = (range[1] - range[0]) * 0.05; setView([range[0] - m, range[1] + m]); } }} disabled={!range} title="Zoom to the export">Zoom to export</button>
      </div>
      <canvas ref={ref} className="export-track-canvas" style={{ width: '100%', height: H }} data-disabled={disabled ? '1' : '0'} aria-label="Export track" />
    </div>
  );
}
