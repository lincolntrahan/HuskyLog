import { userInfo } from 'node:os';

/**
 * The local named pipe the running app listens on for MCP clients (docs/MCP.md).
 * One per Windows user; test runs use their own (HUSKYLOG_MCP_PIPE) so they never
 * talk to an installed copy.
 */
export function pipePath(): string {
  const env = process.env['HUSKYLOG_MCP_PIPE'];
  let user = 'user';
  try { user = userInfo().username; } catch { /* no user info */ }
  const name = env || `huskylog-mcp-${user.replace(/[^A-Za-z0-9_.-]/g, '_')}${process.env['HUSKYLOG_E2E'] === '1' ? '-e2e' : ''}`;
  return process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : `/tmp/${name}.sock`;
}
