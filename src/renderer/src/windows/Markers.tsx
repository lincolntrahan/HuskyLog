import { useEffect, useRef } from 'react';
import type { TimeMark } from '@core/workspace/marks';
import { addMarkAtPlayhead, useMarkList, useNotes } from '../data/notes';
import { fmtTime, timeDomain, useTimeline } from '../data/timeline';

/** Moves the playhead to a marker (kept inside a crop or trim). */
function jumpTo(m: TimeMark): void {
  const [a, b] = timeDomain();
  useTimeline.getState().setT(Math.min(b, Math.max(a, m.t)));
}

/** Flags over the scrubber, one per marker in the shown time range. Click to jump. */
export function MarkerFlags({ a, b }: { a: number; b: number }) {
  const marks = useNotes((s) => s.marks);
  const t = useTimeline((s) => s.t);
  return (
    <>
      {marks.filter((m) => m.t >= a && m.t <= b && b > a).map((m) => (
        <button key={m.id} className={`mark-flag${Math.abs(m.t - t) < 0.001 ? ' cur' : ''}`}
          // The scrubber's thumb is 16 px wide: its centre travels from 8 px to width − 8 px.
          style={{ left: `calc(8px + (100% - 16px) * ${(m.t - a) / (b - a)})` }}
          title={`${m.name || 'Marker'} · ${fmtTime(m.t)}`} aria-label={`Go to ${m.name || 'marker'}`}
          onClick={() => jumpTo(m)} />
      ))}
    </>
  );
}

/** "＋ Marker" and the list of markers (jump, rename, move to the playhead, delete). */
export function MarkerButtons() {
  const marks = useNotes((s) => s.marks);
  const { open, focus } = useMarkList();
  const wrap = useRef<HTMLDivElement>(null);
  const close = () => useMarkList.setState({ open: false, focus: null });

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!wrap.current?.contains(e.target as Node)) close(); };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  // A marker just added: select its name so typing replaces it.
  useEffect(() => {
    if (!open || !focus) return;
    const input = wrap.current?.querySelector<HTMLInputElement>(`input[data-mark="${focus}"]`);
    input?.focus();
    input?.select();
  }, [open, focus]);

  return (
    <div className="marks-wrap" ref={wrap}>
      <button onClick={() => addMarkAtPlayhead()} title="Add a named marker at the playhead (M)">＋ Marker</button>
      <button onClick={() => useMarkList.setState({ open: !open, focus: null })} aria-expanded={open} title="List of markers" aria-label="Markers">
        {marks.length} ▴
      </button>
      {open && (
        <div className="marks-pop" role="dialog" aria-label="Timeline markers"
          onKeyDown={(e) => { if (e.key === 'Escape' || (e.key === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT')) { (e.target as HTMLElement).blur(); close(); } }}>
          {!marks.length && <span className="muted">No markers yet. Press M, or ＋ Marker, to mark the playhead.</span>}
          {marks.map((m) => (
            <div key={m.id} className="mark-row">
              <button className="mono mark-time" onClick={() => jumpTo(m)} title="Go to this marker">{fmtTime(m.t)}</button>
              <input value={m.name} data-mark={m.id} onChange={(e) => useNotes.getState().patchMark(m.id, { name: e.target.value })} placeholder="Name" aria-label={`Name of the marker at ${fmtTime(m.t)}`} />
              <button onClick={() => useNotes.getState().patchMark(m.id, { t: useTimeline.getState().t })} title="Move this marker to the playhead" aria-label="Move to playhead">⌖</button>
              <button onClick={() => useNotes.getState().removeMark(m.id)} title="Delete marker" aria-label="Delete marker">×</button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
