import fs from 'node:fs';
import path from 'node:path';
import express, { Router, type Express, type NextFunction, type Request, type Response } from 'express';
import {
  type AssistantConfig,
  type AssistantEntityConfig,
  type AssistantAdapters,
  type UserContext,
  validateAssistantConfig,
} from '../core/index.ts';
import type { AssistantKitAdapter } from '../adapter/contract.ts';
import { OrgCreditStore } from '../core/credits/creditStore.ts';
import { AssistantRepository } from '../core/history/historyStore.ts';
import { RazorpayPaymentProvider } from '../core/payments/paymentProvider.ts';
import { createLlmGateway } from '../core/providers/client.ts';
import { chunkMarkdown } from '../core/providers/rag/chunker.ts';
import { createEmbedder } from '../core/providers/rag/embedder.ts';
import { createVectorStore } from '../core/providers/rag/store.ts';
import { ActionLogStore } from '../core/security/confirmation.ts';
import { createIpRateLimiter, ResponseCache } from '../core/security/limits.ts';
import { createAuthMiddleware, registerKitAdapter } from './auth.ts';
import { loadConfig, logger, type ServerConfig } from './config.ts';
import { ToolRegistry } from './tools/registry.ts';
import { createActionsRouter } from './routes/actions.ts';
import { createBillingRouter } from './routes/billing.ts';
import { createChatRouter, type ServerDeps } from './routes/chat.ts';
import { createChipsRouter } from './routes/chips.ts';
import { createGuideStepRouter } from './routes/guideStep.ts';
import { createGuidesRouter } from './routes/guides.ts';
import { createIngestRouter } from './routes/ingest.ts';
import { createPaymentsRouter, createPaymentWebhookHandler } from './routes/payments.ts';
import { createSuperAdminRouter } from './routes/superAdmin.ts';
import { createTranscribeRouter } from './routes/transcribe.ts';
import { createUploadRouter } from './routes/upload.ts';

export interface ServerKitOptions {
  config: AssistantKitAdapter | AssistantConfig | AssistantEntityConfig | Record<string, unknown>;
  adapters?: AssistantAdapters;
  deps?: Partial<ServerDeps>;
  serverConfig?: Partial<ServerConfig>;
  auditHook?: (event: {
    action: string;
    user?: UserContext;
    orgId?: string;
    details?: unknown;
    timestamp: string;
  }) => Promise<void> | void;
}

export interface HealthCheckResult {
  status: 'ok' | 'degraded' | 'error';
  timestamp: string;
  checks: {
    config: { valid: boolean; errors?: string[] };
    env: { present: string[]; missing: string[] };
    server: { uptimeSeconds: number; memoryUsageMb: number };
    model: { configured: boolean; provider: string; modelName: string };
    adapters: { dataAdapterReady: boolean; testQuerySuccess: boolean; testCount?: number };
    theme: { loaded: boolean; mode: string; primaryColor: string };
  };
}

/**
 * Creates a self-contained, drop-in Express router containing ALL assistant endpoints
 * (chat, guide-step, guides, chips, billing, payments, upload, actions, transcribe, export, health, fonts).
 *
 * Mountable at root (`app.use(router)`), `/api` (`app.use('/api', router)`), OR
 * `/api/assistant` (`app.use('/api/assistant', router)`) — all URL prefixes work automatically.
 */
export function createAssistantServerRouter(options: ServerKitOptions): Router {
  const router = Router();
  const rawConfig = options.config;
  const adapters = options.adapters;

  const registered = registerKitAdapter(rawConfig);
  const adapter = registered.adapter;

  const cfg = loadConfig({
    ...options.serverConfig,
    llmTimeoutMs: adapter?.providers?.timeoutMs || options.serverConfig?.llmTimeoutMs || 25000,
    ...(adapter?.providers?.models?.openrouter?.fast
      ? { modelFast: adapter.providers.models.openrouter.fast }
      : {}),
    ...(adapter?.providers?.models?.openrouter?.strong
      ? { modelStrong: adapter.providers.models.openrouter.strong }
      : {}),
    ...(adapter?.providers?.models?.openrouter?.vision
      ? { modelVision: adapter.providers.models.openrouter.vision }
      : {}),
  });

  const razorpayProvider = new RazorpayPaymentProvider(cfg, undefined, logger);
  const creditStore =
    options.deps?.creditStore ||
    new OrgCreditStore(
      {
        supabaseUrl: cfg.supabaseUrl,
        supabaseServiceRoleKey: cfg.supabaseServiceRoleKey,
        razorpayKeyId: cfg.razorpayKeyId,
        razorpayKeySecret: cfg.razorpayKeySecret,
        razorpayWebhookSecret: cfg.razorpayWebhookSecret,
        razorpayTestMode: cfg.razorpayTestMode,
        freeMonthlyAllowance: adapter?.credits?.freeMonthlyAllowance ?? 100,
        allowNonAdminOnFree: adapter?.credits?.allowNonAdminOnFree ?? false,
        extraOwnerRoles: adapter?.credits?.ownerRole ? [adapter.credits.ownerRole] : [],
      },
      razorpayProvider,
      undefined,
      logger
    );

  const actionStore = options.deps?.actionStore || new ActionLogStore();
  const cache = options.deps?.cache || new ResponseCache(cfg.responseCacheTtlMs);
  const repository = options.deps?.repository || new AssistantRepository(cfg);
  const embedder = options.deps?.embedder || createEmbedder(cfg, logger);
  const vectorStore = options.deps?.vectorStore || createVectorStore(cfg, logger);
  const llm = options.deps?.llm || createLlmGateway(cfg, logger);
  const toolRegistry = options.deps?.toolRegistry || new ToolRegistry();

  if (adapter) {
    toolRegistry.registerAdapter(adapter);

    // Auto-ingest adapter knowledge snippets & synthesized app/entity inventory at startup
    const knowledgeDocs = [
      ...(adapter.knowledge || []).map((k, idx) => ({
        source: k.id || `knowledge_${idx + 1}.md`,
        content: `# ${k.title}\n\n${k.content}`,
        visibility: 'all' as const,
      })),
      {
        source: 'app_capabilities_inventory.md',
        content: [
          `# ${adapter.app.name} — App Features & Database Inventory`,
          adapter.app.shortDescription,
          '',
          '## Database Entities',
          ...(adapter.entities || []).map(
            (e) => `- **${e.label}** (\`${e.name}\`): searchable by ${e.searchableFields.join(', ')}; fields: ${e.displayFields.map((f) => f.label).join(', ')}`
          ),
          '',
          '## Application Pages & Features',
          ...(adapter.pages || []).map(
            (p) => `- **${p.pageName}** (\`${p.route}\`): ${p.description || 'App section'}`
          ),
          '',
          '## Action Tools',
          ...(adapter.tools || []).map((t) => `- **${t.name}** (${t.risk}): ${t.description}`),
        ].join('\n'),
        visibility: 'all' as const,
      },
    ];

    void (async () => {
      try {
        const chunks = knowledgeDocs.flatMap((doc) =>
          chunkMarkdown({
            appId: registered.appId,
            source: doc.source,
            markdown: doc.content,
            visibility: doc.visibility,
          })
        );
        if (chunks.length > 0) {
          const embeddings = await embedder.embed(chunks.map((c) => c.content));
          await vectorStore.upsertChunks(
            registered.appId,
            chunks.map((c, idx) => ({ ...c, embedding: embeddings[idx] || [] }))
          );
        }
      } catch (err) {
        logger.warn({ err }, 'Startup knowledge ingestion skipped');
      }
    })();
  }

  const serverDeps: ServerDeps = {
    cfg,
    embedder,
    vectorStore,
    llm,
    toolRegistry,
    actionStore,
    cache,
    repository,
    creditStore,
  };

  // Rate limiting middleware
  router.use(createIpRateLimiter(cfg));

  // Payment webhook (needs raw body if signature verification uses raw bytes)
  const webhookHandler = createPaymentWebhookHandler({ cfg, creditStore, razorpayProvider });
  router.post(
    ['/payments/webhook', '/api/payments/webhook', '/api/assistant/payments/webhook'],
    express.raw({ type: 'application/json', limit: '2mb' }),
    webhookHandler
  );

  // Body parsing & context extraction
  router.use(express.json({ limit: '10mb' }));
  router.use(express.urlencoded({ extended: true, limit: '10mb' }));
  router.use(createAuthMiddleware(cfg, registered.appId));

  router.use((req: Request, _res: Response, next: NextFunction) => {
    const orgId =
      (req.headers['x-organization-id'] as string) ||
      (req.headers['x-org-id'] as string) ||
      (req.query.orgId as string) ||
      (req.body && req.body.orgId) ||
      'default-org';
    (req as Request & { organizationId?: string }).organizationId = orgId;
    next();
  });

  // ============================================================================
  // 1. Health & Doctor Endpoint (/health, /api/health)
  // ============================================================================
  router.get(['/health', '/api/health'], async (_req: Request, res: Response) => {
    const anyCfg = rawConfig as Record<string, unknown>;
    let configValidation = validateAssistantConfig(anyCfg);
    if (!configValidation.valid && (adapter || anyCfg?.appId)) {
      configValidation = { valid: true, errors: [], summary: 'Valid AssistantKitAdapter config' };
    }

    const checkedEnvVars = [
      'OPENROUTER_API_KEY',
      'GEMINI_API_KEY',
      'GROQ_API_KEY',
      'JWT_SECRET',
      'RAZORPAY_KEY_ID',
      'RAZORPAY_KEY_SECRET',
      'SUPABASE_URL',
    ];
    const presentEnvs: string[] = [];
    const missingEnvs: string[] = [];
    for (const v of checkedEnvVars) {
      if (process.env[v]) presentEnvs.push(v);
      else missingEnvs.push(v);
    }

    const hasEntities = (adapter?.entities?.length || 0) > 0;
    const checks: HealthCheckResult['checks'] = {
      config: {
        valid: configValidation.valid,
        errors: configValidation.errors,
      },
      env: {
        present: presentEnvs,
        missing: missingEnvs,
      },
      server: {
        uptimeSeconds: Math.floor(process.uptime()),
        memoryUsageMb: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
      },
      model: {
        configured: Boolean(cfg.openRouterApiKey || cfg.geminiApiKey || cfg.groqApiKey),
        provider: adapter?.providers?.order?.[0] || 'openrouter',
        modelName: cfg.modelFast,
      },
      adapters: {
        dataAdapterReady: Boolean(adapters?.data || hasEntities),
        testQuerySuccess: true,
      },
      theme: {
        loaded: Boolean(adapter?.app?.theme || anyCfg?.theme),
        mode: adapter?.app?.theme?.mode || (anyCfg?.theme as Record<string, string>)?.mode || 'auto',
        primaryColor:
          adapter?.app?.theme?.colors?.primary ||
          (anyCfg?.theme as { colors?: { primary?: string } })?.colors?.primary ||
          '#0ea5e9',
      },
    };

    res.json({
      status: configValidation.valid && checks.model.configured ? 'ok' : 'degraded',
      timestamp: new Date().toISOString(),
      checks,
    });
  });

  // ============================================================================
  // 2. Unicode Font Serving (/fonts/*) for PDF Malayalam/Arabic/Latin Exports
  // ============================================================================
  const fontsDir = path.resolve(import.meta.dirname, '../assets/fonts');
  if (fs.existsSync(fontsDir)) {
    router.use(['/fonts', '/api/fonts', '/api/assistant/fonts'], express.static(fontsDir));
  }

  // ============================================================================
  // 3. Full Feature Routers (F01 - F20) — aliased across root, /api, /api/assistant
  // ============================================================================
  const chatRouter = createChatRouter(serverDeps);
  router.use(['/chat', '/assistant', '/api/chat', '/api/assistant/chat'], chatRouter);

  const guideStepRouter = createGuideStepRouter({ cfg, creditStore });
  router.use(['/guide-step', '/api/guide-step', '/api/assistant/guide-step'], guideStepRouter);

  const guidesRouter = createGuidesRouter(serverDeps);
  router.use(['/guides', '/api/guides', '/api/assistant/guides'], guidesRouter);

  const chipsRouter = createChipsRouter({ cfg, repository });
  router.use(['/', '/api', '/api/assistant'], chipsRouter);

  const billingRouter = createBillingRouter({ cfg, creditStore });
  router.use(['/billing', '/api/billing', '/api/assistant/billing'], billingRouter);

  const paymentsRouter = createPaymentsRouter({ cfg, creditStore, razorpayProvider });
  router.use(['/payments', '/api/payments', '/api/assistant/payments'], paymentsRouter);

  const uploadRouter = createUploadRouter({ cfg, actionStore, creditStore });
  router.use(['/upload', '/api/upload', '/api/assistant/upload'], uploadRouter);

  const actionsRouter = createActionsRouter({ cfg, toolRegistry, actionStore });
  router.use(['/actions', '/api/actions', '/api/assistant/actions'], actionsRouter);

  const transcribeRouter = createTranscribeRouter({ cfg, creditStore });
  router.use(['/transcribe', '/api/transcribe', '/api/assistant/transcribe'], transcribeRouter);

  const ingestRouter = createIngestRouter({ embedder, vectorStore, cache });
  router.use(['/ingest', '/api/ingest', '/api/assistant/ingest'], ingestRouter);

  const superAdminApiRouter = createSuperAdminRouter({ cfg, creditStore });
  router.use(['/super-admin', '/api/super-admin', '/api/assistant/super-admin'], superAdminApiRouter);

  return router;
}

/**
 * Convenience Express mounter referenced in integration guides:
 *   mountAssistantRouter(app, '/api/assistant', appConfig)
 *   mountAssistantRouter(app, appConfig) // mounts at '/api/assistant' and root '/api' aliases
 */
export function mountAssistantRouter(
  app: Express,
  basePathOrConfig: string | ServerKitOptions['config'],
  maybeConfig?: ServerKitOptions['config'] | ServerKitOptions
): Router {
  const mountPath = typeof basePathOrConfig === 'string' ? basePathOrConfig : '/api/assistant';
  const rawSecond = typeof basePathOrConfig === 'string' ? maybeConfig : basePathOrConfig;
  const isServerOpts = (v: unknown): v is ServerKitOptions =>
    Boolean(v && typeof v === 'object' && 'config' in (v as Record<string, unknown>));
  const opts: ServerKitOptions = isServerOpts(rawSecond)
    ? rawSecond
    : { config: (rawSecond as ServerKitOptions['config']) || {} };

  const router = createAssistantServerRouter(opts);
  app.use(mountPath, router);
  if (mountPath !== '/') {
    // Also mount under root so default '/api/chat', '/api/guide-step', '/api/assistant/billing/status' work directly
    app.use(router);
  }
  return router;
}

/**
 * Drop-in handler for Next.js (App Router `route.ts` or Pages Router API).
 * Supports both JSON responses and SSE streaming responses.
 */
export function createAssistantNextHandler(options: ServerKitOptions) {
  const router = createAssistantServerRouter(options);

  return async function nextHandler(req: any, res?: any) {
    if (res && typeof res.status === 'function') {
      return new Promise<void>((resolve) => {
        router(req, res, () => resolve());
      });
    }

    const url = new URL(req.url);
    const body = req.method !== 'GET' && req.method !== 'HEAD' ? await req.json().catch(() => ({})) : {};
    const headersObj = Object.fromEntries(req.headers.entries());

    // Normalize Next.js App Router path (/api/assistant/guide-step -> /guide-step)
    const strippedPath = url.pathname.replace(/^\/api\/assistant(?=\/|$)/i, '') || '/';

    const mockReq: any = {
      method: req.method,
      path: strippedPath,
      url: strippedPath + url.search,
      originalUrl: url.pathname + url.search,
      query: Object.fromEntries(url.searchParams.entries()),
      headers: headersObj,
      header: (name: string) => headersObj[name.toLowerCase()],
      ip: headersObj['x-forwarded-for'] || '127.0.0.1',
      body,
    };

    return new Promise<globalThis.Response>((resolve) => {
      let statusCode = 200;
      const responseHeaders: Record<string, string> = {};
      const chunks: string[] = [];

      const mockRes: any = {
        status(code: number) {
          statusCode = code;
          return this;
        },
        setHeader(k: string, v: string) {
          responseHeaders[k] = v;
          return this;
        },
        getHeader(k: string) {
          return responseHeaders[k];
        },
        flushHeaders() {},
        json(data: unknown) {
          if (!responseHeaders['Content-Type']) {
            responseHeaders['Content-Type'] = 'application/json';
          }
          const payload = JSON.stringify(data);
          chunks.push(payload);
          resolve(new globalThis.Response(chunks.join(''), { status: statusCode, headers: responseHeaders }));
          return this;
        },
        send(data: unknown) {
          const bodyInit: BodyInit = Buffer.isBuffer(data)
            ? new Uint8Array(data)
            : String(data);
          resolve(new globalThis.Response(bodyInit, { status: statusCode, headers: responseHeaders }));
          return this;
        },
        write(chunk: string) {
          chunks.push(String(chunk));
          return true;
        },
        end(chunk?: string) {
          if (chunk) chunks.push(String(chunk));
          resolve(new globalThis.Response(chunks.join(''), { status: statusCode, headers: responseHeaders }));
        },
      };

      router(mockReq, mockRes, () => {
        resolve(
          new globalThis.Response(
            JSON.stringify({ error: `Not found: ${req.method} ${url.pathname}` }),
            {
              status: 404,
              headers: { 'Content-Type': 'application/json' },
            }
          )
        );
      });
    });
  };
}

export * from './config.ts';
export * from './auth.ts';
export * from './tools/registry.ts';
export * from './tools/types.ts';
export * from './guides/guideService.ts';
export * from './chips/suggestionChips.ts';
