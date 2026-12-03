# Universal AI Assistant Kit & Integration Framework

[![Features](https://img.shields.io/badge/Features-F01--F20%20(100%25%20Verified)-success.svg)](ai-assistant-kit/FEATURES.md)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.0%2B-blue.svg)](https://www.typescriptlang.org/)
[![Three.js](https://img.shields.io/badge/3D%20Avatar-Three.js-orange.svg)](https://threejs.org/)
[![Multi-Provider](https://img.shields.io/badge/AI%20Router-OpenRouter%20%7C%20Gemini%20%7C%20Groq-purple.svg)](ai-assistant-kit/core/providers/)

A self-contained, app-agnostic **Universal AI Assistant Kit** that drops into **any web application** in minutes purely through configuration.

Equipped with an interactive Three.js 3D avatar guide (`Guide Mode`), strict server-side role scoping (`Default Deny`), multi-provider automatic failover (`OpenRouter -> Gemini -> Groq`) with circuit breakers, real-time SSE token streaming, multi-format spreadsheet import/export, and Razorpay monetization.

> **For Users & AI Coding Agents Integrating Into a New Web App:**  
> 1. **Start by reading [`INTEGRATION_PROMPT.md`](INTEGRATION_PROMPT.md)** (also bundled inside [`ai-assistant-kit/INTEGRATION_PROMPT.md`](ai-assistant-kit/INTEGRATION_PROMPT.md)) and feed its prompt to your AI coding agent.  
> 2. Read this `README.md`, [`ai-assistant-kit/README.md`](ai-assistant-kit/README.md), and [`02_KIT_INTEGRATION_SPEC.md`](02_KIT_INTEGRATION_SPEC.md) completely before writing code. Following **Phase 0** ensures full codebase analysis, tier boundaries, Free/Paid API key checks, Supabase SQL setup, and 100% live database access.

---

## 🔍 Phase 0: Mandatory App & Database Discovery (Before Editing Config)

Before writing `ai-assistant-kit/adapter/app.config.ts`, the integrating agent MUST perform a full discovery scan of the host web app:

1. **Run the Built-In Codebase Feature Scanner (`scanner/codebaseFeatureScanner.ts`):**
   ```bash
   node --experimental-strip-types ./ai-assistant-kit/scanner/codebaseFeatureScanner.ts --root . --out ./ai-assistant-kit/adapter/feature-map.generated.json --md ./ASSISTANT_APP_FEATURES.md
   ```
   Pass the generated `features` array into `adapter.featureMap` so the assistant knows **what** every feature does, **where** it is located (route & `data-ai-id`), **who** can use it, **how** to use it, and **alternative methods**.
2. **Discover & Wire 100% of the Database Schema (`Supabase Auto-Introspection + entities[]`):**
   - Scan SQL schemas, Prisma/Drizzle/Mongoose models, Supabase tables, or REST endpoints.
   - Configure `supabase` in `app.config.ts` (`autoIntrospect: true`, `profileTable`, `subscriptionTable`, `orgColumns`, `sectorColumns`, `ownerColumns`, `redactedColumns`) AND set `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` on the server so the kit automatically introspects public tables and executes read-only, role-scoped queries & `"Who is <id>"` lookups deterministically (`server/db/`).
   - Map key domain models into `entities[]` with live `query(ctx, filters)`, `search(ctx, text)`, and `get(ctx, id)` functions — **never leave `return []` stubs**.
   - Enforce strict **server-side default-deny** isolation:
     - **`SUPER_ADMIN`**: Full Supabase read access across all admins, all users, all sectors/organizations, and **Free vs. Premium** subscription counts (`GET /api/assistant/super-admin/analytics`).
     - **`ADMIN` (Multi-Sector / Multi-Job Admins sharing identical UI)**: Hydrate verified `sectorId` / `organizationId` server-side from signed JWT claims or verified Supabase Auth + `profileTable` (`server/middleware/supabaseScopeResolver.ts`) so Admin A never accesses Admin B's sector data even on identical screens.
     - **`USER` (`END_USER`)**: Strictly locked to own personal records (`userId`).
3. **Register Pages, Guide Flows, Tools & Copy-Pasteable Master Prompt:**
   - Register every route in `pages[]` with `description`, `roles`, `whereLocated`, `howToUse`, `alternativeMethods`, and contextual `chips`.
   - Register key workflows in `guideFlows[]` and add matching `data-guide-id="..."` / `data-ai-id="..."` attributes on real UI elements.
   - Run [the Master Integration Prompt](./ai-assistant-kit/INTEGRATION_PROMPT.md) and verify both Free-Tier (`OPENROUTER_API_KEY` auto `:free` fallback / `GEMINI_API_KEY` / `GROQ_API_KEY`) and Paid keys work cleanly.
4. **Automatic Hybrid RAG & Serverless-Safe Indexing:**
   - Every `/chat` request awaits idempotent Hybrid Dense+BM25 RRF knowledge indexing (`server/rag/ensureIngested.ts` + `core/providers/rag/bm25.ts`) so cold serverless deployments (e.g. Vercel) never return empty RAG context.

---

## 📦 What Is in This Repository

```
.
├── README.md                      # Master integration manual (read this first)
├── INTEGRATION_PROMPT.md          # Complete new-app AI integration prompt (start here when forking!)
├── ai-assistant-kit.zip           # Pre-packaged standalone archive (ready to unzip into ./ai-assistant-kit)
├── 01_KIT_PACKAGING_SPEC.md       # Packaging architecture specification
├── 02_KIT_INTEGRATION_SPEC.md     # Agent integration specification for new web apps (F01–F20)
├── INTEGRATION_GUIDE.md           # 15-minute quickstart reference
├── CONFIG_REFERENCE.md            # Adapter contract reference
└── ai-assistant-kit/              # Self-contained drop-in folder (zero workspace aliases needed)
    ├── index.ts                   # Exports <AssistantWidget />, adapter contract, and server router
    ├── package-deps.json          # Exact open-source dependencies & versions
    ├── .env.example               # Server environment variable template (no secrets)
    ├── README.md                  # Kit technical guide
    ├── INTEGRATION_PROMPT.md      # Bundled copy of the complete integration prompt
    ├── FEATURES.md                # F01–F20 feature matrix & acceptance tests
    ├── INTEGRATION_CHECKLIST.md   # Ordered verification checklist
    ├── CHANGELOG.md               # Release notes (v1.0.3)
    ├── scanner/                   # Static codebase feature, route, UI anchor & DB table scanner CLI
    ├── adapter/                   # Host app configuration (ONLY folder you customize)
    │   ├── contract.ts            # 12-key TypeScript contract (+ supabase & featureMap support)
    │   ├── app.config.TEMPLATE.ts # Blank starter template for new web apps
    │   ├── app.config.ts          # Reference configuration example
    │   ├── entities/              # Database entity query/get/search & role scope predicates
    │   ├── pages/                 # Route configs & 3 contextual suggestion chips per page/role
    │   ├── guide-flows/           # Step-by-step interactive 3D avatar walkthroughs
    │   ├── tools/                 # Custom action tools (with confirmation preview card)
    │   ├── export-definitions/    # Custom export report schemas
    │   └── import-templates/      # Excel/CSV validation & bulk import schemas
    ├── assets/                    # Static assets
    │   ├── 3d/                    # 3D Avatar Three.js procedural geometry & kinematics
    │   ├── fonts/                 # Noto Sans & Noto Sans Malayalam / Arabic fonts for PDF export
    │   └── icons/                 # App & launcher icons
    ├── core/                      # 100% App-Independent Core Engine (relative imports only)
    │   ├── index.ts               # Core schemas, constants, and types
    │   ├── ui/                    # <AssistantWidget />, right-click menu, Panel, Composer, ExportCard, 3D Avatar
    │   ├── ui/utils/apiEndpoint.ts# URL normalizer (supports "", "/api", or "/api/assistant" cleanly)
    │   ├── engine/                # Conversation-scoped datasetState memory for follow-up exports
    │   ├── providers/             # OpenRouter (:free/Paid) -> Gemini -> Groq router + Hybrid BM25+Vector RAG
    │   ├── rag/                   # Feature & workflow knowledge builder (What/Where/Who/How/Alternatives)
    │   ├── import-export/         # SheetJS, PapaParse, jsPDF (Unicode fonts), docx
    │   ├── guide/                 # Co-browser DOM guide planner, TTS voice & positioning
    │   ├── credits/               # Organization credit meter (100 free/mo) & atomic checkAndConsume
    │   ├── payments/              # Razorpay test-mode orders & HMAC-SHA256 verification
    │   ├── security/              # Server-side AccessScope (JWT/sector/session), sanitization, rate limiting
    │   ├── history/               # Isolated per-user conversation persistence
    │   ├── usage/                 # Metering & security audit log
    │   └── i18n/                  # English & Malayalam UI & prompt localization
    ├── db/                        # PostgreSQL / Supabase migrations
    │   ├── schema/tables.sql      # Conversation, message, audit, chunks & match_assistant_chunks_scoped RPC
    │   ├── migrations/001_billing_credits.sql # Credits, subscriptions & payment tables
    │   └── rules/security_policies.sql        # Row-Level Security (RLS) policies
    ├── server/                    # Self-contained drop-in backend
    │   ├── index.ts               # mountAssistantRouter, createAssistantServerRouter, createAssistantNextHandler
    │   ├── auth.ts                # Adapter registry & session/JWT middleware
    │   ├── config.ts              # Env config loader & secret-redacting Pino logger
    │   ├── db/                    # Supabase OpenAPI introspector, scoped DB executor & deterministic lookup
    │   ├── middleware/            # Supabase verified JWT & profile sector scope resolver
    │   ├── rag/                   # Serverless-safe awaited knowledge ingestion (ensureIngested.ts)
    │   ├── llm/agentLoop.ts       # Streaming SSE tool-calling loop with deterministic DB grounding
    │   ├── tools/registry.ts      # query_entities, lookup_entity, query_platform_overview, export_data, start_guide
    │   ├── guides/guideService.ts # Role-scoped guide flow registry & fallback TTS
    │   ├── chips/suggestionChips.ts # Context-aware 3 role/page/entity suggestion chips engine
    │   └── routes/                # chat, guideStep, guides, chips, billing, payments, upload, actions, superAdmin
    └── tests/                     # Automated Node.js test suites (node --test)
        ├── role-matrix/
        ├── provider-fallback/     # Failover + Free & Paid API key resilience tests
        ├── db-introspection/      # Super Admin Free/Premium, Sector Admin isolation & "Who is X" tests
        ├── rag-hybrid/            # Hybrid BM25+Vector RAG, visibility gating & scanner tests
        ├── guide-and-chips/       # Guide clarifier /admin/bugs exclusion & contextual chips tests
        ├── import-export/
        ├── guide/
        ├── credits-payments/
        └── server-integration/    # Live HTTP route tests (/api/assistant/guide-step, /billing/status, etc.)
```

---

## ⚡ Quickstart: Connect to Any Web App in 3 Steps

### Step 1: Copy Kit, Install Open-Source Dependencies & Prepare DB

1. Copy `./ai-assistant-kit/` into your project root (or extract `ai-assistant-kit.zip`).
   - All internal kit imports use relative paths — **no monorepo aliases or `@ai-assistant/core` package required**.
2. Install every open-source runtime dependency listed in [`ai-assistant-kit/package-deps.json`](ai-assistant-kit/package-deps.json):

```bash
npm install @floating-ui/dom @google/genai @supabase/supabase-js clsx docx exceljs express express-rate-limit jsonwebtoken jspdf jspdf-autotable lucide-react mammoth multer openai papaparse pdfjs-dist pino razorpay sharp tailwind-merge three xlsx zod
npm install -D @types/express @types/jsonwebtoken @types/multer @types/papaparse @types/three
```

3. **Supabase PostgreSQL & pgvector Setup (Run Manually in Supabase SQL Editor OR via CLI/MCP):**
   - `ai-assistant-kit/db/schema/tables.sql` (includes `assistant_chunks` + `match_assistant_chunks_scoped` pgvector RPC)
   - `ai-assistant-kit/db/migrations/001_billing_credits.sql` (organization plans, credits & Razorpay payment tables)
   - `ai-assistant-kit/db/rules/security_policies.sql` (Row-Level Security isolation policies)

*(All 3 SQL scripts are included in the repository inside `ai-assistant-kit/db/`. Because PostgREST REST keys cannot run DDL directly, run them manually once in **Supabase Dashboard -> SQL Editor** unless your agent runs migrations via Supabase MCP/CLI. During local dev without Supabase, the kit runs cleanly in in-memory fallback mode.)*

4. Create `.env` from [`ai-assistant-kit/.env.example`](ai-assistant-kit/.env.example) (server-side only — never expose API secrets to browser bundles).

---

### Step 2: Fill the 12-Key Adapter (`assistant.config.ts`)

Copy [`ai-assistant-kit/adapter/app.config.TEMPLATE.ts`](ai-assistant-kit/adapter/app.config.TEMPLATE.ts) to `ai-assistant-kit/adapter/app.config.ts` (or `./assistant.config.ts`) and configure your application's domain:

```typescript
import { defineAssistantConfig } from './ai-assistant-kit/adapter/contract.ts';

export const myAppAdapter = defineAssistantConfig({
  // 1. App Identity, Languages & Theme Tokens
  app: {
    id: 'my-web-app',
    name: 'IUAC Ledger',
    shortDescription: 'Describe your web app in 1-2 sentences.',
    logo: '/favicon.svg',
    languages: ['en', 'ml'],
    defaultLocale: 'en',
    tone: 'helpful, clear, and concise',
    theme: {
      mode: 'light',
      colors: {
        primary: '#f97316',
        primaryText: '#ffffff',
        accent: '#0ea5e9',
        surface: '#ffffff',
        background: '#f8fafc',
        text: '#0f172a',
        textMuted: '#64748b',
        border: '#e2e8f0',
      },
      radii: { sm: '4px', md: '8px', lg: '16px', full: '9999px' },
      fonts: {
        body: 'system-ui, -apple-system, sans-serif',
        heading: 'inherit',
        mono: 'ui-monospace, monospace',
      },
      launcher: { position: 'bottom-right', label: 'Ask AI Assistant' },
    },
  },

  // 2. Server-Side Session / JWT Reader
  auth: {
    mode: 'custom',
    headerName: 'authorization',
    orgField: 'organizationId',
    roleField: 'role',
    userIdField: 'id',
    extractSession: (reqOrState) => {
      // Derive userId, role, and organizationId from verified server JWT/session
      return null;
    },
  },

  // 3. Role Hierarchy (Rank 0 = highest)
  roles: [
    { id: 'SUPER_ADMIN', label: 'Platform Super Admin', level: 0, scopeDescription: 'Platform analytics across orgs' },
    { id: 'ADMIN', label: 'Organization Admin', level: 1, scopeDescription: 'Full access within own organization' },
    { id: 'MANAGER', label: 'Manager', level: 2, scopeDescription: 'Assigned department or sector only' },
    { id: 'MEMBER', label: 'Member', level: 3, scopeDescription: 'Own records only' },
  ],

  // 4. Database Entities + Server-Side Scope Predicates (Default Deny)
  entities: [
    {
      name: 'invoice',
      label: 'Invoice',
      pluralLabel: 'invoices',
      collection: 'invoices',
      idField: 'id',
      nameField: 'title',
      orgField: 'organizationId',
      ownerIdField: 'userId',
      searchableFields: ['id', 'title', 'status'],
      fields: [
        { key: 'id', label: 'ID', type: 'string', searchable: true },
        { key: 'title', label: 'Title', type: 'string', searchable: true },
        { key: 'amount', label: 'Amount', type: 'currency' },
        { key: 'status', label: 'Status', type: 'string', searchable: true },
      ],
      displayFields: [
        { key: 'id', label: 'ID' },
        { key: 'title', label: 'Title' },
        { key: 'amount', label: 'Amount', format: 'currency' },
        { key: 'status', label: 'Status' },
      ],
      visibilityRules: { MEMBER: 'self', MANAGER: 'sector', ADMIN: 'org', SUPER_ADMIN: 'all' },
      scopePredicates: {
        MEMBER: (ctx, row) => row.userId === ctx.userId,
        ADMIN: (ctx, row) => row.organizationId === ctx.organizationId,
      },
      query: async (ctx, opts) => {
        // Call your real database / API here using ctx.organizationId / ctx.userId
        return [];
      },
      search: async (ctx, text) => {
        return [];
      },
      get: async (ctx, id) => {
        return null;
      },
    },
  ],

  // 5. Pages & Suggestion Chips (3 per page)
  pages: [
    {
      route: '/dashboard',
      pageName: 'Dashboard',
      guideAnchorIds: ['create-entry-btn', 'export-btn'],
      chips: [
        { id: 'dash-1', text: 'Show summary of pending items' },
        { id: 'dash-2', text: 'Export active accounts as Excel' },
        { id: 'dash-3', text: 'Guide me to create an entry' },
      ],
    },
  ],

  // 6. Step-by-Step 3D Avatar Guide Flows (F11)
  guideFlows: [
    {
      id: 'create-entry-guide',
      title: 'Record New Entry',
      triggerPhrases: ['guide me to record entry', 'how do i create an entry'],
      roles: ['admin', 'manager'],
      steps: [
        {
          id: 'step-open',
          route: '/dashboard',
          selector: '[data-guide-id="create-entry-btn"]',
          instructionEn: 'Click this button to open the new entry form.',
          completionCondition: 'click',
        },
      ],
    },
  ],

  // 7. Custom Action Tools (F06)
  tools: [],

  // 8. Import Templates (F07) & Export Definitions (F08)
  importTemplates: [],
  exportDefinitions: [],

  // 9. Credits (100 free monthly credits owned by Admin)
  credits: {
    freeMonthlyAllowance: 100,
    ownerRole: 'ADMIN',
    resetCycle: 'monthly',
    allowNonAdminOnFree: false,
    costs: { chat: 1, toolCall: 1, attachment: 2, export: 1, import: 3 },
  },

  // 10. Upgrade Plans (Razorpay Test Mode)
  plans: {
    currency: 'INR',
    monthlyPrice: 499,
    annualPrice: 4999,
    freeFeatures: ['100 AI credits / month for Admin'],
    premiumFeatures: ['Unlimited credits for all roles', 'Priority processing'],
  },

  // 11. Multi-Provider AI Router Order
  providers: {
    order: ['openrouter', 'gemini', 'groq'],
    models: {
      openrouter: { fast: 'google/gemini-2.5-flash', strong: 'anthropic/claude-3.5-sonnet', vision: 'openai/gpt-4o-mini' },
      gemini: { fast: 'gemini-2.5-flash', strong: 'gemini-2.5-pro', vision: 'gemini-2.5-flash' },
      groq: { fast: 'llama-3.3-70b-versatile', strong: 'llama-3.3-70b-versatile' },
    },
    timeoutMs: 25000,
    retriesPerProvider: 1,
  },

  // 12. Off-Topic Scope Guard
  scopeGuard: {
    appTopicDescription: 'Answer only questions about this web app, its workflows, and authorized user data.',
    allowedPublicTopics: ['login', 'create account', 'assistant features'],
    offTopicRefusal: 'I can only help with tasks and data inside this application.',
  },
});
```

---

### Step 3: Mount Backend Router & Embed Frontend Widget

#### A. Express / Node.js Backend (`server.ts`)
Use `mountAssistantRouter` from `./ai-assistant-kit/server/index.ts`. Do **not** hand-roll individual endpoints — `mountAssistantRouter` automatically mounts **every** required route (`/chat`, `/guide-step`, `/guides`, `/chips`, `/chips/click`, `/activity/abandoned`, `/billing/status`, `/billing/subscribe`, `/payments/*`, `/upload`, `/actions`, `/transcribe`, `/export`, `/import`, `/health`, and Unicode `/fonts/*`):

```typescript
import express from 'express';
import { mountAssistantRouter } from './ai-assistant-kit/server/index.ts';
import { myAppAdapter } from './ai-assistant-kit/adapter/app.config.ts';

const app = express();

// Mounts ALL assistant endpoints cleanly under BOTH /api/assistant/* and root /api/* aliases
mountAssistantRouter(app, '/api/assistant', myAppAdapter);

app.listen(5000, () => console.log('Server running on port 5000'));
```

#### B. Next.js App Router (`app/api/assistant/[...route]/route.ts`)
```typescript
import { createAssistantNextHandler } from '@/ai-assistant-kit/server/index.ts';
import { myAppAdapter } from '@/ai-assistant-kit/adapter/app.config.ts';

const handler = createAssistantNextHandler({ config: myAppAdapter });
export { handler as GET, handler as POST };
```

#### C. Frontend Root Layout (`App.tsx` / `RootLayout.tsx`)
Right-click context menu detection, mobile bottom-sheet responsiveness, 3D avatar launcher, and Guide Mode co-browsing are built directly into `<AssistantWidget />`:

```tsx
import React from 'react';
import { AssistantWidget } from './ai-assistant-kit/index.ts';
import { myAppAdapter } from './ai-assistant-kit/adapter/app.config.ts';

export default function AppLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="relative min-h-screen">
      <main>{children}</main>

      <AssistantWidget
        config={myAppAdapter}
        apiUrl="/api/assistant"
        session={{
          userId: currentUser.id,
          organizationId: currentUser.orgId,
          role: currentUser.role,
          displayName: currentUser.name,
        }}
        getAuthToken={() => getSessionJwt()}
        onAppCommand={(cmd, payload) => {
          if (cmd === 'NAVIGATE' && typeof payload.route === 'string') {
            navigate(payload.route);
          }
        }}
      />
    </div>
  );
}
```

> **Tag Interactive Elements for Guide Mode (F11):**  
> Add `data-guide-id="your-element-id"` to buttons, inputs, links, and forms in your UI so the 3D avatar pointer accurately highlights and walks users through real screens.

---

## 🛠️ Troubleshooting & Common Pitfalls (Fixed in v1.0.1+)

If you previously forked an older version or implemented custom backend endpoints manually, verify these common issues:

### 1. `Not found: POST /api/assistant/guide-step` when clicking Guide Mode
- **Why this happened:** Guide Mode calls `/guide-step` (or `/api/guide-step`). If the host app mounted `/api/assistant` manually without mounting `createGuideStepRouter` (or if `apiUrl="/api/assistant"` got concatenated with `/api/guide-step` into `/api/assistant/api/guide-step`), requests failed with `404`.
- **Solution (Built-in):**
  1. [`core/ui/utils/apiEndpoint.ts`](ai-assistant-kit/core/ui/utils/apiEndpoint.ts) (`buildAssistantApiUrl`) normalizes every endpoint across `apiUrl=""`, `"/api"`, and `"/api/assistant"` so duplicate `/api/assistant/api/...` paths never happen.
  2. [`server/index.ts`](ai-assistant-kit/server/index.ts) automatically mounts `createGuideStepRouter` on `/guide-step`, `/api/guide-step`, AND `/api/assistant/guide-step` (alongside `/guides`, `/chips`, `/billing`, `/payments`, `/upload`, `/actions`, `/transcribe`, `/chat`).
  3. Always use `mountAssistantRouter(app, '/api/assistant', myAppAdapter)` rather than wiring partial endpoints manually.

### 2. Header credit badge displays `100 / undefined credits`
- **Why this happened:** A custom `/api/assistant/billing/status` endpoint returned `{ creditsRemaining: 100 }` without `creditsMonthlyAllowance`.
- **Solution (Built-in + Backend Contract):**
  - `AssistantWidget.tsx` and `Panel.tsx` now normalize missing fields and default `creditsMonthlyAllowance` to `100`.
  - If you implement a custom billing endpoint instead of using `createBillingRouter`, always return the full snapshot:
    ```json
    {
      "orgId": "org_123",
      "plan": "free",
      "effectivePlan": "free",
      "creditsRemaining": 100,
      "creditsMonthlyAllowance": 100,
      "isAdmin": true,
      "canUseAssistant": true,
      "role": "ADMIN"
    }
    ```

### 3. Build fails with `Cannot find module '@ai-assistant/core'`
- **Solution:** Fixed in v1.0.1 — every internal import in `ai-assistant-kit/` uses relative paths. Ensure you copied the latest `ai-assistant-kit/` folder (`ai-assistant-kit/core/index.ts` must exist).

### 4. Gemini Guide/Transcription fails with invalid model error
- **Solution:** Set `GEMINI_API_KEY` in `.env`. Optionally override `GEMINI_MODEL=gemini-2.5-flash` (the kit defaults to `gemini-2.5-flash`, falling back automatically to Groq and local deterministic DOM planning if API keys are absent).

---

## 🎯 Features Overview (F01 – F20)

Full acceptance tests and architecture details are documented in [`ai-assistant-kit/FEATURES.md`](ai-assistant-kit/FEATURES.md) and [`02_KIT_INTEGRATION_SPEC.md`](02_KIT_INTEGRATION_SPEC.md):

| ID | Feature | Kit Implementation |
| :--- | :--- | :--- |
| **F01** | Context-Aware Side Panel & Right-Click | Built into `<AssistantWidget />`, `Panel.tsx`, `ContextMenu.tsx` |
| **F02** | Server-Side Role Hierarchy & Default Deny | `extractAccessScope` + `scopePredicates` in `adapter/app.config.ts` |
| **F03** | Private Per-User Chat History | `historyStore.ts` + Supabase RLS (`db/rules/security_policies.sql`) |
| **F04** | Live Universal Data Retrieval | Built-in `query_entities` tool invoking `entities[].query` |
| **F05** | Live Entity Identification ("Who is X?") | Built-in `lookup_entity` tool invoking `entities[].search` / `get` |
| **F06** | Scope Guard & Confirmed Agent Actions | `scopeGuard` + `tools[]` with interactive `ConfirmCard.tsx` |
| **F07** | Spreadsheet Import Agent (XLSX / CSV) | `importTemplates[]` + `parseSheet.ts` + `ImportPreview.tsx` |
| **F08** | Multi-Format Exporter (CSV, XLSX, PDF, DOCX) | `export_data` + `datasetState.ts` + bundled Unicode Noto fonts |
| **F09** | Role- & Page-Aware Chips (Max 3) | `GET /chips` resolved from `pages[].chips` + `pages[].actions` |
| **F10** | Interactive 3D Avatar Guide Engine | Three.js avatar + `GuideOverlay.tsx` + `[data-guide-id]` anchors |
| **F11** | File Ingestion & Screenshot Diagnosis | `Composer.tsx` + `/upload` + automatic vision model routing |
| **F12** | Organization Credits & Monthly Reset | `OrgCreditStore` (100/mo free default, Admin-owned) |
| **F13** | In-App Upgrade & Razorpay Test Mode | `/payments/create-order` + `/payments/verify` HMAC-SHA256 |
| **F14** | Sequential Provider Router + Circuit Breaker | `OpenRouter -> Gemini -> Groq` with 60s circuit breaker |
| **F15** | Performance & 3D Integrity | Lazy bundle, web-worker file prep, `avatarKinematics.ts` |
| **F16** | Open-Source-First Stack | Strictly MIT / Apache-2.0 / BSD libraries (`package-deps.json`) |
| **F17** | Bilingual English & Malayalam Switch | `core/i18n/` + voice synthesis language switching |
| **F18** | Usage Metering & Security Audit Log | `ai_usage_logs` + `globalUsageAndAuditStore` |
| **F19** | Automated Test Suites | 6 test suites verified via `node --test` |
| **F20** | Cloud & Vercel Production Readiness | Zero hardcoded localhost URLs; server-only secrets |

---

## 🔐 Environment Variables

Copy [`ai-assistant-kit/.env.example`](ai-assistant-kit/.env.example) to `.env` in your server root:

```env
PORT=5000
NODE_ENV=production
JWT_SECRET=replace_with_at_least_32_char_secret

# AI Providers (Server-Side Only)
OPENROUTER_API_KEY=sk-or-v1-...
GEMINI_API_KEY=AIzaSy...
GROQ_API_KEY=gsk_...

# Optional Database Persistence (falls back to in-memory if unset)
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_SERVICE_ROLE_KEY=eyJh...

# Optional Razorpay Billing (Test Mode)
RAZORPAY_KEY_ID=rzp_test_...
RAZORPAY_KEY_SECRET=...
RAZORPAY_WEBHOOK_SECRET=...
RAZORPAY_TEST_MODE=true
```

---

## 🧪 Verification Commands

Run all 6 automated kit test suites (including live Express router endpoint checks for `/api/assistant/guide-step`, `/api/guide-step`, `/api/assistant/billing/status`, `/api/assistant/chips`, `/api/assistant/guides`, and `/api/assistant/health`):

```bash
node --test ai-assistant-kit/tests/role-matrix/roleMatrix.test.ts ai-assistant-kit/tests/provider-fallback/fallback.test.ts ai-assistant-kit/tests/import-export/importExport.test.ts ai-assistant-kit/tests/guide/guideKinematics.test.ts ai-assistant-kit/tests/credits-payments/creditsPayments.test.ts ai-assistant-kit/tests/server-integration/serverRouter.test.ts
```

Verify standalone TypeScript compilation:

```bash
npx tsc --noEmit --target ES2022 --module ESNext --moduleResolution bundler --jsx react-jsx --allowImportingTsExtensions --skipLibCheck ai-assistant-kit/index.ts ai-assistant-kit/adapter/app.config.TEMPLATE.ts
```
