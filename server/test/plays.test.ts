import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { SecretBox } from '../src/crypto/secret-box.js';
import { type Db, openDatabase } from '../src/db/index.js';
import { musicAlbums, musicArtists, musicFiles, musicTracks, plays, users } from '../src/db/schema.js';
import { ListenBrainzClient, ListenBrainzTokenRejected } from '../src/integrations/listenbrainz/client.js';
import { ImageUrls } from '../src/library/image-urls.js';
import { PlayNotFound, Plays } from '../src/listening/plays.js';
import { SettingsStore } from '../src/settings/store.js';
import { type FakeListening, startFakeListening } from './fake-listening.js';

const silentLog = { debug() {}, info() {}, warn() {} } as unknown as FastifyBaseLogger;
const TOKEN = '11111111-2222-4333-8444-555555555555';
const NOFX = 'dcaa4f81-bfb7-44eb-8594-4e74f004b6e4';
const DRUBLIC = 'e45567d0-0c20-3936-a49f-1b42901f89fd';

const fakes: FakeListening[] = [];
afterEach(async () => {
  await Promise.all(fakes.splice(0).map((f) => f.close()));
});

/** Punk in Drublic in the library: two tracks with files (198 and 199), and a file that matched nothing (200). */
function fillLibrary(db: Db) {
  const root = path.resolve('/music');
  const file = (id: number, name: string) => ({ id, path: path.join(root, 'NOFX', name), size: 1, modifiedAt: 1, quality: 'lossless', codec: 'FLAC' });
  db.insert(musicArtists).values({ id: 1, mbid: NOFX, name: 'NOFX', sortName: 'NOFX', monitored: false }).run();
  db.insert(musicAlbums).values({ id: 38, artistId: 1, mbid: DRUBLIC, title: 'Punk in Drublic', monitored: false }).run();
  db.insert(musicFiles)
    .values([
      { ...file(198, '01.flac'), albumId: 38, artistId: 1 },
      { ...file(199, '02.flac'), albumId: 38, artistId: 1 },
      { ...file(200, 'demo.mp3'), codec: 'MPEG 1 Layer 3', tags: JSON.stringify({ title: 'Demo', artist: 'Someone', durationMs: 60_000 }) },
      file(201, 'mystery.flac'),
    ])
    .run();
  db.insert(musicTracks)
    .values([
      { albumId: 38, title: 'Linoleum', position: 1, number: '1', durationMs: 130_000, fileId: 198, recordingMbid: 'rec-linoleum' },
      { albumId: 38, title: 'Leave It Alone', position: 2, number: '2', durationMs: 124_000, fileId: 199, recordingMbid: 'rec-leave' },
    ])
    .run();
}

async function setup() {
  const fake = await startFakeListening();
  fakes.push(fake);
  const db = openDatabase(':memory:');
  const userId = db.insert(users).values({ username: 'sam', passwordHash: 'x' }).returning().get().id;
  fillLibrary(db);
  const settings = new SettingsStore(db, new SecretBox(randomBytes(32)));
  const listenbrainz = new ListenBrainzClient({ url: fake.listenbrainzUrl });
  const service = new Plays(db, settings, new ImageUrls(randomBytes(32)), listenbrainz, silentLog, { submitEveryMs: null });
  return { fake, db, userId, settings, service };
}

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);

describe('recording plays', () => {
  it('takes the details from the library, not the request, and lists what was played, newest first', async () => {
    const { service, userId } = await setup();
    service.record(userId, 198, minutesAgo(5));
    service.record(userId, 199, minutesAgo(3));
    const recent = service.recent(userId);
    expect(recent.map((p) => [p.title, p.artistName, p.albumTitle])).toEqual([
      ['Leave It Alone', 'NOFX', 'Punk in Drublic'],
      ['Linoleum', 'NOFX', 'Punk in Drublic'],
    ]);
    expect(recent[0]).toMatchObject({ trackFileId: 199, mimeType: 'audio/flac', durationMs: 124_000, albumMbid: DRUBLIC, artistMbid: NOFX });
    expect(recent[0]!.coverUrl).toContain(DRUBLIC);
  });

  it('counts the same play once, however often it is reported', async () => {
    const { service, userId } = await setup();
    const at = minutesAgo(2);
    service.record(userId, 198, at);
    service.record(userId, 198, new Date(at.getTime() + 10_000));
    expect(service.recent(userId)).toHaveLength(1);
    // Played again later: a second play.
    service.record(userId, 198, new Date(at.getTime() + 131_000));
    expect(service.recent(userId)).toHaveLength(2);
  });

  it('refuses plays from the future or long ago, and files the library does not have', async () => {
    const { service, userId } = await setup();
    expect(() => service.record(userId, 198, new Date(Date.now() + 10 * 60_000))).toThrow(RangeError);
    expect(() => service.record(userId, 198, minutesAgo(8 * 24 * 60))).toThrow(RangeError);
    expect(() => service.record(userId, 500, minutesAgo(1))).toThrow(PlayNotFound);
  });

  it('uses the tags of a file that matched no album, and refuses one nothing is known about', async () => {
    const { service, userId } = await setup();
    service.record(userId, 200, minutesAgo(1));
    expect(service.recent(userId)[0]).toMatchObject({ trackFileId: 200, title: 'Demo', artistName: 'Someone', albumTitle: 'Unknown album', albumMbid: null, coverUrl: null, mimeType: 'audio/mpeg' });
    expect(() => service.record(userId, 201, minutesAgo(1))).toThrow(PlayNotFound);
  });

  it('counts plays per artist for Discover, leaving out ones ListenBrainz already has when asked', async () => {
    const { service, userId, db } = await setup();
    service.record(userId, 198, minutesAgo(10));
    service.record(userId, 199, minutesAgo(5));
    expect(service.listened(userId, { skipSubmitted: false })).toEqual([{ mbid: NOFX, name: 'NOFX', plays: 2 }]);
    db.update(plays).set({ listenbrainzAt: new Date() }).run();
    expect(service.listened(userId, { skipSubmitted: true })).toEqual([]);
    expect(service.listened(userId, { skipSubmitted: false })).toEqual([{ mbid: NOFX, name: 'NOFX', plays: 2 }]);
  });
});

describe('submitting to ListenBrainz', () => {
  it('checks the token, then submits plays from then on with their MusicBrainz ids', async () => {
    const { service, userId, fake } = await setup();
    service.record(userId, 198, minutesAgo(30)); // before connecting: never submitted
    await expect(service.connect(userId, '99999999-2222-4333-8444-555555555555')).rejects.toThrow(ListenBrainzTokenRejected);
    expect(service.submitView(userId)).toBeNull();

    expect(await service.connect(userId, TOKEN)).toBe('sam_lb');
    const playedAt = minutesAgo(2);
    service.record(userId, 199, playedAt);
    await service.submit(userId);

    expect(fake.submitted).toHaveLength(1);
    expect(fake.submitted[0]!.token).toBe(TOKEN);
    expect(fake.submitted[0]!.body).toEqual({
      listen_type: 'single',
      payload: [
        {
          listened_at: Math.floor(playedAt.getTime() / 1000),
          track_metadata: {
            artist_name: 'NOFX',
            track_name: 'Leave It Alone',
            release_name: 'Punk in Drublic',
            additional_info: expect.objectContaining({
              recording_mbid: 'rec-leave',
              release_group_mbid: DRUBLIC,
              artist_mbids: [NOFX],
              duration_ms: 124_000,
              media_player: 'Offbeat',
              submission_client: 'Offbeat',
            }),
          },
        },
      ],
    });
    expect(service.submitView(userId)).toMatchObject({ userName: 'sam_lb', pending: 0, error: null, lastSubmittedAt: expect.any(String) });
  });

  it('keeps plays while ListenBrainz is down, and sends them together once it is back', async () => {
    const { service, userId, fake } = await setup();
    await service.connect(userId, TOKEN);
    fake.submitStatus.code = 503;
    service.record(userId, 198, minutesAgo(4));
    service.record(userId, 199, minutesAgo(2));
    await service.submit(userId);
    expect(service.submitView(userId)).toMatchObject({ pending: 2, error: expect.stringContaining('503') });

    fake.submitStatus.code = 200;
    await service.submitAll();
    expect(fake.submitted.at(-1)!.body.listen_type).toBe('import');
    expect(fake.submitted.at(-1)!.body.payload.map((p) => p.track_metadata.track_name)).toEqual(['Linoleum', 'Leave It Alone']);
    expect(service.submitView(userId)).toMatchObject({ pending: 0, error: null });
  });

  it('stops when ListenBrainz no longer takes the token, until it is added again', async () => {
    const { service, userId, fake } = await setup();
    await service.connect(userId, TOKEN);
    fake.listenbrainzTokens.clear(); // reset on ListenBrainz
    service.record(userId, 198, minutesAgo(1));
    await service.submit(userId);
    expect(service.submitView(userId)?.error).toContain('no longer accepts the token');
    const tries = fake.requests.filter((r) => r.includes('submit-listens')).length;
    await service.submitAll();
    expect(fake.requests.filter((r) => r.includes('submit-listens')).length).toBe(tries);

    service.disconnect(userId);
    expect(service.submitView(userId)).toBeNull();
  });
});
