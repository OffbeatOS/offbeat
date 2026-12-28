import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { ArtistSummary, SearchResponse } from '@offbeat/shared';
import { ADMIN, signIn } from '../../testing/users';
import { SearchPage } from './search-page';

const artist: ArtistSummary = { mbid: 'burial', name: 'Burial', disambiguation: null, genres: [], imageUrl: null, inLibrary: false };
const found = (extra: Partial<SearchResponse> = {}): SearchResponse => ({
  query: 'burial',
  top: { kind: 'artist', artist, albumCount: null, albumsInLibrary: null },
  albums: [],
  artists: [],
  ...extra,
});

async function search() {
  TestBed.configureTestingModule({ imports: [SearchPage], providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting()] });
  signIn(ADMIN);
  const fixture = TestBed.createComponent(SearchPage);
  const http = TestBed.inject(HttpTestingController);
  const el = fixture.nativeElement as HTMLElement;
  const settle = async (ms = 0) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    fixture.detectChanges();
  };
  fixture.detectChanges();
  await settle(350);
  const box = el.querySelector('input')!;
  box.value = 'burial';
  box.dispatchEvent(new Event('input'));
  await settle(350);
  const quick = http.expectOne('api/v1/search?q=burial&quick=true');
  const all = http.expectOne('api/v1/search?q=burial');
  return { el, settle, quick, all };
}

describe('SearchPage', () => {
  it('shows the artists first, and the rest when it is there', async () => {
    const { el, settle, quick, all } = await search();
    quick.flush(found({ partial: true }));
    await settle();
    expect(el.querySelector('.top-name')?.textContent).toBe('Burial');
    expect(el.querySelector('.searching')).not.toBeNull();
    // Adding would be undone on screen by the answer still to come.
    expect(el.querySelector<HTMLButtonElement>('button.pill')!.disabled).toBe(true);
    all.flush(found());
    await settle();
    expect(el.querySelector('.searching')).toBeNull();
    expect(el.querySelector<HTMLButtonElement>('button.pill')!.disabled).toBe(false);
  });

  it('does not take an empty first answer for "no results", and drops it when it is late', async () => {
    const { el, settle, quick, all } = await search();
    quick.flush(found({ top: null, partial: true }));
    await settle();
    expect(el.textContent).not.toContain('No results');
    all.flush(found());
    await settle();
    expect(el.querySelector('.top-name')?.textContent).toBe('Burial');
    TestBed.resetTestingModule();
    const late = await search();
    late.all.flush(found());
    expect(late.quick.cancelled).toBe(true);
  });
});
