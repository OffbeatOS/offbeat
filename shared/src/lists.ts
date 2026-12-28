import type { MonitorChoice } from './music.js';

export type ListItemKind = 'artist' | 'album';
export type ListPeriod = 'week' | 'month' | 'year' | 'all';

/** Where a list comes from. `items` is what to take from a source that has both. */
export type ListSource =
  | { kind: 'lastfm-user'; username: string; items: 'artists' | 'albums' | 'loved'; period: ListPeriod }
  | { kind: 'lastfm-tag'; tag: string; items: 'artists' | 'albums' }
  | { kind: 'lastfm-chart' }
  | { kind: 'listenbrainz-user'; username: string; items: 'artists' | 'albums'; period: ListPeriod }
  | { kind: 'listenbrainz-playlist'; playlist: string; items: 'artists' | 'albums' }
  | { kind: 'musicbrainz-collection'; collection: string }
  | { kind: 'musicbrainz-series'; series: string }
  /** The address may hold a secret, so it is never sent back. Left out in a change, the saved one stays. */
  | { kind: 'address'; url?: string; items: 'artists' | 'albums' }
  | { kind: 'text'; text: string; items: 'artists' | 'albums' };

/** A source as the browser gets it: an address only shows its host. */
export type ListSourceView = Exclude<ListSource, { kind: 'address' }> | { kind: 'address'; host: string; items: 'artists' | 'albums' };

/** Add and look for it, add it without looking for it, or put it up for approval. */
export type ListMode = 'monitor' | 'add' | 'suggest';

export interface ListOptions {
  name: string;
  enabled: boolean;
  mode: ListMode;
  /** Which albums of an added artist to monitor. An added album is monitored by itself. */
  monitorAlbums: MonitorChoice;
  /** For artists the list adds; null uses the qualities in Settings, Library. */
  profileId: number | null;
  /** Where music of artists the list adds goes; null lets Offbeat choose. */
  rootFolderId: number | null;
  /** Put what is added in line for a search. Without it, the schedule gets there in its own time. */
  search: boolean;
  /** Most artists and albums added, or suggested, each time the list is checked. */
  maxPerRun: number;
  every: 'day' | 'week';
}

/** `POST /settings/lists` and `PUT /settings/lists/:id`. Both answer with ListsView. */
export interface ListRequest extends ListOptions {
  source: ListSource;
}

export interface ListSuggestion {
  kind: ListItemKind;
  /** Artist, or release group. */
  mbid: string;
  name: string;
  artistName: string | null;
  /** Something to know before adding it. */
  note: string | null;
}

/** Something on the list that could not be matched to MusicBrainz with certainty. */
export interface ListNotFound {
  key: string;
  kind: ListItemKind;
  name: string;
  artistName: string | null;
}

export interface ListView extends ListOptions {
  id: string;
  source: ListSourceView;
  state: 'waiting' | 'running' | 'idle';
  lastRunAt: string | null;
  /** Null while it is off. */
  nextRunAt: string | null;
  /** Why the last check did not finish. */
  error: string | null;
  /** How many of the list the last check did not get to, because it had added enough. */
  left: number;
  suggestions: ListSuggestion[];
  notFound: ListNotFound[];
  /** How many entries people chose to leave out. */
  leftOut: number;
}

/** Something that was added to the library without a person choosing it. */
export interface ListHistoryItem {
  kind: ListItemKind;
  mbid: string;
  name: string;
  artistName: string | null;
  at: string;
  /** The list's name then; null for a new album that an update from MusicBrainz brought. */
  list: string | null;
}

/** `GET /settings/lists` (admins, like everything here). */
export interface ListsView {
  lists: ListView[];
  history: ListHistoryItem[];
  /** Whether Last.fm is connected, which its lists need. */
  lastfm: boolean;
  rootFolders: { id: number; path: string }[];
}

/** `POST /settings/lists/preview`. `id` is the list being changed, if any. */
export interface ListPreviewRequest {
  id?: string;
  source: ListSource;
  maxPerRun: number;
}

export type ListPreviewState =
  | 'new'
  | 'in-library'
  /** Taken out of the library, excluded by hand, or blocked by someone in Discover. */
  | 'excluded'
  | 'not-found'
  /** Its name was not looked up yet: that takes a second each. */
  | 'unchecked';

export interface ListPreviewItem {
  kind: ListItemKind;
  name: string;
  artistName: string | null;
  state: ListPreviewState;
  /** Whether the first check would add it. */
  first: boolean;
}

export interface ListPreview {
  /** Everything on the list. */
  total: number;
  /** The start of it. */
  items: ListPreviewItem[];
}

/** `POST /settings/lists/:id/suggestions`. Answers with ListsView. */
export interface ListSuggestionRequest {
  mbid: string;
  /** `exclude` keeps every list from bringing it up again. */
  action: 'add' | 'exclude';
}

/** `POST /settings/lists/:id/not-found`: adds the match somebody chose, or with null leaves the entry out. Answers with ListsView. */
export interface ListResolveRequest {
  key: string;
  mbid: string | null;
}
// `DELETE /settings/lists/:id/not-found` asks about the entries that were left out again. Answers with ListsView.
// `POST /settings/lists/:id/check` checks a list now (202, with ListsView). `DELETE /settings/lists/:id` answers with ListsView.

export interface ListExclusion {
  kind: ListItemKind;
  mbid: string;
  name: string;
  artistName: string | null;
  /** Removed from the library, or excluded by hand. */
  reason: 'removed' | 'excluded';
  at: string;
}

/** `GET`, `POST` (ListExclusionRequest), and `DELETE /settings/lists/exclusions/:mbid`. */
export interface ListExclusionsView {
  exclusions: ListExclusion[];
  /** Artists people blocked in Discover, which lists leave out too. */
  blockedInDiscover: number;
}

export type ListExclusionRequest = Pick<ListExclusion, 'kind' | 'mbid' | 'name' | 'artistName'>;
