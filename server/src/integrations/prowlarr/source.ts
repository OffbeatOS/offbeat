import type { ReleaseFile } from '../../downloads/release-file.js';
import { DEFAULT_PRIORITY, type IndexerPost, type IndexerSource } from '../../indexers/source.js';
import type { ProwlarrClient, ProwlarrRelease } from './client.js';

export const PROWLARR = 'prowlarr';

/** Prowlarr as one more place to search. It keeps to the limits of the indexers behind it by itself. */
export class ProwlarrSource implements IndexerSource {
  readonly key = PROWLARR;
  readonly name = 'Prowlarr';
  readonly priority = DEFAULT_PRIORITY;

  constructor(private readonly client: ProwlarrClient) {}

  async search(query: string): Promise<IndexerPost[]> {
    return (await this.client.searchAudio(query)).flatMap(toPost);
  }

  /** Searching for nothing makes Prowlarr answer with each indexer's newest posts. */
  latest(): Promise<IndexerPost[]> {
    return this.search('');
  }

  file(post: IndexerPost): Promise<ReleaseFile> {
    return this.client.file(post);
  }
}

function toPost(release: ProwlarrRelease): IndexerPost[] {
  const { protocol } = release;
  if (protocol !== 'usenet' && protocol !== 'torrent') return [];
  const postedAt = Date.parse(release.publishDate ?? '');
  return [
    {
      source: PROWLARR,
      indexerKey: String(release.indexerId),
      indexer: release.indexer ?? 'Unknown indexer',
      priority: DEFAULT_PRIORITY,
      guid: release.guid,
      title: release.title,
      protocol,
      sizeBytes: release.size || null,
      postedAt: Number.isNaN(postedAt) ? null : postedAt,
      ageDays: release.age ?? null,
      seeders: protocol === 'torrent' ? (release.seeders ?? null) : null,
      downloadUrl: release.downloadUrl ?? null,
      ...(protocol === 'torrent' ? { magnetUrl: release.magnetUrl ?? null, infoHash: release.infoHash?.toLowerCase() || null } : {}),
    },
  ];
}
