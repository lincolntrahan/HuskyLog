import { interpAt, holdAt, lowerBound, rangeStats, toCsv, upperBound, type TimeBase } from '@core/series/series';
import { paramChanges, paramsAt } from '@core/dataflash/summary';
import { trueIntervals } from '@core/agent/signal';
import { loadTrack } from '../data/track';
import { checkExpression, NAME_RE, RESERVED, useExpressions, validateName } from '../data/expressions';
import { embeddedFile, useLogs } from '../data/logs';
import { localToMaster, masterToLocal, useSync } from '../data/sync';
import { useTimeline } from '../data/timeline';
import {
  AgentError, bool, clampInt, loadItemLocal, loadItems, logOf, need, num, ok, r6, rangeOf, readyLogs, rt, str, timeContext, timeOf, writeBytes, writeText,
  type Args, type ItemData,
} from './util';

/** Data and analysis tools (docs/MCP.md W3, W5, W9). */

const timeArg = (a: Args): 'master' | 'local' => (a['time'] === 'local' ? 'local' : 'master');
const rangeFor = (a: Args, key = 'range') => rangeOf(a[key], timeContext(undefined, timeArg(a)));

export async function logInfo(a: Args) {
  const log = logOf(str(a, 'stream'));
  const s = log.summary!;
  const m = (t: number) => rt(localToMaster(log.id, t));
  const types = new Map<string, Set<string>>();
  for (const c of s.channels) {
    const k = c.instance === null ? c.type : `${c.type}[${c.instance}]`;
    if (!types.has(k)) types.set(k, new Set());
    types.get(k)!.add(c.field);
  }
  return ok({
    id: log.id, name: log.name, path: log.path, vehicle: s.vehicle, firmware: s.firmware, board: s.board,
    time_range: { master: [m(s.timeRange[0]), m(s.timeRange[1])], local: s.timeRange.map(rt) },
    armed: s.armed.map(([x, y], i) => ({ flight: i + 1, from: m(x), to: m(y), duration_s: rt(y - x) })),
    modes: s.modes.map((md) => ({ name: md.name, num: md.num, from: m(md.t0), to: m(md.t1) })),
    home: s.home ? { lat: s.home.lat, lng: s.home.lng, alt_amsl: r6(s.home.alt), t: m(s.home.t) } : null,
    terrain_at_home: s.terrainAtHome, mission: s.mission,
    embedded_files: s.files,
    message_types: Object.fromEntries([...types].map(([k, f]) => [k, [...f].join(',')])),
    params: s.params.length, events: s.events.length,
    diagnostics: s.diagnostics,
    note: 'Times are master seconds unless marked local. Ranges like flight#1 or mode:FBWA#2 work in every tool.',
  });
}

function score(hay: string, id: string, tokens: string[]): number | null {
  let s = 0;
  for (const tk of tokens) {
    const k = hay.indexOf(tk);
    if (k < 0) return null;
    s += k + (id.toLowerCase().startsWith(tk) ? -50 : 0) + (hay.includes(`.${tk}`) ? -10 : 0);
  }
  return s;
}

export async function listChannels(a: Args) {
  const log = logOf(str(a, 'stream'));
  const chans = log.summary!.channels;
  const q = str(a, 'query');
  const named = useExpressions.getState().named;
  if (!q) {
    const byType: Record<string, string[]> = {};
    for (const c of chans) {
      const k = c.instance === null ? c.type : `${c.type}[${c.instance}]`;
      (byType[k] ??= []).push(c.unit ? `${c.field} [${c.unit}]` : c.field);
    }
    return ok({ stream: log.id, types: Object.fromEntries(Object.entries(byType).map(([k, f]) => [k, f.join(', ')])), named_expressions: named, note: 'Channel id = TYPE.Field or TYPE[i].Field. Use query to search.' });
  }
  const tokens = q.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = chans
    .map((c) => ({ c, s: score(`${c.id} ${c.label ?? ''} ${c.unit}`.toLowerCase(), c.id, tokens) }))
    .filter((h) => h.s !== null)
    .sort((x, y) => x.s! - y.s!)
    .slice(0, clampInt(num(a, 'limit'), 40, 1, 500))
    .map(({ c }) => ({ id: c.id, unit: c.unit, ...(c.label ? { label: c.label } : {}), rate_hz: r6(c.rateHz), samples: c.count }));
  const namedHits = Object.entries(named).filter(([n]) => tokens.every((tk) => n.toLowerCase().includes(tk))).map(([n, src]) => ({ id: n, expression: src }));
  return ok({ stream: log.id, channels: hits, ...(namedHits.length ? { named_expressions: namedHits } : {}) });
}

const cell = (x: number) => (Number.isFinite(x) ? String(r6(x)) : '');
const colName = (d: ItemData) => (d.unit ? `${d.label} [${d.unit}]` : d.label);

export async function getSeries(a: Args) {
  const time = timeArg(a);
  const items = await loadItems(a['items'], { time });
  const [t0, t1] = rangeFor(a);
  const mode = (str(a, 'mode') ?? 'grid') as 'grid' | 'minmax' | 'raw';
  const out = str(a, 'out');
  const extremes = items.map((d) => { const s = rangeStats(d, t0, t1); return { item: d.label, unit: d.unit, min: r6(s.min), t_min: rt(s.tMin), max: r6(s.max), t_max: rt(s.tMax), samples: s.n }; });
  let csv: string;
  let rows = 0;
  if (mode === 'raw') {
    const limit = clampInt(num(a, 'limit'), 5000, 1, out ? 1e8 : 50000);
    const parts: string[] = [];
    let truncated = false;
    for (const d of items) {
      const i0 = lowerBound(d.t, t0), i1 = upperBound(d.t, t1);
      const n = Math.min(i1 - i0, limit);
      if (i1 - i0 > limit) truncated = true;
      const lines = [`t,${colName(d)}`];
      for (let i = i0; i < i0 + n; i++) lines.push(`${rt(d.t[i]!)},${cell(d.v[i]!)}`);
      parts.push(lines.join('\n'));
      rows += n;
    }
    csv = parts.join('\n\n');
    if (truncated && !out) csv += `\n(truncated to ${limit} samples per item: narrow the range, raise limit, or use out)`;
  } else {
    const hz = num(a, 'hz');
    const n = hz ? Math.max(2, Math.floor((t1 - t0) * hz) + 1) : clampInt(num(a, 'points'), 200, 2, out ? 1e7 : 5000);
    if (!out && n > 20000) throw new AgentError(`That is ${n} rows; use out to write a file, or fewer points.`);
    if (mode === 'grid') {
      const lines = [['t', ...items.map(colName)].join(',')];
      for (let i = 0; i < n; i++) {
        const tq = hz ? t0 + i / hz : t0 + ((t1 - t0) * i) / (n - 1);
        lines.push([String(rt(tq)), ...items.map((d) => cell(interpAt(d, tq, d.maxGap)))].join(','));
      }
      csv = lines.join('\n');
      rows = n;
    } else {
      const lines = [['t0', 't1', ...items.flatMap((d) => [`${colName(d)} min`, `${colName(d)} max`])].join(',')];
      for (let i = 0; i < n; i++) {
        const a0 = t0 + ((t1 - t0) * i) / n, a1 = t0 + ((t1 - t0) * (i + 1)) / n;
        const cells = items.flatMap((d) => {
          const j0 = lowerBound(d.t, a0), j1 = lowerBound(d.t, a1);
          let lo = Infinity, hi = -Infinity;
          for (let j = j0; j < j1; j++) { const x = d.v[j]!; if (x < lo) lo = x; if (x > hi) hi = x; }
          return j1 > j0 ? [cell(lo), cell(hi)] : ['', ''];
        });
        lines.push([String(rt(a0)), String(rt(a1)), ...cells].join(','));
      }
      csv = lines.join('\n');
      rows = n;
    }
  }
  const head = { range: [rt(t0), rt(t1)], time, mode, rows, extremes };
  if (out) {
    const bytes = await writeText(out, csv.replace(/\n/g, '\r\n') + '\r\n');
    return ok({ ...head, written: out, bytes });
  }
  return ok(`${JSON.stringify(head)}\n${csv}`);
}

export async function valueAt(a: Args) {
  const time = timeArg(a);
  const items = await loadItems(a['items'], { time });
  const ctx = timeContext(undefined, time);
  const times = (Array.isArray(a['times']) ? a['times'] : []).map((x) => timeOf(x, ctx));
  if (!times.length) throw new AgentError('Give times.');
  const hold = a['mode'] === 'hold';
  return ok({ time, rows: times.map((t) => ({ t: rt(t), ...Object.fromEntries(items.map((d) => [d.label, r6(hold ? holdAt(d, t) : interpAt(d, t, d.maxGap))])) })), units: Object.fromEntries(items.map((d) => [d.label, d.unit])) });
}

export async function stats(a: Args) {
  const time = timeArg(a);
  const items = await loadItems(a['items'], { time });
  const ctx = timeContext(undefined, time);
  const specs = Array.isArray(a['ranges']) && a['ranges'].length ? a['ranges'] : [undefined];
  const rows = [];
  for (const spec of specs) {
    const [t0, t1] = rangeOf(spec, ctx);
    for (const d of items) {
      const s = rangeStats(d, t0, t1);
      rows.push({ range: typeof spec === 'string' ? spec : [rt(t0), rt(t1)], item: d.label, unit: d.unit, mean: r6(s.mean), std: r6(s.std), min: r6(s.min), t_min: rt(s.tMin), max: r6(s.max), t_max: rt(s.tMax), samples: s.n, duration_s: rt(t1 - t0) });
    }
  }
  return ok({ time, rows });
}

export async function findIntervals(a: Args) {
  const time = timeArg(a);
  const cond = need(str(a, 'condition'), 'condition');
  const [d] = await loadItems([cond], { stream: str(a, 'stream'), time });
  const [t0, t1] = rangeOf(a['range'], timeContext(str(a, 'stream'), time));
  const i0 = lowerBound(d!.t, t0), i1 = upperBound(d!.t, t1);
  const list = trueIntervals(d!.t.subarray(i0, i1), d!.v.subarray(i0, i1), { minDuration: num(a, 'min_duration'), mergeGap: num(a, 'merge_gap'), maxGap: d!.maxGap });
  const max = clampInt(num(a, 'max'), 100, 1, 5000);
  const total = list.reduce((s, [x, y]) => s + y - x, 0);
  return ok({
    condition: cond, time, range: [rt(t0), rt(t1)], count: list.length, total_s: rt(total),
    intervals: list.slice(0, max).map(([x, y]) => ({ from: rt(x), to: rt(y), duration_s: rt(y - x) })),
    ...(list.length > max ? { truncated: `${list.length - max} more` } : {}),
  });
}

export async function checkExpr(a: Args) {
  const src = need(str(a, 'src'), 'src');
  const log = logOf(str(a, 'stream'));
  const named = useExpressions.getState().named;
  const bad = checkExpression(src in named ? named[src]! : src, log.id, named);
  if (bad) return ok({ ok: false, error: bad.message, from: (bad as { from?: number }).from, to: (bad as { to?: number }).to });
  try {
    const d = await loadItemLocal(log.id, src);
    const s = rangeStats(d, -Infinity, Infinity);
    return ok({ ok: true, samples: d.t.length, from: rt(localToMaster(log.id, d.t[0]!)), to: rt(localToMaster(log.id, d.t[d.t.length - 1]!)), min: r6(s.min), max: r6(s.max), mean: r6(s.mean), unit: d.unit || undefined });
  } catch (e) {
    return ok({ ok: false, error: e instanceof Error ? e.message : String(e) });
  }
}

export async function namedExpressions(a: Args) {
  const ex = useExpressions.getState();
  const op = str(a, 'op') ?? 'list';
  if (op === 'list') return ok({ named: ex.named });
  const name = need(str(a, 'name'), 'name');
  if (op === 'remove') {
    if (!(name in ex.named)) throw new AgentError(`No named expression "${name}".`);
    ex.removeNamed(name);
    return ok({ removed: name, named: useExpressions.getState().named });
  }
  const src = need(str(a, 'src'), 'src');
  const err = name in ex.named ? (NAME_RE.test(name) && !RESERVED.has(name) ? null : 'bad name') : validateName(name, ex.named);
  if (err) throw new AgentError(`Name "${name}": ${err}`);
  const log = (() => { try { return logOf(); } catch { return undefined; } })();
  if (log) {
    const bad = checkExpression(src, log.id, { ...ex.named, [name]: src });
    if (bad) throw new AgentError(`Expression: ${bad.message}`);
  }
  ex.setNamed(name, src);
  return ok({ set: name, src });
}

export async function messages(a: Args) {
  const log = logOf(str(a, 'stream'));
  const kinds = Array.isArray(a['kinds']) && a['kinds'].length ? new Set(a['kinds'] as string[]) : null;
  const q = str(a, 'query')?.toLowerCase();
  const [t0, t1] = a['range'] !== undefined ? rangeOf(a['range'], timeContext(log.id)) : [-Infinity, Infinity];
  const rows: { t: number; kind: string; text: string }[] = [];
  for (const e of log.summary!.events) rows.push({ t: localToMaster(log.id, e.t), kind: e.kind, text: e.text });
  const sync = useSync.getState();
  for (const e of sync.events) {
    const tm = sync.solution.eventTimes[e.id];
    if (tm !== undefined) rows.push({ t: tm, kind: 'SYNC', text: e.name });
  }
  rows.sort((x, y) => x.t - y.t);
  const keep = rows.filter((r) => (!kinds || kinds.has(r.kind)) && (!q || r.text.toLowerCase().includes(q)) && r.t >= t0 && r.t <= t1);
  const limit = clampInt(num(a, 'limit'), 200, 1, 10000);
  return ok({ stream: log.id, count: keep.length, rows: keep.slice(0, limit).map((r) => ({ t: rt(r.t), kind: r.kind, text: r.text })), ...(keep.length > limit ? { truncated: `${keep.length - limit} more; narrow with kinds, query or range` } : {}) });
}

const fmtParam = (v: number) => (Number.isInteger(v) ? String(v) : String(+v.toPrecision(7)));

export async function params(a: Args) {
  const log = logOf(str(a, 'stream'));
  const all = log.summary!.params;
  const q = str(a, 'query');
  const re = q ? (() => { try { return /[\\^$[\]()|*+?{}]/.test(q) ? new RegExp(q, 'i') : null; } catch { return null; } })() : null;
  const match = (n: string) => !q || (re ? re.test(n) : n.toUpperCase().includes(q.toUpperCase()));
  const limit = clampInt(num(a, 'limit'), 500, 1, 20000);
  if (bool(a, 'changes')) {
    const ch = paramChanges(all, !!bool(a, 'housekeeping')).filter((c) => match(c.name));
    return ok({ stream: log.id, count: ch.length, changes: ch.slice(0, limit).map((c) => ({ t: rt(localToMaster(log.id, c.t)), name: c.name, from: c.from, to: c.value })) });
  }
  const at = a['at'] !== undefined ? timeOf(a['at'], timeContext(log.id)) : useTimeline.getState().t;
  const local = masterToLocal(log.id, at);
  const cur = [...paramsAt(all, local + 1e-6).values()].sort((x, y) => x.name.localeCompare(y.name));
  const out = str(a, 'out');
  if (out) {
    const text = cur.map((p) => `${p.name},${fmtParam(p.value)}`).join('\r\n') + '\r\n';
    return ok({ written: out, params: cur.length, bytes: await writeText(out, text), at: rt(at) });
  }
  const nonDefault = !!bool(a, 'non_default');
  const shown = cur.filter((p) => match(p.name) && (!nonDefault || (p.default !== null && p.value !== p.default)));
  return ok({
    stream: log.id, at: rt(at), count: shown.length,
    params: shown.slice(0, limit).map((p) => (p.default !== null && p.value !== p.default ? [p.name, p.value, p.default] : [p.name, p.value])),
    columns: '[name, value, default (only when different)]',
    ...(shown.length > limit ? { truncated: `${shown.length - limit} more; use query or non_default` } : {}),
  });
}

export async function embeddedFiles(a: Args) {
  const log = logOf(str(a, 'stream'));
  const files = log.summary!.files;
  const name = str(a, 'name');
  if (!name) return ok({ stream: log.id, files });
  if (!files.includes(name)) throw new AgentError(`No embedded file "${name}". Files: ${files.join(', ') || 'none'}.`);
  const data = await embeddedFile(log.id, name);
  const out = str(a, 'out');
  if (out) return ok({ written: out, bytes: await writeBytes(out, data) });
  const text = new TextDecoder('utf-8', { fatal: false }).decode(data);
  const binary = /[\x00-\x08\x0e-\x1f]/.test(text.slice(0, 4000));
  if (binary) return ok({ name, bytes: data.length, note: 'Binary file: use out to save it.' });
  return ok(`${name} (${data.length} bytes)\n${text.length > 30000 ? `${text.slice(0, 30000)}\n… (truncated; use out to save the whole file)` : text}`);
}

// ---------------------------------------------------------------- flight overview
interface Metric { key: string; candidates: string[]; fn: 'max' | 'min' | 'delta' | 'absmax'; unit?: string }
const METRICS: Metric[] = [
  { key: 'max_alt_rel_m', candidates: ['POS.RelHomeAlt', 'CTUN.RelAlt'], fn: 'max', unit: 'm' },
  { key: 'max_baro_alt_m', candidates: ['BARO.Alt'], fn: 'max', unit: 'm' },
  { key: 'max_airspeed', candidates: ['ARSP.Airspeed', 'CTUN.As'], fn: 'max', unit: 'm/s' },
  { key: 'max_groundspeed', candidates: ['GPS.Spd'], fn: 'max', unit: 'm/s' },
  { key: 'max_climb', candidates: ['-XKF1.VD', '-NKF1.VD', 'TECS.dh'], fn: 'max', unit: 'm/s' },
  { key: 'max_sink', candidates: ['-XKF1.VD', '-NKF1.VD', 'TECS.dh'], fn: 'min', unit: 'm/s' },
  { key: 'max_roll_deg', candidates: ['ATT.Roll'], fn: 'absmax', unit: 'deg' },
  { key: 'max_pitch_deg', candidates: ['ATT.Pitch'], fn: 'absmax', unit: 'deg' },
  { key: 'max_g', candidates: ['sqrt(IMU.AccX^2 + IMU.AccY^2 + IMU.AccZ^2) / 9.80665'], fn: 'max', unit: 'g' },
  { key: 'battery_used_mAh', candidates: ['BAT.CurrTot'], fn: 'delta', unit: 'mAh' },
  { key: 'battery_used_Wh', candidates: ['BAT.EnrgTot'], fn: 'delta', unit: 'Wh' },
  { key: 'max_current_A', candidates: ['BAT.Curr'], fn: 'max', unit: 'A' },
  { key: 'min_voltage_V', candidates: ['BAT.Volt'], fn: 'min', unit: 'V' },
  { key: 'max_power_W', candidates: ['BAT.Volt * BAT.Curr'], fn: 'max', unit: 'W' },
  { key: 'max_rpm', candidates: ['ESC.RPM', 'RPM.rpm1'], fn: 'max', unit: 'rpm' },
  { key: 'max_esc_temp', candidates: ['ESC.Temp'], fn: 'max', unit: 'degC' },
  { key: 'max_vibe_x', candidates: ['VIBE.VibeX'], fn: 'max', unit: 'm/s²' },
  { key: 'max_vibe_y', candidates: ['VIBE.VibeY'], fn: 'max', unit: 'm/s²' },
  { key: 'max_vibe_z', candidates: ['VIBE.VibeZ'], fn: 'max', unit: 'm/s²' },
  { key: 'clipping_added', candidates: ['VIBE.Clip', 'VIBE.Clip0'], fn: 'delta' },
  { key: 'min_gps_sats', candidates: ['GPS.NSats'], fn: 'min' },
  { key: 'max_gps_hdop', candidates: ['GPS.HDop'], fn: 'max' },
  { key: 'min_rssi', candidates: ['RSSI.RXRSSI'], fn: 'min' },
];

async function metric(stream: string, m: Metric, t0: number, t1: number): Promise<{ v: number; t: number; src: string } | null> {
  for (const c of m.candidates) {
    const neg = /^-[A-Z]/.test(c);
    const src = neg ? c.slice(1) : c;
    let d;
    try { d = await loadItemLocal(stream, src); } catch { continue; }
    const s = rangeStats(d, t0, t1);
    if (!s.n) continue;
    const sign = neg ? -1 : 1;
    if (m.fn === 'delta') {
      const i0 = lowerBound(d.t, t0), i1 = upperBound(d.t, t1) - 1;
      return { v: d.v[i1]! - d.v[i0]!, t: d.t[i1]!, src: c };
    }
    if (m.fn === 'absmax') return Math.abs(s.max) >= Math.abs(s.min) ? { v: Math.abs(s.max), t: s.tMax, src: c } : { v: Math.abs(s.min), t: s.tMin, src: c };
    const wantMax = (m.fn === 'max') === (sign > 0);
    return wantMax ? { v: sign * s.max, t: s.tMax, src: c } : { v: sign * s.min, t: s.tMin, src: c };
  }
  return null;
}

const haversine = (la1: number, lo1: number, la2: number, lo2: number) => {
  const r = Math.PI / 180, dLa = (la2 - la1) * r, dLo = (lo2 - lo1) * r;
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(la1 * r) * Math.cos(la2 * r) * Math.sin(dLo / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)));
};

const ALERT = /fail|failsafe|crash|ekf|error|emergency|lost|critical|low|bad|warn|glitch|vibration|clip|brownout|reset|watchdog|internal/i;

export async function flightOverview(a: Args) {
  const ids = Array.isArray(a['streams']) && a['streams'].length ? (a['streams'] as string[]).map((s) => logOf(s).id) : readyLogs().map((l) => l.id);
  if (!ids.length) throw new AgentError('No log is loaded.');
  const flights = [];
  for (const id of ids) {
    const log = logOf(id);
    const s = log.summary!;
    const spans: [number, number][] = s.armed.length ? s.armed : [s.timeRange];
    const track = await loadTrack(id).catch(() => null);
    for (let k = 0; k < spans.length; k++) {
      const [t0, t1] = spans[k]!;
      const m = (t: number) => rt(localToMaster(id, t));
      const row: Record<string, unknown> = {
        stream: id, log: log.name, flight: k + 1, armed: !!s.armed.length,
        from: m(t0), to: m(t1), duration_s: rt(t1 - t0),
      };
      const sources: Record<string, string> = {};
      for (const met of METRICS) {
        const r = await metric(id, met, t0, t1);
        if (!r) continue;
        row[met.key] = met.fn === 'delta' ? r6(r.v) : { v: r6(r.v), t: m(r.t) };
        sources[met.key] = r.src;
      }
      if (track && s.home) {
        let far = 0, tFar = NaN, dist = 0;
        const i0 = lowerBound(track.t, t0), i1 = upperBound(track.t, t1);
        for (let i = i0; i < i1; i++) {
          const dh = haversine(s.home.lat, s.home.lng, track.lat[i]!, track.lng[i]!);
          if (dh > far) { far = dh; tFar = track.t[i]!; }
          if (i > i0) dist += haversine(track.lat[i - 1]!, track.lng[i - 1]!, track.lat[i]!, track.lng[i]!);
        }
        row['max_distance_from_home_m'] = { v: r6(far), t: m(tFar) };
        row['path_length_m'] = r6(dist);
      }
      row['modes'] = s.modes.filter((md) => md.t1 > t0 && md.t0 < t1).map((md) => ({ name: md.name, from: m(Math.max(md.t0, t0)), duration_s: rt(Math.min(md.t1, t1) - Math.max(md.t0, t0)) }));
      row['alerts'] = s.events.filter((e) => e.t >= t0 - 5 && e.t <= t1 + 5 && (e.kind === 'ERR' || (e.kind === 'MSG' && ALERT.test(e.text)) || (e.kind === 'EV' && ALERT.test(e.text)))).slice(0, 40).map((e) => ({ t: m(e.t), kind: e.kind, text: e.text }));
      row['sources'] = sources;
      flights.push(row);
    }
  }
  return ok({ flights, note: 'Values {v, t} give the time (master s) of the extreme. sources says which channel each metric came from.' });
}

// ---------------------------------------------------------------- compare flights
export async function compare(a: Args) {
  const ids = Array.isArray(a['streams']) && a['streams'].length ? (a['streams'] as string[]).map((s) => logOf(s).id) : readyLogs().map((l) => l.id);
  if (!ids.length) throw new AgentError('No log is loaded.');
  const items = Array.isArray(a['items']) ? (a['items'] as string[]) : [];
  if (!items.length) throw new AgentError('Give items.');
  const points = clampInt(num(a, 'points'), 0, 0, 2000);
  const rows: Record<string, unknown>[] = [];
  const series: Record<string, unknown>[] = [];
  for (const id of ids) {
    const ctx = timeContext(id, 'local');
    let r: [number, number];
    try { r = rangeOf(a['range'], ctx); } catch (e) { rows.push({ stream: id, error: e instanceof Error ? e.message : String(e) }); continue; }
    const data = await loadItems(items, { stream: id, time: 'local' });
    for (const d of data) {
      const s = rangeStats(d, r[0], r[1]);
      rows.push({ stream: id, log: useLogs.getState().logs[id]?.name, item: d.label, unit: d.unit, from_local: rt(r[0]), to_local: rt(r[1]), mean: r6(s.mean), std: r6(s.std), min: r6(s.min), max: r6(s.max), t_max_rel: rt(s.tMax - r[0]), samples: s.n });
    }
    if (points) {
      const lines = [['t_rel', ...data.map(colName)].join(',')];
      for (let i = 0; i < points; i++) {
        const tq = r[0] + ((r[1] - r[0]) * i) / Math.max(1, points - 1);
        lines.push([String(rt(tq - r[0])), ...data.map((d) => cell(interpAt(d, tq, d.maxGap)))].join(','));
      }
      series.push({ stream: id, csv: lines.join('\n') });
    }
  }
  return ok({ note: 'Ranges are resolved in each log\'s own time; t_rel = seconds from the range start.', rows, ...(series.length ? { series } : {}) });
}

// ---------------------------------------------------------------- CSV export
export async function exportCsv(a: Args) {
  const items = await loadItems(a['items']);
  const [t0, t1] = rangeFor(a);
  const kind = (str(a, 'timebase') ?? 'fastest') as TimeBase['kind'];
  const hz = num(a, 'hz');
  if (kind === 'fixed' && !(hz && hz > 0)) throw new AgentError('timebase fixed needs hz.');
  const base: TimeBase = kind === 'fixed' ? { kind, hz: hz! } : kind === 'union' ? { kind } : { kind: 'fastest' };
  const csv = toCsv(items.map((d) => ({ name: colName(d), series: d })), t0, t1, base);
  const path = need(str(a, 'path'), 'path');
  const bytes = await writeText(path, csv);
  return ok({ written: path, bytes, rows: csv.split('\r\n').length - 2, columns: ['time_s', ...items.map(colName)], range: [rt(t0), rt(t1)] });
}
