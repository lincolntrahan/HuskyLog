import { app, BrowserWindow, ipcMain } from 'electron';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { answerLocally, LineSplitter, rpcError, rpcResult, toolError, type RpcMessage } from '../../shared/mcpProtocol';
import { TOOL_BY_NAME } from '../../shared/mcpTools';
import { MCP_IPC, type McpCallResult, type McpState } from '../../shared/ipc';
import { allowFile } from '../hlFileProtocol';
import { allowExportTarget, isDirty, loadSession, quickHash, reloadInto } from '../workspaceService';
import { WorkspaceError } from '../../core/workspace/workspace';
import { pipePath } from './pipe';

/**
 * MCP host (docs/MCP.md): listens on a local named pipe for the --mcp bridge,
 * speaks MCP, checks file paths, and runs each tool — most of them in the
 * renderer, which owns the session (agent/). Nothing listens on the network.
 */

const E2E = process.env['HUSKYLOG_E2E'] === '1';
const CALL_TIMEOUT_MS = 10 * 60_000;

let win: BrowserWindow | null = null;
let server: Server | null = null;
const clients = new Set<Socket>();
let rendererReady = false;
let readyWaiters: (() => void)[] = [];
let nextCall = 1;
const pending = new Map<number, { resolve: (r: McpCallResult) => void; reject: (e: Error) => void; name: string }>();
const state: McpState = { enabled: false, clients: 0, busy: null, last: null };

// ---------------------------------------------------------------- settings
const settingsPath = () => join(app.getPath('userData'), 'mcp.json');
function loadEnabled(): boolean {
  if (E2E && process.env['HUSKYLOG_MCP_ENABLE'] === '1') return true;
  try { return !!(JSON.parse(readFileSync(settingsPath(), 'utf8')) as { enabled?: boolean }).enabled; } catch { return false; }
}
function saveEnabled(on: boolean): void {
  try { mkdirSync(dirname(settingsPath()), { recursive: true }); writeFileSync(settingsPath(), JSON.stringify({ enabled: on })); } catch { /* read-only profile */ }
}

function broadcast(): void {
  state.clients = clients.size;
  if (win && !win.isDestroyed()) win.webContents.send(MCP_IPC.state, { ...state });
}

// ---------------------------------------------------------------- renderer link
function whenRendererReady(timeoutMs = 60_000): Promise<void> {
  if (rendererReady) return Promise.resolve();
  return new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error('HuskyLog\'s window did not finish loading.')), timeoutMs);
    readyWaiters.push(() => { clearTimeout(timer); res(); });
  });
}

async function callRenderer(name: string, args: Record<string, unknown>): Promise<McpCallResult> {
  await whenRendererReady();
  if (!win || win.isDestroyed()) throw new Error('HuskyLog\'s window is closed.');
  const id = nextCall++;
  return new Promise<McpCallResult>((res, rej) => {
    const timer = setTimeout(() => { pending.delete(id); rej(new Error(`${name} took longer than ${CALL_TIMEOUT_MS / 60000} min.`)); }, CALL_TIMEOUT_MS);
    pending.set(id, {
      name,
      resolve: (r) => { clearTimeout(timer); res(r); },
      reject: (e) => { clearTimeout(timer); rej(e); },
    });
    win!.webContents.send(MCP_IPC.call, { id, name, args });
  });
}

/** Attaches the main window (called by app.ts when it is created). */
export function attachMcpWindow(w: BrowserWindow): void {
  win = w;
  rendererReady = false;
  w.webContents.on('did-start-loading', () => {
    rendererReady = false;
    for (const [id, p] of pending) { pending.delete(id); p.reject(new Error('HuskyLog\'s window reloaded while this ran.')); }
  });
  w.on('closed', () => { if (win === w) { win = null; rendererReady = false; } });
}

// ---------------------------------------------------------------- paths
function absPath(p: unknown, what: string): string {
  if (typeof p !== 'string' || !p.trim()) throw new Error(`${what}: give an absolute path.`);
  if (!isAbsolute(p)) throw new Error(`${what} must be an absolute path (got "${p}").`);
  return resolve(p);
}

/** Checks output and input paths, opens input files, and allow-lists outputs. */
async function prepare(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const def = TOOL_BY_NAME[name]!;
  const a = { ...args };
  const out = def.writes ? a[def.writes] : undefined;
  // graph_presets import reads its path; export writes it.
  const isImport = name === 'graph_presets' && a['op'] === 'import';
  if (name === 'graph_presets' && a['op'] === 'export' && a['path'] !== undefined) {
    a['path'] = checkWrite(a['path'], !!a['overwrite']);
  } else if (isImport) {
    const p = absPath(a['path'], 'path');
    if (!existsSync(p)) throw new Error(`No such file: ${p}`);
    a['content'] = await readFile(p, 'utf8');
  } else if (def.writes && out !== undefined && out !== null && out !== '') {
    a[def.writes] = checkWrite(out, !!a['overwrite']);
  }
  if (def.reads === 'paths' && name === 'add_files') {
    const paths = Array.isArray(a['paths']) ? a['paths'] : [];
    a['files'] = paths.map((p) => {
      const abs = absPath(p, 'paths');
      if (!existsSync(abs) || !statSync(abs).isFile()) throw new Error(`No such file: ${abs}`);
      if (/\.(hlws|hlpack)$/i.test(abs)) throw new Error(`${basename(abs)} is a workspace: use workspace_open.`);
      return allowFile(abs);
    });
  }
  if (name === 'locate_missing') {
    const abs = absPath(a['path'], 'path');
    if (!existsSync(abs)) throw new Error(`No such file: ${abs}`);
    a['file'] = allowFile(abs);
    a['quickHash'] = await quickHash(abs);
  }
  return a;
}

function checkWrite(p: unknown, overwrite: boolean): string {
  const abs = absPath(p, 'Output path');
  if (existsSync(abs)) {
    if (statSync(abs).isDirectory()) throw new Error(`${abs} is a folder: give a file path.`);
    if (!overwrite) throw new Error(`${abs} already exists. Choose another name, or pass overwrite: true to replace it.`);
  }
  mkdirSync(dirname(abs), { recursive: true });
  allowExportTarget(abs);
  return abs;
}

// ---------------------------------------------------------------- main-side tools
async function mainTool(name: string, args: Record<string, unknown>): Promise<McpCallResult> {
  if (!win || win.isDestroyed()) throw new Error('HuskyLog\'s window is closed.');
  if (isDirty() && !args['discard']) {
    return toolError('The session has unsaved changes. Save first (workspace_save), or pass discard: true to throw them away.') as McpCallResult;
  }
  let session = null;
  if (name === 'workspace_open') {
    const p = absPath(args['path'], 'path');
    if (!existsSync(p)) throw new Error(`No such file: ${p}`);
    try { session = await loadSession(p); } catch (e) {
      throw new Error(e instanceof WorkspaceError ? e.message : `Could not open ${basename(p)}: ${String(e)}`);
    }
  }
  rendererReady = false;
  reloadInto(win, session);
  await whenRendererReady(90_000);
  return callRenderer('session', { settle: true });
}

/** Screenshot: the renderer says what to capture; main grabs the pixels. */
async function capture(r: McpCallResult): Promise<McpCallResult> {
  const c = r.capture!;
  const target = (c.href && BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w.webContents.getURL() === c.href)) || win;
  if (!target) throw new Error('No window to capture.');
  const rect = c.rect && c.rect.width > 2 && c.rect.height > 2
    ? { x: Math.round(c.rect.x), y: Math.round(c.rect.y), width: Math.round(c.rect.width), height: Math.round(c.rect.height) } : undefined;
  let img = await target.webContents.capturePage(rect);
  const max = c.width ?? 1400;
  if (img.getSize().width > max) img = img.resize({ width: max, quality: 'good' });
  const { capture: _c, ...rest } = r;
  return { ...rest, content: [{ type: 'image', data: img.toJPEG(85).toString('base64'), mimeType: 'image/jpeg' }, ...(rest.content ?? [])] };
}

async function runTool(name: string, args: Record<string, unknown>): Promise<McpCallResult> {
  const def = TOOL_BY_NAME[name];
  if (!def) return toolError(`Unknown tool: ${name}`) as McpCallResult;
  if (!state.enabled) {
    return toolError('Claude control is turned off in HuskyLog. Ask the user to turn on File → "Allow Claude to control HuskyLog".') as McpCallResult;
  }
  state.busy = name; broadcast();
  try {
    const a = await prepare(name, args ?? {});
    let r = def.where === 'main' ? await mainTool(name, a) : await callRenderer(name, a);
    if (r.capture) r = await capture(r);
    state.last = { tool: name, ok: !r.isError, at: Date.now() };
    return r;
  } catch (e) {
    state.last = { tool: name, ok: false, at: Date.now() };
    return toolError(e instanceof Error ? e.message : String(e)) as McpCallResult;
  } finally {
    state.busy = null; broadcast();
  }
}

// ---------------------------------------------------------------- pipe server
function onConnection(sock: Socket): void {
  clients.add(sock); broadcast();
  sock.setEncoding('utf8');
  const write = (m: RpcMessage) => { if (!sock.destroyed) sock.write(`${JSON.stringify(m)}\n`); };
  const lines = new LineSplitter((line) => {
    let msg: RpcMessage;
    try { msg = JSON.parse(line) as RpcMessage; } catch { write(rpcError(null, -32700, 'Parse error')); return; }
    const local = answerLocally(msg, app.getVersion());
    if (local === null) return;
    if (local) { write(local); return; }
    const p = (msg.params ?? {}) as { name?: string; arguments?: Record<string, unknown> };
    void runTool(String(p.name ?? ''), p.arguments ?? {}).then((r) => write(rpcResult(msg.id, r)));
  });
  sock.on('data', (d: string) => lines.push(d));
  sock.on('error', () => undefined);
  sock.on('close', () => { clients.delete(sock); broadcast(); });
}

export function startMcpHost(): void {
  state.enabled = loadEnabled();
  ipcMain.handle(MCP_IPC.getState, () => ({ ...state, clients: clients.size, pipe: pipePath(), command: bridgeCommand() }));
  ipcMain.handle(MCP_IPC.setEnabled, (_e, on: boolean) => { state.enabled = !!on; saveEnabled(state.enabled); broadcast(); return { ...state }; });
  ipcMain.on(MCP_IPC.ready, (e) => {
    if (!win || e.sender !== win.webContents) return;
    rendererReady = true;
    const w = readyWaiters; readyWaiters = [];
    for (const f of w) f();
    broadcast();
  });
  ipcMain.on(MCP_IPC.result, (e, msg: { id: number; result: McpCallResult }) => {
    if (!win || e.sender !== win.webContents) return;
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    p.resolve(msg.result);
  });
  server = createServer(onConnection);
  server.on('error', (e) => console.warn('[mcp] pipe server error', e));
  server.listen(pipePath());
  app.on('before-quit', () => { server?.close(); for (const c of clients) c.destroy(); });
}

/** How an MCP client starts the bridge on this computer: the exe (plus the app path in development) and --mcp. */
function bridgeCommand(): string[] {
  if (app.isPackaged) return [process.execPath, '--mcp'];
  const appArg = process.argv.slice(1).find((a) => !a.startsWith('-'));
  return [process.execPath, ...(appArg ? [resolve(appArg)] : []), '--mcp'];
}
