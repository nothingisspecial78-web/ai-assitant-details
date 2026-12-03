import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { AdapterSupabaseConfig } from '../../adapter/contract.ts';
import type { OrgCreditStore } from '../../core/credits/creditStore.ts';
import { getEffectiveTenantFilters, type AccessScope } from '../../core/security/scope.ts';
import type { IntrospectedSchemaSnapshot, IntrospectedTable } from './supabaseIntrospector.ts';

export interface ScopedQueryResult {
  ok: boolean;
  denied?: boolean;
  reason?: string;
  table: string;
  columns: string[];
  rows: Record<string, unknown>[];
  totalCount?: number;
}

export interface SuperAdminPlatformAnalytics {
  ok: boolean;
  denied?: boolean;
  reason?: string;
  totals: {
    totalUsers: number;
    totalAdmins: number;
    totalEndUsers: number;
    totalOrganizationsOrSectors: number;
    freeCount: number;
    premiumCount: number;
  };
  admins: Array<{
    id: string;
    name?: string;
    email?: string;
    sectorOrOrg?: string;
    role: string;
    plan?: string;
  }>;
  planBreakdownBySource: Array<{
    source: string;
    free: number;
    premium: number;
    total: number;
  }>;
  organizations: Array<{
    id: string;
    plan: string;
    status: string;
    creditsRemaining?: number;
    ownerAdminId?: string;
  }>;
}

const DEFAULT_SENSITIVE_KEY_REGEX =
  /(password|passcode|hash|salt|secret|token|api_key|private_key|webhook_secret)/i;

function sanitizeRow(
  row: Record<string, unknown>,
  redactedCols: string[] = []
): Record<string, unknown> {
  const redactedSet = new Set(redactedCols.map((c) => c.toLowerCase()));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    const lower = k.toLowerCase();
    if (redactedSet.has(lower) || DEFAULT_SENSITIVE_KEY_REGEX.test(lower)) continue;
    out[k] = v;
  }
  return out;
}

function getSafeSelectableColumns(table: IntrospectedTable): string[] {
  const redactedSet = new Set(table.redactedColumns.map((c) => c.toLowerCase()));
  const safe = table.columns
    .map((c) => c.name)
    .filter((name) => !redactedSet.has(name.toLowerCase()) && !DEFAULT_SENSITIVE_KEY_REGEX.test(name));
  return safe.length > 0 ? safe : ['*'];
}

function rowMatchesAnyTenantValue(
  row: Record<string, unknown>,
  columns: string[],
  allowedValues: string[]
): boolean {
  if (columns.length === 0 || allowedValues.length === 0) return false;
  const normAllowed = new Set(allowedValues.map((v) => v.trim().toLowerCase()).filter(Boolean));
  for (const col of columns) {
    const val = row[col];
    if (val !== undefined && val !== null && normAllowed.has(String(val).trim().toLowerCase())) {
      return true;
    }
  }
  return false;
}

function buildPostgrestOrEqualsClause(columns: string[], values: string[]): string {
  const clauses: string[] = [];
  for (const col of columns) {
    for (const val of values) {
      const escaped = String(val).replace(/[,()]/g, '');
      if (escaped) {
        clauses.push(`${col}.eq.${escaped}`);
      }
    }
  }
  return clauses.join(',');
}

function createScopedSupabaseClient(params: {
  supabaseUrl?: string;
  supabaseServiceRoleKey?: string;
  clientOverride?: SupabaseClient;
  fetchImpl?: typeof fetch;
}): SupabaseClient | null {
  if (params.clientOverride) return params.clientOverride;
  if (!params.supabaseUrl || !params.supabaseServiceRoleKey) return null;
  return createClient(params.supabaseUrl, params.supabaseServiceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    ...(params.fetchImpl ? { global: { fetch: params.fetchImpl } } : {}),
  });
}

function escapePostgrestLikeTerm(raw: string): string {
  return raw.replace(/[%*,()]/g, ' ').trim();
}

function isNumericColumn(colName: string, table: IntrospectedTable): boolean {
  const meta = table.columns.find((c) => c.name === colName);
  const t = String(meta?.type || '').toLowerCase();
  const fmt = String(meta?.format || '').toLowerCase();
  return t === 'integer' || t === 'number' || fmt.startsWith('int') || fmt === 'numeric' || fmt === 'bigint';
}

function isUuidColumn(colName: string, table: IntrospectedTable): boolean {
  const meta = table.columns.find((c) => c.name === colName);
  return String(meta?.format || '').toLowerCase() === 'uuid';
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function buildSearchOrClause(table: IntrospectedTable, searchText: string): string {
  const clean = escapePostgrestLikeTerm(searchText);
  if (!clean) return '';
  const isNum = /^-?\d+(?:\.\d+)?$/.test(clean);
  const isUuid = UUID_REGEX.test(clean);

  const clauses: string[] = [];
  for (const col of table.searchColumns.slice(0, 10)) {
    if (isUuidColumn(col, table)) {
      if (isUuid) clauses.push(`${col}.eq.${clean}`);
      continue;
    }
    if (isNumericColumn(col, table)) {
      if (isNum) clauses.push(`${col}.eq.${clean}`);
      continue;
    }
    clauses.push(`${col}.ilike.*${clean}*`);
  }
  return clauses.join(',');
}

/**
 * Executes a strictly read-only, role- and sector-isolated `SELECT` query against
 * an introspected Supabase table. Enforces Default-Deny at both query builder and row levels.
 */
export async function executeScopedTableQuery(params: {
  table: IntrospectedTable;
  scope: AccessScope;
  supabaseUrl?: string;
  supabaseServiceRoleKey?: string;
  supabaseConfig?: AdapterSupabaseConfig;
  searchText?: string;
  filters?: Record<string, unknown>;
  limit?: number;
  clientOverride?: SupabaseClient;
  fetchImpl?: typeof fetch;
}): Promise<ScopedQueryResult> {
  const { table, scope, searchText, filters } = params;
  const safeLimit = Math.max(1, Math.min(200, params.limit ?? 50));
  const eff = getEffectiveTenantFilters(scope);

  if (eff.denyAll) {
    return {
      ok: false,
      denied: true,
      reason:
        eff.canonical === 'PUBLIC'
          ? 'Please sign in to access database records.'
          : 'Your account does not have an assigned sector or tenant scope for this query.',
      table: table.name,
      columns: [],
      rows: [],
    };
  }

  // Verify table-level scoping possibility before issuing query (Default-Deny)
  if (!eff.unrestricted && !table.isSharedReadOnly) {
    if (eff.canonical === 'END_USER' && table.ownerColumns.length === 0) {
      return {
        ok: false,
        denied: true,
        reason: `You do not have permission to query "${table.name}".`,
        table: table.name,
        columns: [],
        rows: [],
      };
    }
    if (eff.canonical === 'ADMIN') {
      const needsSector = eff.sectorIds.length > 0;
      const canScopeBySector = needsSector && table.sectorColumns.length > 0;
      const canScopeByOrg = Boolean(eff.orgId) && table.orgColumns.length > 0;
      if (needsSector && !canScopeBySector && !canScopeByOrg) {
        return {
          ok: false,
          denied: true,
          reason: `Access to "${table.name}" is restricted because it is not isolated to your sector.`,
          table: table.name,
          columns: [],
          rows: [],
        };
      }
      if (!canScopeBySector && !canScopeByOrg) {
        return {
          ok: false,
          denied: true,
          reason: `Access to "${table.name}" requires tenant isolation.`,
          table: table.name,
          columns: [],
          rows: [],
        };
      }
    }
    if (eff.canonical === 'SCOPED_MANAGER') {
      const canScopeBySector = eff.sectorIds.length > 0 && table.sectorColumns.length > 0;
      const canScopeByOrg = Boolean(eff.orgId) && table.orgColumns.length > 0 && eff.sectorIds.length === 0;
      if (!canScopeBySector && !canScopeByOrg) {
        return {
          ok: false,
          denied: true,
          reason: `Access to "${table.name}" is restricted outside your assigned sector.`,
          table: table.name,
          columns: [],
          rows: [],
        };
      }
    }
  }

  const client = createScopedSupabaseClient(params);
  if (!client) {
    return {
      ok: false,
      reason: 'Supabase database client is not configured.',
      table: table.name,
      columns: [],
      rows: [],
    };
  }

  const safeCols = getSafeSelectableColumns(table);
  let query = client.from(table.name).select(safeCols.join(','), { count: 'exact' });

  // Apply server-side tenant predicates directly on PostgREST query
  if (!eff.unrestricted && !table.isSharedReadOnly) {
    if (eff.canonical === 'END_USER') {
      const ownerOr = buildPostgrestOrEqualsClause(table.ownerColumns, eff.ownerIds);
      if (!ownerOr) {
        return { ok: false, denied: true, reason: 'User identity missing.', table: table.name, columns: [], rows: [] };
      }
      query = query.or(ownerOr);
    } else if (eff.canonical === 'ADMIN' || eff.canonical === 'SCOPED_MANAGER') {
      if (eff.sectorIds.length > 0 && table.sectorColumns.length > 0) {
        const sectorOr = buildPostgrestOrEqualsClause(table.sectorColumns, eff.sectorIds);
        if (sectorOr) query = query.or(sectorOr);
      }
      if (eff.orgId && table.orgColumns.length > 0 && !eff.orgId.startsWith('sector:')) {
        const orgOr = buildPostgrestOrEqualsClause(table.orgColumns, [eff.orgId]);
        if (orgOr) query = query.or(orgOr);
      }
    }
  }

  if (filters) {
    const allowedSet = new Set(safeCols.map((c) => c.toLowerCase()));
    for (const [k, v] of Object.entries(filters)) {
      if (v === undefined || v === null || !allowedSet.has(k.toLowerCase())) continue;
      query = query.eq(k, v as string | number | boolean);
    }
  }

  if (searchText && searchText.trim()) {
    const searchOr = buildSearchOrClause(table, searchText.trim());
    if (searchOr) {
      query = query.or(searchOr);
    }
  }

  query = query.limit(safeLimit);

  const { data, count, error } = await query;
  if (error) {
    return {
      ok: false,
      reason: error.message || 'Database query failed.',
      table: table.name,
      columns: [],
      rows: [],
    };
  }

  const rawRows = Array.isArray(data) ? (data as unknown as Record<string, unknown>[]) : [];
  // Defense-in-depth row verification in TypeScript
  const verifiedRows = rawRows
    .filter((row) => {
      if (eff.unrestricted || table.isSharedReadOnly) return true;
      if (eff.canonical === 'END_USER') {
        return rowMatchesAnyTenantValue(row, table.ownerColumns, eff.ownerIds);
      }
      const sectorOk =
        eff.sectorIds.length === 0 ||
        table.sectorColumns.length === 0 ||
        rowMatchesAnyTenantValue(row, table.sectorColumns, eff.sectorIds);
      const orgOk =
        !eff.orgId ||
        eff.orgId.startsWith('sector:') ||
        table.orgColumns.length === 0 ||
        rowMatchesAnyTenantValue(row, table.orgColumns, [eff.orgId]);
      return sectorOk && orgOk;
    })
    .map((row) => sanitizeRow(row, table.redactedColumns));

  const cols =
    verifiedRows.length > 0
      ? Object.keys(verifiedRows[0]!)
      : safeCols.filter((c) => c !== '*');

  return {
    ok: true,
    table: table.name,
    columns: cols,
    rows: verifiedRows,
    totalCount: typeof count === 'number' ? Math.min(count, verifiedRows.length || count) : verifiedRows.length,
  };
}

/**
 * Searches across discovered Supabase tables for an entity identifier, name, email, or code
 * (e.g., "Who is 1027?"), obeying exact server-side tenant & owner isolation.
 */
export async function searchIntrospectedTables(params: {
  schema: IntrospectedSchemaSnapshot;
  queryText: string;
  scope: AccessScope;
  supabaseUrl?: string;
  supabaseServiceRoleKey?: string;
  supabaseConfig?: AdapterSupabaseConfig;
  clientOverride?: SupabaseClient;
  fetchImpl?: typeof fetch;
}): Promise<Array<{ table: string; columns: string[]; rows: Record<string, unknown>[] }>> {
  const { schema, queryText, scope } = params;
  const eff = getEffectiveTenantFilters(scope);
  if (eff.denyAll || !queryText.trim()) return [];

  const isNumericQuery = /^\d+$/.test(queryText.trim());
  const rankedTables = [...schema.tables].sort((a, b) => {
    const scoreTable = (t: IntrospectedTable): number => {
      let s = 0;
      const lower = t.name.toLowerCase();
      if (/profile|user|student|member|account|customer|employee|staff|admin|record|entity/.test(lower)) s += 5;
      if (t.searchColumns.some((c) => /code|roll|admission|account|no|id$/i.test(c))) s += 3;
      if (isNumericQuery && t.searchColumns.some((c) => isNumericColumn(c, t))) s += 2;
      if (t.searchColumns.length === 0) s -= 10;
      return s;
    };
    return scoreTable(b) - scoreTable(a);
  });

  const matches: Array<{ table: string; columns: string[]; rows: Record<string, unknown>[] }> = [];
  for (const table of rankedTables.slice(0, 8)) {
    if (table.searchColumns.length === 0) continue;
    const res = await executeScopedTableQuery({
      ...params,
      table,
      searchText: queryText,
      limit: 15,
    });
    if (res.ok && res.rows.length > 0) {
      matches.push({
        table: res.table,
        columns: res.columns,
        rows: res.rows,
      });
    }
  }
  return matches;
}

function classifyPlanBucket(row: Record<string, unknown>, planCols: string[]): 'free' | 'premium' | null {
  for (const col of planCols) {
    const val = row[col];
    if (typeof val === 'boolean') {
      if (col.toLowerCase().includes('premium')) return val ? 'premium' : 'free';
    }
    const str = String(val ?? '').trim().toLowerCase();
    if (!str) continue;
    if (/(premium|pro|paid|enterprise|plus|active_sub|subscribed)/.test(str)) return 'premium';
    if (/(free|trial|basic|starter|none)/.test(str)) return 'free';
  }
  return null;
}

/**
 * Super Admin-only platform analytics aggregator combining kit billing/organization tables,
 * discovered Supabase user/admin/subscription tables, and Supabase Auth Admin user totals.
 */
export async function getSuperAdminPlatformAnalytics(params: {
  scope: AccessScope;
  schema: IntrospectedSchemaSnapshot;
  creditStore?: OrgCreditStore;
  supabaseUrl?: string;
  supabaseServiceRoleKey?: string;
  supabaseConfig?: AdapterSupabaseConfig;
  clientOverride?: SupabaseClient;
  fetchImpl?: typeof fetch;
}): Promise<SuperAdminPlatformAnalytics> {
  const eff = getEffectiveTenantFilters(params.scope);
  if (eff.canonical !== 'SUPER_ADMIN') {
    return {
      ok: false,
      denied: true,
      reason: 'Platform-wide user, admin, and subscription analytics are restricted to Super Admin.',
      totals: {
        totalUsers: 0,
        totalAdmins: 0,
        totalEndUsers: 0,
        totalOrganizationsOrSectors: 0,
        freeCount: 0,
        premiumCount: 0,
      },
      admins: [],
      planBreakdownBySource: [],
      organizations: [],
    };
  }

  const client = createScopedSupabaseClient(params);
  const planBreakdownBySource: SuperAdminPlatformAnalytics['planBreakdownBySource'] = [];
  const organizations: SuperAdminPlatformAnalytics['organizations'] = [];
  const admins: SuperAdminPlatformAnalytics['admins'] = [];
  let totalUsers = 0;
  let totalAdmins = 0;
  let totalEndUsers = 0;
  let freeCount = 0;
  let premiumCount = 0;
  const orgSet = new Set<string>();

  // 1. Pull kit Organization / Billing Store metrics if available
  if (params.creditStore) {
    try {
      const summaries = await params.creditStore.listAllOrganizationSummaries();
      if (summaries.length > 0) {
        let kitFree = 0;
        let kitPremium = 0;
        for (const item of summaries) {
          orgSet.add(item.organization.id);
          const isPrem = item.organization.plan === 'premium' && item.organization.status === 'active';
          if (isPrem) kitPremium += 1;
          else kitFree += 1;
          organizations.push({
            id: item.organization.id,
            plan: item.organization.plan,
            status: item.organization.status,
            creditsRemaining: item.creditsRemaining,
            ownerAdminId: item.organization.ownerAdminId,
          });
        }
        planBreakdownBySource.push({
          source: 'organizations_billing',
          free: kitFree,
          premium: kitPremium,
          total: summaries.length,
        });
        freeCount = kitFree;
        premiumCount = kitPremium;
      }
    } catch {
      // Ignore if credit store uses memory or table absent
    }
  }

  // 2. Query discovered Supabase user / profile / subscription tables
  if (client) {
    const profileTableCandidate =
      params.supabaseConfig?.profileTable
        ? params.schema.tableMap.get(params.supabaseConfig.profileTable.toLowerCase())
        : params.schema.tables.find((t) =>
            /^(profiles|user_profiles|users|accounts|members)$/i.test(t.name)
          );

    if (profileTableCandidate) {
      const res = await executeScopedTableQuery({
        ...params,
        table: profileTableCandidate,
        limit: 200,
      });
      if (res.ok) {
        totalUsers = Math.max(totalUsers, res.totalCount ?? res.rows.length);
        let profFree = 0;
        let profPremium = 0;
        let adminHits = 0;
        let endUserHits = 0;

        for (const row of res.rows) {
          const roleRaw = String(
            row.role || row.user_role || row.account_type || row.member_role || 'USER'
          )
            .trim()
            .toUpperCase();
          const sectorOrOrg =
            (row.sector_id ||
              row.sector ||
              row.department_id ||
              row.department ||
              row.organization_id ||
              row.org_id) as string | undefined;
          if (sectorOrOrg) orgSet.add(String(sectorOrOrg));

          const bucket = classifyPlanBucket(row, profileTableCandidate.planColumns);
          if (bucket === 'premium') profPremium += 1;
          else if (bucket === 'free') profFree += 1;

          if (/(^|_)ADMIN$|OWNER|MANAGER/.test(roleRaw) && roleRaw !== 'SUPER_ADMIN') {
            adminHits += 1;
            admins.push({
              id: String(row.id || row.user_id || row.email || adminHits),
              name: (row.full_name || row.name || row.display_name) as string | undefined,
              email: row.email as string | undefined,
              sectorOrOrg: sectorOrOrg ? String(sectorOrOrg) : undefined,
              role: roleRaw,
              plan: bucket || undefined,
            });
          } else if (roleRaw !== 'SUPER_ADMIN') {
            endUserHits += 1;
          }
        }

        totalAdmins = Math.max(totalAdmins, adminHits);
        totalEndUsers = Math.max(totalEndUsers, endUserHits);
        if (profFree + profPremium > 0) {
          planBreakdownBySource.push({
            source: profileTableCandidate.name,
            free: profFree,
            premium: profPremium,
            total: profFree + profPremium,
          });
          if (freeCount + premiumCount === 0) {
            freeCount = profFree;
            premiumCount = profPremium;
          }
        }
      }
    }

    const subTableCandidate =
      params.supabaseConfig?.subscriptionTable
        ? params.schema.tableMap.get(params.supabaseConfig.subscriptionTable.toLowerCase())
        : params.schema.tables.find(
            (t) =>
              t.name !== 'subscription' &&
              /^(subscriptions|user_subscriptions|billing_subscriptions|plans)$/i.test(t.name)
          );

    if (subTableCandidate && subTableCandidate.planColumns.length > 0) {
      const subRes = await executeScopedTableQuery({
        ...params,
        table: subTableCandidate,
        limit: 200,
      });
      if (subRes.ok && subRes.rows.length > 0) {
        let subFree = 0;
        let subPrem = 0;
        for (const r of subRes.rows) {
          const b = classifyPlanBucket(r, subTableCandidate.planColumns);
          if (b === 'premium') subPrem += 1;
          else if (b === 'free') subFree += 1;
        }
        if (subFree + subPrem > 0) {
          planBreakdownBySource.push({
            source: subTableCandidate.name,
            free: subFree,
            premium: subPrem,
            total: subFree + subPrem,
          });
          if (freeCount + premiumCount === 0) {
            freeCount = subFree;
            premiumCount = subPrem;
          }
        }
      }
    }

    // 3. Also inspect Supabase Auth Admin users if available
    try {
      const authAdmin = (client.auth as unknown as {
        admin?: {
          listUsers?: (opts?: { page?: number; perPage?: number }) => Promise<{
            data?: { users?: Array<Record<string, unknown>> };
            error?: unknown;
          }>;
        };
      }).admin;
      if (typeof authAdmin?.listUsers === 'function') {
        const { data: authList, error: authErr } = await authAdmin.listUsers({ page: 1, perPage: 1000 });
        if (!authErr && Array.isArray(authList?.users)) {
          totalUsers = Math.max(totalUsers, authList.users.length);
          if (admins.length === 0) {
            for (const u of authList.users) {
              const appMeta = (u.app_metadata || {}) as Record<string, unknown>;
              const userMeta = (u.user_metadata || {}) as Record<string, unknown>;
              const r = String(appMeta.role || userMeta.role || 'USER').toUpperCase();
              const sec = (appMeta.sector_id || appMeta.organization_id || userMeta.sector_id) as string | undefined;
              if (sec) orgSet.add(String(sec));
              if (/(^|_)ADMIN$|OWNER|MANAGER/.test(r) && r !== 'SUPER_ADMIN') {
                admins.push({
                  id: String(u.id),
                  email: typeof u.email === 'string' ? u.email : undefined,
                  name: typeof userMeta.full_name === 'string' ? userMeta.full_name : undefined,
                  sectorOrOrg: sec,
                  role: r,
                });
              }
            }
            totalAdmins = Math.max(totalAdmins, admins.length);
          }
        }
      }
    } catch {
      // Optional auth admin API unavailable in custom client
    }
  }

  return {
    ok: true,
    totals: {
      totalUsers,
      totalAdmins,
      totalEndUsers: Math.max(totalEndUsers, Math.max(0, totalUsers - totalAdmins)),
      totalOrganizationsOrSectors: orgSet.size || organizations.length,
      freeCount,
      premiumCount,
    },
    admins,
    planBreakdownBySource,
    organizations,
  };
}
