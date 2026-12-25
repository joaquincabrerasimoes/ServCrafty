import crypto from 'node:crypto';
import { notFound } from './errors.js';
import { fetchJson } from './http.js';

export type MinecraftProfile = {
  uuid: string;
  name: string;
};

function dashed(hex: string): string {
  const h = hex.replace(/-/g, '').toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** UUID v3 as computed by the vanilla server in offline mode. */
export function offlineUuid(name: string): string {
  const md5 = crypto.createHash('md5').update(`OfflinePlayer:${name}`).digest();
  md5[6] = (md5[6]! & 0x0f) | 0x30;
  md5[8] = (md5[8]! & 0x3f) | 0x80;
  return dashed(md5.toString('hex'));
}

/** Profile of a player name (or UUID). Names on offline-mode servers get the UUID such a server computes. */
export async function minecraftProfile(player: string, onlineMode: boolean): Promise<MinecraftProfile> {
  const hex = player.replace(/-/g, '');
  const isUuid = /^[0-9a-f]{32}$/i.test(hex);
  if (!isUuid && !onlineMode) return { uuid: offlineUuid(player), name: player };
  try {
    const p = await fetchJson<{ id: string; name: string }>(
      isUuid
        ? `https://sessionserver.mojang.com/session/minecraft/profile/${hex}`
        : `https://api.mojang.com/users/profiles/minecraft/${encodeURIComponent(player)}`,
    );
    return { uuid: dashed(p.id), name: p.name };
  } catch {
    throw notFound(`Unknown Minecraft account "${player}"`, 'unknown_player');
  }
}
