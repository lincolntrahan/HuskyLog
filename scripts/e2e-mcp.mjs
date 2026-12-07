// Claude control (docs/MCP.md): drives HuskyLog the way Claude Code does —
// through `electron . --mcp` on stdio — which starts the app itself and talks
// to it over the local pipe. Covers load, analysis, sync, windows, overlays,
// exports and workspace save/open.
// Usage: npm run build && node scripts/e2e-mcp.mjs
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const root = resolve(import.meta.dirname, '..');
const electronExe = createRequire(import.meta.url)('electron');
const logPath = process.env.HUSKYLOG_REF_LOG ?? join(root, 'test-data', 'logs', 'reference.bin');
const vidPath = join(root, 'test-data', 'generated', 'ground_cam_sync.mp4');
if (!existsSync(logPath) || !existsSync(vidPath)) { console.error('need reference log and generated clip'); process.exit(2); }
const truth = JSON.parse(readFileSync(vidPath.replace('.mp4', '.truth.json'), 'utf8'));
const tag = `mcp${process.pid}`;
const out = join(tmpdir(), `huskylog-${tag}`); rmSync(out, { recursive: true, force: true }); mkdirSync(out, { recursive: true });
const shots = join(root, '.e2e', 'shots'); mkdirSync(shots, { recursive: true });
let failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`); if (!ok) failed++; };

const env = {
  ...process.env, HUSKYLOG_E2E: '1', HUSKYLOG_MCP_ENABLE: '1', HUSKYLOG_MCP_PIPE: `huskylog-${tag}`,
  HUSKYLOG_PROFILE: join(out, 'profile'), HUSKYLOG_DISPLAY: process.env.HUSKYLOG_DISPLAY ?? 'secondary',
};
delete env.ELECTRON_RUN_AS_NODE;
// The tag rides on the command line the bridge passes on, so the app it starts can be found and closed.
const bridge = spawn(electronExe, [root, `--hl-e2e-tag=${tag}`, '--mcp'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
bridge.stderr.on('data', (d) => process.stderr.write(`  [bridge] ${d}`));
let buf = '';
const waiting = new Map();
bridge.stdout.setEncoding('utf8');
bridge.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    waiting.get(m.id)?.(m); waiting.delete(m.id);
  }
});
let nextId = 1;
function rpc(method, params, timeoutMs = 240_000) {
  const id = nextId++;
  return new Promise((res, rej) => {
    const t = setTimeout(() => { waiting.delete(id); rej(new Error(`${method} ${params?.name ?? ''} timed out`)); }, timeoutMs);
    waiting.set(id, (m) => { clearTimeout(t); res(m); });
    bridge.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
}
/** Calls a tool; returns { text, json, images, isError }. */
async function call(name, args = {}, timeoutMs) {
  const m = await rpc('tools/call', { name, arguments: args }, timeoutMs);
  if (m.error) return { isError: true, text: m.error.message, images: [] };
  const content = m.result?.content ?? [];
  const text = content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  let json; try { json = JSON.parse(text); } catch { /* prose */ }
  return { isError: !!m.result?.isError, text, json, images: content.filter((c) => c.type === 'image') };
}
const brief = (r) => (r.text ?? '').slice(0, 220).replace(/\s+/g, ' ');
const saveImage = (img, name) => writeFileSync(join(shots, name), Buffer.from(img.data, 'base64'));
async function waitJob(job, label) {
  for (let i = 0; i < 20; i++) {
    const r = await call('job_status', { job, wait_s: 60 });
    if (r.json?.state && r.json.state !== 'running') return r;
  }
  throw new Error(`${label} job never finished`);
}

try {
  // ---------------------------------------------------------------- handshake (answered by the bridge alone)
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '0' } }, 30_000);
  check('initialize answered by the bridge', init.result?.serverInfo?.name === 'huskylog' && !!init.result?.instructions, JSON.stringify(init.result?.serverInfo));
  bridge.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  const list = await rpc('tools/list', {}, 30_000);
  const names = (list.result?.tools ?? []).map((t) => t.name);
  check('tools/list', names.length >= 50, `${names.length} tools`);
  const implemented = [...readFileSync(join(root, 'src/renderer/src/agent/index.ts'), 'utf8').matchAll(/^\s{2}(\w+):\s[\w.]+,$/gm)].map((m) => m[1]);
  const mainSide = ['workspace_new', 'workspace_open'];
  const missing = names.filter((n) => !implemented.includes(n) && !mainSide.includes(n));
  const extra = implemented.filter((n) => !names.includes(n));
  check('every listed tool is implemented', !missing.length && !extra.length, `missing ${missing} extra ${extra}`);

  // ---------------------------------------------------------------- first call starts the app
  let r = await call('session', {}, 120_000);
  check('first tool call starts HuskyLog', !r.isError && r.json?.logs?.length === 0 && r.json?.videos?.length === 0, brief(r));

  r = await call('add_files', { paths: ['relative/path.bin'] });
  check('relative paths refused', r.isError && /absolute/.test(r.text), brief(r));
  r = await call('add_files', { paths: [logPath, vidPath] }, 300_000);
  check('add_files loads log and video', !r.isError, brief(r));
  r = await call('session');
  const log = r.json?.logs?.[0];
  const vid = r.json?.videos?.[0];
  check('session lists both streams', !!log && !!vid, brief(r));

  // ---------------------------------------------------------------- analysis
  r = await call('log_info', {});
  check('log_info', !r.isError && Array.isArray(r.json?.time_range?.master), brief(r));
  r = await call('list_channels', { query: 'roll', limit: 5 });
  check('list_channels fuzzy', !r.isError && /ATT\.Roll/.test(r.text), brief(r));
  r = await call('flight_overview', {});
  check('flight_overview', !r.isError && /flights?|armed/i.test(r.text), brief(r));
  r = await call('stats', { items: ['ATT.Roll', 'BAT.Volt*BAT.Curr'], ranges: ['all'] });
  check('stats channel + expression', !r.isError && /min|max/.test(r.text), brief(r));
  r = await call('get_series', { items: ['ATT.Roll'], points: 50 });
  check('get_series grid', !r.isError && r.text.length > 100, brief(r));
  r = await call('value_at', { items: ['ATT.Roll'], times: ['start+10'] });
  check('value_at with an anchor', !r.isError, brief(r));
  r = await call('value_at', { items: ['ATT.Roll'], times: ['armed#99'] });
  check('bad anchor explains itself', r.isError && /armed#99/.test(r.text), brief(r));
  r = await call('find_intervals', { condition: 'abs(ATT.Roll) > 20', min_duration: 0.5 });
  check('find_intervals', !r.isError, brief(r));
  r = await call('check_expression', { src: 'ATT.Rol + 1' });
  check('check_expression flags a typo', /Rol|unknown|error/i.test(r.text), brief(r));
  r = await call('named_expressions', { op: 'set', name: 'pwr', src: 'BAT.Volt*BAT.Curr' });
  check('named_expressions set', !r.isError, brief(r));
  r = await call('messages', { kinds: ['MODE', 'ARM'], limit: 20 });
  check('messages', !r.isError, brief(r));
  r = await call('params', { query: '^ARMING_', limit: 20 });
  check('params query', !r.isError, brief(r));
  const csv = join(out, 'roll.csv');
  r = await call('export_csv', { items: ['ATT.Roll', 'ATT.Pitch'], path: csv });
  check('export_csv writes', !r.isError && existsSync(csv) && statSync(csv).size > 1000, brief(r));
  r = await call('export_csv', { items: ['ATT.Roll'], path: csv });
  check('export_csv refuses to overwrite', r.isError && /exists/.test(r.text), brief(r));
  r = await call('export_csv', { items: ['ATT.Roll'], path: csv, overwrite: true });
  check('export_csv overwrite: true', !r.isError, brief(r));

  // ---------------------------------------------------------------- sync
  r = await call('find_onsets', { stream: vid.id, max: 5 });
  check('find_onsets on video audio', !r.isError, brief(r));
  r = await call('sync_event', { op: 'add', name: 'Prop start' });
  check('sync_event add', !r.isError, brief(r));
  r = await call('sync_event', { op: 'add', name: 'Wave' });
  r = await call('set_marker', { stream: vid.id, event: 'Prop start', t: truth.localEvents['Prop start'] });
  check('set_marker video', !r.isError, brief(r));
  r = await call('set_marker', { stream: vid.id, event: 'Wave', t: truth.localEvents['Wave'] });
  r = await call('set_marker', { stream: log.id, event: 'Prop start', t: truth.events['Prop start'] });
  check('set_marker log', !r.isError, brief(r));
  r = await call('set_marker', { stream: log.id, event: 'Wave', t: truth.events['Wave'] });
  r = await call('get_sync', {});
  const sv = r.json?.streams?.find((s) => s.id === vid.id);
  const a = sv?.scale, b = sv?.offset_s;
  check('sync solves to the truth', Math.abs((a ?? 0) - truth.A) < 2e-3 && Math.abs((b ?? 0) - truth.B) < 0.1, `a=${a} b=${b}`);
  r = await call('video_frames', { stream: vid.id, times: [5, 20] });
  check('video_frames contact sheet', !r.isError && r.images.length === 1, brief(r));
  if (r.images[0]) saveImage(r.images[0], 'mcp-frames.jpg');

  // ---------------------------------------------------------------- windows
  await call('set_tab', { tab: 'review' });
  r = await call('add_window', { type: 'graph', title: 'Roll', config: { series: ['ATT.Roll', 'ATT.DesRoll'] } });
  const g = r.json?.added?.id;
  check('add_window graph with lines', !r.isError && !!g, brief(r));
  r = await call('graph_series', { window: g, op: 'add', series: [{ id: 'pwr', axis: 'right' }, { id: 'ATT.Roll', shift: 2 }] });
  check('graph_series add (expression, shift)', !r.isError, brief(r));
  r = await call('list_windows', {});
  const gw = (r.json?.windows ?? []).find((w) => w.id === g);
  check('list_windows shows the 4 lines', (gw?.config?.series ?? []).length === 4, brief(r));
  r = await call('add_window', { type: 'video', config: { stream: vid.id } });
  const vw = r.json?.added?.id;
  check('add_window video', !r.isError && !!vw, brief(r));
  r = await call('overlays', { window: vw, op: 'add', items: [{ kind: 'readout', rect: { x: 0.02, y: 0.02, w: 0.3, h: 0.15 }, lines: [{ source: 'ATT.Roll', format: '%.1f', unit: '°' }, { source: '@mode' }] }] });
  check('overlays add readout on video', !r.isError, brief(r));
  r = await call('playback', { seek: 'event:Prop start' });
  check('playback seek to a sync event', !r.isError, brief(r));
  r = await call('screenshot', { window: g, width: 900 });
  check('screenshot of a window', !r.isError && r.images.length === 1, brief(r));
  if (r.images[0]) saveImage(r.images[0], 'mcp-graph.jpg');
  r = await call('screenshot', {});
  check('screenshot of the app', !r.isError && r.images.length === 1, brief(r));
  if (r.images[0]) saveImage(r.images[0], 'mcp-app.jpg');
  const png = join(out, 'video.png');
  r = await call('render_window', { window: vw, t: 'event:Wave', path: png, width: 960 });
  check('render_window PNG', !r.isError && existsSync(png) && statSync(png).size > 10_000, brief(r));
  if (r.images[0]) saveImage(r.images[0], 'mcp-render.jpg');

  // ---------------------------------------------------------------- summary and timeline markers
  r = await call('timeline_markers', { op: 'add', markers: [{ name: 'Wave seen', time: 'event:Wave' }, { name: 'Spare', time: 'event:Wave+60' }] });
  const [m1, m2] = r.json?.markers ?? [];
  check('timeline_markers add', !r.isError && r.json?.markers?.length === 2 && Math.abs(m1.t - truth.events.Wave) < 0.1, brief(r));
  r = await call('timeline_markers', { op: 'update', markers: [{ id: m1?.id, name: 'Wave' }] });
  check('timeline_markers update', !r.isError && r.json?.markers?.[0]?.name === 'Wave', brief(r));
  r = await call('timeline_markers', { op: 'remove', ids: [m2?.id, 'nope'] });
  check('a bad id removes nothing', r.isError && /No marker/.test(r.text), brief(r));
  r = await call('timeline_markers', { op: 'remove', ids: [m2?.id] });
  check('timeline_markers remove', !r.isError && r.json?.markers?.length === 1, brief(r));
  r = await call('playback', { seek: 'marker:Wave+2' });
  check('marker:NAME works as a time anchor', !r.isError && Math.abs(r.json?.playhead - m1.t - 2) < 0.01, brief(r));
  r = await call('overlays', { window: vw, op: 'add', items: [{ kind: 'marker', within: 3 }] });
  check('overlays add marker widget', !r.isError && r.json?.overlays?.some((o) => o.kind === 'marker' && o.within === 3), brief(r));
  r = await call('screenshot', { window: vw, width: 900 });
  if (r.images[0]) saveImage(r.images[0], 'mcp-marker.jpg');
  r = await call('flight_summary', { op: 'set', text: '# Test flight' });
  check('flight_summary set', !r.isError && r.json?.summary === '# Test flight', brief(r));
  r = await call('flight_summary', { op: 'append', text: '- Wave at the marker' });
  check('flight_summary append', !r.isError && r.json?.summary === '# Test flight\n\n- Wave at the marker', brief(r));
  r = await call('add_window', { type: 'summary' });
  check('add_window summary', !r.isError && !!r.json?.added?.id, brief(r));
  r = await call('screenshot', { window: r.json?.added?.id, width: 700 });
  if (r.images[0]) saveImage(r.images[0], 'mcp-summary.jpg');
  r = await call('session');
  check('session reports the summary and markers', r.json?.flight_summary_chars > 0 && r.json?.timeline_markers?.length === 1, brief(r));

  // ---------------------------------------------------------------- video export
  r = await call('set_export_plan', { windows: [vw, g], layout: 'grid', range: ['event:Prop start', 'event:Prop start+4'], res: '720p', fps: 30 });
  check('set_export_plan', !r.isError, brief(r));
  r = await call('preview_export', {});
  check('preview_export image', !r.isError && r.images.length === 1, brief(r));
  if (r.images[0]) saveImage(r.images[0], 'mcp-preview.jpg');
  const mp4 = join(out, 'clip.mp4');
  r = await call('run_export', { path: mp4 });
  check('run_export starts a job', !r.isError && !!r.json?.job, brief(r));
  if (r.json?.job) {
    r = await waitJob(r.json.job, 'export');
    check('export job finishes', r.json?.state === 'done' && existsSync(mp4) && statSync(mp4).size > 20_000, brief(r));
  }

  // ---------------------------------------------------------------- workspace
  const ws = join(out, 'session.hlws');
  r = await call('workspace_new', {});
  check('workspace_new refuses with unsaved work', r.isError && /unsaved/.test(r.text), brief(r));
  r = await call('workspace_save', { path: ws });
  check('workspace_save', !r.isError && existsSync(ws), brief(r));
  r = await call('workspace_new', {});
  check('workspace_new after save', !r.isError && r.json?.logs?.length === 0 && r.json?.videos?.length === 0, brief(r));
  r = await call('workspace_open', { path: ws }, 300_000);
  check('workspace_open restores streams', !r.isError && r.json?.logs?.length === 1 && r.json?.videos?.length === 1, brief(r));
  r = await call('list_windows', {});
  check('windows restored', r.text.includes(g), brief(r));
  r = await call('flight_summary', {});
  const kept = await call('timeline_markers', {});
  check('summary and markers restored', r.json?.summary?.startsWith('# Test flight') && kept.json?.markers?.[0]?.name === 'Wave', brief(r));
} catch (e) {
  failed++;
  console.log('FAIL  harness', e);
} finally {
  bridge.stdin.end();
  // Close the app the bridge started (found by the tag on its command line).
  try {
    execFileSync('powershell', ['-NoProfile', '-Command',
      `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*--hl-e2e-tag=${tag}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`], { stdio: 'ignore' });
  } catch { /* already gone */ }
  console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
  process.exit(failed ? 1 : 0);
}
