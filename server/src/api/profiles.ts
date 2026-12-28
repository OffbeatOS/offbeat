import type { QualityProfile } from '@offbeat/shared';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { QUALITIES } from '../music/options.js';
import { deleteProfile, listProfiles, saveProfile } from '../music/profiles.js';
import { HttpError, parse } from './errors.js';

const idParams = z.object({ id: z.coerce.number().int().positive() });
const quality = z.enum(QUALITIES);
const profileBody = z
  .object({
    name: z.string().trim().min(1, 'give the profile a name').max(60),
    qualities: z
      .array(quality)
      .min(1, 'choose at least one quality')
      .transform((list) => [...new Set(list)]),
    upgradeUntil: quality.nullable(),
  })
  .refine((p) => p.upgradeUntil === null || p.qualities.includes(p.upgradeUntil), { path: ['upgradeUntil'], message: 'choose one of the accepted qualities' });

const GONE = 'That quality profile no longer exists.';

/** Quality profiles: other qualities than the ones in Settings, Library, for the artists that use them. */
export const profileRoutes: FastifyPluginAsync = async (app) => {
  const admin = { config: { role: 'admin' as const } };

  const save = (id: number | null, body: unknown): QualityProfile => {
    const profile = parse(profileBody, body);
    const same = listProfiles(app.db).find((other) => other.id !== id && other.name.toLowerCase() === profile.name.toLowerCase());
    if (same) throw new HttpError(409, `There is already a profile called ${same.name}.`);
    const saved = saveProfile(app.db, id, profile);
    const found = listProfiles(app.db).find((p) => p.id === saved);
    if (!found) throw new HttpError(404, GONE);
    return found;
  };

  app.get('/profiles', { config: { permission: 'change-monitoring' } }, async (): Promise<QualityProfile[]> => listProfiles(app.db));

  app.post('/profiles', admin, async (request, reply) => reply.code(201).send(save(null, request.body)));

  app.put('/profiles/:id', admin, async (request): Promise<QualityProfile> => save(parse(idParams, request.params).id, request.body));

  app.delete('/profiles/:id', admin, async (request, reply) => {
    if (!deleteProfile(app.db, parse(idParams, request.params).id)) throw new HttpError(404, GONE);
    return reply.code(204).send();
  });
};
