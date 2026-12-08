import { screen, type BrowserWindow } from 'electron';
import { execFile } from 'node:child_process';

/**
 * Test runs (HUSKYLOG_DISPLAY=secondary) on a computer with one monitor: windows
 * open on screen but behind everything else and without taking focus, so a run
 * never covers what you're doing. The main window keeps its taskbar icon.
 */
export const behindOthers = (): boolean =>
  process.platform === 'win32' && process.env['HUSKYLOG_E2E'] === '1' && process.env['HUSKYLOG_DISPLAY'] === 'secondary' && screen.getAllDisplays().length < 2;

/**
 * Shows a window at the bottom of the window stack. Electron can't do that
 * itself, so Windows is asked through PowerShell; the window stays transparent
 * until it is in place, so it never flashes on top.
 */
export function showBehind(win: BrowserWindow): void {
  win.setOpacity(0);
  win.showInactive();
  const h = win.getNativeWindowHandle();
  const hwnd = h.length >= 8 ? h.readBigUInt64LE(0).toString() : h.readUInt32LE(0).toString();
  // HWND_BOTTOM (1); SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE.
  const script = `Add-Type -Name W -Namespace HL -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetWindowPos(System.IntPtr h, System.IntPtr after, int x, int y, int cx, int cy, uint flags);'; [void][HL.W]::SetWindowPos([System.IntPtr]${hwnd}, [System.IntPtr]1, 0, 0, 0, 0, 0x13)`;
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true }, (err) => {
    if (err) console.warn('[test-window] could not move the window back', err.message);
    if (!win.isDestroyed()) win.setOpacity(1);
  });
}
