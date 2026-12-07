import { AgentError, clampInt, num, ok, r6, str, type Args } from './util';

/**
 * Long-running MCP jobs (export, pack, compress, map download): start returns
 * at once with an id; job_status reports progress and can wait.
 */
export interface Job {
  id: string;
  kind: string;
  state: 'running' | 'done' | 'error' | 'cancelled';
  progress: number;
  detail: string;
  result?: unknown;
  error?: string;
  started: number;
  ended?: number;
  cancel: () => void;
}

const jobs = new Map<string, Job>();
const waiters = new Map<string, (() => void)[]>();
let n = 0;

export function startJob(kind: string, run: (job: Job, signal: { cancelled: boolean }) => Promise<unknown>, onCancel?: () => void): Job {
  const signal = { cancelled: false };
  const job: Job = {
    id: `job${++n}`, kind, state: 'running', progress: 0, detail: 'starting', started: Date.now(),
    cancel: () => { signal.cancelled = true; onCancel?.(); },
  };
  jobs.set(job.id, job);
  void run(job, signal).then(
    (result) => { job.state = signal.cancelled ? 'cancelled' : 'done'; job.result = result; job.progress = signal.cancelled ? job.progress : 1; },
    (e: unknown) => { job.state = signal.cancelled ? 'cancelled' : 'error'; job.error = e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(e); },
  ).finally(() => {
    job.ended = Date.now();
    for (const w of waiters.get(job.id) ?? []) w();
    waiters.delete(job.id);
  });
  return job;
}

export const runningJobs = () => [...jobs.values()].filter((j) => j.state === 'running').map(view);

function view(j: Job) {
  const elapsed = ((j.ended ?? Date.now()) - j.started) / 1000;
  const eta = j.state === 'running' && j.progress > 0.02 ? (elapsed / j.progress) * (1 - j.progress) : null;
  return {
    job: j.id, kind: j.kind, state: j.state, progress: r6(j.progress), detail: j.detail,
    elapsed_s: Math.round(elapsed), ...(eta !== null ? { eta_s: Math.round(eta) } : {}),
    ...(j.result !== undefined ? { result: j.result } : {}), ...(j.error ? { error: j.error } : {}),
  };
}

export const startedJob = (j: Job, extra: Record<string, unknown> = {}) =>
  ok({ job: j.id, kind: j.kind, state: j.state, ...extra, next: `job_status {"job":"${j.id}","wait_s":60}` });

export async function jobStatus(a: Args) {
  const id = str(a, 'job');
  if (!id) return ok({ jobs: [...jobs.values()].map(view) });
  const j = jobs.get(id);
  if (!j) throw new AgentError(`No job "${id}".`);
  const wait = clampInt(num(a, 'wait_s'), 0, 0, 110);
  if (wait > 0 && j.state === 'running') {
    await new Promise<void>((res) => {
      const t = setTimeout(res, wait * 1000);
      const list = waiters.get(id) ?? [];
      list.push(() => { clearTimeout(t); res(); });
      waiters.set(id, list);
    });
  }
  return ok(view(j));
}

export async function cancelJob(a: Args) {
  const id = str(a, 'job');
  const j = id ? jobs.get(id) : undefined;
  if (!j) throw new AgentError(`No job "${id ?? ''}".`);
  if (j.state !== 'running') return ok({ ...view(j), note: 'It had already ended.' });
  j.cancel();
  return ok({ job: j.id, cancelling: true });
}
