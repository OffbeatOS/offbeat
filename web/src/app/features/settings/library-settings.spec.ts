import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { LibrarySettingsView, ScanStatus } from '@offbeat/shared';
import { Session } from '../../core/session';
import { librarySettings, rootFolder, scanStatus } from '../../testing/library';
import { ADMIN, signIn } from '../../testing/users';
import { LibrarySettings } from './library-settings';

async function render(view: LibrarySettingsView = librarySettings(), scan: ScanStatus = view.scan) {
  TestBed.configureTestingModule({
    imports: [LibrarySettings],
    providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting()],
  });
  signIn(ADMIN);
  const http = TestBed.inject(HttpTestingController);
  const fixture = TestBed.createComponent(LibrarySettings);
  const el = fixture.nativeElement as HTMLElement;
  const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve));
    await fixture.whenStable();
    fixture.detectChanges();
  };
  fixture.detectChanges();
  http.expectOne('api/v1/settings/library').flush(view);
  await settle();
  http.expectOne('api/v1/library/scan').flush(scan);
  http.expectOne('api/v1/profiles').flush([]);
  await settle();
  const part = (name: string) => el.querySelector<HTMLElement>(`ob-library-${name}`)!;
  const click = async (within: HTMLElement, label: string) => {
    [...within.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === label)!.click();
    await settle();
  };
  const type = async (within: HTMLElement, control: string, value: string) => {
    const input = within.querySelector<HTMLInputElement>(`[formControlName=${control}]`)!;
    input.value = value;
    input.dispatchEvent(new Event('input'));
    await settle();
  };
  return { el, http, settle, part, click, type, put: () => http.expectOne({ method: 'PUT', url: 'api/v1/settings/library' }) };
}

describe('LibrarySettings', () => {
  it('shows each folder with its free space, or what is wrong with it', async () => {
    const page = await render(
      librarySettings({ rootFolders: [rootFolder(), rootFolder({ id: 2, path: '/old', readable: false, writable: false, problem: 'Offbeat cannot find this folder.' })] }),
    );
    expect([...page.part('folders').querySelectorAll('li .state')].map((s) => s.textContent?.trim())).toEqual([
      'Ready, 2.0 TB free',
      'Offbeat cannot find this folder.',
    ]);
  });

  it('removes a folder only after saying that nothing on disk is touched', async () => {
    const page = await render();
    TestBed.inject(Session).libraryConfigured.set(true);
    const folders = page.part('folders');
    await page.click(folders, 'Remove /music');
    page.http.expectNone('api/v1/settings/library/folders/1');
    expect(folders.querySelector('.confirm')?.textContent).toContain('Nothing on disk is touched');
    expect(folders.querySelector('.confirm')?.textContent).toContain('your only music folder');
    await page.click(folders, 'Remove Folder');
    const request = page.http.expectOne({ method: 'DELETE', url: 'api/v1/settings/library/folders/1' });
    request.flush(librarySettings({ rootFolders: [] }));
    await page.settle();
    expect(folders.querySelector('li')?.textContent).toContain('No music folder yet');
    expect(TestBed.inject(Session).libraryConfigured()).toBe(false);
  });

  it('adds a folder and shows its scan starting', async () => {
    const page = await render();
    const input = page.part('folders').querySelector<HTMLInputElement>('input')!;
    input.value = '/more';
    input.dispatchEvent(new Event('input'));
    await page.click(page.part('folders'), 'Add Folder');
    page.http
      .expectOne('api/v1/settings/library/folders')
      .flush(librarySettings({ rootFolders: [rootFolder(), rootFolder({ id: 2, path: '/more' })] }));
    await page.settle();
    expect(page.part('folders').querySelectorAll('li').length).toBe(2);
    expect(page.part('scan-panel').textContent).toContain('Looking for files');
  });

  it('starts a scan, follows it, and says how it ended', async () => {
    const page = await render();
    vi.useFakeTimers();
    try {
      const panel = page.part('scan-panel');
      expect(panel.textContent).toContain('10 files in albums, 0 without one');
      [...panel.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Scan Now')!.click();
      page.http.expectOne({ method: 'POST', url: 'api/v1/library/scan' }).flush({});
      await vi.advanceTimersByTimeAsync(2000);
      page.http
        .expectOne({ method: 'GET', url: 'api/v1/library/scan' })
        .flush(scanStatus({ state: 'running', scanned: 1240, total: 8000, matched: 1200, unmatched: 40 }));
      await vi.advanceTimersByTimeAsync(0);
      TestBed.tick();
      expect(panel.textContent).toContain(`${(1240).toLocaleString()} of ${(8000).toLocaleString()} files`);
      expect(panel.querySelector<HTMLElement>('.track span')?.style.width).toBe('15.5%');

      await vi.advanceTimersByTimeAsync(2000);
      page.http
        .expectOne({ method: 'GET', url: 'api/v1/library/scan' })
        .flush(scanStatus({ state: 'failed', error: 'The folder /music disappeared.' }));
      await vi.advanceTimersByTimeAsync(0);
      TestBed.tick();
      expect(panel.textContent).toContain('The last scan stopped early');
      expect(panel.textContent).toContain('The folder /music disappeared.');
      await vi.advanceTimersByTimeAsync(10_000);
      page.http.expectNone({ method: 'GET', url: 'api/v1/library/scan' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('lists the files that belong to no album, when asked', async () => {
    const page = await render(librarySettings(), scanStatus({ unmatched: 2 }));
    const panel = page.part('scan-panel');
    page.http.expectNone('api/v1/library/unmatched');
    await page.click(panel, 'Show 2 files');
    page.http.expectOne('api/v1/library/unmatched').flush([
      { id: 1, path: '/music/a.mp3', artist: 'Burial', album: null, title: 'Raver' },
      { id: 2, path: '/music/b.mp3', artist: null, album: null, title: null },
    ]);
    await page.settle();
    expect([...panel.querySelectorAll('li')].map((li) => [...li.children].map((c) => c.textContent))).toEqual([
      ['/music/a.mp3', 'Tagged Burial, Raver'],
      ['/music/b.mp3', 'No tags'],
    ]);
  });

  it('saves how music is added, and nothing else', async () => {
    const page = await render();
    const adding = page.part('adding');
    adding.querySelectorAll<HTMLButtonElement>('[role=switch]')[2]!.click();
    await page.click(adding, 'Save');
    const request = page.put();
    expect(request.request.body).toEqual({
      options: { monitorArtists: true, monitorAlbums: 'all', searchOnAdd: true, searchAutomatically: false },
    });
    request.flush(librarySettings());
    await page.settle();
    expect(adding.querySelector('.saved')?.textContent).toContain('Saved');
  });

  it('orders and accepts qualities, never none, with an upgrade limit that is accepted', async () => {
    const page = await render();
    const quality = page.part('quality');
    const names = () => [...quality.querySelectorAll('li')].map((li) => li.getAttribute('data-quality'));
    expect(names()).toEqual(['lossless', 'lossless-hires', 'mp3-320', 'mp3-v0', 'lossy', 'unknown']);
    await page.click(quality, 'Move Lossless 24-bit up');
    await page.click(quality, 'Accept Lossy');
    await page.click(quality, 'Accept Lossless');
    expect(names()).toEqual(['lossless-hires', 'mp3-320', 'mp3-v0', 'lossy', 'lossless', 'unknown']);
    await page.click(quality, 'Save');
    const request = page.put();
    expect(request.request.body).toEqual({
      options: { qualities: ['lossless-hires', 'mp3-320', 'mp3-v0', 'lossy'], upgradeUntil: 'lossless-hires' },
    });
    request.flush(librarySettings());
    await page.settle();
    for (const name of ['MP3 320', 'MP3 V0', 'Lossy', 'Lossless 24-bit']) await page.click(quality, `Accept ${name}`);
    expect(quality.querySelector('.error')?.textContent).toBe('Accept at least one quality.');
    expect(quality.querySelectorAll('[aria-checked=true]').length).toBe(1);
  });

  it("shows the server's example of the names, and its message when they are refused", async () => {
    const page = await render();
    const naming = page.part('naming');
    expect(naming.querySelector('.example')?.textContent).toContain('Burial/Untrue (2007)/02 - Archangel.flac');
    await page.type(naming, 'naming', '{artist}/{nope}');
    expect(naming.querySelector('.example')?.textContent).toContain('Save to see yours');
    await page.click(naming, 'Save');
    page.put().flush({ error: 'Unprocessable', message: '{nope} is not something Offbeat can fill in.' }, { status: 422, statusText: 'Unprocessable' });
    await page.settle();
    expect(naming.querySelector('.error')?.textContent).toBe('{nope} is not something Offbeat can fill in.');

    await page.type(naming, 'naming', '{artist}/{title}');
    expect(naming.querySelector('.error')).toBeNull();
    await page.click(naming, 'Save');
    const request = page.put();
    expect(request.request.body).toEqual({ options: { naming: '{artist}/{title}', recycleFolder: null } });
    const saved = librarySettings({ namingExample: 'Burial/Archangel.flac' });
    saved.options.naming = '{artist}/{title}';
    request.flush(saved);
    await page.settle();
    expect(naming.querySelector('.example')?.textContent).toContain('Burial/Archangel.flac');
    expect(naming.querySelector('.example')?.textContent).not.toContain('Save to see yours');
  });

  it('keeps unsaved edits in one part when another is saved', async () => {
    const page = await render();
    await page.type(page.part('naming'), 'recycleFolder', '/bin');
    await page.click(page.part('adding'), 'Save');
    page.put().flush(librarySettings());
    await page.settle();
    expect(page.part('naming').querySelector<HTMLInputElement>('[formControlName=recycleFolder]')?.value).toBe('/bin');
  });

  it('wants both SABnzbd paths or neither', async () => {
    const page = await render();
    const paths = page.part('download-path');
    await page.type(paths, 'remote', '/config/complete');
    await page.click(paths, 'Save');
    expect(paths.querySelector('.error')?.textContent).toBe('Enter both paths, or leave both empty.');
    await page.type(paths, 'local', '/downloads');
    await page.click(paths, 'Save');
    const request = page.put();
    expect(request.request.body).toEqual({ downloadPath: { remote: '/config/complete', local: '/downloads' } });
    request.flush(librarySettings());
    await page.settle();
    await page.type(paths, 'remote', '');
    await page.type(paths, 'local', '');
    await page.click(paths, 'Save');
    expect(page.put().request.body).toEqual({ downloadPath: null });
  });
});
