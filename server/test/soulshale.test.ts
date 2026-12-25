import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AppError } from '../src/lib/errors.js';
import { minecraftConfigSchema, minecraftProperties, normalizeMinecraftConfig } from '../src/lib/minecraftConfig.js';
import { offlineUuid } from '../src/lib/mojang.js';
import { parseProperties } from '../src/lib/properties.js';
import {
  hasOwnFormatWorld,
  mergeSoulshaleConfig,
  parseSoulshaleTag,
  pickSoulshaleBuild,
  soulshaleBuildsOf,
  soulshaleConfigSchema,
  soulshaleContainerSpec,
  soulshaleMcOfImage,
  type SoulshaleServerInput,
} from '../src/lib/soulshale.js';
import { isContentFile } from '../src/services/mods.js';
import { assertGameFields, updateServerSchema } from '../src/services/servers.js';
import { resolveSoulshaleTag, writeInitialFiles } from '../src/services/soulshale.js';
import { contentDirFor, modrinthLoaderFor } from '../src/services/types.js';

const code = (e: unknown) => (e instanceof AppError ? e.code : String(e));
const thrown = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return code(e);
  }
  return undefined;
};
async function tmp(t: { after(fn: () => Promise<void>): void }): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'scf-soulshale-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  return dir;
}

const TAGS = ['latest', 'beta', 'mc26.4.1-beta', '0.1.0-beta.9-mc26.3', '0.1.0-beta.39-mc26.4.1', '0.1.0-beta.34-mc26.4', '0.1.0-beta.38-mc26.4.1'];
const BUILDS = soulshaleBuildsOf(TAGS);

test('image tags: moving tags are ignored, builds are sorted by version and not as text', () => {
  assert.deepEqual(BUILDS.map((b) => b.version), ['0.1.0-beta.39', '0.1.0-beta.38', '0.1.0-beta.34', '0.1.0-beta.9']);
  assert.equal(parseSoulshaleTag('mc26.4-beta'), null);
  assert.equal(soulshaleBuildsOf(['0.1.0-rc.1-mc27.1', '0.1.0-mc27.1', '0.1.0-beta.99-mc27.1'])[0]!.version, '0.1.0');
  assert.equal(soulshaleMcOfImage('thoenehannes/soulshale:0.1.0-beta.39-mc26.4.1'), '26.4.1');
  assert.equal(soulshaleMcOfImage('thoenehannes/soulshale:beta'), null);
});

test('build selection: LATEST, a Minecraft version, a build', () => {
  assert.equal(pickSoulshaleBuild(BUILDS, 'LATEST', null)?.version, '0.1.0-beta.39');
  assert.equal(pickSoulshaleBuild(BUILDS, '26.4', null)?.version, '0.1.0-beta.34');
  assert.equal(pickSoulshaleBuild(BUILDS, 'LATEST', '0.1.0-beta.9')?.mc, '26.3');
  assert.equal(pickSoulshaleBuild(BUILDS, '1.21.1', null), null);
});

test('resolving the tag: exact builds need no lookup, local images are the offline fallback', async () => {
  const never = async () => assert.fail('no lookup expected');
  const offline = async () => {
    throw new Error('offline');
  };
  const quiet = () => undefined;
  assert.equal(await resolveSoulshaleTag({ mc_version: '26.4', loader_version: '0.1.0-beta.34' }, never, quiet, never), '0.1.0-beta.34-mc26.4');
  assert.equal(await resolveSoulshaleTag({ mc_version: 'LATEST', loader_version: null }, never, quiet, async () => BUILDS), '0.1.0-beta.39-mc26.4.1');
  const lines: string[] = [];
  assert.equal(await resolveSoulshaleTag({ mc_version: 'LATEST', loader_version: null }, async () => BUILDS.slice(1), (l) => lines.push(l), offline), '0.1.0-beta.38-mc26.4.1');
  assert.match(lines.join(), /offline/);
  await assert.rejects(resolveSoulshaleTag({ mc_version: '1.21.1', loader_version: null }, never, quiet, async () => BUILDS), (e) => code(e) === 'no_soulshale_build');
});

const base: SoulshaleServerInput = { port: 25570, memory_mb: 1024, cpu: 1.5, env: {}, rcon_password: 'secret-password', soulshale: null };
const ctx = {
  name: 'servcrafty-abc',
  image: 'thoenehannes/soulshale:0.1.0-beta.39-mc26.4.1',
  hostDir: '/data/servers/abc',
  network: 'servcrafty',
  labels: { 'servcrafty.server': 'abc' },
  rconPort: 25575,
  rconPublishLocal: false,
  imageTagEnv: 'SERVCRAFTY_IMAGE_TAG',
};
const envOf = (s: SoulshaleServerInput) => {
  const list = soulshaleContainerSpec(s, ctx).Env!;
  const env = Object.fromEntries(list.map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  assert.equal(Object.keys(env).length, list.length, 'no duplicate variables');
  return env;
};

test('container: ports, memory without JVM overhead, RCON reachable but not published', () => {
  const o = soulshaleContainerSpec(base, ctx);
  assert.equal(o.HostConfig!.Memory, 1024 * 1024 * 1024);
  assert.deepEqual(o.HostConfig!.Binds, ['/data/servers/abc:/data']);
  assert.deepEqual(o.HostConfig!.PortBindings, { '25565/tcp': [{ HostPort: '25570' }] });
  const env = envOf(base);
  assert.equal(env.SOULSHALE_ADMIN__RCON_BIND, '0.0.0.0');
  assert.equal(env.SOULSHALE_RCON__PASSWORD, 'secret-password');
  const local = soulshaleContainerSpec(base, { ...ctx, rconPublishLocal: true }).HostConfig!.PortBindings as Record<string, { HostIp?: string }[]>;
  assert.equal(local['25575/tcp']![0]!.HostIp, '127.0.0.1');
});

test('world format: soulshale by default, per server, and always applied to an existing world', () => {
  assert.equal(envOf(base).SOULSHALE_STORAGE__WORLD_FORMAT, 'soulshale');
  const anvil = envOf({ ...base, soulshale: { worldFormat: 'anvil' } });
  assert.equal(anvil.SOULSHALE_STORAGE__WORLD_FORMAT, 'anvil');
  assert.equal(anvil.SOULSHALE_STORAGE__CONVERT_WORLD, 'true');
  assert.deepEqual(mergeSoulshaleConfig(null), { worldFormat: 'soulshale' });
  assert.deepEqual(mergeSoulshaleConfig({ worldFormat: 'anvil' }, {}), { worldFormat: 'anvil' });
  assert.equal(soulshaleConfigSchema.safeParse({ worldFormat: 'linear' }).success, false);
  assert.deepEqual(updateServerSchema.parse({ soulshale: { worldFormat: 'anvil' } }), { soulshale: { worldFormat: 'anvil' } });
});

test('user env: own keys pass, managed ones and the shell STARTUP of the image do not', () => {
  const env = envOf({
    ...base,
    env: {
      SOULSHALE_PROFILE: 'vanilla',
      SOULSHALE_STORAGE__WORLD_FORMAT: 'anvil',
      SOULSHALE_RCON__PASSWORD: 'x',
      STARTUP: 'sh -c id',
      SERVCRAFTY_IMAGE_TAG: 'beta',
    },
  });
  assert.equal(env.SOULSHALE_PROFILE, 'vanilla');
  assert.equal(env.SOULSHALE_STORAGE__WORLD_FORMAT, 'soulshale');
  assert.equal(env.SOULSHALE_RCON__PASSWORD, 'secret-password');
  assert.equal('STARTUP' in env || 'SERVCRAFTY_IMAGE_TAG' in env, false);
});

test('fields: soulshale only on Soulshale servers, no Java arguments there', () => {
  const soulshale = { worldFormat: 'anvil' };
  assert.equal(thrown(() => assertGameFields('SOULSHALE', { soulshale })), undefined);
  assert.equal(thrown(() => assertGameFields('PAPER', { soulshale })), 'unsupported_game');
  assert.equal(thrown(() => assertGameFields('TSHOCK', { soulshale })), 'unsupported_game');
  assert.equal(thrown(() => assertGameFields('SOULSHALE', { javaArgs: '-Xmx1G' })), 'unsupported_game');
  assert.equal(thrown(() => assertGameFields('SOULSHALE', { javaArgs: null })), undefined);
});

test('own-format worlds are found in both dimension layouts; the backup of a conversion does not count', async (t) => {
  const dir = await tmp(t);
  const put = async (rel: string) => {
    await fsp.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await fsp.writeFile(path.join(dir, rel), '');
  };
  assert.equal(await hasOwnFormatWorld(path.join(dir, 'missing')), false);
  await put('world/region/r.0.0.mca');
  await put('world-format-backup/20261224/world/region/r.0.0.vwr');
  assert.equal(await hasOwnFormatWorld(dir), false);
  await put('world/dimensions/minecraft/the_nether/region/r.-1.2.vwr');
  assert.equal(await hasOwnFormatWorld(dir), true);
});

const cfg = (v: unknown) => normalizeMinecraftConfig('SOULSHALE', minecraftConfigSchema.parse(v));

test('initial config as server.properties', () => {
  assert.deepEqual(minecraftProperties(cfg({})), {});
  assert.deepEqual(
    minecraftProperties(
      cfg({
        motd: 'One\\nTwo',
        levelType: 'largebiomes',
        commandBlocks: true,
        whitelist: { users: ['Notch'] },
        resourcePack: { url: 'https://example.com/p.zip', required: true },
        extra: { 'sync-chunk-writes': 'false' },
      }),
    ),
    {
      motd: 'One\nTwo',
      'level-type': 'minecraft:large_biomes',
      'enable-command-block': 'true',
      'white-list': 'true',
      'enforce-whitelist': 'true',
      'resource-pack': 'https://example.com/p.zip',
      'require-resource-pack': 'true',
      'sync-chunk-writes': 'false',
    },
  );
  assert.equal(minecraftProperties(cfg({ whitelist: { enabled: true, enforce: false } }))['enforce-whitelist'], 'false');
});

test('first start files: an unknown player is reported and does not stop the start', async (t) => {
  const dir = await tmp(t);
  const lines: string[] = [];
  await writeInitialFiles(dir, cfg({ onlineMode: false, maxPlayers: 5, whitelist: { users: ['Steve', 'Ghost'] }, ops: ['Steve'] }), (l) => lines.push(l), async (name, online) => {
    assert.equal(online, false);
    if (name === 'Ghost') throw new Error('unknown');
    return { uuid: offlineUuid(name), name };
  });
  const json = async (f: string) => JSON.parse(await fsp.readFile(path.join(dir, f), 'utf8')) as unknown;
  // UUID of "OfflinePlayer:Steve" as every offline-mode server computes it.
  const steve = { uuid: '5627dd98-e6be-3c21-b8a8-e92344183641', name: 'Steve' };
  assert.deepEqual(await json('whitelist.json'), [steve]);
  assert.deepEqual(await json('ops.json'), [{ ...steve, level: 4, bypassesPlayerLimit: false }]);
  assert.match(lines.join(), /Ghost/);
  const props = parseProperties(await fsp.readFile(path.join(dir, 'server.properties'), 'utf8'));
  assert.equal(props['max-players'], '5');
  assert.equal(props['white-list'], 'true');
});

test('plugins: Paper catalogue, plus native and WebAssembly files on Soulshale only', () => {
  assert.equal(contentDirFor('SOULSHALE'), 'plugins');
  assert.equal(modrinthLoaderFor('SOULSHALE'), 'paper');
  for (const f of ['a.jar', 'a.soul', 'a.wasm', 'a.wasm.disabled']) assert.equal(isContentFile('SOULSHALE', f), true, f);
  assert.equal(isContentFile('SOULSHALE', 'config.toml'), false);
  assert.equal(isContentFile('PAPER', 'a.soul'), false);
});
