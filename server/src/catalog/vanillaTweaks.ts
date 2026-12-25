import { USER_AGENT } from '../config.js';
import { badRequest, notFound, upstream } from '../lib/errors.js';
import { TtlCache } from '../lib/http.js';
import { adSupportedUrl, downloadUrl, isVtVersion, parseCategories, selectionFor, VT_LIST, VT_SITE, type VtCategory, type VtType } from '../lib/vanillaTweaks.js';

/** Their site has no API: these are the requests its own picker makes. Lists are cached to go easy on it. */
const lists = new TtlCache<VtCategory[]>(60 * 60_000);
const versions = new TtlCache<string[]>(6 * 60 * 60_000);

async function ask(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, { ...init, headers: { 'User-Agent': USER_AGENT, ...init.headers }, signal: AbortSignal.timeout(60_000) }).catch((err: unknown) => {
    throw upstream(`vanillatweaks.net could not be reached: ${(err as Error).message}`);
  });
}

/** Minecraft versions their picker offers, newest first. */
export function vtVersions(): Promise<string[]> {
  return versions.get('all', async () => {
    const res = await ask(`${VT_SITE}/picker/datapacks/`);
    const found = res.ok ? [...(await res.text()).matchAll(/class=['"]version-item[^>]*>(\d+\.\d+)</g)].map((m) => m[1]!) : [];
    if (!found.length) throw upstream('vanillatweaks.net did not list its versions');
    return [...new Set(found)];
  });
}

export function vtCategories(type: VtType, version: string): Promise<VtCategory[]> {
  if (!isVtVersion(version)) throw badRequest('Invalid Minecraft version', 'invalid_version');
  return lists.get(`${type}:${version}`, async () => {
    const res = await ask(`${VT_SITE}/assets/resources/json/${version}/${VT_LIST[type]}categories.json`);
    if (res.status === 404) throw notFound(`Vanilla Tweaks has no packs for Minecraft ${version}`, 'vt_version_unavailable');
    if (!res.ok) throw upstream(`vanillatweaks.net responded ${res.status}`);
    const cats = parseCategories(await res.json().catch(() => null));
    if (!cats.length) throw upstream('vanillatweaks.net sent a list that could not be read');
    return cats;
  });
}

/** Has their site put a zip together. `adUrl` leads to it through their ad page. */
export async function prepareDownload(type: VtType, version: string, ids: string[]): Promise<{ zipUrl: string; adUrl: string; missing: string[] }> {
  const { selected, missing } = selectionFor(await vtCategories(type, version), ids);
  if (!Object.keys(selected).length) throw badRequest('None of these packs exist for this version', 'vt_packs_unavailable');
  const res = await ask(`${VT_SITE}/assets/server/zip${type}.php`, { method: 'POST', body: new URLSearchParams({ packs: JSON.stringify(selected), version }) });
  const body = (await res.json().catch(() => null)) as { status?: string; link?: unknown; message?: unknown } | null;
  const zipUrl = body?.status === 'success' ? downloadUrl(body.link) : null;
  if (!zipUrl) throw upstream(`vanillatweaks.net could not prepare the download${typeof body?.message === 'string' ? `: ${body.message.slice(0, 200)}` : ''}`);
  return { zipUrl, adUrl: adSupportedUrl(zipUrl), missing };
}
