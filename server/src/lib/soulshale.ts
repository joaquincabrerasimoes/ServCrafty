import fsp from 'node:fs/promises';
import path from 'node:path';
import type Docker from 'dockerode';
import { z } from 'zod';
import type { ServerType } from './validation.js';

/**
 * Soulshale (https://soulshale.org): a Minecraft Java server written in Rust. It has its own image, not
 * the itzg one, so none of the itzg env vars apply: every key of its `soulshale.toml` and of
 * `server.properties` can be set as `SOULSHALE_<KEY>` ("-" -> "_", "." -> "__"). Such a variable wins over the
 * files at every start and is not written to them, so only what the panel owns is passed that way.
 */
export const SOULSHALE_TYPE = 'SOULSHALE' as const satisfies ServerType;
export const SOULSHALE_IMAGE = 'thoenehannes/soulshale';
/** User the image runs as; it never changes the ownership of /data itself. */
export const SOULSHALE_UID = 10001;
/** Exit code of `/soulshale restart`: the process manager (the panel) is expected to start it again. */
export const SOULSHALE_RESTART_EXIT = 75;

export function isSoulshaleType(type: ServerType | string): type is typeof SOULSHALE_TYPE {
  return type === SOULSHALE_TYPE;
}

// ---- configuration ----

/** `soulshale`: its own compact format, which no other server can read. `anvil`: Vanilla's region files. */
export const WORLD_FORMATS = ['soulshale', 'anvil'] as const;
export type WorldFormat = (typeof WORLD_FORMATS)[number];

export const soulshaleConfigSchema = z.object({ worldFormat: z.enum(WORLD_FORMATS).optional() }).strict();

/** Stored in `servers.soulshale`. */
export interface SoulshaleConfig {
  worldFormat: WorldFormat;
}

/** The complete config: `patch` over `current` over the defaults. */
export function mergeSoulshaleConfig(
  current: Partial<SoulshaleConfig> | null | undefined,
  patch?: Partial<SoulshaleConfig> | null,
): SoulshaleConfig {
  return { worldFormat: patch?.worldFormat ?? current?.worldFormat ?? 'soulshale' };
}

// ---- builds (image tags) ----

/** A published build: the fixed image tag `<version>-mc<minecraft>`. */
export interface SoulshaleBuild {
  version: string;
  mc: string;
}

const TAG = /^(\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?)-mc(\d+(?:\.\d+)+)$/;

/** Only fixed release tags; moving ones (`latest`, `beta`, `mc26.4-beta`) are ignored. */
export function parseSoulshaleTag(tag: string): SoulshaleBuild | null {
  const m = TAG.exec(tag);
  return m ? { version: m[1]!, mc: m[2]! } : null;
}

export const soulshaleTag = (b: SoulshaleBuild): string => `${b.version}-mc${b.mc}`;

const STAGES = ['alpha', 'beta', 'rc'];
function versionKey(v: string): number[] {
  const [core = '', pre] = v.split('-');
  const [stage = '', n = '0'] = (pre ?? '').split('.');
  // A release without a suffix is newer than its pre-releases.
  return [...core.split('.').map(Number), pre ? STAGES.indexOf(stage) : STAGES.length, Number(n)];
}

function compareKeys(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/** Builds of a list of image tags, newest first. */
export function soulshaleBuildsOf(tags: string[]): SoulshaleBuild[] {
  return tags
    .map(parseSoulshaleTag)
    .filter((b): b is SoulshaleBuild => !!b)
    .sort((a, b) => compareKeys(versionKey(b.version), versionKey(a.version)) || compareKeys(b.mc.split('.').map(Number), a.mc.split('.').map(Number)));
}

/** The newest build that fits; `LATEST` / an empty build mean "any". `builds` is newest first. */
export function pickSoulshaleBuild(builds: SoulshaleBuild[], mcVersion: string | null, version: string | null): SoulshaleBuild | null {
  const mc = !mcVersion || mcVersion.toUpperCase() === 'LATEST' ? null : mcVersion;
  return builds.find((b) => (!mc || b.mc === mc) && (!version || b.version === version)) ?? null;
}

/** Minecraft version of a Soulshale image reference, or null (custom tag). */
export function soulshaleMcOfImage(image: string): string | null {
  return image.startsWith(`${SOULSHALE_IMAGE}:`) ? (parseSoulshaleTag(image.slice(SOULSHALE_IMAGE.length + 1))?.mc ?? null) : null;
}

// ---- container ----

export interface SoulshaleServerInput {
  port: number;
  memory_mb: number;
  cpu: number;
  env: Record<string, string> | null;
  rcon_password: string;
  soulshale: Partial<SoulshaleConfig> | null;
}

export interface SoulshaleSpecContext {
  name: string;
  image: string;
  hostDir: string;
  network: string;
  labels: Record<string, string>;
  rconPort: number;
  /** Publish RCON on the loopback interface (development without access to the docker network). */
  rconPublishLocal: boolean;
  imageTagEnv: string;
}

const GAME_PORT = 25565;

/** Env the panel owns. Also protects the image's `STARTUP`, which its entrypoint runs through a shell. */
function managedEnv(s: SoulshaleServerInput, rconPort: number): Record<string, string> {
  return {
    SOULSHALE_EULA: 'true',
    SOULSHALE_SERVER_PORT: String(GAME_PORT),
    SOULSHALE_ENABLE_RCON: 'true',
    SOULSHALE_RCON__PORT: String(rconPort),
    SOULSHALE_RCON__PASSWORD: s.rcon_password,
    // Soulshale listens for RCON on 127.0.0.1 only by default, which the panel cannot reach.
    SOULSHALE_ADMIN__RCON_BIND: '0.0.0.0',
    // The setting decides the format on disk, so an existing world is converted at the start when it differs.
    // Soulshale verifies the new files first and keeps the originals in world-format-backup/.
    SOULSHALE_STORAGE__WORLD_FORMAT: mergeSoulshaleConfig(s.soulshale).worldFormat,
    SOULSHALE_STORAGE__CONVERT_WORLD: 'true',
    // An in-process restart would be invisible to the panel; let the container exit instead.
    SOULSHALE_RESTART__KEEP_PLAYERS: 'false',
    SOULSHALE_RESTART__EXIT_CODE: String(SOULSHALE_RESTART_EXIT),
  };
}

const BLOCKED_ENV = new Set(['STARTUP', 'SOULSHALE_SERVER_IP']);

/** Pure: the `createContainer` options of a Soulshale server. */
export function soulshaleContainerSpec(s: SoulshaleServerInput, ctx: SoulshaleSpecContext): Docker.ContainerCreateOptions {
  const managed = managedEnv(s, ctx.rconPort);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(s.env ?? {})) {
    if (k === ctx.imageTagEnv || BLOCKED_ENV.has(k) || k in managed) continue;
    env[k] = String(v);
  }
  Object.assign(env, managed);
  const game = `${GAME_PORT}/tcp`;
  const exposed: Record<string, object> = { [game]: {} };
  const bindings: Record<string, { HostIp?: string; HostPort: string }[]> = { [game]: [{ HostPort: String(s.port) }] };
  if (ctx.rconPublishLocal) {
    exposed[`${ctx.rconPort}/tcp`] = {};
    bindings[`${ctx.rconPort}/tcp`] = [{ HostIp: '127.0.0.1', HostPort: '' }];
  }
  // No JVM: the limit is the memory of the server. Soulshale reads it and sizes its caches from it.
  const memory = s.memory_mb * 1024 * 1024;
  return {
    name: ctx.name,
    Image: ctx.image,
    Env: Object.entries(env).map(([k, v]) => `${k}=${v}`),
    Labels: { ...ctx.labels },
    ExposedPorts: exposed,
    Tty: false,
    OpenStdin: true,
    StdinOnce: false,
    AttachStdin: false,
    HostConfig: {
      Binds: [`${ctx.hostDir}:/data`],
      PortBindings: bindings,
      Memory: memory,
      MemorySwap: memory,
      NanoCpus: Math.round(s.cpu * 1e9),
      NetworkMode: ctx.network,
      RestartPolicy: { Name: 'no' },
      LogConfig: { Type: 'json-file', Config: { 'max-size': '20m', 'max-file': '3' } },
    },
  };
}

// ---- files ----

/** Folders that never hold a live world (the first one keeps the originals of a conversion). */
const NOT_WORLDS = new Set(['world-format-backup', 'plugins', 'logs', 'backups', 'cache', '.servcrafty']);

/** True when a world in `dir` is stored in Soulshale's own format (`region/r.<x>.<z>.vwr`), which other servers cannot read. */
export async function hasOwnFormatWorld(dir: string, depth = 0): Promise<boolean> {
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return [];
    throw err; // unreadable: do not claim that the world is safe to open elsewhere
  });
  if (entries.some((e) => e.isFile() && /^r\.-?\d+\.-?\d+\.vwr$/.test(e.name))) return true;
  if (depth >= 7) return false;
  for (const e of entries) {
    if (!e.isDirectory() || (depth === 0 && NOT_WORLDS.has(e.name))) continue;
    if (await hasOwnFormatWorld(path.join(dir, e.name), depth + 1)) return true;
  }
  return false;
}
