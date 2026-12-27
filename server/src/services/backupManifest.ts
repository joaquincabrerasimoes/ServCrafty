import { APP_VERSION } from '../config.js';
import { query } from '../db/pool.js';
import { publicMarker, publicSet } from '../lib/bluemapMarkers.js';
import { listMarkers, listSets } from './bluemapMarkers.js';
import type { BackupRow, BackupVersion } from './backups.js';
import { getEntry } from './gameDefinitions.js';
import type { ScheduleRow } from './scheduler.js';
import { configOf, type ServerConfig } from './servers.js';
import type { ServerRow } from './types.js';
import type { WebhookRow } from './webhooks.js';

export const BACKUP_FORMAT = 'servcrafty-backup';
export const BACKUP_FORMAT_VERSION = 1;

/** Everything the panel knows about a server that is not in its files. Contains its passwords and webhook addresses. */
export interface BackupManifest {
  format: typeof BACKUP_FORMAT;
  version: number;
  createdAt: string;
  panelVersion: string;
  server: { id: string; name: string; port: number; autoStart: boolean; config: ServerConfig };
  schedules: Pick<ScheduleRow, 'cron' | 'action' | 'payload' | 'enabled'>[];
  webhooks: Pick<WebhookRow, 'name' | 'url' | 'kind' | 'events' | 'enabled' | 'secret'>[];
  bluemap: { sets: unknown[]; markers: unknown[] } | null;
  /** SteamCMD games: the definition, when it is not one that comes with the panel. */
  gameDefinition: unknown;
  /** SteamCMD games: the archive has the game itself too. */
  includesGame: boolean;
  /** Size of the files once unpacked (0 = unknown). */
  contentBytes: number;
}

export async function manifestOf(server: ServerRow, opts: { includesGame: boolean }): Promise<BackupManifest> {
  const [schedules, webhooks] = await Promise.all([
    query<ScheduleRow>('SELECT * FROM schedules WHERE server_id = $1 ORDER BY created_at', [server.id]),
    query<WebhookRow>('SELECT * FROM webhooks WHERE server_id = $1 ORDER BY created_at', [server.id]),
  ]);
  const config = configOf(server);
  if (server.steam) {
    const { gameId, vars, updateOnStart, workshop, platform } = server.steam;
    // Unlike a duplicate, a restored server keeps its generated passwords.
    config.steam = { gameId, vars, updateOnStart, workshop: workshop ?? [], ...(platform ? { platform } : {}) };
  }
  const entry = server.steam ? getEntry(server.steam.gameId) : null;
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_FORMAT_VERSION,
    createdAt: new Date().toISOString(),
    panelVersion: APP_VERSION,
    server: { id: server.id, name: server.name, port: server.port, autoStart: server.auto_start, config },
    schedules: schedules.map(({ cron, action, payload, enabled }) => ({ cron, action, payload, enabled })),
    webhooks: webhooks.map(({ name, url, kind, events, enabled, secret }) => ({ name, url, kind, events, enabled, secret })),
    bluemap: server.bluemap?.enabled ? { sets: (await listSets(server.id)).map(publicSet), markers: (await listMarkers(server.id)).map(publicMarker) } : null,
    gameDefinition: entry && !entry.builtin ? entry.definition : null,
    includesGame: opts.includesGame,
    contentBytes: 0,
  };
}

/** The manifest of a stored backup. Backups from before manifests get today's configuration with the version they had. */
export async function manifestOfBackup(server: ServerRow, b: BackupRow): Promise<BackupManifest> {
  if (b.manifest) return b.manifest;
  const m = await manifestOf(server, { includesGame: false });
  const v: BackupVersion | null = b.server_version;
  if (v) {
    const { soulshale, ...rest } = v;
    m.server.config = { ...m.server.config, ...rest, soulshale };
  }
  return { ...m, createdAt: b.created_at.toISOString() };
}
