import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {
  buildRoleScopedPageCatalog,
  detectAmbiguousGuidePaths,
  matchClarificationReply,
  parseNavigationIntent,
  resolvePageNavigation,
  type PageCatalogEntry,
} from '../../core/index.ts';
import { computeBm25Scores } from '../../core/providers/rag/bm25.ts';
import { khaznaAdapter } from '../../adapter/app.config.ts';
import { defineAssistantAdapter } from '../../adapter/contract.ts';
import { mountAssistantRouter } from '../../server/index.ts';
import { guideService } from '../../server/guides/guideService.ts';
import { createScopeToken } from '../../core/security/scope.ts';

async function readSseResponse(res: Response) {
  const raw = await res.text();
  const events: Array<Record<string, unknown>> = [];
  for (const chunk of raw.split('\n\n')) {
    const line = chunk.split('\n').find((l) => l.startsWith('data: '));
    if (!line) continue;
    events.push(JSON.parse(line.slice(6)) as Record<string, unknown>);
  }
  return events;
}

const SAMPLE_PAGES: PageCatalogEntry[] = [
  { route: '/dashboard', label: 'Dashboard', category: 'General', description: 'Overview metrics' },
  { route: '/reports', label: 'Reports', category: 'Finance', description: 'Financial & collection reports' },
  { route: '/statements', label: 'Statements', category: 'Finance', description: 'Individual student statements' },
  {
    route: '/settings/profile',
    label: 'Profile Settings',
    category: 'Settings',
    description: 'Personal preferences & password',
    roles: ['USER', 'ADMIN', 'SUPER_ADMIN'],
  },
  {
    route: '/admin/settings',
    label: 'Workspace Settings',
    category: 'Admin',
    description: 'Organization configuration',
    roles: ['ADMIN', 'SUPER_ADMIN'],
  },
  {
    route: '/admin/bugs',
    label: 'Bug Reports',
    category: 'Admin',
    description: 'Application bug reports queue',
    roles: ['ADMIN', 'SUPER_ADMIN'],
  },
  {
    route: '/super-admin/billing',
    label: 'Super Admin Billing',
    category: 'Platform',
    description: 'All org subscriptions Free vs Premium',
    roles: ['SUPER_ADMIN'],
  },
];

test('parseNavigationIntent recognizes natural page requests without hijacking data queries', () => {
  const direct = parseNavigationIntent('go to reports page', SAMPLE_PAGES);
  assert.ok(direct);
  assert.equal(direct.targetQuery, 'reports');
  assert.equal(direct.kind, 'route');

  const compound = parseNavigationIntent('go to statements and download student pdf', SAMPLE_PAGES);
  assert.ok(compound);
  assert.equal(compound.targetQuery, 'statements');
  assert.equal(compound.postNavTask, 'download student pdf');

  assert.equal(parseNavigationIntent('go back', SAMPLE_PAGES)?.kind, 'back');
  assert.equal(parseNavigationIntent('take me home', SAMPLE_PAGES)?.kind, 'home');

  // Must NOT hijack DB queries or interactive guides
  assert.equal(parseNavigationIntent('Who is 1027', SAMPLE_PAGES), null);
  assert.equal(parseNavigationIntent('How many users are premium', SAMPLE_PAGES), null);
  assert.equal(parseNavigationIntent('guide me to download pdf report', SAMPLE_PAGES), null);
});

test('resolvePageNavigation navigates directly on unique match, disambiguates same/multiple pages, handles typos, already_here, and role boundaries', () => {
  // 1. Unique exact match -> navigates and returns target + related suggested pages
  const exact = resolvePageNavigation({
    query: 'go to statements page',
    pages: SAMPLE_PAGES,
    currentRoute: '/dashboard',
  });
  assert.equal(exact.status, 'navigate');
  assert.equal(exact.targetRoute, '/statements');
  assert.equal(exact.suggestedPages[0]?.route, '/statements');
  assert.equal(exact.suggestedPages[0]?.isCurrent, true);

  // 2. Ambiguous shared word ("settings" matches Profile Settings + Workspace Settings) -> asks which one
  const ambiguousSettings = resolvePageNavigation({
    query: 'go to settings',
    pages: SAMPLE_PAGES,
    currentRoute: '/dashboard',
  });
  assert.equal(ambiguousSettings.status, 'ambiguous');
  assert.ok(ambiguousSettings.suggestedPages.some((p) => p.route === '/settings/profile'));
  assert.ok(ambiguousSettings.suggestedPages.some((p) => p.route === '/admin/settings'));
  assert.match(ambiguousSettings.question || '', /which/i);

  // 3. Duplicate identical page labels -> ALWAYS asks which page user wants
  const duplicatePages: PageCatalogEntry[] = [
    { route: '/reports/daily', label: 'Reports', category: 'Daily' },
    { route: '/reports/annual', label: 'Reports', category: 'Annual' },
  ];
  const dupRes = resolvePageNavigation({
    query: 'go to reports',
    pages: duplicatePages,
    currentRoute: '/dashboard',
  });
  assert.equal(dupRes.status, 'ambiguous');
  assert.equal(dupRes.suggestedPages.length, 2);

  // 4. Typo resilience powered by Fuse.js
  const typo = resolvePageNavigation({
    query: 'go to statemnts',
    pages: SAMPLE_PAGES,
    currentRoute: '/dashboard',
  });
  assert.equal(typo.status, 'navigate');
  assert.equal(typo.targetRoute, '/statements');

  // 5. Already on requested page
  const already = resolvePageNavigation({
    query: 'open reports',
    pages: SAMPLE_PAGES,
    currentRoute: '/reports',
  });
  assert.equal(already.status, 'already_here');
  assert.equal(already.targetRoute, '/reports');

  // 6. RBAC protection: normal USER asking for Super Admin Billing receives forbidden + permitted pages only
  const { permittedPages, restrictedPages } = buildRoleScopedPageCatalog({
    adapterPages: SAMPLE_PAGES.map((p) => ({
      route: p.route,
      pageName: p.label,
      description: p.description,
      category: p.category,
      roles: p.roles,
    })),
    userRole: 'USER',
  });
  const forbidden = resolvePageNavigation({
    query: 'go to super admin billing',
    pages: permittedPages,
    restrictedPages,
    currentRoute: '/dashboard',
  });
  assert.equal(forbidden.status, 'forbidden');
  assert.ok(forbidden.suggestedPages.every((p) => p.route !== '/super-admin/billing'));

  // 7. Unknown page -> helpful suggestions
  const missing = resolvePageNavigation({
    query: 'go to nonexistent xyz module',
    pages: SAMPLE_PAGES,
    currentRoute: '/dashboard',
  });
  assert.equal(missing.status, 'not_found');
  assert.ok(missing.suggestedPages.length > 0);
});

test('MiniSearch BM25 & Fuse guide/clarifier matching handle prefix, typos, and boosting', () => {
  const scores = computeBm25Scores('statem student', [
    { id: 'd1', title: 'Statements Export', source: '/statements', content: 'Download student statements PDF.' },
    { id: 'd2', title: 'Bug Queue', source: '/admin/bugs', content: 'Track app bugs.' },
  ]);
  assert.ok((scores.get('d1') || 0) > (scores.get('d2') || 0));

  const matched = matchClarificationReply('statemnts', [
    { id: 'r1', label: 'Reports', route: '/reports', refinedGoal: 'Export via Reports' },
    { id: 'r2', label: 'Statements', route: '/statements', refinedGoal: 'Export via Statements' },
  ]);
  assert.equal(matched?.route, '/statements');

  // Guide Mode clarifier on ambiguous navigation ("guide me to settings")
  const guideClarify = detectAmbiguousGuidePaths({
    goal: 'guide me to settings page',
    pageMap: [],
    currentRoute: '/dashboard',
    availableRoutes: [
      { route: '/settings/profile', label: 'Profile Settings', description: 'Personal settings' },
      { route: '/admin/settings', label: 'Workspace Settings', description: 'Org settings' },
    ],
    userRole: 'ADMIN',
  });
  assert.equal(guideClarify?.action, 'clarify');
  assert.ok((guideClarify?.options?.length || 0) >= 2);
});

test('Mounted SSE /chat streams ui_action navigate and suggested_pages cards deterministically', async () => {
  const jwtSecret = 'nav-test-jwt-secret-123456';
  const navAdapter = defineAssistantAdapter({
    app: {
      ...khaznaAdapter.app,
      id: 'nav-test-app',
      name: 'Nav Test App',
      shortDescription: 'Navigation verification app',
    },
    auth: {
      mode: 'jwt',
      headerName: 'authorization',
      orgField: 'organizationId',
      roleField: 'role',
      userIdField: 'sub',
    },
    roles: [
      { id: 'SUPER_ADMIN', label: 'Super Admin', level: 0, scopeDescription: 'All access' },
      { id: 'ADMIN', label: 'Admin', level: 1, scopeDescription: 'Org access' },
      { id: 'USER', label: 'User', level: 2, scopeDescription: 'Self access' },
    ],
    entities: [],
    pages: SAMPLE_PAGES.map((p) => ({
      route: p.route,
      pageName: p.label,
      description: p.description,
      category: p.category,
      roles: p.roles,
    })),
    guideFlows: [
      {
        id: 'guide.reports',
        title: 'Export Financial Reports',
        triggerPhrases: ['export report', 'download report'],
        roles: ['ADMIN', 'SUPER_ADMIN'],
        steps: [
          {
            id: 's1',
            route: '/reports',
            selector: '[data-ai-id="export-btn"]',
            instructionEn: 'Click Export',
            completionCondition: 'click',
          },
        ],
      },
    ],
    tools: [],
    importTemplates: [],
    exportDefinitions: [],
    credits: {
      freeMonthlyAllowance: 100,
      ownerRole: 'ADMIN',
      resetCycle: 'monthly',
      allowNonAdminOnFree: true,
      costs: { chat: 1, toolCall: 1, attachment: 1, export: 1, import: 1 },
    },
    plans: {
      currency: 'INR',
      monthlyPrice: 499,
      annualPrice: 4999,
      freeFeatures: ['Basic'],
      premiumFeatures: ['Unlimited'],
    },
    providers: { order: ['openrouter'], models: {}, timeoutMs: 3000, retriesPerProvider: 0 },
    scopeGuard: {
      appTopicDescription: 'Navigation verification app',
      allowedPublicTopics: ['login'],
      offTopicRefusal: 'Out of scope',
    },
  });

  const app = express();
  mountAssistantRouter(app, '/api/assistant', navAdapter, {
    serverConfig: {
      jwtSecret,
      confirmationSecret: 'nav-confirm-secret-123',
      openRouterApiKey: '',
      geminiApiKey: '',
      groqApiKey: '',
    },
  });
  const server = app.listen(0);
  const { port } = server.address() as { port: number };

  try {
    const adminToken = createScopeToken(
      { userId: 'admin-1', role: 'ADMIN', organizationId: 'org-1' },
      jwtSecret
    );
    const userToken = createScopeToken(
      { userId: 'user-1', role: 'USER', organizationId: 'org-1' },
      jwtSecret
    );

    // 1. Direct navigate to Statements over SSE /chat
    const navRes = await fetch(`http://127.0.0.1:${port}/api/assistant/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
        'x-app-id': 'nav-test-app',
      },
      body: JSON.stringify({
        appId: 'nav-test-app',
        messages: [{ id: 'm1', role: 'user', content: 'go to statements page' }],
        appState: { pathname: '/dashboard' },
      }),
    });
    assert.equal(navRes.status, 200);
    const navEvents = await readSseResponse(navRes);
    const uiAction = navEvents.find((e) => e.type === 'ui_action');
    const sugEvent = navEvents.find((e) => e.type === 'suggested_pages');
    assert.equal(uiAction?.action, 'navigate');
    assert.equal(uiAction?.route, '/statements');
    assert.equal(sugEvent?.status, 'navigate');

    // 1b. Check guideService after router registered adapter
    assert.ok(guideService.searchGuides('financl report', { userId: 'a1', role: 'ADMIN' }, 3, 'nav-test-app').length > 0);

    // 2. Ambiguous settings asks which page without forcing navigation
    const ambigRes = await fetch(`http://127.0.0.1:${port}/api/assistant/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
        'x-app-id': 'nav-test-app',
      },
      body: JSON.stringify({
        appId: 'nav-test-app',
        messages: [{ id: 'm2', role: 'user', content: 'go to settings' }],
        appState: { pathname: '/dashboard' },
      }),
    });
    assert.equal(ambigRes.status, 200);
    const ambigEvents = await readSseResponse(ambigRes);
    assert.equal(ambigEvents.find((e) => e.type === 'ui_action'), undefined);
    const ambigSug = ambigEvents.find((e) => e.type === 'suggested_pages');
    assert.equal(ambigSug?.status, 'ambiguous');
    assert.ok(Array.isArray(ambigSug?.pages) && ambigSug.pages.length >= 2);

    // 3. Normal USER blocked from Super Admin Billing
    const deniedRes = await fetch(`http://127.0.0.1:${port}/api/assistant/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userToken}`,
        'x-app-id': 'nav-test-app',
      },
      body: JSON.stringify({
        appId: 'nav-test-app',
        messages: [{ id: 'm3', role: 'user', content: 'open super admin billing page' }],
        appState: { pathname: '/dashboard' },
      }),
    });
    assert.equal(deniedRes.status, 200);
    const deniedEvents = await readSseResponse(deniedRes);
    assert.equal(deniedEvents.find((e) => e.type === 'ui_action'), undefined);
    assert.equal(deniedEvents.find((e) => e.type === 'suggested_pages')?.status, 'forbidden');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
