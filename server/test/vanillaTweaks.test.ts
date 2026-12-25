import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import archiver from 'archiver';
import { adSupportedUrl, downloadUrl, isCraftingTweaksFile, parseCategories, parseDatapackName, parseSelectedPacks, selectionFor, vtVersion } from '../src/lib/vanillaTweaks.js';
import type { ServerRow } from '../src/services/types.js';

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'scf-vt-'));
after(() => fsp.rm(root, { recursive: true, force: true }));
process.env.DATA_DIR = root;
process.env.DATABASE_URL ??= 'postgres://unused@localhost/unused';
process.env.SECRET_KEY ??= 'test-secret-key-test-secret-key-0123';
const { inspectFile, installFile, listInstalled, outdatedPacks } = await import('../src/services/vanillaTweaks.js');
const { serverDir } = await import('../src/services/docker.js');

async function zip(name: string, files: Record<string, string | Buffer>): Promise<string> {
  const file = path.join(root, name);
  const a = archiver('zip');
  const out = fs.createWriteStream(file);
  const closed = new Promise<void>((r) => out.on('close', () => r()));
  a.pipe(out);
  for (const [n, c] of Object.entries(files)) a.append(c, { name: n });
  await a.finalize();
  await closed;
  return file;
}

test('vtVersion maps to their release lines', () => {
  assert.equal(vtVersion('26.4.1'), '26.4');
  assert.equal(vtVersion('1.21.4'), '1.21');
  assert.equal(vtVersion('LATEST'), null);
  assert.equal(vtVersion('26w50a'), null);
});

test('parseDatapackName', () => {
  assert.deepEqual(parseDatapackName('more mob heads v2.21.0 (MC 26.4).zip'), { id: 'more mob heads', version: '2.21.0', mc: '26.4' });
  assert.deepEqual(parseDatapackName('graves v3.1.2 (MC 1.21.x).zip'), { id: 'graves', version: '3.1.2', mc: '1.21' });
  for (const bad of ['terralith.zip', '../x v1.0 (MC 26.4).zip', 'a/b v1.0 (MC 26.4).zip', 'x v1.0 (MC 26.4).zip.exe']) assert.equal(parseDatapackName(bad), null, bad);
});

test('parseSelectedPacks reads the file of both kinds', () => {
  assert.deepEqual(parseSelectedPacks('Vanilla Tweaks Crafting Tweaks\nVersion: 26.4\nPacks:\n\tback to blocks'), { type: 'craftingtweaks', version: '26.4', packs: ['back to blocks'] });
  assert.deepEqual(parseSelectedPacks('Vanilla Tweaks Resource Pack\r\nVersion: 26.4\r\nPacks:\r\n\tAesthetic:\r\n\t\tA\r\n\t\tB'), { type: 'resourcepacks', version: '26.4', packs: ['A', 'B'] });
});

test('parseCategories flattens, selectionFor groups and reports what is gone', () => {
  const cats = parseCategories({ categories: [{ category: 'GUI', packs: [{ name: 'a', display: 'A', description: '<b>x</b>', video: 'javascript:1' }], categories: [{ category: 'Menu Panoramas', packs: [{ name: 'b' }] }] }] });
  assert.deepEqual(cats.map((c) => [c.id, c.name]), [['gui', 'GUI'], ['gui.menu-panoramas', 'GUI / Menu Panoramas']]);
  assert.deepEqual([cats[0]!.packs[0]!.description, cats[0]!.packs[0]!.video], ['x', null]);
  assert.deepEqual(selectionFor(cats, ['b', 'a', 'old', 'a']), { selected: { 'gui.menu-panoramas': ['b'], gui: ['a'] }, missing: ['old'] });
  assert.deepEqual(parseCategories('nonsense'), []);
});

test('only their own download links are followed; the ad link carries the address unencoded', () => {
  const url = downloadUrl('/download/VanillaTweaks_d328501_UNZIP_ME.zip');
  assert.equal(url, 'https://vanillatweaks.net/download/VanillaTweaks_d328501_UNZIP_ME.zip');
  for (const bad of ['https://evil.example/VanillaTweaks_d1.zip', '//evil.example/x.zip', '/download/../secret.zip', '/download/VanillaTweaks_d1.zip?x=1', null]) assert.equal(downloadUrl(bad), null);
  assert.equal(adSupportedUrl(url!), `https://adfoc.us/serve/sitelinks/?id=648471&url=${url}`);
});

test('datapacks: update in place, remove what was deselected, keep the rest and other datapacks', async () => {
  const server = { id: '00000000-0000-4000-8000-000000000001', type: 'FABRIC' } as ServerRow;
  const dir = path.join(serverDir(server.id), 'my world', 'datapacks');
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(serverDir(server.id), 'server.properties'), 'level-name=my world\n');
  for (const f of ['more mob heads v2.20.1 (MC 26.3).zip', 'afk display v1.1.18 (MC 26.3).zip', 'graves v3.0 (MC 26.3).zip', 'terralith.zip']) await fsp.writeFile(path.join(dir, f), 'old');
  assert.deepEqual((await outdatedPacks(server, '26.4')).sort(), ['afk display', 'graves', 'more mob heads']);
  const bundle = await zip('VanillaTweaks_d1_UNZIP_ME.zip', { 'more mob heads v2.21.0 (MC 26.4).zip': 'new', 'UNZIP_ME.txt': 'read me' });
  const r = await installFile(server, bundle, path.basename(bundle), { expect: { type: 'datapacks', version: '26.4' }, remove: ['graves'] });
  assert.deepEqual(r, { type: 'datapacks', version: '26.4', installed: ['more mob heads'], removed: ['graves'] });
  assert.deepEqual((await fsp.readdir(dir)).sort(), ['afk display v1.1.18 (MC 26.3).zip', 'more mob heads v2.21.0 (MC 26.4).zip', 'terralith.zip']);
  assert.deepEqual((await fsp.readdir(serverDir(server.id))).filter((f) => f.startsWith('.servcrafty-vt')), []);
});

test('crafting tweaks: the file is kept as downloaded and replaces the previous one', async () => {
  const server = { id: '00000000-0000-4000-8000-000000000002', type: 'PAPER' } as ServerRow;
  const dir = path.join(serverDir(server.id), 'world', 'datapacks');
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'VanillaTweaks_c1_MC26.3.zip'), 'old');
  const f = await zip('VanillaTweaks_c2_MC26.4.zip', { 'Selected Packs.txt': 'Vanilla Tweaks Crafting Tweaks\nVersion: 26.4\nPacks:\n\tback to blocks', 'pack.mcmeta': '{}' });
  await installFile(server, f, 'VanillaTweaks_c2_MC26.4 (1).zip');
  assert.deepEqual(await fsp.readdir(dir), ['VanillaTweaks_c2_MC26.4.zip']);
  assert.deepEqual(await fsp.readFile(path.join(dir, 'VanillaTweaks_c2_MC26.4.zip')), await fsp.readFile(f));
  assert.ok(isCraftingTweaksFile('VanillaTweaks_c2_MC26.4.zip'));
});

test('refuses files of another kind, version or origin', async () => {
  const server = { id: '00000000-0000-4000-8000-000000000003', type: 'PAPER' } as ServerRow;
  await fsp.mkdir(serverDir(server.id), { recursive: true });
  const old = await zip('VanillaTweaks_d2_UNZIP_ME.zip', { 'graves v3.0 (MC 26.3).zip': 'x' });
  await assert.rejects(installFile(server, old, path.basename(old), { expect: { type: 'datapacks', version: '26.4' } }), { code: 'vt_other_pack' });
  const other = await zip('mod.zip', { 'fabric.mod.json': '{}' });
  assert.equal(await inspectFile(other, 'mod.zip'), null);
  await assert.rejects(installFile(server, other, 'mod.zip'), { code: 'vt_not_a_pack' });
  await assert.rejects(listInstalled({ ...server, type: 'BEDROCK' } as ServerRow), { code: 'unsupported_game' });
});
