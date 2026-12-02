import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { templateAdapter } from '../../adapter/app.config.TEMPLATE.ts';
import { mountAssistantRouter } from '../../server/index.ts';
import { buildAssistantApiUrl } from '../../core/ui/utils/apiEndpoint.ts';

test('URL builder normalizes apiUrl across root, /api, and /api/assistant prefixes', () => {
  assert.equal(buildAssistantApiUrl('', '/api/guide-step'), '/api/guide-step');
  assert.equal(buildAssistantApiUrl('http://localhost:3000', '/api/guide-step'), 'http://localhost:3000/api/guide-step');
  assert.equal(buildAssistantApiUrl('/api', '/api/guide-step'), '/api/guide-step');
  assert.equal(buildAssistantApiUrl('/api/assistant', '/api/guide-step'), '/api/assistant/guide-step');
  assert.equal(
    buildAssistantApiUrl('/api/assistant', '/api/assistant/billing/status'),
    '/api/assistant/billing/status'
  );
  assert.equal(
    buildAssistantApiUrl('https://app.example.com/api/assistant/', '/api/chat'),
    'https://app.example.com/api/assistant/chat'
  );
});

test('Mounted assistant router serves guide-step, billing/status, chips, guides, and health on /api/assistant and /api aliases', async () => {
  const app = express();
  mountAssistantRouter(app, '/api/assistant', templateAdapter);

  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const addr = server.address() as import('node:net').AddressInfo;
    const base = `http://127.0.0.1:${addr.port}`;

    // 1. POST /api/assistant/guide-step (exact route reported in host integrations)
    const gs1 = await fetch(`${base}/api/assistant/guide-step`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        goal: 'Guide me to log in',
        currentRoute: '/login',
        stepNumber: 1,
        pageMap: [
          { id: 'login-email', tag: 'input', type: 'email', label: 'Email', hasValue: false, currentRoute: '/login' },
          { id: 'login-password', tag: 'input', type: 'password', label: 'Password', hasValue: false, currentRoute: '/login', sensitive: true },
        ],
      }),
    });
    assert.equal(gs1.status, 200);
    const gs1Json = (await gs1.json()) as { action?: string; tip?: string };
    assert.ok(gs1Json.action);
    assert.ok(gs1Json.tip);

    // 2. POST /api/guide-step alias
    const gs2 = await fetch(`${base}/api/guide-step`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        goal: 'Guide me to log in',
        currentRoute: '/login',
        stepNumber: 1,
        pageMap: [],
      }),
    });
    assert.equal(gs2.status, 200);

    // 3. GET /api/assistant/billing/status (verifies creditsMonthlyAllowance is always defined)
    const billRes = await fetch(`${base}/api/assistant/billing/status`, {
      headers: { Authorization: 'Bearer demo:ADMIN:admin-1:::demo-org' },
    });
    assert.equal(billRes.status, 200);
    const billJson = (await billRes.json()) as {
      creditsRemaining?: number;
      creditsMonthlyAllowance?: number;
    };
    assert.equal(typeof billJson.creditsRemaining, 'number');
    assert.equal(typeof billJson.creditsMonthlyAllowance, 'number');
    assert.ok((billJson.creditsMonthlyAllowance ?? 0) > 0);

    // 4. GET /api/assistant/chips (strictly 3 chips)
    const chipsRes = await fetch(`${base}/api/assistant/chips?pathname=/&appId=${encodeURIComponent(templateAdapter.app.id)}`);
    assert.equal(chipsRes.status, 200);
    const chipsJson = (await chipsRes.json()) as { ok: boolean; chips: unknown[] };
    assert.equal(chipsJson.ok, true);
    assert.equal(chipsJson.chips.length, 3);

    // 5. GET /api/assistant/guides
    const guidesRes = await fetch(`${base}/api/assistant/guides?appId=${encodeURIComponent(templateAdapter.app.id)}`);
    assert.equal(guidesRes.status, 200);
    const guidesJson = (await guidesRes.json()) as { ok: boolean; guides: Array<{ guideId: string }> };
    assert.equal(guidesJson.ok, true);
    assert.ok(guidesJson.guides.length >= 1);

    // 6. GET /api/assistant/health
    const healthRes = await fetch(`${base}/api/assistant/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as { checks?: { config?: { valid?: boolean } } };
    assert.equal(healthJson.checks?.config?.valid, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
