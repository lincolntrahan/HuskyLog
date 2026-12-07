import { useState } from 'react';
import { create } from 'zustand';
import { useClaude } from '../agent';

/**
 * Claude control (docs/MCP.md): the opt-in switch, the status-bar indicator
 * and a setup dialog with the command to add HuskyLog to Claude Code or
 * Claude Desktop.
 */
export const useClaudeUi = create<{ open: boolean }>(() => ({ open: false }));

export async function setClaudeEnabled(on: boolean): Promise<void> {
  useClaude.setState(await window.huskylog.mcpSetEnabled(on));
}

const quote = (s: string) => (/[\s"]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s);

export function ClaudeStatus() {
  const s = useClaude();
  if (!s.enabled) return null;
  const text = s.busy ? `Claude: ${s.busy.replace(/_/g, ' ')}…` : s.clients ? 'Claude connected' : 'Claude control on';
  return (
    <button className={`claude-status${s.busy ? ' busy' : s.clients ? ' on' : ''}`} onClick={() => useClaudeUi.setState({ open: true })}
      title="Claude can control HuskyLog through MCP. Click for settings.">● {text}</button>
  );
}

export function ClaudeDialog() {
  const open = useClaudeUi((u) => u.open);
  const s = useClaude();
  const [copied, setCopied] = useState('');
  if (!open) return null;
  const cmd = s.command ?? ['HuskyLog.exe', '--mcp'];
  const code = `claude mcp add --scope user huskylog -- ${cmd.map(quote).join(' ')}`;
  const desktop = JSON.stringify({ mcpServers: { huskylog: { command: cmd[0], args: cmd.slice(1) } } }, null, 2);
  const copy = (k: string, t: string) => { void navigator.clipboard.writeText(t).then(() => { setCopied(k); setTimeout(() => setCopied(''), 1500); }); };
  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && useClaudeUi.setState({ open: false })}>
      <div className="modal claude-dialog" role="dialog" aria-label="Claude control">
        <h3>Claude control</h3>
        <label className="chk">
          <input type="checkbox" checked={s.enabled} onChange={(e) => void setClaudeEnabled(e.target.checked)} aria-label="Allow Claude to control HuskyLog" />
          {' '}Allow Claude to control HuskyLog
        </label>
        <p className="muted">
          Claude can then load logs and videos, sync them, build graphs and overlays, analyse the data, and export CSV, video and packs,
          in this window, where you can watch and take over. It talks to HuskyLog on this computer only (a local pipe, no network port).
          It never replaces an existing file or throws away unsaved work unless it is told to.
        </p>
        <p className="muted">{s.enabled ? (s.clients ? `${s.clients} Claude connection(s) open.` : 'No Claude connection yet.') : 'Off: Claude\'s requests are refused.'}</p>
        <h4>Claude Code</h4>
        <p className="muted">Run once in a terminal:</p>
        <pre className="cmd">{code}</pre>
        <button onClick={() => copy('code', code)}>{copied === 'code' ? 'Copied' : 'Copy'}</button>
        <h4>Claude Desktop</h4>
        <p className="muted">Settings → Developer → Edit Config, add to claude_desktop_config.json, then restart Claude:</p>
        <pre className="cmd">{desktop}</pre>
        <button onClick={() => copy('desktop', desktop)}>{copied === 'desktop' ? 'Copied' : 'Copy'}</button>
        <div className="modal-actions">
          <button className="primary" onClick={() => useClaudeUi.setState({ open: false })}>Done</button>
        </div>
      </div>
    </div>
  );
}
