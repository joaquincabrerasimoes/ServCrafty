import fsp from 'node:fs/promises';
import path from 'node:path';
import * as cf from '../catalog/curseforge.js';
import * as hg from '../catalog/hangar.js';
import * as mr from '../catalog/modrinth.js';
import { badRequest, notFound } from '../lib/errors.js';
import { curseforgeFingerprint, hashFile, readJson, writeJsonAtomic } from '../lib/fsutil.js';
import { downloadFile } from '../lib/http.js';
import { isSoulshaleType } from '../lib/soulshale.js';
import { assertFileName } from '../lib/safePath.js';
import { serverDir } from './docker.js';
import { contentDirFor, modrinthLoaderFor, type ServerRow } from './types.js';

export type ModSource = 'curseforge' | 'modrinth' | 'hangar';

export interface ModMeta {
  source: ModSource;
  projectId: string;
  versionId: string;
  name: string;
  versionNumber: string;
  installedAt: string;
}

export interface InstalledMod {
  file: string;
  enabled: boolean;
  size: number;
  modifiedAt: string;
  meta: ModMeta | null;
}

const META_FILE = '.servcrafty/mods.json';
type MetaMap = Record<string, ModMeta>;

function contentDir(server: ServerRow): { abs: string; kind: 'mods' | 'plugins' } {
  const kind = contentDirFor(server.type);
  if (!kind) throw badRequest('This server type does not support mods or plugins', 'mods_unsupported');
  return { abs: path.join(serverDir(server.id), kind), kind };
}

/** Mod/plugin files a server loads: jars, and on Soulshale also its native (`.soul`) and WebAssembly plugins. */
export function isContentFile(type: ServerRow['type'], name: string): boolean {
  return (isSoulshaleType(type) ? /\.(jar|soul|wasm)(\.disabled)?$/i : /\.jar(\.disabled)?$/i).test(name);
}

/** Path of a content file. Soulshale reads WebAssembly plugins from `plugins/wasm/`. */
function contentPath(server: ServerRow, abs: string, name: string): string {
  return isSoulshaleType(server.type) && /\.wasm(\.disabled)?$/i.test(name) ? path.join(abs, 'wasm', name) : path.join(abs, name);
}

const metaPath = (server: ServerRow) => path.join(serverDir(server.id), META_FILE);
const readMeta = (server: ServerRow) => readJson<MetaMap>(metaPath(server), {});
const writeMeta = (server: ServerRow, m: MetaMap) => writeJsonAtomic(metaPath(server), m);

/** Change what the panel remembers about installed files (keys are file names without ".disabled"). */
export async function updateMeta(server: ServerRow, fn: (m: MetaMap) => MetaMap): Promise<void> {
  await writeMeta(server, fn(await readMeta(server)));
}

/** Loader + MC version used to filter compatible files. */
export function compatTarget(server: ServerRow, detectedVersion?: string | null): { loader: string | null; mcVersion: string | null } {
  const loader = modrinthLoaderFor(server.type) ?? server.modpack?.loader ?? null;
  const v = server.mc_version && server.mc_version !== 'LATEST' ? server.mc_version : (detectedVersion ?? null);
  return { loader, mcVersion: v };
}

export async function listMods(server: ServerRow): Promise<{ kind: 'mods' | 'plugins'; mods: InstalledMod[] }> {
  const { abs, kind } = contentDir(server);
  const meta = await readMeta(server);
  let names: string[] = [];
  try {
    names = await fsp.readdir(abs);
  } catch {
    /* none yet */
  }
  if (isSoulshaleType(server.type)) {
    names = names.filter((n) => !/\.wasm(\.disabled)?$/i.test(n)); // only loaded from wasm/
    const wasm = await fsp.readdir(path.join(abs, 'wasm')).catch(() => [] as string[]);
    names.push(...wasm.filter((n) => /\.wasm(\.disabled)?$/i.test(n)));
  }
  const mods: InstalledMod[] = [];
  for (const name of names) {
    if (!isContentFile(server.type, name)) continue;
    const st = await fsp.stat(contentPath(server, abs, name)).catch(() => null);
    if (!st?.isFile()) continue;
    const base = name.replace(/\.disabled$/i, '');
    mods.push({
      file: name,
      enabled: !name.endsWith('.disabled'),
      size: st.size,
      modifiedAt: st.mtime.toISOString(),
      meta: meta[base] ?? null,
    });
  }
  mods.sort((a, b) => a.file.localeCompare(b.file));
  return { kind, mods };
}

interface ResolvedFile {
  source: ModSource;
  projectId: string;
  versionId: string;
  name: string;
  versionNumber: string;
  fileName: string;
  url: string;
  sha1?: string;
  sha256?: string;
  dependencies: string[];
}

async function resolveModrinth(server: ServerRow, projectId: string, versionId?: string, detected?: string | null): Promise<ResolvedFile> {
  const { loader, mcVersion } = compatTarget(server, detected);
  let v: mr.MrVersion;
  if (versionId) v = await mr.getVersion(versionId);
  else {
    const loaders = loader ? [loader] : undefined;
    const versions = await mr.getVersions(projectId, mcVersion ?? undefined, loaders?.[0]);
    const pick = versions.find((x) => x.releaseType === 'release') ?? versions[0];
    if (!pick) throw notFound(`No compatible version found${mcVersion ? ` for ${mcVersion}` : ''}${loader ? `/${loader}` : ''}`, 'no_compatible_version');
    v = await mr.getVersion(pick.id);
  }
  const file = v.files.find((f) => f.primary) ?? v.files[0];
  if (!file) throw notFound('Version has no files', 'no_files');
  const project = await mr.getProject(v.project_id).catch(() => null);
  return {
    source: 'modrinth',
    projectId: v.project_id,
    versionId: v.id,
    name: project?.name ?? v.name,
    versionNumber: v.version_number,
    fileName: file.filename,
    url: file.url,
    sha1: file.hashes.sha1,
    dependencies: (v.dependencies ?? [])
      .filter((d) => d.dependency_type === 'required' && d.project_id)
      .map((d) => d.project_id as string),
  };
}

async function resolveCurseforge(server: ServerRow, projectId: string, fileId?: string, detected?: string | null): Promise<ResolvedFile> {
  const { loader, mcVersion } = compatTarget(server, detected);
  let f: cf.CfFile;
  if (fileId) f = await cf.getFile(projectId, fileId);
  else {
    const files = await cf.getFiles(projectId, mcVersion ?? undefined, contentDirFor(server.type) === 'plugins' ? undefined : (loader ?? undefined));
    const pick = files.find((x) => x.releaseType === 1) ?? files[0];
    if (!pick) throw notFound('No compatible file found', 'no_compatible_version');
    f = pick;
  }
  const mod = await cf.getMod(projectId).catch(() => null);
  return {
    source: 'curseforge',
    projectId: String(f.modId),
    versionId: String(f.id),
    name: mod?.name ?? f.displayName,
    versionNumber: f.displayName,
    fileName: f.fileName,
    url: cf.requireDownloadUrl(f),
    sha1: f.hashes.find((h) => h.algo === 1)?.value,
    dependencies: cf.requiredDependencies(f),
  };
}

async function resolveHangar(server: ServerRow, projectId: string, version?: string, detected?: string | null): Promise<ResolvedFile> {
  const { mcVersion } = compatTarget(server, detected);
  const project = await hg.getHgProject(projectId);
  const slug = project.namespace.slug;
  let v: hg.HgVersion;
  if (version) v = await hg.getHgVersion(slug, version);
  else {
    const versions = await hg.getHgVersions(slug, mcVersion ?? undefined);
    const rank = (x: hg.HgVersion) => hg.toCatalogVersion(x, slug).releaseType;
    const pick = versions.find((x) => rank(x) === 'release') ?? versions[0];
    if (!pick) throw notFound(`No compatible version found${mcVersion ? ` for ${mcVersion}` : ''}`, 'no_compatible_version');
    v = pick;
  }
  const dl = hg.requireDownload(v, project.name);
  // Only dependencies hosted on Hangar can be installed; they are referenced by numeric project id.
  const deps: string[] = [];
  for (const d of v.pluginDependencies?.[hg.HANGAR_PLATFORM] ?? []) {
    if (!d.required || d.projectId == null || d.externalUrl) continue;
    const dep = await hg.getHgProject(String(d.projectId)).catch(() => null);
    if (dep) deps.push(dep.namespace.slug);
  }
  return {
    source: 'hangar',
    projectId: slug,
    versionId: v.name,
    name: project.name,
    versionNumber: v.name,
    fileName: dl.fileName,
    url: dl.url,
    sha256: dl.sha256,
    dependencies: deps,
  };
}

/**
 * Download a mod/plugin into the server's mods/plugins directory. Required dependencies
 * (Modrinth, CurseForge relationType 3, Hangar) are installed too (unless already present). `replace` removes an old
 * file after a successful install (used for updates).
 */
export async function installMod(
  server: ServerRow,
  input: { source: ModSource; projectId: string; fileId?: string; replace?: string },
  detectedVersion?: string | null,
): Promise<{ installed: InstalledMod[]; skipped: { projectId: string; reason: string }[] }> {
  const { abs } = contentDir(server);
  await fsp.mkdir(abs, { recursive: true });
  const meta = await readMeta(server);
  const installedProjects = new Set(Object.values(meta).map((m) => `${m.source}:${m.projectId}`));
  const results: InstalledMod[] = [];
  const skipped: { projectId: string; reason: string }[] = [];
  const queue: { projectId: string; fileId?: string; root: boolean }[] = [
    { projectId: input.projectId, fileId: input.fileId, root: true },
  ];
  const seen = new Set<string>();
  while (queue.length && seen.size < 25) {
    const item = queue.shift()!;
    if (seen.has(item.projectId)) continue;
    seen.add(item.projectId);
    if (!item.root && installedProjects.has(`${input.source}:${item.projectId}`)) continue;
    let r: ResolvedFile;
    try {
      r =
        input.source === 'modrinth'
          ? await resolveModrinth(server, item.projectId, item.fileId, detectedVersion)
          : input.source === 'hangar'
            ? await resolveHangar(server, item.projectId, item.fileId, detectedVersion)
            : await resolveCurseforge(server, item.projectId, item.fileId, detectedVersion);
      assertFileName(r.fileName);
      const verify = r.sha256 ? { algo: 'sha256' as const, hex: r.sha256 } : r.sha1 ? { algo: 'sha1' as const, hex: r.sha1 } : undefined;
      await downloadFile(r.url, path.join(abs, r.fileName), verify);
    } catch (err) {
      if (item.root) throw err;
      // A dependency that cannot be fetched (no compatible file, author-restricted download) must not undo the main install.
      skipped.push({ projectId: item.projectId, reason: (err as Error).message });
      continue;
    }
    const dest = path.join(abs, r.fileName);
    meta[r.fileName] = {
      source: r.source,
      projectId: r.projectId,
      versionId: r.versionId,
      name: r.name,
      versionNumber: r.versionNumber,
      installedAt: new Date().toISOString(),
    };
    const st = await fsp.stat(dest);
    results.push({ file: r.fileName, enabled: true, size: st.size, modifiedAt: st.mtime.toISOString(), meta: meta[r.fileName]! });
    if (item.root && input.replace && input.replace !== r.fileName) {
      assertFileName(input.replace);
      await fsp.rm(path.join(abs, input.replace), { force: true });
      delete meta[input.replace.replace(/\.disabled$/i, '')];
    }
    for (const dep of r.dependencies) queue.push({ projectId: dep, root: false });
  }
  await writeMeta(server, meta);
  return { installed: results, skipped };
}

export async function deleteMod(server: ServerRow, file: string): Promise<void> {
  assertFileName(file);
  if (!isContentFile(server.type, file)) throw badRequest('Not a mod file', 'invalid_name');
  const { abs } = contentDir(server);
  const p = contentPath(server, abs, file);
  try {
    await fsp.access(p);
  } catch {
    throw notFound('Mod not found', 'mod_not_found');
  }
  await fsp.rm(p, { force: true });
  const meta = await readMeta(server);
  delete meta[file.replace(/\.disabled$/i, '')];
  await writeMeta(server, meta);
}

/** Enable/disable a mod by toggling the ".disabled" suffix. */
export async function toggleMod(server: ServerRow, file: string, enabled: boolean): Promise<string> {
  assertFileName(file);
  const { abs } = contentDir(server);
  const base = file.replace(/\.disabled$/i, '');
  const target = enabled ? base : `${base}.disabled`;
  const exists = (f: string) => fsp.access(contentPath(server, abs, f)).then(() => true, () => false);
  // Accept either spelling of the file name: find which one is actually on disk.
  const current = (await exists(file)) ? file : (await exists(base)) ? base : (await exists(`${base}.disabled`)) ? `${base}.disabled` : null;
  if (!current) throw notFound('Mod not found', 'mod_not_found');
  if (current === target) return target;
  await fsp.rename(contentPath(server, abs, current), contentPath(server, abs, target));
  return target;
}

export interface ModUpdate {
  file: string;
  source: ModSource;
  projectId: string;
  name: string;
  currentVersion: string | null;
  latest: { id: string; versionNumber: string; fileName: string };
}

/** Check installed jars for newer compatible versions (Modrinth by hash; CurseForge by tracked id/fingerprint). */
export async function checkUpdates(server: ServerRow, detectedVersion?: string | null): Promise<{ updates: ModUpdate[]; checked: number; errors: string[] }> {
  const { abs } = contentDir(server);
  // Catalogues only know jars.
  const mods = (await listMods(server)).mods.filter((m) => /\.jar(\.disabled)?$/i.test(m.file));
  const { loader, mcVersion } = compatTarget(server, detectedVersion);
  const errors: string[] = [];
  const updates: ModUpdate[] = [];
  const handled = new Set<string>();

  // Modrinth: works for any jar Modrinth knows about.
  const sha1ByFile = new Map<string, string>();
  for (const m of mods) sha1ByFile.set(m.file, await hashFile(path.join(abs, m.file), 'sha1'));
  try {
    const hashes = [...sha1ByFile.values()];
    const [current, latest] = await Promise.all([
      mr.versionsByHashes(hashes, 'sha1'),
      mr.latestByHashes(hashes, 'sha1', loader ? [loader] : [], mcVersion ? [mcVersion] : []),
    ]);
    for (const [file, h] of sha1ByFile) {
      const cur = current[h];
      const lat = latest[h];
      if (!cur) continue;
      handled.add(file);
      if (lat && lat.id !== cur.id) {
        const lf = lat.files.find((f) => f.primary) ?? lat.files[0];
        updates.push({
          file,
          source: 'modrinth',
          projectId: cur.project_id,
          name: mods.find((m) => m.file === file)?.meta?.name ?? cur.name,
          currentVersion: cur.version_number,
          latest: { id: lat.id, versionNumber: lat.version_number, fileName: lf?.filename ?? '' },
        });
      }
    }
  } catch (err) {
    errors.push(`modrinth: ${(err as Error).message}`);
  }

  // Hangar: tracked installs only (Hangar has no hash lookup).
  for (const m of mods) {
    if (m.meta?.source !== 'hangar') continue;
    handled.add(m.file);
    try {
      const versions = await hg.getHgVersions(m.meta.projectId, mcVersion ?? undefined);
      const newest = versions.find((v) => hg.toCatalogVersion(v, m.meta!.projectId).releaseType === 'release') ?? versions[0];
      if (newest && newest.name !== m.meta.versionId && Date.parse(newest.createdAt) > Date.parse(m.meta.installedAt)) {
        const dl = newest.downloads?.[hg.HANGAR_PLATFORM]?.fileInfo;
        updates.push({
          file: m.file,
          source: 'hangar',
          projectId: m.meta.projectId,
          name: m.meta.name,
          currentVersion: m.meta.versionNumber,
          latest: { id: newest.name, versionNumber: newest.name, fileName: dl?.name ?? '' },
        });
      }
    } catch (err) {
      errors.push(`hangar: ${(err as Error).message}`);
    }
  }

  // CurseForge: tracked installs + fingerprint matches for the rest.
  const cfCandidates = mods.filter((m) => !handled.has(m.file));
  if (cfCandidates.length) {
    try {
      const fps = new Map<number, InstalledMod>();
      for (const m of cfCandidates) {
        if (m.meta?.source === 'curseforge') continue;
        fps.set(curseforgeFingerprint(await fsp.readFile(path.join(abs, m.file))), m);
      }
      const matches = await cf.matchFingerprints([...fps.keys()]);
      const tracked: { m: InstalledMod; projectId: string; fileId: string; currentName: string | null }[] = [];
      for (const m of cfCandidates) {
        if (m.meta?.source === 'curseforge') tracked.push({ m, projectId: m.meta.projectId, fileId: m.meta.versionId, currentName: m.meta.versionNumber });
      }
      for (const [fp, m] of fps) {
        const hit = matches.get(fp);
        if (hit) tracked.push({ m, projectId: String(hit.modId), fileId: String(hit.file.id), currentName: hit.file.displayName });
      }
      const loaderForCf = contentDirFor(server.type) === 'plugins' ? undefined : (loader ?? undefined);
      for (const t of tracked) {
        const files = await cf.getFiles(t.projectId, mcVersion ?? undefined, loaderForCf);
        const newest = files.find((f) => f.releaseType === 1) ?? files[0];
        if (newest && String(newest.id) !== t.fileId && Number(newest.id) > Number(t.fileId)) {
          updates.push({
            file: t.m.file,
            source: 'curseforge',
            projectId: t.projectId,
            name: t.m.meta?.name ?? newest.displayName,
            currentVersion: t.currentName,
            latest: { id: String(newest.id), versionNumber: newest.displayName, fileName: newest.fileName },
          });
        }
      }
    } catch (err) {
      errors.push(`curseforge: ${(err as Error).message}`);
    }
  }
  return { updates, checked: mods.length, errors };
}
