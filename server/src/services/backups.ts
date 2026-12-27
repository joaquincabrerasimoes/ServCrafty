import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import * as tar from 'tar';
import { config } from '../config.js';
import { query, queryOne } from '../db/pool.js';
import { conflict, errorMessage, notFound } from '../lib/errors.js';
import { gameOf } from '../lib/games.js';
import { manifestOf, type BackupManifest } from './backupManifest.js';
import { serverDir } from './docker.js';
import { bus } from './events.js';
import * as runtime from './runtime.js';
import type { SoulshaleConfig } from '../lib/soulshale.js';
import type { ServerType } from '../lib/validation.js';
import type { ModpackRef, ServerRow } from './types.js';

export interface BackupRow {
  id: string;
  server_id: string;
  file: string;
  size_bytes: number;
  kind: 'manual' | 'scheduled';
  created_by: string | null;
  created_at: Date;
  note: string | null;
  server_version: BackupVersion | null;
  /** Null for backups made before v0.8.2. */
  manifest: BackupManifest | null;
}

/** The settings the files of a backup belong to. Null for backups made before they were recorded. */
export interface BackupVersion {
  type: ServerType;
  mcVersion: string;
  loaderVersion: string | null;
  modpack: ModpackRef | null;
  javaArgs: string | null;
  soulshale: SoulshaleConfig | null;
}

const versionOf = (s: ServerRow): BackupVersion => ({
  type: s.type,
  mcVersion: s.mc_version,
  loaderVersion: s.loader_version,
  modpack: s.modpack,
  javaArgs: s.java_args,
  soulshale: s.soulshale,
});

export function toPublicBackup(b: BackupRow & { created_by_name?: string | null }) {
  return {
    id: b.id,
    serverId: b.server_id,
    file: b.file,
    sizeBytes: b.size_bytes,
    kind: b.kind,
    createdBy: b.created_by,
    createdByName: b.created_by_name ?? null,
    createdAt: b.created_at.toISOString(),
    note: b.note,
    serverType: b.server_version?.type ?? null,
    mcVersion: b.server_version?.mcVersion ?? null,
  };
}

const busy = new Set<string>();
const EXCLUDE_TOP = new Set(['logs', 'crash-reports', '.cache']);
/**
 * SteamCMD servers: the game install, Workshop downloads and the SteamCMD home are re-downloadable
 * (often many GB) and left out unless asked for; restores keep the current copies of these dirs.
 */
export const STEAM_REDOWNLOADABLE = ['game', 'workshop', 'steam'] as const;

/** Pure: should `rel` (path relative to the server dir) go into the archive? */
export function includeInBackup(rel: string, opts: { steam: boolean; includeGame: boolean }): boolean {
  const clean = rel.replace(/^\.\//, '');
  const top = clean.split('/')[0] ?? '';
  if (EXCLUDE_TOP.has(top)) return false;
  if (opts.steam && !opts.includeGame && (STEAM_REDOWNLOADABLE as readonly string[]).includes(top)) return false;
  return !/(\.scf-tmp|\.upload-tmp|\.part-[0-9a-f]+)$/.test(clean) && !clean.endsWith('session.lock');
}

export const backupDir = (serverId: string) => path.join(config().backupsDir, serverId);

export async function listBackups(serverId: string) {
  const rows = await query<BackupRow & { created_by_name: string | null }>(
    `SELECT b.*, u.username AS created_by_name FROM backups b LEFT JOIN users u ON u.id = b.created_by
     WHERE b.server_id = $1 ORDER BY b.created_at DESC`,
    [serverId],
  );
  return rows.map(toPublicBackup);
}

export async function getBackup(serverId: string, backupId: string): Promise<BackupRow> {
  const b = /^[0-9a-f-]{36}$/i.test(backupId)
    ? await queryOne<BackupRow>('SELECT * FROM backups WHERE id = $1 AND server_id = $2', [backupId, serverId])
    : null;
  if (!b) throw notFound('Backup not found', 'backup_not_found');
  return b;
}

export function backupPath(b: BackupRow): string {
  return path.join(backupDir(b.server_id), path.basename(b.file));
}

/** Writes the world of a running server to disk and pauses saving. Returns what resumes it. */
async function pauseSaves(server: ServerRow): Promise<() => Promise<void>> {
  if (gameOf(server.type) === 'terraria') {
    // No RCON save-off/on: ask Terraria to write the world (`save`) before its files are read.
    await runtime.saveWorld(server.id);
  } else if (runtime.getStatus(server.id) === 'running' && (await runtime.tryRcon(server.id, 'save-off')) !== null) {
    await runtime.tryRcon(server.id, 'save-all flush');
    await new Promise((r) => setTimeout(r, 2000));
    return async () => void (await runtime.tryRcon(server.id, 'save-on'));
  }
  return async () => undefined;
}

/** Runs `fn` while the server's files are at rest: saving is paused and no backup or restore runs. */
export async function withQuietFiles<T>(server: ServerRow, fn: () => Promise<T>): Promise<T> {
  if (busy.has(server.id)) throw conflict('A backup or restore is already in progress', 'backup_in_progress');
  busy.add(server.id);
  let resume = async () => undefined as void;
  try {
    resume = await pauseSaves(server);
    return await fn();
  } finally {
    await resume();
    busy.delete(server.id);
  }
}

/** Create a tar.gz of the server directory. World saving is paused via RCON while archiving. */
export async function createBackup(
  server: ServerRow,
  kind: 'manual' | 'scheduled',
  userId: string | null,
  note?: string | null,
  opts: { includeGame?: boolean } = {},
): Promise<BackupRow> {
  if (busy.has(server.id)) throw conflict('A backup or restore is already in progress', 'backup_in_progress');
  busy.add(server.id);
  const dir = backupDir(server.id);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const fileName = `${stamp}-${kind}.tar.gz`;
  const file = path.join(dir, fileName);
  let resume = async () => undefined as void;
  try {
    await fsp.mkdir(dir, { recursive: true });
    await fsp.mkdir(serverDir(server.id), { recursive: true });
    resume = await pauseSaves(server);
    runtime.systemLog(server.id, `[servcrafty] creating ${kind} backup ${fileName}`);
    const manifest = await manifestOf(server, { includesGame: gameOf(server.type) === 'steam' && !!opts.includeGame });
    await tar.c(
      {
        gzip: true,
        file,
        cwd: serverDir(server.id),
        portable: true,
        filter: (p, st) => {
          if (!includeInBackup(p, { steam: gameOf(server.type) === 'steam', includeGame: !!opts.includeGame })) return false;
          if ('isFile' in st && st.isFile()) manifest.contentBytes += st.size;
          return true;
        },
      },
      ['.'],
    );
    const size = (await fsp.stat(file)).size;
    const row = await queryOne<BackupRow>(
      `INSERT INTO backups (server_id, file, size_bytes, kind, created_by, note, server_version, manifest) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [server.id, fileName, size, kind, userId, note ?? null, JSON.stringify(versionOf(server)), JSON.stringify(manifest)],
    );
    runtime.systemLog(server.id, `[servcrafty] backup complete (${(size / 1048576).toFixed(1)} MB)`);
    bus.emit('notify', server.id, 'backup.created', { file: fileName, sizeBytes: size, kind });
    return row!;
  } catch (err) {
    await fsp.rm(file, { force: true }).catch(() => undefined);
    runtime.systemLog(server.id, `[servcrafty] backup failed: ${errorMessage(err)}`);
    bus.emit('notify', server.id, 'backup.failed', { error: errorMessage(err), kind });
    throw err;
  } finally {
    await resume();
    busy.delete(server.id);
  }
}

export async function deleteBackup(b: BackupRow): Promise<void> {
  await fsp.rm(backupPath(b), { force: true });
  await query('DELETE FROM backups WHERE id = $1', [b.id]);
}

/** Keep only the newest `keep` backups of the given kind. */
export async function pruneBackups(serverId: string, keep: number, kind: 'scheduled' | 'manual' = 'scheduled'): Promise<number> {
  const old = await query<BackupRow>(
    `SELECT * FROM backups WHERE server_id = $1 AND kind = $2 ORDER BY created_at DESC OFFSET $3`,
    [serverId, kind, Math.max(0, keep)],
  );
  for (const b of old) await deleteBackup(b);
  return old.length;
}

/**
 * Restore a backup: the server is stopped, its directory swapped for the archive
 * contents (the previous contents are kept until extraction succeeds), and restarted
 * if it was running. The version and type the server had at the time of the backup come back too.
 */
export async function restoreBackup(server: ServerRow, b: BackupRow): Promise<void> {
  if (busy.has(server.id)) throw conflict('A backup or restore is already in progress', 'backup_in_progress');
  const archive = backupPath(b);
  try {
    await fsp.access(archive, fs.constants.R_OK);
  } catch {
    throw notFound('Backup archive is missing on disk', 'backup_file_missing');
  }
  busy.add(server.id);
  const wasRunning = runtime.isRunning(server.id);
  try {
    if (wasRunning) await runtime.stop(server.id, false, false);
    const dir = serverDir(server.id);
    const aside = `${dir}.pre-restore-${Date.now()}`;
    await fsp.rename(dir, aside).catch(async (err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
    });
    try {
      await fsp.mkdir(dir, { recursive: true });
      await tar.x({ file: archive, cwd: dir, strict: true });
      if (gameOf(server.type) === 'steam') {
        // Backups usually leave the game install out: keep the current one instead of forcing a re-download.
        for (const d of STEAM_REDOWNLOADABLE) {
          const inArchive = await fsp.stat(path.join(dir, d)).then(() => true, () => false);
          if (inArchive) continue;
          await fsp.rename(path.join(aside, d), path.join(dir, d)).catch(() => undefined);
        }
      }
      const v = b.server_version;
      if (v && gameOf(v.type) === gameOf(server.type)) {
        // The files belong to that version and type; another one could damage or not even see the world.
        await query(
          `UPDATE servers SET type=$2, mc_version=$3, loader_version=$4, modpack=$5, java_args=$6, soulshale=$7 WHERE id=$1`,
          [server.id, v.type, v.mcVersion, v.loaderVersion, v.modpack && JSON.stringify(v.modpack), v.javaArgs, v.soulshale && JSON.stringify(v.soulshale)],
        );
      }
      await fsp.rm(aside, { recursive: true, force: true });
    } catch (err) {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      await fsp.rename(aside, dir).catch(() => undefined);
      throw err;
    }
    runtime.systemLog(server.id, `[servcrafty] restored backup ${b.file}`);
  } finally {
    busy.delete(server.id);
  }
  if (wasRunning) await runtime.start(server.id, { keepsShare: true });
}
