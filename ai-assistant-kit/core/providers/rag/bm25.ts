import MiniSearch from 'minisearch';
import { tokenizeForEmbedding } from './embedder.ts';

export interface Bm25Document {
  id: string;
  title?: string;
  source?: string;
  content: string;
}

export interface HybridCandidateScore {
  id: string;
  denseScore: number;
  bm25Score: number;
  routeBoost?: number;
}

const RRF_K = 60;

/**
 * Computes normalized BM25+ lexical relevance scores in `[0, 1]` using `MiniSearch`,
 * boosting matches inside titles and route sources with prefix & fuzzy tolerance.
 */
export function computeBm25Scores(
  query: string,
  documents: Bm25Document[],
  extraSynonyms: Array<[RegExp, string[]]> = []
): Map<string, number> {
  const scores = new Map<string, number>();
  if (documents.length === 0) return scores;

  for (const doc of documents) {
    scores.set(doc.id, 0);
  }

  const queryTokens = Array.from(new Set(tokenizeForEmbedding(query, extraSynonyms)));
  if (queryTokens.length === 0) {
    return scores;
  }

  const miniSearch = new MiniSearch<Bm25Document>({
    idField: 'id',
    fields: ['title', 'source', 'content'],
    tokenize: (text) => tokenizeForEmbedding(text, extraSynonyms),
    processTerm: (term) => term || null,
    searchOptions: {
      boost: { title: 3, source: 2, content: 1 },
      prefix: true,
      fuzzy: 0.2,
      combineWith: 'OR',
      bm25: { k: 1.5, b: 0.75, d: 0.5 },
    },
  });

  miniSearch.addAll(
    documents.map((doc) => ({
      id: doc.id,
      title: doc.title || '',
      source: doc.source || '',
      content: doc.content || '',
    }))
  );

  const hits = miniSearch.search(queryTokens.join(' '));
  let maxRaw = 0;
  for (const hit of hits) {
    if (hit.score > maxRaw) maxRaw = hit.score;
  }
  if (maxRaw <= 0) return scores;

  for (const hit of hits) {
    scores.set(String(hit.id), Math.min(1, hit.score / maxRaw));
  }
  return scores;
}

/**
 * Combines Dense Cosine similarity and MiniSearch BM25 lexical relevance via
 * weighted Reciprocal Rank Fusion (RRF) plus direct similarity blend.
 */
export function fuseHybridRrfScores(candidates: HybridCandidateScore[]): Map<string, number> {
  const fused = new Map<string, number>();
  if (candidates.length === 0) return fused;

  const byDense = [...candidates].sort((a, b) => b.denseScore - a.denseScore);
  const byBm25 = [...candidates].sort((a, b) => b.bm25Score - a.bm25Score);

  const denseRank = new Map<string, number>();
  const bm25Rank = new Map<string, number>();
  byDense.forEach((c, i) => denseRank.set(c.id, i + 1));
  byBm25.forEach((c, i) => bm25Rank.set(c.id, i + 1));

  // Normalize RRF ceiling (top-1 in both) to scale cleanly alongside minScore thresholds
  const maxRrf = 1 / (RRF_K + 1) + 1 / (RRF_K + 1);

  for (const c of candidates) {
    const rDense = denseRank.get(c.id) || candidates.length;
    const rBm25 = bm25Rank.get(c.id) || candidates.length;
    const rrfNorm = (0.55 / (RRF_K + rDense) + 0.45 / (RRF_K + rBm25)) / (maxRrf / 2);
    const directBlend = 0.5 * Math.max(0, c.denseScore) + 0.5 * Math.max(0, c.bm25Score);
    const bonus = c.routeBoost || 0;
    const finalScore = Math.min(1, 0.45 * rrfNorm + 0.55 * directBlend + bonus);
    fused.set(c.id, finalScore);
  }
  return fused;
}
