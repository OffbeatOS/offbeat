import type { ListItemKind, ListMode, ListSource, ListSourceView, MonitorChoice } from '@offbeat/shared';

export type SourceKind = ListSource['kind'];

export const SOURCES: { kind: SourceKind; label: string }[] = [
  { kind: 'lastfm-user', label: 'Last.fm user' },
  { kind: 'lastfm-tag', label: 'Last.fm tag' },
  { kind: 'lastfm-chart', label: 'Last.fm chart' },
  { kind: 'listenbrainz-user', label: 'ListenBrainz user' },
  { kind: 'listenbrainz-playlist', label: 'ListenBrainz playlist' },
  { kind: 'musicbrainz-collection', label: 'MusicBrainz collection' },
  { kind: 'musicbrainz-series', label: 'MusicBrainz series' },
  { kind: 'address', label: 'Plain list from an address' },
  { kind: 'text', label: 'Plain list, typed or pasted' },
];

const PERIOD = { week: 'last week', month: 'last month', year: 'last year', all: 'all time' };
export const PERIODS = [
  { value: 'week', label: 'Last week' },
  { value: 'month', label: 'Last month' },
  { value: 'year', label: 'Last year' },
  { value: 'all', label: 'All time' },
] as const;

export const MODES: { value: ListMode; label: string }[] = [
  { value: 'monitor', label: 'Add and monitor' },
  { value: 'add', label: 'Add without monitoring' },
  { value: 'suggest', label: 'Only suggest, I decide' },
];

export const MONITOR: { value: MonitorChoice; label: string }[] = [
  { value: 'latest', label: 'The latest album' },
  { value: 'all', label: 'All albums' },
  { value: 'future', label: 'Only future albums' },
];

/** Where a list comes from, in a few words. */
export function describeSource(source: ListSourceView): string {
  switch (source.kind) {
    case 'lastfm-user':
      if (source.items === 'loved') return `Artists of the tracks ${source.username} loved on Last.fm`;
      return `Top ${source.items} of ${source.username} on Last.fm, ${PERIOD[source.period]}`;
    case 'lastfm-tag':
      return `Top ${source.items} tagged ${source.tag} on Last.fm`;
    case 'lastfm-chart':
      return 'Top artists on Last.fm';
    case 'listenbrainz-user':
      return `Top ${source.items} of ${source.username} on ListenBrainz, ${PERIOD[source.period]}`;
    case 'listenbrainz-playlist':
      return `${source.items === 'artists' ? 'Artists' : 'Albums'} of a ListenBrainz playlist`;
    case 'musicbrainz-collection':
      return 'A MusicBrainz collection';
    case 'musicbrainz-series':
      return 'A MusicBrainz series';
    case 'address':
      return `Plain list of ${source.items} from ${source.host}`;
    case 'text':
      return `Plain list of ${source.items}`;
  }
}

/** "Geogaddi by Boards of Canada", or just an artist's name. */
export const itemName = ({ name, artistName }: { name: string; artistName: string | null }) => (artistName ? `${name} by ${artistName}` : name);

export const itemLink = ({ kind, mbid }: { kind: ListItemKind; mbid: string }) => [`/${kind}`, mbid];
