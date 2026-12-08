import { describe, expect, it } from 'vitest';
import { resolveRange, resolveTime, TimeSpecError, type TimeContext } from './time';
import { crossings, envelopeOnsets, percentile, trueIntervals } from './signal';

const ctx: TimeContext = {
  domain: [0, 800],
  armed: [[300, 500], [600, 700]],
  modes: [
    { t0: 0, t1: 310, name: 'MANUAL' }, { t0: 310, t1: 400, name: 'FBWA' },
    { t0: 400, t1: 450, name: 'AUTO' }, { t0: 450, t1: 620, name: 'FBWA' }, { t0: 620, t1: 800, name: 'RTL' },
  ],
  events: { 'prop start': 312.5 },
  selection: [350, 360],
  crop: null,
};

describe('time specs', () => {
  it('reads numbers and clock strings', () => {
    expect(resolveTime(12.5, ctx)).toBe(12.5);
    expect(resolveTime('12.5', ctx)).toBe(12.5);
    expect(resolveTime('5:10.25', ctx)).toBe(310.25);
    expect(resolveTime('1:00:00', ctx)).toBe(3600);
  });
  it('resolves anchors with offsets', () => {
    expect(resolveTime('armed', ctx)).toBe(300);
    expect(resolveTime('armed#2+30', ctx)).toBe(630);
    expect(resolveTime('disarmed#1', ctx)).toBe(500);
    expect(resolveTime('armed#1.end-5', ctx)).toBe(495);
    expect(resolveTime('mode:fbwa#2', ctx)).toBe(450);
    expect(resolveTime('mode:FBWA#2.end', ctx)).toBe(620);
    expect(resolveTime('event:Prop start', ctx)).toBe(312.5);
    expect(resolveTime('end - 10', ctx)).toBe(790);
    expect(resolveTime('start', ctx)).toBe(0);
  });
  it('explains bad specs', () => {
    expect(() => resolveTime('armed#3', ctx)).toThrow(/armed#3 does not exist \(there are 2\)/);
    expect(() => resolveTime('mode:LOITER', ctx)).toThrow(/Modes: MANUAL, FBWA, AUTO, RTL/);
    expect(() => resolveTime('event:Wheels off', ctx)).toThrow(TimeSpecError);
    expect(() => resolveTime('banana', ctx)).toThrow(/Can't read/);
  });
  it('resolves ranges and spans', () => {
    expect(resolveRange(undefined, ctx)).toEqual([0, 800]);
    expect(resolveRange(['armed#1', 'armed#1+60'], ctx)).toEqual([300, 360]);
    expect(resolveRange('flight#2', ctx)).toEqual([600, 700]);
    expect(resolveRange('mode:AUTO', ctx)).toEqual([400, 450]);
    expect(resolveRange('selection', ctx)).toEqual([350, 360]);
    expect(() => resolveRange('crop', ctx)).toThrow(/no crop/);
    expect(() => resolveRange([10, 5], ctx)).toThrow(/before it starts/);
  });
});

describe('intervals', () => {
  const t = Float64Array.from({ length: 101 }, (_, i) => i * 0.1);
  const v = Float64Array.from(t, (x) => ((x > 1 && x < 2) || (x > 2.15 && x < 3) || (x > 4.95 && x < 5.05) ? 1 : 0));
  it('finds where a condition holds', () => {
    const iv = trueIntervals(t, v);
    expect(iv.length).toBe(3);
    expect(iv[0]![0]).toBeCloseTo(1.1);
    expect(iv[0]![1]).toBeCloseTo(2.0);
  });
  it('merges short gaps and drops short intervals', () => {
    const iv = trueIntervals(t, v, { mergeGap: 0.25, minDuration: 0.5 });
    expect(iv.length).toBe(1);
    expect(iv[0]![0]).toBeCloseTo(1.1);
    expect(iv[0]![1]).toBeCloseTo(3.0);
  });
  it('treats NaN as false and ends at data gaps', () => {
    const tt = Float64Array.of(0, 1, 2, 10, 11);
    const vv = Float64Array.of(1, 1, NaN, 1, 1);
    expect(trueIntervals(tt, vv)).toEqual([[0, 2], [10, 11]]);
    expect(trueIntervals(Float64Array.of(0, 1, 9, 10), Float64Array.of(1, 1, 1, 1), { maxGap: 2 })).toEqual([[0, 1], [9, 10]]);
  });
});

describe('crossings and onsets', () => {
  it('finds a step at its mid-level', () => {
    const t = Float64Array.from({ length: 1000 }, (_, i) => i * 0.01);
    const v = Float64Array.from(t, (x) => (x < 3.003 ? 0 : x < 6.5 ? 100 : 0));
    const r = crossings(t, v, [0, 10], { direction: 'both' });
    expect(r.level).toBeCloseTo(50);
    expect(r.list.map((c) => c.direction)).toEqual(['rising', 'falling']);
    expect(r.list[0]!.t).toBeGreaterThan(3.0);
    expect(r.list[0]!.t).toBeLessThan(3.01);
    expect(r.list[0]!.strength).toBeGreaterThan(0.9);
    expect(percentile(v, 0.9)).toBe(100);
  });
  it('finds sound onsets in an envelope', () => {
    const binDt = 1 / 200;
    const rms = new Float32Array(2000).fill(0.002);
    for (let i = 800; i < 1200; i++) rms[i] = 0.3;  // 4.0 s → 6.0 s
    for (let i = 1600; i < 1650; i++) rms[i] = 0.5; // 8.0 s bang
    const on = envelopeOnsets(0, binDt, rms, [0, 10]);
    expect(on.length).toBe(2);
    expect(Math.abs(on[0]!.t - 4.0)).toBeLessThan(0.03);
    expect(Math.abs(on[1]!.t - 8.0)).toBeLessThan(0.03);
    expect(on[0]!.strength).toBeGreaterThan(30);
  });
});

describe('timeline marker anchors', () => {
  const ctx = { domain: [0, 100] as [number, number], armed: [], modes: [], events: {}, marks: [{ name: 'Gust', t: 10 }, { name: 'Run-2', t: 20 }, { name: 'Gust', t: 30 }] };
  it('resolves names, repeats, offsets and names that look like offsets', () => {
    expect(resolveTime('marker:gust', ctx)).toBe(10);
    expect(resolveTime('marker:Gust#2+1.5', ctx)).toBe(31.5);
    expect(resolveTime('marker:Gust-4', ctx)).toBe(6);
    expect(resolveTime('marker:Run-2', ctx)).toBe(20);
    expect(resolveTime('marker:Run-2+3', ctx)).toBe(23);
    expect(() => resolveTime('marker:Stall', ctx)).toThrow(/No timeline marker/);
  });
});
