# Master Prompt: Integrating AI Assistant Kit into a New Web Application

Copy and paste the prompt below directly to an AI coding agent working inside your target web application (e.g. Antigravity, Cursor, Windsurf, Copilot, or Claude Code) after placing `./ai-assistant-kit/` in the project root:

---

```text
You are integrating `./ai-assistant-kit/` into this web application so that the AI Assistant has FULL knowledge of every feature, UI location, user workflow, alternative method, and LIVE role-scoped database access across the entire app.

Before writing any code:
1. Read `./ai-assistant-kit/README.md`, `./ai-assistant-kit/INTEGRATION_CHECKLIST.md`, and (if present) `./02_KIT_INTEGRATION_SPEC.md` carefully.
2. Inspect `.env` / environment configuration (without printing or leaking secrets) and check which AI keys (Free Tier or Paid: `OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `GROQ_API_KEY`) and database keys (`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_ANON_KEY`) are used by this app.

MANDATORY EXECUTION STEPS (DO IN ORDER):

PHASE 1 — WHOLE-APP CODEBASE & DATABASE DISCOVERY:
1. Run the kit's codebase scanner to automatically catalog all routes, buttons, export/import triggers, `data-ai-id`s, and Supabase table references:
   `node --experimental-strip-types ./ai-assistant-kit/scanner/codebaseFeatureScanner.ts --root . --out ./ai-assistant-kit/adapter/feature-map.generated.json --md ./ASSISTANT_APP_FEATURES.md`
2. Manually inspect the host app's auth/session logic, database schema / migrations (`supabase/`, `prisma/`, SQL files), and UI pages/navigation to ensure NO route, role, sector/department column, subscription/plan column, or core action was missed.

PHASE 2 — CONFIGURE MULTI-TENANT ROLE ISOLATION & LIVE SUPABASE ACCESS:
1. Open `./ai-assistant-kit/adapter/app.config.ts` (copy from `app.config.TEMPLATE.ts` if creating fresh) and populate:
   - `featureMap`: import the generated `features` array from `./feature-map.generated.json` AND enrich `pages[]` with complete `description`, `roles`, `whereLocated`, `howToUse`, `alternativeMethods`, and `actions`.
   - `supabase`: set `autoIntrospect: true`, `profileTable`, `subscriptionTable`, `orgColumns`, `sectorColumns`, `ownerColumns`, `redactedColumns`, and `requireAdminTenantBinding: true`.
   - `entities[]`: implement live `query`, `get`, and `search` handlers for every key domain table so lookups like `"Who is <id/name>"` and analytical queries execute deterministically against live database data.
   - `roles[]`: map this app's exact roles cleanly:
     * **Super Admin (`SUPER_ADMIN`)**: full Supabase access across all admins, all users, all sectors/organizations, and Free vs. Premium subscription counts.
     * **Admin / Sector Manager (`ADMIN`)**: even when multiple Admins share identical UI routes for different sectors/jobs, verify each Admin's `sectorId` / `organizationId` server-side from verified JWT claims or Supabase `profiles` lookup so Admin A NEVER sees Admin B's sector data.
     * **Normal User (`USER` / `MEMBER` / `END_USER`)**: strictly locked to their own `userId` / personal records only.
2. In `ai-assistant-kit/db/schema/tables.sql`, `db/rules/security_policies.sql`, and `db/migrations/001_billing_credits.sql`, ensure all kit SQL migrations (including `match_assistant_chunks_scoped` RPC) are applied or documented for Supabase SQL Editor.

PHASE 3 — MOUNT SERVER & UI CLEANLY (FREE & PAID KEY SAFE):
1. Mount ALL routes using `mountAssistantRouter(app, '/api/assistant', myAppAdapter)` (Express) OR `createAssistantNextHandler({ config: myAppAdapter })` (Next.js `/api/assistant/[...route]/route.ts`).
2. Mount `<AssistantWidget config={myAppAdapter} apiUrl="/api/assistant" getAuthToken={() => getCurrentSessionJwt()} session={...} onAppCommand={...} />` in the root app layout without changing existing styles, layout, or 3D avatar visuals.
3. Add `data-guide-id="..."` or `data-ai-id="..."` attributes on key navigation links, forms, export buttons, and modal triggers so Guide Mode highlights and navigates accurately across routes.

PHASE 4 — EXHAUSTIVE MULTI-ROLE & FEATURE VERIFICATION:
Run `npx tsc --noEmit` and run the kit's automated test suites plus host-app verification across EVERY role (`SUPER_ADMIN`, multiple isolated `ADMIN` sectors on shared screens, `USER`, `PUBLIC`):
1. Live DB Accuracy: `"Who is <real_id>"` returns verified DB details (never `"I don't have enough documentation context"`).
2. Super Admin vs. Sector Admin vs. User Isolation:
   - Super Admin gets total users, all admins, and Free vs. Premium counts.
   - Sector Admin A gets Sector A rows only and is refused Sector B / platform-wide metrics.
   - Normal User gets own records only and is refused other users / admin data.
3. Whole-App RAG Awareness: asking how/where a feature works returns exact route, purpose, allowed roles, step-by-step usage, and alternative methods.
4. Guide Mode: asking `"Guide me to download report"` navigates directly without `"signal is aborted without reason"`, without unrelated routes like `/admin/bugs`, and completes walkthroughs smoothly.
5. Contextual Tags: suggestion chips adapt to current page, role, and conversation topic.
6. Free & Paid Keys: works cleanly whether using `$0` Free-Tier API keys (OpenRouter `:free`, Gemini Free, Groq Free) or Paid keys.

Provide a complete final verification report listing all modified files, SQL migrations, required env vars, and test results.
```
