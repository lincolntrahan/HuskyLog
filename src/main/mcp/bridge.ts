import { app } from 'electron';
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { answerLocally, LineSplitter, rpcResult, toolError, type RpcMessage } from '../../shared/mcpProtocol';
import { pipePath } from './pipe';

/**
 * `HuskyLog.exe --mcp`: the process an MCP client (Claude Code, Claude Desktop)
 * starts (docs/MCP.md). It speaks MCP on stdin/stdout:
 * - initialize, ping and tools/list are answered here, so a client starting up
 *   never opens HuskyLog;
 * - tools/call goes to the running HuskyLog over a local named pipe, starting
 *   it first if it isn't running. If HuskyLog closes, calls in flight get an
 *   error and the next call starts it again.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (msg: string) => process.stderr.write(`[huskylog-mcp] ${msg}\n`);
const send = (m: RpcMessage) => process.stdout.write(`${JSON.stringify(m)}\n`);

function tryConnect(path: string): Promise<Socket | null> {
  return new Promise((resolve) => {
    const s = connect(path);
    s.once('connect', () => resolve(s));
    s.once('error', () => { s.destroy(); resolve(null); });
  });
}

/** Starts the app: same executable (and app path in development), without --mcp. */
function launchApp(): void {
  const args = process.argv.slice(1).filter((a) => a !== '--mcp');
  const env = { ...process.env };
  delete env['ELECTRON_RUN_AS_NODE'];
  spawn(process.execPath, args, { detached: true, stdio: 'ignore', env }).unref();
}

export async function runBridge(): Promise<void> {
  app.disableHardwareAcceleration(); // no windows in this process
  const path = pipePath();
  const version = app.getVersion();
  let sock: Socket | null = null;
  let connecting: Promise<Socket | null> | null = null;
  const inFlight = new Set<string | number>();
  let ended = false;

  const attach = (s: Socket) => {
    sock = s;
    s.setEncoding('utf8');
    const lines = new LineSplitter((line) => {
      try {
        const m = JSON.parse(line) as RpcMessage;
        if (m.id !== undefined && m.id !== null) inFlight.delete(m.id);
      } catch { /* pass through as is */ }
      process.stdout.write(`${line}\n`);
    });
    s.on('data', (d: string) => lines.push(d));
    s.on('error', () => undefined);
    s.on('close', () => {
      if (sock === s) sock = null;
      for (const id of inFlight) send(rpcResult(id, toolError('HuskyLog closed before answering. Call again to start it.')));
      inFlight.clear();
      if (ended) app.exit(0);
    });
  };

  const ensure = (): Promise<Socket | null> => {
    if (sock) return Promise.resolve(sock);
    connecting ??= (async () => {
      let s = await tryConnect(path);
      if (!s) {
        log('starting HuskyLog');
        launchApp();
        for (let i = 0; i < 180 && !s; i++) { await sleep(500); s = await tryConnect(path); }
      }
      if (s) attach(s);
      connecting = null;
      return s;
    })();
    return connecting;
  };

  const lines = new LineSplitter((line) => {
    let msg: RpcMessage;
    try { msg = JSON.parse(line) as RpcMessage; } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
    const local = answerLocally(msg, version);
    if (local === null) return;
    if (local) { send(local); return; }
    // tools/call: needs the app.
    if (msg.id !== undefined && msg.id !== null) inFlight.add(msg.id);
    void ensure().then((s) => {
      if (s) s.write(`${line}\n`);
      else {
        if (msg.id !== undefined && msg.id !== null) inFlight.delete(msg.id);
        send(rpcResult(msg.id, toolError('Could not start or reach HuskyLog. Is it installed, and does it open normally?')));
      }
    });
  });

  // Not process.stdin: in Electron's main process on Windows it ends at once
  // without data. A plain read stream on fd 0 works.
  const input = createReadStream('', { fd: 0, encoding: 'utf8' });
  input.on('data', (d) => lines.push(String(d)));
  input.on('error', () => input.emit('end'));
  input.on('end', () => {
    ended = true;
    if (sock) (sock as Socket).end(); else app.exit(0);
    setTimeout(() => app.exit(0), 3000);
  });
}
