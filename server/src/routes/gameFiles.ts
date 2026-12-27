import type { FastifyInstance } from 'fastify';
import type { Readable } from 'node:stream';
import { z } from 'zod';
import { requireUser } from '../auth/plugin.js';
import { forbidden } from '../lib/errors.js';
import { parse } from '../lib/validation.js';
import { loadServerFor } from '../services/access.js';
import { audit } from '../services/audit.js';
import * as gameFiles from '../services/gameFiles.js';

type IdParams = { Params: { id: string } };
const pieceQuery = z.object({ path: z.string().min(1).max(500), offset: z.coerce.number(), size: z.coerce.number() }).strict();
const copyBody = z.object({ from: z.string().uuid() }).strict();

/** Games whose files the user uploads from their own copy (Call of Duty 2 and 4). */
export default async function gameFilesRoutes(app: FastifyInstance): Promise<void> {
  // The body is written to disk as it arrives.
  app.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload));

  app.get<IdParams>('/servers/:id/game-files', async (req) => {
    const user = requireUser(req);
    const { server } = await loadServerFor(user, req.params.id, 'manager');
    return gameFiles.filesOverview(user, server);
  });

  app.put<IdParams>('/servers/:id/game-files', async (req) => {
    const user = requireUser(req);
    const { server } = await loadServerFor(user, req.params.id, 'manager');
    const q = parse(pieceQuery, req.query);
    const r = await gameFiles.savePiece(server, q.path, q.offset, q.size, req.body as Readable);
    if (r.done) await audit(req, 'server.file_uploaded', 'server', server.id, { files: [`game/${r.path}`] });
    return r;
  });

  app.post<IdParams>('/servers/:id/game-files/copy', async (req) => {
    const user = requireUser(req);
    const { server } = await loadServerFor(user, req.params.id, 'manager');
    const { from } = parse(copyBody, req.body);
    if (req.apiKey?.serverIds && !req.apiKey.serverIds.includes(from)) throw forbidden('This API key is not allowed to use that server', 'server_not_allowed');
    const { server: source } = await loadServerFor(user, from, 'manager');
    const files = await gameFiles.shareGameFiles(source, server);
    await audit(req, 'server.game_files_copy', 'server', server.id, { from, files });
    return { ok: true, files };
  });
}
