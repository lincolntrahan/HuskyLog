import { describe, expect, it } from 'vitest';
import { addZone, allNormal, cleanZones, masterToOut, outDuration, outToMaster, segments } from './timemap';

describe('export speed zones', () => {
  it('no zones: output time = master time − t0', () => {
    const s = segments(100, 130, []);
    expect(outDuration(s)).toBeCloseTo(30, 9);
    expect(outToMaster(s, 12.5)).toBeCloseTo(112.5, 9);
    expect(masterToOut(s, 112.5)).toBeCloseTo(12.5, 9);
    expect(allNormal(s)).toBe(true);
  });

  it('slow motion and fast forward change the length and the mapping', () => {
    // 100–110 normal, 110–112 at 0.25× (8 s), 112–120 normal, 120–160 at 4× (10 s).
    const s = segments(100, 160, [{ a: 120, b: 160, speed: 4 }, { a: 110, b: 112, speed: 0.25 }]);
    expect(outDuration(s)).toBeCloseTo(10 + 8 + 8 + 10, 9);
    expect(outToMaster(s, 10)).toBeCloseTo(110, 9);
    expect(outToMaster(s, 14)).toBeCloseTo(111, 9);    // halfway through the slow part
    expect(outToMaster(s, 18)).toBeCloseTo(112, 9);
    expect(outToMaster(s, 31)).toBeCloseTo(140, 9);    // 5 s into the 4× part
    expect(masterToOut(s, 140)).toBeCloseTo(31, 9);
    expect(outToMaster(s, 999)).toBeCloseTo(160, 9);
    expect(allNormal(s)).toBe(false);
  });

  it('zones are clipped to the export and a new zone replaces what it overlaps', () => {
    const z = addZone([{ a: 0, b: 10, speed: 0.5 }], { a: 4, b: 6, speed: 2 });
    expect(z).toEqual([{ a: 0, b: 4, speed: 0.5 }, { a: 4, b: 6, speed: 2 }, { a: 6, b: 10, speed: 0.5 }]);
    expect(cleanZones([{ a: -5, b: 3, speed: 2 }], 0, 10)).toEqual([{ a: 0, b: 3, speed: 2 }]);
    const s = segments(0, 10, [{ a: -5, b: 3, speed: 2 }, { a: 20, b: 30, speed: 4 }]);
    expect(outDuration(s)).toBeCloseTo(1.5 + 7, 9);
  });
});
