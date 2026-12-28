import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import type { AlbumReleases, FoundRelease } from '@offbeat/shared';
import { provideRouter } from '@angular/router';
import { AlbumReleasesPanel } from './album-releases';

const release = (over: Partial<FoundRelease>): FoundRelease => ({
  id: 'a',
  title: 'Burial - Untrue (2007) FLAC',
  indexer: 'Indexer One',
  protocol: 'usenet',
  sizeBytes: 300 * 1024 * 1024,
  ageDays: 12,
  seeders: null,
  quality: 'lossless',
  confidence: 100,
  accepted: true,
  reasons: [],
  ...over,
});

async function render() {
  TestBed.configureTestingModule({ providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting()] });
  const fixture = TestBed.createComponent(AlbumReleasesPanel);
  fixture.componentRef.setInput('mbid', 'one');
  const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve));
    await fixture.whenStable();
    fixture.detectChanges();
  };
  await settle();
  const el = fixture.nativeElement as HTMLElement;
  const press = async (label: string) => {
    [...el.querySelectorAll('button')].find((b) => b.textContent?.includes(label))!.click();
    await settle();
  };
  return { fixture, el, settle, press, http: TestBed.inject(HttpTestingController) };
}

describe('AlbumReleasesPanel', () => {
  it('searches only when asked, and keeps what did not match behind a toggle with the reason', async () => {
    const { el, settle, press, http } = await render();
    http.expectNone('api/v1/albums/one/releases');
    await press('Find Releases');
    const body: AlbumReleases = {
      queries: ['burial untrue'],
      canDownload: false,
      downloadable: [],
      releases: [release({}), release({ id: 'b', title: 'Burial - Antidawn', accepted: false, reasons: ['A different album'] })],
    };
    http.expectOne('api/v1/albums/one/releases').flush(body);
    await settle();
    expect(el.textContent).toContain('1 release matches');
    expect(el.textContent).toContain('Indexer One');
    expect(el.textContent).not.toContain('Antidawn');
    await press('Show 1 that did not match');
    expect(el.textContent).toContain('A different album');
  });

  it('downloads the chosen release, and shows a refusal on its row', async () => {
    const { el, settle, press, http } = await render();
    await press('Find Releases');
    http.expectOne('api/v1/albums/one/releases').flush({
      queries: [],
      canDownload: true,
      downloadable: ['usenet'],
      releases: [release({}), release({ id: 't', title: 'Torrent one', protocol: 'torrent' })],
    } satisfies AlbumReleases);
    await settle();
    expect(el.querySelectorAll('li button')).toHaveLength(1); // there is only a client for Usenet
    expect(el.querySelector('[role=status]')?.textContent).toContain('To download the torrents, connect a client for them');
    await press('Download');
    const refused = http.expectOne('api/v1/albums/one/download');
    expect(refused.request.body).toEqual({ releaseId: 'a' });
    refused.flush({ error: 'x', message: 'The indexer refused this download: limit reached' }, { status: 422, statusText: 'x' });
    await settle();
    expect(el.querySelector('li [role=alert]')?.textContent).toContain('limit reached');
    await press('Download');
    http.expectOne('api/v1/albums/one/download').flush({ queued: true });
    await settle();
    expect(el.textContent).toContain('Sent to your download client');
    expect(el.querySelector('li [role=alert]')).toBeNull();
  });

  it('says why a search failed, and forgets the last album when the page changes', async () => {
    const { el, fixture, settle, press, http } = await render();
    await press('Find Releases');
    http
      .expectOne('api/v1/albums/one/releases')
      .flush({ error: 'Conflict', message: 'Connect Prowlarr in Settings, Integrations first' }, { status: 409, statusText: 'Conflict' });
    await settle();
    expect(el.querySelector('[role=alert]')?.textContent).toContain('Connect Prowlarr');
    fixture.componentRef.setInput('mbid', 'two');
    await settle();
    expect(el.querySelector('[role=alert]')).toBeNull();
  });
});
