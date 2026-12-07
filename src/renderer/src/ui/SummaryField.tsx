import { useState } from 'react';
import { useNotes } from '../data/notes';
import { Markdown } from './Markdown';

/**
 * The flight summary: rendered markdown, with an Edit button that swaps in the
 * text box (an empty summary starts as the text box). Every copy of this field
 * shows the same text.
 */
export function SummaryField({ compact }: { compact?: boolean }) {
  const summary = useNotes((s) => s.summary);
  const setSummary = useNotes((s) => s.setSummary);
  const [editing, setEditing] = useState(false);
  const write = editing || !summary.trim();
  return (
    <div className={`summary-field${compact ? ' compact' : ''}`}>
      <div className="summary-bar">
        <span className="muted">{write ? 'Markdown: # heading, **bold**, - list, [link](https://…), tables' : ''}</span>
        {summary.trim() && <button type="button" onClick={() => setEditing(!write)}>{write ? 'Preview' : 'Edit'}</button>}
      </div>
      {write
        ? <textarea value={summary} onChange={(e) => { setEditing(true); setSummary(e.target.value); }} onFocus={() => setEditing(true)}
          placeholder={'## Flight summary\n\n- Objective:\n- Result:\n- Issues:'} aria-label="Flight summary" />
        : <Markdown text={summary} />}
    </div>
  );
}
