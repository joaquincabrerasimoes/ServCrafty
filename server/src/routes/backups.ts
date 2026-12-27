import fs from 'node:fs';
import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireUser } from '../auth/plugin.js';
import { grants } from '../lib/apiScopes.js';
import { manifestPrefix } from '../lib/backupArchive.js';
import { notFound } from '../lib/errors.js';
import { parse } from '../lib/validation.js';
import { hasAccess, loadServerFor } from '../services/access.js';
import { audit } from '../services/audit.js';
import { manifestOfBackup } from '../services/backupManifest.js';
import * as backups from '../services/backups.js';
import { assertNoJob, startJob } from '../services/jobs.js';

type P = { Params: { id: string; bid: string } };

export default async function backupRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Params: { id: string } }>('/servers/:id/backups', async (req) => {
    const user = requireUser(req);
    const { server } = await loadServerFor(user, req.params.id, 'viewer');
    return backups.listBackups(server.id);
  });

  app.post<{ Params: { id: string }; Querystring: { includeGame?: string; background?: string } }>('/servers/:id/backups', async (req, reply) => {
    const user = requireUser(req);
    const { server } = await loadServerFor(user, req.params.id, 'operator');
    const body = parse(z.object({ note: z.string().max(200).nullable().optional() }), req.body ?? {});
    // SteamCMD: the game install / Workshop / SteamCMD dirs are only archived with ?includeGame=1.
    const includeGame = req.query.includeGame === '1' || req.query.includeGame === 'true';
    const create = async () => {
      const b = await backups.createBackup(server, 'manual', user.id, body.note ?? null, { includeGame });
      await audit(req, 'backup.created', 'backup', b.id, { serverId: server.id });
      return b;
    };
    // A large server takes longer than a proxy waits for an answer: `GET /servers/:id/job` tells when it is done.
    if (req.query.background === '1' || req.query.background === 'true') {
      const { job } = startJob('backup', server.id, null, async (ctx) => {
        ctx.step('backup');
        await create();
      });
      reply.code(202);
      return { job };
    }
    const b = await create();
    reply.code(201);
    return backups.toPublicBackup({ ...b, created_by_name: user.username });
  });

  app.post<P>('/servers/:id/backups/:bid/restore', async (req) => {
    const user = requireUser(req);
    const { server } = await loadServerFor(user, req.params.id, 'manager');
    const b = await backups.getBackup(server.id, req.params.bid);
    assertNoJob(server.id);
    await backups.restoreBackup(server, b);
    await audit(req, 'backup.restored', 'backup', b.id, { serverId: server.id });
    return { ok: true };
  });

  app.get<P>('/servers/:id/backups/:bid/download', async (req, reply) => {
    const user = requireUser(req);
    const { server, access } = await loadServerFor(user, req.params.id, 'operator');
    const b = await backups.getBackup(server.id, req.params.bid);
    const file = backups.backupPath(b);
    const st = await fs.promises.stat(file).catch(() => null);
    if (!st) throw notFound('Backup archive is missing on disk', 'backup_file_missing');
    // The configuration has passwords and webhook addresses: it goes along only for those who could read or copy it anyway.
    const complete = hasAccess(access, 'manager') && (!req.apiKey || grants(req.apiKey.scopes, 'servers:create'));
    const prefix = complete ? manifestPrefix(JSON.stringify(await manifestOfBackup(server, b), null, 2), b.created_at) : Buffer.alloc(0);
    reply
      .header('Content-Type', 'application/gzip')
      .header('Content-Length', String(prefix.length + st.size))
      .header('Content-Disposition', `attachment; filename="${encodeURIComponent(`${server.name}-${b.file}`)}"`);
    return reply.send(
      Readable.from(
        (async function* () {
          if (prefix.length) yield prefix;
          yield* fs.createReadStream(file);
        })(),
        { objectMode: false },
      ),
    );
  });

  app.delete<P>('/servers/:id/backups/:bid', async (req) => {
    const user = requireUser(req);
    const { server } = await loadServerFor(user, req.params.id, 'manager');
    const b = await backups.getBackup(server.id, req.params.bid);
    await backups.deleteBackup(b);
    await audit(req, 'backup.deleted', 'backup', b.id, { serverId: server.id });
    return { ok: true };
  });
}
