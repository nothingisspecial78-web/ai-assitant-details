import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { logger } from '../config.ts';
import type { Embedder } from '../../core/providers/rag/embedder.ts';
import { chunkMarkdown } from '../../core/providers/rag/chunker.ts';
import type { VectorStore } from '../../core/providers/rag/store.ts';
import type { ResponseCache } from '../../core/security/limits.ts';
import { getRegisteredKitAdapter } from '../auth.ts';

const IngestBodySchema = z.object({
  appId: z.string().min(1).optional(),
  docs: z
    .array(
      z.object({
        source: z.string().min(1),
        content: z.string().min(1),
        visibility: z.enum(['all', 'manager', 'admin']).optional(),
      })
    )
    .optional(),
});

export function createIngestRouter(params: {
  embedder: Embedder;
  vectorStore: VectorStore;
  cache: ResponseCache;
}): Router {
  const router = Router();

  router.post('/', async (req: Request, res: Response) => {
    const parsed = IngestBodySchema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid ingest request.' });
      return;
    }

    const adapter = getRegisteredKitAdapter(parsed.data.appId);
    const appId = parsed.data.appId || adapter?.app?.id || 'default-app';

    try {
      const rawDocs =
        parsed.data.docs ||
        (adapter?.knowledge || []).map((k, idx) => ({
          source: k.id || `knowledge_${idx + 1}.md`,
          content: `${k.title}\n\n${k.content}`,
          visibility: 'all' as const,
        }));

      await params.vectorStore.deleteAppChunks(appId);
      const allChunks = rawDocs.flatMap((doc) =>
        chunkMarkdown({
          appId,
          source: doc.source,
          markdown: doc.content,
          visibility: doc.visibility,
        })
      );

      if (allChunks.length > 0) {
        const embeddings = await params.embedder.embed(allChunks.map((c) => c.content));
        const embedded = allChunks.map((c, idx) => ({ ...c, embedding: embeddings[idx] || [] }));
        await params.vectorStore.upsertChunks(appId, embedded);
      }

      params.cache.clearForApp(appId);
      logger.info({ appId, docsCount: rawDocs.length, chunksCount: allChunks.length }, 'Ingested app docs');
      res.json({ ok: true, results: [{ appId, docsCount: rawDocs.length, chunksCount: allChunks.length }] });
    } catch (err) {
      logger.error({ err }, 'Ingestion failed');
      res.status(500).json({ error: 'Document ingestion failed.' });
    }
  });

  return router;
}
