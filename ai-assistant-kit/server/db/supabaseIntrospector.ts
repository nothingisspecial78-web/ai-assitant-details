import type { AdapterSupabaseConfig } from '../../adapter/contract.ts';
import type { KnowledgeDoc } from '../../core/index.ts';

export interface IntrospectedColumn {
  name: string;
  type: string;
  format?: string;
  description?: string;
  isPrimaryKey?: boolean;
}

export interface IntrospectedTable {
  name: string;
  columns: IntrospectedColumn[];
  primaryKey: string;
  orgColumns: string[];
  sectorColumns: string[];
  ownerColumns: string[];
  searchColumns: string[];
  planColumns: string[];
  roleColumns: string[];
  redactedColumns: string[];
  isSharedReadOnly: boolean;
}

export interface IntrospectedSchemaSnapshot {
  fetchedAtMs: number;
  tables: IntrospectedTable[];
  tableMap: Map<string, IntrospectedTable>;
}

const DEFAULT_ORG_COLUMN_PATTERNS = [
  'organization_id',
  'org_id',
  'tenant_id',
  'workspace_id',
  'institution_id',
  'company_id',
];

const DEFAULT_SECTOR_COLUMN_PATTERNS = [
  'sector_id',
  'sector_code',
  'sector',
  'department_id',
  'department',
  'job_id',
  'job_scope',
  'unit_id',
  'scope_id',
  'division_id',
  'branch_id',
];

const DEFAULT_OWNER_COLUMN_PATTERNS = [
  'user_id',
  'owner_id',
  'member_id',
  'account_owner_id',
  'created_by',
  'author_id',
  'auth_user_id',
  'email',
  'user_email',
];

const DEFAULT_SEARCH_COLUMN_PATTERNS = [
  'code',
  'record_code',
  'account_code',
  'account_no',
  'account_number',
  'roll_no',
  'admission_no',
  'employee_id',
  'reference_no',
  'ref_no',
  'slug',
  'username',
  'name',
  'full_name',
  'display_name',
  'title',
  'email',
  'phone',
  'id',
];

const DEFAULT_PLAN_COLUMN_PATTERNS = [
  'plan',
  'plan_tier',
  'tier',
  'subscription_tier',
  'subscription_status',
  'is_premium',
  'billing_plan',
  'membership_tier',
];

const DEFAULT_ROLE_COLUMN_PATTERNS = [
  'role',
  'user_role',
  'account_type',
  'member_role',
  'job_role',
];

const SENSITIVE_COL_REGEX =
  /(?:^|_)(?:password|passcode|pin|hash|password_hash|salt|secret|token|access_token|refresh_token|api_key|private_key|webhook_secret)(?:$|_)/i;

const INTERNAL_ASSISTANT_TABLE_SET = new Set([
  'assistant_audit_logs',
  'assistant_action_logs',
  'assistant_chunks',
  'assistant_conversations',
  'assistant_messages',
  'assistant_user_profile',
  'assistant_chip_usage',
  'payment_webhook_event',
  'billing_audit_log',
  'spatial_ref_sys',
]);

const SCHEMA_CACHE = new Map<string, IntrospectedSchemaSnapshot>();
const SCHEMA_TTL_MS = 5 * 60 * 1000;

function normalizeIdentifierList(list?: string[]): Set<string> {
  return new Set((list || []).map((v) => v.trim().toLowerCase()).filter(Boolean));
}

function classifyTableColumns(
  tableName: string,
  columns: IntrospectedColumn[],
  cfg?: AdapterSupabaseConfig
): IntrospectedTable {
  const customOrg = normalizeIdentifierList(cfg?.orgColumns);
  const customSector = normalizeIdentifierList(cfg?.sectorColumns);
  const customOwner = normalizeIdentifierList(cfg?.ownerColumns);
  const customRedacted = normalizeIdentifierList(cfg?.redactedColumns);
  const sharedSet = normalizeIdentifierList(cfg?.sharedReadOnlyTables);

  const orgColumns: string[] = [];
  const sectorColumns: string[] = [];
  const ownerColumns: string[] = [];
  const searchColumns: string[] = [];
  const planColumns: string[] = [];
  const roleColumns: string[] = [];
  const redactedColumns: string[] = [];

  for (const col of columns) {
    const lower = col.name.toLowerCase();
    if (SENSITIVE_COL_REGEX.test(lower) || customRedacted.has(lower)) {
      redactedColumns.push(col.name);
      continue;
    }
    if (customOrg.has(lower) || DEFAULT_ORG_COLUMN_PATTERNS.includes(lower)) {
      orgColumns.push(col.name);
    }
    if (customSector.has(lower) || DEFAULT_SECTOR_COLUMN_PATTERNS.includes(lower)) {
      sectorColumns.push(col.name);
    }
    if (customOwner.has(lower) || DEFAULT_OWNER_COLUMN_PATTERNS.includes(lower)) {
      ownerColumns.push(col.name);
    }
    if (
      DEFAULT_SEARCH_COLUMN_PATTERNS.includes(lower) ||
      /(?:_no|_code|_number|_id|_name|name|title|email)$/i.test(lower)
    ) {
      if (col.type === 'string' || col.type === 'integer' || col.type === 'number' || !col.type) {
        searchColumns.push(col.name);
      }
    }
    if (DEFAULT_PLAN_COLUMN_PATTERNS.includes(lower)) {
      planColumns.push(col.name);
    }
    if (DEFAULT_ROLE_COLUMN_PATTERNS.includes(lower)) {
      roleColumns.push(col.name);
    }
  }

  const pk =
    columns.find((c) => c.isPrimaryKey)?.name ||
    columns.find((c) => c.name.toLowerCase() === 'id')?.name ||
    columns[0]?.name ||
    'id';

  return {
    name: tableName,
    columns,
    primaryKey: pk,
    orgColumns,
    sectorColumns,
    ownerColumns,
    searchColumns,
    planColumns,
    roleColumns,
    redactedColumns,
    isSharedReadOnly: sharedSet.has(tableName.toLowerCase()),
  };
}

/**
 * Parses a PostgREST OpenAPI v2/v3 Swagger spec into normalized table definitions.
 */
export function parsePostgrestOpenApiSchema(
  openApiDoc: Record<string, unknown>,
  cfg?: AdapterSupabaseConfig
): IntrospectedSchemaSnapshot {
  const definitions =
    (openApiDoc.definitions as Record<string, Record<string, unknown>> | undefined) ||
    ((openApiDoc.components as Record<string, unknown> | undefined)?.schemas as
      | Record<string, Record<string, unknown>>
      | undefined) ||
    {};

  const allowedSet = normalizeIdentifierList(cfg?.allowedTables);
  const excludedSet = normalizeIdentifierList(cfg?.excludedTables);
  const tables: IntrospectedTable[] = [];
  const tableMap = new Map<string, IntrospectedTable>();

  for (const [rawName, def] of Object.entries(definitions)) {
    if (!rawName || rawName.startsWith('rpc/')) continue;
    const lowerName = rawName.toLowerCase();
    if (INTERNAL_ASSISTANT_TABLE_SET.has(lowerName) || excludedSet.has(lowerName)) continue;
    if (allowedSet.size > 0 && !allowedSet.has(lowerName)) continue;

    const props = (def?.properties || {}) as Record<string, Record<string, unknown>>;
    const cols: IntrospectedColumn[] = [];
    for (const [colName, colDef] of Object.entries(props)) {
      const desc = typeof colDef?.description === 'string' ? colDef.description : undefined;
      cols.push({
        name: colName,
        type: String(colDef?.type || colDef?.format || 'string'),
        format: typeof colDef?.format === 'string' ? colDef.format : undefined,
        description: desc,
        isPrimaryKey: Boolean(desc && /<pk\b/i.test(desc)),
      });
    }

    if (cols.length === 0) continue;
    const tableInfo = classifyTableColumns(rawName, cols, cfg);
    tables.push(tableInfo);
    tableMap.set(lowerName, tableInfo);
  }

  tables.sort((a, b) => a.name.localeCompare(b.name));
  return {
    fetchedAtMs: Date.now(),
    tables,
    tableMap,
  };
}

/** Clears cached Supabase OpenAPI schema metadata. */
export function clearIntrospectedSchemaCache(): void {
  SCHEMA_CACHE.clear();
}

/**
 * Fetches and caches live Supabase PostgREST OpenAPI schema metadata using `service_role`.
 * Safe no-op returning an empty snapshot if Supabase URL/key is absent or unreachable.
 */
export async function introspectSupabaseSchema(params: {
  supabaseUrl?: string;
  supabaseServiceRoleKey?: string;
  supabaseConfig?: AdapterSupabaseConfig;
  fetchImpl?: typeof fetch;
  forceRefresh?: boolean;
}): Promise<IntrospectedSchemaSnapshot> {
  const { supabaseUrl, supabaseServiceRoleKey, supabaseConfig, fetchImpl = fetch, forceRefresh } = params;

  if (!supabaseUrl || !supabaseServiceRoleKey || supabaseConfig?.autoIntrospect === false) {
    return { fetchedAtMs: Date.now(), tables: [], tableMap: new Map() };
  }

  const cleanUrl = supabaseUrl.replace(/\/+$/, '');
  const cacheKey = `${cleanUrl}::${(supabaseConfig?.allowedTables || []).join(',')}`;
  const cached = SCHEMA_CACHE.get(cacheKey);
  if (!forceRefresh && cached && Date.now() - cached.fetchedAtMs < SCHEMA_TTL_MS) {
    return cached;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('SCHEMA_INTROSPECT_TIMEOUT')), 4500);
  try {
    const res = await fetchImpl(`${cleanUrl}/rest/v1/`, {
      method: 'GET',
      headers: {
        apikey: supabaseServiceRoleKey,
        Authorization: `Bearer ${supabaseServiceRoleKey}`,
        Accept: 'application/openapi+json, application/json',
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      return cached || { fetchedAtMs: Date.now(), tables: [], tableMap: new Map() };
    }
    const spec = (await res.json()) as Record<string, unknown>;
    const snapshot = parsePostgrestOpenApiSchema(spec, supabaseConfig);
    SCHEMA_CACHE.set(cacheKey, snapshot);
    return snapshot;
  } catch {
    return cached || { fetchedAtMs: Date.now(), tables: [], tableMap: new Map() };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Generates concise RAG-ready Markdown knowledge describing discovered Supabase tables
 * so the assistant understands the application's database model and isolation rules.
 */
export function buildIntrospectedSchemaKnowledgeDocs(
  snapshot: IntrospectedSchemaSnapshot,
  appName = 'Application'
): KnowledgeDoc[] {
  if (!snapshot.tables.length) return [];

  const summaryLines = snapshot.tables.map((t) => {
    const visibleCols = t.columns
      .filter((c) => !t.redactedColumns.includes(c.name))
      .map((c) => c.name)
      .slice(0, 14)
      .join(', ');
    const isolation =
      t.sectorColumns.length > 0
        ? `Sector-scoped (${t.sectorColumns.join(', ')})`
        : t.ownerColumns.length > 0
          ? `User-owned (${t.ownerColumns.join(', ')})`
          : t.orgColumns.length > 0
            ? `Org-scoped (${t.orgColumns.join(', ')})`
            : 'Super Admin / Shared';
    return `- **${t.name}** [${isolation}]: columns (${visibleCols})`;
  });

  return [
    {
      id: 'database-schema-overview',
      source: 'database-schema-overview',
      title: `${appName} Live Database Tables & Isolation Rules`,
      visibility: 'all',
      content: [
        `# ${appName} Database Structure`,
        '',
        'The assistant can answer questions directly from verified database tables strictly according to your verified role:',
        '- **Super Admin**: Platform-wide read access across all organizations, sectors, users, admins, and Free vs. Premium subscriptions.',
        '- **Admin / Sector Manager**: Strictly isolated to their verified sector or organization.',
        '- **User / Member**: Strictly isolated to their own personal records.',
        '',
        '## Discovered Tables',
        ...summaryLines,
      ].join('\n'),
    },
  ];
}
