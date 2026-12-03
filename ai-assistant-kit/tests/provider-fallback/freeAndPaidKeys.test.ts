import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_OPENROUTER_FREE_MODELS,
  GeminiProvider,
  OpenRouterProvider,
} from '../../core/providers/providerChain.ts';
import { createEmbedder } from '../../core/providers/rag/embedder.ts';

import { loadConfig } from '../../server/config.ts';

test('OpenRouterProvider respects Paid configured models and auto-downgrades on 402 Free-Tier keys', async () => {
  const paidProvider = new OpenRouterProvider(loadConfig({
    openRouterApiKey: 'sk-or-paid-demo',
    modelFast: 'openai/gpt-4o-mini',
    modelStrong: 'anthropic/claude-3.5-sonnet',
    modelVision: 'openai/gpt-4o',
    geminiApiKey: '',
    groqApiKey: '',
  }));
  assert.equal(paidProvider.getModelName('fast'), 'openai/gpt-4o-mini');
  assert.equal(paidProvider.getModelName('strong'), 'anthropic/claude-3.5-sonnet');
  assert.equal(paidProvider.getModelName('vision'), 'openai/gpt-4o');

  // Inject mock OpenAI client simulating 402 on paid model, then 200 OK on :free model
  const attemptedModels: string[] = [];
  (paidProvider as unknown as { client: unknown }).client = {
    chat: {
      completions: {
        async create(params: { model: string; stream?: boolean }) {
          attemptedModels.push(params.model);
          if (!params.model.includes('free')) {
            const err = new Error('402 Insufficient credits. Add credits or use a :free model.') as Error & { status: number };
            err.status = 402;
            throw err;
          }
          if (params.stream) {
            return (async function* () {
              yield { choices: [{ delta: { content: 'Recovered via free tier!' } }] };
            })();
          }
          return {
            choices: [{ message: { content: 'Free tier ok', tool_calls: [] } }],
          };
        },
      },
    },
  };

  let streamed = '';
  const result = await paidProvider.chatStream(
    { modelType: 'fast', messages: [{ role: 'user', content: 'Hello' }] },
    { onDelta: (d) => (streamed += d) }
  );

  assert.equal(streamed, 'Recovered via free tier!');
  assert.equal(attemptedModels[0], 'openai/gpt-4o-mini');
  assert.equal(attemptedModels[1], DEFAULT_OPENROUTER_FREE_MODELS[0]);
  assert.ok(result.modelUsed.includes('openrouter:'));

  // Subsequent turn skips the failing paid model automatically during 30m free-tier preference window
  assert.equal(paidProvider.getModelName('fast'), DEFAULT_OPENROUTER_FREE_MODELS[0]);
});

test('GeminiProvider keeps valid gemini-2.5-flash overrides on Free and Paid keys', () => {
  const prevFast = process.env.GEMINI_MODEL_FAST;
  process.env.GEMINI_MODEL_FAST = 'gemini-2.5-flash';
  try {
    const gem = new GeminiProvider(loadConfig({
      geminiApiKey: 'AIza-demo',
      openRouterApiKey: '',
      groqApiKey: '',
    }));
    assert.equal(gem.getModelName('fast'), 'gemini-2.5-flash');
  } finally {
    if (prevFast === undefined) delete process.env.GEMINI_MODEL_FAST;
    else process.env.GEMINI_MODEL_FAST = prevFast;
  }
});

test('Embedder falls back seamlessly to zero-cost 1536-dim local vectors when OpenRouter key lacks paid credits', async () => {
  const embedder = createEmbedder(loadConfig({ openRouterApiKey: '', geminiApiKey: '' }));
  const vectors = await embedder.embed(['Financial Reports export Excel CSV PDF']);
  assert.equal(vectors.length, 1);
  assert.equal(vectors[0]!.length, 1536);
});
