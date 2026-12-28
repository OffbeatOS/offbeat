import type { ReleaseOptions } from '@offbeat/shared';
import { z } from 'zod';
import type { SettingsStore } from '../settings/store.js';

const KEY = 'release-rules';
/** A week. After that, waiting only means going without. */
const MAX_DELAY_HOURS = 168;

const fields = {
  preferred: z.enum(['usenet', 'torrent']),
  delayHours: z.number().int().min(0).max(MAX_DELAY_HOURS, 'wait a week (168 hours) at most'),
  minSeeders: z.number().int().min(1, 'ask for 1 seeder at least').max(1000),
};
/** A change to some of the options. It has no defaults, so what is left out stays as it was. */
export const releaseOptionsChangeSchema = z.object(fields).partial();

const storedSchema = z.object({
  preferred: fields.preferred.default('usenet'),
  delayHours: fields.delayHours.default(0),
  minSeeders: fields.minSeeders.default(1),
});

export const loadReleaseOptions = (store: SettingsStore): ReleaseOptions => store.get(KEY, storedSchema) ?? storedSchema.parse({});
export const saveReleaseOptions = (store: SettingsStore, value: ReleaseOptions) => store.set(KEY, value, { encrypted: false });
