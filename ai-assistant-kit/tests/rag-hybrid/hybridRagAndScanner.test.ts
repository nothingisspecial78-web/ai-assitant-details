import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { templateAdapter } from '../../adapter/app.config.TEMPLATE.ts';
import { createEmbedder } from '../../core/providers/rag/embedder.ts';
import { allowedVisibilitiesForScope, retrieveForQuery } from '../../core/providers/rag/retriever.ts';
import { InMemoryVectorStore } from '../../core/providers/rag/store.ts';
import { buildComprehensiveAppKnowledgeDocs } from '../../core/rag/featureKnowledgeBuilder.ts';
import { scanHostAppCodebase } from '../../scanner/codebaseFeatureScanner.ts';
import { loadConfig } from '../../server/config.ts';
import { clearIngestionState, ensureAdapterKnowledgeIngested } from '../../server/rag/ensureIngested.ts';

test('Hybrid Dense+BM25 RRF RAG retrieves What/Where/Who/How/Alternatives and gates visibility by role', async () => {
  clearIngestionState('rag-test-app');
  const adapter = {
    ...templateAdapter,
    app: {
      ...templateAdapter.app,
      id: 'rag-test-app',
      name: 'Campus Portal',
      shortDescription: 'Multi-tenant campus finance & reporting portal',
    },
    pages: [
      {
        pageId: 'reports',
        route: '/reports',
        pageName: 'Financial Reports',
        title: 'Financial Reports & Export Center',
        description: 'Generate downloadable Excel, CSV, and PDF statements for your sector.',
        whereLocated: 'Left sidebar -> Reports (/reports)',
        roles: ['ADMIN', 'SUPER_ADMIN'],
        howToUse: ['Open /reports', 'Select format Excel or PDF', 'Click Download Report'],
        alternativeMethods: ['Say "Export ledger to Excel" directly in AI chat'],
      },
      {
        pageId: 'super-ops',
        route: '/super-admin/audit',
        pageName: 'Super Admin Audit',
        description: 'Platform-wide audit stream across all organizations.',
        roles: ['SUPER_ADMIN'],
      },
    ],
  };

  const embedder = createEmbedder(loadConfig({ openRouterApiKey: '', geminiApiKey: '' }));
  const store = new InMemoryVectorStore();

  const firstIngest = await ensureAdapterKnowledgeIngested({
    appId: 'rag-test-app',
    adapter,
    embedder,
    vectorStore: store,
  });
  assert.ok(firstIngest.chunksCount > 0);

  // Second call on same adapter must reuse fingerprint cache cleanly (serverless optimization)
  const secondIngest = await ensureAdapterKnowledgeIngested({
    appId: 'rag-test-app',
    adapter,
    embedder,
    vectorStore: store,
  });
  assert.equal(secondIngest.skipped, true);

  // Admin asks where to export reports & alternatives -> matches Financial Reports card
  const adminRetrieval = await retrieveForQuery({
    profile: {
      appId: 'rag-test-app',
      displayName: 'Campus Portal',
      systemPrompt: 'Help',
      languages: ['en'],
      refusalMessage: 'Refused',
      retrieval: { topK: 4, minScore: 0.15 },
      tools: [],
      customTools: [],
      api: { baseUrl: '' },
      auth: { mode: 'hybrid' },
      corsOrigins: ['*'],
      templates: [],
    },
    question: 'Where is financial report download and are there alternative ways?',
    embedder,
    store,
    scope: { role: 'ADMIN', canonicalRole: 'ADMIN', userId: 'adm-1', organizationId: 'org-1' },
  });

  assert.equal(adminRetrieval.refused, false);
  assert.ok(
    adminRetrieval.chunks.some((c) => c.source === 'page:/reports' && c.content.includes('Alternative Methods'))
  );
  // Admin must NOT retrieve super_admin-only page
  assert.ok(!adminRetrieval.chunks.some((c) => c.source === 'page:/super-admin/audit'));

  // Visibility matrix check
  assert.ok(allowedVisibilitiesForScope({ role: 'SUPER_ADMIN', userId: 'sa' }).includes('super_admin'));
  assert.ok(!allowedVisibilitiesForScope({ role: 'USER', userId: 'u1' }).includes('admin'));
  assert.ok(!allowedVisibilitiesForScope({ role: 'PUBLIC', userId: 'g' }).includes('user'));

  // Knowledge builder includes explicit Alternative Methods cleanly
  const builtDocs = buildComprehensiveAppKnowledgeDocs(adapter);
  assert.ok(builtDocs.some((d) => d.source === 'page:/reports' && d.content.includes('/reports')));
});

test('Codebase Feature Scanner extracts routes, buttons, data-ai-id anchors, roles, and Supabase tables', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aia-scan-'));
  try {
    const reportsDir = path.join(tmpDir, 'src', 'app', 'reports');
    fs.mkdirSync(reportsDir, { recursive: true });
    fs.writeFileSync(
      path.join(reportsDir, 'page.tsx'),
      `
      export default function ReportsPage() {
        const fetchRows = () => supabase.from('fee_receipts').select('*');
        return (
          <main>
            <h1>Collection Reports</h1>
            <button data-ai-id="export-excel-btn">Export Excel</button>
            <button data-guide-id="download-pdf-btn">Download PDF</button>
          </main>
        );
      }
      `,
      'utf8'
    );

    const inventory = scanHostAppCodebase(tmpDir);
    assert.equal(inventory.routes.length, 1);
    assert.equal(inventory.routes[0]!.route, '/reports');
    assert.equal(inventory.routes[0]!.title, 'Collection Reports');
    assert.ok(inventory.tables.includes('fee_receipts'));
    assert.ok(inventory.features[0]!.dataAiIds?.includes('export-excel-btn'));
    assert.ok(inventory.features[0]!.alternativeMethods && inventory.features[0]!.alternativeMethods.length > 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
