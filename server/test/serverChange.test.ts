import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import zlib from 'node:zlib';
import { copyTree, exists } from '../src/lib/fsutil.js';
import { levelNameOf, parseNbt, worldVersion } from '../src/lib/levelDat.js';
import { compareMc, contentAction, joinDimensions, loadersFor, needsJoinedDimensions, REDOWNLOAD_MARKER, requestRedownload } from '../src/lib/serverChange.js';
import { includeInCopy } from '../src/services/duplicate.js';
import { assertMayStart, assertNoJob, jobOf, startJob } from '../src/services/jobs.js';

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'scf-change-'));
after(() => fsp.rm(root, { recursive: true, force: true }));

async function put(dir: string, files: Record<string, string | Buffer>): Promise<string> {
  const abs = path.join(root, dir);
  for (const [f, c] of Object.entries(files)) {
    await fsp.mkdir(path.dirname(path.join(abs, f)), { recursive: true });
    await fsp.writeFile(path.join(abs, f), c);
  }
  return abs;
}

// NBT writers for the fixtures
const s = (v: string) => Buffer.concat([Buffer.from([v.length >> 8, v.length & 255]), Buffer.from(v)]);
const tag = (type: number, name: string, payload: Buffer) => Buffer.concat([Buffer.from([type]), s(name), payload]);
const compound = (...tags: Buffer[]) => Buffer.concat([...tags, Buffer.from([0])]);
const i32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n);
  return b;
};
const levelDat = (version: string) =>
  tag(10, '', compound(tag(10, 'Data', compound(
    tag(12, 'longs', Buffer.concat([i32(2), Buffer.alloc(16)])),
    tag(9, 'list', Buffer.concat([Buffer.from([8]), i32(2), s('a'), s('b')])),
    tag(10, 'Version', compound(tag(3, 'Id', i32(4189)), tag(8, 'Name', s(version)))),
  ))));

test('compareMc orders old and new version numbers', () => {
  assert.ok(compareMc('1.21.4', '1.21.10')! < 0);
  assert.ok(compareMc('26.1', '1.21.11')! > 0);
  assert.equal(compareMc('1.21', '1.21.0'), 0);
  assert.equal(compareMc('LATEST', '1.21'), null);
  assert.equal(compareMc('1.21', null), null);
});

test('contentAction: same kind', () => {
  const base = { sameKind: true, kind: 'mods' as const, known: true, fits: false, currentId: 'a', targetId: null };
  assert.equal(contentAction({ ...base, targetId: 'b' }), 'update');
  assert.equal(contentAction({ ...base, targetId: 'a' }), 'keep');
  assert.equal(contentAction({ ...base, fits: true }), 'keep');
  assert.equal(contentAction(base), 'disable');
  assert.equal(contentAction({ ...base, kind: 'plugins' }), 'unconfirmed');
  assert.equal(contentAction({ ...base, known: false }), 'unknown');
});

test('contentAction: mods to plugins', () => {
  const base = { sameKind: false, kind: 'mods' as const, known: true, fits: false, currentId: 'a', targetId: null };
  assert.equal(contentAction({ ...base, targetId: 'b' }), 'install');
  assert.equal(contentAction(base), 'left');
});

test('Soulshale takes the plugins of Paper', () => assert.deepEqual(loadersFor('SOULSHALE'), loadersFor('PAPER')));

test('worldVersion reads level.dat of the configured world, compressed or not', async () => {
  const dir = await put('lv', { 'server.properties': 'level-name=my world\n', 'my world/level.dat': zlib.gzipSync(levelDat('1.21.4')) });
  assert.equal(await levelNameOf(dir), 'my world');
  assert.equal(await worldVersion(dir), '1.21.4');
  assert.equal(await worldVersion(await put('lv2', { 'world/level.dat': levelDat('1.20.1') })), '1.20.1');
  assert.equal(await worldVersion(await put('lv3', { 'world/level.dat': 'garbage' })), null);
  assert.throws(() => parseNbt(Buffer.from([10, 0, 0, 3])));
});

test('levelNameOf never leaves the server directory', async () => {
  for (const [i, name] of ['../other', '..', 'a\\\\b', '/etc'].entries()) {
    assert.equal(await levelNameOf(await put(`ln${i}`, { 'server.properties': `level-name=${name}\n` })), 'world', name);
  }
});

test('joinDimensions moves the Bukkit folders into the world and never overwrites', async () => {
  const dir = await put('dim', {
    'world/level.dat': 'x',
    'world_nether/DIM-1/region/r.mca': 'nether',
    'world_the_end/DIM1/region/r.mca': 'end',
    'world/DIM1/region/r.mca': 'already there',
  });
  const r = await joinDimensions(dir, 'world');
  assert.deepEqual(r, { moved: ['world_nether'], blocked: ['world_the_end'] });
  assert.equal(await fsp.readFile(path.join(dir, 'world/DIM-1/region/r.mca'), 'utf8'), 'nether');
  assert.equal(await fsp.readFile(path.join(dir, 'world/DIM1/region/r.mca'), 'utf8'), 'already there');
  assert.equal(needsJoinedDimensions('PAPER', 'FABRIC'), true);
  assert.equal(needsJoinedDimensions('PAPER', 'SOULSHALE'), false);
  assert.equal(needsJoinedDimensions('FABRIC', 'PAPER'), false);
});

test('requestRedownload removes only installer folders', async () => {
  const dir = await put('re', { 'libraries/a.jar': '', 'versions/b.jar': '', 'world/level.dat': '', 'mods/m.jar': '', 'config/c.toml': '' });
  await requestRedownload(dir);
  assert.equal(await exists(path.join(dir, 'libraries')), false);
  for (const f of ['world/level.dat', 'mods/m.jar', 'config/c.toml', REDOWNLOAD_MARKER]) assert.equal(await exists(path.join(dir, f)), true, f);
});

test('copyTree with includeInCopy takes the server but not its leftovers', async () => {
  const src = await put('src', {
    'world/level.dat': 'w', 'world/session.lock': '', 'world_nether/session.lock': '', 'mods/a.jar': 'a', '.servcrafty/mods.json': '{}',
    '.servcrafty/incomplete-copy': '', 'world-format-backup/old': '',
  });
  const dest = path.join(root, 'dest');
  await copyTree(src, dest, includeInCopy);
  for (const f of ['world/level.dat', 'mods/a.jar', '.servcrafty/mods.json']) assert.equal(await exists(path.join(dest, f)), true, f);
  for (const f of ['world/session.lock', 'world_nether/session.lock', '.servcrafty/incomplete-copy', 'world-format-backup']) assert.equal(await exists(path.join(dest, f)), false, f);
});

test('jobs: the source of a copy may start, a copy or a changing server may not', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const dup = startJob('duplicate', 'src', 'copy', () => gate);
  assert.doesNotThrow(() => assertMayStart('src'));
  assert.throws(() => assertMayStart('copy'), { code: 'server_busy' });
  assert.throws(() => assertNoJob('src'), { code: 'server_busy' });
  assert.throws(() => startJob('change', 'src', null, async () => undefined), { code: 'server_busy' });
  const change = startJob('change', 'other', null, async (c) => {
    c.step('backup');
    await gate;
    throw new Error('disk full');
  });
  assert.throws(() => assertMayStart('other'), { code: 'server_busy' });
  release();
  await Promise.all([dup.done, change.done]);
  assert.equal(jobOf('src')?.state, 'done');
  assert.deepEqual([jobOf('other')?.state, jobOf('other')?.error, jobOf('other')?.step], ['failed', 'disk full', 'backup']);
  assert.doesNotThrow(() => assertMayStart('other'));
});
