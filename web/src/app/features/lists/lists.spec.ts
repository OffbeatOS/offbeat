import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import type { Type } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { ListView, ListsView, SearchResponse } from '@offbeat/shared';
import { ListExclusionsSettings } from '../settings/list-exclusions-settings';
import { ListsSettings } from '../settings/lists-settings';

const MBID = '00000000-0000-4000-8000-000000000001';
const list = (over: Partial<ListView> = {}): ListView => ({
  id: 'a1', name: 'Mine', enabled: true, mode: 'monitor', monitorAlbums: 'latest', profileId: null, rootFolderId: null, search: true, maxPerRun: 5, every: 'day',
  source: { kind: 'text', text: 'Alpha', items: 'artists' }, state: 'idle', lastRunAt: new Date().toISOString(), nextRunAt: new Date(Date.now() + 3_600_000 * 5).toISOString(),
  error: null, left: 0, suggestions: [], notFound: [], leftOut: 0, ...over,
});
const view = (lists: ListView[] = [], over: Partial<ListsView> = {}): ListsView => ({ lists, history: [], lastfm: false, rootFolders: [{ id: 1, path: '/music' }], ...over });

async function render<T>(page: Type<T>, url: string, first: object) {
  TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting(), provideRouter([])] });
  const http = TestBed.inject(HttpTestingController);
  const fixture = TestBed.createComponent(page);
  const el = fixture.nativeElement as HTMLElement;
  const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve));
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const press = async (label: string) => {
    [...el.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === label)!.click();
    await settle();
  };
  const set = async (name: string, value: string) => {
    const input = el.querySelector<HTMLInputElement>(`[formControlName=${name}]`)!;
    input.value = value;
    input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input'));
    await settle();
  };
  const answer = async (method: string, path: string, body: object) => {
    const request = http.expectOne({ method, url: `api/v1/${path}` });
    request.flush(body);
    await settle();
    return request.request.body as unknown;
  };
  fixture.detectChanges();
  await answer('GET', url, first);
  return { el, http, press, set, answer, settle };
}
const lists = (first: ListsView) => render(ListsSettings, 'settings/lists', first);

describe('Settings, Lists', () => {
  it('previews a list, then adds it with careful defaults', async () => {
    const { el, press, set, answer } = await lists(view());
    await press('Add a List');
    await answer('GET', 'profiles', []);
    await set('value', 'Alpha\nBeta');
    await press('Preview');
    const source = { kind: 'text', text: 'Alpha\nBeta', items: 'artists' };
    const asked = await answer('POST', 'settings/lists/preview', {
      total: 2,
      items: [
        { kind: 'artist', name: 'Alpha', artistName: null, state: 'new', first: true },
        { kind: 'artist', name: 'Beta', artistName: null, state: 'not-found', first: false },
      ],
    });
    expect(asked).toEqual({ source, maxPerRun: 5 });
    expect(el.querySelector('.preview')?.textContent).toContain('Added first');
    expect(el.textContent).toContain('2 entries on the list. The first check adds 1.');
    await press('Add List');
    expect(await answer('POST', 'settings/lists', view([list()]))).toEqual({
      name: 'Plain list of artists', enabled: true, mode: 'monitor', monitorAlbums: 'latest', profileId: null, rootFolderId: null, search: true, maxPerRun: 5, every: 'day', source,
    });
    expect(el.querySelector('form')).toBeNull();
    expect(el.textContent).toContain('Next in about 5 hours');
  });

  it('asks for what each source needs', async () => {
    const { el, press, set, answer } = await lists(view());
    await press('Add a List');
    await answer('GET', 'profiles', []);
    await set('kind', 'lastfm-user');
    expect(el.textContent).toContain('Connect Last.fm in Settings, Integrations first.');
    await set('kind', 'listenbrainz-user');
    await set('value', 'sam');
    await set('items', 'albums');
    await set('period', 'month');
    await press('Add List');
    expect(await answer('POST', 'settings/lists', view())).toMatchObject({
      name: 'Top albums of sam on ListenBrainz, last month',
      source: { kind: 'listenbrainz-user', username: 'sam', items: 'albums', period: 'month' },
    });
  });

  it('never sends an address it does not know', async () => {
    const source = { kind: 'address' as const, host: 'lists.example', items: 'artists' as const };
    const { el, press, answer } = await lists(view([list({ source })]));
    await press('Turn off Mine');
    expect(await answer('PUT', 'settings/lists/a1', view([list({ source })]))).toMatchObject({ enabled: false, source: { kind: 'address', items: 'artists' } });
    await press('Edit Mine');
    await answer('GET', 'profiles', []);
    expect(el.textContent).toContain('keep the saved address at lists.example');
    await press('Save');
    expect(await answer('PUT', 'settings/lists/a1', view([list({ source })]))).toMatchObject({ source: { kind: 'address', items: 'artists' } });
  });

  it('takes answers about suggestions and what was not found', async () => {
    const start = list({
      suggestions: [{ kind: 'artist', mbid: MBID, name: 'Alpha', artistName: null, note: null }],
      notFound: [{ key: 'artist:twin', kind: 'artist', name: 'Twin', artistName: null }],
    });
    const { el, press, answer } = await lists(view([start]));
    await press('Never add Alpha');
    expect(await answer('POST', 'settings/lists/a1/suggestions', view([{ ...start, suggestions: [] }]))).toEqual({ mbid: MBID, action: 'exclude' });
    await press('Find Twin');
    await press('Search');
    const artist = { mbid: MBID, name: 'Twin', disambiguation: 'the loud one', genres: [], imageUrl: null, inLibrary: false };
    const found: SearchResponse = { query: 'Twin', top: { kind: 'artist', artist, albumCount: null, albumsInLibrary: null }, albums: [], artists: [] };
    await answer('GET', 'search?q=Twin', found);
    expect(el.textContent).toContain('the loud one');
    await press('Add This Twin, Artist, the loud one');
    expect(await answer('POST', 'settings/lists/a1/not-found', view([list({ leftOut: 1 })]))).toEqual({ key: 'artist:twin', mbid: MBID });
    await press('Bring Back');
    await answer('DELETE', 'settings/lists/a1/not-found', view([list()]));
    expect(el.textContent).not.toContain('Not found');
  });

  it('shows what was added, and by what', async () => {
    const { el } = await lists(
      view([list({ error: 'MusicBrainz is busy. Try again shortly.' })], {
        history: [
          { kind: 'artist', mbid: MBID, name: 'Alpha', artistName: null, at: new Date().toISOString(), list: 'Mine' },
          { kind: 'album', mbid: MBID, name: 'New One', artistName: 'Beta', at: new Date().toISOString(), list: null },
        ],
      }),
    );
    expect(el.querySelector('.error')?.textContent).toContain('MusicBrainz is busy');
    expect(el.querySelector('section .rows')?.textContent).toContain('New One by Beta');
    expect(el.querySelector('section .rows')?.textContent).toContain('found in an update from MusicBrainz');
  });
});

describe('Settings, Lists, Never added', () => {
  it('shows why something is there, and lets lists add it again', async () => {
    const at = new Date().toISOString();
    const { el, press, answer } = await render(ListExclusionsSettings, 'settings/lists/exclusions', {
      exclusions: [{ kind: 'artist', mbid: MBID, name: 'Alpha', artistName: null, reason: 'removed', at }],
      blockedInDiscover: 2,
    });
    expect(el.textContent).toContain('Removed from the library just now');
    expect(el.textContent).toContain('2 artists blocked in Discover');
    await press('Allow Alpha');
    await answer('DELETE', `settings/lists/exclusions/${MBID}`, { exclusions: [], blockedInDiscover: 0 });
    expect(el.textContent).toContain('Nothing here yet');
  });
});
