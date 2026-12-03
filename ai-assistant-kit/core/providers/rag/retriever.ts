import type { AppProfile, ChunkVisibility, RetrievedChunk, RightClickContext, SourceCitation } from '../../schemas.ts';
import { resolveCanonicalRole, type AccessScope } from '../../security/scope.ts';
import { chunkMarkdown } from './chunker.ts';
import type { Embedder } from './embedder.ts';
import type { EmbeddedChunk, VectorStore } from './store.ts';

export interface ProfileDocsProvider {
  getDocs(appId: string): Array<{ source: string; content: string }>;
  listProfiles(): AppProfile[];
}

export interface RetrievalOutcome {
  refused: boolean;
  refusalMessage?: string;
  chunks: RetrievedChunk[];
  citations: SourceCitation[];
  topScore: number;
}

export async function ingestAppDocs(params: {
  appId: string;
  profiles: ProfileDocsProvider;
  embedder: Embedder;
  store: VectorStore;
}): Promise<{ appId: string; docsCount: number; chunksCount: number }> {
  const docs = params.profiles.getDocs(params.appId);
  await params.store.deleteAppChunks(params.appId);

  const allChunks = docs.flatMap((doc) =>
    chunkMarkdown({
      appId: params.appId,
      source: doc.source,
      markdown: doc.content,
    })
  );

  if (allChunks.length === 0) {
    return { appId: params.appId, docsCount: docs.length, chunksCount: 0 };
  }

  const embeddings = await params.embedder.embed(
    allChunks.map((c) => `${c.heading}\n${c.content}`)
  );

  const embedded: EmbeddedChunk[] = allChunks.map((chunk, idx) => ({
    ...chunk,
    embedding: embeddings[idx],
  }));

  await params.store.upsertChunks(params.appId, embedded);
  return {
    appId: params.appId,
    docsCount: docs.length,
    chunksCount: embedded.length,
  };
}

export async function ingestAllProfiles(params: {
  profiles: ProfileDocsProvider;
  embedder: Embedder;
  store: VectorStore;
}): Promise<Array<{ appId: string; docsCount: number; chunksCount: number }>> {
  const results: Array<{ appId: string; docsCount: number; chunksCount: number }> = [];
  for (const profile of params.profiles.listProfiles()) {
    const res = await ingestAppDocs({
      appId: profile.appId,
      profiles: params.profiles,
      embedder: params.embedder,
      store: params.store,
    });
    results.push(res);
  }
  return results;
}

export function buildRetrievalQuery(
  question: string,
  context?: RightClickContext,
  contexts?: RightClickContext[]
): string {
  const list = contexts && contexts.length > 0 ? contexts : context ? [context] : [];
  if (list.length === 0) return question;
  const parts: Array<string | undefined> = [question];
  for (const ctx of list) {
    parts.push(
      ctx.selectedText,
      ctx.nearbyLabel,
      ctx.text,
      ctx.routePath?.replace(/[/-]/g, ' ')
    );
  }
  return parts.filter(Boolean).join(' ').trim();
}

/** Resolves document chunk visibility buckets permitted for the given caller scope. */
export function allowedVisibilitiesForScope(scope?: AccessScope): ChunkVisibility[] {
  if (!scope) return ['all', 'public'];
  const canonical = scope.canonicalRole || resolveCanonicalRole(scope.role);
  if (canonical === 'SUPER_ADMIN') {
    return ['all', 'public', 'user', 'manager', 'admin', 'super_admin'];
  }
  if (canonical === 'ADMIN') {
    return ['all', 'public', 'user', 'manager', 'admin'];
  }
  if (canonical === 'SCOPED_MANAGER') {
    return ['all', 'public', 'user', 'manager'];
  }
  if (canonical === 'END_USER') {
    return ['all', 'public', 'user'];
  }
  return ['all', 'public'];
}

export async function retrieveForQuery(params: {
  profile: AppProfile;
  question: string;
  context?: RightClickContext;
  contexts?: RightClickContext[];
  embedder: Embedder;
  store: VectorStore;
  bypassOutOfScopeGuard?: boolean;
  scope?: AccessScope;
  allowedVisibilities?: ChunkVisibility[];
  routePath?: string;
}): Promise<RetrievalOutcome> {
  const queryText = buildRetrievalQuery(params.question, params.context, params.contexts);
  const queryEmbedding = await params.embedder.embedOne(queryText);

  const visibilities = params.allowedVisibilities || allowedVisibilitiesForScope(params.scope);
  const routePath =
    params.routePath ||
    params.context?.routePath ||
    params.contexts?.[0]?.routePath;

  const lowerQ = params.question.toLowerCase();
  const isEntityLookup = /\b(who\s+is|where\s+is|tell\s+me\s+about|how\s+much\s+does|is\s+\S+\s+on\s+leave)\b/i.test(lowerQ);
  const isOnboardingQuery =
    !isEntityLookup &&
    /\b(demo|credential|credentials|password|how\s+(?:do|to|can)|sign\s*in|log\s*in|register|onboarding)\b/i.test(
      lowerQ
    );

  const topK = params.profile.retrieval?.topK ?? 5;
  const minScore = params.profile.retrieval?.minScore ?? 0.22;

  const rawTopAll = await params.store.query({
    appId: params.profile.appId,
    queryEmbedding,
    queryText,
    topK: topK + 4,
    minScore: 0,
    allowedVisibilities: visibilities,
    routePath,
  });

  const rawTop = (
    isOnboardingQuery
      ? rawTopAll
      : rawTopAll.filter((c) => !c.source.toLowerCase().includes('onboarding-demo'))
  ).slice(0, topK);

  const topScore = rawTop.length > 0 ? rawTop[0].score : 0;

  if (!params.bypassOutOfScopeGuard && topScore < minScore) {
    return {
      refused: true,
      refusalMessage: params.profile.refusalMessage,
      chunks: [],
      citations: [],
      topScore,
    };
  }

  const qualifying = rawTop.filter((c) => c.score >= minScore);
  const citations: SourceCitation[] = [];
  const seen = new Set<string>();
  for (const chunk of qualifying) {
    const key = `${chunk.source}::${chunk.heading}`;
    if (!seen.has(key)) {
      seen.add(key);
      citations.push({
        source: chunk.source,
        heading: chunk.heading,
        score: chunk.score,
      });
    }
  }

  return {
    refused: false,
    chunks: qualifying,
    citations,
    topScore,
  };
}
