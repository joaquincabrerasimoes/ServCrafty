import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import dgram from 'node:dgram';
import test from 'node:test';
import { parseDefinition } from '../src/lib/gameDefinition.js';
import { archiveMap, gameFileTarget as targetIn, gameLanguage, languageArgs, missingGameFiles as missingIn, OWN_GAMES, ownGame, validGameFile, zoneMaps } from '../src/lib/ownGames.js';
import { parseStatus, queryQ3 } from '../src/lib/q3status.js';
import { buildPlan } from '../src/lib/steamPlan.js';

const { cod2, cod4 } = OWN_GAMES;
const gameFileTarget = (f: string) => targetIn(cod4, f);
const missingGameFiles = (f: string[]) => missingIn(cod4, f);
const definition = (id = 'call-of-duty-4') => JSON.parse(readFileSync(new URL(`../games/${id}.json`, import.meta.url), 'utf8'));

test('cod4 files: only what a multiplayer server needs, in lower case', () => {
  assert.equal(gameFileTarget('Call of Duty 4/main/iw_00.iwd'), 'main/iw_00.iwd');
  assert.equal(gameFileTarget('CoD4\\Main\\Localized_English_IW03.iwd'), 'main/localized_english_iw03.iwd');
  assert.equal(gameFileTarget('zone/English/mp_crash.ff'), 'zone/english/mp_crash.ff');
  assert.equal(gameFileTarget('zone/english/localized_code_post_gfx_mp.ff'), 'zone/english/localized_code_post_gfx_mp.ff');
  for (const no of [
    'zone/english/killhouse.ff',
    'zone/english/common.ff',
    'zone/cod4x_patchv2.ff',
    'main/xbase_00.iwd',
    'main/video/atvi.bik',
    'main/mymod.iwd',
    'iw3mp.exe',
    'domain/iw_00.iwd',
    'main/../../iw_00.iwd',
    'zone/../mp_x.ff',
  ])
    assert.equal(gameFileTarget(no), null, no);
});

const complete = ['main/iw_00.iwd', 'main/iw_01.iwd', 'main/localized_spanish_iw00.iwd', ...['code_post_gfx_mp', 'localized_code_post_gfx_mp', 'common_mp', 'mp_crash', 'mp_crash_load'].map((z) => `zone/spanish/${z}.ff`)];

test('cod4 files: what is missing, in the language of the copy', () => {
  assert.deepEqual(missingGameFiles(complete), []);
  assert.equal(gameLanguage(complete), 'spanish');
  assert.deepEqual(zoneMaps(complete), ['mp_crash']);
  assert.deepEqual(missingGameFiles([...complete, 'main/iw_03.iwd']), ['main/iw_02.iwd']);
  assert.deepEqual(missingGameFiles(complete.filter((f) => !f.includes('/common_mp'))), ['zone/spanish/common_mp.ff']);
  assert.equal(missingGameFiles([]).length, 6);
});

test('cod4 files: the first bytes must be right', () => {
  assert.ok(validGameFile('main/iw_00.iwd', Buffer.from('PK\x03\x04rest', 'latin1')));
  assert.ok(!validGameFile('main/iw_00.iwd', Buffer.from('PKxx')));
  const ff = (magic: string, version: number) => Buffer.concat([Buffer.from(magic), Buffer.from([version, 0, 0, 0])]);
  assert.ok(validGameFile('zone/english/mp_crash.ff', ff('IWffu100', 5)));
  assert.ok(!validGameFile('zone/english/mp_crash.ff', ff('IWffu100', 1)));
  assert.ok(!validGameFile('zone/english/mp_crash.ff', Buffer.from('IW')));
});

test('cod4 plan: SteamCMD never runs; mod and passwords land where they belong', () => {
  const def = parseDefinition(definition());
  const plan = (vars: Record<string, string>) =>
    buildPlan(def, {
      serverId: 'x',
      serverName: 'x',
      steam: { gameId: def.id, vars: { rconPassword: 'secret12345', ...vars }, updateOnStart: true, validateNext: true } as never,
      mainHostPort: 28970,
      extraPorts: {},
    }).plan;
  const p = plan({});
  assert.equal(p.steam.update, false);
  assert.equal(p.steam.validate, false);
  assert.equal(p.launch.argv[p.launch.argv.indexOf('net_port') + 1], '28970');
  assert.ok(!p.launch.argv.includes('fs_game'));
  assert.ok(!p.launch.argv.join(' ').includes('secret12345'));
  assert.match((p.files[0] as { content: string }).content, /set rcon_password "secret12345"/);
  const m = plan({ mod: 'pml220' }).launch.argv;
  assert.deepEqual(m.slice(m.indexOf('fs_game') - 1, m.indexOf('fs_game') + 2), ['+set', 'fs_game', 'mods/pml220']);
  assert.throws(() => parseDefinition({ ...definition(), profile: null }), /steam\.source/);
  // Nothing that could end the quoted value or start another command.
  const name = def.variables.find((v) => v.key === 'serverName')!;
  for (const bad of ['a"b', 'a;quit', 'a\\']) assert.ok(!new RegExp(name.pattern!).test(bad), bad);
});

test('cod2 files: archives 00 to 15 and one language; no zones', () => {
  assert.equal(targetIn(cod2, 'Call of Duty 2/main/iw_15.iwd'), 'main/iw_15.iwd');
  assert.equal(targetIn(cod2, 'zone/english/mp_crash.ff'), null);
  assert.equal(targetIn(cod2, 'main/iw_CoD2x_01.iwd'), null);
  const iw = Array.from({ length: 16 }, (_, i) => `main/iw_${String(i).padStart(2, '0')}.iwd`);
  const loc = ['main/localized_spanish_iw00.iwd', 'main/localized_spanish_iw01.iwd'];
  assert.deepEqual(missingIn(cod2, [...iw, ...loc]), []);
  assert.equal(gameLanguage([...iw, ...loc]), 'spanish');
  assert.deepEqual(languageArgs(cod2, [...iw, ...loc]), ['+set', 'loc_language', '4']);
  assert.deepEqual(languageArgs(cod2, ['main/localized_english_iw00.iwd']), []);
  assert.deepEqual(languageArgs(cod4, complete), []);
  assert.deepEqual(missingIn(cod2, [...iw.slice(0, 15), ...loc]), ['main/iw_15.iwd']);
  assert.deepEqual(missingIn(cod2, iw), ['main/localized_english_iw00.iwd']);
  assert.equal(archiveMap('maps/mp/mp_toujane.d3dbsp'), 'mp_toujane');
  assert.equal(archiveMap('maps/mp/mp_toujane.gsc'), null);
  assert.equal(ownGame('constructor'), null);
});

test('cod2 plan: CoD2x is preloaded, SteamCMD never runs, no RCON over TCP', () => {
  const def = parseDefinition(definition('call-of-duty-2'));
  const p = buildPlan(def, {
    serverId: 'x',
    serverName: 'x',
    steam: { gameId: def.id, vars: { serverPassword: 'hunter2' }, updateOnStart: true, validateNext: false } as never,
    mainHostPort: 28971,
    extraPorts: {},
  }).plan;
  assert.equal(p.steam.update, false);
  assert.equal(p.launch.env.LD_PRELOAD, '/data/game/libCoD2x.so');
  assert.equal(p.launch.argv[p.launch.argv.indexOf('net_port') + 1], '28971');
  assert.ok(!p.launch.argv.join(' ').includes('hunter2'));
  assert.equal(def.console.rcon ?? null, null);
  assert.ok(new RegExp(def.ready!.logRegex).test('CoD2x 1.4.6.8 loaded'));
});

const reply = Buffer.concat([
  Buffer.from([255, 255, 255, 255]),
  Buffer.from('statusResponse\n\\sv_maxclients\\24\\sv_hostname\\^1My ^7Server\\mapname\\mp_crash\\g_gametype\\war\\shortversion\\1.8\n15 40 "^2Joe"\n-1 999 "a "quoted" name"\n'),
]);

test('quake 3 status: name, map and players without colour codes', async () => {
  const r = parseStatus(reply)!;
  assert.equal(r.info.name, 'My Server');
  assert.equal(r.info.map, 'mp_crash');
  assert.equal(r.info.maxPlayers, 24);
  assert.deepEqual(r.players.map((p) => p.name), ['Joe', 'a "quoted" name']);
  assert.equal(parseStatus(Buffer.from('nope')), null);

  const srv = dgram.createSocket('udp4');
  await new Promise<void>((ok) => srv.bind(0, '127.0.0.1', ok));
  srv.on('message', (m, from) => m.toString('latin1', 4).startsWith('getstatus') && srv.send(reply, from.port, from.address));
  assert.equal((await queryQ3('127.0.0.1', srv.address().port)).info?.players, 2);
  srv.close();
  assert.equal((await queryQ3('127.0.0.1', 9, { timeoutMs: 50 })).info, null);
});
