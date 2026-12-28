import type { ListPreview, ListPreviewItem, ListSourceView, ListView, ListsView } from '@offbeat/shared';
import { eq, inArray } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import type { Catalog } from '../catalog/catalog.js';
import type { Db } from '../db/index.js';
import { blocklist, musicAlbums, musicArtists } from '../db/schema.js';
import { SourceCache } from '../discovery/source-cache.js';
import { LastfmError } from '../integrations/lastfm/client.js';
import { ListenBrainzError } from '../integrations/listenbrainz/client.js';
import { MusicBrainzError, MusicBrainzNotFound } from '../integrations/musicbrainz/client.js';
import { within } from '../library/artist-info.js';
import { SEE_LOG, recordJob } from '../library/jobs.js';
import type { Library } from '../library/library.js';
import { STAND_INS, type MusicMetadata } from '../music/metadata.js';
import type { LibraryEditor } from '../music/editing.js';
import type { SettingsStore } from '../settings/store.js';
import { ListProblem } from './address.js';
import { Exclusions } from './exclusions.js';
import { Matcher, entryKey, nameKey } from './matcher.js';
import { type Entry, type ListClients, ListSources } from './sources.js';
import { type ListState, ListStore, type Match, type StoredList, type StoredSource } from './stored.js';

const HOUR = 60 * 60 * 1000;
const EVERY_MS = { day: 24 * HOUR, week: 7 * 24 * HOUR };
/** How long to wait after a check that went wrong. */
const RETRY_MS = HOUR;
const TICK_MS = 5 * 60 * 1000;
/** Names looked up in one check. A long list of names takes a few checks to all be known. */
const MAX_LOOKUPS = 40;
/** Suggestions of one list waiting for an answer. It brings up no more until some are answered. */
const MAX_SUGGESTIONS = 50;
/** How long someone waits for a preview, and how much of the list it shows. */
const PREVIEW_MS = 15_000;
const PREVIEW_ITEMS = 50;

const ADDED = 'lists-added-albums';
const addedSchema = z.array(z.string());

export interface ListsOptions {
  /** How often to see which lists are due; null turns the schedule off (tests). */
  tickMs?: number | null;
  previewMs?: number;
  timeoutMs?: number;
}

/** What is already decided about something on a list. */
type Standing = 'new' | 'in-library' | 'excluded' | 'suggested';

export interface ListParts {
  library: Library;
  catalog: Catalog;
  metadata: MusicMetadata;
  clients: ListClients;
  editor: Pick<LibraryEditor, 'useRootFolder'>;
  rootFolders: () => { id: number; path: string }[];
  /** Puts albums in line for a search, at the pace indexers allow. */
  searchInTurn: (albumIds: number[]) => void;
}

/**
 * Import lists: checked one at a time, on a schedule, for artists and albums
 * to add. Each check adds a few at most, at background priority, so neither
 * MusicBrainz nor the indexers get a burst out of a long list.
 */
export class Lists {
  readonly store: ListStore;
  readonly exclusions: Exclusions;
  private readonly sources: ListSources;
  private readonly matcher: Matcher;
  private readonly queue = new Set<string>();
  /** The check under way. `cancelled` when its list was changed or removed. */
  private current: { id: string; cancelled: boolean } | null = null;
  private running: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  constructor(
    private readonly db: Db,
    private readonly settings: SettingsStore,
    private readonly parts: ListParts,
    private readonly log: FastifyBaseLogger,
    private readonly options: ListsOptions = {},
  ) {
    const cache = new SourceCache(db, log);
    this.store = new ListStore(settings);
    this.exclusions = new Exclusions(settings);
    this.sources = new ListSources(parts.clients, cache, options.timeoutMs);
    this.matcher = new Matcher(parts.clients.musicbrainz, parts.clients.listenbrainz, parts.metadata, cache);
  }

  start() {
    const every = this.options.tickMs === undefined ? TICK_MS : this.options.tickMs;
    if (every === null) return;
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch (error) {
        this.log.warn({ err: error }, 'Could not see which lists are due');
      }
    }, every);
    this.timer.unref();
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.queue.clear();
  }

  /** Checks every list whose time has come. */
  tick(now = Date.now()) {
    for (const list of this.store.all()) {
      const next = this.nextRun(list);
      if (next !== null && next <= now) this.check(list.id);
    }
  }

  /** Puts a list in line for a check. */
  check(id: string) {
    if (this.stopped) return;
    // One already under way does for somebody asking again, unless the list has changed since.
    if (this.current?.id !== id || this.current.cancelled) this.queue.add(id);
    if (!this.queue.size) return;
    this.running ??= this.drain().finally(() => (this.running = null));
  }

  /** Resolves once no list is being checked (tests). */
  idle(): Promise<void> {
    return this.running ?? Promise.resolve();
  }

  /** After a list was changed: what is under way with the old one ends, and it is checked again. */
  changed(id: string) {
    this.forget(id);
    if (this.store.get(id)?.enabled) this.check(id);
  }

  /** Ends what is under way for a list. True when there was something. */
  forget(id: string): boolean {
    const waiting = this.queue.delete(id);
    if (this.current?.id !== id || this.current.cancelled) return waiting;
    this.current.cancelled = true;
    return true;
  }

  // What the pages show --------------------------------------------------------

  view(): ListsView {
    const lists = this.store.all().map((list): ListView => {
      const { source, ...rest } = list;
      const state = this.store.state(list.id);
      const next = this.nextRun(list);
      const busy = this.current?.id === list.id && !this.current.cancelled;
      return {
        ...rest,
        source: viewOf(source),
        state: busy ? 'running' : this.queue.has(list.id) ? 'waiting' : 'idle',
        lastRunAt: state.lastRunAt,
        nextRunAt: next === null ? null : new Date(next).toISOString(),
        error: state.error,
        left: state.left,
        suggestions: this.pending(state).map(({ artistMbid: _, ...suggestion }) => suggestion),
        notFound: state.notFound,
        leftOut: Object.values(state.answers).filter((mbid) => mbid === null).length,
      };
    });
    return { lists, history: this.store.history().slice(0, 50), lastfm: !!this.parts.clients.lastfm(), rootFolders: this.parts.rootFolders() };
  }

  /** What a list would do, without doing it. Stops looking names up after a while, since each takes a second. */
  async preview(source: StoredSource, maxPerRun: number, id?: string): Promise<ListPreview> {
    const until = Date.now() + (this.options.previewMs ?? PREVIEW_MS);
    const entries = await this.sources.read(source, { interactive: true });
    const answers = id ? this.store.state(id).answers : {};
    const library = this.libraryIndex();
    const seen = new Set<string>();
    const items: ListPreviewItem[] = [];
    let first = 0;
    let late = false;
    for (const [i, entry] of entries.slice(0, PREVIEW_ITEMS).entries()) {
      const item = (state: ListPreviewItem['state'], match?: Match | null) =>
        items.push({
          kind: entry.kind,
          name: match?.name || entry.name || entry.mbid || entry.releaseMbid || '',
          artistName: match?.artistName ?? entry.artistName,
          state,
          first: state === 'new' && first++ < maxPerRun,
        });
      if (library.has(entry)) {
        item('in-library');
        continue;
      }
      const answer = answers[entryKey(entry)];
      if (answer === null) {
        item('excluded');
        continue;
      }
      let match = answer ? undefined : this.matcher.known(entry);
      if (match === undefined && !late) {
        const upcoming = entries.slice(i + 1, i + 200);
        const work = this.matcher.match(answered(entry, answer), upcoming, { interactive: true }).then((found) => ({ found }));
        const result = await within(Math.max(0, until - Date.now()), work);
        // What takes longer goes on by itself, and is remembered for the next time.
        if (!result) work.catch(() => undefined);
        late = !result || Date.now() >= until;
        match = result?.found;
      }
      if (match === undefined) item('unchecked');
      else if (!match) item('not-found');
      else if (!seen.has(match.mbid)) {
        seen.add(match.mbid);
        const standing = this.standing(match);
        item(standing === 'suggested' ? 'new' : standing, match);
      }
    }
    return { total: entries.length, items };
  }

  // Answers from people ----------------------------------------------------------

  /** Adds something a list suggested. False when it is no longer there. */
  async accept(id: string, mbid: string): Promise<boolean> {
    const list = this.store.get(id);
    const suggestion = list && this.store.state(id).suggestions.find((s) => s.mbid === mbid);
    if (!list || !suggestion) return false;
    await this.add(list, suggestion, { interactive: true });
    this.dropSuggestion(mbid);
    return true;
  }

  /** Keeps every list from bringing a suggestion up again. */
  refuse(id: string, mbid: string): boolean {
    const suggestion = this.store.state(id).suggestions.find((s) => s.mbid === mbid);
    if (!suggestion) return false;
    this.exclude(suggestion);
    return true;
  }

  exclude({ kind, mbid, name, artistName }: Pick<Match, 'kind' | 'mbid' | 'name' | 'artistName'>) {
    this.exclusions.add({ kind, mbid, name, artistName, reason: 'excluded' });
    this.dropSuggestion(mbid);
  }

  /** Lets lists add something again. */
  allow(mbid: string): boolean {
    this.saveAdded(this.added().filter((added) => added !== mbid));
    return this.exclusions.remove(mbid);
  }

  /** What an entry that was not found is, or null to leave it out. False when it is not there. */
  async answer(id: string, key: string, mbid: string | null): Promise<boolean> {
    const list = this.store.get(id);
    const entry = this.store.state(id).notFound.find((n) => n.key === key);
    if (!list || !entry) return false;
    if (mbid) {
      const match = await this.matcher.match({ kind: entry.kind, mbid, name: '', artistName: null }, [], { interactive: true });
      if (!match) throw new ListProblem(`MusicBrainz has no such ${entry.kind}`);
      if (this.standing(match) !== 'in-library') await this.add(list, match, { interactive: true });
    }
    const { answers, notFound } = this.store.state(id);
    this.store.change(id, { answers: { ...answers, [key]: mbid }, notFound: notFound.filter((n) => n.key !== key) });
    return true;
  }

  /** Asks again about entries people left out, from the next check on. */
  bringBack(id: string) {
    const { answers } = this.store.state(id);
    this.store.change(id, { answers: Object.fromEntries(Object.entries(answers).filter(([, mbid]) => mbid !== null)) });
  }

  /** New albums an update from MusicBrainz brought, for the history. */
  noteNewAlbums(albumIds: number[]) {
    const rows = albumIds.length
      ? this.db
          .select({ mbid: musicAlbums.mbid, name: musicAlbums.title, artistName: musicArtists.name })
          .from(musicAlbums)
          .innerJoin(musicArtists, eq(musicAlbums.artistId, musicArtists.id))
          .where(inArray(musicAlbums.id, albumIds.slice(0, 100)))
          .all()
      : [];
    this.store.record(rows.map((row) => ({ kind: 'album', ...row, list: null })));
  }

  /** Artists someone blocked in Discover. */
  blockedInDiscover(): Set<string> {
    return new Set(this.db.select({ key: blocklist.key }).from(blocklist).where(eq(blocklist.kind, 'artist')).all().map((row) => row.key));
  }

  // Checking a list ------------------------------------------------------------

  private async drain() {
    // Lets the caller finish first.
    await Promise.resolve();
    while (!this.stopped) {
      const [id] = this.queue;
      if (!id) break;
      this.queue.delete(id);
      const run = (this.current = { id, cancelled: false });
      try {
        await this.run(run);
      } catch (error) {
        if (!this.stopped && !run.cancelled) {
          this.log.warn({ err: error instanceof ListProblem ? error.message : error, list: id }, 'Could not check a list');
          this.store.change(id, { error: reasonOf(error) });
        }
      }
      this.current = null;
    }
    if (this.stopped) return;
    const failed = this.store.all().some((list) => list.enabled && this.store.state(list.id).error);
    recordJob(this.db, 'lists', failed ? 'Not every list could be checked. Settings, Lists says why.' : null);
  }

  private async run(run: { id: string; cancelled: boolean }) {
    const list = this.store.get(run.id);
    if (!list) return;
    const over = () => this.stopped || run.cancelled;
    // First, so that a restart halfway does not let it add a second helping.
    this.store.change(list.id, { lastRunAt: new Date().toISOString(), error: null });
    const entries = await this.sources.read(list.source);
    if (over()) return;

    const { answers, suggestions } = this.store.state(list.id);
    const room = list.mode === 'suggest' ? Math.min(list.maxPerRun, MAX_SUGGESTIONS - this.pending({ suggestions }).length) : list.maxPerRun;
    const library = this.libraryIndex();
    const notFound: ListState['notFound'] = [];
    const seen = new Set<string>();
    let [done, lookups, left] = [0, 0, 0];
    for (const [i, entry] of entries.entries()) {
      const key = entryKey(entry);
      const answer = answers[key];
      if (answer === null || library.has(entry)) continue;
      const asked = answered(entry, answer);
      let match = this.matcher.known(asked);
      if (match && this.standing(match) !== 'new') continue;
      if (done >= room || (match === undefined && lookups >= MAX_LOOKUPS)) {
        if (match !== null) left++;
        else notFound.push(missing(key, entry));
        continue;
      }
      if (match === undefined) {
        lookups++;
        match = await this.matcher.match(asked, entries.slice(i + 1, i + 200));
        if (over()) return;
      }
      if (!match) {
        notFound.push(missing(key, entry));
        continue;
      }
      if (seen.has(match.mbid) || this.standing(match) !== 'new') continue;
      seen.add(match.mbid);
      try {
        if (await this.offer(list, match)) done++;
      } catch (error) {
        if (!(error instanceof MusicBrainzNotFound)) throw error;
        notFound.push(missing(key, entry));
      }
      if (over()) return;
    }
    this.store.change(list.id, { left, notFound: notFound.slice(0, 200) });
    this.log.info({ list: list.id, entries: entries.length, added: done, left, notFound: notFound.length }, 'List checked');
  }

  /** Adds something, or suggests it. False when there turned out to be nothing to do. */
  private async offer(list: StoredList, match: Match): Promise<boolean> {
    const resumes = match.kind === 'album' && list.mode !== 'add' && match.artistMbid ? this.parts.catalog.albumsResumedBy(match.mbid, match.artistMbid) : [];
    if (list.mode !== 'suggest' && !resumes.length) return this.add(list, match);
    // Someone stopped looking for this artist's music, so going on with it is not for a list to decide.
    const others = `${resumes.length} other ${resumes.length === 1 ? 'album' : 'albums'}`;
    const note = resumes.length ? `You stopped monitoring ${match.artistName}. Adding this also looks for ${others} again.` : null;
    const { suggestions } = this.store.state(list.id);
    if (suggestions.length >= MAX_SUGGESTIONS) return false;
    this.store.change(list.id, { suggestions: [...suggestions, { ...match, note }] });
    return true;
  }

  private async add(list: StoredList, match: Match, { interactive = false } = {}): Promise<boolean> {
    const { catalog, library } = this.parts;
    const monitor = list.mode !== 'add';
    const { artist, isNew, added, wanted } =
      match.kind === 'artist'
        ? await catalog.addListedArtist(match.mbid, { monitor: monitor ? list.monitorAlbums : 'none', profileId: list.profileId, interactive })
        : await catalog.addListedAlbum(match.mbid, { monitor, profileId: list.profileId, interactive });
    if (match.kind === 'album') this.saveAdded([...new Set([...this.added(), match.mbid])]);
    if (!added) return false;
    this.store.record([{ kind: match.kind, mbid: match.mbid, name: match.name, artistName: match.artistName, list: list.name }]);
    if (isNew && list.rootFolderId !== null) {
      await this.parts.editor
        .useRootFolder(library.artist(artist.id) ?? artist, list.rootFolderId)
        // The first import then picks one.
        .catch((error: unknown) => this.log.warn({ err: error, list: list.id }, 'Could not use the music folder of a list'));
    }
    if (list.search && wanted.length) this.parts.searchInTurn(wanted);
    return true;
  }

  // Deciding -----------------------------------------------------------------------

  private standing(match: Match): Standing {
    const { library } = this.parts;
    const artistMbid = match.kind === 'artist' ? match.mbid : match.artistMbid;
    if (match.kind === 'artist') {
      if (library.byMbid(match.mbid)) return 'in-library';
      // "Various Artists" and such are no artists.
      if (STAND_INS.has(match.mbid)) return 'excluded';
    } else {
      const album = library.album(match.mbid);
      // One that a list added before and that is no longer monitored was turned off by someone.
      if (album && (album.monitored || album.files > 0 || this.added().includes(match.mbid))) return 'in-library';
    }
    const barred = this.exclusions.all().some(
      ({ kind, mbid, reason }) =>
        mbid === match.mbid ||
        // An artist that was removed, and then added again by somebody, is welcome.
        (kind === 'artist' && mbid === artistMbid && (reason === 'excluded' || !library.byMbid(mbid))),
    );
    if (barred || (artistMbid && this.blockedInDiscover().has(artistMbid))) return 'excluded';
    const suggested = this.store.all().some((list) => this.store.state(list.id).suggestions.some((s) => s.mbid === match.mbid));
    return suggested ? 'suggested' : 'new';
  }

  /** What is in the library by name, so that a name that is there costs no request. */
  private libraryIndex(): { has: (entry: Entry) => boolean } {
    const byName = new Map<string, string[]>();
    for (const { mbid, name } of this.parts.library.names()) byName.set(nameKey(name), [...(byName.get(nameKey(name)) ?? []), mbid]);
    const albums = new Map<string, Set<string>>();
    const albumsOf = (mbid: string) => {
      let titles = albums.get(mbid);
      if (!titles) {
        const artist = this.parts.library.byMbid(mbid);
        const there = artist ? this.parts.library.albums(artist.id).filter((a) => a.monitored || a.files > 0) : [];
        albums.set(mbid, (titles = new Set(there.map((a) => nameKey(a.title)))));
      }
      return titles;
    };
    return {
      has: (entry) => {
        if (entry.mbid || !entry.name) return false;
        const named = byName.get(nameKey(entry.kind === 'artist' ? entry.name : (entry.artistName ?? ''))) ?? [];
        if (named.length !== 1) return false;
        return entry.kind === 'artist' || albumsOf(named[0]!).has(nameKey(entry.name));
      },
    };
  }

  /** Suggestions that still are one: not added or excluded in another way since. */
  private pending({ suggestions }: Pick<ListState, 'suggestions'>): ListState['suggestions'] {
    return suggestions.filter((s) => this.standing(s) === 'suggested');
  }

  private dropSuggestion(mbid: string) {
    for (const { id } of this.store.all()) {
      const { suggestions } = this.store.state(id);
      const left = suggestions.filter((s) => s.mbid !== mbid);
      if (left.length < suggestions.length) this.store.change(id, { suggestions: left });
    }
  }

  private nextRun(list: StoredList): number | null {
    if (!list.enabled) return null;
    const { lastRunAt, error } = this.store.state(list.id);
    return lastRunAt ? Date.parse(lastRunAt) + (error ? RETRY_MS : EVERY_MS[list.every]) : 0;
  }

  /** Albums lists have added, so that one somebody turns off again stays off. */
  private added(): string[] {
    return this.settings.get(ADDED, addedSchema) ?? [];
  }

  private saveAdded(mbids: string[]) {
    this.settings.set(ADDED, mbids, { encrypted: false });
  }
}

const missing = (key: string, entry: Entry): ListState['notFound'][number] => ({
  key,
  kind: entry.kind,
  name: entry.name || entry.mbid || entry.releaseMbid || '',
  artistName: entry.artistName,
});

/** The entry with the match a person chose for it. */
const answered = (entry: Entry, mbid: string | null | undefined): Entry => (mbid ? { kind: entry.kind, mbid, name: '', artistName: null } : entry);

function viewOf(source: StoredSource): ListSourceView {
  return source.kind === 'address' ? { kind: 'address', host: new URL(source.url).host, items: source.items } : source;
}

/** Whether an error's message was written for people, and holds no address. */
export const isReadable = (error: unknown): error is Error =>
  error instanceof ListProblem || error instanceof MusicBrainzError || error instanceof ListenBrainzError || error instanceof LastfmError;

const reasonOf = (error: unknown) => (isReadable(error) ? error.message : SEE_LOG);
