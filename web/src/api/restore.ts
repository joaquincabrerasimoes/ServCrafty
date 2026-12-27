import { api, uploadPieces } from './client';
import type { Server, ServerJob, ServerType } from './types';

/** What a complete backup contains, before a server is created from it. */
export interface RestorePreview {
  name: string;
  type: ServerType;
  gameId: string | null;
  mcVersion: string;
  createdAt: string;
  memoryMb: number;
  cpu: number;
  diskMb: number | null;
  schedules: number;
  webhooks: number;
  bluemap: boolean;
  includesGame: boolean;
}
export interface RestoreOptions {
  name?: string;
  memoryMb?: number;
  cpu?: number;
  diskMb?: number | null;
}
type Started = { server: Server; job: ServerJob };

const up = (id: string) => `/servers/restore/uploads/${id}`;
const stored = (id: string, bid: string) => `/servers/${encodeURIComponent(id)}/backups/${encodeURIComponent(bid)}/restore-new`;

export const restoreApi = {
  upload: (uploadId: string, file: File, onProgress: (bytes: number) => void, signal: AbortSignal) => uploadPieces(up(uploadId), file, { onProgress, signal }),
  previewUpload: (uploadId: string) => api.get<RestorePreview>(up(uploadId)),
  discardUpload: (uploadId: string) => api.del<void>(up(uploadId)),
  fromUpload: (uploadId: string, opts: RestoreOptions) => api.post<Started>(up(uploadId), opts),
  previewBackup: (id: string, bid: string) => api.get<RestorePreview>(stored(id, bid)),
  fromBackup: (id: string, bid: string, opts: RestoreOptions) => api.post<Started>(stored(id, bid), opts),
  /** Resolves with the notes when the new server is complete; rejects when it failed (the server is gone then). */
  wait: async (jobId: string): Promise<string[]> => {
    for (;;) {
      const { job } = await api.get<{ job: ServerJob }>(`/servers/restore/jobs/${jobId}`);
      if (job.state === 'failed') throw new Error(job.error ?? 'failed');
      if (job.state === 'done') return job.notes;
      await new Promise((r) => setTimeout(r, 1500));
    }
  },
};
