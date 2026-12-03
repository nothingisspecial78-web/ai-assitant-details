import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectAmbiguousGuidePaths,
} from '../../core/guide/guideCoBrowser.ts';
import { resolveGuideStepDecision } from '../../server/routes/guideStep.ts';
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
