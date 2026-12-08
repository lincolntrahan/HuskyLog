import type { DockviewApi, IDockviewPanel } from 'dockview-react';
import type { McpCallResult } from '../../../shared/ipc';
import { useApp, type AppTab } from '../store';
import { channelExists, useLogs } from '../data/logs';
import { useExpressions } from '../data/expressions';
import { localToMaster, useSync } from '../data/sync';
import { timeDomain, useTimeline } from '../data/timeline';
import { stepReview } from '../data/step';
import { useMedia } from '../data/media';
import { useNotes } from '../data/notes';
import { useSession, sessionName } from '../data/workspace';
import { addWindow, popoutUrl, WINDOW_TYPES } from '../tabs/ReviewTab';
import { BUILTIN_PRESETS, cfgFromPreset, DEFAULT_GRAPH, nextColor, parsePreset, presetFromCfg, type GraphCfg, type GraphPreset, type SeriesCfg } from '../windows/graph/model';
import { namedUsedBy } from '../windows/graph/GraphParts';
import { convertWidget, DEFAULT_STYLE, newAdi, newMarkerWidget, newReadout, newSticks, useOverlays, type OverlayItem, type ReadoutLine } from '../overlay/model';
import { allPresets, deletePreset as deleteReadoutPreset, presetLines, savePreset as saveReadoutPreset } from '../overlay/presets';
import { exportSource, sourceAspect } from '../export/registry';
import { renderComposite } from '../export/exporter';
import { useExportPlan } from '../export/plan';
import { runningJobs } from './jobs';
import {
  AgentError, blobToBase64, bool, clampInt, logOf, need, num, ok, r6, rangeOf, rt, splitItem, str, timeContext, timeOf, withImage, writeBytes, type Args,
} from './util';

/** Review windows, overlays, playback, screenshots and renders (docs/MCP.md W4). */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const frames = (n = 2) => new Promise<void>((res) => { let k = 0; const f = () => (++k >= n ? res() : requestAnimationFrame(f)); requestAnimationFrame(f); });

export function dock(): DockviewApi {
  const d = (window.__hl as Record<string, unknown>)['dock'] as DockviewApi | undefined;
  if (!d) throw new AgentError('The Review layout is not ready yet.');
  return d;
}

function panelOf(id: string | undefined): IDockviewPanel {
  const d = dock();
  const p = id ? d.getPanel(id) : undefined;
  if (!p) throw new AgentError(`No window "${id ?? ''}". Windows: ${d.panels.map((x) => x.id).join(', ') || 'none'}.`);
  return p;
}

const CFG_KEY: Record<string, string> = { graph: 'graph', map3d: 'map', adi: 'adi', video: 'video' };
const OVERLAY_TYPES = new Set(['map3d', 'video', 'graph', 'adi']);

function location(p: IDockviewPanel): string {
  return p.group?.api.location.type ?? 'grid';
}
function isVisible(p: IDockviewPanel): boolean {
  return p.group?.activePanel === p && (location(p) !== 'grid' || useApp.getState().tab === 'review');
}

function windowView(p: IDockviewPanel, full = true) {
  const type = p.api.component;
  const params = (p.params ?? {}) as Record<string, unknown>;
  const key = CFG_KEY[type];
  const overlays = useOverlays.getState().byWindow[p.id] ?? [];
  return {
    id: p.id, type, title: p.title, where: location(p), visible: isVisible(p),
    ...(full && key && params[key] ? { config: params[key] } : {}),
    ...(OVERLAY_TYPES.has(type) ? { overlays: full ? overlays.map(overlayView) : overlays.length } : {}),
  };
}

const overlayView = (o: OverlayItem) => ({
  id: o.id, kind: o.kind, rect: { x: r6(o.rect.x), y: r6(o.rect.y), w: r6(o.rect.w), h: r6(o.rect.h) },
  ...(o.lines ? { lines: o.lines.map((l) => ({ label: l.label, source: l.source, format: l.format, unit: l.unit })) } : {}),
  ...(o.stream ? { stream: o.stream } : {}),
  ...(o.kind === 'adi' ? { hud: o.hud, tapes: o.tapes, facing: o.facing ?? 'forward' } : {}),
  ...(o.kind === 'sticks' ? { stickMode: o.stickMode, aux: o.aux, values: o.values, flipElevator: !!o.flipElevator } : {}),
  ...(o.kind === 'marker' ? { within: o.within } : {}),
});

// ---------------------------------------------------------------- notes on the flight
const markView = (m: { id: string; name: string; t: number }) => ({ id: m.id, name: m.name, t: rt(m.t) });

export async function flightSummary(a: Args) {
  const op = str(a, 'op') ?? 'get';
  const notes = useNotes.getState();
  if (op === 'set' || op === 'append') {
    const text = a['text'];
    if (typeof text !== 'string') throw new AgentError('Missing text.');
    notes.setSummary(op === 'set' || !notes.summary.trim() ? text : `${notes.summary.trimEnd()}\n\n${text}`);
  } else if (op !== 'get') throw new AgentError('op is get, set or append.');
  return ok({ summary: useNotes.getState().summary });
}

export async function timelineMarkers(a: Args) {
  const op = str(a, 'op') ?? 'list';
  const items = (Array.isArray(a['markers']) ? a['markers'] : []) as Record<string, unknown>[];
  const ids = (Array.isArray(a['ids']) ? a['ids'] : []) as string[];
  const known = (id: unknown) => {
    const m = useNotes.getState().marks.find((x) => x.id === id);
    if (!m) throw new AgentError(`No marker "${String(id ?? '')}". Markers: ${useNotes.getState().marks.map((x) => `${x.id} (${x.name})`).join(', ') || 'none'}.`);
    return m;
  };
  // Every time and id is checked before anything changes.
  const ctx = timeContext();
  const time = (v: unknown) => (v === undefined ? undefined : timeOf(v, ctx));
  let changed: string[] = [];
  if (op === 'add') {
    if (!items.length) throw new AgentError('Give markers: [{name, time}].');
    const add = items.map((s) => ({ name: str(s, 'name'), t: time(s['time']) ?? useTimeline.getState().t }));
    changed = add.map((m) => useNotes.getState().addMark(m.t, m.name));
  } else if (op === 'update') {
    if (!items.length) throw new AgentError('Give markers: [{id, name, time}].');
    const upd = items.map((s) => ({ id: known(s['id']).id, name: s['name'], t: time(s['time']) }));
    for (const u of upd) useNotes.getState().patchMark(u.id, { ...(typeof u.name === 'string' ? { name: u.name } : {}), ...(u.t !== undefined ? { t: u.t } : {}) });
    changed = upd.map((u) => u.id);
  } else if (op === 'remove') {
    if (!ids.length) throw new AgentError('Give ids: the markers to remove.');
    ids.map(known);
    for (const id of ids) useNotes.getState().removeMark(id);
  } else if (op !== 'list') throw new AgentError('op is list, add, update or remove.');
  return ok({ markers: useNotes.getState().marks.map(markView), ...(changed.length ? { changed } : {}) });
}

// ---------------------------------------------------------------- session
export async function session(a: Args) {
  if (a['settle']) {
    // After opening a workspace: wait until its files have loaded.
    const until = Date.now() + 120_000;
    while (Date.now() < until) {
      const loading = Object.values(useLogs.getState().logs).some((l) => l.status === 'loading') || Object.values(useMedia.getState().videos).some((v) => v.status === 'loading');
      if (!loading) break;
      await sleep(200);
    }
  }
  const logs = useLogs.getState(), media = useMedia.getState(), sync = useSync.getState(), tl = useTimeline.getState(), ses = useSession.getState();
  const sol = sync.solution.streams;
  const info = await window.huskylog.info();
  let windows: unknown[] = [];
  try { windows = dock().panels.map((p) => windowView(p, false)); } catch { /* not ready */ }
  const plan = useExportPlan.getState();
  return ok({
    app: `HuskyLog ${info.version}`, tab: useApp.getState().tab,
    workspace: { name: sessionName(ses), kind: ses.kind, path: ses.path, unsaved_changes: ses.dirty, missing: ses.missing.map((m) => ({ id: m.id, kind: m.kind, name: m.name, file: m.ref.name })), ...(ses.error ? { error: ses.error } : {}) },
    logs: logs.order.map((id) => {
      const l = logs.logs[id]!;
      const s = l.summary;
      return { id, name: l.name, path: l.path, status: l.status, ...(l.status === 'loading' ? { progress: r6(l.progress) } : {}), ...(l.error ? { error: l.error } : {}),
        ...(s ? { vehicle: s.vehicle, firmware: s.firmware, flights: s.armed.length, master_range: [rt(localToMaster(id, s.timeRange[0])), rt(localToMaster(id, s.timeRange[1]))], sync: sol[id]?.status ?? 'unsynced' } : {}) };
    }),
    videos: media.order.map((id) => {
      const v = media.videos[id]!;
      return { id, name: v.name, path: v.path, status: v.status, ...(v.error ? { error: v.error } : {}),
        ...(v.video ? { duration_s: rt(v.video.durationS), size: `${v.video.width}x${v.video.height}`, fps: r6(v.video.fpsAvg), decodable: v.video.supported, audio: v.audio?.codec ?? null } : {}),
        sync: sol[id]?.status ?? 'unsynced', ...(sol[id] && sol[id]!.status !== 'unsynced' ? { master_range: v.video ? [rt(localToMaster(id, v.video.startS)), rt(localToMaster(id, v.video.endS))] : null } : {}) };
    }),
    timeline: { playhead: rt(tl.t), playing: tl.playing, speed: tl.speed, selection: tl.range?.map(rt) ?? null, crop: tl.crop?.map(rt) ?? null, domain: timeDomain().map(rt) },
    sync: { events: sync.events.map((e) => e.name), trim: sync.trim?.map(rt) ?? null },
    named_expressions: Object.keys(useExpressions.getState().named),
    flight_summary_chars: useNotes.getState().summary.length,
    timeline_markers: useNotes.getState().marks.map(markView),
    windows,
    export_plan: { views: plan.views.map((v) => v.id), format: plan.format, range: plan.range?.map(rt) ?? null },
    jobs: runningJobs(),
  });
}

export async function setTab(a: Args) {
  const tab = need(str(a, 'tab'), 'tab') as AppTab;
  if (!['import', 'sync', 'review', 'export'].includes(tab)) throw new AgentError('tab is import, sync, review or export.');
  useApp.getState().setTab(tab);
  return ok({ tab });
}

export async function screenshot(a: Args): Promise<McpCallResult> {
  const id = str(a, 'window');
  const width = clampInt(num(a, 'width'), 1400, 200, 3000);
  if (!id) { await frames(2); return { content: [{ type: 'text', text: JSON.stringify({ tab: useApp.getState().tab }) }], capture: { width } }; }
  const p = panelOf(id);
  if (location(p) === 'grid' && useApp.getState().tab !== 'review') useApp.getState().setTab('review');
  if (p.group?.activePanel !== p) p.api.setActive();
  await frames(3);
  await sleep(150);
  const el = p.group?.element ?? null;
  if (!el) throw new AgentError(`${id} is not on screen.`);
  const r = el.getBoundingClientRect();
  const href = el.ownerDocument.defaultView?.location.href;
  return { content: [{ type: 'text', text: JSON.stringify({ window: id, where: location(p) }) }], capture: { href, rect: { x: r.left, y: r.top, width: r.width, height: r.height }, width } };
}

// ---------------------------------------------------------------- windows
export async function listWindows() {
  return ok({ windows: dock().panels.map((p) => windowView(p)), types: WINDOW_TYPES });
}

function normSeries(spec: unknown, used: string[], defStream?: string): SeriesCfg {
  const o = (typeof spec === 'string' ? { id: spec } : spec) as Record<string, unknown> | null;
  if (!o || typeof o['id'] !== 'string' || !o['id'].trim()) throw new AgentError('Each line needs an id (channel or expression).');
  const given = typeof o['stream'] === 'string' ? logOf(o['stream']).id : undefined;
  const { stream, src } = splitItem(o['id'], given ?? defStream);
  const primary = logOf().id;
  const named = useExpressions.getState().named;
  const isChannel = channelExists({ stream, id: src });
  const color = typeof o['color'] === 'string' ? o['color'] : nextColor(used);
  used.push(color);
  const out: SeriesCfg = { id: src, color, axis: (['left', 'right', 'auto'].includes(o['axis'] as string) ? o['axis'] : 'auto') as SeriesCfg['axis'], visible: o['visible'] !== false };
  if (stream !== primary) out.stream = stream;
  if (!isChannel) {
    out.kind = 'expr';
    if (!(src in named) && !o['name']) out.name = src.length > 40 ? `${src.slice(0, 37)}…` : src;
  }
  if (typeof o['name'] === 'string') out.name = o['name'];
  if (typeof o['unit'] === 'string') out.unit = o['unit'];
  if (typeof o['shift'] === 'number' && o['shift'] !== 0) out.shift = o['shift'];
  return out;
}

function graphCfgOf(p: IDockviewPanel): GraphCfg {
  return { ...DEFAULT_GRAPH, ...(((p.params ?? {}) as { graph?: GraphCfg }).graph ?? {}) };
}

function applyConfig(p: IDockviewPanel, cfg: Record<string, unknown>): Record<string, unknown> {
  const type = p.api.component;
  const key = CFG_KEY[type];
  if (!key) throw new AgentError(`${type} windows have no settings.`);
  const cur = (((p.params ?? {}) as Record<string, unknown>)[key] ?? {}) as Record<string, unknown>;
  let next: Record<string, unknown>;
  if (type === 'graph') {
    const g = graphCfgOf(p);
    const n: GraphCfg = { ...g };
    if (Array.isArray(cfg['series'])) { const used: string[] = []; n.series = cfg['series'].map((s) => normSeries(s, used)); }
    if (typeof cfg['mode_bands'] === 'boolean') n.modeBands = cfg['mode_bands'];
    if (typeof cfg['modeBands'] === 'boolean') n.modeBands = cfg['modeBands'];
    if ('follow' in cfg) {
      const f = cfg['follow'] as { before?: number; after?: number } | null;
      n.follow = f ? { before: Math.max(0.1, f.before ?? 5), after: Math.max(0, f.after ?? f.before ?? 5) } : null;
    }
    next = n as unknown as Record<string, unknown>;
  } else if (type === 'map3d') {
    next = { camera: 'free', alt: 'relative', ...cur };
    if (cfg['camera'] !== undefined) { if (!['free', 'follow', 'chase', 'top'].includes(cfg['camera'] as string)) throw new AgentError('camera is free, follow, chase or top.'); next['camera'] = cfg['camera']; }
    if (cfg['alt'] !== undefined) { if (!['relative', 'amsl'].includes(cfg['alt'] as string)) throw new AgentError('alt is relative or amsl.'); next['alt'] = cfg['alt']; }
  } else if (type === 'adi') {
    next = { speed: 'ARSP.Airspeed', alt: 'POS.RelHomeAlt', ...cur };
    if (typeof cfg['speed'] === 'string') next['speed'] = cfg['speed'];
    if (typeof cfg['alt'] === 'string') next['alt'] = cfg['alt'];
  } else {
    next = { muted: true, ...cur };
    if (typeof cfg['stream'] === 'string') {
      const v = useMedia.getState().videos[cfg['stream']] ?? Object.values(useMedia.getState().videos).find((x) => x.name.toLowerCase() === String(cfg['stream']).toLowerCase());
      if (!v) throw new AgentError(`No video "${cfg['stream']}".`);
      next['stream'] = v.id;
    }
    if (typeof cfg['muted'] === 'boolean') next['muted'] = cfg['muted'];
    if ('zoom' in cfg) next['zoom'] = cfg['zoom'] ? { s: Math.max(1, Math.min(8, Number((cfg['zoom'] as { s?: number }).s ?? 1))), x: Number((cfg['zoom'] as { x?: number }).x ?? 0), y: Number((cfg['zoom'] as { y?: number }).y ?? 0) } : undefined;
  }
  p.api.updateParameters({ [key]: next });
  return next;
}

export async function addWindowTool(a: Args) {
  const type = need(str(a, 'type'), 'type');
  if (!WINDOW_TYPES.includes(type)) throw new AgentError(`type is one of ${WINDOW_TYPES.join(', ')}.`);
  const d = dock();
  const nextTo = str(a, 'next_to');
  if (nextTo) panelOf(nextTo);
  const id = addWindow(d, type, {
    title: str(a, 'title'),
    ...(nextTo ? { position: { referencePanel: nextTo, direction: (str(a, 'direction') ?? 'right') as 'right' } } : {}),
  });
  const p = panelOf(id);
  if (a['config'] && typeof a['config'] === 'object') applyConfig(p, a['config'] as Record<string, unknown>);
  if (bool(a, 'float')) d.addFloatingGroup(p);
  if (bool(a, 'popout')) await d.addPopoutGroup(p, { popoutUrl: popoutUrl(id, type) });
  if (!bool(a, 'popout') && !bool(a, 'float') && useApp.getState().tab !== 'review') useApp.getState().setTab('review');
  await frames(2);
  return ok({ added: windowView(p) });
}

export async function closeWindow(a: Args) {
  const p = panelOf(need(str(a, 'window'), 'window'));
  const id = p.id;
  p.api.close();
  useOverlays.setState((s) => { const { [id]: _gone, ...rest } = s.byWindow; return { byWindow: rest }; });
  return ok({ closed: id });
}

export async function arrangeWindow(a: Args) {
  const p = panelOf(need(str(a, 'window'), 'window'));
  const d = dock();
  const action = str(a, 'action');
  if (action === 'popout') { if (location(p) !== 'popout') await d.addPopoutGroup(p.group, { popoutUrl: popoutUrl(p.id, p.api.component) }); }
  else if (action === 'float') { if (location(p) === 'grid') d.addFloatingGroup(p.group); }
  else if (action === 'dock') { if (location(p) !== 'grid') p.group.api.moveTo({ position: 'right' }); }
  else if (action === 'activate') { p.api.setActive(); if (location(p) === 'grid') useApp.getState().setTab('review'); }
  const w = num(a, 'width'), h = num(a, 'height');
  if (w || h) p.api.setSize({ ...(w ? { width: w } : {}), ...(h ? { height: h } : {}) });
  const title = str(a, 'title');
  if (title) p.api.setTitle(title);
  await frames(2);
  return ok({ window: windowView(panelOf(p.id), false) });
}

export async function configureWindow(a: Args) {
  const p = panelOf(need(str(a, 'window'), 'window'));
  const cfg = a['config'];
  if (!cfg || typeof cfg !== 'object') throw new AgentError('Give config.');
  const next = applyConfig(p, cfg as Record<string, unknown>);
  return ok({ window: p.id, config: next, ...(p.api.component === 'graph' ? { lines: graphLines(next as unknown as GraphCfg) } : {}) });
}

function graphLines(g: GraphCfg) {
  const primary = logOf().id;
  return g.series.map((s, i) => {
    const stream = s.stream ?? primary;
    const missing = s.kind !== 'expr' && !channelExists({ stream, id: s.id });
    return { index: i, id: s.id, ...(s.stream ? { stream: s.stream } : {}), ...(s.kind ? { expression: true } : {}), ...(s.name ? { name: s.name } : {}), color: s.color, axis: s.axis, visible: s.visible, ...(s.shift ? { shift: s.shift } : {}), ...(missing ? { missing: 'not in this log' } : {}) };
  });
}

export async function graphSeries(a: Args) {
  const p = panelOf(need(str(a, 'window'), 'window'));
  if (p.api.component !== 'graph') throw new AgentError(`${p.id} is not a graph.`);
  const g = graphCfgOf(p);
  const op = need(str(a, 'op'), 'op');
  const specs = Array.isArray(a['series']) ? a['series'] : [];
  const match = Array.isArray(a['match']) ? a['match'] : [];
  const findIdx = (m: unknown) => (typeof m === 'number' ? m : g.series.findIndex((s) => s.id === m || s.name === m));
  let series = [...g.series];
  if (op === 'set') { const used: string[] = []; series = specs.map((s) => normSeries(s, used)); }
  else if (op === 'add') { const used = series.map((s) => s.color); series.push(...specs.map((s) => normSeries(s, used))); }
  else if (op === 'remove') {
    const idx = new Set(match.map(findIdx));
    if ([...idx].some((i) => i < 0 || i >= series.length)) throw new AgentError(`Some lines in match were not found. Lines: ${series.map((s, i) => `${i}: ${s.id}`).join('; ')}.`);
    series = series.filter((_s, i) => !idx.has(i));
  } else if (op === 'update') {
    specs.forEach((spec, k) => {
      const o = (typeof spec === 'string' ? { id: spec } : spec) as Record<string, unknown>;
      const i = match[k] !== undefined ? findIdx(match[k]) : findIdx(o['id']);
      if (i < 0 || i >= series.length) throw new AgentError(`No line ${String(match[k] ?? o['id'])}.`);
      const s = { ...series[i]! };
      if (typeof o['color'] === 'string') s.color = o['color'];
      if (['auto', 'left', 'right'].includes(o['axis'] as string)) s.axis = o['axis'] as SeriesCfg['axis'];
      if (typeof o['visible'] === 'boolean') s.visible = o['visible'];
      if (typeof o['name'] === 'string') s.name = o['name'];
      if (typeof o['unit'] === 'string') s.unit = o['unit'];
      if (typeof o['shift'] === 'number') { if (o['shift']) s.shift = o['shift']; else delete s.shift; }
      if (typeof o['id'] === 'string' && match[k] !== undefined && o['id'] !== s.id) {
        const n = normSeries({ ...o, color: s.color }, []);
        Object.assign(s, { id: n.id, kind: n.kind, stream: n.stream });
      }
      series[i] = s;
    });
  } else throw new AgentError('op is add, remove, update or set.');
  const next = { ...g, series };
  p.api.updateParameters({ graph: next });
  return ok({ window: p.id, lines: graphLines(next) });
}

async function userGraphPresets(): Promise<GraphPreset[]> {
  const out: GraphPreset[] = [];
  for (const f of await window.huskylog.listPresets()) { try { out.push({ ...parsePreset(f.json), name: f.name }); } catch { /* skip bad files */ } }
  return out;
}

export async function graphPresets(a: Args) {
  const op = need(str(a, 'op'), 'op');
  const user = await userGraphPresets();
  const find = (name: string) => [...user, ...BUILTIN_PRESETS].find((p) => p.name.toLowerCase() === name.toLowerCase());
  if (op === 'list') return ok({ builtin: BUILTIN_PRESETS.map((p) => ({ name: p.name, lines: p.series.map((s) => s.id) })), saved: user.map((p) => ({ name: p.name, lines: p.series.map((s) => s.id) })) });
  if (op === 'import') {
    const p = parsePreset(need(str(a, 'content'), 'path'));
    await window.huskylog.savePreset(p.name, JSON.stringify(p, null, 2));
    return ok({ imported: p.name });
  }
  const name = need(str(a, 'name'), 'name');
  if (op === 'delete') {
    if (!user.some((p) => p.name.toLowerCase() === name.toLowerCase())) throw new AgentError(`No saved preset "${name}" (built-ins can't be deleted).`);
    await window.huskylog.deletePreset(user.find((p) => p.name.toLowerCase() === name.toLowerCase())!.name);
    return ok({ deleted: name });
  }
  if (op === 'export') {
    const p = find(name);
    if (!p) throw new AgentError(`No preset "${name}".`);
    const path = need(str(a, 'path'), 'path');
    return ok({ written: path, bytes: await writeBytes(path, new TextEncoder().encode(JSON.stringify(p, null, 2))) });
  }
  const win = panelOf(need(str(a, 'window'), 'window'));
  if (win.api.component !== 'graph') throw new AgentError(`${win.id} is not a graph.`);
  const g = graphCfgOf(win);
  if (op === 'save') {
    if (!g.series.length) throw new AgentError('That graph has no lines to save.');
    await window.huskylog.savePreset(name, JSON.stringify(presetFromCfg(name, g, namedUsedBy(g)), null, 2));
    return ok({ saved: name, lines: g.series.map((s) => s.id) });
  }
  if (op === 'apply') {
    const p = find(name);
    if (!p) throw new AgentError(`No preset "${name}". Presets: ${[...BUILTIN_PRESETS, ...user].map((x) => x.name).join(', ')}.`);
    if (p.named) useExpressions.getState().mergeNamed(p.named);
    const pc = cfgFromPreset(p);
    const next: GraphCfg = a['mode'] === 'add' ? { ...g, series: [...g.series, ...pc.series.map((s) => ({ ...s, color: nextColor([...g.series.map((x) => x.color)]) }))] } : { ...g, ...pc };
    win.api.updateParameters({ graph: next });
    return ok({ window: win.id, lines: graphLines(next) });
  }
  throw new AgentError('op is list, apply, save, delete, import or export.');
}

// ---------------------------------------------------------------- overlays
function normOverlay(spec: Record<string, unknown>, base: OverlayItem | null, video: boolean): OverlayItem {
  const kind = (spec['kind'] as OverlayItem['kind'] | undefined) ?? base?.kind ?? 'readout';
  if (!['readout', 'adi', 'sticks', 'marker'].includes(kind)) throw new AgentError('kind is readout, adi, sticks or marker.');
  let it: OverlayItem = base ? convertWidget(base, kind) : kind === 'adi' ? newAdi() : kind === 'sticks' ? newSticks() : kind === 'marker' ? newMarkerWidget() : { ...newReadout(), lines: [] };
  if (video && !base) it.space = 'picture';
  const rect = spec['rect'] as Partial<OverlayItem['rect']> | undefined;
  if (rect) {
    const r = { ...it.rect, ...rect };
    const w = Math.max(0.03, Math.min(1, r.w)), h = Math.max(0.03, Math.min(1, r.h));
    it.rect = { x: Math.max(0, Math.min(1 - w, r.x)), y: Math.max(0, Math.min(1 - h, r.y)), w, h };
  }
  if (Array.isArray(spec['lines'])) {
    it.lines = (spec['lines'] as Record<string, unknown>[]).map((l): ReadoutLine => {
      const source = String(l['source'] ?? '');
      const label = typeof l['label'] === 'string' ? l['label'] : source.startsWith('@') ? source.slice(1) : source.replace(/^.*\./, '');
      return { label, source, format: typeof l['format'] === 'string' ? l['format'] : '%.2f', ...(typeof l['unit'] === 'string' ? { unit: l['unit'] } : {}), labelAuto: typeof l['label'] !== 'string' };
    });
    if (!rect && !base) it.rect = { ...it.rect, h: Math.min(0.9, Math.max(0.08, 0.04 * it.lines.length + 0.03)) };
  }
  if (typeof spec['stream'] === 'string') it.stream = logOf(spec['stream']).id;
  if (spec['sample'] === 'hold' || spec['sample'] === 'interp') it.sample = spec['sample'];
  if (spec['style'] && typeof spec['style'] === 'object') it.style = { ...DEFAULT_STYLE, ...it.style, ...(spec['style'] as object) };
  for (const k of ['hud', 'tapes', 'aux', 'values', 'flipElevator'] as const) if (typeof spec[k] === 'boolean') (it as unknown as Record<string, unknown>)[k] = spec[k];
  if (spec['facing'] === 'forward' || spec['facing'] === 'backward') it.facing = spec['facing'];
  if (spec['stickMode'] === 1 || spec['stickMode'] === 2) it.stickMode = spec['stickMode'];
  if (typeof spec['within'] === 'number' && spec['within'] >= 0) it.within = spec['within'];
  it = { ...it };
  return it;
}

export async function overlays(a: Args) {
  const p = panelOf(need(str(a, 'window'), 'window'));
  if (!OVERLAY_TYPES.has(p.api.component)) throw new AgentError(`${p.api.component} windows have no overlays (only map3d, video, graph, adi).`);
  const st = useOverlays.getState();
  const cur = st.byWindow[p.id] ?? [];
  const op = need(str(a, 'op'), 'op');
  const items = (Array.isArray(a['items']) ? a['items'] : []) as Record<string, unknown>[];
  const video = p.api.component === 'video';
  let next = cur;
  if (op === 'list') return ok({ window: p.id, overlays: cur.map(overlayView) });
  if (op === 'replace') next = items.map((s) => normOverlay(s, null, video));
  else if (op === 'add') next = [...cur, ...items.map((s) => normOverlay(s, null, video))];
  else if (op === 'update') {
    next = cur.map((o) => {
      const s = items.find((x) => x['id'] === o.id);
      return s ? normOverlay(s, o, video) : o;
    });
    const missing = items.filter((s) => !cur.some((o) => o.id === s['id']));
    if (missing.length) throw new AgentError(`No overlay ${missing.map((s) => String(s['id'])).join(', ')} on ${p.id}.`);
  } else if (op === 'remove') {
    const ids = new Set((Array.isArray(a['ids']) ? a['ids'] : []) as string[]);
    next = cur.filter((o) => !ids.has(o.id));
  } else throw new AgentError('op is list, add, replace, update or remove.');
  st.set(p.id, next);
  return ok({ window: p.id, overlays: next.map(overlayView) });
}

export async function readoutPresets(a: Args) {
  const op = need(str(a, 'op'), 'op');
  if (op === 'list') return ok({ presets: allPresets().map((p) => ({ name: p.name, builtin: !!p.builtIn, lines: p.lines.map((l) => `${l.label}: ${l.candidates.map((c) => c.src).join(' | ') || '(pick a channel)'}`) })) });
  const name = need(str(a, 'name'), 'name');
  if (op === 'delete') {
    const p = allPresets().find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (!p || p.builtIn) throw new AgentError(`No saved readout preset "${name}".`);
    deleteReadoutPreset(p.name);
    return ok({ deleted: p.name });
  }
  const win = panelOf(need(str(a, 'window'), 'window'));
  const st = useOverlays.getState();
  const list = st.byWindow[win.id] ?? [];
  const ovId = str(a, 'overlay');
  if (op === 'save') {
    const o = list.find((x) => x.id === ovId);
    if (!o?.lines?.length) throw new AgentError('Give overlay: a readout with lines.');
    saveReadoutPreset(name, o.lines);
    return ok({ saved: name, lines: o.lines.length });
  }
  if (op !== 'apply') throw new AgentError('op is list, apply, save or delete.');
  const p = allPresets().find((x) => x.name.toLowerCase() === name.toLowerCase());
  if (!p) throw new AgentError(`No readout preset "${name}". Presets: ${allPresets().map((x) => x.name).join(', ')}.`);
  let o = ovId ? list.find((x) => x.id === ovId) : undefined;
  if (ovId && !o) throw new AgentError(`No overlay ${ovId} on ${win.id}.`);
  const isNew = !o;
  if (!o) o = { ...newReadout(), lines: [], ...(win.api.component === 'video' ? { space: 'picture' as const } : {}) };
  if (o.kind !== 'readout') throw new AgentError(`${o.id} is a ${o.kind}, not a readout.`);
  const lines = presetLines(p, o.stream ?? logOf().id);
  const merged = a['mode'] === 'add' ? [...(o.lines ?? []), ...lines] : lines;
  const next: OverlayItem = { ...o, lines: merged, rect: { ...o.rect, h: Math.min(0.95 - o.rect.y, Math.max(o.rect.h, 0.04 * merged.length + 0.03)) } };
  st.set(win.id, isNew ? [...list, next] : list.map((x) => (x.id === next.id ? next : x)));
  const empty = merged.filter((l) => !l.source).map((l) => l.label);
  return ok({ window: win.id, overlay: overlayView(next), ...(empty.length ? { needs_source: empty } : {}) });
}

// ---------------------------------------------------------------- playback & ranges
export async function playback(a: Args) {
  const tl = useTimeline.getState();
  const [d0, d1] = timeDomain();
  if (a['seek'] !== undefined) { tl.setPlaying(false); tl.setT(Math.min(d1, Math.max(d0, timeOf(a['seek'], timeContext())))); }
  const step = a['step'] as { unit?: string; n?: number } | undefined;
  if (step) stepReview(step.unit === 'frame' || step.unit === 'f' ? 'f' : 's', Number(step.n ?? 1));
  const sp = num(a, 'speed');
  if (sp !== undefined) tl.setSpeed(Math.max(0.1, Math.min(8, sp)));
  if (bool(a, 'play') !== undefined) useTimeline.getState().setPlaying(!!a['play']);
  const s = useTimeline.getState();
  return ok({ playhead: rt(s.t), playing: s.playing, speed: s.speed, domain: [rt(d0), rt(d1)] });
}

export async function setSelection(a: Args) {
  const tl = useTimeline.getState();
  if (a['range'] === null) { tl.setRange(null); return ok({ selection: null }); }
  const r = rangeOf(a['range'], timeContext());
  tl.setRange(r);
  return ok({ selection: r.map(rt) });
}

export async function setCrop(a: Args) {
  const tl = useTimeline.getState();
  if (a['range'] === null) { tl.setCrop(null); return ok({ crop: null }); }
  const r = rangeOf(a['range'], timeContext());
  tl.setCrop(r);
  return ok({ crop: useTimeline.getState().crop?.map(rt) });
}

// ---------------------------------------------------------------- render a window
/** Draws windows at master time t through the export path (the playhead moves there meanwhile). */
export async function renderAt<T>(t: number, draw: () => Promise<T>): Promise<T> {
  const tl = useTimeline.getState();
  const saved = { t: tl.t, playing: tl.playing };
  tl.setPlaying(false);
  tl.setT(t);
  await frames(3);
  try { return await draw(); } finally {
    tl.setT(saved.t);
    if (saved.playing) tl.setPlaying(true);
  }
}

export async function renderWindow(a: Args) {
  const p = panelOf(need(str(a, 'window'), 'window'));
  const src = exportSource(p.id);
  if (!src) throw new AgentError(`${p.api.component} windows can't be rendered (only graph, map3d, video, adi).`);
  const t = a['t'] !== undefined ? timeOf(a['t'], timeContext()) : useTimeline.getState().t;
  const W = clampInt(num(a, 'width'), 1280, 64, 3840);
  const asp = src.aspect?.() ?? sourceAspect(p.id) ?? 16 / 9;
  const H = clampInt(num(a, 'height'), Math.round(W / (asp || 16 / 9)), 64, 2160);
  const canvas = new OffscreenCanvas(W & ~1, H & ~1);
  const ctx = canvas.getContext('2d')!;
  await renderAt(t, () => renderComposite(ctx, [{ id: p.id, x: 0, y: 0, w: canvas.width, h: canvas.height, fit: 'fit' }], t, canvas.width, canvas.height));
  const png = await canvas.convertToBlob({ type: 'image/png' });
  const path = str(a, 'path');
  const info: Record<string, unknown> = { window: p.id, t: rt(t), size: `${canvas.width}x${canvas.height}` };
  if (path) info['written'] = { path, bytes: await writeBytes(path, new Uint8Array(await png.arrayBuffer())) };
  if (a['return_image'] === false) return ok(info);
  // A big PNG is a lot of tokens: return a JPEG copy at most 1400 px wide.
  let img = png;
  let mime = 'image/png';
  if (canvas.width > 1400 || png.size > 1.5e6) {
    const k = Math.min(1, 1400 / canvas.width);
    const small = new OffscreenCanvas(Math.round(canvas.width * k), Math.round(canvas.height * k));
    small.getContext('2d')!.drawImage(canvas, 0, 0, small.width, small.height);
    img = await small.convertToBlob({ type: 'image/jpeg', quality: 0.88 });
    mime = 'image/jpeg';
  }
  return withImage(info, { data: await blobToBase64(img), mimeType: mime });
}
