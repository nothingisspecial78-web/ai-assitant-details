import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectAmbiguousGuidePaths,
} from '../../core/guide/guideCoBrowser.ts';
import type { PageMapElement } from '../../core/index.ts';
import {
  buildOpenRouterGuidePayload,
  resolveGuideStepDecision,
} from '../../server/routes/guideStep.ts';
import {
  buildContextualFollowUpChips,
  clearSuggestionChipsCache,
  getSuggestionChips,
} from '../../server/chips/suggestionChips.ts';
import { clearIngestionState } from '../../server/rag/ensureIngested.ts';

test('Guide clarification filters out /admin/bugs ("Bug Reports") on financial report download goals', async () => {
  const availableRoutes = [
    { route: '/dashboard', label: 'Dashboard' },
    { route: '/reports', label: 'Reports' },
    { route: '/statements', label: 'Statements' },
    { route: '/admin/bugs', label: 'Bug Reports' },
  ];

  const clarifier = detectAmbiguousGuidePaths({
    goal: 'Guide me to download report',
    pageMap: [],
    currentRoute: '/dashboard',
    availableRoutes,
    userRole: 'ADMIN',
  });

  assert.ok(clarifier);
  assert.equal(clarifier.action, 'clarify');
  const labels = (clarifier.options || []).map((o) => o.route || o.label);
  assert.ok(labels.includes('/reports'));
  assert.ok(labels.includes('/statements'));
  assert.ok(!labels.includes('/admin/bugs'), 'Bug Reports (/admin/bugs) must not pollute report export clarifier');

  // If the user explicitly asks about bug reports, direct routing targets /admin/bugs accurately
  const bugDecision = await resolveGuideStepDecision({
    goal: 'Guide me to check bug report issues',
    previousStepSummary: '',
    pageMap: [],
    currentRoute: '/dashboard',
    stepNumber: 1,
    availableRoutes,
    userRole: 'ADMIN',
  });
  assert.equal(bugDecision.action, 'navigate');
  assert.equal(bugDecision.route, '/admin/bugs');
});

test('Confirmed route choice navigates immediately (<100ms, never stalls waiting on LLMs)', async () => {
  const decision = await resolveGuideStepDecision({
    goal: 'Guide me to download report via "Reports"',
    previousStepSummary: '',
    currentRoute: '/dashboard',
    stepNumber: 1,
    pageMap: [{ id: 'dash-card', tag: 'div', type: 'div', label: 'Overview', hasValue: false, currentRoute: '/dashboard' }],
    confirmedPath: true,
    preferredRoute: '/reports',
    availableRoutes: [
      { route: '/dashboard', label: 'Dashboard' },
      { route: '/reports', label: 'Reports' },
    ],
    // Intentionally pass unused dummy keys & short budget — fast-path must NOT invoke network fetch!
    openRouterApiKey: 'dummy-key',
    fetchImpl: (() => {
      throw new Error('Should not call external LLM on confirmed preferredRoute navigation');
    }) as typeof fetch,
  });

  assert.equal(decision.action, 'navigate');
  assert.equal(decision.route, '/reports');
  assert.equal(decision.provider, 'confirmed-route');
});

test('Contextual chips adapt to queried entity ("Who is 1027") and personalize by role', () => {
  clearSuggestionChipsCache();
  clearIngestionState();

  const followUps = buildContextualFollowUpChips({
    question: 'Who is 1027',
    scope: { role: 'ADMIN', canonicalRole: 'ADMIN', userId: 'adm-1', sectorId: 'hostel' },
    appId: 'chips-test-app',
    pathname: '/dashboard',
    dbResolution: {
      handled: true,
      intent: 'entity_lookup',
      answerMarkdown: 'Found **1027**',
      groundedFactsForLlm: '{}',
      rowCount: 1,
      followUpHints: [
        { id: 'lookup-export-1027', label: 'Export 1027 details', prompt: 'Export 1027 record to Excel' },
        { id: 'lookup-history-1027', label: '1027 activity/history', prompt: 'Show transactions or history for 1027' },
        { id: 'lookup-list-more', label: 'Browse Members', prompt: 'List recent members' },
      ],
    },
  });

  assert.equal(followUps.length, 3);
  assert.ok(followUps[0]!.label.includes('1027'));

  // Super Admin vs Normal User page chips differ meaningfully
  const saChips = getSuggestionChips(
    { userId: 'sa', role: 'SUPER_ADMIN' },
    '/dashboard',
    undefined,
    { appId: 'chips-test-app', bypassCache: true }
  );
  assert.ok(saChips.chips.some((c) => /free vs premium/i.test(c.label)));

  const userChips = getSuggestionChips(
    { userId: 'u1', role: 'USER' },
    '/dashboard',
    undefined,
    { appId: 'chips-test-app', bypassCache: true }
  );
  assert.ok(!userChips.chips.some((c) => /free vs premium/i.test(c.label)));
  assert.ok(userChips.chips.some((c) => /my account/i.test(c.label)));
});

test('Guide ranks Statements above Reports for per-student download and fast-paths main Export over chrome', async () => {
  const availableRoutes = [
    { route: '/dashboard', label: 'Dashboard' },
    { route: '/reports', label: 'Reports' },
    { route: '/statements', label: 'Statements' },
    { route: '/admin/bugs', label: 'Bug Reports' },
  ];

  // 1. Per-student download prompt ranks Statements first with descriptive sublabels
  const clarifier = detectAmbiguousGuidePaths({
    goal: 'guide me to download the report of each student',
    pageMap: [],
    currentRoute: '/dashboard',
    availableRoutes,
    userRole: 'ADMIN',
  });
  assert.ok(clarifier);
  assert.equal(clarifier.action, 'clarify');
  assert.equal(clarifier.options?.[0]?.route, '/statements');
  assert.ok(
    Boolean(clarifier.options?.[0]?.description && clarifier.options[0].description.length > 5),
    'Clarifier options should include helpful descriptions'
  );
  assert.ok(clarifier.options?.some((o) => o.route === '/reports'));
  assert.ok(!clarifier.options?.some((o) => o.route === '/admin/bugs'));

  // 2. On /reports, post-navigation step picks <main> Export button in <1ms, never header Search, sidebar Reports, or Breadcrumbs
  const reportsPageMap: PageMapElement[] = [
    { id: 'breadcrumbs-nav', tag: 'a', type: 'link', label: 'Breadcrumbs', hasValue: false, currentRoute: '/reports', region: 'header' },
    {
      id: 'header-search-input',
      tag: 'input',
      type: 'search',
      label: 'Search students, institutions, heads or receipts...',
      hasValue: false,
      currentRoute: '/reports',
      region: 'header',
    },
    { id: 'header-search-btn', tag: 'button', type: 'submit', label: 'Search', hasValue: false, currentRoute: '/reports', region: 'header' },
    { id: 'nav-reports', tag: 'a', type: 'link', label: 'Reports', hasValue: false, currentRoute: '/reports', region: 'nav' },
    { id: 'reports-export-btn', tag: 'button', type: 'button', label: 'Export', hasValue: false, currentRoute: '/reports', region: 'main' },
  ];

  const startMs = Date.now();
  const fastDecision = await resolveGuideStepDecision({
    goal: 'guide me to download the report of each student',
    previousStepSummary: 'Navigated to /reports',
    currentRoute: '/reports',
    stepNumber: 2,
    confirmedPath: true,
    preferredRoute: '/reports',
    pageMap: reportsPageMap,
    availableRoutes,
    openRouterApiKey: 'should-not-wait-on-network',
  });
  const elapsedMs = Date.now() - startMs;

  assert.equal(fastDecision.action, 'point_and_wait');
  assert.equal(fastDecision.targetId, 'reports-export-btn');
  assert.equal(fastDecision.provider, 'deterministic-fast-path');
  assert.ok(elapsedMs < 250, `Expected <250ms deterministic fast-path, got ${elapsedMs}ms`);
  assert.match(fastDecision.tip || '', /Export/i);

  // 3. Even if an LLM hallucinates header Search, Breadcrumbs, or current-route nav on /reports, server guardrails reject them
  const reportsOnlyRoutes = [
    { route: '/dashboard', label: 'Dashboard' },
    { route: '/reports', label: 'Reports' },
  ];
  for (const badTargetId of ['header-search-btn', 'breadcrumbs-nav', 'nav-reports']) {
    const guarded = await resolveGuideStepDecision({
      goal: 'guide me to download the report of each student',
      previousStepSummary: '',
      currentRoute: '/reports',
      stepNumber: 1,
      confirmedPath: false,
      pageMap: reportsPageMap,
      availableRoutes: reportsOnlyRoutes,
      openRouterApiKey: 'mock-key',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            model: 'mock-llm',
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    action: 'point_and_wait',
                    targetId: badTargetId,
                    tip: `Click ${badTargetId}`,
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        ),
    });

    assert.equal(
      guarded.targetId,
      'reports-export-btn',
      `LLM hallucination "${badTargetId}" should be blocked and redirected to main Export`
    );
    assert.match(guarded.provider || '', /:filtered$/);
  }

  // 4. Compact OpenRouter payload preserves region metadata and adapter pageHint
  const payload = buildOpenRouterGuidePayload({
    goal: 'download report',
    previousStepSummary: '',
    currentRoute: '/reports',
    stepNumber: 1,
    pageMap: reportsPageMap,
    pageGuideHint: 'Reports page: Click Export in the top toolbar to download PDF/CSV/Excel.',
  });
  const parsedUser = JSON.parse(payload.messages[1].content) as {
    pageMap: Array<{ id: string; region?: string }>;
    pageHint?: string;
  };
  assert.equal(parsedUser.pageMap.find((e) => e.id === 'reports-export-btn')?.region, 'main');
  assert.equal(parsedUser.pageMap.find((e) => e.id === 'header-search-btn')?.region, 'header');
  assert.match(parsedUser.pageHint || '', /Reports page/i);
});

test('Guide dialog step fast-paths export format button inside modal', async () => {
  const modalPageMap: PageMapElement[] = [
    { id: 'reports-export-btn', tag: 'button', type: 'button', label: 'Export', hasValue: false, currentRoute: '/reports', region: 'main' },
    { id: 'modal-download-pdf', tag: 'button', type: 'button', label: 'Download PDF', hasValue: false, currentRoute: '/reports', region: 'dialog' },
  ];

  const decision = await resolveGuideStepDecision({
    goal: 'guide me to download the report',
    previousStepSummary: 'Clicked Export',
    currentRoute: '/reports',
    stepNumber: 3,
    confirmedPath: true,
    pageMap: modalPageMap,
  });

  assert.equal(decision.action, 'point_and_wait');
  assert.equal(decision.targetId, 'modal-download-pdf');
  assert.equal(decision.provider, 'deterministic-fast-path');
});
