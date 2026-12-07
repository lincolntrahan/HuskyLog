import { create } from 'zustand';
import type { McpCallResult, McpState } from '../../../shared/ipc';
import { TimeSpecError } from '@core/agent/time';
import { AgentError, type Args } from './util';
import * as data from './data';
import * as streams from './streams';
import * as windows from './windows';
import * as output from './output';
import { cancelJob, jobStatus } from './jobs';

/**
 * Renderer side of the MCP server (docs/MCP.md): runs the tools the host
 * forwards, against the same stores and functions the UI uses.
 */

type Tool = (a: Args) => Promise<McpCallResult>;

const TOOLS: Record<string, Tool> = {
  session: windows.session,
  flight_summary: windows.flightSummary,
  timeline_markers: windows.timelineMarkers,
  set_tab: windows.setTab,
  screenshot: windows.screenshot,
  add_files: streams.addFiles,
  remove_stream: streams.removeStreamTool,
  locate_missing: streams.locateMissing,
  adjust_video: streams.adjustVideo,
  compress_video: streams.compressVideo,
  auto_compress: streams.autoCompress,
  get_sync: streams.getSync,
  sync_event: streams.syncEvent,
  set_marker: streams.setMarker,
  remove_marker: streams.removeMarker,
  set_sync_options: streams.setSyncOptions,
  set_trim: streams.setTrim,
  find_onsets: streams.findOnsets,
  audio_envelope: streams.audioEnvelope,
  video_frames: streams.videoFrames,
  log_info: data.logInfo,
  list_channels: data.listChannels,
  get_series: data.getSeries,
  value_at: data.valueAt,
  stats: data.stats,
  find_intervals: data.findIntervals,
  check_expression: data.checkExpr,
  named_expressions: data.namedExpressions,
  messages: data.messages,
  params: data.params,
  embedded_files: data.embeddedFiles,
  flight_overview: data.flightOverview,
  compare: data.compare,
  export_csv: data.exportCsv,
  list_windows: windows.listWindows,
  add_window: windows.addWindowTool,
  close_window: windows.closeWindow,
  arrange_window: windows.arrangeWindow,
  configure_window: windows.configureWindow,
  graph_series: windows.graphSeries,
  graph_presets: windows.graphPresets,
  overlays: windows.overlays,
  readout_presets: windows.readoutPresets,
  playback: windows.playback,
  set_selection: windows.setSelection,
  set_crop: windows.setCrop,
  render_window: windows.renderWindow,
  get_export_plan: output.getExportPlan,
  set_export_plan: output.setExportPlan,
  preview_export: output.previewExport,
  run_export: output.runExportTool,
  workspace_save: output.workspaceSave,
  pack_estimate: output.packEstimate,
  pack: output.packTool,
  map_cache: output.mapCache,
  job_status: jobStatus,
  cancel_job: cancelJob,
};

/** Implemented tool names (the e2e harness checks them against the shared list). */
export const agentToolNames = () => Object.keys(TOOLS);

/** Claude connection state for the status bar and File menu. */
export const useClaude = create<McpState>(() => ({ enabled: false, clients: 0, busy: null, last: null }));

const clean = (m: string) => m.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

async function run(name: string, args: Args): Promise<McpCallResult> {
  const tool = TOOLS[name];
  if (!tool) return { content: [{ type: 'text', text: `HuskyLog doesn't implement ${name} in this window.` }], isError: true };
  try {
    return await tool(args ?? {});
  } catch (e) {
    const known = e instanceof AgentError || e instanceof TimeSpecError;
    const msg = e instanceof Error ? clean(e.message) : String(e);
    if (!known) console.warn(`[mcp] ${name} failed`, e);
    return { content: [{ type: 'text', text: msg }], isError: true };
  }
}

let installed = false;
/** Starts answering tool calls (call once the session is up). */
export function installAgent(): void {
  if (installed) return;
  installed = true;
  window.huskylog.onMcpCall(({ id, name, args }) => {
    void run(name, args).then((r) => window.huskylog.mcpResult(id, r));
  });
  window.huskylog.onMcpState((s) => useClaude.setState(s));
  void window.huskylog.mcpState().then((s) => useClaude.setState(s));
  window.huskylog.mcpReady();
}
