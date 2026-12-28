import { type Type, inputBinding, outputBinding } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import type { AlbumFile, ArtistFolderView, CurrentUser, FileJob, ImportAlbum, ImportFile, ImportLook, MovePlan, RecycleView, RenamePlan, TagPlan } from '@offbeat/shared';
import { ADMIN, MEMBER, signIn } from '../../testing/users';
import { ImportPage } from './import-page';
import { ManageAlbum } from './manage-album';
import { ManageArtist } from './manage-artist';
import { RecyclePanel } from './recycle-panel';

function render<T>(component: Type<T>, inputs: Record<string, unknown> = {}, user: CurrentUser = ADMIN, outputs: Record<string, () => void> = {}) {
  TestBed.configureTestingModule({ providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting()] });
  signIn(user);
  const http = TestBed.inject(HttpTestingController);
  const fixture = TestBed.createComponent(component, {
    bindings: [...Object.entries(inputs).map(([name, value]) => inputBinding(name, () => value)), ...Object.entries(outputs).map(([name, heard]) => outputBinding(name, heard))],
  });
  const el = fixture.nativeElement as HTMLElement;
  const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve));
    await fixture.whenStable();
    fixture.detectChanges();
  };
  fixture.detectChanges();
  const buttons = () => [...el.querySelectorAll('button')].map((b) => b.textContent!.trim());
  const click = async (label: string) => {
    [...el.querySelectorAll('button')].find((b) => b.textContent!.trim() === label)!.click();
    await settle();
  };
  const answer = async (method: string, url: string, body: object | null, status = 200) => {
    const request = http.expectOne({ method, url: `api/v1/${url}` });
    request.flush(body, { status, statusText: 'x' });
    await settle();
    return request.request.body as unknown;
  };
  return { el, http, settle, buttons, click, answer };
}

const file = (over: Partial<ImportFile> = {}): ImportFile => ({
  path: '/done/x/1.flac', name: '1.flac', size: 5_000_000, modifiedAt: 5, quality: 'lossless', durationMs: 60_000, title: 'One', track: 1, albumMbid: null, albumTrack: null, ...over,
});
const album = (over: Partial<ImportAlbum> = {}): ImportAlbum => ({
  mbid: 'al', title: 'Album', artist: 'Artist', year: 2001, releaseMbid: 're',
  tracks: [
    { medium: 1, position: 1, title: 'One', durationMs: null, hasFile: false },
    { medium: 1, position: 2, title: 'Two', durationMs: null, hasFile: true },
  ],
  matches: [{ path: '/done/x/1.flac', medium: 1, position: 1 }],
  ...over,
});

describe('managing an album', () => {
  it('offers only what the person may do', async () => {
    expect(render(ManageAlbum, { mbid: 'al' }).buttons()).toEqual(['Files', 'Rename Files', 'Write Tags', 'Edition', 'Remove Album']);
    TestBed.resetTestingModule();
    expect(render(ManageAlbum, { mbid: 'al' }, { ...MEMBER, permissions: ['delete'] }).buttons()).toEqual(['Files', 'Remove Album']);
    TestBed.resetTestingModule();
    expect(render(ManageAlbum, { mbid: 'al' }, MEMBER).el.textContent!.trim()).toBe('');
  });

  it('says where files go before it removes anything, and keeps them unless asked', async () => {
    const changed = vi.fn();
    const page = render(ManageAlbum, { mbid: 'al' }, ADMIN, { changed });
    await page.click('Remove Album');
    await page.answer('GET', 'manage/albums/al/removal', { title: 'Album', files: 3, bytes: 3e7, downloads: 1, recycleFolders: ['/music/.offbeat-recycle'] });
    expect(page.el.textContent).toContain('Its download is stopped');
    expect(page.el.textContent).toContain('The files stay where they are');
    page.el.querySelector<HTMLInputElement>('input[type=checkbox]')!.click();
    await page.settle();
    expect(page.el.textContent).toContain('/music/.offbeat-recycle');
    await page.click('Remove with Files');
    expect(await page.answer('POST', 'manage/albums/al/remove', { files: 3 })).toEqual({ withFiles: true });
    expect(changed).toHaveBeenCalledOnce();
  });

  it('removes only the selected files', async () => {
    const page = render(ManageAlbum, { mbid: 'al' });
    await page.click('Files');
    const row = (id: number): AlbumFile => ({ id, path: `A/${id}.flac`, size: 1e7, quality: 'lossless', track: String(id), title: `T${id}` });
    await page.answer('GET', 'manage/albums/al/files', [row(1), row(2)]);
    page.el.querySelector<HTMLInputElement>('[aria-label="Select A/2.flac"]')!.click();
    await page.settle();
    await page.click('Remove 1 File');
    expect(await page.answer('POST', 'manage/files/remove', null, 204)).toEqual({ ids: [2] });
    await page.answer('GET', 'manage/albums/al/files', [row(1)]);
    expect(page.el.querySelectorAll('.rows li').length).toBe(1);
  });

  it('shows new names and conflicts, and renames exactly that preview', async () => {
    const page = render(ManageAlbum, { mbid: 'al' });
    await page.click('Rename Files');
    const plan: RenamePlan = {
      token: 't1', unchanged: 0, beside: 1,
      files: [{ id: 1, from: 'a.flac', to: 'A/1.flac', problem: null }, { id: 2, from: 'b.flac', to: 'A/2.flac', problem: 'Another file already has this name.' }],
    };
    await page.answer('GET', 'manage/albums/al/rename', plan);
    expect(page.el.textContent).toContain('1 file gets a new name. 1 file keeps the old one.');
    expect(page.el.textContent).toContain('Keeps its name. Another file already has this name.');
    await page.click('Rename 1 File');
    expect(await page.answer('POST', 'manage/albums/al/rename', { error: 'x', message: 'The files have changed.' }, 422)).toEqual({ token: 't1' });
    expect(page.el.querySelector('[role=alert]')!.textContent).toContain('The files have changed.');
    // The old preview cannot be tried again.
    expect(page.buttons()).toContain('Look Again');
    expect(page.buttons()).not.toContain('Rename 1 File');
  });
});

it('goes to the library after an artist is removed', async () => {
  const page = render(ManageArtist, { mbid: 'ar' });
  const go = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
  await page.click('Remove Artist');
  await page.answer('GET', 'manage/artists/ar/removal', { title: 'Artist', files: 0, bytes: 0, downloads: 0, recycleFolders: [] });
  await page.click('Remove');
  expect(await page.answer('POST', 'manage/artists/ar/remove', { files: 0 })).toEqual({ withFiles: false });
  expect(go).toHaveBeenCalledWith(['/library']);
});

describe('moving an artist', () => {
  const folders = (current: number, files: [number, number]): ArtistFolderView => ({ current, folders: [{ id: 1, path: '/music', files: files[0] }, { id: 2, path: '/big', files: files[1] }] });
  const plan = (over: Partial<MovePlan> = {}): MovePlan => ({ token: 't', to: '/big', files: 4, bytes: 2e9, beside: 1, there: 0, copies: true, freeBytes: 5e11, staying: [], problem: null, ...over });
  const job = (over: Partial<FileJob> = {}): FileJob => ({ kind: 'move', mbid: 'ar', state: 'running', done: 0, total: 0, left: [], leftOut: 0, error: null, ...over });

  it('says how much will move and where, then follows it to the end', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'], shouldAdvanceTime: true });
    try {
      const page = render(ManageArtist, { mbid: 'ar' });
      await page.click('Music Folder');
      await page.answer('GET', 'manage/artists/ar/folder', folders(1, [4, 0]));
      await page.answer('GET', 'manage/job', { job: null });
      expect(page.buttons()).not.toContain('Move 4 Files There');
      page.el.querySelectorAll<HTMLInputElement>('input[type=radio]')[1]!.click();
      expect(await page.answer('PUT', 'manage/artists/ar/folder', folders(2, [4, 0]))).toEqual({ rootFolderId: 2 });
      await page.click('Move 4 Files There');
      await page.answer('GET', 'manage/artists/ar/move?to=2', plan({ staying: [{ path: '/music/a.flac', problem: 'Another file already has this name there.' }] }));
      expect(page.el.textContent).toContain('4 files and 1 other file beside them, like covers, (1.9 GB) will move to /big, which has 466 GB free. It is another disk');
      expect(page.el.textContent).toContain('Stays where it is. Another file already has this name there.');
      await page.click('Move 4 Files');
      expect(await page.answer('POST', 'manage/artists/ar/move', { job: job() })).toEqual({ rootFolderId: 2, token: 't' });
      expect(page.el.textContent).toContain('Checking the files');
      await vi.advanceTimersByTimeAsync(1000);
      await page.answer('GET', 'manage/job', { job: job({ done: 3, total: 4 }) });
      expect(page.el.textContent).toContain('Moving, 3 of 4 files');
      await page.click('Stop');
      await page.answer('POST', 'manage/job/stop', { job: job({ done: 3, total: 4 }) });
      await vi.advanceTimersByTimeAsync(1000);
      await page.answer('GET', 'manage/job', { job: job({ state: 'stopped', done: 3, total: 4 }) });
      expect(page.el.textContent).toContain('3 files were moved. It was stopped before the rest (1 file).');
      await page.answer('GET', 'manage/artists/ar/folder', folders(2, [1, 3]));
      expect(page.buttons()).toContain('Move 1 File There');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not offer what cannot be done, and finds a move that is under way', async () => {
    const page = render(ManageArtist, { mbid: 'ar' });
    await page.click('Music Folder');
    await page.answer('GET', 'manage/artists/ar/folder', folders(2, [4, 0]));
    await page.answer('GET', 'manage/job', { job: null });
    await page.click('Move 4 Files There');
    await page.answer('GET', 'manage/artists/ar/move?to=2', plan({ problem: 'There is not enough room in /big for these files.' }));
    expect(page.el.querySelector('[role=alert]')!.textContent).toContain('not enough room');
    expect(page.buttons()).not.toContain('Move 4 Files');

    TestBed.resetTestingModule();
    const later = render(ManageArtist, { mbid: 'ar' });
    await later.click('Music Folder');
    await later.answer('GET', 'manage/artists/ar/folder', folders(2, [4, 0]));
    await later.answer('GET', 'manage/job', { job: job({ done: 1, total: 4 }) });
    expect(later.el.textContent).toContain('Moving, 1 of 4 files');
    expect(later.buttons()).not.toContain('Move 4 Files There');
  });
});

describe('writing tags', () => {
  const plan = (over: Partial<TagPlan> = {}): TagPlan => ({
    token: 't', cover: true, clear: false, unchanged: 1, bytes: 2e9, recycleFolders: ['/music/.offbeat-recycle'],
    files: [
      { id: 1, path: 'A/1.flac', changes: [{ name: 'Title', from: 'Onee', to: 'One' }, { name: 'MY_TAG', from: 'x', to: null }], problem: null },
      { id: 2, path: 'A/2.flac', changes: [], problem: 'It is read-only, so it is left alone.' },
    ],
    ...over,
  });
  const job = (over: Partial<FileJob> = {}): FileJob => ({ kind: 'tags', mbid: 'al', state: 'running', done: 0, total: 0, left: [], leftOut: 0, error: null, ...over });

  it('shows every change for the choices made, and writes exactly that preview', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'], shouldAdvanceTime: true });
    try {
      const changed = vi.fn();
      const page = render(ManageAlbum, { mbid: 'al' }, ADMIN, { changed });
      await page.click('Write Tags');
      await page.answer('GET', 'manage/job', { job: null });
      await page.answer('GET', 'manage/albums/al/tags?cover=true&clear=false', plan());
      const text = page.el.textContent!.replace(/\s+/g, ' ');
      expect(text).toContain('1 file changes. Each is written anew and checked, and the old one goes to the recycle folder (/music/.offbeat-recycle). That takes 1.9 GB until you empty it. 1 file is left alone. 1 file says this already.');
      expect([...page.el.querySelectorAll('dd')].map((dd) => dd.textContent!.replace(/\s+/g, ' ').trim())).toEqual(['From Onee To One', 'From x removed']);
      expect(text).toContain('Stays as it is. It is read-only');
      page.el.querySelectorAll<HTMLInputElement>('input[type=checkbox]')[1]!.click();
      await page.answer('GET', 'manage/albums/al/tags?cover=true&clear=true', plan({ token: 'u', clear: true }));
      await page.click('Write to 1 File');
      expect(await page.answer('POST', 'manage/albums/al/tags', { job: job() })).toEqual({ token: 'u', cover: true, clear: true });
      expect(page.el.querySelector('input[type=checkbox]')).toBeNull();
      await vi.advanceTimersByTimeAsync(1000);
      await page.answer('GET', 'manage/job', { job: job({ state: 'done', done: 2, total: 2, leftOut: 1, left: [{ path: '/music/A/2.flac', problem: 'It is read-only.' }] }) });
      expect(page.el.textContent).toContain('1 file was written.');
      expect(changed).toHaveBeenCalledOnce();
      await page.answer('GET', 'manage/albums/al/tags?cover=true&clear=true', plan({ files: [], unchanged: 2, bytes: 0 }));
      expect(page.el.textContent).toContain('Every file says this already.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('finds writing that is under way, and does not read the files meanwhile', async () => {
    const page = render(ManageArtist, { mbid: 'ar' });
    await page.click('Write Tags');
    await page.answer('GET', 'manage/job', { job: job({ mbid: 'ar', done: 1, total: 9 }) });
    expect(page.el.textContent).toContain('Writing, 1 of 9 files');
    page.http.expectNone(() => true);
  });
});

it('counts again and warns before emptying the recycle folder', async () => {
  const page = render(RecyclePanel);
  const view = (files: number): RecycleView => ({ folders: [{ path: '/r', files, bytes: files * 1e8 }], files, bytes: files * 1e8 });
  await page.answer('GET', 'manage/recycle', view(1));
  await page.click('Empty');
  await page.answer('GET', 'manage/recycle', view(2));
  expect(page.el.textContent).toContain('This deletes 2 files (191 MB) for good.');
  await page.click('Delete for Good');
  expect(await page.answer('POST', 'manage/recycle/empty', view(0))).toEqual({ files: 2, bytes: 2e8 });
  expect(page.buttons()).toEqual([]);
});

describe('importing by hand', () => {
  const look = (files: ImportFile[], over: Partial<ImportLook> = {}): ImportLook => ({
    groups: [{ artist: 'Artist', album: 'Album', albumMbid: 'al', files }], unreadable: [], moves: true, download: { id: 12, title: 'Artist-Album', error: 'One track is missing' }, ...over,
  });

  it('starts from what Offbeat thinks, and sends what the person chose', async () => {
    const page = render(ImportPage, { download: 'download:12' });
    expect(await page.answer('POST', 'manage/import/look', look([file(), file({ path: '/done/x/2.flac', name: '2.flac', title: null })]))).toEqual({ downloadId: 12 });
    await page.answer('POST', 'manage/import/match', album());
    const [first, second] = [...page.el.querySelectorAll('select')] as [HTMLSelectElement, HTMLSelectElement];
    expect([first.value, second.value]).toEqual(['al|1-1', '']);

    second.value = 'al|1-1';
    second.dispatchEvent(new Event('change'));
    await page.settle();
    expect(page.el.textContent).toContain('Another file is on this track too');
    const button = () => [...page.el.querySelectorAll('button')].find((b) => b.textContent!.includes('Import 2 files'))!;
    expect(button().disabled).toBe(true);

    second.value = 'al|1-2';
    second.dispatchEvent(new Event('change'));
    await page.settle();
    expect(page.el.textContent).toContain('One of these tracks has a file already');
    button().click();
    await page.settle();
    expect(await page.answer('POST', 'manage/import', { files: 2, upgraded: true })).toEqual({
      source: { downloadId: 12 },
      files: [1, 2].map((n) => ({ path: `/done/x/${n}.flac`, size: 5_000_000, modifiedAt: 5, albumMbid: 'al', releaseMbid: 're', track: { medium: 1, position: n } })),
    });
    expect(page.el.querySelector('[role=status]')!.textContent).toContain('2 files are in your library');
  });

  it('leaves files that are on an album already as they are', async () => {
    const page = render(ImportPage, { path: '/music/x' });
    await page.answer('POST', 'manage/import/look', look([file({ albumMbid: 'al', albumTrack: '1-2' })], { moves: false, download: null }));
    await page.answer('POST', 'manage/import/match', album());
    expect(page.el.querySelector('select')!.value).toBe('');
    expect(page.el.textContent).toContain('now on Two');
    expect(page.buttons()).not.toContain('Import 1 file');
  });

  it('browses folders the server offers', async () => {
    const page = render(ImportPage);
    await page.answer('GET', 'manage/import/folders', { path: null, parent: null, folders: [], files: 0, places: [{ path: 'C:\\Music', kind: 'library' }], unmatched: [{ path: 'C:\\Music\\odd', files: 2 }] });
    expect(page.el.textContent).toContain('C:\\Music\\odd');
    await page.click('C:\\Music');
    await page.answer('GET', `manage/import/folders?path=${encodeURIComponent('C:\\Music')}`, { path: 'C:\\Music', parent: null, folders: ['odd'], files: 0, places: [], unmatched: [] });
    await page.click('odd');
    page.http.expectOne(`api/v1/manage/import/folders?path=${encodeURIComponent('C:\\Music\\odd')}`);
  });
});
