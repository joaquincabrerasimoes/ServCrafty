import fsp from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { AppError } from '../lib/errors.js';
import { copyTree, dirSize, freeBytes } from '../lib/fsutil.js';
import { gameOf } from '../lib/games.js';
import { INCOMPLETE_MARKER } from '../lib/serverChange.js';
import { includeInBackup, withQuietFiles } from './backups.js';
import { serverDir } from './docker.js';
import { shareGameFiles, usesOwnFiles } from './gameFiles.js';
import { assertNoJob, startJob, type ServerJob } from './jobs.js';
import { configOf, createServer, deleteServer } from './servers.js';
import type { ServerRow, UserRow } from './types.js';
import { rebindResourcePack } from './vanillaTweaks.js';

/** Leftovers of the original that a copy does not need: logs, locks, and the files kept from a world conversion. */
export const includeInCopy = (rel: string): boolean =>
  rel !== INCOMPLETE_MARKER && rel.split('/')[0] !== 'world-format-backup' && includeInBackup(rel, { steam: false, includeGame: true });

export async function assertFreeSpace(dir: string, needed: number, what: string): Promise<void> {
  await fsp.mkdir(dir, { recursive: true });
  const free = await freeBytes(dir);
  const mb = (n: number) => `${Math.ceil(n / 1048576)} MB`;
  if (free !== null && free < needed) throw new AppError(507, 'insufficient_storage', `Not enough disk space for ${what}: ${mb(needed)} needed, ${mb(free)} free`);
}

/**
 * Creates a server with the same settings and, unless it is a SteamCMD game (downloaded again on the first start),
 * the same files. The new server exists at once; copying runs as a job of the original, which may stay online.
 */
export async function duplicateServer(
  actor: UserRow,
  source: ServerRow,
  opts: { name: string; port?: number; copyFiles: boolean },
): Promise<{ server: ServerRow; job: ServerJob | null; done: Promise<void> }> {
  assertNoJob(source.id);
  const steam = gameOf(source.type) === 'steam';
  const copyFiles = opts.copyFiles && !steam;
  const from = serverDir(source.id);
  if (copyFiles) await assertFreeSpace(config().serversDir, await dirSize(from), 'the copy');
  const server = await createServer(actor, { ...configOf(source), name: opts.name, port: steam ? undefined : opts.port });
  // Files the user uploaded cannot be downloaded again: the copy shares them.
  if (steam && usesOwnFiles(source)) await shareGameFiles(source, server);
  if (!copyFiles) return { server, job: null, done: Promise.resolve() };
  const to = serverDir(server.id);
  const marker = path.join(to, INCOMPLETE_MARKER);
  const { job, done } = startJob('duplicate', source.id, server.id, async (ctx) => {
    ctx.step('copying');
    try {
      await fsp.mkdir(path.dirname(marker), { recursive: true });
      await fsp.writeFile(marker, '');
      await withQuietFiles(source, () => copyTree(from, to, includeInCopy));
      await rebindResourcePack(server, source.id);
      await fsp.rm(marker, { force: true });
    } catch (err) {
      await deleteServer(server);
      throw err;
    }
  });
  return { server, job, done };
}
