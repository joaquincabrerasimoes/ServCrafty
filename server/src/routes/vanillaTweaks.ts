import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireUser } from '../auth/plugin.js';
import { prepareDownload, vtCategories, vtVersions } from '../catalog/vanillaTweaks.js';
import { config } from '../config.js';
import { badRequest, notFound } from '../lib/errors.js';
import { isVtVersion, VT_TYPES, vtVersion } from '../lib/vanillaTweaks.js';
import { parse } from '../lib/validation.js';
import { worldVersion } from '../lib/levelDat.js';
import { loadServerFor } from '../services/access.js';
import { audit } from '../services/audit.js';
import { serverDir } from '../services/docker.js';
import { assertNoJob } from '../services/jobs.js';
import * as runtime from '../services/runtime.js';
import type { ServerRow } from '../services/types.js';
import * as vt from '../services/vanillaTweaks.js';

type IdParams = { Params: { id: string } };
/** Their largest resource packs are far below this. */
const MAX_BYTES = 512 * 1024 ** 2;

const typeSchema = z.enum(VT_TYPES);
const versionSchema = z.string().refine(isVtVersion, 'expected a version such as 26.4');
const packs = z.array(z.string().min(1).max(100)).max(1000);
const selectionSchema = z.object({ type: typeSchema, version: versionSchema, packs: packs.min(1) });

/** Release line to pick packs for: the configured version, else the running one, else the newest they have. */
async function versionOf(server: ServerRow, available: string[]): Promise<string | null> {
  const running = await runtime.getStats(server).then((s) => s.version, () => null);
  const latest = server.mc_version.toUpperCase() === 'LATEST';
  const known = vtVersion(latest ? running : server.mc_version) ?? (latest ? null : vtVersion(await worldVersion(serverDir(server.id))));
  return known ?? available[0] ?? null;
}

/** Saves the uploaded file to a temporary path for the time `fn` runs. */
async function withUpload<T>(req: FastifyRequest, fn: (file: string, name: string, fields: Record<string, string>) => Promise<T>): Promise<T> {
  if (!req.isMultipart()) throw badRequest('Expected multipart/form-data', 'multipart_required');
  const tmp = path.join(config().tmpDir, `vt-${crypto.randomUUID()}`);
  const fields: Record<string, string> = {};
  let name: string | null = null;
  try {
    for await (const part of req.parts({ limits: { fileSize: MAX_BYTES, files: 1 } })) {
      if (part.type === 'file') {
        name = path.basename(part.filename ?? '');
        await pipeline(part.file, fs.createWriteStream(tmp));
        if (part.file.truncated) throw badRequest('The file is too large', 'file_too_large');
      } else fields[part.fieldname] = String(part.value);
    }
    if (!name) throw badRequest('No file uploaded', 'file_required');
    return await fn(tmp, name, fields);
  } finally {
    await fsp.rm(tmp, { force: true });
  }
}

/** Vanilla Tweaks (SPEC "Vanilla Tweaks (v0.8.0)"). */
export default async function vanillaTweaksRoutes(app: FastifyInstance): Promise<void> {
  app.get('/catalog/vanilla-tweaks/versions', async (req) => {
    requireUser(req);
    return { versions: await vtVersions() };
  });

  app.get<{ Querystring: { type?: string; version?: string } }>('/catalog/vanilla-tweaks', async (req) => {
    requireUser(req);
    return { categories: await vtCategories(parse(typeSchema, req.query.type), parse(versionSchema, req.query.version)) };
  });

  // Their site puts the zip together; the user's browser fetches it through their ad page.
  app.post('/catalog/vanilla-tweaks/link', async (req) => {
    requireUser(req);
    const body = parse(selectionSchema, req.body);
    const { adUrl, missing } = await prepareDownload(body.type, body.version, body.packs);
    return { adUrl, missing };
  });

  app.get<IdParams>('/servers/:id/vanilla-tweaks', async (req) => {
    const user = requireUser(req);
    const { server } = await loadServerFor(user, req.params.id, 'viewer');
    const installed = await vt.listInstalled(server);
    return { version: await versionOf(server, await vtVersions().catch(() => [])), ...installed };
  });

  /** "Choose a pack to edit or drag it here": what a file contains, without installing it. */
  app.post<IdParams>('/servers/:id/vanilla-tweaks/inspect', async (req) => {
    const user = requireUser(req);
    await loadServerFor(user, req.params.id, 'manager');
    return withUpload(req, async (file, name) => {
      const r = await vt.inspectFile(file, name);
      if (!r) throw badRequest('This is not a pack downloaded from Vanilla Tweaks', 'vt_not_a_pack');
      return r;
    });
  });

  app.post<IdParams>('/servers/:id/vanilla-tweaks/upload', async (req) => {
    const user = requireUser(req);
    const { server } = await loadServerFor(user, req.params.id, 'manager');
    assertNoJob(server.id);
    const r = await withUpload(req, async (file, name, fields) => {
      const expect = fields.type ? { type: parse(typeSchema, fields.type), version: parse(versionSchema, fields.version) } : undefined;
      let remove: unknown = [];
      try {
        remove = JSON.parse(fields.remove ?? '[]');
      } catch {
        throw badRequest('Invalid "remove"', 'invalid_request');
      }
      return vt.installFile(server, file, name, { expect, remove: parse(packs, remove) });
    });
    await audit(req, 'server.vanilla_tweaks_installed', 'server', server.id, { ...r, via: 'upload' });
    return { ...r, restartRequired: runtime.isRunning(server.id) };
  });

  app.post<IdParams>('/servers/:id/vanilla-tweaks/install', async (req) => {
    const user = requireUser(req);
    const { server } = await loadServerFor(user, req.params.id, 'manager');
    assertNoJob(server.id);
    const r = await vt.installDirect(server, parse(selectionSchema.extend({ remove: packs.optional() }), req.body));
    await audit(req, 'server.vanilla_tweaks_installed', 'server', server.id, { ...r, via: 'direct' });
    return { ...r, restartRequired: runtime.isRunning(server.id) };
  });

  app.delete<IdParams & { Querystring: { type?: string; file?: string } }>('/servers/:id/vanilla-tweaks', async (req) => {
    const user = requireUser(req);
    const { server } = await loadServerFor(user, req.params.id, 'manager');
    assertNoJob(server.id);
    const type = parse(typeSchema, req.query.type);
    await vt.removePack(server, type, req.query.file);
    await audit(req, 'server.vanilla_tweaks_removed', 'server', server.id, { type, file: req.query.file ?? null });
    return { ok: true, restartRequired: runtime.isRunning(server.id) };
  });

  // Minecraft clients fetch the server's resource pack here, without a session: the token in the address is the key.
  app.get<{ Params: { serverId: string; file: string } }>('/public/resource-packs/:serverId/:file', async (req, reply) => {
    const pack = await vt.publicResourcePack(req.params.serverId, req.params.file.replace(/\.zip$/, ''));
    const st = pack && (await fsp.stat(pack.file).catch(() => null));
    if (!pack || !st) throw notFound('Resource pack not found');
    return reply
      .header('Content-Type', 'application/zip')
      .header('Content-Length', st.size)
      .header('Cache-Control', 'public, max-age=86400, immutable')
      .send(fs.createReadStream(pack.file));
  });
}
