# Changelog — AI Assistant Kit

All notable changes to the AI Assistant Kit are documented in this file.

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
