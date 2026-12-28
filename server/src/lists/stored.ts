import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { MBID } from '../catalog/releases.js';
import type { SettingsStore } from '../settings/store.js';

const LISTS = 'lists';
const HISTORY = 'lists-history';
const stateKey = (id: string) => `list-state:${id}`;
/** What was added longest ago is forgotten past this many. */
const MAX_HISTORY = 200;

/** Enough for a few thousand names. */
export const MAX_TEXT = 200_000;

/** An id, also inside the address of its page. */
const idIn = (what: string) =>
  z
    .string()
    .trim()
    .max(500)
    .transform((text, ctx) => {
      const id = text.split(/[/?#\s]+/).find((part) => MBID.test(part));
      if (id) return id.toLowerCase();
      ctx.addIssue({ code: 'custom', message: `enter the address of the ${what}, or its id` });
      return z.NEVER;
    });
const username = z.string().trim().min(1, 'enter a username').max(100);
const period = z.enum(['week', 'month', 'year', 'all']);
const items = z.enum(['artists', 'albums']);
const source = <T extends z.ZodType>(address: T) =>
  z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('lastfm-user'), username, items: z.enum(['artists', 'albums', 'loved']), period }),
    z.object({ kind: z.literal('lastfm-tag'), tag: z.string().trim().min(1, 'enter a tag').max(100), items }),
    z.object({ kind: z.literal('lastfm-chart') }),
    z.object({ kind: z.literal('listenbrainz-user'), username, items, period }),
    z.object({ kind: z.literal('listenbrainz-playlist'), playlist: idIn('playlist'), items }),
    z.object({ kind: z.literal('musicbrainz-collection'), collection: idIn('collection') }),
    z.object({ kind: z.literal('musicbrainz-series'), series: idIn('series') }),
    z.object({ kind: z.literal('address'), url: address, items }),
    z.object({ kind: z.literal('text'), text: z.string().trim().min(1, 'enter at least one name').max(MAX_TEXT, 'that is too long'), items }),
  ]);
const url = z.string().trim().min(1, 'enter the address').max(2000);

const options = {
  name: z.string().trim().min(1, 'enter a name').max(60),
  enabled: z.boolean(),
  mode: z.enum(['monitor', 'add', 'suggest']),
  monitorAlbums: z.enum(['all', 'latest', 'future']),
  profileId: z.number().int().positive().nullable(),
  rootFolderId: z.number().int().positive().nullable(),
  search: z.boolean(),
  maxPerRun: z.number().int().min(1).max(50),
  every: z.enum(['day', 'week']),
};
/** What the browser sends. An address left out is the saved one. */
export const sourceRequest = source(url.optional());
export const listRequest = z.object({ ...options, source: sourceRequest });

const storedSource = source(url);
const storedList = z.object({ id: z.string(), ...options, source: storedSource });
export type StoredSource = z.infer<typeof storedSource>;
export type StoredList = z.infer<typeof storedList>;

const kind = z.enum(['artist', 'album']);
const match = z.object({ kind, mbid: z.string(), name: z.string(), artistName: z.string().nullable(), artistMbid: z.string().nullable() });
/** Something found on MusicBrainz for certain. For an album, `mbid` is its release group. */
export type Match = z.infer<typeof match>;

const listState = z.object({
  lastRunAt: z.string().nullable().default(null),
  error: z.string().nullable().default(null),
  left: z.number().default(0),
  suggestions: z.array(match.extend({ note: z.string().nullable() })).default([]),
  notFound: z.array(z.object({ key: z.string(), kind, name: z.string(), artistName: z.string().nullable() })).default([]),
  /** What people said about entries that were not found, by key: the right MBID, or null to leave it out. */
  answers: z.record(z.string(), z.string().nullable()).default({}),
});
export type ListState = z.infer<typeof listState>;

const history = z.array(z.object({ kind, mbid: z.string(), name: z.string(), artistName: z.string().nullable(), at: z.string(), list: z.string().nullable() }));
export type HistoryItem = z.infer<typeof history>[number];

/** Lists, how each stands, and what they added, all in the settings. */
export class ListStore {
  constructor(private readonly settings: SettingsStore) {}

  all(): StoredList[] {
    return this.settings.get(LISTS, z.array(storedList)) ?? [];
  }

  get(id: string): StoredList | undefined {
    return this.all().find((list) => list.id === id);
  }

  add(list: Omit<StoredList, 'id'>): StoredList {
    const added = { id: randomUUID(), ...list };
    this.save([...this.all(), added]);
    return added;
  }

  replace(list: StoredList) {
    this.save(this.all().map((old) => (old.id === list.id ? list : old)));
  }

  remove(id: string) {
    this.save(this.all().filter((list) => list.id !== id));
    this.settings.delete(stateKey(id));
  }

  state(id: string): ListState {
    return this.settings.get(stateKey(id), listState) ?? listState.parse({});
  }

  change(id: string, change: Partial<ListState>) {
    if (this.get(id)) this.settings.set(stateKey(id), { ...this.state(id), ...change }, { encrypted: false });
  }

  history(): HistoryItem[] {
    return this.settings.get(HISTORY, history) ?? [];
  }

  /** Newest first. */
  record(items: Omit<HistoryItem, 'at'>[]) {
    if (!items.length) return;
    const at = new Date().toISOString();
    this.settings.set(HISTORY, [...items.map((item) => ({ ...item, at })), ...this.history()].slice(0, MAX_HISTORY), { encrypted: false });
  }

  /** Encrypted, since an address can hold a secret. */
  private save(lists: StoredList[]) {
    this.settings.set(LISTS, lists, { encrypted: true });
  }
}
