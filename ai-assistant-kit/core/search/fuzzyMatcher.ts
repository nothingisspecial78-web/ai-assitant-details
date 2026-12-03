import Fuse, { type FuseOptionKey, type FuseResultMatch } from 'fuse.js';

export interface FuzzySearchOptions<T> {
  keys: FuseOptionKey<T>[];
  threshold?: number;
  limit?: number;
  ignoreLocation?: boolean;
  minMatchCharLength?: number;
  useTokenSearch?: boolean;
}

export interface FuzzyMatchItem<T> {
  item: T;
  /** Fuse distance score (`0` = exact match, `1` = no match). */
  distance: number;
  /** Inverted relevance score (`1` = exact match, `0` = no match). */
  score: number;
  matches?: ReadonlyArray<FuseResultMatch>;
}

/**
 * Shared weighted fuzzy matcher backed by `fuse.js` (Bitap / TF-IDF token search).
 * Used across page navigation disambiguation, guide search, and clarification matching.
 */
export function fuzzySearchItems<T>(
  query: string,
  items: ReadonlyArray<T>,
  options: FuzzySearchOptions<T>
): FuzzyMatchItem<T>[] {
  const cleanQuery = query.trim();
  if (!cleanQuery || items.length === 0) return [];

  const fuse = new Fuse(items, {
    keys: options.keys,
    includeScore: true,
    includeMatches: true,
    shouldSort: true,
    ignoreLocation: options.ignoreLocation ?? true,
    ignoreDiacritics: true,
    threshold: options.threshold ?? 0.42,
    minMatchCharLength: options.minMatchCharLength ?? 2,
    useTokenSearch: options.useTokenSearch ?? false,
  });

  const results = fuse.search(cleanQuery, {
    ...(typeof options.limit === 'number' && options.limit > 0 ? { limit: options.limit } : {}),
  });

  return results.map((res) => {
    const dist = typeof res.score === 'number' && Number.isFinite(res.score) ? res.score : 0.5;
    return {
      item: res.item,
      distance: dist,
      score: Math.max(0, Math.min(1, 1 - dist)),
      matches: res.matches,
    };
  });
}
