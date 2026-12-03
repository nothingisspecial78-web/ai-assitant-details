import crypto from 'node:crypto';
import type { AssistantKitAdapter } from '../../adapter/contract.ts';
import { buildComprehensiveAppKnowledgeDocs } from '../../core/rag/featureKnowledgeBuilder.ts';
import { chunkMarkdown } from '../../core/providers/rag/chunker.ts';
import type { Embedder } from '../../core/providers/rag/embedder.ts';
import type { VectorStore } from '../../core/providers/rag/store.ts';
import { logger } from '../config.ts';
import {
  buildIntrospectedSchemaKnowledgeDocs,
  introspectSupabaseSchema,
} from '../db/supabaseIntrospector.ts';

interface AppIngestionState {
  fingerprint: string;
  ingestedAtMs: number;
  chunksCount: number;
  inFlight?: Promise<{ chunksCount: number; skipped: boolean }>;
}

const INGESTION_STATE = new Map<string, AppIngestionState>();

/** Resets cached ingestion state (useful in tests or manual /ingest reloads). */
export function clearIngestionState(appId?: string): void {
  if (appId) {
    INGESTION_STATE.delete(appId);
  } else {
    INGESTION_STATE.clear();
  }
}

/**
 * Awaited, idempotent knowledge + schema ingestion safe for both long-running Node servers
 * and stateless Vercel serverless cold starts. Uses a deterministic content fingerprint to skip
 * redundant re-embedding on subsequent requests once chunks are already indexed.
 */
export async function ensureAdapterKnowledgeIngested(params: {
  appId: string;
  adapter?: AssistantKitAdapter;
  embedder: Embedder;
  vectorStore: VectorStore;
  supabaseUrl?: string;
  supabaseServiceRoleKey?: string;
  forceRefresh?: boolean;
}): Promise<{ chunksCount: number; skipped: boolean }> {
  const { appId, adapter, embedder, vectorStore, forceRefresh } = params;
  if (!adapter) {
    return { chunksCount: 0, skipped: true };
  }

  const existing = INGESTION_STATE.get(appId);
  if (!forceRefresh && existing?.inFlight) {
    return existing.inFlight;
  }

  const run = (async (): Promise<{ chunksCount: number; skipped: boolean }> => {
    try {
      const schema = await introspectSupabaseSchema({
        supabaseUrl: params.supabaseUrl,
        supabaseServiceRoleKey: params.supabaseServiceRoleKey,
        supabaseConfig: adapter.supabase,
      });

      const schemaDocs = buildIntrospectedSchemaKnowledgeDocs(
        schema,
        adapter.app.name || appId
      );
      const docs = buildComprehensiveAppKnowledgeDocs(adapter, schemaDocs);

      const fingerprint = crypto
        .createHash('sha256')
        .update(JSON.stringify(docs.map((d) => `${d.source}::${d.visibility}::${d.content}`)))
        .digest('hex')
        .slice(0, 16);

      if (!forceRefresh && existing && existing.fingerprint === fingerprint) {
        const currentCount = await vectorStore.count(appId);
        if (currentCount > 0) {
          return { chunksCount: currentCount, skipped: true };
        }
      }

      const chunks = docs.flatMap((doc) =>
        chunkMarkdown({
          appId,
          source: doc.source,
          markdown: doc.content,
          visibility: doc.visibility,
        })
      );

      if (chunks.length === 0) {
        INGESTION_STATE.set(appId, { fingerprint, ingestedAtMs: Date.now(), chunksCount: 0 });
        return { chunksCount: 0, skipped: false };
      }

      const embeddings = await embedder.embed(
        chunks.map((c) => `${c.heading}\n${c.content}`)
      );

      await vectorStore.deleteAppChunks(appId);
      await vectorStore.upsertChunks(
        appId,
        chunks.map((c, idx) => ({
          ...c,
          embedding: embeddings[idx] || [],
        }))
      );

      INGESTION_STATE.set(appId, {
        fingerprint,
        ingestedAtMs: Date.now(),
        chunksCount: chunks.length,
      });
      return { chunksCount: chunks.length, skipped: false };
    } catch (err) {
      logger.warn({ err, appId }, 'Ensure knowledge ingestion failed gracefully');
      return { chunksCount: 0, skipped: false };
    }
  })();

  INGESTION_STATE.set(appId, {
    fingerprint: existing?.fingerprint || '',
    ingestedAtMs: existing?.ingestedAtMs || 0,
    chunksCount: existing?.chunksCount || 0,
    inFlight: run,
  });

  try {
    return await run;
  } finally {
    const cur = INGESTION_STATE.get(appId);
    if (cur && cur.inFlight === run) {
      delete cur.inFlight;
    }
  }
}
