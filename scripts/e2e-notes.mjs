// Flight summary (markdown) and timeline markers: adding and naming markers, the
// marker widget, the summary dialog / window / Pack & Go field, and both
// surviving a workspace and a pack.
// Usage: npm run build && node scripts/e2e-notes.mjs
import { _electron as electron } from 'playwright-core';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const shots = join(root, '.e2e');
mkdirSync(shots, { recursive: true });
const refLog = process.env.HUSKYLOG_REF_LOG ?? join(root, 'test-data', 'logs', 'reference.bin');
if (!existsSync(refLog)) { console.error('need the reference log'); process.exit(2); }
const work = mkdtempSync(join(tmpdir(), 'hl-notes-'));
const log = join(work, 'flight.bin'), hlws = join(work, 'session.hlws'), pack = join(work, 'session.hlpack');
copyFileSync(refLog, log);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`); if (!ok) failed++; };
const exe = process.env.HUSKYLOG_EXE;
const app = await electron.launch({
  ...(exe ? { executablePath: exe, args: [] } : { args: [root] }),
  env: { ...process.env, HUSKYLOG_E2E: '1', HUSKYLOG_DISPLAY: process.env.HUSKYLOG_DISPLAY ?? 'secondary' },
});

const SUMMARY = '## Flight 3\n\n**Result:** stable.\n\n- [x] Takeoff\n- [ ] Autoland\n\n| Item | Value |\n|---|---|\n| Wind | 5 m/s |\n\n<img src=x onerror="window.pwned=1"> [site](https://example.com) [bad](javascript:window.pwned=1)';

try {
  const main = await app.firstWindow();
  const errors = [];
  main.on('pageerror', (e) => { errors.push(String(e)); console.log('  [pageerror]', String(e).slice(0, 300)); });
  await main.setViewportSize?.({ width: 1400, height: 900 }).catch(() => undefined);
  const ready = () => main.waitForFunction(() => !!window.__hl?.dock && !!window.__hl?.notes);
  const settled = () => main.waitForFunction(() => {
    const l = window.__hl.logs.getState();
    return !Object.values(l.logs).some((x) => x.status === 'loading') && window.__hl.workspace.useSession.getState().savedKey !== null;
  }, null, { timeout: 60000 });
  const notes = () => main.evaluate(() => { const s = window.__hl.notes.getState(); return { summary: s.summary, marks: s.marks.map((m) => ({ name: m.name, t: m.t })) }; });
  const dirty = () => main.evaluate(() => window.__hl.workspace.useSession.getState().dirty);
  const seek = (t) => main.evaluate((x) => window.__hl.timeline.getState().setT(x), t);
  const widget = () => main.evaluate(() => window.__hl['overlay:graph-0']?.lines?.[0] ?? null);
  const menu = async (item) => { await main.click('.menu-btn:has-text("File")'); await main.click(`.menu-item:has-text("${item}")`); };
  await ready();
  const f = await main.evaluate((x) => window.huskylog.e2eRegister(x), log);
  await main.evaluate((file) => window.dispatchEvent(new CustomEvent('hl-e2e-add', { detail: file })), f);
  await main.waitForFunction(() => Object.values(window.__hl.logs.getState().logs).some((l) => l.status === 'ready'), null, { timeout: 60000 });
  await settled();
  await sleep(500);

  // ---- markers ----
  const t0 = await main.evaluate(() => window.__hl.timeDomain()[0]);
  await seek(t0 + 100);
  await main.click('.timeline button:has-text("＋ Marker")');
  await main.keyboard.type('Rotation');          // the new name is selected
  await main.keyboard.press('Enter');
  await seek(t0 + 200);
  await main.evaluate(() => document.activeElement?.blur());
  await main.keyboard.press('m');
  await main.keyboard.type('Gust <hit>');
  await main.keyboard.press('Enter');
  let n = await notes();
  check('button and M key add named markers at the playhead', n.marks.length === 2 && n.marks[0].name === 'Rotation' && n.marks[1].name === 'Gust <hit>' && Math.abs(n.marks[0].t - t0 - 100) < 1e-6, JSON.stringify(n.marks));
  check('adding a marker marks the session dirty', await main.waitForFunction(() => window.__hl.workspace.useSession.getState().dirty).then(() => true));
  check('flags show on the timeline', await main.locator('.mark-flag').count() === 2);
  await main.click('.mark-flag >> nth=0');
  check('clicking a flag jumps to the marker', Math.abs(await main.evaluate(() => window.__hl.timeline.getState().t) - t0 - 100) < 1e-6);
  await main.click('.marks-wrap button[aria-label="Markers"]');
  await seek(t0 + 105);
  await main.locator('.mark-row').nth(0).locator('button[aria-label="Move to playhead"]').click();
  n = await notes();
  check('a marker can be moved to the playhead', Math.abs(n.marks[0].t - t0 - 105) < 1e-6);
  await main.screenshot({ path: join(shots, 'notes-markers.png') });
  await main.keyboard.press('Escape');
  await main.locator('.marks-wrap button[aria-label="Markers"]').click().catch(() => undefined);
  if (await main.locator('.marks-pop').count()) await main.click('.marks-wrap button[aria-label="Markers"]');

  // ---- marker widget ----
  await main.evaluate(() => window.__hl.overlays.getState().setEditing('graph-0'));
  await main.click('.overlay-toolbar button:has-text("Widget")');
  await main.selectOption('.overlay-editor select[aria-label="Widget type"]', 'marker');
  await main.fill('.overlay-editor input[aria-label="Seconds around a marker"]', '8');
  await main.screenshot({ path: join(shots, 'notes-widget-edit.png') });
  await main.click('.overlay-toolbar button:has-text("Done")');
  await seek(t0 + 112.9);
  const near = await widget();
  await seek(t0 + 113.2);
  const far = await widget();
  await seek(t0 + 193);
  const before = await widget();
  check('widget shows name and time within X seconds, before and after', near?.[0] === 'Rotation' && /^\d+:\d\d\.\d{3}$/.test(near?.[1] ?? '') && before?.[0] === 'Gust <hit>', `${near} / ${before}`);
  check('widget is blank farther than X seconds away', Array.isArray(far) && far.length === 0, JSON.stringify(far));
  const painted = () => main.evaluate(() => {
    const c = document.querySelector('.overlay-layer[data-window="graph-0"] canvas');
    return c.getContext('2d').getImageData(0, 0, c.width, c.height).data.some((v, i) => i % 4 === 3 && v > 0);
  });
  const paintedNear = await painted();
  await main.screenshot({ path: join(shots, 'notes-widget.png') });
  await seek(t0 + 150);
  check('the widget draws nothing at all when blank', paintedNear && !(await painted()));

  // ---- summary dialog and window ----
  await main.click('.summary-btn');
  await main.fill('.modal.summary textarea', SUMMARY);
  await main.click('.modal.summary button:has-text("Preview")');
  const view = await main.evaluate(() => {
    const m = document.querySelector('.modal.summary .markdown');
    return {
      h2: m.querySelector('h2')?.textContent, strong: m.querySelector('strong')?.textContent, boxes: m.querySelectorAll('input[type=checkbox]').length,
      cells: [...m.querySelectorAll('td')].map((c) => c.textContent), imgs: m.querySelectorAll('img').length,
      links: [...m.querySelectorAll('a')].map((a) => a.getAttribute('href')), pwned: window.pwned ?? null,
    };
  });
  check('summary renders markdown', view.h2 === 'Flight 3' && view.strong === 'Result:' && view.boxes === 2 && view.cells.join() === 'Wind,5 m/s', JSON.stringify(view));
  check('summary never runs HTML or script links', view.imgs === 0 && view.pwned === null && view.links.join() === 'https://example.com');
  await main.screenshot({ path: join(shots, 'notes-summary.png') });
  await main.click('.modal.summary button:has-text("Close")');
  await main.click('.review-toolbar button:has-text("Summary")');
  await main.waitForSelector('.summary-panel .markdown h2');
  check('summary window shows the same text', (await main.textContent('.summary-panel .markdown h2')) === 'Flight 3');

  // ---- workspace round trip ----
  await main.evaluate((p) => window.huskylog.e2eSetDialogPaths({ save: p }), hlws);
  await menu('Save As…');
  await main.waitForFunction(() => !window.__hl.workspace.useSession.getState().dirty, null, { timeout: 15000 });
  const ws = JSON.parse(readFileSync(hlws, 'utf8'));
  check('the .hlws holds the summary and markers', ws.summary === SUMMARY && ws.marks?.length === 2);
  const saved = await notes();
  const reopen = async (path) => {
    await main.evaluate(() => { window.__old = true; });
    await main.evaluate((p) => window.huskylog.e2eSetDialogPaths({ open: p }), path);
    await menu('Open…');
    await main.waitForFunction(() => !window.__old && !!window.__hl?.workspace?.useSession.getState().path, null, { timeout: 60000 });
    await settled();
    await sleep(800);
  };
  await menu('New');
  await main.waitForFunction(() => window.__hl?.notes && !window.__hl.notes.getState().summary, null, { timeout: 30000 });
  await ready();
  check('a new session starts without them', (await notes()).marks.length === 0);
  await reopen(hlws);
  check('reopening the workspace restores them (and is not dirty)', JSON.stringify(await notes()) === JSON.stringify(saved) && !(await dirty()));
  check('the summary window comes back rendered', await main.locator('.summary-panel .markdown h2').count() === 1);
  // The Summary window was added as a tab over the graph: bring the graph forward to draw it.
  await main.evaluate(() => window.__hl.dock.getPanel('graph-0').api.setActive());
  await seek(t0 + 106);
  await sleep(500);
  check('the restored widget works', (await widget())?.[0] === 'Rotation');

  // ---- Pack & Go ----
  await menu('Pack & Go…');
  await main.waitForSelector('.modal.pack .pack-summary .markdown');
  await main.click('.pack-summary button:has-text("Edit")');
  await main.fill('.pack-summary textarea', `${SUMMARY}\n\nPacked for the team.`);
  await main.waitForFunction(() => !!window.__hl.pack.getEstimate(), null, { timeout: 20000 });
  await main.screenshot({ path: join(shots, 'notes-pack.png') });
  await main.evaluate((p) => window.huskylog.e2eSetDialogPaths({ pack: p }), pack);
  await main.click('.modal.pack button:has-text("Pack…")');
  await main.waitForFunction(() => !!window.__hl.pack.getResult() || !!window.__hl.pack.getError(), null, { timeout: 120000 });
  await main.click('.modal.pack button:has-text("Done")');
  await main.evaluate(() => window.__hl.notes.getState().setSummary(''));
  await main.evaluate((p) => window.huskylog.e2eSetDialogPaths({ save: p }), hlws);
  await menu('Save');
  await main.waitForFunction(() => !window.__hl.workspace.useSession.getState().dirty, null, { timeout: 15000 });
  await reopen(pack);
  let p = await notes();
  check('the pack carries the summary typed in Pack & Go, and the markers', p.summary.endsWith('Packed for the team.') && p.marks.length === 2);
  await main.evaluate(() => window.__hl.notes.getState().setSummary('# Edited in the pack'));
  await main.waitForFunction(() => window.__hl.workspace.useSession.getState().dirty);
  await menu('Save');
  await main.waitForFunction(() => !window.__hl.workspace.useSession.getState().dirty, null, { timeout: 15000 });
  await reopen(pack);
  p = await notes();
  check('saving back into the pack keeps them', p.summary === '# Edited in the pack' && p.marks.length === 2, p.summary);
  check('no page errors', errors.length === 0, errors[0] ?? '');
} catch (e) {
  console.error(e);
  failed++;
} finally {
  await app.evaluate(({ app: a }) => a.exit(0)).catch(() => undefined);
  rmSync(work, { recursive: true, force: true });
}
console.log(failed ? `${failed} FAILED` : 'all passed');
process.exit(failed ? 1 : 0);
