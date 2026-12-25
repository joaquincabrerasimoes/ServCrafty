import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { prepareDownload } from '../catalog/vanillaTweaks.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { chownTree, hashFile, readJson, writeJsonAtomic } from '../lib/fsutil.js';
import { gameOf } from '../lib/games.js';
import { downloadFile } from '../lib/http.js';
import { levelNameOf } from '../lib/levelDat.js';
import { parseProperties, serializeProperties } from '../lib/properties.js';
import { assertFileName } from '../lib/safePath.js';
import { isCraftingTweaksFile, parseDatapackName, parseSelectedPacks, type VtType } from '../lib/vanillaTweaks.js';
import { extractZip, listZip, readZipTexts } from '../lib/zip.js';
import { serverDir } from './docker.js';
import { getPublicUrl } from './settings.js';
import type { ServerRow } from './types.js';

const SELECTED = 'Selected Packs.txt';
/** The resource pack is offered to players by the panel; the world never needs it. */
const RP_DIR = '.servcrafty/vanillatweaks';
const RP_FILE = 'resourcepack.zip';

export interface Installed {
  /** Every datapack zip or folder in the world; `pack` is set for those of Vanilla Tweaks. */
  datapacks: { file: string; pack: { id: string; version: string; mc: string } | null }[];
  craftingTweaks: { file: string; mc: string | null; packs: string[] } | null;
  resourcePack: { fileName: string; mc: string | null; packs: string[]; url: string; /** server.properties points to it. */ active: boolean; required: boolean } | null;
}

interface RpState {
  token: string;
  sha1: string;
  fileName: string;
  mc: string | null;
  packs: string[];
}

export const supportsVanillaTweaks = (type: ServerRow['type']) => gameOf(type) === 'minecraft' && type !== 'BEDROCK';

function assertSupported(server: ServerRow): void {
  if (!supportsVanillaTweaks(server.type)) throw badRequest('Vanilla Tweaks is only available for Minecraft Java servers', 'unsupported_game');
}

const datapacksDir = async (server: ServerRow) => path.join(serverDir(server.id), await levelNameOf(serverDir(server.id)), 'datapacks');
const rpState = (id: string) => readJson<RpState | null>(path.join(serverDir(id), RP_DIR, 'resourcepack.json'), null);
const propsFile = (id: string) => path.join(serverDir(id), 'server.properties');
const readProps = async (id: string) => fsp.readFile(propsFile(id), 'utf8').catch(() => '');
const rpPath = (id: string, token: string) => `/api/public/resource-packs/${id}/${token}.zip`;

/** Datapacks of the world made by Vanilla Tweaks for another Minecraft release line than `version`. */
export async function outdatedPacks(server: ServerRow, version: string | null): Promise<string[]> {
  if (!version || !supportsVanillaTweaks(server.type)) return [];
  const { datapacks, craftingTweaks } = await listInstalled(server);
  const out = datapacks.filter((d) => d.pack && d.pack.mc !== version).map((d) => d.pack!.id);
  if (craftingTweaks?.mc && craftingTweaks.mc !== version) out.push('crafting tweaks');
  return out;
}

export async function listInstalled(server: ServerRow): Promise<Installed> {
  assertSupported(server);
  const dir = await datapacksDir(server);
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  const datapacks: Installed['datapacks'] = [];
  let craftingTweaks: Installed['craftingTweaks'] = null;
  for (const e of entries) {
    if (e.isFile() && isCraftingTweaksFile(e.name)) {
      const sel = await readSelected(path.join(dir, e.name));
      craftingTweaks = { file: e.name, mc: sel?.version ?? null, packs: sel?.packs ?? [] };
    } else if (e.isDirectory() || /\.zip$/i.test(e.name)) datapacks.push({ file: e.name, pack: e.isFile() ? parseDatapackName(e.name) : null });
  }
  datapacks.sort((a, b) => a.file.localeCompare(b.file));
  const rp = await rpState(server.id);
  const props = parseProperties(await readProps(server.id));
  return {
    datapacks,
    craftingTweaks,
    resourcePack: rp && {
      fileName: rp.fileName,
      mc: rp.mc,
      packs: rp.packs,
      url: (await getPublicUrl()) + rpPath(server.id, rp.token),
      active: (props['resource-pack'] ?? '').includes(rpPath(server.id, rp.token)),
      required: props['require-resource-pack'] === 'true',
    },
  };
}

async function readSelected(zip: string) {
  const text = await readZipTexts(zip, [SELECTED], 256 * 1024).then((m) => m.get(SELECTED), () => undefined);
  return text === undefined ? null : parseSelectedPacks(text);
}

export interface Inspected {
  type: VtType;
  version: string | null;
  packs: string[];
}

/** What a downloaded file is, judged by its contents. `null`: not from Vanilla Tweaks. */
export async function inspectFile(file: string, name: string): Promise<Inspected | null> {
  if (/\.txt$/i.test(name)) {
    if ((await fsp.stat(file)).size > 256 * 1024) return null;
    const sel = parseSelectedPacks(await fsp.readFile(file, 'utf8'));
    return sel.type && sel.packs.length ? { type: sel.type, version: sel.version, packs: sel.packs } : null;
  }
  const names = (await listZip(file)).filter((e) => !e.isDirectory).map((e) => e.name);
  if (names.includes(SELECTED)) {
    const sel = await readSelected(file);
    return sel?.type ? { type: sel.type, version: sel.version, packs: sel.packs } : null;
  }
  // Datapacks: a zip of zips (its readme aside), or one of those zips on its own.
  const inner = names.map(parseDatapackName).filter((p) => p !== null);
  if (inner.length) return { type: 'datapacks', version: inner[0]!.mc, packs: inner.map((p) => p.id) };
  const own = parseDatapackName(name);
  return own && names.includes('pack.mcmeta') ? { type: 'datapacks', version: own.mc, packs: [own.id] } : null;
}

export interface InstallResult {
  type: VtType;
  version: string | null;
  installed: string[];
  removed: string[];
}

/** New files get the owner of the server folder, whichever user the game runs as. */
async function sameOwner(server: ServerRow, ...paths: string[]): Promise<void> {
  const st = await fsp.stat(serverDir(server.id));
  for (const p of paths) await chownTree(p, st.uid, st.gid);
}

/**
 * Installs a file downloaded from Vanilla Tweaks. Datapacks replace the older zip of the same pack, and those in
 * `remove` go; crafting tweaks and the resource pack are one file each, replaced as a whole.
 */
export async function installFile(
  server: ServerRow,
  file: string,
  name: string,
  opts: { expect?: { type: VtType; version: string }; remove?: string[] } = {},
): Promise<InstallResult> {
  assertSupported(server);
  const got = /\.zip$/i.test(name) ? await inspectFile(file, name) : null;
  if (!got) throw badRequest('This is not a pack downloaded from Vanilla Tweaks', 'vt_not_a_pack');
  const want = opts.expect;
  if (want && (got.type !== want.type || (got.version && got.version !== want.version))) {
    throw conflict(`This file holds ${got.type} for Minecraft ${got.version ?? '?'}, not ${want.type} for ${want.version}`, 'vt_other_pack');
  }
  if (got.type === 'resourcepacks') return installResourcePack(server, file, name, got);

  const dir = await datapacksDir(server);
  const level = path.dirname(dir);
  await fsp.mkdir(dir, { recursive: true });
  const removed: string[] = [];
  const installed: string[] = [];
  // Written next to the world first, so a half-written pack is never loaded.
  const staging = await fsp.mkdtemp(path.join(serverDir(server.id), '.servcrafty-vt-'));
  try {
    if (got.type === 'craftingtweaks') {
      const target = path.basename(name).replace(/ ?\(\d+\)(?=\.zip$)/, '');
      const safe = isCraftingTweaksFile(target) ? target : 'VanillaTweaks_c0.zip';
      await fsp.copyFile(file, path.join(staging, safe));
      for (const f of await fsp.readdir(dir)) if (isCraftingTweaksFile(f)) await fsp.rm(path.join(dir, f), { force: true });
      await fsp.rename(path.join(staging, safe), path.join(dir, safe));
      installed.push(...got.packs);
    } else {
      const own = parseDatapackName(path.basename(name));
      if (own && got.packs.length === 1 && got.packs[0] === own.id && !(await listZip(file)).some((e) => parseDatapackName(e.name))) {
        await fsp.copyFile(file, path.join(staging, path.basename(name)));
      } else await extractZip(file, staging, { skip: (n) => !parseDatapackName(n) });
      const fresh = await fsp.readdir(staging);
      const ids = new Set(fresh.map((f) => parseDatapackName(f)!.id));
      const drop = new Set(opts.remove ?? []);
      for (const f of await fsp.readdir(dir)) {
        const p = parseDatapackName(f);
        if (!p || !(ids.has(p.id) || drop.has(p.id))) continue;
        await fsp.rm(path.join(dir, f), { force: true });
        if (!ids.has(p.id)) removed.push(p.id);
      }
      for (const f of fresh) await fsp.rename(path.join(staging, f), path.join(dir, f));
      installed.push(...ids);
    }
  } finally {
    await fsp.rm(staging, { recursive: true, force: true });
  }
  // The world may not exist yet: its folder must belong to the game, or it cannot be generated.
  await sameOwner(server, dir);
  const st = await fsp.stat(serverDir(server.id));
  if (process.platform !== 'win32') await fsp.lchown(level, st.uid, st.gid);
  return { type: got.type, version: got.version, installed, removed };
}

async function installResourcePack(server: ServerRow, file: string, name: string, got: Inspected): Promise<InstallResult> {
  const publicUrl = await getPublicUrl();
  if (/^https?:\/\/(localhost|127\.|\[::1\])/i.test(publicUrl)) {
    throw conflict('Players download the resource pack from this panel, so an administrator has to set its public URL first (Administration > Settings)', 'public_url_required');
  }
  const dir = path.join(serverDir(server.id), RP_DIR);
  await fsp.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `${RP_FILE}.new`);
  await fsp.copyFile(file, tmp);
  await fsp.rename(tmp, path.join(dir, RP_FILE));
  // A new address each time: players' clients would otherwise keep showing the old pack.
  const state: RpState = { token: crypto.randomBytes(16).toString('hex'), sha1: await hashFile(path.join(dir, RP_FILE), 'sha1'), fileName: path.basename(name), mc: got.version, packs: got.packs };
  await writeJsonAtomic(path.join(dir, 'resourcepack.json'), state);
  await setPackProperties(server, { 'resource-pack': publicUrl + rpPath(server.id, state.token), 'resource-pack-sha1': state.sha1 });
  return { type: 'resourcepacks', version: got.version, installed: got.packs, removed: [] };
}

/** A copied server offers its own copy of the resource pack, under its own address. */
export async function rebindResourcePack(server: ServerRow, sourceId: string): Promise<void> {
  const rp = await rpState(server.id);
  if (!rp) return;
  const props = parseProperties(await readProps(server.id));
  const active = (props['resource-pack'] ?? '').includes(rpPath(sourceId, rp.token));
  const state: RpState = { ...rp, token: crypto.randomBytes(16).toString('hex') };
  await writeJsonAtomic(path.join(serverDir(server.id), RP_DIR, 'resourcepack.json'), state);
  if (active) await setPackProperties(server, { 'resource-pack': (await getPublicUrl()) + rpPath(server.id, state.token) });
}

async function setPackProperties(server: ServerRow, change: Record<string, string>): Promise<void> {
  const prev = await readProps(server.id);
  await fsp.writeFile(propsFile(server.id), serializeProperties({ ...parseProperties(prev), ...change }, prev || undefined));
  await sameOwner(server, propsFile(server.id));
}

/** Direct download: the panel fetches the zip itself. */
export async function installDirect(server: ServerRow, body: { type: VtType; version: string; packs: string[]; remove?: string[] }): Promise<InstallResult & { missing: string[] }> {
  assertSupported(server);
  const { zipUrl, missing } = await prepareDownload(body.type, body.version, body.packs);
  const tmp = path.join(config().tmpDir, `vt-${crypto.randomUUID()}.zip`);
  try {
    await downloadFile(zipUrl, tmp);
    const r = await installFile(server, tmp, path.basename(zipUrl), { expect: { type: body.type, version: body.version }, remove: body.remove });
    return { ...r, missing };
  } finally {
    await fsp.rm(tmp, { force: true });
  }
}

/** Removes one datapack (any), the crafting tweaks, or the resource pack. */
export async function removePack(server: ServerRow, type: VtType, file?: string): Promise<void> {
  assertSupported(server);
  if (type === 'resourcepacks') {
    const rp = await rpState(server.id);
    if (!rp) throw notFound('No resource pack installed', 'vt_not_installed');
    const props = parseProperties(await readProps(server.id));
    if ((props['resource-pack'] ?? '').includes(rpPath(server.id, rp.token))) await setPackProperties(server, { 'resource-pack': '', 'resource-pack-sha1': '' });
    await fsp.rm(path.join(serverDir(server.id), RP_DIR), { recursive: true, force: true });
    return;
  }
  const { datapacks, craftingTweaks } = await listInstalled(server);
  const target = type === 'craftingtweaks' ? craftingTweaks?.file : datapacks.find((d) => d.file === file)?.file;
  if (!target) throw notFound('Datapack not found', 'vt_not_installed');
  assertFileName(target);
  await fsp.rm(path.join(await datapacksDir(server), target), { recursive: true, force: true });
}

/** File behind the address players download from, or null when id and token do not belong together. */
export async function publicResourcePack(serverId: string, token: string): Promise<{ file: string; sha1: string } | null> {
  if (!/^[0-9a-f-]{36}$/.test(serverId) || !/^[0-9a-f]{32}$/.test(token)) return null;
  const rp = await rpState(serverId);
  if (!rp || !crypto.timingSafeEqual(Buffer.from(rp.token), Buffer.from(token))) return null;
  return { file: path.join(serverDir(serverId), RP_DIR, RP_FILE), sha1: rp.sha1 };
}
