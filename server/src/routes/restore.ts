import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Readable } from 'node:stream';
import { z } from 'zod';
import { requireUser } from '../auth/plugin.js';
import { parse } from '../lib/validation.js';
import { loadServerFor } from '../services/access.js';
import { grantCreated } from '../services/apiKeys.js';
import { audit } from '../services/audit.js';
import { getBackup } from '../services/backups.js';
import type { ServerJob } from '../services/jobs.js';
import * as restore from '../services/restoreNew.js';
import { toPublicServer, type ServerRow, type UserRow } from '../services/types.js';

const uploadParams = z.object({ uploadId: z.string().uuid() });
const jobParams = z.object({ jobId: z.string().uuid() });
const pieceQuery = z.object({ offset: z.coerce.number(), size: z.coerce.number() }).strict();
type P = { Params: { id: string; bid: string } };

async function created(req: FastifyRequest, user: UserRow, r: { server: ServerRow; job: ServerJob }, from: Record<string, unknown>) {
  await grantCreated(req, r.server.id);
  await audit(req, 'server.restored', 'server', r.server.id, from);
  return { server: toPublicServer(r.server, 'owner', user.username), job: r.job };
}

/** Creating a server from a complete backup: a stored one, or a file uploaded in pieces. */
export default async function restoreRoutes(app: FastifyInstance): Promise<void> {
  // The body is written to disk as it arrives.
  app.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload));

  app.put('/servers/restore/uploads/:uploadId', async (req) => {
    const user = requireUser(req);
    const { uploadId } = parse(uploadParams, req.params);
    const q = parse(pieceQuery, req.query);
    return restore.saveUploadPiece(user, uploadId, q.offset, q.size, req.body as Readable);
  });

  app.get('/servers/restore/uploads/:uploadId', async (req) => {
    const user = requireUser(req);
    return restore.previewUpload(user, parse(uploadParams, req.params).uploadId);
  });

  app.delete('/servers/restore/uploads/:uploadId', async (req) => {
    const user = requireUser(req);
    await restore.deleteUpload(user, parse(uploadParams, req.params).uploadId);
    return { ok: true };
  });

  app.post('/servers/restore/uploads/:uploadId', async (req, reply) => {
    const user = requireUser(req);
    const { uploadId } = parse(uploadParams, req.params);
    const opts = parse(restore.restoreOptionsSchema, req.body ?? {});
    const r = await restore.restoreUpload(user, uploadId, opts);
    reply.code(201);
    return created(req, user, r, { from: 'upload' });
  });

  app.get('/servers/restore/jobs/:jobId', async (req) => {
    const user = requireUser(req);
    return { job: restore.restoreJob(user, parse(jobParams, req.params).jobId) };
  });

  app.get<P>('/servers/:id/backups/:bid/restore-new', async (req) => {
    const user = requireUser(req);
    const { server } = await loadServerFor(user, req.params.id, 'manager');
    return restore.previewBackup(server, await getBackup(server.id, req.params.bid));
  });

  app.post<P>('/servers/:id/backups/:bid/restore-new', async (req, reply) => {
    const user = requireUser(req);
    const { server } = await loadServerFor(user, req.params.id, 'manager');
    const b = await getBackup(server.id, req.params.bid);
    const opts = parse(restore.restoreOptionsSchema, req.body ?? {});
    const r = await restore.restoreStored(user, server, b, opts);
    reply.code(201);
    return created(req, user, r, { from: server.id, backup: b.id });
  });
}
