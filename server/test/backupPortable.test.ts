import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test, { type TestContext } from 'node:test';
import zlib from 'node:zlib';
import * as tar from 'tar';

process.env.DATABASE_URL ??= 'postgres://servcrafty:servcrafty@127.0.0.1:1/servcrafty_test';
process.env.SECRET_KEY ??= 'x'.repeat(48);

const { extractBackup, MANIFEST_FILE, manifestPrefix, readManifestText, safeLink } = await import('../src/lib/backupArchive.js');
const { writePiece } = await import('../src/lib/pieces.js');
const { parseManifest, previewOf } = await import('../src/services/restoreNew.js');

async function tmp(t: TestContext): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'scf-portable-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  return dir;
}

type Entry = { path: string; type?: 'File' | 'SymbolicLink' | 'Link' | 'CharacterDevice'; linkpath?: string; body?: string };
/** A .tar.gz with exactly these entries, also ones a normal program would not write. */
function archive(entries: Entry[]): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    const body = Buffer.from(e.body ?? '');
    const head = Buffer.alloc(512);
    new tar.Header({ path: e.path, type: e.type ?? 'File', linkpath: e.linkpath, size: body.length, mode: 0o4755, mtime: new Date() }).encode(head);
    parts.push(head, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return zlib.gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
}

const manifest = {
  format: 'servcrafty-backup',
  version: 1,
  createdAt: '2026-12-27T12:00:00.000Z',
  panelVersion: '0.8.1',
  server: {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Survival',
    port: 25565,
    autoStart: true,
    config: { type: 'PAPER', mcVersion: '1.21.4', loaderVersion: null, modpack: null, javaArgs: null, memoryMb: 4096, cpu: 2, diskMb: null, env: { TZ: 'UTC' }, autoRestart: true, lanAnnounce: false, minecraft: null },
  },
  schedules: [{ cron: '0 4 * * *', action: 'backup', payload: { keep: 5 }, enabled: true }],
  webhooks: [{ name: 'chat', url: 'https://example.com/hook', kind: 'generic', events: ['server.crashed'], enabled: true, secret: 's3cret' }],
  bluemap: null,
  gameDefinition: null,
  includesGame: false,
  contentBytes: 10,
};

test('complete backup: the configuration goes in front of a stored archive and everything comes out again', async (t) => {
  const dir = await tmp(t);
  const src = path.join(dir, 'src');
  await fsp.mkdir(path.join(src, 'world'), { recursive: true });
  await fsp.writeFile(path.join(src, 'world', 'level.dat'), 'world data');
  await fsp.writeFile(path.join(src, 'server.properties'), 'motd=hi\n');
  const stored = path.join(dir, 'stored.tar.gz');
  await tar.c({ gzip: true, file: stored, cwd: src, portable: true }, ['.']);
  const json = JSON.stringify({ text: 'ñ '.repeat(100_000) }); // larger than one chunk
  const complete = path.join(dir, 'complete.tar.gz');
  await fsp.writeFile(complete, Buffer.concat([manifestPrefix(json, new Date()), await fsp.readFile(stored)]));

  assert.equal(await readManifestText(complete), json);
  assert.equal(await readManifestText(stored), null);
  const names: string[] = [];
  await tar.t({ file: complete, strict: true, onReadEntry: (e) => void names.push(e.path) });
  assert.equal(names[0], MANIFEST_FILE);
  assert.ok(names.includes('./world/level.dat'));

  const out = path.join(dir, 'out');
  await fsp.mkdir(out);
  assert.deepEqual(await extractBackup(complete, out, null), []);
  assert.equal(await fsp.readFile(path.join(out, 'world', 'level.dat'), 'utf8'), 'world data');
  assert.deepEqual((await fsp.readdir(out)).sort(), ['server.properties', 'world']);
});

test('restore: links that lead out of the server and special files are left out', async (t) => {
  const dir = await tmp(t);
  const file = path.join(dir, 'a.tar.gz');
  await fsp.writeFile(
    file,
    archive([
      { path: './ok.txt', body: 'fine' },
      { path: './abs', type: 'SymbolicLink', linkpath: '/etc' },
      { path: './up', type: 'SymbolicLink', linkpath: '../../other-server' },
      { path: './hard', type: 'Link', linkpath: '../../etc/passwd' },
      { path: './dev', type: 'CharacterDevice' },
      { path: './.servcrafty/incomplete-copy', body: '' },
      { path: './last.txt', body: 'also fine' },
    ]),
  );
  const out = path.join(dir, 'out');
  await fsp.mkdir(out);
  assert.deepEqual(await extractBackup(file, out, null), ['abs', 'up', 'hard', 'dev']);
  assert.deepEqual((await fsp.readdir(out)).sort(), ['last.txt', 'ok.txt']);
});

test('restore: nothing is written outside the folder, and a damaged or too large file is refused', async (t) => {
  const dir = await tmp(t);
  const file = path.join(dir, 'a.tar.gz');
  const out = path.join(dir, 'out');
  await fsp.mkdir(out);
  await fsp.writeFile(file, archive([{ path: '../escaped.txt', body: 'x' }]));
  await extractBackup(file, out, null).catch(() => undefined);
  assert.deepEqual((await fsp.readdir(dir)).sort(), ['a.tar.gz', 'out']);

  await fsp.writeFile(file, archive([{ path: 'big', body: 'x'.repeat(5000) }]));
  await assert.rejects(extractBackup(file, out, 1000), /disk space/);
  assert.deepEqual(await fsp.readdir(out), []);

  const whole = archive([{ path: 'big', body: Array.from({ length: 5000 }, (_, i) => i).join() }]);
  await fsp.writeFile(file, whole.subarray(0, whole.length / 2));
  await assert.rejects(extractBackup(file, out, null), { code: 'invalid_backup' });
});

test('links: inside the server only, and never up again after going down', () => {
  assert.equal(safeLink('game/mods', '../cod4/mods'), true);
  assert.equal(safeLink('game/a.so', 'b.so'), true);
  assert.equal(safeLink('game/mods', '../../x'), false);
  assert.equal(safeLink('mods', '..'), false);
  assert.equal(safeLink('a/b/l', '../x/../../..'), false);
  assert.equal(safeLink('a', '/etc/passwd'), false);
  assert.equal(safeLink('a', 'C:/x'), false);
  assert.equal(safeLink('a', ''), false);
});

test('manifest: validated, and the preview has no secrets', () => {
  const m = parseManifest(manifest);
  assert.equal(m.server.config.type, 'PAPER');
  const p = previewOf(m);
  assert.deepEqual({ name: p.name, schedules: p.schedules, webhooks: p.webhooks, bluemap: p.bluemap }, { name: 'Survival', schedules: 1, webhooks: 1, bluemap: false });
  assert.doesNotMatch(JSON.stringify(p), /s3cret|example\.com/);
  assert.throws(() => parseManifest({ hello: 1 }), { code: 'invalid_backup' });
  assert.throws(() => parseManifest({ ...manifest, version: 2 }), { code: 'backup_too_new' });
  const bad = structuredClone(manifest) as typeof manifest;
  bad.server.config.type = 'NOPE';
  assert.throws(() => parseManifest(bad), { code: 'invalid_backup' });
});

test('pieces: in order, sent again, and never more than the size', async (t) => {
  const file = path.join(await tmp(t), 'up');
  const send = (offset: number, text: string, size = 6) => writePiece(file, offset, size, Readable.from([Buffer.from(text)]));
  await assert.rejects(send(3, 'def'), { code: 'upload_restart' });
  assert.equal(await send(0, 'abc'), 3);
  await assert.rejects(send(5, 'f'), { code: 'upload_restart' });
  assert.equal(await send(3, 'dXf'), 6);
  assert.equal(await send(3, 'def'), 6);
  await assert.rejects(send(3, 'defg'), { code: 'invalid_piece' });
  await assert.rejects(send(6, 'g'), { code: 'invalid_piece' });
  assert.match(await fsp.readFile(file, 'utf8'), /^abc/);
});
