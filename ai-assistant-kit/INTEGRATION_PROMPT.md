# Master Prompt: Integrating AI Assistant Kit into a New Web Application

> **READ THIS FIRST AFTER FORKING OR EXTRACTING THE KIT!**  
> Copy and paste the prompt below directly to an AI coding agent working inside your target web application (Antigravity, Cursor, Windsurf, Copilot, Claude Code, or AI Studio) after placing `./ai-assistant-kit/` (and reading `README.md`) in the project root.

---

```text
You are integrating `./ai-assistant-kit/` into this web application so that the AI Assistant becomes a deeply aware, role-scoped copilot for EVERY feature, screen, tier, workflow, and live database record in this application.

================================================================================
STEP 0 — MANDATORY READING BEFORE INSPECTING OR WRITING CODE
================================================================================
1. Read the master `README.md` (both root `./README.md` and `./ai-assistant-kit/README.md`) completely.
2. Read `./02_KIT_INTEGRATION_SPEC.md` (if present) and `./ai-assistant-kit/INTEGRATION_CHECKLIST.md`.
3. Follow every rule below in strict order: analyze FIRST, confirm environment/API keys & DB SQL setup, implement cleanly SECOND, and verify EVERYTHING thoroughly at the end.

================================================================================
PHASE 1 — COMPLETE HOST WEB APP DISCOVERY & ANALYSIS (DO BEFORE CODING)
================================================================================
Before modifying files or writing `adapter/app.config.ts`, analyze EVERY aspect of this new web app and print a structured Discovery Summary covering (i)–(xi):

(i) & (iv) Application Identity, Purpose & Architecture:
- Identify what kind of web app this is (e.g., finance/ledger, SaaS CRM, ERP, portal, e-commerce, healthcare, etc.), its framework (Next.js App/Pages Router, Vite + React, Express, etc.), hosting target (e.g., Vercel, Node server), and state/auth architecture.

(ii) & (iii) Complete Feature & UI Location Inventory (100% Feature Awareness):
- Run the kit's built-in codebase scanner first:
  `node --experimental-strip-types ./ai-assistant-kit/scanner/codebaseFeatureScanner.ts --root . --out ./ai-assistant-kit/adapter/feature-map.generated.json --md ./ASSISTANT_APP_FEATURES.md`
- Then inspect every page, sidebar/nav item, tab, form, modal, export/import flow, and backend API endpoint manually to understand ALL 5 dimensions of every feature:
  1. **What** the feature is & **Why** it exists (business purpose).
  2. **Where** it is located (exact route URL, navigation menu/tab, section title, trigger button / `data-ai-id`).
  3. **Who** can use it (exact roles/tiers + Free vs. Premium plan gates).
  4. **How** to use it step-by-step (inputs, validations, expected results).
  5. **Alternative methods** (e.g., manual UI form vs. AI chat query/action vs. Excel/CSV bulk import vs. instant export vs. 3D Guide Mode walkthrough).

(v), (viii) & (xi) Complete Data & Database Analysis:
- Inspect ALL database schemas, migrations, Prisma/Drizzle models, Supabase tables, RLS policies, and API data payloads (`supabase/`, `prisma/`, `*.sql`, `.from('...')`).
- Catalog every table/entity, what kind of data is collected and stored, sensitive columns that must be redacted (passwords, hashes, tokens), primary lookup IDs/codes/names (so queries like `"Who is 1027"` resolve accurately), and how records relate to users, sectors/departments, and organizations.

(vi) & (vii) Tiers, Roles & Strict Isolation Boundaries:
- Identify EVERY access tier and role in this web app (e.g., `SUPER_ADMIN`, multiple Sector/Department/Job `ADMIN`s sharing the same UI, `MANAGER`, standard `USER` / `MEMBER`, `PUBLIC` guest, plus billing tiers like Free vs. Premium).
- Explicitly define the **exact boundary of each tier**:
  - **Super Admin (`SUPER_ADMIN`)**: Full cross-tenant Supabase read access across all admins, all users, all sectors/organizations, and Free vs. Premium subscription totals.
  - **Sector / Job Admins (`ADMIN`) sharing identical UI routes**: Even though multiple Admins use the same pages, enforce server-side verified `sectorId` / `organizationId` / `departmentId` binding from verified session/JWT claims or Supabase profile tables (`supabaseScopeResolver.ts`) so Admin A can NEVER see Admin B's sector/job data or platform-wide Super Admin totals.
  - **Normal Users (`USER` / `MEMBER` / `END_USER`)**: Strictly locked to their own personal `userId` records only (never other users' or admin data).
  - **Public / Unauthenticated (`PUBLIC`)**: Login/registration/public info only; zero private database access.
- Enforce **Default Deny** purely on the server side (`scope.ts`, `adapterQueryEngine.ts`, `scopedDbExecutor.ts`) — never trust client-spoofed roles or IDs.

(ix) & (x) Free vs. Paid AI API Keys, Supabase SQL & Environment Variables Check:
- Ask the user directly (and check `.env.example` / host env setup without printing real secrets):
  1. **Are your AI API keys (`OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `GROQ_API_KEY`) Free-Tier or Paid-Tier?**
     - Explain clearly: Free-tier OpenRouter keys automatically fall back on `402` to `:free` models (`OPENROUTER_FREE_MODEL` / `openrouter/free`), Gemini (`gemini-2.5-flash`) & Groq (`llama-3.3-70b-versatile`) work on both Free and Paid tiers with lightweight rate-limit fallbacks, while Paid keys use high-quota models directly without downgrades.
  2. **Have all required environment variables been added to local `.env` AND the hosting dashboard (e.g., Vercel Environment Variables)?**
     List and request every missing key cleanly with placeholders from `./ai-assistant-kit/.env.example`:
     - AI Providers: `OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `GROQ_API_KEY` (plus optional `OPENROUTER_FREE_MODEL`)
     - Database: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` (required on server for live Supabase introspection, RAG vector storage, credits, and Super Admin analytics), `SUPABASE_ANON_KEY`
     - Security & Billing: `JWT_SECRET`, `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `RAZORPAY_TEST_MODE`
  3. **Supabase SQL Schema Integration — MUST SHOW & TELL THE DEVELOPER CLEARLY:**
     - Locate the 3 repository SQL files:
       1. `./ai-assistant-kit/db/schema/tables.sql` (creates `assistant_conversations`, `assistant_messages`, `assistant_user_profile`, `assistant_chip_usage`, `assistant_audit_logs`, `assistant_action_logs`, pgvector `assistant_chunks`, and the `match_assistant_chunks_scoped` RAG RPC function)
       2. `./ai-assistant-kit/db/migrations/001_billing_credits.sql` (creates `organization`, `ai_credit_balance`, `ai_usage_log`, `subscription`, `payment`, `payment_webhook_event`, `billing_audit_log`)
       3. `./ai-assistant-kit/db/rules/security_policies.sql` (enables Row-Level Security policies per `auth.uid()`)
     - If you have Supabase MCP or CLI DB access connected in this workspace, apply these 3 SQL files AND **display a confirmation summary of every table/RPC created**.
     - **If Supabase SQL cannot be run automatically by you, you MUST clearly tell the developer AND show them the exact SQL / file paths to run manually:**
       - Give them step-by-step instructions: *"Open Supabase Dashboard -> SQL Editor -> New Query -> paste & run (1) `ai-assistant-kit/db/schema/tables.sql`, then (2) `ai-assistant-kit/db/migrations/001_billing_credits.sql`, then (3) `ai-assistant-kit/db/rules/security_policies.sql`."*
       - Include the copy-paste ready SQL code blocks (or exact file paths/links) in your response so the developer does NOT have to hunt for the SQL files, and ask them to confirm once executed before testing live Supabase persistence.
     - Also ensure your own host-app tables (`profiles`, `users`, `sectors`, `organizations`, `subscriptions`, etc.) have appropriate columns mapped cleanly in `app.config.ts -> supabase`.

================================================================================
PHASE 2 — CONNECT ALL AI ASSISTANT FEATURES TO THIS WEB APP
================================================================================
Only after completing and verifying Phase 1:
1. Configure `./ai-assistant-kit/adapter/app.config.ts` completely:
   - `app`: app identity, branding theme tokens, EN/ML personalization examples.
   - `auth`: verified session/JWT extraction (`resolveSession` / `extractSession`) + Supabase verified JWT bridge.
   - `roles`: exact tier hierarchy & permissions discovered in Phase 1.
   - `supabase`: `autoIntrospect: true`, `profileTable`, `subscriptionTable`, `orgColumns`, `sectorColumns`, `ownerColumns`, `redactedColumns`, `requireAdminTenantBinding: true`.
   - `entities[]`: live `query`, `search`, and `get` handlers wired to real database tables/APIs for accurate entity lookups (`"Who is <id/name>"`) and column-filtered reporting (`Default Deny`).
   - `featureMap` & `pages[]`: import `./adapter/feature-map.generated.json` (`features`) AND define every page with `description`, `roles`, `whereLocated`, `howToUse`, `alternativeMethods`, and role-aware context chips.
   - `guideFlows[]`, `tools[]` (with `needsConfirmation: true` for writes), `importTemplates[]`, `exportDefinitions[]`, `credits`, `plans`, `providers`, `scopeGuard`.
2. Mount backend & UI cleanly without altering the host app's layout, styles, or 3D avatar visuals:
   - Express: `mountAssistantRouter(app, '/api/assistant', myAppAdapter)`
   - Next.js App Router (`app/api/assistant/[...route]/route.ts`): `createAssistantNextHandler({ config: myAppAdapter })`
   - Root UI Layout: `<AssistantWidget config={myAppAdapter} apiUrl="/api/assistant" getAuthToken={...} session={...} onNavigate={(route) => router.push(route)} onAppCommand={...} />`
   - Decorate real UI buttons, tabs, links, forms, and export triggers with matching `data-guide-id="..."` / `data-ai-id="..."` attributes.
   - Install all runtime dependencies declared in `./ai-assistant-kit/package-deps.json` (`@radix-ui/react-dialog`, `cmdk`, `driver.js`, `fuse.js`, `marked`, `minisearch`, `@floating-ui/dom`, etc.).

================================================================================
PHASE 3 — FULL QA, SELF-AUDIT, LIST ALL UPDATES & TEST EVERYTHING
================================================================================
After finishing all integration edits, carefully inspect EVERYTHING to ensure zero mistakes, missing links, or regressions:
1. Run TypeScript & automated kit test suites:
   - `npx tsc --noEmit`
   - All test suites in `./ai-assistant-kit/tests/` (`role-matrix`, `db-introspection`, `rag-hybrid`, `guide-and-chips`, `provider-fallback`, `credits-payments`, `import-export`, `guide`, `server-integration`).
2. Verify EVERY feature end-to-end across EVERY tier (`SUPER_ADMIN`, multiple isolated `ADMIN` sectors on shared routes, `USER`, `PUBLIC`):
   - **Live Database Accuracy**: `"Who is <id/name>"` and collection/count queries return exact live database rows (never `"I don't have enough documentation context"`).
   - **Strict Tier Boundaries**:
     * `SUPER_ADMIN` can query Free vs. Premium user/org counts, all sector admins, and all database tables.
     * Sector `ADMIN` A gets ONLY Sector A rows and is politely refused Sector B / platform-wide queries.
     * `USER` gets ONLY own personal records and is refused other users / admin data.
   - **Whole-App RAG Awareness**: Asking what any feature does, where it lives, who can use it, how to use it, and alternative methods returns accurate grounded instructions.
   - **Guide Mode & Page Navigation**: Walkthroughs launch smoothly across routes with `driver.js` spotlighting + `@floating-ui/dom` positioning; `"go to <page>"` navigates to the requested page in Suggested Pages (`navigate_to_page` + `⌘K` `cmdk` switcher), asks the user when multiple similarly named pages exist, and blocks restricted admin routes for unauthorized roles.
   - **Contextual Suggestion Chips**: Tags dynamically adapt to current route, role tier, and queried record/conversation topic.
   - **Imports, Exports (CSV/XLSX/DOCX/PDF with Malayalam), Voice/Images & Billing/Credits**: All verified cleanly.
3. Produce a clear final report listing:
   - All updates & modified/created files
   - Exact Supabase SQL Editor instructions + copy-paste SQL blocks/paths (`tables.sql`, `001_billing_credits.sql`, `security_policies.sql`) and confirmation whether they were auto-applied or still need manual SQL Editor execution by the developer
   - All required environment variables (`OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `GROQ_API_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_ANON_KEY`, `JWT_SECRET`, `RAZORPAY_*`) + Free vs. Paid API key setup summary
   - Every test suite & role-matrix scenario result (pass/fail + exact scope).
```
