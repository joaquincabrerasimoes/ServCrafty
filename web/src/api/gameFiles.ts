import { api, uploadPieces } from './client';

/** GET /servers/:id/game-files */
export interface GameFilesOverview {
  /** `dir`: folder of the user's own mods and settings; `folders`: what is in it. */
  game: { name: string; version: string; dir: string; folders: string[] };
  /** Which files of the game's folder to send, applied to the lower-case path. */
  patterns: { match: string }[];
  /** Every file the server needs is there. */
  ready: boolean;
  files: { path: string; size: number }[];
  missing: string[];
  language: string | null;
  maps: string[];
  /** Other servers of the user with the same game and all the files; only filled while files are missing. */
  sources: { id: string; name: string }[];
}

const f = (id: string) => `/servers/${encodeURIComponent(id)}/game-files`;
export const gameFilesApi = {
  files: (id: string) => api.get<GameFilesOverview>(f(id)),
  copyFrom: (id: string, from: string) => api.post<{ ok: boolean; files: number }>(`${f(id)}/copy`, { from }),
  upload: (id: string, path: string, file: File, onProgress: (bytes: number) => void, signal: AbortSignal) => uploadPieces(f(id), file, { query: { path }, onProgress, signal }),
};
