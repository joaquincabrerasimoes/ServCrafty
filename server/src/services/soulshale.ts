import fsp from 'node:fs/promises';
import path from 'node:path';
import { soulshaleBuilds } from '../catalog/soulshale.js';
import { badRequest, errorMessage } from '../lib/errors.js';
import { readJson, writeJsonAtomic } from '../lib/fsutil.js';
import { minecraftProperties, type MinecraftConfig } from '../lib/minecraftConfig.js';
import { minecraftProfile, type MinecraftProfile } from '../lib/mojang.js';
import { serializeProperties } from '../lib/properties.js';
import { pickSoulshaleBuild, soulshaleTag, type SoulshaleBuild } from '../lib/soulshale.js';

/**
 * Image tag for a server. An exact version + build is used as is; otherwise the newest matching build is
 * looked up at every start. `localBuilds` (images already on the host) is the fallback when Docker Hub cannot be reached.
 */
export async function resolveSoulshaleTag(
  server: { mc_version: string; loader_version: string | null },
  localBuilds: () => Promise<SoulshaleBuild[]>,
  onProgress: (line: string) => void,
  published: () => Promise<SoulshaleBuild[]> = soulshaleBuilds,
): Promise<string> {
  const mc = server.mc_version || 'LATEST';
  const version = server.loader_version || null;
  if (version && mc.toUpperCase() !== 'LATEST') return soulshaleTag({ version, mc });
  let builds: SoulshaleBuild[];
  try {
    builds = await published();
  } catch (err) {
    onProgress(`[servcrafty] could not list the Soulshale builds (${errorMessage(err)}); using the newest one on this host`);
    builds = await localBuilds();
  }
  const pick = pickSoulshaleBuild(builds, mc, version);
  if (pick) return soulshaleTag(pick);
  const known = [...new Set(builds.map((b) => b.mc))].join(', ') || 'none';
  throw badRequest(`No Soulshale build${version ? ` ${version}` : ''} for Minecraft ${mc} (available: ${known})`, 'no_soulshale_build');
}

/**
 * Write the initial Minecraft configuration as files. The itzg image does this from env vars; Soulshale's env vars
 * would override the files at every start, so later edits in the Properties tab would have no effect.
 * server.properties comes last: its presence marks the first start as done.
 */
export async function writeInitialFiles(
  dir: string,
  cfg: MinecraftConfig,
  onProgress: (line: string) => void,
  lookup: (player: string, onlineMode: boolean) => Promise<MinecraftProfile> = minecraftProfile,
): Promise<void> {
  const props = minecraftProperties(cfg);
  const online = props['online-mode'] !== 'false';
  const addPlayers = async (file: string, players: string[] | undefined, extra: Record<string, unknown>) => {
    if (!players?.length) return;
    const p = path.join(dir, file);
    const stored = await readJson<{ uuid?: string }[]>(p, []);
    const list = Array.isArray(stored) ? stored : [];
    for (const player of players) {
      try {
        const profile = await lookup(player, online);
        if (!list.some((e) => e.uuid === profile.uuid)) list.push({ ...profile, ...extra });
      } catch (err) {
        onProgress(`[servcrafty] WARNING: "${player}" was not added to ${file}: ${errorMessage(err)}`);
      }
    }
    await writeJsonAtomic(p, list);
  };
  await addPlayers('whitelist.json', cfg.whitelist?.users, {});
  await addPlayers('ops.json', cfg.ops, { level: 4, bypassesPlayerLimit: false });
  await fsp.writeFile(path.join(dir, 'server.properties'), serializeProperties(props));
}
