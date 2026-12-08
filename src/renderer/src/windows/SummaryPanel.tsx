import type { IDockviewPanelProps } from 'dockview-react';
import { SummaryField } from '../ui/SummaryField';

/** The flight summary as a Review window. */
export function SummaryPanel(_props: IDockviewPanelProps) {
  return (
    <div className="hl-panel summary-panel">
      <SummaryField />
    </div>
  );
}
