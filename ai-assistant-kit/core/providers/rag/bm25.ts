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

const BM25_K1 = 1.5;
const BM25_B = 0.75;
const RRF_K = 60;

/**
 * Computes normalized BM25 lexical relevance scores in `[0, 1]` across a set of documents,
 * boosting matches inside titles, route sources, and headings.
 */
export function computeBm25Scores(
  query: string,
  documents: Bm25Document[],
  extraSynonyms: Array<[RegExp, string[]]> = []
): Map<string, number> {
  const scores = new Map<string, number>();
  if (documents.length === 0) return scores;

  const queryTokens = Array.from(new Set(tokenizeForEmbedding(query, extraSynonyms)));
  if (queryTokens.length === 0) {
    for (const doc of documents) scores.set(doc.id, 0);
    return scores;
  }

  const docTokenLists = documents.map((doc) => {
    const weightedHeader = `${doc.title || ''} ${doc.source || ''}`.trim();
    // Weight title/source tokens twice by appending them cleanly before tokenization
    const combined = weightedHeader ? `${weightedHeader} ${weightedHeader} ${doc.content}` : doc.content;
    const tokens = tokenizeForEmbedding(combined, extraSynonyms);
    const tf = new Map<string, number>();
    for (const tok of tokens) {
      tf.set(tok, (tf.get(tok) || 0) + 1);
    }
    return { id: doc.id, length: Math.max(1, tokens.length), tf };
  });

  const N = docTokenLists.length;
  const avgDl = docTokenLists.reduce((sum, d) => sum + d.length, 0) / Math.max(1, N);

  const df = new Map<string, number>();
  for (const qt of queryTokens) {
    let count = 0;
    for (const d of docTokenLists) {
      if ((d.tf.get(qt) || 0) > 0) count += 1;
    }
    df.set(qt, count);
  }

  let maxRaw = 0;
  const rawMap = new Map<string, number>();
  for (const d of docTokenLists) {
    let raw = 0;
    for (const qt of queryTokens) {
      const termFreq = d.tf.get(qt) || 0;
      if (termFreq === 0) continue;
      const docFreq = df.get(qt) || 0;
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
      const denom = termFreq + BM25_K1 * (1 - BM25_B + BM25_B * (d.length / avgDl));
      raw += idf * ((termFreq * (BM25_K1 + 1)) / denom);
    }
    if (raw > maxRaw) maxRaw = raw;
    rawMap.set(d.id, raw);
  }

  for (const [id, raw] of rawMap.entries()) {
    scores.set(id, maxRaw > 0 ? Math.min(1, raw / maxRaw) : 0);
  }
  return scores;
}

/**
 * Combines Dense Cosine similarity and BM25 lexical relevance via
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
