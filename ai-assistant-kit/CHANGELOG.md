# Changelog — AI Assistant Kit

All notable changes to the AI Assistant Kit are documented in this file.

## [1.0.4] - 2026-12-03

### Added & Upgraded (Component Libraries + Smart Page Navigation)
- **Smart Role-Scoped Page Navigation & Disambiguation (`core/navigation/pageNavigator.ts`, `core/search/fuzzyMatcher.ts`, `server/tools/registry.ts`, `server/llm/agentLoop.ts`):**
  - Replaced custom string-matching loops with **`fuse.js`** weighted fuzzy matching.
  - Added built-in `navigate_to_page` tool + offline/Free-tier pre-LLM fast-path: asking `"go to <page>"` / `"open <page>"` / `"go back"` / `"go home"` navigates directly to the destination and renders clickable **Suggested Pages** cards (`SuggestedPagesCard.tsx`) inside chat (including `"Already here"`, typo suggestions, compound `"go to X and do Y"`, and strict RBAC refusal + permitted alternatives when unauthorized).
  - When duplicate or multiple closely matching pages exist (e.g., multiple Settings/Report pages), the assistant automatically asks the user **which page they want** instead of guessing blindly.
- **Accessible `cmdk` Quick Page Switcher & `marked` Safe Markdown (`core/ui/components/PagePaletteDialog.tsx`, `MessageList.tsx`, `Panel.tsx`, `AssistantWidget.tsx`):**
  - Integrated **`cmdk`** (`Command.Dialog`) for instant grouped `⌘K` / header Pages palette search scoped to permitted pages, and replaced regex markdown splitting with **`marked.lexer`** rendering safe JSX with clickable internal route links.
- **Strict Modal Background Isolation & Deliberate Close (`core/ui/components/Panel.tsx`, `AssistantWidget.tsx`, `styles.ts`):**
  - Wrapped the AI Assistant panel in **`@radix-ui/react-dialog`** (`modal={true}`) with a full-viewport dimmed `.aia-modal-backdrop`, locking host background interaction, focus, and scrolling while the assistant modal is open; closes only when clicking outside the modal or clicking the Close button (never on `Escape` or mobile compact swipe).
- **Library-Backed Search & Guide Spotlight (`core/providers/rag/bm25.ts`, `server/guides/guideService.ts`, `core/ui/guide/driverSpotlight.ts`, `GuideOverlay.tsx`, `GuideCursor.tsx`):**
  - Replaced custom BM25 term/IDF loops with **`minisearch`** BM25+ indexing (`bm25.ts`), replaced custom guide keyword scoring loops with **`fuse.js`** (`guideService.ts` & `matchClarificationReply`), and upgraded Guide spotlighting & scroll-into-view with **`driver.js`** + **`@floating-ui/dom`**.

## [1.0.3] - 2026-12-03

### Added & Enhanced
- **Dual-Mode Live Supabase Auto-Introspection & Deterministic DB Engine (`server/db/supabaseIntrospector.ts`, `scopedDbExecutor.ts`, `deterministicQueryResolver.ts`):**
  - Automatically discovers public Supabase PostgREST tables & columns, separates organization/sector/owner/search/plan columns, permanently redacts secret columns, and answers `"Who is <id/name>"` and collection/count queries deterministically even when live LLMs skip tool calls or run offline.
- **Multi-Tenant Sector & Super Admin Personalization (`core/security/scope.ts`, `server/middleware/supabaseScopeResolver.ts`, `server/routes/superAdmin.ts`):**
  - Verifies Supabase Auth bearer JWTs + profile/membership sector bindings server-side (`service_role`).
  - `SUPER_ADMIN`: full read access across all Supabase tables, admins, users, and **Free vs. Premium** subscription breakdowns (`GET /super-admin/analytics` + `query_platform_overview` tool).
  - Sector `ADMIN`: strictly isolated to verified `sectorId` / `organizationId` even across identical shared UI screens.
  - `USER` / `END_USER`: strictly locked to own `userId` records.
- **Hybrid BM25 + Vector RAG & Codebase Feature Scanner (`core/providers/rag/bm25.ts`, `store.ts`, `retriever.ts`, `core/rag/featureKnowledgeBuilder.ts`, `scanner/codebaseFeatureScanner.ts`, `server/rag/ensureIngested.ts`):**
  - Combines dense cosine embeddings with BM25 lexical ranking via Reciprocal Rank Fusion (RRF), fixes `visibility` upsert + SQL RPC `match_assistant_chunks_scoped`, awaits ingestion cleanly on serverless cold starts, and scans host app codebases to document every feature's **What / Where / Who / How / Alternatives**.
- **Guide Mode & Contextual Chips Fixes (`core/guide/guideCoBrowser.ts`, `core/ui/guide/pageMap.ts`, `server/routes/guideStep.ts`, `core/ui/hooks/useGuideCoBrowser.ts`, `server/chips/suggestionChips.ts`):**
  - Excludes irrelevant bug/issue routes (e.g., `/admin/bugs`) from export clarifiers, fast-paths confirmed route navigation and `<main>`/`<dialog>` workspace actions in `<1ms`, prevents `"signal is aborted without reason"` with explicit abort reasons + shared 5.5s LLM deadline + client DOM fallback + route settlement wait, and generates context-aware 3 follow-up chips anchored to the active query/role/screen.
  - Prioritizes DOM elements by region (`dialog` -> `main` -> `other` -> `header` -> `nav`), filters breadcrumbs and oversized wrappers, ranks per-record routes (`Statements` before `Reports` for per-student goals) with descriptive option sublabels, expands export/download/search synonyms, forwards `pageHint` from adapter metadata, and blocks LLM selection of breadcrumbs, unrelated global header search bars, or circular current-route sidebar links.
- **Free-Tier & Paid API Key Auto-Resilience (`core/providers/providerChain.ts`, `embedder.ts`):**
  - OpenRouter `402` automatically fails over to `:free` models (`openrouter/free`, `llama-3.3-70b-instruct:free`, `gemini-2.5-flash-lite:free`) while preserving Paid models when credits exist; fixes Gemini `2.5-flash` deprecation check and adds `flash-lite` / Groq `8b-instant` rate-limit retries plus 15-min cooldown on OpenRouter `402` remote embeddings.

## [1.0.2] - 2026-12-02

### Added & Enhanced
- **Automatic Full-App & Database Context Injection (`server/llm/agentLoop.ts`):** `buildAdapterSystemPrompt` automatically exposes every role-permitted database entity (`entities[]` + searchable/display fields), app route (`pages[]`), interactive walkthrough (`guideFlows[]`), custom action (`tools[]`), and import template (`importTemplates[]`) into the agent context while strictly hiding forbidden entities (`Default Deny`).
- **Automatic Startup Knowledge Ingestion (`server/index.ts`):** `createAssistantServerRouter` automatically chunks and embeds `adapter.knowledge` plus a synthesized App Capabilities & Database Inventory into `vectorStore` at startup.
- **Filter Fallback in Adapter Queries (`server/entityRegistry/adapterQueryEngine.ts`):** Added server-side post-scope filter evaluation and `limit` slicing for `entities[].query` handlers.
- **Phase 0 Full Discovery Protocol (`README.md`):** Documented mandatory scanning of all database schemas, routes, forms, and actions when wiring the kit into a new web app.

## [1.0.1] - 2026-12-02

### Fixed & Improved
- **Self-Contained Kit Imports (Zero `@ai-assistant/core` Dependency)**: Added `core/index.ts` and `core/guide/definitions.ts` and rewrote all 52 `@ai-assistant/core` imports inside `ai-assistant-kit/` to clean relative imports so external web apps can copy or unzip the kit directly with no workspace aliases.
- **Complete Drop-In Server Router (`server/index.ts` & `mountAssistantRouter`)**: Wired `createAssistantServerRouter` and `mountAssistantRouter` with ALL F01–F20 routes (`chat`, `guide-step`, `guides`, `chips`, `billing`, `payments`, `upload`, `actions`, `transcribe`, `ingest`, `super-admin`, `health`, and Unicode `/fonts`), aliased cleanly across root, `/api`, and `/api/assistant` prefixes.
- **Guide Mode Routing Fix (`POST /api/assistant/guide-step`)**: Added `core/ui/utils/apiEndpoint.ts` (`buildAssistantApiUrl`) across `AssistantWidget`, `useChatStream`, `useGuideCoBrowser`, `useVoiceInput`, `Composer`, `GuideEngine`, and `VoiceController` so configuring `apiUrl="/api/assistant"`, `apiUrl="/api"`, or `apiUrl=""` routes cleanly without 404 or double `/api` prefixes.
- **Gemini Model Fix in Guide & Transcription**: Replaced hardcoded placeholder model string in `server/routes/guideStep.ts` and `server/routes/transcribe.ts` with `process.env.GEMINI_MODEL || 'gemini-2.5-flash'`.
- **Credit Pill `100 / undefined credits` Fix**: Normalized billing status responses in `AssistantWidget.tsx` and added safe `?? 100` fallback in `Panel.tsx`.
- **Ergonomic `<AssistantWidget />` & Adapter Contract**: `AssistantWidget` now accepts both explicit props (`appId`, `apiUrl`, `userKey`, `getAuthToken`, etc.) and `{ config, apiUrl, session }` shorthand. Updated `adapter/contract.ts` to support concise page `chips` and column definitions cleanly with zero TypeScript errors.
- **Node 22/24 Native TypeScript Compatibility**: Removed TS constructor parameter properties in `core/security/limits.ts` so `node --test` runs every server and core module directly.

## [1.0.0] - 2026-11-17

### Added
- **Core Package Extraction**: Complete separation of app-independent engine and UI from application-specific logic into `ai-assistant-kit/`.
- **Zero Hardcoded Core Words**: Sanitized all core modules to reference generic entities via adapter contract rather than application-specific keywords ("sector", "student", "admission number", "ledger").
- **12-Key Adapter Contract**: Defined exhaustive TypeScript contract in `adapter/contract.ts` covering `app`, `auth`, `roles`, `entities`, `pages`, `guideFlows`, `tools`, `importTemplates`, `exportDefinitions`, `credits`, `plans`, `providers`, and `scopeGuard`.
- **Worked Reference Adapter**: Bundled complete reference application adapter configuration in `adapter/app.config.ts` matching Khazna Campus Ledger.
- **Empty Adapter Starter**: Added `adapter/app.config.TEMPLATE.ts` for clean drop-in adoption in new applications.
- **Sequential Multi-Provider Router**: Implemented strict fallback order (`OpenRouter -> Gemini -> Groq`) with 3-strike circuit breaker and streaming SSE token recovery.
- **Vision-Aware Router**: Added automatic detection of image/screenshot attachments routing to multimodal vision models.
- **Role Scoping Engine**: Implemented server-side default-deny `AccessScope` derivation from authenticated sessions, blocking prompt-injection and client-side role tampering.
- **3D Avatar & Guide Skill v2**: Procedural 3D robot mascot (Three.js 29-mesh character) with spotlight element targeting, gaze kinematics, eye-closure on password fields, and bilingual (English/Malayalam) speech synthesis.
- **Credit & Billing Engine**: Free tier (100 credits/month owned by Admin) with calendar month reset, atomic balance decrements, and Razorpay test-mode upgrade integration with server-side HMAC signature verification.
- **Universal Data Exporter**: Open-source export engine generating CSV (with UTF-8 BOM), Excel (.xlsx), Word (.docx), and PDF with embedded Unicode Noto Sans Malayalam font.
- **Conversation-Scoped Dataset Memory**: Retains the last result set in session memory to guarantee "export the last answer" works reliably without "no previous dataset" errors.
- **Multimodal Ingestion**: Open-source client and server parsers for XLSX/CSV, PDF text extraction, and screenshot OCR diagnostics.
- **Test Matrix Suite**: Unit and integration test suites covering role isolation, sequential provider failover, format exporters, guide kinematics, and billing idempotency.
