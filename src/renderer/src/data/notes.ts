import { create } from 'zustand';
import type { TimeMark } from '@core/workspace/marks';
import { useTimeline } from './timeline';

/**
 * What the user writes about a flight: the summary (markdown) and named
 * timeline markers. Both are saved in the workspace and travel with packs.
 */
interface NotesState {
  summary: string;
  marks: TimeMark[];   // kept in time order
  setSummary: (s: string) => void;
  addMark: (t: number, name?: string) => string;
  patchMark: (id: string, p: Partial<Omit<TimeMark, 'id'>>) => void;
  removeMark: (id: string) => void;
}

let n = 0;
const newId = () => `mk${Date.now().toString(36)}${(n++).toString(36)}`;
const inOrder = (marks: TimeMark[]) => [...marks].sort((a, b) => a.t - b.t);

/** "Marker N" with the lowest number not in use. */
function freeName(marks: TimeMark[]): string {
  const used = new Set(marks.map((m) => m.name));
  let i = 1;
  while (used.has(`Marker ${i}`)) i++;
  return `Marker ${i}`;
}

export const useNotes = create<NotesState>((set, get) => ({
  summary: '',
  marks: [],
  setSummary: (summary) => set({ summary }),
  addMark: (t, name) => {
    const id = newId();
    set({ marks: inOrder([...get().marks, { id, name: name ?? freeName(get().marks), t }]) });
    return id;
  },
  patchMark: (id, p) => set({ marks: inOrder(get().marks.map((m) => (m.id === id ? { ...m, ...p } : m))) }),
  removeMark: (id) => set({ marks: get().marks.filter((m) => m.id !== id) }),
}));

export function restoreNotes(summary: string, marks: TimeMark[]): void {
  useNotes.setState({ summary, marks: inOrder(marks) });
}

/** The timeline's marker list: open or not, and the marker whose name to type. */
export const useMarkList = create<{ open: boolean; focus: string | null }>(() => ({ open: false, focus: null }));

/**
 * Adds a marker at the playhead (an existing one there is reused). `edit` opens
 * the list with its name selected, ready to type.
 */
export function addMarkAtPlayhead(edit = true): void {
  const t = useTimeline.getState().t;
  const at = useNotes.getState().marks.find((m) => Math.abs(m.t - t) < 0.001);
  const id = at?.id ?? useNotes.getState().addMark(t);
  if (edit) useMarkList.setState({ open: true, focus: id });
}
