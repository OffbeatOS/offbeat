import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { ArtistDetail, QualityProfile, ReleaseStatus, ReleaseSummary } from '@offbeat/shared';
import { ADMIN, MEMBER, signIn } from '../../testing/users';
import { ArtistPage } from './artist-page';

const artist = (extra: Partial<ArtistDetail> = {}): ArtistDetail => ({
  mbid: 'burial',
  name: 'Burial',
  disambiguation: null,
  overview: null,
  overviewSource: null,
  genres: [],
  imageUrl: null,
  bannerUrl: null,
  inLibrary: true,
  monitored: true,
  profileId: null,
  releases: [],
  ...extra,
});
const small: QualityProfile = { id: 4, name: 'Small files', qualities: ['mp3-v0'], upgradeUntil: null, artists: 0 };

async function render(detail: ArtistDetail, user = ADMIN, profiles: QualityProfile[] = [small]) {
  TestBed.configureTestingModule({ imports: [ArtistPage], providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting()] });
  signIn(user);
  const fixture = TestBed.createComponent(ArtistPage);
  fixture.componentRef.setInput('mbid', 'burial');
  const http = TestBed.inject(HttpTestingController);
  const el = fixture.nativeElement as HTMLElement;
  const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve));
    await fixture.whenStable();
    fixture.detectChanges();
  };
  fixture.detectChanges();
  http.expectOne('api/v1/artists/burial?quick=true').flush({ ...detail, releases: [], partial: true });
  await settle();
  expect(el.querySelector('h1')?.textContent).toBe(detail.name);
  expect(el.querySelector('.skeleton')).not.toBeNull();
  http.expectOne('api/v1/artists/burial').flush(detail);
  await settle();
  http.match('api/v1/profiles').forEach((request) => request.flush(profiles));
  await settle();
  return { el, http, settle };
}

describe('ArtistPage', () => {
  it('lets the quality profile of an artist be chosen', async () => {
    const { el, http, settle } = await render(artist());
    const select = el.querySelector<HTMLSelectElement>('.quality select')!;
    expect([...select.options].map((o) => o.textContent)).toEqual(['Usual qualities', 'Small files']);
    select.value = '4';
    select.dispatchEvent(new Event('change'));
    const request = http.expectOne({ method: 'PATCH', url: 'api/v1/artists/burial' });
    expect(request.request.body).toEqual({ profileId: 4 });
    request.flush(artist({ profileId: 4 }));
    await settle();
    expect(select.value).toBe('4');
  });

  it('can show only the albums that are in the library, also in part', async () => {
    const release = (mbid: string, status: ReleaseStatus): ReleaseSummary => ({ mbid, title: mbid, type: 'Album', year: 2007, coverUrl: null, artistMbid: 'burial', artistName: 'Burial', status });
    const { el, settle } = await render(
      artist({ releases: [release('Untrue', { kind: 'in-library' }), release('Burial', { kind: 'partial', missingTracks: 2 }), release('Tunes', { kind: 'available' }), release('Antidawn', { kind: 'requested' })] }),
    );
    const pills = [...el.querySelectorAll<HTMLButtonElement>('.pills button')];
    expect(pills.map((b) => b.textContent)).toEqual(['All', 'In Library']);
    expect(el.querySelectorAll('ob-album-card')).toHaveLength(4);
    pills[1]!.click();
    await settle();
    expect(el.querySelectorAll('ob-album-card')).toHaveLength(2);
    TestBed.resetTestingModule();
    // It would change nothing.
    expect((await render(artist({ releases: [release('Untrue', { kind: 'in-library' })] }))).el.querySelector('.pills')).toBeNull();
  });

  it('says where the biography is from', async () => {
    const overviewSource = { name: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Burial', licence: 'CC BY-SA 4.0', licenceUrl: 'https://creativecommons.org/licenses/by-sa/4.0/' };
    const { el } = await render(artist({ overview: 'A producer from London.', overviewSource }));
    expect(el.querySelector('.source')?.textContent?.replace(/\s+/g, ' ').trim()).toBe('From Wikipedia, under CC BY-SA 4.0');
    expect([...el.querySelectorAll('.source a')].map((a) => a.getAttribute('href'))).toEqual([overviewSource.url, overviewSource.licenceUrl]);
  });

  it('offers no profile without permission, outside the library, or when there are none', async () => {
    expect((await render(artist(), MEMBER)).el.querySelector('.quality')).toBeNull();
    TestBed.resetTestingModule();
    expect((await render(artist({ inLibrary: false, monitored: null }))).el.querySelector('.quality')).toBeNull();
    TestBed.resetTestingModule();
    expect((await render(artist(), ADMIN, [])).el.querySelector('.quality')).toBeNull();
  });
});
