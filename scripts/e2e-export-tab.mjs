// Export tab: a preview of the exported frame with views you drag and resize,
// widgets that ride on the video picture,
// fit / fill, and the track below (trim the export, speed zones).
// Usage: npm run build && node scripts/e2e-export-tab.mjs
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
const outDir = join(tmpdir(), 'huskylog-export-tab'); rmSync(outDir, { recursive: true, force: true }); mkdirSync(outDir, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`); if (!ok) failed++; };
const app = await electron.launch({ args: [root], env: { ...process.env, HUSKYLOG_E2E: '1', HUSKYLOG_DISPLAY: process.env.HUSKYLOG_DISPLAY ?? 'secondary' } });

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
  await main.evaluate(([ids, truth]) => {
    const h = window.__hl;
    for (const name of ['Prop start', 'Wave']) { const ev = h.syncStore.getState().addEvent(name); h.syncStore.getState().setMarker(ids.log, ev, truth.events[name]); h.syncStore.getState().setMarker(ids.vid, ev, truth.localEvents[name]); }
    h.timeline.getState().setT(truth.events.Wave + 1);
  }, [ids, truth]);
  await sleep(800);

  // ---------------------------------------------------------------- the tab
  const tabs = await main.$$eval('button[role=tab]', (bs) => bs.map((b) => b.textContent));
  await main.click('button:has-text("Export video…")');
  await sleep(1500);
  const shown = await main.evaluate(() => !document.querySelector('.export-tab').closest('.pane').hidden);
  check('a 4th tab "Export"; Review\'s "Export video…" opens it', tabs.join(',') === 'Import,Sync,Review,Export' && shown, tabs.join(', '));
  const plan0 = await main.evaluate(() => window.__hl.exportPlan?.getState?.() ?? null);
  void plan0;
  const boxes0 = await main.$$eval('.export-view', (els) => els.map((e) => e.dataset.view));
  const prevStats = async () => main.$eval('.export-tab canvas[aria-label="Export preview"]', (c) => { const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let s = 0; for (let i = 0; i < d.length; i += 4) s += d[i] + d[i + 1] + d[i + 2]; return { w: c.width, h: c.height, mean: s / (d.length / 4) / 3 }; });
  const ps0 = await prevStats();
  check('the preview shows the Review windows laid out as on screen', boxes0.length >= 3 && ['video-0', 'map3d-0', 'graph-0'].every((v) => boxes0.includes(v)) && ps0.w > 200 && ps0.mean > 8, `${boxes0.join(', ')} · ${ps0.w}×${ps0.h}, mean ${ps0.mean.toFixed(0)}`);
  await main.screenshot({ path: join(shots, 'export-tab-start.png') });

  // Just the video and the map: map full frame at the back, video as an inset.
  await main.evaluate(() => window.__hl.export.set({ windows: ['map3d-0', 'video-0'], layout: 'pip', res: '720p', format: 'mp4', fps: 30 }));
  await sleep(500);
  const rectOf = (id) => main.evaluate((id) => window.__hl.export.getOptions().views.find((v) => v.id === id).rect, id);
  const frame = await main.$eval('.export-frame', (e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
  const r0 = await rectOf('video-0');
  // Drag the inset to near the top-left corner: it snaps onto the frame edges.
  const cx = frame.x + (r0.x + r0.w / 2) * frame.w, cy = frame.y + (r0.y + r0.h / 2) * frame.h;
  const tx = frame.x + (r0.w / 2) * frame.w + 4, ty = frame.y + (r0.h / 2) * frame.h + 3;
  await main.mouse.move(cx, cy); await main.mouse.down(); await main.mouse.move(tx, ty, { steps: 10 }); await main.mouse.up();
  await sleep(300);
  const r1 = await rectOf('video-0');
  check('drag a view in the preview; it snaps to the frame edge', Math.abs(r1.x) < 1e-9 && Math.abs(r1.y) < 1e-9 && Math.abs(r1.w - r0.w) < 1e-9, `(${r0.x.toFixed(3)}, ${r0.y.toFixed(3)}) → (${r1.x.toFixed(4)}, ${r1.y.toFixed(4)})`);
  // Resize from the bottom-right handle with Shift: the box keeps its shape.
  const se = await main.$eval('.export-view[data-view="video-0"] .h-se', (e) => { const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
  await main.keyboard.down('Shift');
  await main.mouse.move(se.x, se.y); await main.mouse.down(); await main.mouse.move(se.x + 90, se.y + 20, { steps: 8 }); await main.mouse.up();
  await main.keyboard.up('Shift');
  await sleep(300);
  const r2 = await rectOf('video-0');
  const shape = (r) => (r.w * 1280) / (r.h * 720);
  check('resize with a handle (Shift keeps the shape)', r2.w > r1.w + 0.05 && Math.abs(shape(r2) / shape(r1) - 1) < 0.01, `w ${r1.w.toFixed(3)} → ${r2.w.toFixed(3)}, shape ${shape(r1).toFixed(3)} → ${shape(r2).toFixed(3)}`);

  // Fit vs fill: a wide box shows bars with Fit, none with Fill.
  await main.evaluate(() => { const v = window.__hl.export.getOptions().views; window.__hl.export.set({ views: v.map((x) => (x.id === 'video-0' ? { ...x, rect: { x: 0, y: 0.3, w: 1, h: 0.35 }, fit: 'fit' } : x)) }); });
  const edge = async () => main.evaluate(async () => {
    const h = window.__hl, o = h.export.getOptions(), W = 640, H = 360;
    const c = new OffscreenCanvas(W, H), g = c.getContext('2d', { willReadFrequently: true });
    await h.exporter.renderComposite(g, h.exporter.viewsToPlacements(o.views, W, H), h.timeline.getState().t, W, H);
    const v = o.views.find((x) => x.id === 'video-0').rect;
    const d = g.getImageData(4, Math.round((v.y + v.h / 2) * H) - 10, 20, 20).data; let s = 0;
    for (let i = 0; i < d.length; i += 4) s += d[i] + d[i + 1] + d[i + 2];
    return s / (d.length / 4) / 3;
  });
  const fitEdge = await edge();
  await main.selectOption('select[aria-label="Video fit"]', 'fill');
  await sleep(200);
  const fillEdge = await edge();
  check('Fit shows the whole picture (bars), Fill covers the box', fitEdge < 3 && fillEdge > 15, `left edge of the wide box: fit ${fitEdge.toFixed(1)}, fill ${fillEdge.toFixed(1)}`);
  // Stacking: send the video behind the map.
  await main.click('button[aria-label="Send Video backward"]');
  const order = await main.evaluate(() => window.__hl.export.getOptions().views.map((v) => v.id));
  check('views can be restacked (drawn back to front)', order[0] === 'video-0' && order[1] === 'map3d-0', order.join(' < '));
  await main.click('button[aria-label="Bring Video forward"]');
  await main.evaluate(() => window.__hl.export.set({ windows: ['map3d-0', 'video-0'], layout: 'pip' }));

  // ---------------------------------------------------------------- the track
  const W0 = truth.events.Wave;
  await main.evaluate((r) => window.__hl.export.set({ range: r, zones: [] }), [W0 - 4, W0 + 6]);
  await sleep(200);
  await main.evaluate(([a, b]) => window.__hl.exportTrack.setView([a, b]), [W0 - 6, W0 + 8]);
  await sleep(300);
  const tk = await main.$eval('.export-track-canvas', (e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
  const X = (t) => tk.x + ((t - (W0 - 6)) / 14) * tk.w;
  // Trim: drag the end handle from +6 s to +2 s.
  await main.mouse.move(X(W0 + 6), tk.y + 30); await main.mouse.down(); await main.mouse.move(X(W0 + 2), tk.y + 30, { steps: 8 }); await main.mouse.up();
  await sleep(200);
  const rg = await main.evaluate(() => window.__hl.export.getOptions());
  check('drag the orange end to trim the export', Math.abs(rg.t1 - (W0 + 2)) < 14 / tk.w * 2 && Math.abs(rg.t0 - (W0 - 4)) < 1e-9, `${rg.t0.toFixed(2)} → ${rg.t1.toFixed(2)}`);
  // Make a speed zone: drag across −1 … +1 s, then pick 0.25×.
  await main.mouse.move(X(W0 - 1), tk.y + 40); await main.mouse.down(); await main.mouse.move(X(W0 + 1), tk.y + 40, { steps: 8 }); await main.mouse.up();
  await sleep(200);
  const z0 = await main.evaluate(() => window.__hl.export.getOptions().zones);
  await main.click('button[aria-label="Speed 0.25x"]');
  await sleep(200);
  const o1 = await main.evaluate(() => { const o = window.__hl.export.getOptions(); return { zones: o.zones, audio: o.audio, ft: window.__hl.exporter.frameTimes(o) }; });
  const zl = o1.zones[0] ? o1.zones[0].b - o1.zones[0].a : 0;
  const wantDur = (rg.t1 - rg.t0 - zl) + zl / 0.25;
  const audioOff = await main.isDisabled('select[aria-label="Audio source"]');
  check('drag across the range makes a speed zone; pick 0.25× (slow motion)', z0.length === 1 && Math.abs(z0[0].a - (W0 - 1)) < 0.05 && Math.abs(z0[0].b - (W0 + 1)) < 0.05 && o1.zones[0].speed === 0.25, JSON.stringify(o1.zones));
  check('output length follows the speeds; audio is turned off', Math.abs(o1.ft.duration - wantDur) < 1e-6 && o1.audio === null && audioOff, `${o1.ft.duration.toFixed(3)} s (want ${wantDur.toFixed(3)}), audio ${o1.audio}`);
  await main.screenshot({ path: join(shots, 'export-tab-track.png') });
  // A second zone at 4×, then remove it again.
  await main.mouse.move(X(W0 - 3.5), tk.y + 40); await main.mouse.down(); await main.mouse.move(X(W0 - 2), tk.y + 40, { steps: 6 }); await main.mouse.up();
  await main.click('button[aria-label="Speed 4x"]');
  const z2 = await main.evaluate(() => window.__hl.export.getOptions().zones.map((z) => z.speed));
  await main.click('button[aria-label="Remove zone"]');
  const z3 = await main.evaluate(() => window.__hl.export.getOptions().zones.map((z) => z.speed));
  check('several zones (4× fast forward too); a zone can be removed', z2.join() === '4,0.25' && z3.join() === '0.25', `${z2.join(', ')} → ${z3.join(', ')}`);

  // Exact export with slow motion: range Wave−3 … Wave+1, Wave−1 … Wave+1 at 0.25×.
  await main.evaluate((W0) => window.__hl.export.set({ range: [W0 - 3, W0 + 1], zones: [{ a: W0 - 1, b: W0 + 1, speed: 0.25 }], audio: '' }), W0);
  await sleep(200);
  // Preview playback over the export.
  await main.evaluate((t) => window.__hl.timeline.getState().setT(t), W0 - 3);
  await main.click('button[aria-label="Play preview"]');
  await sleep(1800);
  const tPlay = await main.evaluate(() => window.__hl.timeline.getState().t);
  const rendersPlay = await main.evaluate(() => window.__hl.exportPreview?.renders ?? 0);
  await main.click('button[aria-label="Pause preview"]');
  check('▶ plays the export in the preview (playhead moves through it)', tPlay > W0 - 2.5 && tPlay < W0 + 1 && rendersPlay > 5, `t ${tPlay.toFixed(2)}, ${rendersPlay} preview renders`);

  const out = join(outDir, 'slowmo.mp4');
  await main.evaluate((p) => window.huskylog.e2eSetDialogPaths({ export: p }), out);
  await main.click('.export-tab button:has-text("Export…")');
  await main.waitForFunction(() => !!window.__hl.export.getResult() || !!window.__hl.export.getError(), null, { timeout: 300000 });
  const r = await main.evaluate(() => ({ result: window.__hl.export.getResult(), error: window.__hl.export.getError() }));
  // 2 s normal + 2 s at 0.25× (8 s) = 10 s = 300 frames at 30 fps.
  check('export with a slow-motion zone: 2 s + 8 s = 300 frames', !!r.result && r.result.frames === 300, r.error ?? `${r.result?.frames} frames`);
  if (r.result) {
    const f = await main.evaluate((x) => window.huskylog.e2eRegister(x), out);
    const n = await main.evaluate(() => window.__hl.media.getState().order.length);
    await main.evaluate((file) => window.dispatchEvent(new CustomEvent('hl-e2e-add', { detail: file })), f);
    await main.waitForFunction((n) => { const m = window.__hl.media.getState(); return m.order.length > n && m.videos[m.order[n]].status !== 'loading'; }, n, { timeout: 30000 });
    // The flash at Wave is shown from output 2 s + 1 s / 0.25 = 6 s → frame 180.
    const br = await main.evaluate(async ([n, frames]) => {
      const h = window.__hl, id = h.media.getState().order[n], src = h.mediaSource(id), o = h.export.getOptions();
      const pl = h.exporter.viewsToPlacements(o.views, 1280, 720).find((p) => p.id === 'video-0');
      const out = {};
      for (const i of frames) {
        const bmp = await src.frame(i);
        const c = new OffscreenCanvas(bmp.width, bmp.height), g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(bmp, 0, 0);
        const d = g.getImageData(pl.x + pl.w * 0.3, pl.y + pl.h * 0.3, pl.w * 0.4, pl.h * 0.4).data; let s = 0;
        for (let k = 0; k < d.length; k += 4) s += d[k] + d[k + 1] + d[k + 2];
        out[i] = s / (d.length / 4) / 3;
      }
      return { out, frames: h.media.getState().videos[id].video.frameCount ?? null, dur: h.media.getState().videos[id].video.durationS };
    }, [n, [170, 176, 184, 190]]);
    check('slow motion is in sync: the flash lands on output frame 180 (±4)', br.out[170] < 120 && br.out[176] < 120 && br.out[184] > 200 && br.out[190] > 200, JSON.stringify(Object.fromEntries(Object.entries(br.out).map(([k, v]) => [k, Math.round(v)]))) + ` · ${br.dur?.toFixed(2)} s`);
  }
  // ---------------------------------------------------------------- widgets ride on the picture
  await main.click('button[role=tab]:has-text("Review")');
  await sleep(800);
  const geo = await main.evaluate((vid) => {
    const h = window.__hl, v = h.media.getState().videos[vid].video;
    const stage = document.querySelector('.video-panel .video-stage').getBoundingClientRect();
    const layer = document.querySelector('.overlay-layer[data-window="video-0"] .overlay-frame').getBoundingClientRect();
    const a = v.width / v.height, W = stage.width, H = stage.height;
    const bw = Math.min(W, H * a), bh = bw / a;
    return { stage: { x: stage.x, y: stage.y, w: W, h: H }, layer: { x: layer.x - stage.x, y: layer.y - stage.y, w: layer.width, h: layer.height }, want: { x: (W - bw) / 2, y: (H - bh) / 2, w: bw, h: bh } };
  }, ids.vid);
  const near = (a, b, tol = 1.5) => Math.abs(a - b) <= tol;
  check('Review: the video\'s widget layer covers exactly the picture (not the black bars)', ['x', 'y', 'w', 'h'].every((k) => near(geo.layer[k], geo.want[k])), JSON.stringify({ layer: geo.layer, picture: geo.want }));
  // An older widget placed on the whole window is moved onto the picture without moving on screen.
  const legacy = { x: 0.6, y: 0.1, w: 0.3, h: 0.2 };
  await main.evaluate((r) => window.__hl.overlays.getState().add('video-0', { id: 'legacy', kind: 'readout', rect: r, style: { color: '#ffffff', bg: '#000000', opacity: 0.5, align: 'left' }, lines: [{ label: 'Alt', source: 'POS.RelHomeAlt', format: '%.1f', unit: 'm' }] }), legacy);
  await sleep(500);
  const conv = await main.evaluate(() => window.__hl.overlays.getState().byWindow['video-0'].find((o) => o.id === 'legacy'));
  const screenBefore = { x: legacy.x * geo.stage.w, y: legacy.y * geo.stage.h, w: legacy.w * geo.stage.w, h: legacy.h * geo.stage.h };
  const screenAfter = { x: geo.want.x + conv.rect.x * geo.want.w, y: geo.want.y + conv.rect.y * geo.want.h, w: conv.rect.w * geo.want.w, h: conv.rect.h * geo.want.h };
  check('an older window-placed widget is converted onto the picture, same place on screen', conv.space === 'picture' && ['x', 'y', 'w', 'h'].every((k) => near(screenBefore[k], screenAfter[k], 0.5)), JSON.stringify({ before: screenBefore, after: screenAfter }));
  await main.evaluate(() => window.__hl.overlays.getState().remove('video-0', 'legacy'));

  // Export: a magenta box on the picture's top-left quarter stays on the picture's top-left quarter
  // whatever the view does (fit, fill, a wide box, a tall box).
  await main.evaluate(() => window.__hl.overlays.getState().set('video-0', [{ id: 'mark', kind: 'readout', space: 'picture', rect: { x: 0, y: 0, w: 0.5, h: 0.5 }, style: { color: '#ff00ff', bg: '#ff00ff', opacity: 1, align: 'left' }, lines: [] }]));
  await main.click('button[role=tab]:has-text("Export")');
  await sleep(500);
  const track = await main.evaluate(async () => {
    const h = window.__hl, W = 640, H = 360, out = [];
    const cases = [
      { rect: { x: 0, y: 0, w: 1, h: 1 }, fit: 'fit' },
      { rect: { x: 0, y: 0.25, w: 1, h: 0.4 }, fit: 'fill' },       // wide box, cropped top and bottom
      { rect: { x: 0.55, y: 0.05, w: 0.3, h: 0.9 }, fit: 'fit' },   // tall box, bars above and below
      { rect: { x: 0.1, y: 0.1, w: 0.5, h: 0.6 }, fit: 'fill' },
    ];
    const a = h.export.getOptions() ? null : null; void a;
    const src = h.exporter;
    const vid = h.media.getState().videos[h.media.getState().order[0]].video, pa = vid.width / vid.height;
    for (const c of cases) {
      const views = [{ id: 'video-0', ...c }];
      const pl = src.viewsToPlacements(views, W, H)[0];
      const cv = new OffscreenCanvas(W, H), g = cv.getContext('2d', { willReadFrequently: true });
      await src.renderComposite(g, [pl], h.timeline.getState().t, W, H);
      const box = src.pictureBox(pa, pl.w, pl.h, c.fit);
      // Expected magenta: the picture box's top-left quarter, clipped to the view.
      const ex0 = Math.max(pl.x, pl.x + box.x), ey0 = Math.max(pl.y, pl.y + box.y);
      const ex1 = Math.min(pl.x + pl.w, pl.x + box.x + box.w / 2), ey1 = Math.min(pl.y + pl.h, pl.y + box.y + box.h / 2);
      const d = g.getImageData(0, 0, W, H).data;
      let inside = 0, inN = 0, outside = 0;
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4, m = d[i] > 200 && d[i + 1] < 60 && d[i + 2] > 200;
        const inBox = x >= ex0 + 2 && x < ex1 - 2 && y >= ey0 + 2 && y < ey1 - 2;
        const nearEdge = x >= ex0 - 2 && x < ex1 + 2 && y >= ey0 - 2 && y < ey1 + 2;
        if (inBox) { inN++; if (m) inside++; } else if (!nearEdge && m) outside++;
      }
      out.push({ fit: c.fit, inside: +(inside / Math.max(1, inN)).toFixed(3), outside });
    }
    return out;
  });
  check('export: widgets move and scale with the picture (fit, fill, wide and tall boxes)', track.every((r) => r.inside > 0.97 && r.outside < 40), JSON.stringify(track));
  await main.evaluate(() => window.__hl.overlays.getState().set('video-0', []));

  const ws = await main.evaluate(() => window.__hl.workspace.captureWorkspace().export);
  check('the export plan is saved with the workspace', ws && ws.views?.length === 2 && ws.zones?.length === 1 && ws.range?.[0] === W0 - 3, JSON.stringify({ views: ws?.views?.map((v) => v.id), zones: ws?.zones, range: ws?.range }));
  await main.click('.export-tab button[aria-label="Back to Review"]');
  await sleep(300);
  check('"Done" goes back to Review', await main.evaluate(() => !document.querySelector('.review').closest('.pane').hidden));
} finally { await app.close(); }
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
