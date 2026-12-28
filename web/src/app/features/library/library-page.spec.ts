import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { LibraryArtist, LibraryResponse } from '@offbeat/shared';
import { LibraryScan } from '../../core/library-scan';
import { scanStatus } from '../../testing/library';
import { ADMIN, MEMBER, signIn } from '../../testing/users';
import { LibraryPage } from './library-page';

function artist(id: number, name: string, extra: Partial<LibraryArtist> = {}): LibraryArtist {
  return {
    id,
    mbid: `mbid-${id}`,
    name,
    sortName: name.replace(/^The /, '').toLowerCase(),
    monitored: true,
    addedAt: '2020-01-01T00:00:00.000Z',
    albumCount: 3,
    missingAlbums: 0,
    sizeOnDisk: 1024 ** 3,
    genres: [],
    imageUrl: `api/v1/images/artist/${id}?v=abc`,
    ...extra,
  };
}

async function render(response: LibraryResponse, { user = ADMIN, scan = scanStatus() } = {}) {
  TestBed.configureTestingModule({
    imports: [LibraryPage],
    providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting()],
  });
  signIn(user);
  const fixture = TestBed.createComponent(LibraryPage);
  const http = TestBed.inject(HttpTestingController);
  const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve));
    await fixture.whenStable();
    fixture.detectChanges();
  };
  http.expectOne('api/v1/library').flush(response);
  http.expectOne('api/v1/library/scan').flush(scan);
  await settle();
  const el = fixture.nativeElement as HTMLElement;
  const names = () => [...el.querySelectorAll('ob-artist-card .name')].map((n) => n.textContent?.trim());
  const click = async (label: string) => {
    [...el.querySelectorAll<HTMLButtonElement>('.pills button')].find((b) => b.textContent?.trim() === label)?.click();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  return { el, names, click, http, settle };
}

const ok = { state: 'ok' as const, lastSyncedAt: new Date().toISOString(), error: null };

describe('LibraryPage', () => {
  it('sorts by sort name, so "The Cure" sorts under C', async () => {
    const { names, el } = await render({
      sync: ok,
      artists: [artist(1, 'Radiohead'), artist(2, 'The Cure'), artist(3, 'Burial')],
    });
    expect(names()).toEqual(['Burial', 'The Cure', 'Radiohead']);
    expect(el.querySelector('.count')?.textContent?.trim()).toBe('3 artists');
  });

  it('filters missing albums and shows status notes', async () => {
    const { names, click, el } = await render({
      sync: ok,
      artists: [
        artist(1, 'Boards of Canada', { missingAlbums: 2 }),
        artist(2, 'Slowdive', { monitored: false }),
        artist(3, 'Sade'),
      ],
    });
    const notes = [...el.querySelectorAll('ob-artist-card .note')].map((n) => n.textContent?.trim());
    expect(notes).toEqual(['2 missing', '', 'Unmonitored']);

    await click('Missing Albums');
    expect(names()).toEqual(['Boards of Canada']);
    expect(el.querySelector('.count')?.textContent?.trim()).toBe('1 of 3 artists');

    await click('Monitored');
    expect(names()).toEqual(['Boards of Canada', 'Sade']);
  });

  it('changes several artists at once', async () => {
    const { el, http, settle, click } = await render({ sync: ok, artists: [artist(1, 'Burial'), artist(2, 'Sade', { monitored: false }), artist(3, 'Slowdive')] });
    const press = async (label: string) => {
      [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)!.click();
      await settle();
    };
    await press('Edit');
    http.expectOne('api/v1/profiles').flush([{ id: 4, name: 'Small files', qualities: ['mp3-v0'], upgradeUntil: null, artists: 0 }]);
    await settle();
    expect(el.querySelector('ob-artist-card a')).toBeNull();
    el.querySelector<HTMLInputElement>('[aria-label="Select Sade"]')!.click();
    await click('Monitored');
    await press('Select All');
    expect(el.querySelector('ob-library-edit-bar .count')?.textContent).toBe('3 artists selected');
    await press('Select None');
    await press('Select All');
    const [monitor, quality] = [...el.querySelectorAll<HTMLSelectElement>('ob-library-edit-bar select')];
    monitor!.value = 'none';
    monitor!.dispatchEvent(new Event('change'));
    quality!.value = 'default';
    quality!.dispatchEvent(new Event('change'));
    await settle();
    expect(el.querySelector('ob-library-edit-bar')?.textContent).toContain('Files you have stay.');
    await press('Apply');
    const request = http.expectOne({ method: 'PATCH', url: 'api/v1/artists' });
    expect(request.request.body).toEqual({ mbids: ['mbid-1', 'mbid-3'], monitor: 'none', profileId: null });
    request.flush({ updated: 2 });
    await settle();
    http.expectOne('api/v1/library').flush({ sync: ok, artists: [artist(1, 'Burial', { monitored: false })] });
    await settle();
    expect(el.querySelector('ob-library-edit-bar')?.textContent).toContain('Changed 2 artists.');
    await press('Done');
    expect(el.querySelector('ob-library-edit-bar')).toBeNull();
  });

  it('does not offer editing to who may not change monitoring', async () => {
    const { el } = await render({ sync: ok, artists: [artist(1, 'Burial')] }, { user: MEMBER });
    expect(el.querySelector('.edit')).toBeNull();
  });

  it('only ever points images at the Offbeat proxy', async () => {
    const { el } = await render({ sync: ok, artists: [artist(1, 'Burial')] });
    const src = el.querySelector('ob-artist-card img')?.getAttribute('src');
    expect(src).toBe('api/v1/images/artist/1?v=abc');
  });

  it('tells an admin with no music how to get some, and starts a scan', async () => {
    const { el, http, settle } = await render({ sync: ok, artists: [] });
    expect(el.querySelector('ob-empty-state h2')?.textContent).toBe('No music yet');
    expect(el.querySelector('ob-empty-state a')?.getAttribute('href')).toBe('/settings/library');
    [...el.querySelectorAll<HTMLButtonElement>('ob-empty-state button')].find((b) => b.textContent?.trim() === 'Scan Now')!.click();
    http.expectOne({ method: 'POST', url: 'api/v1/library/scan' }).flush({});
    await settle();
    expect(el.querySelector('ob-empty-state h2')?.textContent).toBe('Looking through your music');
  });

  it('offers a Member with no music neither a scan nor settings', async () => {
    const { el } = await render({ sync: ok, artists: [] }, { user: MEMBER });
    expect(el.querySelector('ob-empty-state h2')?.textContent).toBe('No music yet');
    expect(el.querySelector('ob-empty-state button, ob-empty-state a, .refresh')).toBeNull();
  });

  it('shows a running scan quietly, and loads the library again when it ends', async () => {
    const { el, names, http, settle } = await render(
      { sync: ok, artists: [artist(1, 'Burial')] },
      { user: MEMBER, scan: scanStatus({ state: 'running', scanned: 5, total: 20 }) },
    );
    expect(names()).toEqual(['Burial']);
    expect(el.querySelector('.scanning')?.textContent).toBe('Scanning, 5 of 20 files');
    TestBed.inject(LibraryScan).status.set(scanStatus());
    await settle();
    http.expectOne('api/v1/library').flush({ sync: ok, artists: [artist(1, 'Burial'), artist(2, 'Sade')] });
    await settle();
    expect(names()).toEqual(['Burial', 'Sade']);
    expect(el.querySelector('.scanning')).toBeNull();
  });

  it('keeps showing artists, with a quiet notice, when the library could not be updated', async () => {
    const { el, names } = await render({
      sync: { state: 'error', lastSyncedAt: new Date().toISOString(), error: 'MusicBrainz is not answering.' },
      artists: [artist(1, 'Burial')],
    });
    expect(names()).toEqual(['Burial']);
    expect(el.querySelector('.notice')?.textContent).toContain('MusicBrainz is not answering.');
  });
});
