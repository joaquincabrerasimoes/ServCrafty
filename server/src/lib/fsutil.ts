import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

/** Recursively sum file sizes under `dir` (bytes). Missing dir = 0. Symlinks are not followed. */
export async function dirSize(dir: string): Promise<number> {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = path.join(cur, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) {
        try {
          total += (await fsp.stat(p)).size;
        } catch {
          /* file vanished */
        }
      }
    }
  }
  return total;
}

export async function exists(p: string): Promise<boolean> {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

export function hashFile(file: string, algo: 'sha1' | 'sha512' | 'sha256'): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash(algo);
    fs.createReadStream(file)
      .on('data', (c) => h.update(c))
      .on('error', reject)
      .on('end', () => resolve(h.digest('hex')));
  });
}

/**
 * CurseForge fingerprint: MurmurHash2 (seed 1) over the file bytes with whitespace
 * bytes (9, 10, 13, 32) removed.
 */
export function curseforgeFingerprint(data: Buffer): number {
  const filtered = Buffer.allocUnsafe(data.length);
  let len = 0;
  for (let i = 0; i < data.length; i++) {
    const b = data[i]!;
    if (b !== 9 && b !== 10 && b !== 13 && b !== 32) filtered[len++] = b;
  }
  const m = 0x5bd1e995;
  let h = (1 ^ len) >>> 0;
  let i = 0;
  while (len - i >= 4) {
    let k = filtered[i]! | (filtered[i + 1]! << 8) | (filtered[i + 2]! << 16) | (filtered[i + 3]! << 24);
    k = Math.imul(k, m);
    k ^= k >>> 24;
    k = Math.imul(k, m);
    h = Math.imul(h, m) ^ k;
    i += 4;
  }
  const rem = len - i;
  if (rem >= 3) h ^= filtered[i + 2]! << 16;
  if (rem >= 2) h ^= filtered[i + 1]! << 8;
  if (rem >= 1) {
    h ^= filtered[i]!;
    h = Math.imul(h, m);
  }
  h ^= h >>> 13;
  h = Math.imul(h, m);
  h ^= h >>> 15;
  return h >>> 0;
}

/**
 * Copy a directory tree that may be in use: files that vanish meanwhile are skipped. `include` gets paths relative
 * to `src` with "/"; leaving out a folder leaves out everything in it. Symlinks are copied as links.
 */
export async function copyTree(src: string, dest: string, include: (rel: string) => boolean, rel = ''): Promise<void> {
  const gone = (err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err;
    return null;
  };
  const entries = await fsp.readdir(path.join(src, rel), { withFileTypes: true }).catch(gone);
  if (!entries) return;
  await fsp.mkdir(path.join(dest, rel), { recursive: true });
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (!include(r)) continue;
    const from = path.join(src, r);
    const to = path.join(dest, r);
    if (e.isDirectory()) await copyTree(src, dest, include, r);
    else if (e.isSymbolicLink()) await fsp.readlink(from).then((l) => fsp.symlink(l, to)).catch(gone);
    else if (e.isFile()) await fsp.copyFile(from, to, fs.constants.COPYFILE_FICLONE).catch(gone);
  }
}

/** Free bytes for new files in the file system of `dir`; null when unknown. */
export async function freeBytes(dir: string): Promise<number | null> {
  const s = await fsp.statfs(dir).catch(() => null);
  return s ? s.bavail * s.bsize : null;
}

/** Read a JSON file, returning `fallback` if missing or invalid. */
export async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

export async function writeJsonAtomic(file: string, data: unknown): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${crypto.randomBytes(4).toString('hex')}`;
  await fsp.writeFile(tmp, JSON.stringify(data, null, 2));
  await fsp.rename(tmp, file);
}

/**
 * Give a directory tree to `uid:gid`, touching only entries another user owns. Symlinks are changed, never followed.
 * Does nothing on Windows. Entries that vanish meanwhile are skipped.
 */
export async function chownTree(root: string, uid: number, gid: number): Promise<void> {
  if (process.platform === 'win32') return;
  const st = await fsp.lstat(root).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (!st) return;
  if (st.uid !== uid || st.gid !== gid) await fsp.lchown(root, uid, gid);
  if (!st.isDirectory()) return;
  for (const name of await fsp.readdir(root)) await chownTree(path.join(root, name), uid, gid);
}
