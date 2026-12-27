import { query, queryOne, tx, type Queryable } from '../db/pool.js';
import { ACTIVE_SQL, quotaShortageAtStart, runningLimitReached, shortage } from '../lib/capacity.js';
import { AppError, badRequest } from '../lib/errors.js';
import { getSetting, setSetting, SettingKeys } from './settings.js';
import type { ServerRow } from './types.js';
import { getUser, quotaUsage } from './users.js';

/** Host-wide caps shared by every user's servers combined. null = no cap. */
export interface GlobalLimits {
  maxServers: number | null;
  maxRamMb: number | null;
  maxCpu: number | null;
  maxDiskMb: number | null;
}

export interface HostUsage {
  servers: number;
  /** `ram_mb` and `cpu`: active servers only (lib/capacity.ts). */
  ram_mb: number;
  cpu: number;
  disk_mb: number;
}

const NONE: GlobalLimits = { maxServers: null, maxRamMb: null, maxCpu: null, maxDiskMb: null };

export async function getGlobalLimits(): Promise<GlobalLimits> {
  const v = await getSetting<Partial<GlobalLimits>>(SettingKeys.globalLimits);
  return { ...NONE, ...(v ?? {}) };
}

export async function setGlobalLimits(limits: Partial<GlobalLimits>): Promise<GlobalLimits> {
  const merged = { ...(await getGlobalLimits()), ...limits };
  await setSetting(SettingKeys.globalLimits, merged);
  return merged;
}

export async function hostUsage(excludeServerId?: string, client?: Queryable): Promise<HostUsage> {
  const r = await queryOne<{ servers: number; ram: number; cpu: number; disk: number }>(
    `SELECT count(*)::int AS servers, coalesce(sum(memory_mb) FILTER (WHERE ${ACTIVE_SQL}), 0)::int AS ram,
            coalesce(sum(cpu) FILTER (WHERE ${ACTIVE_SQL}), 0)::float8 AS cpu, coalesce(sum(coalesce(disk_mb, 0)), 0)::int AS disk
     FROM servers WHERE id::text <> $1`,
    [excludeServerId ?? ''],
    client,
  );
  return { servers: r?.servers ?? 0, ram_mb: r?.ram ?? 0, cpu: r?.cpu ?? 0, disk_mb: r?.disk ?? 0 };
}

/** Serializes everything that takes a share of the capacity, so two requests cannot both squeeze under a limit. */
export async function lockCapacity(client: Queryable): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('servcrafty-host-cap'))`);
}

/**
 * Enforce the host-wide caps for everyone, admins included. RAM and CPU of the other running servers only
 * count when this one is `active`; otherwise it must just fit by itself, and the start checks the rest.
 * `current` is the server's present allocation when it is being edited: a resource is only checked when the edit increases it, so lowering a cap
 * never blocks an unrelated change or a shrink.
 */
export async function assertHostCap(
  want: { memoryMb: number; cpu: number; diskMb: number | null },
  opts: { excludeServerId?: string; active?: boolean; current?: { memoryMb: number; cpu: number; diskMb: number | null }; client?: Queryable } = {},
): Promise<void> {
  const caps = await getGlobalLimits();
  if (Object.values(caps).every((v) => v == null)) return;
  if (opts.client) await lockCapacity(opts.client);
  const used = await hostUsage(opts.excludeServerId, opts.client);
  const cur = opts.current;
  const fail = (what: string) => {
    throw badRequest(`Host capacity exceeded: ${what}`, 'host_capacity_exceeded');
  };
  if (caps.maxServers != null && !cur && used.servers + 1 > caps.maxServers) fail(`the host allows at most ${caps.maxServers} servers`);
  const short = shortage(want, opts.active ? { memoryMb: used.ram_mb, cpu: used.cpu } : { memoryMb: 0, cpu: 0 }, {
    maxRamMb: !cur || want.memoryMb > cur.memoryMb ? caps.maxRamMb : null,
    maxCpu: !cur || want.cpu > cur.cpu ? caps.maxCpu : null,
  });
  if (short) fail(short);
  if (caps.maxDiskMb != null && (!cur || (want.diskMb !== cur.diskMb && (want.diskMb == null || cur.diskMb == null || want.diskMb > cur.diskMb)))) {
    if (want.diskMb == null) fail('a disk limit is required because the host has a disk cap');
    else if (used.disk_mb + want.diskMb > caps.maxDiskMb) fail(`disk ${used.disk_mb + want.diskMb} MB > ${caps.maxDiskMb} MB`);
  }
}

/** Throws when starting `server` would put the running servers over its owner's quota or a host cap. */
export async function assertCapacityToStart(server: ServerRow, client?: Queryable): Promise<void> {
  const want = { memoryMb: server.memory_mb, cpu: server.cpu };
  const owner = await getUser(server.owner_id);
  const own = await quotaUsage(owner.id, server.id, client);
  const count = runningLimitReached(own.running, owner.max_running_servers);
  if (count) throw badRequest(`Quota exceeded: ${count}${own.running > 0 ? '. Stop another server first' : ''}`, 'quota_exceeded');
  const quota = quotaShortageAtStart(want, { memoryMb: own.ram_mb, cpu: own.cpu }, { maxRamMb: owner.max_ram_mb, maxCpu: owner.max_cpu });
  if (quota) throw badRequest(`Quota exceeded: ${quota}. Stop another server or lower the resources of this one`, 'quota_exceeded');
  const host = await hostUsage(server.id, client);
  const cap = shortage(want, { memoryMb: host.ram_mb, cpu: host.cpu }, await getGlobalLimits());
  if (cap) throw badRequest(`Host capacity exceeded: ${cap}. Stop another server or lower the resources of this one`, 'host_capacity_exceeded');
}

/** Checks the capacity and takes it, by marking the server as starting, in one step. */
export async function reserveCapacity(serverId: string): Promise<void> {
  await tx(async (client) => {
    await lockCapacity(client);
    const server = await queryOne<ServerRow>('SELECT * FROM servers WHERE id = $1', [serverId], client);
    if (!server) return;
    await assertCapacityToStart(server, client);
    await query(`UPDATE servers SET status = 'starting' WHERE id = $1`, [serverId], client);
  });
}

export const isCapacityError = (err: unknown): boolean =>
  err instanceof AppError && (err.code === 'quota_exceeded' || err.code === 'host_capacity_exceeded');
