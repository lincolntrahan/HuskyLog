/**
 * MCP tool definitions (docs/MCP.md), shared by the --mcp bridge (answers
 * tools/list without starting the app), the main-process host (routes calls)
 * and the renderer (implements most tools). Descriptions are the agent's
 * documentation: keep them exact.
 */

type Schema = Record<string, unknown>;

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Schema;
  /** Where it runs. 'main': handled by the host (reloads the window). */
  where?: 'main';
  readOnly?: boolean;
  destructive?: boolean;
  /** Argument holding an output file path (checked and allowed by main: absolute, no overwrite unless overwrite: true). */
  writes?: string;
  /** Argument holding input file path(s) that main opens and hands over. */
  reads?: string;
  /** Talks to the network (map download). */
  network?: boolean;
}

// ---- schema helpers ----
const str = (description: string, extra: Schema = {}): Schema => ({ type: 'string', description, ...extra });
const num = (description: string, extra: Schema = {}): Schema => ({ type: 'number', description, ...extra });
const int = (description: string, extra: Schema = {}): Schema => ({ type: 'integer', description, ...extra });
const bool = (description: string): Schema => ({ type: 'boolean', description });
const arr = (items: Schema, description: string, extra: Schema = {}): Schema => ({ type: 'array', items, description, ...extra });
const en = (values: string[], description: string): Schema => ({ type: 'string', enum: values, description });
const obj = (properties: Record<string, Schema>, required: string[] = [], description?: string): Schema => ({
  type: 'object', properties, ...(required.length ? { required } : {}), ...(description ? { description } : {}), additionalProperties: false,
});
const anyObj = (description: string): Schema => ({ type: 'object', description, additionalProperties: true });

const TIME_DOC = 'seconds (number), "m:ss.sss", or an anchor: start, end, armed[#n], disarmed[#n], mode:NAME[#n], mode:NAME[#n].end, event:NAME (sync event), marker:NAME[#n] (timeline marker), with an optional +/- offset in seconds, e.g. "armed#1+30"';
const TIME: Schema = { type: ['number', 'string'], description: `Time: ${TIME_DOC}.` };
const RANGE: Schema = {
  anyOf: [
    { type: 'array', items: { type: ['number', 'string'] }, minItems: 2, maxItems: 2 },
    { type: 'string' },
  ],
  description: `Time range: [from, to] (each ${TIME_DOC}) or a span name: all, selection, crop, armed[#n] (same as flight[#n]), mode:NAME[#n]. Default: the visible time domain (crop/trim aware).`,
};
const STREAM = str('Stream id (log1, vid1, …) or name. Default: the primary (first) log.');
const ITEM_DOC = 'Channel ("ATT.Roll", "IMU[1].AccZ"), a named expression, or any expression ("BAT.Volt*BAT.Curr", "deriv(BARO.Alt)"). Prefix "log2:" to read another log.';
const ITEMS = arr({ type: 'string' }, `Items. Each: ${ITEM_DOC}`, { minItems: 1 });
const WINDOW = str('Window id from list_windows (e.g. graph-0).');
const OVERWRITE = bool('Replace the file if it already exists (default false: refuse).');
const PATH_OUT = (what: string) => str(`Absolute output path for ${what}. Folders are created. Never replaces a file unless overwrite is true.`);
const TIMEBASE = obj({
  time: en(['master', 'local'], 'master (default): the synced session timeline; local: the stream\'s own clock.'),
});

const SERIES_SPEC: Schema = {
  anyOf: [
    { type: 'string' },
    obj({
      id: str(`What to plot: ${ITEM_DOC}`),
      stream: STREAM,
      name: str('Legend name (expressions).'),
      unit: str('Unit label (expressions).'),
      color: str('CSS colour, e.g. #4ea1ff. Default: next palette colour.'),
      axis: en(['auto', 'left', 'right'], 'Y axis (auto groups by unit).'),
      visible: bool('Default true.'),
      shift: num('Seconds added to this line\'s times: overlay another flight aligned on an event (e.g. its arming).'),
    }, ['id']),
  ],
  description: 'A graph line: a string (channel/expression) or an object.',
};

const OVERLAY_ITEM = obj({
  id: str('Existing overlay id (update) — omit for new ones.'),
  kind: en(['readout', 'adi', 'sticks', 'marker'], 'readout: lines of values; adi: artificial horizon; sticks: pilot sticks from RCIN; marker: nearest named timeline marker, blank when none is close.'),
  rect: obj({ x: num('0–1'), y: num('0–1'), w: num('0–1'), h: num('0–1') }, [], 'Box, normalised to the window (video: to the picture).'),
  lines: arr(obj({
    source: str('Channel, expression, or @mode / @armed / @time (master) / @local (stream time).'),
    label: str('Label (default: from the source).'),
    format: str('printf format: %.1f, %d, %+.2f, %,d, %.3e. Default %.2f.'),
    unit: str('Unit shown after the value.'),
  }, ['source']), 'Readout lines.'),
  stream: STREAM,
  sample: en(['interp', 'hold'], 'Between samples: interpolate (default) or hold.'),
  style: obj({ color: str('Text colour'), bg: str('Box colour'), opacity: num('Box opacity 0–1'), align: en(['left', 'center', 'right'], 'Text alignment') }),
  hud: bool('Horizon: see-through HUD lines (true, default) or the filled ball.'),
  tapes: bool('Horizon: speed/altitude/heading tapes.'),
  facing: en(['forward', 'backward'], 'Horizon: which way the camera looks (backward mirrors roll/pitch).'),
  stickMode: { type: 'integer', enum: [1, 2], description: 'Sticks: transmitter mode.' },
  aux: bool('Sticks: show channel 5–8 sliders.'),
  values: bool('Sticks: print PWM values.'),
  flipElevator: bool('Sticks: elevator forward = high PWM.'),
  within: num('Marker: show it within this many seconds of a timeline marker (default 5).'),
});

const JOB_NOTE = 'Returns a job id at once; follow it with job_status (wait_s blocks up to that long).';

export const TOOLS: ToolDef[] = [
  // ---------------------------------------------------------------- notes on the flight
  {
    name: 'flight_summary',
    description: 'Read or write the flight summary: markdown text the user sees (Summary button and Summary window), saved with the workspace and included in packs. op get returns it; set replaces it (text "" clears it); append adds a paragraph at the end. It is the user\'s write-up: read it before changing it, and prefer append unless asked to rewrite. Save the workspace to keep it.',
    inputSchema: obj({
      op: en(['get', 'set', 'append'], 'Default get.'),
      text: str('Markdown: headings, bold, italic, lists, task lists, tables, quotes, code, links. HTML is shown as text and images are not shown.'),
    }),
  },
  {
    name: 'timeline_markers',
    description: 'Named markers on the Review timeline (points of interest such as "Gust" or "Motor cut"), saved with the workspace and packs. Not the sync markers (set_marker). list; add (each: name, time — default the playhead); update (each: id plus name and/or time); remove (ids). Times are master seconds. Use "marker:NAME" as a time anchor in other tools. To show the nearest marker on a window, add an overlay of kind "marker".',
    inputSchema: obj({
      op: en(['list', 'add', 'update', 'remove'], 'Default list.'),
      markers: arr(obj({ id: str('Marker id (update).'), name: str('Marker name.'), time: TIME }), 'Markers to add or update.'),
      ids: arr({ type: 'string' }, 'Marker ids to remove.'),
    }),
  },
  // ---------------------------------------------------------------- session
  {
    name: 'session', readOnly: true,
    description: 'One-call overview of the HuskyLog session: streams (logs/videos with ids, load status, duration, sync status), workspace (path, unsaved changes, missing files), playhead/selection/crop/time domain, windows, export plan, running jobs, app version. Start here.',
    inputSchema: obj({}),
  },
  {
    name: 'set_tab',
    description: 'Show a tab: import, sync, review or export.',
    inputSchema: obj({ tab: en(['import', 'sync', 'review', 'export'], 'Tab') }, ['tab']),
  },
  {
    name: 'screenshot', readOnly: true,
    description: 'Picture of the app as the user sees it: the whole main window, or one window (graph, map, …, also popped-out ones). Use it to check what you built. Switches to the Review tab when a docked window is asked for.',
    inputSchema: obj({ window: str('Window id (default: the whole app window).'), width: int('Max width in pixels (default 1400).') }),
  },

  // ---------------------------------------------------------------- import
  {
    name: 'add_files', reads: 'paths',
    description: 'Open DataFlash logs (.bin) and videos (.mp4/.mov/.m4v) by absolute path, like Import → Add files. With wait (default true) it returns when they are loaded, with their stream ids.',
    inputSchema: obj({ paths: arr({ type: 'string' }, 'Absolute file paths.', { minItems: 1 }), wait: bool('Wait until loaded (default true, up to 3 min).') }, ['paths']),
  },
  {
    name: 'remove_stream', destructive: true,
    description: 'Remove a log or video from the session (Import ×): drops its sync markers and graph lines; readouts bound to it fall back to the main log. Files on disk are untouched.',
    inputSchema: obj({ stream: STREAM }, ['stream']),
  },
  {
    name: 'locate_missing', reads: 'path',
    description: 'Point a missing stream of an opened workspace at its file (Locate…). Reports whether size and quick hash match.',
    inputSchema: obj({ stream: STREAM, path: str('Absolute path of the file.') }, ['stream', 'path']),
  },
  {
    name: 'adjust_video',
    description: 'Non-destructive picture adjustments of a video (Import → Adjust…): rotate in 90° steps, mirror, flip, straighten ±45°, crop. Only the fields given change; reset clears all.',
    inputSchema: obj({
      stream: STREAM,
      rotate: { type: 'integer', enum: [0, 90, 180, 270], description: 'Rotation (absolute), clockwise.' },
      mirror: bool('Mirror left/right.'), flip: bool('Flip up/down.'),
      straighten: num('Fine rotation in degrees, −45…45.'),
      crop: obj({ x: num('0–1'), y: num('0–1'), w: num('0–1'), h: num('0–1') }, [], 'Crop of the turned picture.'),
      crop_corners: bool('Crop to the largest box without black corners after straightening.'),
      reset: bool('Clear every adjustment first.'),
    }, ['stream']),
  },
  {
    name: 'compress_video',
    description: `Make a compressed H.264 copy of a video beside the original (NAME.huskylog.mp4) with adjustments baked in, and switch the stream to it (sync is kept). ${JOB_NOTE}`,
    inputSchema: obj({
      stream: STREAM,
      quality: en(['1080', '720', 'keep'], '1080: 1080p medium (default); 720: small; keep: original resolution.'),
      trim: bool('Keep only the selection or the log\'s span ± 5 s (default false).'),
    }, ['stream']),
  },
  {
    name: 'auto_compress',
    description: 'Setting: compress every newly added video automatically (or turn it off).',
    inputSchema: obj({ enabled: bool('On or off.'), quality: en(['1080', '720', 'keep'], 'Quality (default 1080).'), trim: bool('Trim to the log span.') }, ['enabled']),
  },

  // ---------------------------------------------------------------- sync
  {
    name: 'get_sync', readOnly: true,
    description: 'Sync state: events (with solved master times), each stream\'s markers (local times), solution (status reference/synced/unsynced, offset b, scale a, drift ppm, residuals in ms, warnings, hand-placed offset), options, reference, session trim.',
    inputSchema: obj({}),
  },
  {
    name: 'sync_event',
    description: 'Add, rename or remove a named sync event (e.g. "Prop start", "Touchdown"). Removing deletes its markers.',
    inputSchema: obj({ op: en(['add', 'rename', 'remove'], 'Operation'), event: str('Event id or name (rename/remove).'), name: str('Name (add) or new name (rename).') }, ['op']),
  },
  {
    name: 'set_marker',
    description: 'Place a sync event on a stream at a time (the Sync tab\'s M). The event is created if the name is new. snap moves it to the nearest edge like the S key: audio onset for a video, mid-rise of snap_source (default: ESC RPM, else IMU accel magnitude) for a log. Returns the solved sync for that stream. Physical events on video (prop spinning) pair with RPM/vibration, not the throttle command.',
    inputSchema: obj({
      stream: STREAM,
      event: str('Event id or name.'),
      t: TIME,
      time: en(['local', 'master'], 'Clock of t: local (default; the stream\'s own time) or master.'),
      snap: bool('Snap to the nearest edge/onset within ±1.5 s.'),
      snap_source: str('Log only: channel/expression to snap on.'),
    }, ['stream', 'event', 't']),
  },
  {
    name: 'remove_marker',
    description: 'Remove one event\'s marker from a stream.',
    inputSchema: obj({ stream: STREAM, event: str('Event id or name.') }, ['stream', 'event']),
  },
  {
    name: 'set_sync_options',
    description: 'Per-stream sync options: make it the reference, offset-only (no drift), nudge (extra seconds added after solving: ±1 frame = ±1/fps), or a hand-placed offset (master = local + offset; what dragging a clip does; null clears). Align points override a hand offset.',
    inputSchema: obj({
      stream: STREAM, reference: bool('Make this the reference stream.'), offset_only: bool('Solve offset only.'),
      nudge: num('Seconds.'), offset: { type: ['number', 'null'], description: 'Hand-placed offset in seconds, or null.' },
    }, ['stream']),
  },
  {
    name: 'set_trim',
    description: 'Session trim in master time (one range for every stream; outside it is cut from Review, export, Pack & Go and compression). null clears. Needs every stream lined up.',
    inputSchema: obj({ range: { anyOf: [RANGE, { type: 'null' }], description: 'Range or null.' } }, ['range']),
  },
  {
    name: 'find_onsets', readOnly: true,
    description: 'Candidate sync events in a stream, instead of listening/watching: for a video, sound onsets in its audio (motor start, impacts); for a log, rising/falling crossings of a channel or expression (steps, spin-up). Returns times with strength, strongest first.',
    inputSchema: obj({
      stream: STREAM, range: RANGE,
      time: en(['local', 'master'], 'Clock of range and results (default local).'),
      source: str('Log only: channel/expression (default: ESC RPM, else IMU accel magnitude).'),
      level: num('Log only: absolute level to cross (default: halfway between the 5th and 95th percentile).'),
      direction: en(['rising', 'falling', 'both'], 'Log only (default rising).'),
      min_gap: num('Seconds between onsets (default 1).'),
      max: int('Most results (default 20).'),
    }, ['stream']),
  },
  {
    name: 'audio_envelope', readOnly: true,
    description: 'A video\'s audio loudness over a range (RMS per bucket, linear 0–1 and dBFS), decimated to points, as CSV. For reasoning about the soundtrack.',
    inputSchema: obj({ stream: STREAM, range: RANGE, time: en(['local', 'master'], 'Clock (default local).'), points: int('Buckets (default 200, max 2000).') }, ['stream']),
  },
  {
    name: 'video_frames', readOnly: true,
    description: 'Exact video frames as one image (a labelled contact sheet when several), with the stream\'s adjustments. To confirm what happens at a time: prop spinning, wheels off, a flash. Up to 16 frames.',
    inputSchema: obj({
      stream: STREAM, times: arr({ type: ['number', 'string'] }, 'Times (see time).', { minItems: 1, maxItems: 16 }),
      time: en(['local', 'master'], 'Clock of times (default local).'),
      width: int('Width of each frame in pixels (default 640 for one, 360 for several).'),
    }, ['stream', 'times']),
  },

  // ---------------------------------------------------------------- data & analysis
  {
    name: 'log_info', readOnly: true,
    description: 'A log\'s facts: vehicle, firmware, board, time range, armed spans (flights), flight-mode spans, home, mission, embedded files, message types, parser diagnostics. Times in master seconds (and local).',
    inputSchema: obj({ stream: STREAM }),
  },
  {
    name: 'list_channels', readOnly: true,
    description: 'Find channels. With query: fuzzy search like the channel picker ("att rol" → ATT.Roll), returning id, unit, label, rate, sample count. Without: every message type with its fields (compact).',
    inputSchema: obj({ stream: STREAM, query: str('Fuzzy search text.'), limit: int('Most results (default 40).') }),
  },
  {
    name: 'get_series', readOnly: true, writes: 'out',
    description: 'Values of channels/expressions over a range. mode grid (default): every item on one evenly spaced time grid (points, or hz) as a CSV table, plus each item\'s true min/max so spikes are never missed. mode minmax: per bucket min and max per item. mode raw: the samples themselves (capped by limit). out writes the full result to a CSV file instead of returning it.',
    inputSchema: obj({
      items: ITEMS, range: RANGE,
      mode: en(['grid', 'minmax', 'raw'], 'Default grid.'),
      points: int('Grid points / buckets (default 200, max 5000 inline).'),
      hz: num('Grid rate instead of points.'),
      limit: int('raw: most samples per item (default 5000).'),
      time: en(['master', 'local'], 'Clock (default master).'),
      out: PATH_OUT('a CSV'), overwrite: OVERWRITE,
    }, ['items']),
  },
  {
    name: 'value_at', readOnly: true,
    description: 'Values of items at given times (interpolated, or held).',
    inputSchema: obj({ items: ITEMS, times: arr(TIME, 'Times.', { minItems: 1 }), mode: en(['interp', 'hold'], 'Default interp.'), time: en(['master', 'local'], 'Clock (default master).') }, ['items', 'times']),
  },
  {
    name: 'stats', readOnly: true,
    description: 'Range statistics for every item × range in one call: mean, std dev, min and max with their times, sample count, duration — the graph\'s stats table, for any channels and expressions.',
    inputSchema: obj({ items: ITEMS, ranges: arr(RANGE, 'Ranges (default: the visible domain).'), time: en(['master', 'local'], 'Clock (default master).') }, ['items']),
  },
  {
    name: 'find_intervals', readOnly: true,
    description: 'Where a condition holds: time intervals where an expression is true (non-zero), e.g. "CTUN.ThO > 50", "abs(ATT.Roll - ATT.DesRoll) > 10", "POS.RelHomeAlt > 5 && ARSP.Airspeed > 12". Short gaps merge; short intervals drop.',
    inputSchema: obj({
      condition: str('Expression (true = non-zero).'), stream: STREAM, range: RANGE,
      min_duration: num('Drop intervals shorter than this (s, default 0).'),
      merge_gap: num('Merge intervals closer than this (s, default 0).'),
      time: en(['master', 'local'], 'Clock (default master).'),
      max: int('Most intervals (default 100).'),
    }, ['condition']),
  },
  {
    name: 'check_expression', readOnly: true,
    description: 'Validate an expression (errors with position and "did you mean") and summarise its result: samples, time span, min/max/mean. Functions: abs sqrt exp log log10 sin cos tan asin acos atan atan2 hypot min max clamp round floor ceil deriv integrate lowpass(x,hz) highpass(x,hz) movavg(x,s) median(x,s) delay(x,s) hold dt deg rad wrap180 wrap360; constants pi e g; t = time.',
    inputSchema: obj({ src: str('Expression.'), stream: STREAM }, ['src']),
  },
  {
    name: 'named_expressions',
    description: 'Named expressions of the session (usable like channels everywhere, saved with the workspace): list, set (define or change) or remove.',
    inputSchema: obj({ op: en(['list', 'set', 'remove'], 'Operation'), name: str('Name (letters, digits, _).'), src: str('Expression (set).') }, ['op']),
  },
  {
    name: 'messages', readOnly: true,
    description: 'The Messages table: MSG, ERR, EV, ARM and MODE entries of a log plus sync events, in time order, filterable.',
    inputSchema: obj({
      stream: STREAM, kinds: arr(en(['MSG', 'ERR', 'EV', 'ARM', 'MODE', 'SYNC'], 'Kind'), 'Kinds to keep (default all).'),
      query: str('Text filter (case-insensitive).'), range: RANGE, limit: int('Most rows (default 200).'),
    }),
  },
  {
    name: 'params', readOnly: true, writes: 'out',
    description: 'Parameters: values at a time (default the playhead), the non-default filter (fastest way to see how the airframe is set up), a name filter, or the in-flight change list. out writes the values as a .param file.',
    inputSchema: obj({
      stream: STREAM, at: TIME, non_default: bool('Only parameters that differ from their default.'),
      query: str('Name filter: substring, or a regex like ^RC\\d+_'), changes: bool('Return the change list instead.'),
      housekeeping: bool('Changes: include auto-updated params (BARO1_GND_PRESS, STAT_RUNTIME, …).'),
      limit: int('Most rows (default 500).'), out: PATH_OUT('a .param file'), overwrite: OVERWRITE,
    }),
  },
  {
    name: 'embedded_files', readOnly: true, writes: 'out',
    description: 'Files ArduPilot embedded in the log (hwdef.dat, defaults.parm, …): list them, read one (text), or save one to out.',
    inputSchema: obj({ stream: STREAM, name: str('File name.'), out: PATH_OUT('the file'), overwrite: OVERWRITE }),
  },
  {
    name: 'flight_overview', readOnly: true,
    description: 'Standard flight summary in one call, one row per flight (arm → disarm) per log: duration, max altitude, airspeed and ground speed, distance from home, battery used (mAh, Wh), max current, min voltage, vibration and clipping, GPS satellites/HDOP, RPM, errors and failsafe messages, mode timeline. The usual first step of "analyse this flight".',
    inputSchema: obj({ streams: arr({ type: 'string' }, 'Logs (default all).') }),
  },
  {
    name: 'compare', readOnly: true,
    description: 'Compare flights: the same items on several logs over a range defined per log in its own time by anchors (e.g. ["armed+0","armed+60"], "mode:AUTO#1", "flight#2"). Returns stats side by side, and with points, series aligned on each range start (t = seconds from it).',
    inputSchema: obj({
      items: ITEMS, streams: arr({ type: 'string' }, 'Logs (default all).'), range: RANGE,
      points: int('Also return aligned series with this many points (default 0: stats only).'),
    }, ['items']),
  },
  {
    name: 'export_csv', writes: 'path',
    description: 'Write a CSV like the graph\'s Export: time_s (master) then one column per item named "ATT.Roll [deg]". Time base: fastest (timestamps of the fastest item, others interpolated; default), fixed (hz), or union (every timestamp).',
    inputSchema: obj({
      items: ITEMS, range: RANGE, timebase: en(['fastest', 'fixed', 'union'], 'Default fastest.'), hz: num('Rate for fixed.'),
      path: PATH_OUT('the CSV'), overwrite: OVERWRITE,
    }, ['items', 'path']),
  },

  // ---------------------------------------------------------------- windows
  {
    name: 'list_windows', readOnly: true,
    description: 'Review windows: id, type (map3d, video, graph, messages, params, adi, summary), title, where (grid, floating, popout), whether visible, config (graph lines, map camera, …) and overlays.',
    inputSchema: obj({}),
  },
  {
    name: 'add_window',
    description: 'Add a Review window. type: graph, map3d, video, adi (horizon), messages, params, summary (the flight summary). Optional config (as configure_window), position next to another window, float or pop out. Returns its id.',
    inputSchema: obj({
      type: en(['graph', 'map3d', 'video', 'adi', 'messages', 'params', 'summary'], 'Window type'),
      config: anyObj('Initial config, as configure_window.'),
      title: str('Tab title.'),
      next_to: str('Window id to place it beside.'),
      direction: en(['left', 'right', 'above', 'below', 'within'], 'Where relative to next_to (default right; within = same tab group).'),
      float: bool('Float over the grid.'), popout: bool('Pop out into its own OS window.'),
    }, ['type']),
  },
  {
    name: 'close_window', destructive: true,
    description: 'Close a Review window.',
    inputSchema: obj({ window: WINDOW }, ['window']),
  },
  {
    name: 'arrange_window',
    description: 'Move a window: pop out to its own OS window, float, dock back into the grid, bring to front, resize, or rename.',
    inputSchema: obj({
      window: WINDOW, action: en(['popout', 'float', 'dock', 'activate'], 'Action (optional).'),
      width: int('Pixels.'), height: int('Pixels.'), title: str('New title.'),
    }, ['window']),
  },
  {
    name: 'configure_window',
    description: 'Change a window\'s settings (only fields given change). graph: {series: [lines], mode_bands, follow: {before, after} | null (rolling window around the playhead)}; map3d: {camera: free|follow|chase|top, alt: relative|amsl}; adi: {speed: channel, alt: channel}; video: {stream, muted, zoom: {s, x, y} (scale ≥ 1; x, y = top-left of the view, 0–1) | null}.',
    inputSchema: obj({ window: WINDOW, config: anyObj('Settings for the window type.') }, ['window', 'config']),
  },
  {
    name: 'graph_series',
    description: 'Edit a graph\'s lines: add (append), remove (by id/expression or index), update (match by id or index, change color/axis/visible/name/unit/shift), or set (replace all). Unknown channels are flagged, not fatal.',
    inputSchema: obj({
      window: WINDOW, op: en(['add', 'remove', 'update', 'set'], 'Operation'),
      series: arr(SERIES_SPEC, 'Lines (add/set/update).'),
      match: arr({ type: ['string', 'integer'] }, 'remove/update: line ids or indexes (update without match uses series[i].id).'),
    }, ['window', 'op']),
  },
  {
    name: 'graph_presets',
    description: 'Graph presets: list (built-in and saved), apply one to a graph (replace or add), save a graph as a preset, delete, import from a JSON file, export to a JSON file.',
    inputSchema: obj({
      op: en(['list', 'apply', 'save', 'delete', 'import', 'export'], 'Operation'),
      window: WINDOW, name: str('Preset name.'), mode: en(['replace', 'add'], 'apply: replace the lines (default) or add them.'),
      path: str('import: absolute path to read; export: absolute path to write.'), overwrite: OVERWRITE,
    }, ['op']),
  },
  {
    name: 'overlays',
    description: 'Overlay widgets on a Map, Video, Graph or Horizon window: readouts (lines of values), a horizon (HUD), pilot sticks. op list | add | replace (all) | update (by id, fields given) | remove (by id).',
    inputSchema: obj({
      window: WINDOW, op: en(['list', 'add', 'replace', 'update', 'remove'], 'Operation'),
      items: arr(OVERLAY_ITEM, 'Widgets (add/replace/update).'), ids: arr({ type: 'string' }, 'remove: overlay ids.'),
    }, ['window', 'op']),
  },
  {
    name: 'readout_presets',
    description: 'Readout presets (Propulsion, Flight state, Radio, and saved ones): list, apply to a readout (replace or add lines; a new readout is made when overlay is omitted), save a readout\'s lines, delete.',
    inputSchema: obj({
      op: en(['list', 'apply', 'save', 'delete'], 'Operation'), window: WINDOW, overlay: str('Readout overlay id.'),
      name: str('Preset name.'), mode: en(['replace', 'add'], 'apply (default replace).'),
    }, ['op']),
  },
  {
    name: 'playback',
    description: 'Playhead: seek to a time, step (seconds or exact video frames), play/pause, speed (0.1–8). Playing loops inside the selection.',
    inputSchema: obj({
      seek: TIME, step: obj({ unit: en(['s', 'frame'], 'Unit'), n: num('Count (negative = back).') }, ['unit', 'n']),
      play: bool('Play (true) or pause.'), speed: num('Playback speed.'),
    }),
  },
  {
    name: 'set_selection',
    description: 'Global time selection (what dragging on a graph does): graphs show its stats, export defaults to it, playback loops in it. null clears.',
    inputSchema: obj({ range: { anyOf: [RANGE, { type: 'null' }], description: 'Range or null.' } }, ['range']),
  },
  {
    name: 'set_crop',
    description: 'Workspace crop (right-drag on a timeline): every window shows only this range. null clears.',
    inputSchema: obj({ range: { anyOf: [RANGE, { type: 'null' }], description: 'Range or null.' } }, ['range']),
  },
  {
    name: 'render_window', readOnly: true, writes: 'path',
    description: 'Draw one window (graph, map3d, video, adi) with its overlays at an exact time, at a chosen size, as an image — through the export path. path also saves it as a PNG (report images). The playhead is moved for the render and put back.',
    inputSchema: obj({
      window: WINDOW, t: TIME, width: int('Pixels (default 1280).'), height: int('Pixels (default: the window\'s shape).'),
      path: PATH_OUT('a PNG'), overwrite: OVERWRITE, return_image: bool('Return the image (default true).'),
    }, ['window']),
  },

  // ---------------------------------------------------------------- video export
  {
    name: 'get_export_plan', readOnly: true,
    description: 'The Export tab\'s plan: views (window id, box 0–1, fit), range, speed zones, format, size, fps, GIF settings, audio source, crop flag, output duration; plus the windows that can be exported.',
    inputSchema: obj({}),
  },
  {
    name: 'set_export_plan',
    description: 'Set the export plan (fields given change). views: [{window, rect:{x,y,w,h} 0–1, fit: fit|fill}] drawn back to front; or windows + layout (screen | grid | pip) to lay them out. zones: speed zones [{from, to, speed}]. GIF ≤ 10 s.',
    inputSchema: obj({
      windows: arr({ type: 'string' }, 'Window ids, laid out by layout.'), layout: en(['screen', 'grid', 'pip'], 'Layout preset (default grid).'),
      views: arr(obj({ window: WINDOW, rect: obj({ x: num('0–1'), y: num('0–1'), w: num('0–1'), h: num('0–1') }), fit: en(['fit', 'fill'], 'Default fit') }, ['window', 'rect']), 'Exact views.'),
      range: RANGE, use_crop: bool('Range follows the workspace crop.'),
      zones: arr(obj({ from: TIME, to: TIME, speed: num('0.1–8') }, ['from', 'to', 'speed']), 'Speed zones.'),
      format: en(['mp4', 'gif'], 'Format'), res: en(['720p', '1080p', '4K', 'Square 1080', 'Vertical 1080', 'custom'], 'MP4 size'),
      width: int('custom width'), height: int('custom height'), fps: int('MP4 fps (24–60)'),
      gif_width: { type: 'integer', enum: [480, 640, 800], description: 'GIF width' }, gif_fps: int('GIF fps (10–20)'),
      audio: str('Video stream whose audio goes in, or "" for none.'),
    }),
  },
  {
    name: 'preview_export', readOnly: true,
    description: 'The export composite frame at a time (default the range start), as the Export preview draws it.',
    inputSchema: obj({ t: TIME, width: int('Image width (default 1280).') }),
  },
  {
    name: 'run_export', writes: 'path',
    description: `Render the export plan to an MP4 or GIF file. ${JOB_NOTE}`,
    inputSchema: obj({ path: PATH_OUT('the .mp4 or .gif'), overwrite: OVERWRITE }, ['path']),
  },

  // ---------------------------------------------------------------- workspace
  {
    name: 'workspace_new', where: 'main', destructive: true,
    description: 'Start an empty session. Refuses when there are unsaved changes unless discard is true.',
    inputSchema: obj({ discard: bool('Throw away unsaved changes.') }),
  },
  {
    name: 'workspace_open', where: 'main', reads: 'path', destructive: true,
    description: 'Open a .hlws workspace or .hlpack pack (the window reloads into it). Refuses when there are unsaved changes unless discard is true. Returns the session overview once loaded.',
    inputSchema: obj({ path: str('Absolute path.'), discard: bool('Throw away unsaved changes.') }, ['path']),
  },
  {
    name: 'workspace_save', writes: 'path',
    description: 'Save the session (Ctrl+S): to its current file, or to path (.hlws; Save As). Saving to the open .hlpack updates it in place.',
    inputSchema: obj({ path: PATH_OUT('the .hlws'), overwrite: OVERWRITE }),
  },
  {
    name: 'pack_estimate', readOnly: true,
    description: 'Pack & Go size estimate per file for a video mode: full (originals), trim (stream copy cut to the selection or log span), reencode (720p H.264).',
    inputSchema: obj({ mode: en(['full', 'trim', 'reencode'], 'Video mode (default full).'), include_maps: bool('Include map areas over the flights (default true).') }),
  },
  {
    name: 'pack', writes: 'path',
    description: `Pack & Go: write the session and every file it needs into one .hlpack. ${JOB_NOTE}`,
    inputSchema: obj({
      path: PATH_OUT('the .hlpack'), overwrite: OVERWRITE,
      mode: en(['full', 'trim', 'reencode'], 'Video mode (default full).'), include_maps: bool('Default true.'),
    }, ['path']),
  },

  // ---------------------------------------------------------------- maps
  {
    name: 'map_cache', network: true,
    description: `Offline map cache: list areas, estimate or download an area (around a log's flight track + margin, or a bbox; the only network use), cancel a download, delete an area. download ${JOB_NOTE}`,
    inputSchema: obj({
      op: en(['list', 'estimate', 'download', 'cancel', 'delete'], 'Operation'),
      stream: STREAM, margin_m: num('Margin around the track (default 2000 m).'),
      bbox: arr({ type: 'number' }, '[west, south, east, north] degrees (instead of a track).', { minItems: 4, maxItems: 4 }),
      name: str('Area name.'), id: str('Area id (cancel/delete/resume).'),
      provider: en(['usgs', 'custom'], 'Imagery (default usgs).'), custom_url: str('XYZ template for custom.'),
      imagery_max_zoom: int('Default 16.'), terrain: bool('Default true.'), terrain_max_zoom: int('Default 15.'),
    }, ['op']),
  },

  // ---------------------------------------------------------------- jobs
  {
    name: 'job_status', readOnly: true,
    description: 'Progress and result of long jobs (export, pack, compress, map download). Without job: all jobs. wait_s blocks until the job ends or that many seconds pass (max 110).',
    inputSchema: obj({ job: str('Job id.'), wait_s: num('Seconds to wait for it to finish.') }),
  },
  {
    name: 'cancel_job',
    description: 'Cancel a running job.',
    inputSchema: obj({ job: str('Job id.') }, ['job']),
  },
];

export const TOOL_BY_NAME: Record<string, ToolDef> = Object.fromEntries(TOOLS.map((t) => [t.name, t]));

/** tools/list entries (MCP). */
export function listTools(): { name: string; description: string; inputSchema: Schema; annotations: Schema }[] {
  return TOOLS.map((t) => ({
    name: t.name, description: t.description, inputSchema: t.inputSchema,
    annotations: { readOnlyHint: !!t.readOnly && !t.writes, destructiveHint: !!t.destructive, openWorldHint: !!t.network },
  }));
}

export const MCP_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

export const MCP_INSTRUCTIONS = `HuskyLog reviews ArduPilot flight tests: DataFlash logs (.bin) and ground videos, synced on one timeline. These tools drive the HuskyLog window the user has open; they see what you do.
- Start with session. Streams have ids (log1, vid1…); the first log is the default for everything.
- Times are master seconds (the session timeline; 0 = the reference log's clock) unless a tool says local. Anywhere a time is taken you may write "m:ss.s" or anchors: armed#1, disarmed#1, mode:AUTO#2, mode:AUTO#2.end, event:Touchdown, start, end, plus offsets ("armed#1+30"). Ranges: [from, to] or armed#1 / flight#1 / mode:FBWA#1 / selection / crop / all.
- Items are channels (ATT.Roll, IMU[1].AccZ), named expressions or any expression; prefix log2: for another log.
- Analyse with data tools (flight_overview, stats, get_series, find_intervals, value_at, compare) — they are cheaper than screenshots. Build windows (add_window, configure_window, graph_series, overlays) when the user should see something, then check with screenshot or render_window.
- Sync: find_onsets / audio_envelope / video_frames to find events, set_marker to place them, get_sync to read residuals (aim for < 1 frame).
- Write-ups: flight_summary holds the markdown summary of the flight; timeline_markers names moments on the timeline (not the sync markers).
- Long jobs (run_export, pack, compress_video, map download) return a job id: job_status with wait_s.
- Output paths must be absolute; existing files are never replaced unless overwrite is true. Unsaved work is never discarded unless discard is true.`;

/** Server info (MCP initialize). */
export const MCP_SERVER_NAME = 'huskylog';
