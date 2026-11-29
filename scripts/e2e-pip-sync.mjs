// Picture-in-picture widgets, rolling-window graph, and the Sync rework
// (drag clips onto one timeline, align points snap them, one trim for all).
// Usage: npm run build && node scripts/e2e-pip-sync.mjs
import { _electron as electron } from 'playwright-core';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const root = resolve(import.meta.dirname, '..');
const logPath = process.env.HUSKYLOG_REF_LOG ?? join(root, 'test-data', 'logs', 'reference.bin');
const vidPath = join(root, 'test-data', 'generated', 'ground_cam_sync.mp4');
if (!existsSync(logPath) || !existsSync(vidPath)) { console.error('need reference log and generated clip'); process.exit(2); }
const truth = JSON.parse(readFileSync(vidPath.replace('.mp4', '.truth.json'), 'utf8'));
const shots = join(root, '.e2e', 'shots'); mkdirSync(shots, { recursive: true });
const outDir = join(tmpdir(), 'huskylog-pip'); rmSync(outDir, { recursive: true, force: true }); mkdirSync(outDir, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`); if (!ok) failed++; };
const app = await electron.launch({ args: [root], env: { ...process.env, HUSKYLOG_E2E: '1', HUSKYLOG_DISPLAY: process.env.HUSKYLOG_DISPLAY ?? 'offscreen' } });

/** Colour make-up of a canvas region (x, y, w, h in canvas pixels): blue-sky / brown-ground / bright-colour shares, mean, spread. */
const STATS = `(g, x, y, w, h) => {
  const d = g.getImageData(Math.round(x), Math.round(y), Math.max(1, Math.round(w)), Math.max(1, Math.round(h))).data;
  let n = 0, blue = 0, brown = 0, vivid = 0, sum = 0, sq = 0;
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i], gg = d[i + 1], b = d[i + 2], l = (r + gg + b) / 3;
    n++; sum += l; sq += l * l;
    if (b > r + 30 && b > 70) blue++;
    if (r > b + 25 && r > 60 && gg < r) brown++;
    if (Math.max(r, gg, b) - Math.min(r, gg, b) > 90) vivid++;
  }
  const mean = sum / n;
  return { blue: blue / n, brown: brown / n, vivid: vivid / n, mean, sd: Math.sqrt(Math.max(0, sq / n - mean * mean)) };
}`;

try {
  const main = await app.firstWindow();
  main.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 300)));
  await main.waitForFunction(() => !!window.__hl?.dock);
  for (const p of [logPath, vidPath]) {
    const f = await main.evaluate((x) => window.huskylog.e2eRegister(x), p);
    await main.evaluate((file) => window.dispatchEvent(new CustomEvent('hl-e2e-add', { detail: file })), f);
  }
  await main.waitForFunction(() => { const l = window.__hl.logs.getState(), m = window.__hl.media.getState(); return l.order.length && l.logs[l.order[0]].status === 'ready' && m.order.length && m.videos[m.order[0]].status === 'ready'; }, null, { timeout: 60000 });
  const ids = await main.evaluate(() => ({ log: window.__hl.logs.getState().order[0], vid: window.__hl.media.getState().order[0] }));
  const sol = () => main.evaluate((id) => window.__hl.syncStore.getState().solution.streams[id], ids.vid);

  // ================================================================ Sync: one timeline
  await main.click('button[role=tab]:has-text("Sync")');
  await main.waitForSelector('.lane >> nth=1');
  await sleep(800);
  check('no Local / Aligned switch: every lane is on one timeline', !(await main.$('.seg button:has-text("Aligned")')) && !(await main.$('.seg button:has-text("Local")')));
  const vStatus0 = await main.textContent('.lane:nth-child(2) .lane-status');
  const offWipers0 = (await main.$$('.trim-wiper.off')).length;
  await main.evaluate((vid) => { window.__hl.sync.setSelected(vid); window.__hl.sync.setCursor(vid, 30); }, ids.vid);
  await sleep(200);
  const trimBtnOff = await main.isDisabled('.sync-tools button[aria-label="Trim start here"]');
  check('a new clip starts "not lined up"; the trim wipers and buttons are greyed out', /Not lined up/.test(vStatus0) && offWipers0 === 2 && trimBtnOff, `"${vStatus0}", ${offWipers0} grey wipers, trim button disabled: ${trimBtnOff}`);

  // Drag the video clip's bar to the right.
  const barAt = async (laneIdx, frac) => main.evaluate(([laneIdx, frac, vid]) => {
    const c = document.querySelectorAll('.lane .lane-canvas')[laneIdx]; const r = c.getBoundingClientRect();
    const s = window.__hl.sync, v = s.getView(), d = s.disp(vid), vi = window.__hl.media.getState().videos[vid].video;
    const m0 = d.a * vi.startS + d.b, m1 = d.a * vi.endS + d.b;
    const xa = Math.max(r.left + 4, r.left + ((m0 - v[0]) / (v[1] - v[0])) * r.width), xb = Math.min(r.right - 4, r.left + ((m1 - v[0]) / (v[1] - v[0])) * r.width);
    return { x: xa + (xb - xa) * frac, y: r.top + 8, w: r.width, span: v[1] - v[0], b: d.b };
  }, [laneIdx, frac, ids.vid]);
  const drag = async (from, dx, steps = 8) => { await main.mouse.move(from.x, from.y); await main.mouse.down(); await main.mouse.move(from.x + dx, from.y, { steps }); await main.mouse.up(); await sleep(250); };
  const bar0 = await barAt(1, 0.3);
  await drag(bar0, 120);
  const s1 = await sol();
  const want1 = bar0.b + (120 / bar0.w) * bar0.span;
  check('dragging a clip\'s bar slides it along the timeline (placed by hand)', s1.status === 'synced' && s1.manual && Math.abs(s1.b - want1) < bar0.span * 0.004, `b ${bar0.b.toFixed(2)} → ${s1.b.toFixed(2)} (want ≈ ${want1.toFixed(2)})`);
  const offset1 = await main.evaluate((id) => window.__hl.syncStore.getState().options[id]?.offset, ids.vid);
  if (!(await main.isDisabled('.sync-bar button:has-text("Fit")'))) await main.click('.sync-bar button:has-text("Fit")');
  await sleep(300);
  const vStatus1 = await main.textContent('.lane:nth-child(2) .lane-status');
  const onWipers = (await main.$$('.trim-wiper:not(.off)')).length;
  check('once every clip is lined up, the trim wipers wake up', /Placed by hand/.test(vStatus1) && onWipers === 2 && offset1 !== undefined, `"${vStatus1}", ${onWipers} live wipers`);
  await main.screenshot({ path: join(shots, 'pip-sync-dragged.png') });

  // An align point on both lanes snaps the clip into place.
  await main.fill('input[aria-label="New event name"]', 'Wave');
  await main.click('.sync-bar button:has-text("Add")');
  await sleep(200);
  await main.evaluate(([log, t]) => { window.__hl.sync.setSelected(log); window.__hl.sync.setCursor(log, t); }, [ids.log, truth.events.Wave]);
  await sleep(200);
  await main.evaluate(() => window.__hl.sync.place());
  await sleep(200);
  await main.evaluate(([vid, t]) => { window.__hl.sync.setSelected(vid); window.__hl.sync.setCursor(vid, t); }, [ids.vid, truth.localEvents.Wave]);
  await sleep(200);
  await main.evaluate(() => window.__hl.sync.place());
  await sleep(300);
  const s2 = await sol();
  const want2 = truth.events.Wave - truth.localEvents.Wave;
  check('adding the align point snaps the clip into place', s2.status === 'synced' && !s2.manual && Math.abs(s2.b - want2) < 1e-6, `b ${s1.b.toFixed(3)} → ${s2.b.toFixed(3)} (align point says ${want2.toFixed(3)})`);
  const bar2 = await barAt(1, 0.5);
  await drag(bar2, -150);
  const s3 = await sol();
  const lockTitle = await main.evaluate(() => document.querySelectorAll('.lane .lane-canvas')[1].title);
  check('a clip lined up by align points is locked (dragging does nothing)', Math.abs(s3.b - s2.b) < 1e-9, `b ${s3.b.toFixed(3)} · "${lockTitle}"`);

  // Wipers: one drag trims every clip.
  if (!(await main.isDisabled('.sync-bar button:has-text("Fit")'))) await main.click('.sync-bar button:has-text("Fit")');
  await sleep(300);
  const wiper = async (edge) => { const b = await main.$eval(`.trim-wiper[data-edge="${edge}"]`, (el) => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + 12 }; }); return b; };
  const geo = await main.evaluate(() => { const b = document.querySelector('.trim-body').getBoundingClientRect(); const v = window.__hl.sync.getView(); return { w: b.width, span: v[1] - v[0] }; });
  const full = await main.evaluate(([log, vid]) => {
    const h = window.__hl, st = h.syncStore.getState().solution.streams, l = h.logs.getState().logs[log].summary.timeRange, v = h.media.getState().videos[vid].video;
    return [Math.min(l[0], st[vid].a * v.startS + st[vid].b), Math.max(l[1], st[vid].a * v.endS + st[vid].b)];
  }, [ids.log, ids.vid]);
  await drag(await wiper(0), 90);
  await drag(await wiper(1), -70);
  const tr = await main.evaluate(() => window.__hl.syncStore.getState().trim);
  const w0 = full[0] + (90 / geo.w) * geo.span, w1 = full[1] - (70 / geo.w) * geo.span;
  check('dragging the wipers sets one trim for every clip', tr && Math.abs(tr[0] - w0) < geo.span * 0.004 && Math.abs(tr[1] - w1) < geo.span * 0.004, `${tr?.map((x) => x.toFixed(2)).join(' → ')} (want ≈ ${w0.toFixed(2)} → ${w1.toFixed(2)})`);
  const lanesShaded = await main.evaluate(() => [...document.querySelectorAll('.lane .lane-canvas')].length);
  const local = await main.evaluate((vid) => window.__hl.trimOf ? null : null, ids.vid);
  void local; void lanesShaded;
  await main.screenshot({ path: join(shots, 'pip-sync-trim.png') });
  await main.click('button[role=tab]:has-text("Review")');
  await sleep(400);
  const dom = await main.evaluate(() => window.__hl.timeDomain());
  check('Review spans only the trimmed part', Math.abs(dom[0] - tr[0]) < 0.01 && Math.abs(dom[1] - tr[1]) < 0.01, dom.map((x) => x.toFixed(2)).join(' → '));
  const ws = await main.evaluate(() => window.__hl.workspace.captureWorkspace().sync);
  check('the trim and the hand placement are saved in the workspace', ws.trim && ws.trim[0] === tr[0] && ws.options[ids.vid]?.offset !== undefined, JSON.stringify({ trim: ws.trim, offset: ws.options[ids.vid]?.offset }));
  await main.evaluate(() => window.__hl.syncStore.getState().setTrim(null));

  // ================================================================ rolling-window graph
  await main.evaluate(() => { const g = window.__hl['graph:graph-0']; g.setCfg({ ...g.getCfg(), series: [{ id: 'ATT.Roll', color: '#ff5c8a', axis: 'auto', visible: true }], follow: { before: 10, after: 10 } }); });
  await main.evaluate(() => window.__hl.timeline.getState().setT(400));
  await sleep(600);
  const x1 = await main.evaluate(() => window.__hl['graph:graph-0'].xScale());
  await main.evaluate(() => window.__hl.timeline.getState().setT(450));
  await sleep(300);
  const x2 = await main.evaluate(() => window.__hl['graph:graph-0'].xScale());
  check('rolling graph: shows 10 s before and after the playhead, and follows it', Math.abs(x1[0] - 390) < 1e-6 && Math.abs(x1[1] - 410) < 1e-6 && Math.abs(x2[0] - 440) < 1e-6 && Math.abs(x2[1] - 460) < 1e-6, `${x1.join('–')} then ${x2.join('–')}`);
  await main.selectOption('select[aria-label="Graph window"]', '5');
  await sleep(300);
  const x3 = await main.evaluate(() => window.__hl['graph:graph-0'].xScale());
  await main.selectOption('select[aria-label="Graph window"]', 'custom');
  await sleep(200);
  await main.fill('input[aria-label="Seconds before the playhead"]', '3');
  await sleep(300);
  const x4 = await main.evaluate(() => window.__hl['graph:graph-0'].xScale());
  const f4 = await main.evaluate(() => window.__hl['graph:graph-0'].getCfg().follow);
  check('window menu: ± 5 s, then custom 3 s past / 5 s future', Math.abs(x3[0] - 445) < 1e-6 && Math.abs(x3[1] - 455) < 1e-6 && f4.before === 3 && f4.after === 5 && Math.abs(x4[0] - 447) < 1e-6 && Math.abs(x4[1] - 455) < 1e-6, `${x3.join('–')}, ${x4.join('–')}`);
  await main.selectOption('select[aria-label="Graph window"]', '10');
  await main.evaluate(() => window.__hl.timeline.getState().setT(400));
  await sleep(300);

  // ================================================================ picture-in-picture
  await main.evaluate(() => window.__hl.overlays.getState().setEditing('video-0'));
  await sleep(300);
  const addPip = async (source, at) => {
    await main.click('.overlay-layer[data-window="video-0"] button:has-text("＋ Widget")');
    await sleep(200);
    await main.selectOption('.overlay-editor select[aria-label="Widget type"]', 'pip');
    await sleep(200);
    const opts = await main.$$eval('.overlay-editor select[aria-label="Picture-in-picture window"] option', (os) => os.map((o) => o.value));
    await main.selectOption('.overlay-editor select[aria-label="Picture-in-picture window"]', source);
    await sleep(200);
    const it = await main.evaluate(([at]) => {
      const s = window.__hl.overlays.getState(); const it = s.byWindow['video-0'].find((o) => o.id === s.selected);
      s.patch('video-0', it.id, { rect: { ...it.rect, x: at[0], y: at[1] } });
      return window.__hl.overlays.getState().byWindow['video-0'].find((o) => o.id === it.id);
    }, [at]);
    return { it, opts };
  };
  const g = await addPip('graph-0', [0.6, 0.03]);
  check('the widget menu offers picture-in-picture, listing the other windows', g.it.kind === 'pip' && ['graph-0', 'map3d-0', 'adi-0'].every((w) => g.opts.includes(w)) && !g.opts.includes('video-0'), g.opts.filter(Boolean).join(', '));
  const shape = await main.evaluate((it) => {
    const host = document.querySelector('.overlay-layer[data-window="video-0"]'), src = document.querySelector('.graph .plot-wrap');
    return { box: (it.rect.w * host.clientWidth) / (it.rect.h * host.clientHeight), src: src.clientWidth / src.clientHeight };
  }, g.it);
  check('picking a window fits the widget to that window\'s shape', Math.abs(shape.box / shape.src - 1) < 0.03, `widget ${shape.box.toFixed(3)} vs window ${shape.src.toFixed(3)}`);
  const a = await addPip('adi-0', [0.03, 0.55]);   // a hidden tab (behind the video)
  const m = await addPip('map3d-0', [0.6, 0.55]);  // shown elsewhere
  await main.evaluate(() => window.__hl.overlays.getState().setEditing(null));
  await sleep(2500);
  const live = await main.evaluate(([items, STATS]) => {
    const stats = eval(STATS);
    const c = document.querySelector('.overlay-layer[data-window="video-0"] canvas');
    const x = document.createElement('canvas'); x.width = c.width; x.height = c.height;
    const gg = x.getContext('2d', { willReadFrequently: true }); gg.drawImage(c, 0, 0);
    const reg = (it) => stats(gg, (it.rect.x + it.rect.w * 0.1) * c.width, (it.rect.y + it.rect.h * 0.1) * c.height, it.rect.w * 0.8 * c.width, it.rect.h * 0.8 * c.height);
    return items.map(reg);
  }, [[g.it, a.it, m.it].map((it) => ({ rect: it.rect })), STATS]);
  check('live: the graph shows inside the video (its line drawn)', live[0].vivid > 0.002 && live[0].mean < 80, JSON.stringify(live[0]));
  check('live: a hidden window (horizon tab) still renders inside it', live[1].blue > 0.2, JSON.stringify(live[1]));
  check('live: the 3D map shows inside it', live[2].sd > 3, JSON.stringify(live[2]));
  await main.screenshot({ path: join(shots, 'pip-live.png') });

  // Export composite of the video window alone: the insets at the exact frame time.
  const comp = async (t) => main.evaluate(async ([t, items, STATS]) => {
    const stats = eval(STATS);
    const h = window.__hl, W = 1280, H = 720;
    const pl = h.exporter.computeLayout({ windows: ['video-0'], layout: 'grid' }, W, H);
    const c = new OffscreenCanvas(W, H), gg = c.getContext('2d', { willReadFrequently: true });
    h.timeline.getState().setT(t);
    await h.exporter.renderComposite(gg, pl, t, W, H);
    const p = pl[0];
    return { n: pl.length, regions: items.map((it) => stats(gg, p.x + (it.rect.x + it.rect.w * 0.1) * p.w, p.y + (it.rect.y + it.rect.h * 0.1) * p.h, it.rect.w * 0.8 * p.w, it.rect.h * 0.8 * p.h)) };
  }, [t, [g.it, a.it, m.it].map((it) => ({ rect: it.rect })), STATS]);
  const e1 = await comp(400), e2 = await comp(404);
  check('export: one window carries all three insets (graph, horizon, map)', e1.n === 1 && e1.regions[0].vivid > 0.002 && e1.regions[1].blue > 0.2 && e1.regions[2].sd > 3, JSON.stringify(e1.regions.map((r) => ({ vivid: +r.vivid.toFixed(3), blue: +r.blue.toFixed(2), brown: +r.brown.toFixed(2), sd: +r.sd.toFixed(1) }))));
  check('export: the rolling graph inset moves with the frame time', Math.abs(e1.regions[0].mean - e2.regions[0].mean) > 0.05 || Math.abs(e1.regions[0].vivid - e2.regions[0].vivid) > 0.0005, `${e1.regions[0].mean.toFixed(2)}/${e1.regions[0].vivid.toFixed(4)} vs ${e2.regions[0].mean.toFixed(2)}/${e2.regions[0].vivid.toFixed(4)}`);

  // A real MP4 export of just the video window.
  const out = join(outDir, 'pip.mp4');
  await main.click('button:has-text("Export video…")');
  await main.waitForSelector('.modal.export');
  await main.evaluate((p) => window.__hl.export.set(p), { windows: ['video-0'], layout: 'grid', format: 'mp4', res: '720p', fps: 30, range: [400, 401.5] });
  await sleep(300);
  await main.evaluate((p) => window.huskylog.e2eSetDialogPaths({ export: p }), out);
  await main.click('.modal.export button:has-text("Export…")');
  await main.waitForFunction(() => !!window.__hl.export.getResult() || !!window.__hl.export.getError(), null, { timeout: 300000 });
  const r = await main.evaluate(() => ({ result: window.__hl.export.getResult(), error: window.__hl.export.getError() }));
  await main.click('.modal.export button:has-text("Done"), .modal.export button:has-text("Close")');
  check('MP4 export of one window with insets completes', !!r.result && !r.error && r.result.frames === 45, r.error ?? `${r.result?.frames} frames, ${(r.result?.bytes / 1e6).toFixed(2)} MB`);
  if (r.result) {
    const f = await main.evaluate((x) => window.huskylog.e2eRegister(x), out);
    const before = await main.evaluate(() => window.__hl.media.getState().order.length);
    await main.evaluate((file) => window.dispatchEvent(new CustomEvent('hl-e2e-add', { detail: file })), f);
    await main.waitForFunction((n) => { const mm = window.__hl.media.getState(); return mm.order.length > n && mm.videos[mm.order[n]].status !== 'loading'; }, before, { timeout: 30000 });
    const ex = await main.evaluate(async ([n, items, STATS]) => {
      const stats = eval(STATS);
      const h = window.__hl, id = h.media.getState().order[n], src = h.mediaSource(id);
      const bmp = await src.frame(20);
      const W = bmp.width, H = bmp.height;
      const c = new OffscreenCanvas(W, H), gg = c.getContext('2d', { willReadFrequently: true }); gg.drawImage(bmp, 0, 0);
      const pl = h.exporter.computeLayout({ windows: ['video-0'], layout: 'grid' }, W, H)[0];
      const it = items[1];
      return stats(gg, pl.x + (it.rect.x + it.rect.w * 0.1) * pl.w, pl.y + (it.rect.y + it.rect.h * 0.1) * pl.h, it.rect.w * 0.8 * pl.w, it.rect.h * 0.8 * pl.h);
    }, [before, [g.it, a.it, m.it].map((it) => ({ rect: it.rect })), STATS]);
    check('the exported file shows the horizon inset', ex.blue > 0.2, JSON.stringify(ex));
  }
} finally { await app.close(); }
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
