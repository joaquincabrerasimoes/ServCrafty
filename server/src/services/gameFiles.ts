import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { config } from '../config.js';
import { query } from '../db/pool.js';
import { AppError, badRequest, conflict } from '../lib/errors.js';
import { downloadFile } from '../lib/http.js';
import { writePiece } from '../lib/pieces.js';
import { archiveMap, gameFileTarget, gameLanguage, languageArgs, missingGameFiles, ownGame, serverFiles, validFileSize, validGameFile, zoneMaps, type OwnGame } from '../lib/ownGames.js';
import { extractZip, listZip } from '../lib/zip.js';
import { loadServerFor } from './access.js';
import { serverDir } from './docker.js';
import { assertDiskRoom } from './files.js';
import { getDefinition } from './gameDefinitions.js';
import * as runtime from './runtime.js';
import type { ServerRow, UserRow } from './types.js';

const gameDir = (id: string) => path.join(serverDir(id), 'game');
const part = (file: string) => `${file}.part`;

/** The game of a server whose files the user supplies; null for every other server. */
function gameOfServer(server: ServerRow): OwnGame | null {
  const def = getDefinition(server.steam?.gameId);
  return def?.steam.source === 'files' ? ownGame(def.profile) : null;
}

export const usesOwnFiles = (server: ServerRow): boolean => !!gameOfServer(server);

function needGame(server: ServerRow): OwnGame {
  const g = gameOfServer(server);
  if (!g) throw badRequest('The files of this game are not uploaded by the user', 'no_own_game_files');
  return g;
}

function assertStopped(server: ServerRow): void {
  if (runtime.isRunning(server.id)) throw conflict('Stop the server first', 'server_running');
}

interface InstalledFile {
  path: string;
  size: number;
}

/** The files of the user's copy that are on the server (not those of the community server). */
async function installedFiles(g: OwnGame, serverId: string): Promise<InstalledFile[]> {
  const root = gameDir(serverId);
  const names = (await fsp.readdir(path.join(root, 'main')).catch(() => [] as string[])).map((f) => `main/${f}`);
  const zones = await fsp.readdir(path.join(root, 'zone'), { withFileTypes: true }).catch(() => []);
  for (const z of zones) if (z.isDirectory()) names.push(...(await fsp.readdir(path.join(root, 'zone', z.name))).map((f) => `zone/${z.name}/${f}`));
  const own = names.filter((f) => gameFileTarget(g, f) === f);
  return Promise.all(own.map(async (f) => ({ path: f, size: (await fsp.stat(path.join(root, f))).size })));
}

const mapCache = new Map<string, string[]>();

/** Maps inside the archives; each archive is read once. */
async function archiveMaps(serverId: string, files: InstalledFile[]): Promise<string[]> {
  const maps = new Set<string>();
  for (const f of files) {
    const file = path.join(gameDir(serverId), f.path);
    const st = await fsp.stat(file);
    const key = `${file}:${st.size}:${st.mtimeMs}`;
    let found = mapCache.get(key);
    if (!found) {
      found = (await listZip(file).catch(() => [])).flatMap((e) => archiveMap(e.name) ?? []);
      if (mapCache.size > 500) mapCache.clear();
      mapCache.set(key, found);
    }
    for (const m of found) maps.add(m);
  }
  return [...maps].sort();
}

export async function filesOverview(user: UserRow, server: ServerRow) {
  const g = needGame(server);
  const files = await installedFiles(g, server.id);
  const names = files.map((f) => f.path);
  const missing = missingGameFiles(g, names);
  // Other servers the files can be taken from.
  const sources: { id: string; name: string }[] = [];
  if (missing.length) {
    const others = await query<{ id: string; name: string }>("SELECT id, name FROM servers WHERE steam->>'gameId' = $1 AND id <> $2 ORDER BY name", [server.steam!.gameId, server.id]);
    for (const o of others) {
      const allowed = await loadServerFor(user, o.id, 'manager').then(() => true, () => false);
      if (allowed && !missingGameFiles(g, (await installedFiles(g, o.id)).map((f) => f.path)).length) sources.push({ id: o.id, name: o.name });
    }
  }
  return {
    game: { name: g.name, version: g.gameVersion, dir: g.dir, folders: g.userDirs },
    /** Which files to send, for the page that picks them out of the folder. */
    patterns: g.patterns,
    ready: !missing.length,
    files,
    missing,
    language: gameLanguage(names),
    maps: g.zones.length ? zoneMaps(names) : await archiveMaps(server.id, files),
    sources,
  };
}

/** One piece of a game file (lib/pieces.ts); the file appears under its name once it is complete. */
export async function savePiece(server: ServerRow, rel: string, offset: number, size: number, body: Readable): Promise<{ path: string; received: number; done: boolean }> {
  const g = needGame(server);
  assertStopped(server);
  const target = gameFileTarget(g, rel);
  if (!target) throw badRequest('The server does not use this file', 'not_a_game_file');
  if (!validFileSize(size)) throw badRequest('Invalid size or offset', 'invalid_piece');
  if (offset === 0) await assertDiskRoom(server, size);
  const file = path.join(gameDir(server.id), target);
  let invalid = false;
  const received = await writePiece(part(file), offset, size, body, (head) => {
    if (validGameFile(target, head)) return;
    invalid = true;
    throw badRequest(`${target} is not a file of the PC version of ${g.name}, or it is damaged`, 'invalid_game_file');
  }).catch(async (err: unknown) => {
    if (invalid) await fsp.rm(part(file), { force: true });
    throw err;
  });
  if (received === size) await fsp.rename(part(file), file);
  return { path: target, received, done: received === size };
}

/** Gives `to` the game files of `from`. Hard links, so they take no extra space; a copy where links do not work. */
export async function shareGameFiles(from: ServerRow, to: ServerRow): Promise<number> {
  const g = needGame(from);
  if (needGame(to) !== g) throw badRequest('The other server runs a different game', 'different_game');
  assertStopped(to);
  const files = await installedFiles(g, from.id);
  for (const f of files) {
    const src = path.join(gameDir(from.id), f.path);
    const dest = path.join(gameDir(to.id), f.path);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.rm(dest, { force: true });
    await fsp.link(src, dest).catch(() => fsp.copyFile(src, dest));
  }
  return files.length;
}

/** Before a start: refuse it while files of the game are missing. */
export async function assertGameFiles(server: ServerRow): Promise<void> {
  const g = gameOfServer(server);
  if (!g) return;
  const missing = missingGameFiles(g, (await installedFiles(g, server.id)).map((f) => f.path));
  if (missing.length) throw new AppError(409, 'game_files_missing', `Add the files of your copy of ${g.name} first (Game files tab)`, { missing });
}

const fetching = new Map<string, Promise<string>>();

/** The community server of a game, downloaded once for all servers. */
function communityServer(g: OwnGame, log: (line: string) => void): Promise<string> {
  const name = `${g.server.toLowerCase()}-${g.version}`;
  let job = fetching.get(name);
  if (job) return job;
  job = (async () => {
    const dir = path.join(config().dataDir, 'cache', name);
    if (fs.existsSync(dir)) return dir;
    log(`[servcrafty] downloading ${g.server} ${g.version} (this can take a few minutes)`);
    const tmp = `${dir}.tmp`;
    await fsp.rm(tmp, { recursive: true, force: true });
    for (const d of g.downloads) {
      const dest = path.join(tmp, d.file ?? 'package.zip');
      await downloadFile(d.url, dest, { algo: 'sha256', hex: d.sha256 });
      if (!d.zip) continue;
      await extractZip(dest, tmp, { stripPrefix: d.zip.root, skip: (n) => !d.zip!.files.includes(n) });
      await fsp.rm(dest);
    }
    for (const f of g.executables) await fsp.chmod(path.join(tmp, f), 0o755);
    await fsp.rename(tmp, dir);
    return dir;
  })().finally(() => fetching.delete(name));
  fetching.set(name, job);
  return job;
}

const SERVER_CFG = `// Your own settings. ServCrafty never changes this file; it is read after the settings of the Settings tab.
// Example: set scr_tdm_timelimit "15"
`;

async function linkInto(link: string, target: string): Promise<void> {
  const st = await fsp.lstat(link).catch(() => null);
  if (st) return; // the link, or something the user put there
  await fsp.symlink(path.relative(path.dirname(link), target), link);
}

/** Start arguments of the game that depend on the uploaded files (their language). */
export async function ownGameArgs(server: ServerRow): Promise<string[]> {
  const g = gameOfServer(server);
  return g ? languageArgs(g, (await installedFiles(g, server.id)).map((f) => f.path)) : [];
}

/** Before the container is created: the community server and the user's folders. */
export async function prepareOwnGame(server: ServerRow, log: (line: string) => void): Promise<void> {
  const g = gameOfServer(server);
  if (!g) return;
  const game = gameDir(server.id);
  // Kept outside `game/` so that backups include them.
  const own = path.join(serverDir(server.id), g.dir);
  for (const d of g.userDirs) {
    await fsp.mkdir(path.join(own, d), { recursive: true });
    await linkInto(path.join(game, d), path.join(own, d));
  }
  await fsp.writeFile(path.join(own, 'server.cfg'), SERVER_CFG, { flag: 'wx' }).catch(() => undefined);
  await linkInto(path.join(game, 'main', 'server.cfg'), path.join(own, 'server.cfg'));

  // CoD4x can update itself, so the files are only written once per version of ours, or when one is gone.
  const marker = path.join(game, `.${g.server.toLowerCase()}-version`);
  const same = (await fsp.readFile(marker, 'utf8').catch(() => '')) === g.version;
  const needed = serverFiles(g).filter((f) => !same || !fs.existsSync(path.join(game, f)));
  if (!needed.length) return;
  const from = await communityServer(g, log);
  for (const f of needed) {
    await fsp.mkdir(path.dirname(path.join(game, f)), { recursive: true });
    await fsp.rm(path.join(game, f), { force: true });
    await fsp.copyFile(path.join(from, f), path.join(game, f));
  }
  await fsp.writeFile(marker, g.version);
}
