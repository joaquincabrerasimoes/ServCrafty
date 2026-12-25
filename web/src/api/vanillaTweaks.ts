import { api, uploadWithProgress } from './client';

export type VtType = 'resourcepacks' | 'datapacks' | 'craftingtweaks';
export interface VtPack {
  id: string;
  name: string;
  description: string;
  version: string | null;
  video: string | null;
  incompatible: string[];
  requires: string[];
}
export interface VtCategory {
  id: string;
  name: string;
  packs: VtPack[];
}
export interface VtInstalled {
  /** Minecraft release line to pick packs for. */
  version: string | null;
  datapacks: { file: string; pack: { id: string; version: string; mc: string } | null }[];
  craftingTweaks: { file: string; mc: string | null; packs: string[] } | null;
  resourcePack: { fileName: string; mc: string | null; packs: string[]; url: string; active: boolean; required: boolean } | null;
}
export interface VtInspected {
  type: VtType;
  version: string | null;
  packs: string[];
}
export interface VtResult extends VtInspected {
  installed: string[];
  removed: string[];
  missing?: string[];
  restartRequired: boolean;
}
type Selection = { type: VtType; version: string; packs: string[] };

const s = (id: string) => `/servers/${encodeURIComponent(id)}/vanilla-tweaks`;

export const vanillaTweaksApi = {
  versions: async () => (await api.get<{ versions: string[] }>('/catalog/vanilla-tweaks/versions')).versions,
  categories: async (type: VtType, version: string) => (await api.get<{ categories: VtCategory[] }>('/catalog/vanilla-tweaks', { type, version })).categories,
  /** Their ad page, leading to the zip with these packs. */
  link: (body: Selection) => api.post<{ adUrl: string; missing: string[] }>('/catalog/vanilla-tweaks/link', body),
  installed: (id: string) => api.get<VtInstalled>(s(id)),
  inspect: (id: string, file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return api.post<VtInspected>(`${s(id)}/inspect`, fd);
  },
  upload: (id: string, file: File, opts: { expect?: { type: VtType; version: string }; remove?: string[]; onProgress?: (f: number) => void } = {}) => {
    const fd = new FormData();
    if (opts.expect) {
      fd.append('type', opts.expect.type);
      fd.append('version', opts.expect.version);
    }
    fd.append('remove', JSON.stringify(opts.remove ?? []));
    fd.append('file', file);
    return uploadWithProgress<VtResult>(`${s(id)}/upload`, fd, { onProgress: opts.onProgress });
  },
  install: (id: string, body: Selection & { remove?: string[] }) => api.post<VtResult>(`${s(id)}/install`, body),
  remove: (id: string, type: VtType, file?: string) => api.del<{ restartRequired: boolean }>(s(id), { type, file }),
};
