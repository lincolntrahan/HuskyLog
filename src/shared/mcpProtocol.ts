import { listTools, MCP_INSTRUCTIONS, MCP_PROTOCOL_VERSIONS, MCP_SERVER_NAME } from './mcpTools';

/** MCP JSON-RPC message (newline-delimited JSON over stdio / the pipe). */
export interface RpcMessage {
  jsonrpc: '2.0';
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export const rpcResult = (id: RpcMessage['id'], result: unknown): RpcMessage => ({ jsonrpc: '2.0', id: id ?? null, result });
export const rpcError = (id: RpcMessage['id'], code: number, message: string): RpcMessage => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

/** A tool result whose text says what went wrong (MCP: isError, not a protocol error). */
export const toolError = (text: string) => ({ content: [{ type: 'text', text }], isError: true });

/**
 * Answers the messages that don't need the running app: initialize, ping,
 * tools/list, notifications. Returns undefined for anything else (tools/call).
 * `null` means "handled, no reply" (a notification).
 */
export function answerLocally(msg: RpcMessage, version: string): RpcMessage | null | undefined {
  const m = msg.method;
  if (!m) return null; // a response from the client (we never send requests): ignore
  if (msg.id === undefined) return null; // notification (initialized, cancelled, …)
  if (m === 'initialize') {
    const asked = String((msg.params as { protocolVersion?: string } | undefined)?.protocolVersion ?? '');
    return rpcResult(msg.id, {
      protocolVersion: MCP_PROTOCOL_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0],
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: MCP_SERVER_NAME, title: 'HuskyLog', version },
      instructions: MCP_INSTRUCTIONS,
    });
  }
  if (m === 'ping') return rpcResult(msg.id, {});
  if (m === 'tools/list') return rpcResult(msg.id, { tools: listTools() });
  if (m === 'resources/list') return rpcResult(msg.id, { resources: [] });
  if (m === 'prompts/list') return rpcResult(msg.id, { prompts: [] });
  if (m === 'tools/call') return undefined;
  return rpcError(msg.id, -32601, `Method not found: ${m}`);
}

/** Splits a byte stream into lines (MCP stdio framing). */
export class LineSplitter {
  private buf = '';
  constructor(private onLine: (line: string) => void) {}
  push(chunk: string): void {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).replace(/\r$/, '');
      this.buf = this.buf.slice(i + 1);
      if (line.trim()) this.onLine(line);
    }
  }
}
