/**
 * Entry point. `HuskyLog.exe --mcp` is the stdio bridge Claude starts as an MCP
 * server (docs/MCP.md): it connects to the running app (starting it if needed)
 * and passes MCP messages through. Anything else starts the app itself.
 */
import { runBridge } from './mcp/bridge';

if (process.argv.includes('--mcp')) void runBridge();
else void import('./app');
