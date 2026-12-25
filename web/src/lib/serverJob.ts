import { useEffect, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { serversApi } from '@/api';
import type { ServerJob } from '@/api/types';
import { qk } from './queries';

/** Latest background job of a server, followed closely while it runs. */
export function useServerJob(id: string, enabled = true) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: qk.serverSub(id, 'job'),
    queryFn: () => serversApi.job(id),
    enabled,
    refetchInterval: (query) => (query.state.data?.state === 'running' ? 1500 : 15_000),
  });
  const state = q.data?.state;
  const before = useRef(state);
  useEffect(() => {
    // Version, type, mods and backups may all be different now.
    if (before.current === 'running' && state && state !== 'running') void qc.invalidateQueries({ queryKey: qk.servers });
    before.current = state;
  }, [state, qc]);
  return q.data ?? null;
}

/** Resolves when the server's running job has ended; rejects when it failed. */
export async function waitForJob(id: string): Promise<ServerJob | null> {
  for (;;) {
    const job = await serversApi.job(id);
    if (job?.state === 'failed') throw new Error(job.error ?? 'failed');
    if (job?.state !== 'running') return job;
    await new Promise((r) => setTimeout(r, 1500));
  }
}
