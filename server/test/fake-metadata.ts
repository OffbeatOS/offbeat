import { eq } from 'drizzle-orm';
import type { Db } from '../src/db/index.js';
import { musicAlbums, musicArtists, musicTracks } from '../src/db/schema.js';
import { MusicBrainzError, MusicBrainzNotFound } from '../src/integrations/musicbrainz/client.js';
import type { Metadata, MusicAlbum, MusicArtist, MusicTrack } from '../src/music/contracts.js';

export interface FakeTrack {
  title: string;
  seconds?: number;
  disc?: number;
  recording?: string;
}
export interface FakeAlbum {
  mbid: string;
  title: string;
  artist: { mbid: string; name: string };
  date?: string;
  /** The first is the usual one. */
  releases: { mbid: string; tracks: FakeTrack[] }[];
}

/** Stands in for MusicBrainz and the rows it makes, without any network. */
export class FakeMetadata implements Metadata {
  onNewAlbums = null;
  down = false;
  calls: string[] = [];
  /** What `identify` answers, by "artist/album". */
  guesses = new Map<string, { releaseGroupMbid: string; score: number }[]>();

  constructor(
    private readonly db: Db,
    private readonly albums: FakeAlbum[],
  ) {}

  start() {}
  stop() {}

  async ensureArtist(mbid: string): Promise<MusicArtist> {
    const there = this.db.select().from(musicArtists).where(eq(musicArtists.mbid, mbid)).get();
    if (there) return there;
    const name = this.albums.find((a) => a.artist.mbid === mbid)!.artist.name;
    return this.db.insert(musicArtists).values({ mbid, name, sortName: name, monitored: false }).returning().get();
  }

  async ensureAlbum(mbid: string): Promise<{ album: MusicAlbum; tracks: MusicTrack[] }> {
    this.calls.push(`album ${mbid}`);
    if (this.down) throw new MusicBrainzError('MusicBrainz is busy. Try again shortly.');
    const known = this.albums.find((a) => a.mbid === mbid);
    if (!known) throw new MusicBrainzNotFound('MusicBrainz has no record of that');
    const artist = await this.ensureArtist(known.artist.mbid);
    let album = this.db.select().from(musicAlbums).where(eq(musicAlbums.mbid, mbid)).get();
    if (!album) {
      album = this.db
        .insert(musicAlbums)
        .values({ artistId: artist.id, mbid, title: known.title, releaseDate: known.date ?? null, monitored: false })
        .returning()
        .get();
      await this.useRelease(album.id, known.releases[0]!.mbid);
      this.calls.pop();
    }
    return { album: this.db.select().from(musicAlbums).where(eq(musicAlbums.id, album.id)).get()!, tracks: this.tracks(album.id) };
  }

  async useRelease(albumId: number, releaseMbid: string): Promise<MusicTrack[]> {
    this.calls.push(`release ${releaseMbid}`);
    const album = this.db.select().from(musicAlbums).where(eq(musicAlbums.id, albumId)).get()!;
    const release = this.albums.find((a) => a.mbid === album.mbid)!.releases.find((r) => r.mbid === releaseMbid);
    if (!release) throw new MusicBrainzNotFound('MusicBrainz has no record of that');
    const linked = new Map(this.tracks(albumId).map((t) => [t.title, t.fileId]));
    this.db.delete(musicTracks).where(eq(musicTracks.albumId, albumId)).run();
    const positions = new Map<number, number>();
    for (const { title, seconds, disc = 1, recording } of release.tracks) {
      const position = (positions.get(disc) ?? 0) + 1;
      positions.set(disc, position);
      const row = { albumId, title, medium: disc, position, number: String(position), recordingMbid: recording ?? null };
      this.db.insert(musicTracks).values({ ...row, durationMs: (seconds ?? 3) * 1000, fileId: linked.get(title) ?? null }).run();
    }
    this.db.update(musicAlbums).set({ releaseMbid }).where(eq(musicAlbums.id, albumId)).run();
    return this.tracks(albumId);
  }

  async identify({ artist, album }: { artist: string; album: string }): Promise<{ releaseGroupMbid: string; score: number }[]> {
    this.calls.push(`identify ${artist}/${album}`);
    if (this.down) throw new MusicBrainzError('MusicBrainz is busy. Try again shortly.');
    return (
      this.guesses.get(`${artist}/${album}`) ??
      this.albums.filter((a) => a.title === album && a.artist.name === artist).map((a) => ({ releaseGroupMbid: a.mbid, score: 100 }))
    );
  }

  private tracks(albumId: number): MusicTrack[] {
    return this.db.select().from(musicTracks).where(eq(musicTracks.albumId, albumId)).orderBy(musicTracks.medium, musicTracks.position).all();
  }
}

const mbid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

export const NOFX = { mbid: mbid(1), name: 'NOFX' };
/** Three tracks, and a deluxe edition with two more. */
export const DRUBLIC: FakeAlbum = {
  mbid: mbid(10),
  title: 'Punk in Drublic',
  artist: NOFX,
  date: '1994-07-19',
  releases: [
    {
      mbid: mbid(100),
      tracks: [
        { title: 'Linoleum', recording: mbid(1001) },
        { title: 'Leave It Alone', recording: mbid(1002) },
        { title: 'Dig', recording: mbid(1003) },
      ],
    },
    {
      mbid: mbid(101),
      tracks: [
        { title: 'Linoleum', recording: mbid(1001) },
        { title: 'Leave It Alone', recording: mbid(1002) },
        { title: 'Dig', recording: mbid(1003) },
        { title: 'The Cause', recording: mbid(1004) },
        { title: 'Don\u2019t Call Me White', recording: mbid(1005) },
      ],
    },
  ],
};
/** Two discs. */
export const WALL: FakeAlbum = {
  mbid: mbid(20),
  title: 'The Wall',
  artist: { mbid: mbid(2), name: 'Pink Floyd' },
  date: '1979',
  releases: [
    {
      mbid: mbid(200),
      tracks: [
        { title: 'In the Flesh?', disc: 1 },
        { title: 'The Thin Ice', disc: 1 },
        { title: 'Hey You', disc: 2 },
        { title: 'Is There Anybody Out There?', disc: 2 },
      ],
    },
  ],
};
