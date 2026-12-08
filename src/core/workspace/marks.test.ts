import { describe, expect, it } from 'vitest';
import { nearestMark, parseMarks } from './marks';
import { contentKey, parseWorkspace, stringifyWorkspace } from './workspace';

const marks = [{ id: 'a', name: 'Takeoff', t: 10 }, { id: 'b', name: 'Gust', t: 14 }];

describe('timeline markers', () => {
  it('finds the closest marker within the window, before or after it', () => {
    expect(nearestMark(marks, 8, 5)?.name).toBe('Takeoff');
    expect(nearestMark(marks, 11.9, 5)?.name).toBe('Takeoff');
    expect(nearestMark(marks, 12.1, 5)?.name).toBe('Gust');
    expect(nearestMark(marks, 19, 5)?.name).toBe('Gust');   // exactly 5 s counts
    expect(nearestMark(marks, 19.01, 5)).toBeNull();
    expect(nearestMark(marks, 4.9, 5)).toBeNull();
    expect(nearestMark(marks, 10, 0)?.name).toBe('Takeoff');
    expect(nearestMark([], 10, 5)).toBeNull();
  });
  it('drops broken entries and sorts by time', () => {
    expect(parseMarks([marks[1], { id: 'x', name: 'no time' }, null, marks[0]]).map((m) => m.id)).toEqual(['a', 'b']);
    expect(parseMarks('nope')).toEqual([]);
  });
  it('keeps the summary and markers through a workspace round trip, and counts them as changes', () => {
    const empty = parseWorkspace(JSON.stringify({ format: 'huskylog-workspace', version: 1 }));
    expect(empty.summary).toBe('');
    expect(empty.marks).toEqual([]);
    const full = { ...empty, summary: '# Flight 3\n\nGood.', marks };
    const back = parseWorkspace(stringifyWorkspace(full));
    expect(back.summary).toBe(full.summary);
    expect(back.marks).toEqual(marks);
    expect(contentKey(full)).not.toBe(contentKey({ ...full, summary: '' }));
    expect(contentKey(full)).not.toBe(contentKey({ ...full, marks: [] }));
  });
});
