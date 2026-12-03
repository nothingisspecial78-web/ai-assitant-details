import crypto from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { AssistantKitAdapter } from '../../adapter/contract.ts';
import type { AccessScope, CanonicalScopeRole } from '../../core/security/scope.ts';
import { resolveCanonicalRole } from '../../core/security/scope.ts';

interface CachedScopeEntry {
  scope: AccessScope;
  expiresAtMs: number;
}

const SUPABASE_SCOPE_CACHE = new Map<string, CachedScopeEntry>();
const SUPABASE_CLIENT_CACHE = new Map<string, SupabaseClient>();
const SCOPE_CACHE_TTL_MS = 15_000;
const SCOPE_CACHE_MAX_ENTRIES = 500;

function getOrCreateServiceClient(supabaseUrl: string, serviceRoleKey: string): SupabaseClient {
  const key = `${supabaseUrl}::${crypto.createHash('sha256').update(serviceRoleKey).digest('hex').slice(0, 16)}`;
  let existing = SUPABASE_CLIENT_CACHE.get(key);
  if (!existing) {
    existing = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    SUPABASE_CLIENT_CACHE.set(key, existing);
  }
  return existing;
}

function looksLikeJwt(token: string): boolean {
  const clean = token.trim();
  const parts = clean.split('.');
  return parts.length === 3 && parts.every((p) => p.length >= 2);
}

function readJwtExpMs(token: string): number {
  try {
    const payloadSegment = token.split('.')[1];
    if (!payloadSegment) return Date.now() + SCOPE_CACHE_TTL_MS;
    const padded = payloadSegment.replace(/-/g, '+').replace(/_/g, '/');
    const json = JSON.parse(Buffer.from(padded, 'base64').toString('utf8')) as { exp?: number };
    if (typeof json.exp === 'number' && Number.isFinite(json.exp)) {
      return json.exp * 1000;
    }
  } catch {
    // ignore malformed payload
  }
  return Date.now() + SCOPE_CACHE_TTL_MS;
}

function pickFirstString(sources: Array<Record<string, unknown> | undefined>, keys: string[]): string | undefined {
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    for (const k of keys) {
      const val = src[k];
      if (typeof val === 'string' && val.trim()) {
        return val.trim();
      }
      if (typeof val === 'number' && Number.isFinite(val)) {
        return String(val);
      }
    }
  }
  return undefined;
}

function pickStringArray(sources: Array<Record<string, unknown> | undefined>, keys: string[]): string[] {
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    for (const k of keys) {
      const val = src[k];
      if (Array.isArray(val)) {
        const list = val.map((item) => String(item || '').trim()).filter(Boolean);
        if (list.length > 0) return list;
      } else if (typeof val === 'string' && val.trim()) {
        return [val.trim()];
      }
    }
  }
  return [];
}

function normalizeRoleCandidate(raw: string | undefined): string {
  const clean = String(raw || '').trim().toUpperCase();
  if (!clean || clean === 'AUTHENTICATED' || clean === 'ANON') {
    return '';
  }
  return clean;
}

function normalizePlanTier(raw: string | undefined): 'free' | 'premium' | undefined {
  const lower = String(raw || '').trim().toLowerCase();
  if (!lower) return undefined;
  if (/(premium|pro|paid|enterprise|plus|active_paid)/.test(lower)) return 'premium';
  if (/(free|trial|basic|starter)/.test(lower)) return 'free';
  return undefined;
}

const DEFAULT_PROFILE_TABLE_CANDIDATES = [
  'profiles',
  'user_profiles',
  'users',
  'accounts',
  'members',
  'admin_sectors',
];

const DEFAULT_ORG_KEYS = ['organization_id', 'organizationId', 'org_id', 'orgId', 'tenant_id', 'tenantId'];
const DEFAULT_SECTOR_KEYS = [
  'sector_id',
  'sectorId',
  'department_id',
  'departmentId',
  'job_id',
  'jobId',
  'unit_id',
  'unitId',
  'scope_id',
  'scopeId',
  'sector',
  'department',
  'job_scope',
  'jobScope',
];
const DEFAULT_SECTOR_MULTI_KEYS = ['sector_ids', 'sectorIds', 'scope_ids', 'scopeIds', 'managed_sector_ids'];
const DEFAULT_ROLE_KEYS = ['role', 'user_role', 'userRole', 'account_type', 'accountType'];
const DEFAULT_PLAN_KEYS = ['plan', 'plan_tier', 'planTier', 'subscription_tier', 'tier', 'subscription_status'];

async function lookupSupabaseProfileRow(
  client: SupabaseClient,
  user: { id: string; email?: string },
  adapter?: AssistantKitAdapter
): Promise<Record<string, unknown> | undefined> {
  const configuredTable = adapter?.supabase?.profileTable;
  const candidates = configuredTable
    ? [configuredTable]
    : DEFAULT_PROFILE_TABLE_CANDIDATES;

  for (const table of candidates) {
    try {
      const byId = await client.from(table).select('*').eq('id', user.id).maybeSingle();
      if (!byId.error && byId.data) {
        return byId.data as Record<string, unknown>;
      }
      const byUserId = await client.from(table).select('*').eq('user_id', user.id).maybeSingle();
      if (!byUserId.error && byUserId.data) {
        return byUserId.data as Record<string, unknown>;
      }
      if (user.email) {
        const byEmail = await client.from(table).select('*').eq('email', user.email).maybeSingle();
        if (!byEmail.error && byEmail.data) {
          return byEmail.data as Record<string, unknown>;
        }
      }
      // Table existed but row not found: stop only if table explicitly configured
      if (configuredTable && !byId.error) {
        return undefined;
      }
    } catch {
      // Ignore missing candidate tables during auto-detection
    }
  }
  return undefined;
}

/** Clear cached verified Supabase session scopes (useful in tests or privilege revocations). */
export function clearSupabaseScopeCache(): void {
  SUPABASE_SCOPE_CACHE.clear();
}

/**
 * Verifies a Supabase Auth bearer JWT using the server-side `service_role` client
 * and hydrates canonical role + organization/sector/job isolation claims from verified
 * metadata and profile tables.
 */
export async function resolveSupabaseJwtScope(params: {
  token: string;
  supabaseUrl?: string;
  supabaseServiceRoleKey?: string;
  adapter?: AssistantKitAdapter;
  roleAliases?: Record<string, CanonicalScopeRole>;
  clientOverride?: SupabaseClient;
}): Promise<AccessScope | null> {
  const cleanToken = params.token.replace(/^Bearer\s+/i, '').trim();
  if (!cleanToken || !looksLikeJwt(cleanToken)) return null;

  const hasClient = Boolean(
    params.clientOverride || (params.supabaseUrl && params.supabaseServiceRoleKey)
  );
  if (!hasClient) return null;

  const cacheKey = crypto.createHash('sha256').update(cleanToken).digest('hex');
  const now = Date.now();
  const cached = SUPABASE_SCOPE_CACHE.get(cacheKey);
  if (cached && cached.expiresAtMs > now) {
    return cached.scope;
  }

  try {
    const client =
      params.clientOverride ||
      getOrCreateServiceClient(params.supabaseUrl!, params.supabaseServiceRoleKey!);

    const { data, error } = await client.auth.getUser(cleanToken);
    if (error || !data?.user?.id) {
      return null;
    }

    const user = data.user;
    const appMeta = (user.app_metadata || {}) as Record<string, unknown>;
    const userMeta = (user.user_metadata || {}) as Record<string, unknown>;
    const profileRow = await lookupSupabaseProfileRow(
      client,
      { id: user.id, email: user.email },
      params.adapter
    );

    // Order of trust: profile table -> verified app_metadata -> user_metadata
    const trustedSources = [profileRow, appMeta, userMeta];
    const roleFromMeta =
      normalizeRoleCandidate(pickFirstString([appMeta], DEFAULT_ROLE_KEYS)) ||
      normalizeRoleCandidate(pickFirstString([profileRow], DEFAULT_ROLE_KEYS)) ||
      normalizeRoleCandidate(pickFirstString([userMeta], DEFAULT_ROLE_KEYS)) ||
      'USER';

    const canonical = resolveCanonicalRole(roleFromMeta, params.roleAliases);
    const orgId = pickFirstString(trustedSources, [
      ...(params.adapter?.supabase?.orgColumns || []),
      ...DEFAULT_ORG_KEYS,
    ]);
    const sectorId = pickFirstString(trustedSources, [
      ...(params.adapter?.supabase?.sectorColumns || []),
      ...DEFAULT_SECTOR_KEYS,
    ]);
    const sectorIds = pickStringArray(trustedSources, [
      ...(params.adapter?.supabase?.sectorColumns || []),
      ...DEFAULT_SECTOR_MULTI_KEYS,
    ]);
    const effectiveScopeIds = Array.from(
      new Set([...(sectorId ? [sectorId] : []), ...sectorIds])
    );

    const displayName =
      pickFirstString([profileRow, userMeta, appMeta], ['full_name', 'fullName', 'name', 'display_name']) ||
      user.email?.split('@')[0];
    const sectorName = pickFirstString(trustedSources, ['sector_name', 'sectorName', 'department_name', 'job_title']);
    const jobScope = pickFirstString(trustedSources, ['job_scope', 'jobScope', 'job_role', 'sector_type']);
    const planTier = normalizePlanTier(pickFirstString(trustedSources, DEFAULT_PLAN_KEYS));

    let resolved: AccessScope;
    if (canonical === 'SUPER_ADMIN') {
      resolved = {
        role: roleFromMeta,
        canonicalRole: 'SUPER_ADMIN',
        userId: user.id,
        email: user.email,
        displayName,
        organizationId: null,
        planTier: 'premium',
      };
    } else if (canonical === 'ADMIN') {
      const effectiveOrg = orgId || (sectorId ? `sector:${sectorId}` : undefined);
      resolved = {
        role: roleFromMeta,
        canonicalRole: 'ADMIN',
        userId: user.id,
        email: user.email,
        displayName,
        organizationId: effectiveOrg || null,
        sectorId: sectorId || effectiveScopeIds[0],
        sectorName,
        departmentId: sectorId || effectiveScopeIds[0],
        jobScope,
        scopeId: sectorId || effectiveScopeIds[0],
        scopeIds: effectiveScopeIds.length > 0 ? effectiveScopeIds : undefined,
        planTier,
        // Multi-tenant fail-closed: if no org or sector binding is assigned, mark missing so queries deny safely
        tenantMissing: !effectiveOrg && effectiveScopeIds.length === 0 && params.adapter?.supabase?.requireAdminTenantBinding !== false,
      };
    } else if (canonical === 'SCOPED_MANAGER') {
      resolved = {
        role: roleFromMeta,
        canonicalRole: 'SCOPED_MANAGER',
        userId: user.id,
        email: user.email,
        displayName,
        organizationId: orgId || null,
        sectorId: sectorId || effectiveScopeIds[0],
        sectorName,
        jobScope,
        scopeId: sectorId || effectiveScopeIds[0],
        scopeIds: effectiveScopeIds,
        planTier,
        tenantMissing: effectiveScopeIds.length === 0 && !orgId,
      };
    } else {
      resolved = {
        role: roleFromMeta,
        canonicalRole: canonical === 'PUBLIC' ? 'END_USER' : canonical,
        userId: user.id,
        email: user.email,
        displayName,
        organizationId: orgId || null,
        sectorId: sectorId || effectiveScopeIds[0],
        ownerId: user.id,
        scopeId: sectorId || effectiveScopeIds[0],
        scopeIds: effectiveScopeIds.length > 0 ? effectiveScopeIds : undefined,
        planTier,
      };
    }

    const tokenExpMs = readJwtExpMs(cleanToken);
    const cacheExpiry = Math.min(tokenExpMs, now + SCOPE_CACHE_TTL_MS);
    if (cacheExpiry > now) {
      if (SUPABASE_SCOPE_CACHE.size >= SCOPE_CACHE_MAX_ENTRIES) {
        const oldestKey = SUPABASE_SCOPE_CACHE.keys().next().value;
        if (oldestKey) SUPABASE_SCOPE_CACHE.delete(oldestKey);
      }
      SUPABASE_SCOPE_CACHE.set(cacheKey, { scope: resolved, expiresAtMs: cacheExpiry });
    }

    return resolved;
  } catch {
    return null;
  }
}
