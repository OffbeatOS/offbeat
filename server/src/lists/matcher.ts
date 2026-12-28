import { normalize } from '../catalog/releases.js';
import { normalizeName } from '../discovery/engine.js';
import type { SourceCache } from '../discovery/source-cache.js';
import type { ListenBrainzClient } from '../integrations/listenbrainz/client.js';
import { type MbReleaseGroup, type MusicBrainzClient, MusicBrainzNotFound } from '../integrations/musicbrainz/client.js';
import { SURE_SCORE } from '../music/identify.js';
import type { MusicMetadata } from '../music/metadata.js';
import type { Entry } from './sources.js';
import type { Match } from './stored.js';

/** How long an answer is kept, also that there is none. */
const KEEP_MS = 14 * 24 * 60 * 60 * 1000;
/** Of several artists with one name, one is meant for sure when it has this many times the listeners of the next. */
const FAR_AHEAD = 20;
const ENOUGH_LISTENERS = 200;

/** Names reduced to letters and digits, or as they are when they have none ("!!!"). */
export const nameKey = (name: string) => normalize(normalizeName(name)) || name.trim().toLowerCase();

/** What an entry is called in the settings and the cache. */
export function entryKey(entry: Entry): string {
  if (entry.mbid) return `${entry.kind}:${entry.mbid}`;
  if (entry.releaseMbid && !entry.name) return `release:${entry.releaseMbid}`;
  return entry.kind === 'artist' ? `artist:${nameKey(entry.name)}` : `album:${nameKey(entry.artistName ?? '')}:${nameKey(entry.name)}`;
}

/**
 * Finds what is on a list on MusicBrainz, and only says so when it is sure:
 * a wrong artist in the library is worse than one a person has to point out.
 */
export class Matcher {
  constructor(
    private readonly musicbrainz: MusicBrainzClient,
    private readonly listenbrainz: Pick<ListenBrainzClient, 'popularity'>,
    private readonly metadata: Pick<MusicMetadata, 'identify'>,
    private readonly cache: SourceCache,
  ) {}

  /** The answer, when it takes no request: undefined when it would. */
  known(entry: Entry): Match | null | undefined {
    const { kind, mbid, name, artistName, artistMbid } = entry;
    if (mbid && name && kind === 'artist') return { kind, mbid, name, artistName: null, artistMbid: null };
    if (mbid && name && artistName && artistMbid) return { kind, mbid, name, artistName, artistMbid };
    return this.cache.peek<Match | null>(this.key(entry), KEEP_MS);
  }

  /** Null when it is not found, or not for certain. `next` are entries that can be looked up in the same request. */
  async match(entry: Entry, next: Entry[] = [], { interactive = false } = {}): Promise<Match | null> {
    const known = this.known(entry);
    if (known !== undefined) return known;
    const musicbrainz = interactive ? this.musicbrainz : this.musicbrainz.background;
    let found: Match | null | undefined = entry.mbid ? await this.byId(entry, entry.mbid, next, musicbrainz) : null;
    if (!found && entry.releaseMbid) found = await this.byRelease(entry.releaseMbid, next, musicbrainz);
    if (!found && !entry.mbid && entry.name) found = entry.kind === 'artist' ? await this.artistNamed(entry, musicbrainz) : await this.albumNamed(entry, musicbrainz);
    if (found === undefined) return null;
    this.cache.put(this.key(entry), found);
    return found;
  }

  private key(entry: Entry): string {
    // A hint can settle which of several artists is meant.
    return `list:${entryKey(entry)}${entry.hint ? `:${entry.hint}` : ''}${entry.releaseMbid && entry.name ? `:${entry.releaseMbid}` : ''}`;
  }

  private async byId(entry: Entry, mbid: string, next: Entry[], musicbrainz: MusicBrainzClient): Promise<Match | null> {
    const others = next.filter((e) => e.kind === entry.kind && e.mbid && this.known(e) === undefined).map((e) => e.mbid!);
    const ids = [mbid, ...others].slice(0, 40);
    const matches = entry.kind === 'artist' ? (await musicbrainz.artistsById(ids)).map(artistMatch) : (await musicbrainz.releaseGroupsById(ids)).flatMap((g) => albumMatch(g) ?? []);
    for (const match of matches) this.cache.put(`list:${match.kind}:${match.mbid}`, match);
    const found = matches.find((match) => match.mbid === mbid);
    if (found) return found;
    try {
      // Merged into another one: only this kind of request still knows the old id.
      return entry.kind === 'artist' ? artistMatch(await musicbrainz.artist(mbid)) : albumMatch(await musicbrainz.releaseGroup(mbid));
    } catch (error) {
      if (error instanceof MusicBrainzNotFound) return null;
      throw error;
    }
  }

  private async byRelease(releaseMbid: string, next: Entry[], musicbrainz: MusicBrainzClient): Promise<Match | null> {
    const others = next.filter((e) => e.releaseMbid && !e.mbid && this.known(e) === undefined);
    const groups = await musicbrainz.releaseGroupsOfReleases([releaseMbid, ...others.map((e) => e.releaseMbid!)].slice(0, 40));
    for (const other of others) {
      const group = groups.get(other.releaseMbid!);
      const match = group && albumMatch(group);
      if (match) this.cache.put(this.key(other), match);
    }
    const group = groups.get(releaseMbid);
    return group ? albumMatch(group) : null;
  }

  /** Undefined when it cannot be told right now which of several is meant. */
  private async artistNamed(entry: Entry, musicbrainz: MusicBrainzClient): Promise<Match | null | undefined> {
    const wanted = nameKey(entry.name);
    const named = (await musicbrainz.searchArtists(entry.name)).filter((a) => nameKey(a.name) === wanted);
    if (named.length < 2) return named[0] ? artistMatch(named[0]) : null;
    const listeners = await this.listenbrainz.popularity(named.map((a) => a.mbid)).catch(() => null);
    if (!listeners) return undefined;
    const count = (mbid: string) => listeners.get(mbid) ?? 0;
    const [first, second] = named.sort((a, b) => count(b.mbid) - count(a.mbid));
    const farAhead = count(first!.mbid) >= ENOUGH_LISTENERS && count(first!.mbid) >= FAR_AHEAD * count(second!.mbid);
    const agreed = entry.hint === first!.mbid && count(first!.mbid) > count(second!.mbid);
    return farAhead || agreed ? artistMatch(first!) : null;
  }

  private async albumNamed(entry: Entry, musicbrainz: MusicBrainzClient): Promise<Match | null> {
    if (!entry.artistName) return null;
    const [best] = await this.metadata.identify({ artist: entry.artistName, album: entry.name });
    if (!best || best.score < SURE_SCORE) return null;
    const [group] = await musicbrainz.releaseGroupsById([best.releaseGroupMbid]);
    return group ? albumMatch(group) : null;
  }
}

const artistMatch = (artist: { mbid: string; name: string }): Match => ({ kind: 'artist', mbid: artist.mbid, name: artist.name, artistName: null, artistMbid: null });

function albumMatch(group: MbReleaseGroup): Match | null {
  const artist = group['artist-credit']?.[0]?.artist;
  return artist ? { kind: 'album', mbid: group.id, name: group.title, artistName: artist.name, artistMbid: artist.id } : null;
}
