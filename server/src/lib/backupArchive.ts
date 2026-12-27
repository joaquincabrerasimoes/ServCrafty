import fs from 'node:fs';
import type { Stats } from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import * as tar from 'tar';
import { badRequest } from './errors.js';
import { INCOMPLETE_MARKER } from './serverChange.js';

/** First entry of a complete backup: the configuration of the server as JSON. The rest are the files of the server. */
export const MANIFEST_FILE = 'servcrafty-backup.json';
const MAX_MANIFEST_BYTES = 32 * 1024 * 1024;
const BLOCK = 512;

/**
 * The manifest as the start of a `.tar.gz`. Gzip files and tar entries may simply be put one after the other, so this
 * followed by the bytes of a stored backup is one valid archive, without packing the backup again.
 */
export function manifestPrefix(json: string, mtime: Date): Buffer {
  const body = Buffer.from(json, 'utf8');
  const head = Buffer.alloc(BLOCK);
  new tar.Header({ path: MANIFEST_FILE, mode: 0o600, size: body.length, mtime, type: 'File' }).encode(head);
  return zlib.gzipSync(Buffer.concat([head, body, Buffer.alloc((BLOCK - (body.length % BLOCK)) % BLOCK)]));
}

/** Text of the manifest of a backup file, or null when the file does not start with one. Reads only the start. */
export async function readManifestText(file: string): Promise<string | null> {
  const src = fs.createReadStream(file);
  const gunzip = zlib.createGunzip();
  src.on('error', (err) => gunzip.destroy(err));
  let buf = Buffer.alloc(0);
  let need = BLOCK;
  let size = -1;
  try {
    for await (const chunk of src.pipe(gunzip) as AsyncIterable<Buffer>) {
      buf = Buffer.concat([buf, chunk]);
      if (size < 0 && buf.length >= BLOCK) {
        const h = new tar.Header(buf.subarray(0, BLOCK));
        if (!h.cksumValid || h.path !== MANIFEST_FILE || h.size === undefined || h.size > MAX_MANIFEST_BYTES) return null;
        size = h.size;
        need = BLOCK + size;
      }
      if (size >= 0 && buf.length >= need) return buf.subarray(BLOCK, need).toString('utf8');
    }
    return null;
  } catch {
    return null; // not a gzip file, or a damaged one
  } finally {
    src.destroy();
    gunzip.destroy();
  }
}

/** A link inside the server directory: relative, going up only at its start, so other links cannot lead it outside. */
export function safeLink(entryPath: string, target: string): boolean {
  if (!target || target.startsWith('/') || target.includes('\\') || /^[A-Za-z]:/.test(target)) return false;
  const parts = target.split('/').filter((p) => p !== '' && p !== '.');
  const up = parts.findIndex((p) => p !== '..');
  if (up >= 0 && parts.slice(up).includes('..')) return false;
  const ups = up < 0 ? parts.length : up;
  return ups <= path.posix.normalize(entryPath).replace(/\/$/, '').split('/').length - 1;
}

/**
 * Unpacks a backup that may come from anywhere into `dir`. Only files, folders and links that stay inside are
 * created. Stops with 507 when the contents need more than `room` bytes. Returns the paths that were left out.
 */
export async function extractBackup(file: string, dir: string, room: number | null): Promise<string[]> {
  const skipped: string[] = [];
  let bytes = 0;
  let full = false;
  const keep = (raw: string, e: Stats | tar.ReadEntry): boolean => {
    const entry = e as tar.ReadEntry;
    const rel = path.posix.normalize(raw.replace(/^(\.\/)+/, ''));
    if (full || rel === MANIFEST_FILE || rel === INCOMPLETE_MARKER) return false;
    let ok: boolean;
    switch (entry.type) {
      case 'File':
      case 'OldFile':
      case 'ContiguousFile':
      case 'Directory':
        ok = true;
        break;
      case 'SymbolicLink':
        ok = safeLink(rel, entry.linkpath ?? '');
        break;
      case 'Link': // relative to the root of the archive
        ok = safeLink('x', (entry.linkpath ?? '').replace(/^(\.\/)+/, ''));
        break;
      default:
        ok = false;
    }
    if (!ok) {
      skipped.push(rel);
      return false;
    }
    if (entry.mode !== undefined) entry.mode &= 0o777;
    bytes += entry.size ?? 0;
    if (room !== null && bytes > room) full = true;
    return !full;
  };
  try {
    await tar.x({ file, cwd: dir, strict: true, preserveOwner: false, filter: keep });
  } catch (err) {
    if (!full) throw badRequest(`The backup file is damaged or incomplete: ${err instanceof Error ? err.message : String(err)}`, 'invalid_backup');
  }
  if (full) throw new Error('Not enough disk space for the files of the backup');
  return skipped;
}
