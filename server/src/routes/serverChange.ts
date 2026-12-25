import type { FastifyInstance } from 'fastify';
import { requireUser } from '../auth/plugin.js';
import { parse } from '../lib/validation.js';
import { loadServerFor } from '../services/access.js';
import { audit } from '../services/audit.js';
import { assertServerCanStart } from '../services/gameAccess.js';
import { jobOf } from '../services/jobs.js';
import { applyChange, changeSchema, planChange, type ChangeInput } from '../services/serverChange.js';
import type { ModpackRef, ServerRow } from '../services/types.js';
import { enrichModpack } from './servers.js';

type IdParams = { Params: { id: string } };

/** The server's modpack at the requested version. */
async function packAt(server: ServerRow, input: ChangeInput): Promise<ModpackRef | null> {
  const mp = server.modpack;
  if (!input.modpackVersionId || !mp || mp.source === 'file' || mp.projectId === undefined) return null;
  const { versionId: _v, fileId: _f, versionName: _n, loader: _l, localFile: _z, ...rest } = mp;
  const id = mp.source === 'curseforge' ? { fileId: input.modpackVersionId } : { versionId: input.modpackVersionId };
  return (await enrichModpack(server.type, { ...rest, ...id })) ?? null;
}

/** Changing a Minecraft server's version or type, with everything that has to follow (SPEC "Duplicate, update, migrate"). */
export default async function serverChangeRoutes(app: FastifyInstance): Promise<void> {
  app.get<IdParams>('/servers/:id/job', async (req) => {
    const user = requireUser(req);
    const { server } = await loadServerFor(user, req.params.id, 'viewer');
    return { job: jobOf(server.id) };
  });

  app.post<IdParams>('/servers/:id/change/preview', async (req) => {
    const user = requireUser(req);
    const { server } = await loadServerFor(user, req.params.id, 'manager');
    const input = parse(changeSchema, req.body);
    return planChange(server, input, await packAt(server, input));
  });

  app.post<IdParams>('/servers/:id/change', async (req, reply) => {
    const user = requireUser(req);
    const { server } = await loadServerFor(user, req.params.id, 'manager');
    const input = parse(changeSchema, req.body);
    await assertServerCanStart(server);
    const { job, plan } = await applyChange(user, server, input, await packAt(server, input));
    await audit(req, 'server.changed', 'server', server.id, { from: plan.from, to: plan.to });
    reply.code(202);
    return { job, plan };
  });
}
