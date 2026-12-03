import type {
  ActionDefinition,
  AiConfig,
  AppConfig,
  AuthConfig,
  EntityDefinition,
  FeaturesConfig,
  KnowledgeDoc,
  PageAction,
  PlansConfig,
  ThemeConfig,
} from '../core/config/schema.ts';
import type {
  AssistantEntityConfig,
  EntityFieldSpec,
  PageActionConfig,
  ScopedEntityDef,
} from '../core/entityRegistry.ts';

/**
 * Runtime session context passed into adapter scope predicates and entity handlers.
 */
export interface AdapterSessionContext {
  userId: string;
  role: string;
  organizationId?: string;
  sectorId?: string;
  assignedSectors?: string[];
  ownerId?: string;
  email?: string;
  displayName?: string;
  metadata?: Record<string, unknown>;
  appState?: Record<string, unknown>;
}

/**
 * Per-role access scope predicate returning true when `ctx` may read `record`.
 */
export type RoleScopePredicate<TRecord = Record<string, unknown>> = (
  ctx: AdapterSessionContext,
  record: TRecord
) => boolean;

export type AdapterRecord = Record<string, unknown>;

export interface AdapterEntityQueryFilters {
  filters?: Record<string, unknown>;
  sortBy?: string;
  sortDir?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
}

export interface AdapterEntityFieldDef {
  key: string;
  label: string;
  type?: string;
  format?: 'text' | 'currency' | 'date' | 'array' | 'boolean';
  required?: boolean;
  searchable?: boolean;
  detail?: boolean;
  sensitive?: boolean;
}

export interface AdapterDisplayFieldDef {
  key: string;
  label: string;
  format?: 'text' | 'currency' | 'date' | 'array' | 'boolean';
}

export interface AdapterEntityDef<TRecord extends AdapterRecord = AdapterRecord> {
  name: string;
  label: string;
  pluralLabel?: string;
  collection: string;
  idField: string;
  nameField: string;
  nameLabel?: string;
  fields: AdapterEntityFieldDef[];
  searchableFields: string[];
  displayFields: AdapterDisplayFieldDef[];
  detailFields?: AdapterDisplayFieldDef[];
  defaultExportColumns?: string[];
  sensitiveFields?: string[];
  relations?: Array<{
    entity: string;
    localField: string;
    foreignField: string;
    label?: string;
  }>;
  orgField?: string;
  sectorField?: string;
  ownerIdField?: string;
  roleField?: string;
  keywords?: string[];
  visibilityRules: Record<string, 'all' | 'org' | 'sector' | 'self' | 'none'>;
  scopePredicates?: Record<string, RoleScopePredicate<TRecord>>;
  query?: (ctx: AdapterSessionContext, filters?: AdapterEntityQueryFilters) => Promise<TRecord[]> | TRecord[];
  get?: (ctx: AdapterSessionContext, id: string) => Promise<TRecord | null> | TRecord | null;
  search?: (ctx: AdapterSessionContext, text: string) => Promise<TRecord[]> | TRecord[];
}

export interface AdapterRoleDef {
  id: string;
  name?: string;
  label: string;
  level: number;
  authMethod?: string;
  description?: string;
  scopeDescription: string;
  permissions?: string[];
  canExport?: boolean;
  canImport?: boolean;
  canExecuteActions?: boolean;
}

export interface AdapterPageChipDef {
  id: string;
  text: string;
  textMl?: string;
  prompt?: string;
  roles?: string[];
}

export interface AdapterPageDef {
  pageId?: string;
  route: string;
  routePatterns?: string[];
  pageName: string;
  title?: string;
  description?: string;
  category?: string;
  roles?: string[];
  whereLocated?: string;
  howToUse?: string[];
  alternativeMethods?: string[];
  relatedEntities?: string[];
  actions?: PageAction[];
  chips?: AdapterPageChipDef[];
  guideAnchorIds?: string[];
}

export interface AdapterGuideStepDef {
  id: string;
  route: string;
  selector: string;
  instructionEn: string;
  instructionMl?: string;
  completionCondition: 'click' | 'input' | 'route_change' | 'submit' | 'manual';
  expectedRoute?: string;
  sensitive?: boolean;
}

export interface AdapterGuideFlowDef {
  id: string;
  title: string;
  triggerPhrases: string[];
  roles: string[];
  steps: AdapterGuideStepDef[];
}

export interface AdapterToolParam {
  type: 'string' | 'number' | 'boolean' | 'array' | 'object';
  description: string;
  required?: boolean;
  enum?: string[];
}

export interface AdapterToolDef {
  name: string;
  description: string;
  parameters: Record<string, AdapterToolParam>;
  roles: string[];
  risk: 'read' | 'write';
  needsConfirmation: boolean;
  handler: (
    args: Record<string, unknown>,
    ctx: AdapterSessionContext
  ) => Promise<{
    ok: boolean;
    summary: string;
    data?: unknown;
    uiAction?: Record<string, unknown>;
  }>;
}

export interface AdapterImportColumnDef {
  key: string;
  label: string;
  aliases?: string[];
  type: 'string' | 'number' | 'email' | 'date' | 'enum' | 'currency';
  required?: boolean;
  enumValues?: string[];
  min?: number;
  max?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
}

export interface AdapterImportTemplateDef {
  templateId?: string;
  id?: string;
  name?: string;
  label?: string;
  description?: string;
  targetTool?: string;
  allowedRoles?: string[];
  areaAliases?: string[];
  columns: AdapterImportColumnDef[];
}

export interface AdapterExportColumnDef {
  key: string;
  label: string;
  format?: 'text' | 'currency' | 'date' | 'array' | 'boolean';
}

export interface AdapterExportDef {
  id: string;
  entity: string;
  title: string;
  filenamePrefix: string;
  formats: Array<'csv' | 'xlsx' | 'pdf' | 'docx'>;
  columns: AdapterExportColumnDef[];
  allowedRoles?: string[];
  supportsUnicodePdf?: boolean;
}

export interface AdapterCreditsConfig {
  freeMonthlyAllowance: number;
  ownerRole: string;
  resetCycle: 'monthly';
  allowNonAdminOnFree: boolean;
  costs: {
    chat: number;
    toolCall: number;
    attachment: number;
    export: number;
    import: number;
  };
}

export interface AdapterPlansConfig {
  currency: string;
  monthlyPrice: number;
  annualPrice: number;
  freeFeatures: string[];
  premiumFeatures: string[];
}

export interface AdapterProvidersConfig {
  order: Array<'openrouter' | 'gemini' | 'groq'>;
  models: {
    openrouter?: { fast: string; strong: string; vision: string };
    gemini?: { fast: string; strong: string; vision: string };
    groq?: { fast: string; strong: string };
  };
  timeoutMs: number;
  retriesPerProvider: number;
}

export interface AdapterScopeGuardConfig {
  appTopicDescription: string;
  allowedPublicTopics: string[];
  publicGuideRoutes?: string[];
  publicBlockedKeywords?: string[];
  offTopicRefusal: string;
}

export interface AdapterSupabaseConfig {
  /** Enable automatic PostgREST schema discovery & read-only scoped queries (default true when SUPABASE_URL + service key exist). */
  autoIntrospect?: boolean;
  /** Profile or user-membership table checked when hydrating Supabase JWT claims. */
  profileTable?: string;
  /** Subscription or plan status table inspected for Super Admin Free vs. Premium analytics. */
  subscriptionTable?: string;
  /** Optional explicit allowlist of Supabase tables accessible to the assistant. */
  allowedTables?: string[];
  /** Tables excluded from discovery & queries (internal/sensitive tables are always blocked). */
  excludedTables?: string[];
  /** Shared reference tables readable by any authenticated role without per-row tenant filtering. */
  sharedReadOnlyTables?: string[];
  /** Column names identifying organization isolation (default: organization_id, org_id, tenant_id). */
  orgColumns?: string[];
  /** Column names identifying sector/department/job isolation (default: sector_id, department_id, job_id, scope_id). */
  sectorColumns?: string[];
  /** Column names identifying end-user ownership (default: user_id, owner_id, member_id, created_by, email). */
  ownerColumns?: string[];
  /** Extra sensitive column names permanently redacted from all results. */
  redactedColumns?: string[];
  /** Require verified org or sector claim for ADMIN queries in multi-tenant mode (default true). */
  requireAdminTenantBinding?: boolean;
}

export interface AdapterFeatureMapEntry {
  id: string;
  title: string;
  what: string;
  where: string;
  route?: string;
  who: string[];
  howToUse: string[];
  alternativeMethods?: string[];
  relatedEntities?: string[];
  dataAiIds?: string[];
}

export interface AssistantKitAdapter {
  /** 1. App metadata, default languages, logo & theme tokens */
  app: Omit<AppConfig, 'scopeRules'> & {
    scopeRules?: string;
    shortDescription: string;
    theme: ThemeConfig;
    personalizationExamples?: {
      displayNamePlaceholder?: string;
      instructionsPlaceholder?: string;
    };
  };
  /** 2. Authentication & session extractor config */
  auth: AuthConfig & {
    extractSession?: (reqOrState: Record<string, unknown>) => AdapterSessionContext | null;
  };
  /** 3. Role hierarchy definitions (level 0 highest -> higher numbers lower) */
  roles: AdapterRoleDef[];
  /** 4. Entities registry with fields, scope predicates, and live query/get/search handlers */
  entities: AdapterEntityDef[];
  /** 5. App pages, possible actions, per-role chips, and guide anchors */
  pages: AdapterPageDef[];
  /** 6. Interactive step-by-step 3D avatar guide flows */
  guideFlows: AdapterGuideFlowDef[];
  /** 7. Custom action tools registered beyond built-ins */
  tools: AdapterToolDef[];
  /** 8a. Spreadsheet import templates */
  importTemplates: AdapterImportTemplateDef[];
  /** 8b. Export file schema definitions */
  exportDefinitions: AdapterExportDef[];
  /** 9. Credits rules (100/month free default, owned by Admin) */
  credits: AdapterCreditsConfig;
  /** 10. Subscription plans & upgrade page features */
  plans: AdapterPlansConfig;
  /** 11. Multi-provider fallback configuration (OpenRouter -> Gemini -> Groq) */
  providers: AdapterProvidersConfig;
  /** 12. Scope guard policy to refuse off-topic queries politely */
  scopeGuard: AdapterScopeGuardConfig;
  /** Optional site-wide general chips & knowledge snippets */
  generalChips?: PageAction[];
  knowledge?: KnowledgeDoc[];
  /** Optional Supabase schema introspection & multi-tenant scoping overrides */
  supabase?: AdapterSupabaseConfig;
  /** Optional pre-scanned codebase feature inventory (generated by scanner/codebaseFeatureScanner.ts) */
  featureMap?: AdapterFeatureMapEntry[];
}

export function defineAssistantAdapter(adapter: AssistantKitAdapter): AssistantKitAdapter {
  return adapter;
}

/** Convenience alias matching integration documentation & starter configs. */
export const defineAssistantConfig = defineAssistantAdapter;

/**
 * Projects the 12-key Adapter Contract down to `AssistantEntityConfig`
 * consumed by chips, entityRegistry, and server routing.
 */
export function toAssistantEntityConfig(adapter: AssistantKitAdapter): AssistantEntityConfig {
  const entities: ScopedEntityDef[] = adapter.entities.map((e) => {
    const mappedVisibility: Record<string, 'all' | 'org' | 'scope' | 'self' | 'none'> = {};
    for (const [roleKey, visVal] of Object.entries(e.visibilityRules)) {
      mappedVisibility[roleKey] = visVal === 'sector' ? 'scope' : visVal;
    }
    return {
      type: e.name,
      label: e.label,
      pluralLabel: e.pluralLabel,
      collection: e.collection,
      idField: e.idField,
      nameField: e.nameField,
      nameLabel: e.nameLabel,
      defaultExportColumns: e.defaultExportColumns,
      sensitiveFields: e.sensitiveFields,
      roleField: e.roleField,
      orgField: e.orgField,
      scopeField: e.sectorField,
      ownerIdField: e.ownerIdField,
      searchableFields: e.searchableFields,
      displayFields: e.displayFields.map((d) => ({
        key: d.key,
        label: d.label,
        format: d.format || 'text',
      })) as EntityFieldSpec[],
      detailFields: e.detailFields?.map((d) => ({
        key: d.key,
        label: d.label,
        format: d.format || 'text',
      })) as EntityFieldSpec[] | undefined,
      visibilityRules: mappedVisibility,
      keywords: e.keywords,
    };
  });

  const pages = adapter.pages.map((p) => {
    const actions: PageActionConfig[] =
      p.actions ||
      (p.chips || []).map((c) => ({
        id: c.id,
        label: c.text,
        labelMl: c.textMl,
        prompt: c.prompt || c.text,
        roles: c.roles,
      }));
    return {
      pageId: p.pageId || p.route || 'page',
      title: p.title || p.pageName,
      routePatterns: p.routePatterns && p.routePatterns.length > 0 ? p.routePatterns : [p.route],
      actions,
    };
  });

  return {
    appId: adapter.app.id,
    appName: adapter.app.name,
    entities,
    pages,
    generalChips: adapter.generalChips || [],
    scopeGuard: adapter.scopeGuard,
  };
}

export type { ActionDefinition, AiConfig, EntityDefinition, FeaturesConfig, PlansConfig };
