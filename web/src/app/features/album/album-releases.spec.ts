import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { OverlayContainer } from '@angular/cdk/overlay';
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
  // Windows are not inside the page that opens them.
  const el = TestBed.inject(OverlayContainer).getContainerElement();
  const dialog = () => document.querySelector<HTMLElement>('[role=dialog]');
  const open = async () => {
    fixture.componentInstance.open();
    await settle();
  };
  const press = async (label: string) => {
    [...el.querySelectorAll('button')].find((b) => b.textContent?.includes(label))!.click();
    await settle();
  };
  return { fixture, el, dialog, open, settle, press, http: TestBed.inject(HttpTestingController) };
}

describe('AlbumReleasesPanel', () => {
  it('opens over the page, closes with Escape, and does not search again when it is opened again', async () => {
    const { dialog, open, settle, press, http } = await render();
    expect(dialog()).toBeNull();
    await open();
    expect(dialog()?.textContent).toContain('Find Releases');
    http.expectOne('api/v1/albums/one/releases').flush({ queries: [], canDownload: true, downloadable: [], releases: [] } satisfies AlbumReleases);
    await settle();
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(dialog()).toBeNull();
    await open();
    expect(dialog()?.textContent).toContain('Find Releases');
    http.expectNone('api/v1/albums/one/releases');
    await press('Search Again');
    http.expectOne('api/v1/albums/one/releases');
  });

  it('searches only when asked, and keeps what did not match behind a toggle with the reason', async () => {
    const { el, open, settle, press, http } = await render();
    http.expectNone('api/v1/albums/one/releases');
    await open();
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
    const { el, open, settle, press, http } = await render();
    await open();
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

  it('shows where a score comes from, and what keeps a release from being picked', async () => {
    const { el, open, settle, http } = await render();
    await open();
    http.expectOne('api/v1/albums/one/releases').flush({
      queries: [],
      canDownload: true,
      downloadable: ['usenet', 'torrent'],
      releases: [
        release({ score: { total: 7, refused: null, rules: [{ name: 'Web', score: 10 }, { name: 'Big', score: -3 }] } }),
        release({ id: 'b', protocol: 'torrent', seeders: 4, score: { total: 0, refused: 'never', rules: [{ name: 'No torrents', score: null }] } }),
        release({ id: 'c', score: { total: 0, refused: 'too low', rules: [] } }),
      ],
    } satisfies AlbumReleases);
    await settle();
    expect([...el.querySelectorAll('.why')].map((line) => line.textContent)).toEqual([
      'Score 7: Web +10, Big -3',
      'Not picked automatically because of a rule. Score 0: No torrents says never',
      'Not picked automatically, below your lowest score. Score 0, no rule fits',
    ]);
    expect(el.querySelectorAll('li button')).toHaveLength(3);
    expect(el.querySelectorAll('.facts')[1]?.textContent).toContain('torrent, Indexer One');
  });

  it('says why a search failed, and forgets the last album when the page changes', async () => {
    const { el, fixture, open, settle, http } = await render();
    await open();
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
