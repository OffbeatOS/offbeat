import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { WantedAlbum, WantedResponse } from '@offbeat/shared';
import { ADMIN, MEMBER, signIn } from '../../testing/users';
import { WantedPage } from './wanted-page';

const inHours = (n: number) => new Date(Date.now() + n * 3_600_000).toISOString();

const album = (id: string, extra: Partial<WantedAlbum> = {}): WantedAlbum => ({
  mbid: id,
  title: `Album ${id}`,
  type: 'Album',
  releaseDate: '2007-11-05',
  coverUrl: null,
  artistMbid: 'burial',
  artistName: 'Burial',
  kind: 'missing',
  trackFileCount: 0,
  trackCount: 13,
  quality: null,
  upgradeUntil: 'lossless',
  searchedAt: null,
  searchNote: null,
  nextSearchAt: null,
  state: null,
  ...extra,
});
const response = (extra: Partial<WantedResponse> = {}): WantedResponse => ({
  albums: [album('a'), album('b')],
  total: 2,
  counts: { missing: 2, upgrade: 0 },
  connected: true,
  automatic: true,
  backlog: { waiting: 0, finishesAt: null },
  allFinishesAt: inHours(5),
  ...extra,
});

async function render(answer = response(), user = ADMIN) {
  TestBed.configureTestingModule({ imports: [WantedPage], providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting()] });
  signIn(user);
  const fixture = TestBed.createComponent(WantedPage);
  const http = TestBed.inject(HttpTestingController);
  const el = fixture.nativeElement as HTMLElement;
  const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve));
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const list = async (next: WantedResponse) => {
    http.expectOne((r) => r.method === 'GET' && r.url.startsWith('api/v1/wanted?')).flush(next);
    await settle();
  };
  const click = async (label: string) => {
    [...el.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === label)!.click();
    await settle();
  };
  await list(answer);
  return { el, http, settle, list, click, text: (css: string) => el.querySelector(css)?.textContent?.replace(/\s+/g, ' ').trim() };
}

describe('WantedPage', () => {
  it('shows what the last search came to, and when the next one is', async () => {
    const page = await render(
      response({ albums: [album('a', { searchedAt: inHours(-3), searchNote: 'Found only in Lossy, which you do not accept.', nextSearchAt: inHours(9), trackFileCount: 2 })] }),
    );
    expect(page.text('.note')).toBe('Found only in Lossy, which you do not accept.');
    expect(page.text('.when')).toBe('Last searched 3 hours ago. Next in about 9 hours.');
    expect(page.text('.who')).toContain('2 of 13 tracks');
  });

  it('says how long searching everything takes before it starts', async () => {
    const page = await render();
    await page.click('Search All 2');
    page.http.expectNone('api/v1/wanted/search');
    expect(page.text('.confirm p')).toContain('This takes about 5 hours.');
    await page.click('Search All');
    const request = page.http.expectOne('api/v1/wanted/search');
    expect(request.request.body).toEqual({ kind: 'missing', q: '' });
    request.flush({ waiting: 2, finishesAt: inHours(5) });
    await page.settle();
    await page.list(response({ backlog: { waiting: 2, finishesAt: inHours(5) } }));
    expect(page.text('.backlog span')).toBe('2 albums are waiting to be searched, one at a time. This takes about 5 hours.');
  });

  it('searches or stops monitoring only what is selected', async () => {
    const page = await render();
    page.el.querySelector<HTMLInputElement>('[aria-label="Select Album b"]')!.click();
    await page.settle();
    await page.click('Stop Monitoring');
    const request = page.http.expectOne('api/v1/wanted/unmonitor');
    expect(request.request.body).toEqual({ mbids: ['b'] });
    request.flush(null);
    await page.settle();
    await page.list(response({ albums: [album('a')], total: 1 }));
    expect(page.text('.message')).toContain('no longer looks for that album');
    expect(page.text('.all')).toBe('Select shown');
  });

  it('gives a Member without permissions the list and nothing to press', async () => {
    const page = await render(response({ connected: false }), MEMBER);
    expect(page.el.querySelectorAll('li').length).toBe(2);
    expect(page.el.querySelector('li button, input[type=checkbox], .bulk, .notice a')).toBeNull();
  });
});
