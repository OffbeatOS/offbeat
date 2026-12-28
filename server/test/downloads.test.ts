import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { downloads, musicAlbums, musicHistory, releaseBlocklist } from '../src/db/schema.js';
import { saveClients, loadClients } from '../src/downloads/clients.js';
import { MusicBrainzError, MusicBrainzNotFound } from '../src/integrations/musicbrainz/client.js';
import { GEOGADDI, acquisitionApp } from './acquisition-setup.js';
import { seedAlbum } from './fake-music.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((run) => run()));
});
const setup = (options: Parameters<typeof acquisitionApp>[1] = {}) => acquisitionApp(cleanup, options);

const message = (res: { json: <T>() => T }) => res.json<{ message: string }>().message;

describe('downloading a release', () => {
  it('fetches the NZB through Prowlarr, sends it to SABnzbd, and follows it to the end', async () => {
    const { db, start, poll, sab, prowlarr, fake } = await setup();
    expect((await start()).statusCode).toBe(202);
    expect(prowlarr.state.downloads).toEqual(['Boards of Canada - Geogaddi (2002) FLAC']);
    const job = sab.state.jobs[0]!;
    expect(job).toMatchObject({ name: 'Boards of Canada - Geogaddi (2002) FLAC', category: 'music' });
    expect(job.nzb).toContain('<nzb');

    // SABnzbd says Downloading for everything in a running queue; at zero it is still waiting.
    expect((await poll()).inProgress[0]).toMatchObject({ state: 'queued', albumMbid: GEOGADDI, source: 'requested by sam' });
    Object.assign(job, { mbleft: 100, timeleft: '0:03:10' });
    expect((await poll()).inProgress[0]).toMatchObject({ state: 'downloading', progress: 0.75, detail: '75%, about 3 min left' });
    Object.assign(job, { finished: true, status: 'Extracting' });
    expect((await poll()).inProgress[0]).toMatchObject({ state: 'processing', canCancel: false });
    Object.assign(job, { status: 'Completed', storage: tmpdir() });
    const done = await poll();
    expect(done.inProgress).toEqual([]);
    expect(done.completed).toMatchObject([{ albumTitle: 'Geogaddi', source: 'requested by sam' }]);
    // The album was not in the library; importing added it.
    expect(fake.imports).toEqual([{ path: tmpdir(), title: 'Boards of Canada - Geogaddi (2002) FLAC', albumMbid: GEOGADDI, quality: 'lossless', force: false, pathMap: null }]);
    expect(db.select().from(musicAlbums).get()).toMatchObject({ mbid: GEOGADDI, monitored: false });
    expect(db.select().from(downloads).get()).toMatchObject({ status: 'imported', path: tmpdir() });
    expect(db.select().from(musicHistory).all().map((h) => h.event)).toEqual(['grabbed', 'imported']);
    await poll();
    expect(fake.imports).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 50));
    expect(sab.state.jobs).toEqual([]); // cleared from SABnzbd's history
  });

  it('needs a download client, a recent search, and a Usenet release', async () => {
    const { call, find, download, start } = await setup();
    expect((await download('A'.repeat(22))).statusCode).toBe(409);
    const { releases, canDownload } = await find();
    expect(canDownload).toBe(true);
    expect((await download(releases.find((r) => r.protocol === 'torrent')!.id)).statusCode).toBe(422);
    await call('DELETE', '/settings/download-clients/sabnzbd');
    expect((await find()).canDownload).toBe(false);
    expect(message(await start())).toContain('Connect a download client');
  });

  it('starts one download per album, even when asked twice at once', async () => {
    const { find, download, sab } = await setup();
    const id = (await find()).releases.find((r) => r.protocol === 'usenet')!.id;
    const answers = await Promise.all([download(id), download(id)]);
    expect(answers.map((r) => r.statusCode).sort()).toEqual([202, 409]);
    expect((await download(id)).statusCode).toBe(409);
    expect(sab.state.jobs).toHaveLength(1);
  });

  it("passes on the indexer's reason, without an address or key, and records nothing", async () => {
    const { db, start, prowlarr, sab } = await setup();
    prowlarr.state.nzb = '<?xml version="1.0"?><error code="429" description="Daily limit reached"/>';
    const limited = await start();
    expect(limited.statusCode).toBe(422);
    expect(message(limited)).toBe('The indexer refused this download: Daily limit reached');
    prowlarr.state.nzb = '<html>Sign in</html>';
    const page = await start();
    expect(message(page)).toContain('did not send an NZB file');
    expect(page.body).not.toMatch(/apikey|http/i);
    sab.state.refuse = true;
    prowlarr.state.nzb = '<nzb></nzb>';
    expect(message(await start())).toContain('did not take this download');
    expect(db.select().from(downloads).all()).toEqual([]);
  });

  it('shows a failure until it is dismissed or another release is tried', async () => {
    const { call, start, poll, sab } = await setup();
    const fail = () => Object.assign(sab.state.jobs.at(-1)!, { finished: true, status: 'Failed', fail_message: 'Aborted, cannot be completed' });
    await start();
    fail();
    const [failed] = (await poll()).attention;
    expect(failed).toMatchObject({ state: 'failed', canRetry: true, canImport: false });
    expect(failed!.reason).toBe(
      "SABnzbd could not finish this download: Aborted, cannot be completed. Retry to look for another release, or choose one on the album's page.",
    );
    await start();
    expect((await poll()).attention).toEqual([]);
    fail();
    const again = (await poll()).attention[0]!;
    expect((await call('DELETE', `/activity/${again.id}`)).statusCode).toBe(202);
    expect((await poll()).attention).toEqual([]);
  });

  it('cancels in SABnzbd, and stops following a job someone removed there', async () => {
    const { call, start, poll, sab } = await setup();
    await start();
    const { id } = (await poll()).inProgress[0]!;
    expect((await call('DELETE', `/activity/${id}`)).statusCode).toBe(202);
    expect(sab.state.jobs).toEqual([]);
    expect((await call('DELETE', `/activity/${id}`)).statusCode).toBe(404);

    await start();
    await poll();
    sab.state.jobs = [];
    expect((await poll()).inProgress).toHaveLength(1); // once can be a job between the queue and the history
    await poll();
    expect((await poll()).inProgress).toEqual([]);
  });

  it('says so when SABnzbd is down, and picks up again after', async () => {
    const { start, poll, sab } = await setup();
    await start();
    sab.state.down = true;
    for (let i = 0; i < 4; i++) await poll();
    const down = await poll();
    expect(down.error).toContain('SABnzbd returned an error');
    expect(down.inProgress).toHaveLength(1);
    sab.state.down = false;
    expect((await poll()).error).toBeNull();
  });
});

describe('importing', () => {
  const MISSING = path.join(tmpdir(), `offbeat-not-there-${randomBytes(6).toString('hex')}`);

  it('shows why an import was blocked, and imports it anyway when an admin says so', async () => {
    const { db, call, start, finish, poll, fake } = await setup();
    fake.results = [{ status: 'blocked', reasons: ['Two tracks are missing', 'One file has no tags.'] }, { status: 'imported', files: 9, upgraded: true }];
    await start();
    finish();
    const blocked = (await poll()).attention[0]!;
    expect(blocked).toMatchObject({ state: 'import-blocked', canImport: true, canRetry: true, canCancel: true, messages: ['Two tracks are missing', 'One file has no tags.'] });
    await poll();
    expect(fake.imports).toHaveLength(1); // waits for a person
    expect((await call('POST', `/activity/${blocked.id}/import`)).statusCode).toBe(202);
    const after = await poll();
    expect(fake.imports[1]).toMatchObject({ force: true });
    expect(after.attention).toEqual([]);
    expect(after.completed).toHaveLength(1);
    expect(db.select().from(musicHistory).all().map((h) => h.event)).toEqual(['grabbed', 'upgraded']);
    expect((await call('POST', `/activity/${blocked.id}/import`)).statusCode).toBe(404);
  });

  it('retry gives up on a blocked download: blocklisted, and another release is looked for', async () => {
    const { db, call, start, finish, poll, fake } = await setup();
    fake.results = [{ status: 'blocked', reasons: ['Two tracks are missing'] }];
    await start();
    finish();
    const blocked = (await poll()).attention[0]!;
    expect(blocked.reason).toBe('Two tracks are missing.');
    expect((await call('POST', `/activity/${blocked.id}/retry`)).statusCode).toBe(202);
    const after = await poll();
    expect(db.select().from(releaseBlocklist).all()).toMatchObject([{ albumMbid: GEOGADDI, reason: 'It could not be imported' }]);
    // The only release there was, so it stays listed.
    expect(after.attention).toMatchObject([{ id: blocked.id, state: 'failed' }]);
    expect(after.attention[0]!.reason).toContain('This download could not be imported: Two tracks are missing.');
    expect((await call('DELETE', `/activity/${blocked.id}`)).statusCode).toBe(202);
    expect((await poll()).attention).toEqual([]);
  });

  it('waits for the files to appear, then lets the file store say what is wrong', async () => {
    const { app, start, finish, poll, fake } = await setup({ importer: { retryMs: 0, appearMs: 300 } });
    await start();
    finish({ storage: MISSING });
    expect((await poll()).inProgress).toMatchObject([{ state: 'importing', detail: 'Waiting for the files to appear', canCancel: false }]);
    expect(fake.imports).toEqual([]);
    fake.results = [{ status: 'blocked', reasons: ['The folder is not there'] }];
    await new Promise((r) => setTimeout(r, 350));
    expect((await poll()).attention).toMatchObject([{ state: 'import-blocked', reason: 'The folder is not there.' }]);
    expect(app.downloads.waitingFor.size).toBe(0);
  });

  it('looks for the files where Offbeat sees them, and hands on the path SABnzbd gave', async () => {
    const { app, start, finish, poll, fake } = await setup();
    const pathMap = { remote: '/downloads', local: path.dirname(tmpdir()) };
    saveClients(app.settings, loadClients(app.settings).map((client) => ({ ...client, pathMap })));
    const storage = `/downloads/${path.basename(tmpdir())}`;
    await start();
    finish({ storage });
    await poll();
    expect(fake.imports).toMatchObject([{ path: storage, pathMap }]);
  });

  it('picks up after a restart, and leaves it to the file store to say whether a vanished download was imported', async () => {
    const { app, db, poll, fake } = await setup({ importer: { retryMs: 0, appearMs: 50 } });
    const row = { albumMbid: GEOGADDI, albumTitle: 'Geogaddi', artistMbid: 'x', artistName: 'Boards of Canada', releaseTitle: 'X', indexer: 'A', quality: 'lossless', status: 'completed', finishedAt: new Date(Date.now() - 60_000) } as const;
    db.insert(downloads).values({ ...row, jobId: 'a', path: tmpdir() }).run();
    await poll();
    expect(fake.imports).toHaveLength(1);

    // Its folder is gone. New files on the album are no proof they came from it, so the file store
    // is asked: it remembers what it finished.
    seedAlbum(db, GEOGADDI_OTHER, { tracks: 1, files: 1 });
    db.insert(downloads).values({ ...row, jobId: 'b', albumMbid: GEOGADDI_OTHER, path: MISSING }).run();
    await poll();
    expect(db.select().from(downloads).all().map((d) => d.status)).toEqual(['imported', 'completed']);
    await new Promise((resolve) => setTimeout(resolve, 60));
    await poll();
    expect(fake.imports).toHaveLength(2);
    expect(db.select().from(downloads).all().map((d) => d.status)).toEqual(['imported', 'imported']);
    await Promise.all([app.importer.run(), app.importer.run()]);
    expect(fake.imports).toHaveLength(2);
  });

  it('tries again after an error, and stops after a few', async () => {
    const { start, finish, poll, fake } = await setup();
    fake.results = [new Error('disk'), new Error('disk')];
    await start();
    finish();
    expect((await poll()).inProgress).toMatchObject([{ state: 'importing', detail: 'Trying to import again soon' }]);
    await poll();
    await poll();
    expect(fake.imports).toHaveLength(3);
    const other = await setup();
    other.fake.results = Array.from({ length: 9 }, () => new Error('disk'));
    await other.start();
    other.finish();
    for (let i = 0; i < 7; i++) await other.poll();
    expect(other.fake.imports).toHaveLength(5);
    expect(other.app.activity.current().attention[0]!.reason).toContain('Something went wrong while importing');
  });

  it('waits for MusicBrainz when it is down, and blocks when it does not know the album', async () => {
    const { start, finish, poll, fake } = await setup();
    fake.metadataError = new MusicBrainzError('down');
    await start();
    finish();
    expect((await poll()).inProgress).toMatchObject([{ detail: 'Waiting for MusicBrainz' }]);
    fake.metadataError = new MusicBrainzNotFound('MusicBrainz has no such album');
    expect((await poll()).attention).toMatchObject([{ state: 'import-blocked', reason: 'MusicBrainz has no such album.' }]);
    expect(fake.imports).toEqual([]);
  });
});

const GEOGADDI_OTHER = '11111111-0000-4000-8000-000000000001';
