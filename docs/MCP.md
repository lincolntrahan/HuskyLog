# HuskyLog MCP server (Claude control)

**Status:** Built · **Date:** 2026-12-07 (design 2026-12-06)

Claude can do everything a person can do in HuskyLog:
- load logs and videos, and sync them;
- build graphs and overlays, and analyse the data;
- export CSV, MP4 and GIF;
- save and pack workspaces.

It also gets the tools an agent needs for what a person does by eye and ear:
- screenshots and exact video frames;
- finding audio and RPM onsets;
- statistics and condition intervals in bulk;
- a one-call flight overview;
- comparing several flights.

Turning it on, and adding it to Claude Code or Claude Desktop: README → "Claude
control".

---

## 1. Architecture

```
Claude Code / Claude Desktop
        │  MCP (stdio, JSON lines)          ┌───────────── HuskyLog (running) ─────────────┐
        ▼                                    │ main: mcp/host.ts                            │
 HuskyLog.exe --mcp  ── named pipe ────────▶ │  opt-in check, path checks, opens input      │
 (mcp/bridge.ts)                             │  files, screenshots (capturePage), workspace │
                                             │  open/new (reloads the window)               │
                                             │        │ IPC mcp:call → mcp:result            │
                                             │        ▼                                      │
                                             │ renderer: agent/ runs the tool against the   │
                                             │ same stores and functions the UI uses        │
                                             └──────────────────────────────────────────────┘
```

**Bridge** (`HuskyLog.exe --mcp`, [bridge.ts](../src/main/mcp/bridge.ts)):
- Answers `initialize`, `ping` and `tools/list` itself, from
  [mcpTools.ts](../src/shared/mcpTools.ts). A Claude session starting up
  never opens HuskyLog.
- Forwards each `tools/call` over the pipe `\\.\pipe\huskylog-mcp-<user>`. If
  HuskyLog isn't running, the bridge starts it and waits up to 90 s for the
  pipe.
- If HuskyLog closes, calls in flight get an error, and the next call starts
  it again.
- Reads stdin with `fs.createReadStream(fd 0)`. In Electron's main process on
  Windows, `process.stdin` ends at once without data.

**Host** ([host.ts](../src/main/mcp/host.ts)):
- Refuses every call while the toggle is off.
- Checks file paths:
  - paths must be absolute;
  - outputs never overwrite unless `overwrite: true`, missing folders are
    created, and the output is allow-listed;
  - inputs (`add_files`, `locate_missing`, preset import) are opened by main
    and handed over as with the file dialog.
- `workspace_open` / `workspace_new` refuse with unsaved changes unless
  `discard: true`. They reload the window, wait for it, and return `session`.
- For `screenshot`, the renderer says which rectangle to grab (and which
  pop-out window). Main captures it and returns a JPEG.

**Renderer** ([agent/](../src/renderer/src/agent/)):
- `index.ts`: the dispatch map and the `useClaude` state.
- `data.ts`: analysis and CSV.
- `streams.ts`: import and sync.
- `windows.ts`: windows, overlays and playback.
- `output.ts`: video export, workspace and maps.
- `jobs.ts`: long operations.

Time anchors and ranges are in `core/agent/time.ts`. Interval, crossing and
onset detection are in `core/agent/signal.ts`, with unit tests.

**Live config:** panels follow `onDidParametersChange`
([usePanelCfg.ts](../src/renderer/src/windows/usePanelCfg.ts)). A config Claude
sets with `configure_window` / `graph_series` shows at once.

**UI:**
- File → **Allow Claude to control HuskyLog** turns it on (off by default,
  saved in `userData/mcp.json`).
- File → **Connect Claude…** shows the exact commands.
- While it's on, the status bar shows "Claude control on", then "Claude
  connected", and "Claude: *tool*…" during each call.

## 2. Conventions

- **Times:** master seconds by default (the synced timeline). `time: 'local'`
  uses a stream's own clock. A time is one of:
  - a number;
  - `"m:ss.sss"`;
  - an anchor: `start`, `end`, `armed#n`, `disarmed#n`, `mode:AUTO#2`,
    `mode:AUTO#2.end`, `event:Prop start`, `marker:Gust`;
  - any of these with an offset, such as `"armed#1+30"`.
- **Ranges:** `[from, to]`, or `all`, `selection`, `crop`, `armed#n` /
  `flight#n`, `mode:X#n`. The default is the visible domain.
- **Items:** a channel (`ATT.Roll`, `IMU[1].AccZ`), a named expression, or any
  expression. Prefix `log2:` for another log.
- **Bounded output:** data tools decimate (`points`) or cap rows. For
  everything, write a file with `out` or `path`.
- **Errors teach:** unknown channels suggest the closest match, and bad
  anchors say what exists ("armed#3 does not exist (there are 2)").
- **Jobs:** compress, export, pack and map download return a job id.
  `job_status {job, wait_s}` blocks up to 110 s; `cancel_job` stops a job.

## 3. Tools by workflow (59)

| Workflow | Tools |
|---|---|
| Overview | `session`, `set_tab`, `screenshot` (whole app or one window, pop-outs too) |
| Write-ups | `flight_summary` (markdown: get / set / append), `timeline_markers` (named moments: list / add / update / remove; not the sync markers) |
| W1 Import | `add_files`, `remove_stream`, `locate_missing`, `adjust_video`, `compress_video` (job), `auto_compress` |
| W2 Sync | `get_sync`, `sync_event`, `set_marker` (optional snap to RPM / audio edge), `remove_marker`, `set_sync_options`, `set_trim`, `find_onsets` (audio or log crossings), `audio_envelope`, `video_frames` (exact frames as a contact sheet) |
| W3 Analysis | `log_info`, `list_channels`, `get_series`, `value_at`, `stats`, `find_intervals`, `check_expression`, `named_expressions`, `messages`, `params` (incl. changes, `.param` out), `embedded_files`, `flight_overview` |
| W4 Windows | `list_windows`, `add_window`, `close_window`, `arrange_window` (popout, float, dock, size), `configure_window`, `graph_series` (add/remove/update/set, incl. `shift`), `graph_presets`, `overlays` (readout, horizon, sticks, marker), `readout_presets`, `playback`, `set_selection`, `set_crop`, `render_window` (PNG at an exact time) |
| W5 Data export | `export_csv` (any items; fastest / fixed / union timebase) |
| W6 Video export | `get_export_plan`, `set_export_plan`, `preview_export`, `run_export` (job) |
| W7 Workspace | `workspace_new`, `workspace_open`, `workspace_save`, `pack_estimate`, `pack` (job) |
| W8 Maps | `map_cache` (list / estimate / download job / cancel / delete). This is the only network use. |
| W9 Several flights | `compare` (per-log anchors, stats side by side, optional aligned series), `flight_overview` over several logs, graph lines from `log2:` with `shift` |
| Jobs | `job_status`, `cancel_job` |

The tool descriptions in `mcpTools.ts` are the agent's documentation. Each
tool is marked read-only, destructive or network (MCP annotations).

## 4. Safety

- Opt-in, off by default. While off, every call is refused with an
  explanation.
- Local pipe only, with no network port. The offline guard is unchanged.
- It never overwrites a file unless `overwrite: true`, and never discards
  unsaved work unless `discard: true`.
- The map download is the only call that goes online, and it is an explicit
  tool.

## 5. Decisions (2026-12-06)

- **Clients:** Claude Code and Claude Desktop, both through the stdio bridge.
- **Visible app only:** the bridge starts HuskyLog if it isn't running. There
  is no headless mode.
- **Extras:**
  - flight overview;
  - auto-sync helpers (onsets, envelopes, exact frames);
  - multi-log comparison;
  - report images.
- **File writes:** any absolute path. It never overwrites unless
  `overwrite: true`.

## 6. Testing

- `npm test`: `core/agent` (anchors, ranges, intervals, crossings, onsets).
- `npm run build && npm run e2e:mcp`: starts `electron . --mcp` the way Claude
  Code does. The bridge launches the app, and the script drives it over stdio:
  - handshake;
  - every listed tool is implemented;
  - load, analysis and refusals;
  - sync solved against the clip's truth;
  - windows, overlays, screenshots and a PNG render;
  - MP4 export;
  - workspace save, new and open.
- Test runs use their own pipe (`HUSKYLOG_MCP_PIPE`) and profile.
  `HUSKYLOG_MCP_ENABLE=1` turns control on for the run.

## 7. Not in scope (yet)

- `.tlog` and CSV importers (Phase 8, not built). The tools pick them up
  without changes when they exist.
