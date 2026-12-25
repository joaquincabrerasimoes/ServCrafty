import fsp from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import * as cf from '../catalog/curseforge.js';
import * as hg from '../catalog/hangar.js';
import * as mr from '../catalog/modrinth.js';
import { soulshaleBuilds } from '../catalog/soulshale.js';
import { minecraftVersions } from '../catalog/versions.js';
import { config } from '../config.js';
import { bluemapConfigDir, isBluemapJar } from '../lib/bluemap.js';
import { badRequest, conflict, errorMessage } from '../lib/errors.js';
import { curseforgeFingerprint, dirSize, exists, hashFile } from '../lib/fsutil.js';
import { gameOf } from '../lib/games.js';
import { levelNameOf, worldVersion } from '../lib/levelDat.js';
import {
  compareMc,
  contentAction,
  isModded,
  isModpackType,
  joinDimensions,
  loadersFor,
  needsJoinedDimensions,
  requestRedownload,
  type ContentAction,
} from '../lib/serverChange.js';
import { hasOwnFormatWorld, isSoulshaleType, pickSoulshaleBuild } from '../lib/soulshale.js';
import type { ServerType } from '../lib/validation.js';
import { vtVersion } from '../lib/vanillaTweaks.js';
import { createBackup, restoreBackup, type BackupRow } from './backups.js';
import { IMAGE_TAG_ENV, refreshImage, serverDir } from './docker.js';
import { assertFreeSpace } from './duplicate.js';
import { assertNoJob, startJob, type ServerJob } from './jobs.js';
import { installMod, listMods, toggleMod, updateMeta, type ModSource } from './mods.js';
import * as runtime from './runtime.js';
import { updateServer, updateServerSchema, type UpdateServerInput } from './servers.js';
import { outdatedPacks } from './vanillaTweaks.js';
import { contentDirFor, type ModpackRef, type ServerRow, type UserRow } from './types.js';

const f = updateServerSchema.shape;

/** Body of `POST /servers/:id/change` (and of its preview). Everything left out stays as it is. */
export const changeSchema = z
  .object({
    type: f.type,
    mcVersion: f.mcVersion,
    /** Null or left out: the newest for the version (the current one when neither type nor version change). */
    loaderVersion: f.loaderVersion,
    /** Modpack servers: the catalogue id of another version of the same pack. */
    modpackVersionId: z.union([z.string().min(1).max(64), z.number()]).transform(String).optional(),
    soulshale: f.soulshale,
    /** Bring mods and plugins along: update, replace or turn off what does not fit. */
    content: z.boolean().default(true),
    /** Back up first; also what a failed change is undone with. */
    backup: z.boolean().default(true),
    /** Download the server files again even when nothing changed. */
    redownload: z.boolean().default(false),
  })
  .strict();
export type ChangeInput = z.output<typeof changeSchema>;

export interface ContentItem {
  file: string;
  name: string;
  action: ContentAction;
  currentVersion: string | null;
  targetVersion: string | null;
  source: ModSource | null;
  projectId: string | null;
  /** Catalogue id of the installed version. */
  currentId: string | null;
  /** Catalogue id of the version to install (update / install). */
  targetId: string | null;
}

export type ChangeWarning =
  /** Chunks with blocks of mods cannot be used without those mods. */
  | 'mod_blocks'
  /** Settings of mods/plugins are not converted. */
  | 'settings_not_moved'
  /** BlueMap is on and does not run on the new type. */
  | 'bluemap_unavailable'
  | 'soulshale_beta'
  /** The world cannot be opened with the older version afterwards. */
  | 'world_upgrade'
  /** The version of the world could not be read, so a downgrade cannot be ruled out. */
  | 'world_version_unknown'
  /** A catalogue could not be asked; some files are listed as unknown. */
  | 'catalog_incomplete'
  | 'no_backup';

export interface ChangePlan {
  from: { type: ServerType; mcVersion: string; loaderVersion: string | null };
  /** `resolvedVersion`: what LATEST means today; null when the modpack decides. */
  to: { type: ServerType; mcVersion: string; resolvedVersion: string | null; loaderVersion: string | null };
  /** Version that last saved the world. */
  worldVersion: string | null;
  /** Reasons why the change is refused. */
  blockers: { code: string; message: string }[];
  warnings: ChangeWarning[];
  content: ContentItem[];
  /** Vanilla Tweaks datapacks of another Minecraft version: they can keep the server from starting. */
  outdatedPacks: string[];
}

interface Resolved {
  plan: ChangePlan;
  patch: UpdateServerInput;
  sameKind: boolean;
}

async function resolveVersion(type: ServerType, wanted: string, loader: string | null): Promise<string | null> {
  const latest = wanted.toUpperCase() === 'LATEST';
  if (type === 'BEDROCK') return latest || wanted === 'PREVIEW' ? null : wanted;
  if (isSoulshaleType(type)) {
    const builds = await soulshaleBuilds();
    const pick = pickSoulshaleBuild(builds, wanted, loader);
    if (!pick) throw badRequest(`There is no Soulshale build${loader ? ` ${loader}` : ''} for Minecraft ${wanted}`, 'no_soulshale_build');
    return pick.mc;
  }
  const known = await minecraftVersions(type, !latest);
  if (latest) return known[0] ?? null;
  if (!known.includes(wanted)) throw badRequest(`Minecraft ${wanted} is not available for this server type`, 'version_not_available');
  return wanted;
}

/** What happens to each enabled mod/plugin. Files are only read. */
async function planContent(server: ServerRow, toType: ServerType, mc: string): Promise<{ items: ContentItem[]; complete: boolean }> {
  const fromKind = contentDirFor(server.type);
  if (!fromKind) return { items: [], complete: true };
  const toKind = contentDirFor(toType);
  const sameKind = fromKind === toKind;
  const loaders = toKind ? loadersFor(toType) : [];
  const dir = path.join(serverDir(server.id), fromKind);
  // The panel installs BlueMap itself at every start.
  const files = (await listMods(server)).mods.filter((m) => m.enabled && !(server.bluemap?.enabled && isBluemapJar(m.file)));
  const items: ContentItem[] = [];
  let complete = true;
  const add = (file: string, c: Partial<ContentItem> & { fits?: boolean }) =>
    items.push({
      file,
      name: c.name ?? file,
      action: contentAction({ sameKind, kind: fromKind, known: !!c.projectId, fits: !!c.fits, currentId: c.currentId ?? null, targetId: c.targetId ?? null }),
      currentVersion: c.currentVersion ?? null,
      targetVersion: c.targetVersion ?? null,
      source: c.source ?? null,
      projectId: c.projectId ?? null,
      currentId: c.currentId ?? null,
      targetId: c.targetId ?? null,
    });
  // Plugins marked for 26.4 run on 26.4.1; a mod loader compares the exact version.
  const versions = toKind === 'plugins' ? [...new Set([mc, mc.split('.').slice(0, mc.startsWith('1.') ? 3 : 2).join('.')])] : [mc];
  const jars = files.filter((m) => /\.jar$/i.test(m.file));
  let rest = jars;

  // Modrinth knows a file by its hash, however it was installed.
  try {
    const sha = new Map<string, string>();
    for (const m of jars) sha.set(m.file, await hashFile(path.join(dir, m.file), 'sha1'));
    const hashes = [...sha.values()];
    const [current, target] = await Promise.all([
      mr.versionsByHashes(hashes, 'sha1'),
      loaders.length ? mr.latestByHashes(hashes, 'sha1', loaders, versions) : Promise.resolve({} as Record<string, mr.MrVersion>),
    ]);
    const titles = await mr.projectTitles(Object.values(current).map((v) => v.project_id)).catch(() => ({}) as Record<string, string>);
    rest = [];
    for (const m of jars) {
      const cur = current[sha.get(m.file)!];
      if (!cur) {
        rest.push(m);
        continue;
      }
      const t = target[sha.get(m.file)!];
      add(m.file, {
        name: m.meta?.name ?? titles[cur.project_id] ?? cur.name,
        source: 'modrinth',
        projectId: cur.project_id,
        currentId: cur.id,
        currentVersion: cur.version_number,
        targetId: t?.id ?? null,
        targetVersion: t?.version_number ?? null,
        fits: cur.loaders.some((l) => loaders.includes(l)) && cur.game_versions.some((v) => versions.includes(v)),
      });
    }
  } catch {
    complete = false;
    rest = jars;
  }

  // Hangar only has plugins, and only files installed from it can be told apart.
  for (const m of rest.filter((x) => x.meta?.source === 'hangar')) {
    try {
      const list = toKind === 'plugins' ? await hg.getHgVersions(m.meta!.projectId, mc) : [];
      const t = list.find((v) => hg.toCatalogVersion(v, m.meta!.projectId).releaseType === 'release') ?? list[0];
      add(m.file, { ...pickMeta(m.meta!), targetId: t?.name ?? null, targetVersion: t?.name ?? null });
    } catch {
      complete = false;
      add(m.file, pickMeta(m.meta!));
    }
  }
  rest = rest.filter((x) => x.meta?.source !== 'hangar');

  // CurseForge: mods and plugins are separate projects there, so nothing carries over to the other kind.
  const cfHits = new Map<string, { projectId: string; fileId: string; label: string | null }>();
  if (sameKind && rest.length) {
    try {
      const prints = new Map<number, string>();
      for (const m of rest) {
        if (m.meta?.source === 'curseforge') cfHits.set(m.file, { projectId: m.meta.projectId, fileId: m.meta.versionId, label: m.meta.versionNumber });
        else prints.set(curseforgeFingerprint(await fsp.readFile(path.join(dir, m.file))), m.file);
      }
      if (prints.size) {
        for (const [fp, hit] of await cf.matchFingerprints([...prints.keys()])) {
          const file = prints.get(fp);
          if (file) cfHits.set(file, { projectId: String(hit.modId), fileId: String(hit.file.id), label: hit.file.displayName });
        }
      }
    } catch {
      complete = false; // most often: no CurseForge key
    }
  }
  for (const m of rest) {
    const hit = cfHits.get(m.file);
    if (!hit) {
      add(m.file, { name: m.meta?.name });
      continue;
    }
    const known = { name: m.meta?.name ?? hit.label ?? m.file, source: 'curseforge' as const, projectId: hit.projectId, currentId: hit.fileId, currentVersion: hit.label };
    try {
      const list = await cf.getFiles(hit.projectId, mc, toKind === 'plugins' ? undefined : loaders[0]);
      const t = list.find((x) => x.releaseType === 1) ?? list[0];
      add(m.file, { ...known, targetId: t ? String(t.id) : null, targetVersion: t?.displayName ?? null });
    } catch {
      complete = false;
      add(m.file, { name: known.name });
    }
  }
  // Native Soulshale plugins (.soul, .wasm) are in no catalogue.
  for (const m of files) if (!/\.jar$/i.test(m.file)) add(m.file, {});
  items.sort((a, b) => a.name.localeCompare(b.name));
  return { items, complete };
}

const pickMeta = (m: { source: ModSource; projectId: string; versionId: string; name: string; versionNumber: string }) => ({
  name: m.name,
  source: m.source,
  projectId: m.projectId,
  currentId: m.versionId,
  currentVersion: m.versionNumber,
});

/** `modpack`: the reference with the new version already filled in, when `modpackVersionId` was given. */
async function resolveChange(server: ServerRow, input: ChangeInput, modpack: ModpackRef | null): Promise<Resolved> {
  const from = server.type;
  const to = input.type ?? from;
  if (gameOf(from) !== 'minecraft') throw badRequest('Only Minecraft servers can be changed this way', 'unsupported_game');
  if (gameOf(to) !== 'minecraft' || (to !== from && (isModpackType(to) || to === 'BEDROCK' || from === 'BEDROCK'))) {
    throw badRequest('A server cannot be changed to this type', 'change_unsupported');
  }
  if (input.modpackVersionId && !(isModpackType(to) && modpack)) throw badRequest('This server has no modpack from a catalogue', 'modpack_required');
  if (input.soulshale && !isSoulshaleType(to)) throw badRequest('"soulshale" is only supported for Soulshale servers', 'unsupported_game');

  const mcVersion = input.mcVersion ?? server.mc_version;
  const moved = to !== from || mcVersion !== server.mc_version;
  const loaderVersion = input.loaderVersion !== undefined ? input.loaderVersion || null : moved ? null : server.loader_version;
  const pack = isModpackType(to);
  const mc = pack ? null : await resolveVersion(to, mcVersion, loaderVersion);

  const dir = serverDir(server.id);
  const world = to === 'BEDROCK' ? null : await worldVersion(dir);
  const blockers: ChangePlan['blockers'] = [];
  const warnings: ChangeWarning[] = [];
  const cmp = compareMc(mc, world);
  if (cmp !== null && cmp < 0) {
    blockers.push({ code: 'world_downgrade', message: `The world was last saved by Minecraft ${world} and cannot be opened with the older ${mc}` });
  } else if (cmp !== null && cmp > 0) warnings.push('world_upgrade');
  else if (cmp === null && to !== 'BEDROCK' && (await exists(path.join(dir, await levelNameOf(dir), 'level.dat')))) warnings.push('world_version_unknown');
  if (isSoulshaleType(to)) {
    if ((compareMc(world, '1.12') ?? 0) < 0) {
      blockers.push({ code: 'world_too_old', message: `Soulshale cannot open worlds from before Minecraft 1.12 (this one is from ${world})` });
    }
    warnings.push('soulshale_beta');
  } else if (isSoulshaleType(from) && (await hasOwnFormatWorld(dir))) {
    blockers.push({
      code: 'world_format_incompatible',
      message: 'The world is stored in the Soulshale format, which other servers cannot read. Set the world format to Anvil and start the server once first',
    });
  }
  const sameKind = contentDirFor(from) === contentDirFor(to);
  if (isModded(from) && !isModded(to)) warnings.push('mod_blocks');

  if (server.bluemap?.enabled && !bluemapConfigDir(to)) warnings.push('bluemap_unavailable');

  let content: ContentItem[] = [];
  if (input.content && mc && !pack && !blockers.length) {
    const c = await planContent(server, to, mc);
    content = c.items;
    if (!c.complete) warnings.push('catalog_incomplete');
    if (!sameKind && content.length) warnings.push('settings_not_moved');
  }
  if (!input.backup) warnings.push('no_backup');

  const patch: UpdateServerInput = { type: to, mcVersion, loaderVersion };
  if (input.soulshale) patch.soulshale = input.soulshale;
  if (pack) {
    if (input.modpackVersionId) patch.modpack = modpack;
  } else patch.modpack = null;
  if (isSoulshaleType(from) !== isSoulshaleType(to) && server.env?.[IMAGE_TAG_ENV]) {
    // A forced image tag belongs to the other image.
    patch.env = Object.fromEntries(Object.entries(server.env).filter(([k]) => k !== IMAGE_TAG_ENV));
  }
  return {
    sameKind,
    patch,
    plan: {
      from: { type: from, mcVersion: server.mc_version, loaderVersion: server.loader_version },
      to: { type: to, mcVersion, resolvedVersion: mc, loaderVersion },
      worldVersion: world,
      blockers,
      warnings,
      content,
      outdatedPacks: to === 'BEDROCK' ? [] : await outdatedPacks(server, vtVersion(mc)),
    },
  };
}

export async function planChange(server: ServerRow, input: ChangeInput, modpack: ModpackRef | null = null): Promise<ChangePlan> {
  return (await resolveChange(server, input, modpack)).plan;
}

/** Carries out a content plan in the folder of the target type. A file that cannot be fetched is noted, not fatal. */
export async function applyContent(server: ServerRow, target: ServerRow, items: ContentItem[], sameKind: boolean, note: (text: string) => void): Promise<void> {
  if (!items.length) return;
  const targetDir = contentDirFor(target.type);
  if (sameKind) {
    // Remember what the files are, so an update does not install a dependency that is already there a second time.
    await updateMeta(server, (meta) => {
      for (const i of items) {
        if (!i.source || !i.projectId || meta[i.file]) continue;
        meta[i.file] = { source: i.source, projectId: i.projectId, versionId: i.currentId ?? '', name: i.name, versionNumber: i.currentVersion ?? '', installedAt: new Date().toISOString() };
      }
      return meta;
    });
  } else if (targetDir) {
    // The records are per file name, whatever the folder: keep only those of files the new type really has.
    const present = new Set(await fsp.readdir(path.join(serverDir(server.id), targetDir)).catch(() => [] as string[]));
    await updateMeta(server, (meta) => Object.fromEntries(Object.entries(meta).filter(([file]) => present.has(file) || present.has(`${file}.disabled`))));
  }
  const mc = target.mc_version;
  for (const i of items) {
    if (i.action === 'disable') {
      await toggleMod(target, i.file, false);
      note(`${i.name}: no version for ${mc}, turned off`);
    } else if ((i.action === 'update' || i.action === 'install') && i.source && i.projectId && i.targetId) {
      try {
        const r = await installMod(target, { source: i.source, projectId: i.projectId, fileId: i.targetId, ...(sameKind ? { replace: i.file } : {}) }, mc);
        for (const s of r.skipped) note(`${i.name}: a file it depends on could not be installed (${s.reason})`);
      } catch (err) {
        note(`${i.name}: could not be ${i.action === 'update' ? 'updated' : 'installed'} (${errorMessage(err)})`);
        // An old mod keeps the loader from starting; an old plugin does not.
        if (i.action === 'update' && targetDir === 'mods') await toggleMod(target, i.file, false);
      }
    }
  }
}

/**
 * Changes version and/or type as a background job: stop, back up, mods/plugins, world folders, settings, image, start
 * (only when it was running). Any failure before the settings are saved puts the backup back.
 */
export async function applyChange(
  actor: UserRow,
  server: ServerRow,
  input: ChangeInput,
  modpack: ModpackRef | null = null,
): Promise<{ job: ServerJob; plan: ChangePlan; done: Promise<void> }> {
  assertNoJob(server.id);
  const { plan, patch, sameKind } = await resolveChange(server, input, modpack);
  if (plan.blockers[0]) throw conflict(plan.blockers[0].message, plan.blockers[0].code);
  const dir = serverDir(server.id);
  if (input.backup) await assertFreeSpace(config().backupsDir, await dirSize(dir), 'the backup');
  const label = (t: { type: string; mcVersion: string }) => `${t.type} ${t.mcVersion}`;
  const say = (text: string) => runtime.systemLog(server.id, `[servcrafty] ${text}`);

  const { job, done } = startJob('change', server.id, null, async (ctx) => {
    const note = (text: string) => {
      ctx.note(text);
      say(text);
    };
    const wasUp = runtime.isRunning(server.id);
    let updated: ServerRow;
    let backup: BackupRow | null = null;
    try {
      if (wasUp) {
        ctx.step('stopping');
        await runtime.stop(server.id, false, false);
      }
      if (input.backup) {
        ctx.step('backup');
        backup = await createBackup(server, 'manual', actor.id, `Before the change from ${label(plan.from)} to ${label(plan.to)}`.slice(0, 200));
      }
      say(`changing from ${label(plan.from)} to ${label(plan.to)}`);
      ctx.step('content');
      const target: ServerRow = { ...server, type: plan.to.type, mc_version: plan.to.resolvedVersion ?? plan.to.mcVersion };
      await applyContent(server, target, plan.content, sameKind, note);
      ctx.step('world');
      if (needsJoinedDimensions(server.type, plan.to.type)) {
        const { blocked } = await joinDimensions(dir, await levelNameOf(dir));
        for (const b of blocked) note(`${b} was not moved: the world already has that dimension`);
      }
      if (!isSoulshaleType(plan.to.type) && plan.to.type !== 'BEDROCK' && (input.redownload || plan.to.type !== server.type)) await requestRedownload(dir);
      updated = await updateServer(actor, server, patch);
    } catch (err) {
      say(`the change failed: ${errorMessage(err)}`);
      if (backup) {
        ctx.step('restoring');
        try {
          await restoreBackup(server, backup);
        } catch (e) {
          // Its files are half changed: leave it stopped and say so.
          note(`the backup could not be restored (${errorMessage(e)}). Restore it from the Backups tab before starting the server`);
          throw err;
        }
      }
      if (wasUp) await runtime.start(server.id, { keepsShare: true, job: true });
      throw err;
    }
    ctx.step('image');
    await refreshImage(updated, (l) => runtime.systemLog(server.id, l)).catch((err: unknown) => note(`the newest image could not be downloaded (${errorMessage(err)})`));
    if (plan.outdatedPacks.length) {
      note(`Vanilla Tweaks packs for another Minecraft version: ${plan.outdatedPacks.join(', ')}. Update them before you start the server`);
    } else if (wasUp) {
      ctx.step('starting');
      await runtime.start(server.id, { keepsShare: true, job: true });
    }
  });
  return { job, plan, done };
}
