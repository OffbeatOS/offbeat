import type { ReleaseOptions } from '@offbeat/shared';
import { z } from 'zod';
import type { SettingsStore } from '../settings/store.js';
import { MAX_WORDS, validWords } from './scoring.js';

const KEY = 'release-rules';
/** A week. After that, waiting only means going without. */
const MAX_DELAY_HOURS = 168;

/** More than anyone needs, and few enough that judging thousands of posts stays quick. */
const MAX_RULES = 100;
const points = z.number().int().min(-1000, 'use a score from -1000 to 1000').max(1000, 'use a score from -1000 to 1000');
const megabytes = z.number().int().min(0).max(1_000_000).nullable();

const rule = z
  .object({
    name: z.string().trim().min(1, 'give the rule a name').max(60),
    words: z.string().trim().max(MAX_WORDS, `use ${MAX_WORDS} characters at most`),
    indexer: z.string().trim().max(100).nullable().transform((name) => name || null),
    protocol: z.enum(['usenet', 'torrent']).nullable(),
    minMb: megabytes,
    maxMb: megabytes,
    score: points.nullable(),
  })
  .refine((r) => r.words || r.indexer || r.protocol || r.minMb !== null || r.maxMb !== null, { message: 'say what the rule looks for' })
  .refine((r) => validWords(r.words), { path: ['words'], message: 'every choice needs a letter or a number' })
  .refine((r) => r.minMb === null || r.maxMb === null || r.minMb <= r.maxMb, { path: ['maxMb'], message: 'the largest size is below the smallest' });

const fields = {
  preferred: z.enum(['usenet', 'torrent']),
  delayHours: z.number().int().min(0).max(MAX_DELAY_HOURS, 'wait a week (168 hours) at most'),
  minSeeders: z.number().int().min(1, 'ask for 1 seeder at least').max(1000),
  rules: z.array(rule).max(MAX_RULES, `there can be ${MAX_RULES} rules at most`),
  minScore: points.nullable(),
};
/** A change to some of the options. It has no defaults, so what is left out stays as it was. */
export const releaseOptionsChangeSchema = z.object(fields).partial();

const storedSchema = z.object({
  preferred: fields.preferred.default('usenet'),
  delayHours: fields.delayHours.default(0),
  minSeeders: fields.minSeeders.default(1),
  rules: fields.rules.default([]),
  minScore: fields.minScore.default(null),
});

export const loadReleaseOptions = (store: SettingsStore): ReleaseOptions => store.get(KEY, storedSchema) ?? storedSchema.parse({});
export const saveReleaseOptions = (store: SettingsStore, value: ReleaseOptions) => store.set(KEY, value, { encrypted: false });
