import crypto from 'node:crypto';
import { conflict, errorMessage } from '../lib/errors.js';

/**
 * Long-running work on a server (duplicating it, changing its version or type, a backup, creating it from one) that outlives the HTTP request.
 * Kept in memory: the panel is one process, and a job does not survive its restart.
 */
export type JobKind = 'duplicate' | 'change' | 'backup' | 'restore';
export type JobStep = 'copying' | 'stopping' | 'backup' | 'content' | 'world' | 'image' | 'starting' | 'restoring';

export interface ServerJob {
  id: string;
  kind: JobKind;
  serverId: string;
  /** Duplicate: the new server. */
  targetId: string | null;
  state: 'running' | 'done' | 'failed';
  step: JobStep | null;
  error: string | null;
  /** Things that were skipped or need attention, as English text. */
  notes: string[];
  startedAt: string;
  finishedAt: string | null;
}

export interface JobContext {
  step(s: JobStep): void;
  note(text: string): void;
}

const latest = new Map<string, ServerJob>();

export const jobOf = (serverId: string): ServerJob | null => latest.get(serverId) ?? null;

function activeJob(serverId: string): ServerJob | null {
  for (const j of latest.values()) if (j.state === 'running' && (j.serverId === serverId || j.targetId === serverId)) return j;
  return null;
}

/** Refuses anything that would disturb a running job (another job, deleting, changing settings). */
export function assertNoJob(serverId: string): void {
  if (activeJob(serverId)) throw conflict('The server is being copied, backed up or changed right now. Wait until that is done', 'server_busy');
}

/** A server may keep running, and be started, while it is copied or backed up; not while it is changed or is itself the copy. */
export function assertMayStart(serverId: string): void {
  const j = activeJob(serverId);
  if (j && !((j.kind === 'duplicate' || j.kind === 'backup') && j.serverId === serverId)) assertNoJob(serverId);
}

/** Starts `fn` in the background. The returned job object is updated while it runs; `done` never rejects. */
export function startJob(
  kind: JobKind,
  serverId: string,
  targetId: string | null,
  fn: (ctx: JobContext) => Promise<void>,
): { job: ServerJob; done: Promise<void> } {
  assertNoJob(serverId);
  const job: ServerJob = {
    id: crypto.randomUUID(),
    kind,
    serverId,
    targetId,
    state: 'running',
    step: null,
    error: null,
    notes: [],
    startedAt: new Date().toISOString(),
    finishedAt: null,
  };
  latest.set(serverId, job);
  const end = (state: 'done' | 'failed', error: string | null) => {
    job.state = state;
    job.error = error;
    job.finishedAt = new Date().toISOString();
  };
  const done = fn({ step: (s) => void (job.step = s), note: (t) => void job.notes.push(t) }).then(
    () => end('done', null),
    (err: unknown) => end('failed', errorMessage(err)),
  );
  return { job, done };
}
