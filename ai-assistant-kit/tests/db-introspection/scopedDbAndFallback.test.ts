import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { templateAdapter } from '../../adapter/app.config.TEMPLATE.ts';
import { OrgCreditStore } from '../../core/credits/creditStore.ts';
import {
  clearConversationDatasetMemory,
} from '../../core/engine/datasetState.ts';
import { createScopeToken, type AccessScope } from '../../core/security/scope.ts';
import { resolveSupabaseJwtScope } from '../../server/middleware/supabaseScopeResolver.ts';
import {
  parsePostgrestOpenApiSchema,
} from '../../server/db/supabaseIntrospector.ts';
import {
  executeScopedTableQuery,
  getSuperAdminPlatformAnalytics,
  searchIntrospectedTables,
} from '../../server/db/scopedDbExecutor.ts';
import {
  resolveDeterministicDatabaseQuery,
} from '../../server/db/deterministicQueryResolver.ts';
import { mountAssistantRouter } from '../../server/index.ts';

function makeMockPostgrestFetch(tablesData: Record<string, Array<Record<string, unknown>>>): typeof fetch {
  return (async (input: string | URL | Request, _init?: RequestInit) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl);
    const parts = url.pathname.split('/').filter(Boolean);
    const tableName = parts[parts.length - 1] || '';
    const sourceRows = [...(tablesData[tableName] || [])];

    // Parse basic PostgREST filters (eq, or) cleanly for unit testing isolation
    let filtered = sourceRows;
    for (const [k, v] of url.searchParams.entries()) {
      if (k === 'select' || k === 'limit' || k === 'order') continue;
      if (k === 'or') {
        const inner = v.replace(/^\(/, '').replace(/\)$/, '');
        const clauses = inner.split(',');
        filtered = filtered.filter((row) =>
          clauses.some((clause) => {
            const eqMatch = /^([^.]+)\.eq\.(.+)$/.exec(clause);
            if (eqMatch) {
              return String(row[eqMatch[1]!] ?? '').toLowerCase() === eqMatch[2]!.toLowerCase();
            }
            const ilikeMatch = /^([^.]+)\.ilike\.\*(.+)\*$/.exec(clause);
            if (ilikeMatch) {
              return String(row[ilikeMatch[1]!] ?? '')
                .toLowerCase()
                .includes(ilikeMatch[2]!.toLowerCase());
            }
            return false;
          })
        );
      } else if (v.startsWith('eq.')) {
        const target = v.slice(3).toLowerCase();
        filtered = filtered.filter((row) => String(row[k] ?? '').toLowerCase() === target);
      }
    }

    const limitVal = Number(url.searchParams.get('limit') || 100);
    const sliced = filtered.slice(0, limitVal);
    return new Response(JSON.stringify(sliced), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Content-Range': `0-${Math.max(0, sliced.length - 1)}/${filtered.length}`,
      },
    });
  }) as typeof fetch;
}

const SAMPLE_OPENAPI = {
  definitions: {
    profiles: {
      properties: {
        id: { type: 'string', description: '<pk/>' },
        account_code: { type: 'string' },
        full_name: { type: 'string' },
        email: { type: 'string' },
        role: { type: 'string' },
        sector_id: { type: 'string' },
        plan_tier: { type: 'string' },
        password_hash: { type: 'string' },
      },
    },
    sector_ledger: {
      properties: {
        id: { type: 'integer', description: '<pk/>' },
        user_id: { type: 'string' },
        account_code: { type: 'string' },
        sector_id: { type: 'string' },
        amount: { type: 'number' },
        status: { type: 'string' },
      },
    },
  },
};

const FIXTURE_ROWS: Record<string, Array<Record<string, unknown>>> = {
  profiles: [
    {
      id: 'u-1027',
      account_code: '1027',
      full_name: 'Ameen K.',
      email: 'ameen@example.org',
      role: 'USER',
      sector_id: 'hostel',
      plan_tier: 'free',
      password_hash: 'secret-bcrypt-hash',
    },
    {
      id: 'u-1028',
      account_code: '1028',
      full_name: 'Neha S.',
      email: 'neha@example.org',
      role: 'USER',
      sector_id: 'exam',
      plan_tier: 'free',
      password_hash: 'secret-hash-2',
    },
    {
      id: 'adm-hostel',
      account_code: 'ADM-H',
      full_name: 'Hostel Admin',
      email: 'hostel.admin@example.org',
      role: 'ADMIN',
      sector_id: 'hostel',
      plan_tier: 'premium',
      password_hash: 'secret-hash-3',
    },
    {
      id: 'adm-exam',
      account_code: 'ADM-E',
      full_name: 'Exam Admin',
      email: 'exam.admin@example.org',
      role: 'ADMIN',
      sector_id: 'exam',
      plan_tier: 'free',
      password_hash: 'secret-hash-4',
    },
  ],
  sector_ledger: [
    { id: 1, user_id: 'u-1027', account_code: '1027', sector_id: 'hostel', amount: 4500, status: 'paid' },
    { id: 2, user_id: 'u-1028', account_code: '1028', sector_id: 'exam', amount: 1200, status: 'pending' },
  ],
};

test('Supabase schema parser redacts secrets and classifies multi-tenant columns accurately', () => {
  const snapshot = parsePostgrestOpenApiSchema(SAMPLE_OPENAPI);
  const profiles = snapshot.tableMap.get('profiles');
  assert.ok(profiles);
  assert.ok(profiles.redactedColumns.includes('password_hash'));
  assert.ok(profiles.sectorColumns.includes('sector_id'));
  assert.ok(profiles.planColumns.includes('plan_tier'));
  assert.ok(profiles.searchColumns.includes('account_code'));
});

test('Multi-tenant isolation: Super Admin sees all sectors + Free/Premium; Sector Admins isolated; Users self-only', async () => {
  const snapshot = parsePostgrestOpenApiSchema(SAMPLE_OPENAPI);
  const mockFetch = makeMockPostgrestFetch(FIXTURE_ROWS);
  const profilesTable = snapshot.tableMap.get('profiles')!;

  const superAdmin: AccessScope = { role: 'SUPER_ADMIN', canonicalRole: 'SUPER_ADMIN', userId: 'sa-1', organizationId: null };
  const adminHostel: AccessScope = {
    role: 'ADMIN',
    canonicalRole: 'ADMIN',
    userId: 'adm-hostel',
    organizationId: 'org-1',
    sectorId: 'hostel',
    scopeId: 'hostel',
    scopeIds: ['hostel'],
  };
  const adminExam: AccessScope = {
    role: 'ADMIN',
    canonicalRole: 'ADMIN',
    userId: 'adm-exam',
    organizationId: 'org-1',
    sectorId: 'exam',
    scopeId: 'exam',
    scopeIds: ['exam'],
  };
  const user1027: AccessScope = {
    role: 'USER',
    canonicalRole: 'END_USER',
    userId: 'u-1027',
    ownerId: 'u-1027',
    organizationId: 'org-1',
    sectorId: 'hostel',
  };

  // 1. Super Admin searches "1027" -> finds Ameen K., password_hash redacted
  const saMatches = await searchIntrospectedTables({
    schema: snapshot,
    queryText: '1027',
    scope: superAdmin,
    supabaseUrl: 'https://demo.supabase.co',
    supabaseServiceRoleKey: 'service-key',
    fetchImpl: mockFetch,
  });
  assert.ok(saMatches.length >= 1);
  assert.equal(saMatches[0]!.rows[0]!.full_name, 'Ameen K.');
  assert.equal('password_hash' in saMatches[0]!.rows[0]!, false);

  // 2. Super Admin platform analytics aggregates all admins and Free vs Premium totals
  const creditStore = new OrgCreditStore();
  await creditStore.activatePremium({ orgId: 'sector-hostel', adminUserId: 'sa-1', interval: 'monthly' });
  await creditStore.getStatus('sector-exam', 'ADMIN'); // free tier org

  const analytics = await getSuperAdminPlatformAnalytics({
    scope: superAdmin,
    schema: snapshot,
    creditStore,
    supabaseUrl: 'https://demo.supabase.co',
    supabaseServiceRoleKey: 'service-key',
    fetchImpl: mockFetch,
  });
  assert.equal(analytics.ok, true);
  assert.equal(analytics.totals.totalAdmins, 2);
  assert.equal(analytics.totals.premiumCount, 1);
  assert.equal(analytics.totals.freeCount, 1);
  assert.equal(analytics.admins.length, 2);

  // 3. Sector Admin Hostel vs Exam on identical table: strict sector isolation even in same org-1
  const hostelRows = await executeScopedTableQuery({
    table: profilesTable,
    scope: adminHostel,
    supabaseUrl: 'https://demo.supabase.co',
    supabaseServiceRoleKey: 'service-key',
    fetchImpl: mockFetch,
  });
  assert.equal(hostelRows.ok, true);
  assert.ok(hostelRows.rows.every((r) => r.sector_id === 'hostel'));
  assert.ok(!hostelRows.rows.some((r) => r.sector_id === 'exam'));

  const examRows = await executeScopedTableQuery({
    table: profilesTable,
    scope: adminExam,
    supabaseUrl: 'https://demo.supabase.co',
    supabaseServiceRoleKey: 'service-key',
    fetchImpl: mockFetch,
  });
  assert.equal(examRows.ok, true);
  assert.ok(examRows.rows.every((r) => r.sector_id === 'exam'));
  assert.ok(!examRows.rows.some((r) => r.account_code === '1027'));

  // 4. Sector Admin asking platform-wide Free vs Premium is refused cleanly
  const adminPlatformProbe = await resolveDeterministicDatabaseQuery({
    question: 'How many Free vs Premium users across all admins?',
    appId: 'test-app',
    scope: adminHostel,
    supabaseUrl: 'https://demo.supabase.co',
    supabaseServiceRoleKey: 'service-key',
    fetchImpl: mockFetch,
  });
  assert.equal(adminPlatformProbe.handled, true);
  assert.equal(adminPlatformProbe.denied, true);

  // 5. Normal user 1027 sees own rows only, never 1028
  const ledgerTable = snapshot.tableMap.get('sector_ledger')!;
  const userRows = await executeScopedTableQuery({
    table: ledgerTable,
    scope: user1027,
    supabaseUrl: 'https://demo.supabase.co',
    supabaseServiceRoleKey: 'service-key',
    fetchImpl: mockFetch,
  });
  assert.equal(userRows.ok, true);
  assert.equal(userRows.rows.length, 1);
  assert.equal(userRows.rows[0]!.user_id, 'u-1027');
});

test('Offline / deterministic "Who is 1027" over mounted SSE /chat returns exact DB match (never insufficient docs error)', async () => {
  clearConversationDatasetMemory();
  const customAdapter = {
    ...templateAdapter,
    app: { ...templateAdapter.app, id: 'db-test-app', name: 'Test App' },
    entities: [
      {
        name: 'members',
        label: 'Member',
        pluralLabel: 'Members',
        collection: 'members',
        idField: 'id',
        nameField: 'name',
        searchableFields: ['id', 'code', 'name'],
        fields: [
          { key: 'code', label: 'Code', format: 'text' as const },
          { key: 'name', label: 'Name', format: 'text' as const },
          { key: 'sector_id', label: 'Sector', format: 'text' as const },
        ],
        displayFields: [
          { key: 'code', label: 'Code', format: 'text' as const },
          { key: 'name', label: 'Name', format: 'text' as const },
          { key: 'sector_id', label: 'Sector', format: 'text' as const },
        ],
        sensitiveFields: [],
        visibilityRules: {
          SUPER_ADMIN: 'all' as const,
          ADMIN: 'org' as const,
          END_USER: 'self' as const,
          PUBLIC: 'none' as const,
        },
        orgField: 'organization_id',
        sectorField: 'sector_id',
        ownerIdField: 'id',
        async search(_ctx: unknown, q: string) {
          const all = [
            { id: 'u-1027', code: '1027', name: 'Ameen K.', organization_id: 'org-1', sector_id: 'hostel' },
            { id: 'u-1028', code: '1028', name: 'Neha S.', organization_id: 'org-1', sector_id: 'exam' },
          ];
          return all.filter((r) => `${r.code} ${r.name}`.toLowerCase().includes(q.toLowerCase()));
        },
      },
    ],
  };

  const app = express();
  mountAssistantRouter(app, '/api/assistant', customAdapter, {
    serverConfig: {
      jwtSecret: 'test-secret-1234567890',
      openRouterApiKey: '',
      geminiApiKey: '',
      groqApiKey: '',
    },
  });

  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const addr = server.address() as import('node:net').AddressInfo;
    const base = `http://127.0.0.1:${addr.port}`;
    const token = createScopeToken(
      {
        role: 'ADMIN',
        canonicalRole: 'ADMIN',
        userId: 'adm-hostel',
        organizationId: 'org-1',
        sectorId: 'hostel',
        scopeId: 'hostel',
        scopeIds: ['hostel'],
      },
      'test-secret-1234567890'
    );

    const res = await fetch(`${base}/api/assistant/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        appId: 'db-test-app',
        messages: [{ role: 'user', content: 'Who is 1027' }],
      }),
    });

    assert.equal(res.status, 200);
    const sseText = await res.text();
    assert.ok(sseText.includes('Ameen K.'), `Expected Ameen K. in response, got: ${sseText}`);
    assert.ok(!sseText.includes("don't have enough documentation context"));
    assert.ok(sseText.includes('follow_up_chips'));
    assert.ok(sseText.includes('1027'), 'Follow-up chips should reference queried entity 1027');

    // Cross-sector query from hostel admin asking for 1028 (exam sector) returns zero exam data
    const resOther = await fetch(`${base}/api/assistant/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        appId: 'db-test-app',
        messages: [{ role: 'user', content: 'Who is 1028' }],
      }),
    });
    const sseOther = await resOther.text();
    assert.ok(!sseOther.includes('Neha S.'), 'Must never leak record from exam sector to hostel admin');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Supabase JWT Scope Resolver hydrates Admin sector_id from profile table', async () => {
  const fakeClient = {
    auth: {
      async getUser() {
        return {
          data: {
            user: {
              id: 'supa-user-99',
              email: 'sectoradmin@example.org',
              app_metadata: {},
              user_metadata: {},
            },
          },
          error: null,
        };
      },
    },
    from() {
      return {
        select() {
          return {
            eq() {
              return {
                async maybeSingle() {
                  return {
                    data: {
                      id: 'supa-user-99',
                      role: 'ADMIN',
                      organization_id: 'org-main',
                      sector_id: 'hostel-sector',
                      full_name: 'Hostel Sector Lead',
                    },
                    error: null,
                  };
                },
              };
            },
          };
        },
      };
    },
  } as unknown as import('@supabase/supabase-js').SupabaseClient;

  // Header.Payload.Signature dummy JWT structure
  const fakeJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzdXBhLXVzZXItOTkiLCJleHAiOjk5OTk5OTk5OTl9.sig';
  const scope = await resolveSupabaseJwtScope({
    token: fakeJwt,
    clientOverride: fakeClient,
  });
  assert.ok(scope);
  assert.equal(scope.canonicalRole, 'ADMIN');
  assert.equal(scope.sectorId, 'hostel-sector');
  assert.equal(scope.organizationId, 'org-main');
  assert.deepEqual(scope.scopeIds, ['hostel-sector']);
});
