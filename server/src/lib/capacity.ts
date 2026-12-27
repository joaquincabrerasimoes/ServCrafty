/**
 * Memory and CPU are only used while a server is up, so only active servers count towards quotas and host
 * caps. The number of servers and their disk space count always.
 */
export const ACTIVE_SQL = `status NOT IN ('stopped', 'crashed')`;

export interface Load {
  memoryMb: number;
  cpu: number;
}

export interface LoadLimits {
  maxRamMb: number | null;
  maxCpu: number | null;
}

/**
 * What does not fit when `want` is added to `used`, as text, or null when all of it fits.
 * A null limit is not checked.
 */
export function shortage(want: Load, used: Load, max: LoadLimits): string | null {
  const suffix = (n: number, unit: string) => (n > 0 ? ` (${n} ${unit} of it used by running servers)` : '');
  const ram = used.memoryMb + want.memoryMb;
  if (max.maxRamMb != null && ram > max.maxRamMb) return `RAM ${ram} MB > ${max.maxRamMb} MB${suffix(used.memoryMb, 'MB')}`;
  const cpu = used.cpu + want.cpu;
  if (max.maxCpu != null && cpu > max.maxCpu + 1e-9)
    return `CPU ${Number(cpu.toFixed(2))} > ${max.maxCpu} cores${suffix(Number(used.cpu.toFixed(2)), 'cores')}`;
  return null;
}

/** Text when one more running server would be over `max`, or null. `running`: the owner's other active servers. */
export function runningLimitReached(running: number, max: number | null): string | null {
  if (max == null || running + 1 <= max) return null;
  if (max === 0) return 'this account may not run servers';
  return `this account may run ${max} server${max === 1 ? '' : 's'} at the same time, and ${running} ${running === 1 ? 'is' : 'are'} running`;
}

/**
 * The owner's quota when a server starts. An admin may have given one server more than the quota of its owner:
 * it can still run, but only while no other server of theirs does.
 */
export function quotaShortageAtStart(want: Load, used: Load, max: LoadLimits): string | null {
  return shortage(want, used, {
    maxRamMb: used.memoryMb > 0 ? max.maxRamMb : null,
    maxCpu: used.cpu > 0 ? max.maxCpu : null,
  });
}
