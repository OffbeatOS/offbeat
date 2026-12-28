import type { ReleaseFile } from '../../downloads/release-file.js';
import { torrentFile } from '../../indexers/torrent-file.js';
import type { IndexerPost } from '../../indexers/source.js';
import { NewznabClient, NewznabError, type NewznabPost, attributesOf } from '../newznab/client.js';
import { type XmlNode, textOf } from '../newznab/xml.js';

/**
 * One torrent site, through the Torznab API that Jackett and Prowlarr offer for each site they
 * know: Newznab, with torrents and how many people share them.
 */
export class TorznabClient extends NewznabClient {
  protected override readonly api = 'Torznab';
  /** Jackett signs in to a site first when it has to, which takes a while. */
  protected override readonly defaultTimeoutMs = 60_000;

  /** The .torrent file or magnet link of a post. */
  override file(post: Pick<IndexerPost, 'downloadUrl' | 'magnetUrl'>): Promise<ReleaseFile> {
    const { name } = this.options;
    return torrentFile(
      post,
      (address) => this.download(address),
      (why) => new NewznabError(why === 'none' ? `${name} gave no download for this release` : `${name} did not send a torrent for this release. Choose another.`),
    );
  }

  protected override toPost(item: XmlNode): NewznabPost[] {
    const extra = attributesOf(item);
    const seeders = extra.get('seeders')?.trim() ?? '';
    const hash = extra.get('infohash')?.trim().toLowerCase();
    return super.toPost(item).map((post) => ({
      ...post,
      sizeBytes: post.sizeBytes ?? (Number(textOf(item, 'size')) || null),
      seeders: /^\d+$/.test(seeders) ? Number(seeders) : null,
      magnetUrl: extra.get('magneturl') || null,
      infoHash: hash || null,
    }));
  }
}
