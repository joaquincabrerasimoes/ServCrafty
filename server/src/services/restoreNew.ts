import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { z } from 'zod';
import { config } from '../config.js';
import { query, queryOne } from '../db/pool.js';
import { extractBackup, readManifestText } from '../lib/backupArchive.js';
import { AppError, badRequest, errorMessage, notFound } from '../lib/errors.js';
import { freeBytes } from '../lib/fsutil.js';
import { gameOf } from '../lib/games.js';
import { writePiece } from '../lib/pieces.js';
import { INCOMPLETE_MARKER } from '../lib/serverChange.js';
import { assertPublicUrl } from '../lib/ssrf.js';
import { BACKUP_FORMAT, BACKUP_FORMAT_VERSION, manifestOfBackup, type BackupManifest } from './backupManifest.js';
import { backupPath, type BackupRow } from './backups.js';
import { enableBluemap } from './bluemap.js';
import { createMarker, createSet, userActor } from './bluemapMarkers.js';
import { serverDir } from './docker.js';
import { assertFreeSpace } from './duplicate.js';
import { webhookEvents } from './events.js';
import { canAuthorGames, createCustomDefinition, deleteCustomDefinition, getDefinition } from './gameDefinitions.js';
import { usesOwnFiles } from './gameFiles.js';
import { startJob, type JobContext, type ServerJob } from './jobs.js';
import { register, scheduleActions, schedulePayloadSchema, validateCron, validateSchedule, type ScheduleRow } from './scheduler.js';
import { createServer, deleteServer, serverConfigSchema } from './servers.js';
import type { ServerRow, UserRow } from './types.js';
import { rebindResourcePack } from './vanillaTweaks.js';

/** Creates a server from a complete backup: a stored one, or a file the user uploads (which may come from anywhere). */

const manifestSchema = z.object({
  format: z.literal(BACKUP_FORMAT),
  version: z.number().int().min(1),
  createdAt: z.string().datetime(),
  panelVersion: z.string().max(40).default(''),
  server: z.object({
    id: z.string().uuid(),
    name: z.string().trim().min(1).max(64),
    port: z.number().int().min(1).max(65535),
    autoStart: z.boolean().default(false),
    config: serverConfigSchema,
  }),
  schedules: z
    .array(z.object({ cron: z.string().min(9).max(120), action: z.enum(scheduleActions), payload: schedulePayloadSchema, enabled: z.boolean() }))
    .max(500)
    .default([]),
  webhooks: z
    .array(
      z.object({
        name: z.string().max(64).nullable(),
        url: z.string().url().max(2000).regex(/^https?:\/\//i),
        kind: z.enum(['discord', 'generic']),
        events: z.array(z.string().max(64)).max(100),
        enabled: z.boolean(),
        secret: z.string().max(200).nullable(),
      }),
    )
    .max(200)
    .default([]),
  bluemap: z
    .object({ sets: z.array(z.record(z.unknown())).max(5000), markers: z.array(z.record(z.unknown())).max(50_000) })
    .nullable()
    .default(null),
  gameDefinition: z.unknown().optional(),
  includesGame: z.boolean().default(false),
  contentBytes: z.number().min(0).default(0),
});
type Manifest = z.infer<typeof manifestSchema>;

/** Validates the JSON of a backup. */
export function parseManifest(json: unknown): Manifest {
  const head = z.object({ format: z.literal(BACKUP_FORMAT), version: z.number() }).safeParse(json);
  if (!head.success) throw notABackup();
  if (head.data.version > BACKUP_FORMAT_VERSION) throw badRequest('This backup was made by a newer version of ServCrafty. Update the panel first', 'backup_too_new');
  const r = manifestSchema.safeParse(json);
  if (r.success) return r.data;
  const i = r.error.issues[0]!;
  throw badRequest(`The configuration in the backup is not valid: ${i.path.join('.')}: ${i.message}`, 'invalid_backup');
}

const notABackup = () => badRequest('This is not a complete ServCrafty backup. Use a file downloaded from the Backups tab', 'invalid_backup');

/** What the user sees before restoring: no secrets. */
export interface RestorePreview {
  name: string;
  type: string;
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

export function previewOf(m: Pick<Manifest, 'server' | 'createdAt' | 'schedules' | 'webhooks' | 'bluemap' | 'includesGame'>): RestorePreview {
  const c = m.server.config;
  return {
    name: m.server.name,
    type: c.type,
    gameId: gameIdOf(c),
    mcVersion: c.mcVersion ?? 'LATEST',
    createdAt: m.createdAt,
    memoryMb: c.memoryMb,
    cpu: c.cpu,
    diskMb: c.diskMb ?? null,
    schedules: m.schedules.length,
    webhooks: m.webhooks.length,
    bluemap: !!m.bluemap,
    includesGame: m.includesGame,
  };
}

function gameIdOf(c: Manifest['server']['config']): string | null {
  const id = (c.steam as { gameId?: unknown } | null | undefined)?.gameId;
  return typeof id === 'string' ? id : null;
}

// ---------------------------------------------------------------------------------------------
// Uploaded files

const UPLOAD_PREFIX = 'restore-';
const STALE_MS = 24 * 3600_000;
const MAX_UPLOAD_BYTES = 1024 ** 4;
/** Uploads a job is reading from. */
const inUse = new Set<string>();

const uploadFile = (user: UserRow, uploadId: string) => path.join(config().tmpDir, `${UPLOAD_PREFIX}${user.id}-${uploadId}`);

/** A user has one upload at a time; abandoned ones of everybody go after a day (and when the panel starts). */
async function dropOldUploads(user: UserRow, keep: string): Promise<void> {
  const dir = config().tmpDir;
  for (const f of await fsp.readdir(dir).catch(() => [] as string[])) {
    const file = path.join(dir, f);
    if (!f.startsWith(UPLOAD_PREFIX) || file === keep || inUse.has(file)) continue;
    const st = await fsp.stat(file).catch(() => null);
    if (f.startsWith(`${UPLOAD_PREFIX}${user.id}-`) || (st && Date.now() - st.mtimeMs > STALE_MS)) await fsp.rm(file, { force: true });
  }
}

export async function saveUploadPiece(user: UserRow, uploadId: string, offset: number, size: number, body: Readable): Promise<{ received: number; done: boolean }> {
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_UPLOAD_BYTES) throw badRequest('Invalid size or offset', 'invalid_piece');
  const file = uploadFile(user, uploadId);
  if (inUse.has(file)) throw badRequest('This upload is being restored', 'upload_in_use');
  if (offset === 0) {
    await dropOldUploads(user, file);
    await assertFreeSpace(config().tmpDir, size, 'the backup file');
  }
  let bad = false;
  const received = await writePiece(file, offset, size, body, (head) => {
    if (head[0] === 0x1f && head[1] === 0x8b) return;
    bad = true;
    throw notABackup();
  }).catch(async (err: unknown) => {
    if (bad) await fsp.rm(file, { force: true });
    throw err;
  });
  return { received, done: received === size };
}

export async function deleteUpload(user: UserRow, uploadId: string): Promise<void> {
  const file = uploadFile(user, uploadId);
  if (!inUse.has(file)) await fsp.rm(file, { force: true });
}

async function uploadManifest(user: UserRow, uploadId: string): Promise<{ file: string; manifest: Manifest }> {
  const file = uploadFile(user, uploadId);
  if (!(await fsp.stat(file).catch(() => null))) throw notFound('This upload is no longer there; send the file again', 'upload_not_found');
  const text = await readManifestText(file);
  if (text === null) throw notABackup();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw notABackup();
  }
  return { file, manifest: parseManifest(json) };
}

export const previewUpload = async (user: UserRow, uploadId: string): Promise<RestorePreview> => previewOf((await uploadManifest(user, uploadId)).manifest);

export const previewBackup = async (server: ServerRow, b: BackupRow): Promise<RestorePreview> => previewOf(parseManifest(await manifestOfBackup(server, b)));

// ---------------------------------------------------------------------------------------------
// Restoring

export const restoreOptionsSchema = z
  .object({
    name: z.string().trim().min(1).max(64).optional(),
    memoryMb: z.number().int().min(512).max(1_048_576).optional(),
    cpu: z.number().min(0.1).max(256).optional(),
    diskMb: z.number().int().min(256).nullable().optional(),
  })
  .strict();
export type RestoreOptions = z.infer<typeof restoreOptionsSchema>;

const jobs = new Map<string, { userId: string; job: ServerJob }>();

/** The job of a restore. Separate from the jobs of servers because a failed restore leaves no server behind. */
export function restoreJob(user: UserRow, jobId: string): ServerJob {
  const j = jobs.get(jobId);
  if (!j || j.userId !== user.id) throw notFound('Restore not found', 'job_not_found');
  return j.job;
}

export async function restoreUpload(user: UserRow, uploadId: string, opts: RestoreOptions): Promise<{ server: ServerRow; job: ServerJob }> {
  const { file, manifest } = await uploadManifest(user, uploadId);
  if (inUse.has(file)) throw badRequest('This upload is being restored', 'upload_in_use');
  inUse.add(file);
  try {
    const r = await restoreAsNew(user, file, manifest, opts);
    void r.done.then(async () => {
      inUse.delete(file);
      await fsp.rm(file, { force: true }).catch(() => undefined);
    });
    return r;
  } catch (err) {
    inUse.delete(file); // kept: the user can change the options and try again
    throw err;
  }
}

export async function restoreStored(user: UserRow, server: ServerRow, b: BackupRow, opts: RestoreOptions): Promise<{ server: ServerRow; job: ServerJob }> {
  const file = backupPath(b);
  if (!(await fsp.stat(file).catch(() => null))) throw notFound('Backup archive is missing on disk', 'backup_file_missing');
  return restoreAsNew(user, file, parseManifest(await manifestOfBackup(server, b)), opts);
}

async function restoreAsNew(user: UserRow, file: string, m: Manifest, opts: RestoreOptions): Promise<{ server: ServerRow; job: ServerJob; done: Promise<void> }> {
  await assertFreeSpace(config().serversDir, Math.max(m.contentBytes, (await fsp.stat(file)).size), 'the restored server');
  const notes: string[] = [];
  const newGame = await addMissingGame(user, m, notes);
  let server: ServerRow;
  try {
    server = await createFromManifest(user, m, opts, notes);
  } catch (err) {
    if (newGame) await deleteCustomDefinition(user, newGame).catch(() => undefined);
    throw err;
  }
  const { job, done } = startJob('restore', server.id, null, async (ctx) => {
    ctx.step('copying');
    for (const n of notes) ctx.note(n);
    try {
      const dir = serverDir(server.id);
      const free = await freeBytes(dir);
      const skipped = await extractBackup(file, dir, free === null ? null : Math.max(0, free - 512 * 1024 ** 2));
      if (skipped.length) ctx.note(`Left out, because they are links to places outside the server or special files: ${skipped.slice(0, 10).join(', ')}${skipped.length > 10 ? ` and ${skipped.length - 10} more` : ''}`);
      await rebindResourcePack(server, m.server.id);
      await restoreExtras(user, server, m, ctx);
      await fsp.rm(path.join(dir, INCOMPLETE_MARKER), { force: true });
    } catch (err) {
      await deleteServer(server);
      throw err;
    }
  });
  for (const [id, j] of jobs) if (jobs.size >= 100 && j.job.state !== 'running') jobs.delete(id);
  jobs.set(job.id, { userId: user.id, job });
  return { server, job, done };
}

/** A game that somebody defined on the other panel. Returns its id when it was added here. */
async function addMissingGame(user: UserRow, m: Manifest, notes: string[]): Promise<string | null> {
  const id = gameIdOf(m.server.config);
  if (!id || getDefinition(id)) return null;
  const def = m.gameDefinition as { id?: unknown } | null | undefined;
  if (!def || def.id !== id) throw badRequest(`This panel does not have the game "${id}"`, 'unknown_game');
  if (!canAuthorGames(user)) throw badRequest(`This panel does not have the game "${id}". The backup includes it, but only an administrator or somebody who may define games can add it`, 'unknown_game');
  await createCustomDefinition(user, def);
  notes.push(`The game definition "${id}" was added from the backup`);
  return id;
}

async function createFromManifest(user: UserRow, m: Manifest, opts: RestoreOptions, notes: string[]): Promise<ServerRow> {
  const c = m.server.config;
  const steam = gameOf(c.type) === 'steam';
  const input = {
    ...c,
    name: opts.name ?? m.server.name,
    memoryMb: opts.memoryMb ?? c.memoryMb,
    cpu: opts.cpu ?? c.cpu,
    diskMb: opts.diskMb !== undefined ? opts.diskMb : (c.diskMb ?? null),
  };
  const def = getDefinition(gameIdOf(c));
  if (steam && def && c.steam) {
    // The game may have fewer settings here than on the panel that made the backup.
    const known = new Set(def.variables.map((v) => v.key));
    const vars = (c.steam.vars ?? {}) as Record<string, unknown>;
    const gone = Object.keys(vars).filter((k) => !known.has(k));
    if (gone.length) notes.push(`Settings this panel's version of the game does not have: ${gone.join(', ')}`);
    input.steam = { ...c.steam, vars: Object.fromEntries(Object.entries(vars).filter(([k]) => known.has(k))) };
  }
  const seed = async (dir: string) => {
    await fsp.mkdir(path.join(dir, path.dirname(INCOMPLETE_MARKER)), { recursive: true });
    await fsp.writeFile(path.join(dir, INCOMPLETE_MARKER), '');
  };
  let server: ServerRow;
  try {
    server = await createServer(user, { ...input, port: steam ? undefined : m.server.port }, seed);
  } catch (err) {
    if (!(err instanceof AppError) || (err.code !== 'port_in_use' && err.code !== 'port_not_in_pool')) throw err;
    server = await createServer(user, input, seed);
  }
  if (server.port !== m.server.port) notes.push(`The port is now ${server.port}; it was ${m.server.port}`);
  if (steam && !m.includesGame) {
    notes.push(usesOwnFiles(server) ? 'The backup does not include the game files: add them in the Game files tab' : 'The backup does not include the game itself: it is downloaded on the first start');
  }
  return server;
}

/** Schedules, webhooks, BlueMap and auto-start. A part that cannot be restored is reported and does not stop the rest. */
async function restoreExtras(user: UserRow, server: ServerRow, m: Manifest, ctx: JobContext): Promise<void> {
  const attempt = async (what: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (err) {
      ctx.note(`${what} could not be restored: ${errorMessage(err)}`);
    }
  };
  if (m.bluemap) {
    const { sets, markers } = m.bluemap;
    // Whoever made the backup had accepted the download; the map itself is rendered again from the world.
    await attempt('BlueMap', () => enableBluemap(server, true));
    await attempt('Map markers', async () => {
      const ids = new Map<unknown, string>();
      for (const { id, ...set } of sets) ids.set(id, (await createSet(server.id, set)).id);
      for (const { id: _id, createdBy: _by, createdAt: _at, updatedAt: _up, setId, ...marker } of markers) {
        await createMarker(server.id, userActor(user.id), { ...marker, setId: ids.get(setId) });
      }
    });
  }
  for (const w of m.webhooks) {
    await attempt(`Webhook "${w.name ?? w.kind}"`, async () => {
      await assertPublicUrl(w.url);
      const events = w.events.filter((e) => (webhookEvents as readonly string[]).includes(e));
      // No events means all of them, which is not what this webhook was set to.
      if (w.events.length && !events.length) throw new Error('its events do not exist here');
      await query('INSERT INTO webhooks (server_id, owner_id, name, url, kind, events, enabled, secret) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [
        server.id,
        user.id,
        w.name,
        w.url,
        w.kind,
        events,
        w.enabled,
        w.secret || null,
      ]);
    });
  }
  for (const s of m.schedules) {
    await attempt(`Schedule "${s.cron}" (${s.action})`, async () => {
      validateCron(s.cron);
      validateSchedule(s.action, s.payload);
      const row = await queryOne<ScheduleRow>('INSERT INTO schedules (server_id, cron, action, payload, enabled) VALUES ($1,$2,$3,$4,$5) RETURNING *', [
        server.id,
        s.cron,
        s.action,
        JSON.stringify(s.payload),
        s.enabled,
      ]);
      register(row!);
    });
  }
  if (m.server.autoStart) await query('UPDATE servers SET auto_start = true WHERE id = $1', [server.id]);
}

export type { BackupManifest };
