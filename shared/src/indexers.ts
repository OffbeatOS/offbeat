/** An indexer added in Offbeat. The key itself never leaves the server; only its last four characters. */
export interface IndexerView {
  id: string;
  kind: 'newznab';
  name: string;
  url: string;
  keyEnding: string;
  /** Newznab category numbers; 3000 is all music. */
  categories: number[];
  enabled: boolean;
  /** 1 to 50. When several indexers have the same post, the lowest number is used. */
  priority: number;
  /** Set while Offbeat leaves it alone, after a limit or repeated failures. */
  paused: { until: string; reason: string } | null;
}

/** `GET /settings/indexers`, and the answer to every change. */
export interface IndexersView {
  indexers: IndexerView[];
  /** The regular check for new posts. */
  newPosts: { checkedAt: string | null; error: string | null };
}

/** `POST /settings/indexers` and `PUT /settings/indexers/:id`. Checked with the indexer before it is saved. */
export interface IndexerRequest {
  name: string;
  url: string;
  /** Leave out to keep the saved key (only when the address stays the same). */
  apiKey?: string;
  categories: number[];
  enabled: boolean;
  priority: number;
}

/** `POST /settings/indexers/test`. Saves nothing. */
export interface IndexerTestRequest extends IndexerRequest {
  /** A saved indexer, to test it with its saved key. */
  id?: string;
}

export interface IndexerCategory {
  id: number;
  name: string;
}

export interface IndexerTestResult {
  /** Whether it has any posts in the chosen categories. */
  hasPosts: boolean;
  /** Its music categories; empty when it does not say. */
  categories: IndexerCategory[];
}
