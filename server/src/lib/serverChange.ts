import fsp from 'node:fs/promises';
import path from 'node:path';
import { exists } from './fsutil.js';
import type { ServerType } from './validation.js';

/** Pure parts (and file moves) of changing a Minecraft server's version or type. */

const BUKKIT = new Set<ServerType>(['PAPER', 'PURPUR', 'FOLIA', 'SPIGOT', 'BUKKIT']);
const MODDED = new Set<ServerType>(['FABRIC', 'QUILT', 'FORGE', 'NEOFORGE', 'CURSEFORGE', 'MODRINTH']);
export const isModded = (t: ServerType) => MODDED.has(t);
export const isModpackType = (t: ServerType) => t === 'CURSEFORGE' || t === 'MODRINTH';

/** Release version as numbers ("1.21.4", "26.4.1"), or null for snapshots, LATEST and the like. */
function release(v: string | null): number[] | null {
  return v && /^\d+(\.\d+)+$/.test(v) ? v.split('.').map(Number) : null;
}

/** <0 when a is older than b; null when one of them is not a release version. */
export function compareMc(a: string | null, b: string | null): number | null {
  const x = release(a);
  const y = release(b);
  if (!x || !y) return null;
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/** Loaders (Modrinth names) whose files a server type can run, best match first. */
export function loadersFor(type: ServerType, packLoader?: string | null): string[] {
  switch (type) {
    case 'FABRIC':
      return ['fabric'];
    case 'QUILT':
      return ['quilt', 'fabric'];
    case 'FORGE':
      return ['forge'];
    case 'NEOFORGE':
      return ['neoforge'];
    case 'FOLIA':
      return ['folia'];
    case 'PURPUR':
      return ['purpur', 'paper', 'spigot', 'bukkit'];
    case 'PAPER':
    case 'SOULSHALE':
      return ['paper', 'spigot', 'bukkit'];
    case 'SPIGOT':
      return ['spigot', 'bukkit'];
    case 'BUKKIT':
      return ['bukkit'];
    case 'CURSEFORGE':
    case 'MODRINTH':
      return packLoader ? [packLoader.toLowerCase()] : [];
    default:
      return [];
  }
}

export type ContentAction =
  /** Already fits. */
  | 'keep'
  /** A matching version replaces the file. */
  | 'update'
  /** The same project exists for the new server type and is installed there. */
  | 'install'
  /** A mod without a matching version: it would stop the server from starting, so it is turned off. */
  | 'disable'
  /** A plugin nobody marked as compatible: usually works anyway, so it stays on. */
  | 'unconfirmed'
  /** Not found in any catalogue: kept, cannot be checked. */
  | 'unknown'
  /** Does not run on the new type and has no counterpart; its file stays where it is, unused. */
  | 'left';

export function contentAction(c: {
  /** Mods stay mods / plugins stay plugins. */
  sameKind: boolean;
  kind: 'mods' | 'plugins';
  known: boolean;
  /** The installed version itself is marked compatible with the target. */
  fits: boolean;
  currentId: string | null;
  /** Newest version for the target, if any. */
  targetId: string | null;
}): ContentAction {
  if (!c.sameKind) return c.targetId ? 'install' : 'left';
  if (!c.known) return 'unknown';
  if (c.targetId) return c.targetId === c.currentId ? 'keep' : 'update';
  if (c.fits) return 'keep';
  return c.kind === 'mods' ? 'disable' : 'unconfirmed';
}

/**
 * CraftBukkit and its forks before Minecraft 26 keep the Nether and the End in folders of their own; every other
 * server looks for them inside the world and would generate them anew. (Bukkit servers and Soulshale move them
 * themselves in the other direction.)
 */
export async function joinDimensions(dir: string, level: string): Promise<{ moved: string[]; blocked: string[] }> {
  const moved: string[] = [];
  const blocked: string[] = [];
  for (const [suffix, old, id] of [
    ['_nether', 'DIM-1', 'the_nether'],
    ['_the_end', 'DIM1', 'the_end'],
  ] as const) {
    for (const rel of [old, path.join('dimensions', 'minecraft', id)]) {
      const from = path.join(dir, level + suffix, rel);
      const to = path.join(dir, level, rel);
      if (!(await exists(from))) continue;
      if (await exists(to)) {
        blocked.push(level + suffix);
        continue;
      }
      await fsp.mkdir(path.dirname(to), { recursive: true });
      await fsp.rename(from, to);
      moved.push(level + suffix);
    }
  }
  return { moved, blocked };
}

export const needsJoinedDimensions = (from: ServerType, to: ServerType) => BUKKIT.has(from) && !BUKKIT.has(to) && to !== 'SOULSHALE';

/** Marker: the next start installs the server files again even when they look complete. */
export const REDOWNLOAD_MARKER = '.servcrafty/redownload';
/** Marker of a copy that is not complete (the panel stopped half-way): such a server must not start. */
export const INCOMPLETE_MARKER = '.servcrafty/incomplete-copy';

/** itzg switches that force a fresh install, whatever the server type. */
export const REDOWNLOAD_ENV: Record<string, string> = Object.fromEntries(
  [
    'FORCE_REDOWNLOAD',
    'FABRIC_FORCE_REINSTALL',
    'FORGE_FORCE_REINSTALL',
    'NEOFORGE_FORCE_REINSTALL',
    'CF_FORCE_SYNCHRONIZE',
    'CF_FORCE_REINSTALL_MODLOADER',
    'MODRINTH_FORCE_MODLOADER_REINSTALL',
  ].map((k) => [k, 'true']),
);

/** Folders the installers fill and rebuild: downloaded server files, never worlds, settings or mods. */
export const INSTALL_DIRS = ['libraries', 'versions', '.fabric'] as const;

export async function requestRedownload(dir: string): Promise<void> {
  for (const d of INSTALL_DIRS) await fsp.rm(path.join(dir, d), { recursive: true, force: true });
  await fsp.mkdir(path.join(dir, path.dirname(REDOWNLOAD_MARKER)), { recursive: true });
  await fsp.writeFile(path.join(dir, REDOWNLOAD_MARKER), '');
}
