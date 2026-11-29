import { useLayoutEffect, useRef, useState } from 'react';
import { fmtTime } from '../data/timeline';

export interface TrimWipersProps {
  /** Shared view (master time). */
  view: [number, number];
  /** Kept range (master time), or null: everything. */
  trim: [number, number] | null;
  /** Every clip's span (where untrimmed wipers sit). */
  full: [number, number];
  /** False until every clip is lined up: the wipers are greyed out. */
  enabled: boolean;
  onChange: (r: [number, number]) => void;
  onClear: () => void;
}

const MIN_KEEP = 0.1;

/**
 * Trim for the whole session: one pair of wipers that run down through every
 * lane, so a single drag cuts all clips at the same moment. Lives inside the
 * `.lanes` container (position: relative) as its first row.
 */
export function TrimWipers({ view, trim, full, enabled, onChange, onClear }: TrimWipersProps) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const [geo, setGeo] = useState({ left: 0, width: 0, height: 0 });
  // Where the lane bodies are (the wipers line up with them) and how tall the lanes are.
  useLayoutEffect(() => {
    const b = bodyRef.current;
    const lanes = b?.closest('.lanes') as HTMLElement | null;
    if (!b || !lanes) return;
    const next = { left: b.offsetLeft, width: b.clientWidth, height: lanes.scrollHeight };
    if (next.left !== geo.left || next.width !== geo.width || next.height !== geo.height) setGeo(next);
  });
  useLayoutEffect(() => {
    const b = bodyRef.current, lanes = b?.closest('.lanes') as HTMLElement | null;
    if (!b || !lanes) return;
    const ro = new ResizeObserver(() => setGeo({ left: b.offsetLeft, width: b.clientWidth, height: lanes.scrollHeight }));
    ro.observe(b); ro.observe(lanes);
    return () => ro.disconnect();
  }, []);

  const r = trim ?? full;
  const [v0, v1] = view;
  const X = (t: number) => geo.left + ((t - v0) / (v1 - v0)) * geo.width;
  const tOf = (clientX: number) => {
    const rect = bodyRef.current!.getBoundingClientRect();
    return v0 + ((clientX - rect.left) / rect.width) * (v1 - v0);
  };

  const startDrag = (edge: 0 | 1) => (e: React.MouseEvent) => {
    if (!enabled || e.button !== 0) return;
    e.preventDefault(); e.stopPropagation();
    const host = e.currentTarget.ownerDocument.defaultView ?? window;
    const base = r;
    const move = (ev: MouseEvent) => {
      const t = tOf(ev.clientX);
      onChange(edge === 0 ? [Math.min(t, base[1] - MIN_KEEP), base[1]] : [base[0], Math.max(t, base[0] + MIN_KEEP)]);
    };
    const up = () => { host.removeEventListener('mousemove', move); host.removeEventListener('mouseup', up); };
    host.addEventListener('mousemove', move);
    host.addEventListener('mouseup', up);
  };

  const inView = (x: number) => x >= geo.left - 1 && x <= geo.left + geo.width + 1;
  const xa = X(r[0]), xb = X(r[1]);
  const keptL = Math.max(geo.left, Math.min(xa, geo.left + geo.width)), keptR = Math.max(geo.left, Math.min(xb, geo.left + geo.width));
  return (
    <>
      <div className={`trim-row${enabled ? '' : ' off'}`}>
        <div className="trim-head">
          <b>Trim all</b>
          <span className="muted small">{enabled ? (trim ? `${fmtTime(trim[0])} → ${fmtTime(trim[1])}` : 'drag a wiper') : 'line up every clip first'}</span>
          {trim && enabled && <button className="small-btn" onClick={onClear} aria-label="Clear trim">Clear</button>}
        </div>
        <div className="trim-body" ref={bodyRef}
          title={enabled ? 'Drag the wipers to cut every clip at once' : 'Trimming needs every clip lined up: drag each clip’s bar, or give it an align point'}>
          {geo.width > 0 && <div className="trim-kept" style={{ left: keptL - geo.left, width: Math.max(0, keptR - keptL) }} />}
        </div>
      </div>
      {geo.width > 0 && ([[xa, 0], [xb, 1]] as const).map(([x, edge]) => inView(x) && (
        <div key={edge} className={`trim-wiper w${edge}${enabled ? '' : ' off'}`} style={{ left: x, height: geo.height }}
          onMouseDown={startDrag(edge)} data-edge={edge} aria-label={edge === 0 ? 'Trim start wiper' : 'Trim end wiper'}
          title={enabled ? (edge === 0 ? 'Trim start: drag to cut every clip before here' : 'Trim end: drag to cut every clip after here') : 'Line up every clip to trim'}>
          <span className="trim-grip" />
        </div>
      ))}
    </>
  );
}
