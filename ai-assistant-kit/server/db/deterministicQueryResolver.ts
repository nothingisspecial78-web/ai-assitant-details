import type { SupabaseClient } from '@supabase/supabase-js';
import type { AssistantKitAdapter } from '../../adapter/contract.ts';
import type { OrgCreditStore } from '../../core/credits/creditStore.ts';
import {
  recordUserDatasetView,
  saveConversationDataset,
} from '../../core/engine/datasetState.ts';
import { getEffectiveTenantFilters, type AccessScope } from '../../core/security/scope.ts';
import {
  queryAdapterEntity,
  searchAllAdapterEntities,
} from '../entityRegistry/adapterQueryEngine.ts';
import {
  executeScopedTableQuery,
  getSuperAdminPlatformAnalytics,
  searchIntrospectedTables,
} from './scopedDbExecutor.ts';
import {
  introspectSupabaseSchema,
  type IntrospectedTable,
} from './supabaseIntrospector.ts';

export interface DeterministicDbResolution {
  handled: boolean;
  intent:
    | 'platform_analytics'
    | 'entity_lookup'
    | 'collection_query'
    | 'cross_scope_refusal'
    | 'none';
  denied?: boolean;
  answerMarkdown: string;
  groundedFactsForLlm: string;
  matchedEntity?: string;
  matchedRecordLabel?: string;
  rowCount: number;
  exportReady?: boolean;
  followUpHints?: Array<{ id: string; label: string; prompt: string }>;
}

function toHumanHeader(key: string): string {
  return key
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

function formatCell(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'object') return JSON.stringify(value).slice(0, 60);
  const str = String(value).replace(/[\r\n|]+/g, ' ').trim();
  return str.length > 60 ? `${str.slice(0, 57)}…` : str || '—';
}

function buildMarkdownTable(columns: string[], rows: Record<string, unknown>[], maxCols = 6, maxRows = 12): string {
  if (rows.length === 0) return '';
  const visibleCols = columns.slice(0, maxCols);
  if (visibleCols.length === 0) return '';

  const header = `| ${visibleCols.map(toHumanHeader).join(' | ')} |`;
  const sep = `| ${visibleCols.map(() => '---').join(' | ')} |`;
  const body = rows
    .slice(0, maxRows)
    .map((r) => `| ${visibleCols.map((c) => formatCell(r[c])).join(' | ')} |`);
  return [header, sep, ...body].join('\n');
}

function prioritizeColumns(columns: string[]): string[] {
  const priority = ['id', 'code', 'roll_no', 'admission_no', 'account_code', 'name', 'full_name', 'title', 'email', 'role', 'sector_id', 'sector', 'department', 'plan', 'status', 'balance', 'amount'];
  const lowerOrder = new Map(priority.map((k, idx) => [k, idx]));
  return [...columns].sort((a, b) => {
    const pa = lowerOrder.get(a.toLowerCase()) ?? 999;
    const pb = lowerOrder.get(b.toLowerCase()) ?? 999;
    if (pa !== pb) return pa - pb;
    return a.localeCompare(b);
  });
}

function extractEntityLookupTarget(question: string): string | null {
  const trimmed = question.trim();
  if (!trimmed) return null;

  const whoMatch =
    /^(?:please\s+)?(?:who\s+is|tell\s+me\s+about|details?\s+(?:of|for|about)|info\s+(?:on|about)|look\s*up|find\s+(?:user|account|record|person|member)?|check\s+(?:id|user|account|record)?)\s+#?["']?([A-Za-z0-9@._\-/ ]{1,60})["']?\??$/i.exec(
      trimmed
    );
  if (whoMatch?.[1]) {
    const candidate = whoMatch[1].trim().replace(/[?!.]+$/, '').trim();
    if (candidate && !/^(this app|you|your features|the assistant|free|premium)$/i.test(candidate)) {
      return candidate;
    }
  }

  // Bare identifier or numeric ID (e.g., "1027", "#1027", "USR-1027", or an email address)
  if (/^#?(?:[A-Z]{1,6}[-_])?\d{2,10}$/i.test(trimmed)) {
    return trimmed.replace(/^#/, '');
  }
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
    return trimmed;
  }

  return null;
}

function looksLikePlatformAnalyticsQuery(question: string): boolean {
  const lower = question.toLowerCase();
  return (
    /\b(free\s+(?:vs|and|or)\s+premium|premium\s+(?:vs|and|or)\s+free|how\s+many\s+(?:are\s+)?(?:on\s+)?(?:free|premium|paid)|subscription\s+(?:counts?|breakdown|summary|stats)|all\s+admins?|list\s+(?:all\s+)?admins?|all\s+(?:users|organizations?|sectors?)|platform\s+(?:overview|analytics|summary|stats)|how\s+many\s+users\s+(?:in\s+total|overall|signed\s*up|registered))\b/i.test(
      lower
    )
  );
}

function looksLikeCrossScopeProbe(question: string, canonical: string): boolean {
  const lower = question.toLowerCase();
  if (canonical === 'SUPER_ADMIN') return false;
  if (canonical === 'END_USER') {
    return /\b(other\s+users?|another\s+user|another\s+account|all\s+users?|everyone'?s|all\s+admins?|other\s+sector|all\s+sectors?|organization\s+totals?)\b/i.test(
      lower
    );
  }
  if (canonical === 'ADMIN' || canonical === 'SCOPED_MANAGER') {
    return /\b(other\s+sectors?|another\s+sector|other\s+admin'?s?|another\s+admin'?s?|all\s+sectors?|across\s+all\s+admins?|all\s+organizations?)\b/i.test(
      lower
    );
  }
  return false;
}

function matchTableForCollectionQuery(
  question: string,
  tables: IntrospectedTable[]
): IntrospectedTable | undefined {
  const lower = question.toLowerCase();
  const wantsCollection = /\b(list|show|get|display|find|count|how\s+many|total|summarize|summary|export|download|check)\b/i.test(
    lower
  );
  if (!wantsCollection) return undefined;

  let best: { table: IntrospectedTable; score: number } | undefined;
  for (const t of tables) {
    const tLower = t.name.toLowerCase();
    const singular = tLower.endsWith('s') && tLower.length > 3 ? tLower.slice(0, -1) : tLower;
    const words = tLower.split('_').filter(Boolean);
    let score = 0;
    if (new RegExp(`\\b${tLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(lower)) score += 6;
    if (new RegExp(`\\b${singular.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(lower)) score += 5;
    for (const w of words) {
      if (w.length >= 3 && lower.includes(w)) score += 2;
    }
    if (score > 0 && (!best || score > best.score)) {
      best = { table: t, score };
    }
  }
  return best?.table;
}

function pickBestRecordLabel(row: Record<string, unknown>, fallback: string): string {
  for (const k of ['name', 'full_name', 'display_name', 'title', 'email', 'code', 'roll_no', 'admission_no', 'id']) {
    const val = row[k];
    if (typeof val === 'string' && val.trim()) return val.trim();
    if (typeof val === 'number') return String(val);
  }
  return fallback;
}

/**
 * Resolves live database queries (adapter entities + Supabase auto-introspected tables)
 * deterministically before or after LLM tool calling so factual queries like `"Who is 1027"`
 * or Super Admin Free/Premium breakdowns always produce verified, strictly role-scoped answers.
 */
export async function resolveDeterministicDatabaseQuery(params: {
  question: string;
  appId: string;
  adapter?: AssistantKitAdapter;
  scope: AccessScope;
  conversationId?: string;
  appState?: Record<string, unknown>;
  creditStore?: OrgCreditStore;
  supabaseUrl?: string;
  supabaseServiceRoleKey?: string;
  clientOverride?: SupabaseClient;
  fetchImpl?: typeof fetch;
}): Promise<DeterministicDbResolution> {
  const { question, appId, adapter, scope, conversationId, appState } = params;
  const eff = getEffectiveTenantFilters(scope);

  if (eff.canonical === 'PUBLIC') {
    return {
      handled: false,
      intent: 'none',
      answerMarkdown: '',
      groundedFactsForLlm: '',
      rowCount: 0,
    };
  }

  // 1. Explicit cross-scope probes are denied cleanly before running broad queries
  if (looksLikeCrossScopeProbe(question, eff.canonical)) {
    const refusal =
      eff.canonical === 'END_USER'
        ? 'I cannot access other users’ records or organization-wide admin metrics. I can only show your own personal account data.'
        : 'I cannot access records belonging to other sectors, admins, or platform-wide metrics. I can show and analyze data only within your own assigned sector.';
    return {
      handled: true,
      intent: 'cross_scope_refusal',
      denied: true,
      answerMarkdown: refusal,
      groundedFactsForLlm: refusal,
      rowCount: 0,
      followUpHints:
        eff.canonical === 'END_USER'
          ? [
              { id: 'ctx-own-profile', label: 'My account details', prompt: 'Show my account summary' },
              { id: 'ctx-own-records', label: 'My recent activity', prompt: 'List my recent records' },
              { id: 'ctx-guide-help', label: 'How to use app', prompt: 'Guide me on what I can do on this page' },
            ]
          : [
              { id: 'ctx-sector-list', label: 'My sector summary', prompt: 'Show summary for my sector' },
              { id: 'ctx-sector-export', label: 'Export sector data', prompt: 'Export my sector records to Excel' },
              { id: 'ctx-guide-reports', label: 'Guide to reports', prompt: 'Guide me to view reports' },
            ],
    };
  }

  // Load introspected Supabase schema (cached 5m; returns empty safely if Supabase absent)
  const schema = await introspectSupabaseSchema({
    supabaseUrl: params.supabaseUrl,
    supabaseServiceRoleKey: params.supabaseServiceRoleKey,
    supabaseConfig: adapter?.supabase,
    fetchImpl: params.fetchImpl,
  });

  // 2. Super Admin platform analytics ("free vs premium", "all admins", "all users")
  if (looksLikePlatformAnalyticsQuery(question)) {
    if (eff.canonical !== 'SUPER_ADMIN') {
      const refusal =
        'Platform-wide subscription counts (Free vs. Premium) and cross-admin user totals are only available to a **Super Admin**. Ask me about records inside your own permitted scope.';
      return {
        handled: true,
        intent: 'cross_scope_refusal',
        denied: true,
        answerMarkdown: refusal,
        groundedFactsForLlm: refusal,
        rowCount: 0,
      };
    }

    const analytics = await getSuperAdminPlatformAnalytics({
      scope,
      schema,
      creditStore: params.creditStore,
      supabaseUrl: params.supabaseUrl,
      supabaseServiceRoleKey: params.supabaseServiceRoleKey,
      supabaseConfig: adapter?.supabase,
      clientOverride: params.clientOverride,
      fetchImpl: params.fetchImpl,
    });

    const lines: string[] = [
      '### Platform Overview (Super Admin)',
      '',
      `- **Total Users:** ${analytics.totals.totalUsers}`,
      `- **Sector / Organization Admins:** ${analytics.totals.totalAdmins}`,
      `- **Standard Users:** ${analytics.totals.totalEndUsers}`,
      `- **Organizations / Sectors:** ${analytics.totals.totalOrganizationsOrSectors}`,
      `- **Premium Plan Accounts:** ${analytics.totals.premiumCount}`,
      `- **Free Plan Accounts:** ${analytics.totals.freeCount}`,
    ];

    if (analytics.admins.length > 0) {
      lines.push('', '#### Admins by Sector / Organization');
      lines.push(
        buildMarkdownTable(
          ['name', 'email', 'role', 'sectorOrOrg', 'plan'],
          analytics.admins as unknown as Record<string, unknown>[],
          5,
          15
        )
      );
      saveConversationDataset(
        { appId, conversationId, scope },
        {
          entityType: 'platform_admins',
          title: 'Platform Admins & Sectors',
          columns: [
            { key: 'id', label: 'ID' },
            { key: 'name', label: 'Name' },
            { key: 'email', label: 'Email' },
            { key: 'role', label: 'Role' },
            { key: 'sectorOrOrg', label: 'Sector / Org' },
            { key: 'plan', label: 'Plan' },
          ],
          rows: analytics.admins as unknown as Record<string, unknown>[],
          rawRows: analytics.admins as unknown as Record<string, unknown>[],
          totalRows: analytics.admins.length,
          truncated: false,
          summaryLine: `Platform totals: ${analytics.totals.premiumCount} Premium, ${analytics.totals.freeCount} Free`,
        }
      );
    }

    const answerMarkdown = lines.join('\n');
    return {
      handled: true,
      intent: 'platform_analytics',
      answerMarkdown,
      groundedFactsForLlm: JSON.stringify(analytics),
      matchedEntity: 'platform_overview',
      rowCount: analytics.admins.length || analytics.organizations.length || analytics.totals.totalUsers,
      exportReady: analytics.admins.length > 0,
      followUpHints: [
        { id: 'sa-export-admins', label: 'Export admins list', prompt: 'Export platform admins to Excel' },
        { id: 'sa-list-orgs', label: 'Compare organizations', prompt: 'Show all organizations and credit usage' },
        { id: 'sa-free-prem', label: 'Subscription breakdown', prompt: 'List premium vs free organizations' },
      ],
    };
  }

  // 3. Entity lookup ("Who is 1027", "Find 1027", bare "1027")
  const lookupTarget = extractEntityLookupTarget(question);
  if (lookupTarget) {
    const adapterMatches = adapter
      ? await searchAllAdapterEntities({
          adapter,
          queryText: lookupTarget,
          scope,
          appState,
        })
      : [];

    const dbMatches =
      schema.tables.length > 0
        ? await searchIntrospectedTables({
            schema,
            queryText: lookupTarget,
            scope,
            supabaseUrl: params.supabaseUrl,
            supabaseServiceRoleKey: params.supabaseServiceRoleKey,
            supabaseConfig: adapter?.supabase,
            clientOverride: params.clientOverride,
            fetchImpl: params.fetchImpl,
          })
        : [];

    const groupedAdapterMatches = new Map<string, Record<string, unknown>[]>();
    for (const m of adapterMatches) {
      const key = m.entity || m.label || 'Records';
      const arr = groupedAdapterMatches.get(key) || [];
      arr.push(m.record);
      groupedAdapterMatches.set(key, arr);
    }

    const combinedRows: Array<{
      sourceName: string;
      columns: string[];
      rows: Record<string, unknown>[];
    }> = [
      ...Array.from(groupedAdapterMatches.entries()).map(([sourceName, rows]) => ({
        sourceName,
        columns:
          rows.length > 0
            ? prioritizeColumns(Object.keys(rows[0]!))
            : [],
        rows,
      })),
      ...dbMatches.map((d) => ({
        sourceName: d.table,
        columns: prioritizeColumns(d.columns),
        rows: d.rows,
      })),
    ];

    if (combinedRows.length > 0) {
      const primary = combinedRows[0]!;
      const totalMatched = combinedRows.reduce((acc, item) => acc + item.rows.length, 0);
      const firstRow = primary.rows[0]!;
      const label = pickBestRecordLabel(firstRow, lookupTarget);

      saveConversationDataset(
        { appId, conversationId, scope },
        {
          entityType: primary.sourceName,
          title: `Lookup: ${lookupTarget}`,
          columns: primary.columns.map((k) => ({ key: k, label: toHumanHeader(k) })),
          rows: primary.rows,
          rawRows: primary.rows,
          totalRows: primary.rows.length,
          truncated: false,
          summaryLine: `Found ${totalMatched} record(s) matching "${lookupTarget}"`,
        }
      );
      recordUserDatasetView({
        appId,
        scope,
        userId: scope.userId,
        title: `${primary.sourceName}: ${label}`,
        entityType: primary.sourceName,
        rowCount: primary.rows.length,
        prompt: question,
      });

      const sections = combinedRows.slice(0, 3).map((group) => {
        const tbl = buildMarkdownTable(group.columns, group.rows, 6, 8);
        return `**${toHumanHeader(group.sourceName)}** (${group.rows.length} match${group.rows.length === 1 ? '' : 'es'}):\n\n${tbl}`;
      });

      const answerMarkdown = `Here is what I found for **${lookupTarget}** within your permitted scope:\n\n${sections.join('\n\n')}`;
      return {
        handled: true,
        intent: 'entity_lookup',
        answerMarkdown,
        groundedFactsForLlm: JSON.stringify({ query: lookupTarget, matches: combinedRows }),
        matchedEntity: primary.sourceName,
        matchedRecordLabel: label,
        rowCount: totalMatched,
        exportReady: true,
        followUpHints: [
          { id: `lookup-export-${lookupTarget}`, label: `Export ${lookupTarget} details`, prompt: `Export ${lookupTarget} record to Excel` },
          { id: `lookup-history-${lookupTarget}`, label: `${lookupTarget} activity/history`, prompt: `Show transactions or history for ${lookupTarget}` },
          { id: 'lookup-list-more', label: `Browse ${toHumanHeader(primary.sourceName)}`, prompt: `List recent ${primary.sourceName}` },
        ],
      };
    }

    // No match found across permitted entities & Supabase tables
    const noMatchMsg =
      eff.canonical === 'END_USER'
        ? `I checked the records accessible to your account and found no match for **"${lookupTarget}"**. For privacy, you can only look up your own records.`
        : eff.canonical === 'ADMIN' && eff.sectorIds.length > 0
          ? `I searched the entities and database tables in your assigned sector (${eff.sectorIds.join(', ')}) and found no record matching **"${lookupTarget}"**.`
          : `I searched the database tables and application entities permitted for your role, and found no record matching **"${lookupTarget}"**. Check the ID or name spelling and try again.`;

    return {
      handled: true,
      intent: 'entity_lookup',
      answerMarkdown: noMatchMsg,
      groundedFactsForLlm: noMatchMsg,
      rowCount: 0,
      followUpHints: [
        { id: 'nomatch-list', label: 'List recent records', prompt: 'Show my recent records' },
        { id: 'nomatch-search-help', label: 'Where to search records', prompt: 'Guide me to find records on this app' },
        { id: 'nomatch-features', label: 'What can I ask?', prompt: 'Show what data and features I can access' },
      ],
    };
  }

  // 4. Collection / Table Query matching an adapter entity or discovered Supabase table
  const matchedAdapterEntity = adapter?.entities.find((e) => {
    const qLower = question.toLowerCase();
    const names = [e.name, e.label, e.pluralLabel, e.collection]
      .filter(Boolean)
      .map((s) => s!.toLowerCase());
    return names.some((n) => new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(qLower));
  });

  if (matchedAdapterEntity && adapter) {
    const res = await queryAdapterEntity({
      adapter,
      entityName: matchedAdapterEntity.name,
      scope,
      limit: 50,
      conversationId,
      appState,
    });
    if (res.rows.length > 0) {
      const colKeys = prioritizeColumns(res.columns.map((c) => c.key));
      const tbl = buildMarkdownTable(colKeys, res.rows, 6, 12);
      return {
        handled: true,
        intent: 'collection_query',
        answerMarkdown: `Found **${res.rows.length}** ${res.entity.pluralLabel || res.entity.label} record(s) in your permitted scope:\n\n${tbl}`,
        groundedFactsForLlm: JSON.stringify({ entity: res.entity.name, count: res.rows.length, rows: res.rows.slice(0, 20) }),
        matchedEntity: res.entity.name,
        rowCount: res.rows.length,
        exportReady: true,
        followUpHints: [
          { id: `export-${res.entity.name}`, label: `Export ${res.entity.pluralLabel || res.entity.label}`, prompt: `Export ${res.entity.name} to Excel` },
          { id: `pdf-${res.entity.name}`, label: 'Download PDF report', prompt: `Export ${res.entity.name} as PDF` },
          { id: `guide-${res.entity.name}`, label: `Manage ${res.entity.label}`, prompt: `Guide me to manage ${res.entity.label}` },
        ],
      };
    }
  }

  const matchedDbTable = matchTableForCollectionQuery(question, schema.tables);
  if (matchedDbTable) {
    const dbRes = await executeScopedTableQuery({
      table: matchedDbTable,
      scope,
      supabaseUrl: params.supabaseUrl,
      supabaseServiceRoleKey: params.supabaseServiceRoleKey,
      supabaseConfig: adapter?.supabase,
      limit: 50,
      clientOverride: params.clientOverride,
      fetchImpl: params.fetchImpl,
    });

    if (dbRes.denied) {
      return {
        handled: true,
        intent: 'cross_scope_refusal',
        denied: true,
        answerMarkdown: dbRes.reason || `Access to "${matchedDbTable.name}" is restricted for your role.`,
        groundedFactsForLlm: dbRes.reason || 'Access denied.',
        rowCount: 0,
      };
    }

    if (dbRes.ok) {
      const orderedCols = prioritizeColumns(dbRes.columns);
      const exportCols = orderedCols.map((k) => ({ key: k, label: toHumanHeader(k) }));
      saveConversationDataset(
        { appId, conversationId, scope },
        {
          entityType: dbRes.table,
          title: toHumanHeader(dbRes.table),
          columns: exportCols,
          rows: dbRes.rows,
          rawRows: dbRes.rows,
          totalRows: dbRes.rows.length,
          truncated: false,
          summaryLine: `Found ${dbRes.rows.length} ${dbRes.table} record(s)`,
        }
      );

      const tbl = buildMarkdownTable(orderedCols, dbRes.rows, 6, 12);
      const answerMarkdown =
        dbRes.rows.length > 0
          ? `Found **${dbRes.rows.length}** record(s) in **${toHumanHeader(dbRes.table)}** within your permitted scope:\n\n${tbl}`
          : `No records found in **${toHumanHeader(dbRes.table)}** within your permitted scope.`;

      return {
        handled: true,
        intent: 'collection_query',
        answerMarkdown,
        groundedFactsForLlm: JSON.stringify({ table: dbRes.table, count: dbRes.rows.length, rows: dbRes.rows.slice(0, 20) }),
        matchedEntity: dbRes.table,
        rowCount: dbRes.rows.length,
        exportReady: dbRes.rows.length > 0,
        followUpHints: [
          { id: `export-tbl-${dbRes.table}`, label: `Export ${toHumanHeader(dbRes.table)}`, prompt: `Export ${dbRes.table} to Excel` },
          { id: `pdf-tbl-${dbRes.table}`, label: 'Export as PDF', prompt: `Export ${dbRes.table} as PDF` },
          { id: `guide-tbl-${dbRes.table}`, label: `Where is ${toHumanHeader(dbRes.table)}?`, prompt: `Guide me to view ${dbRes.table}` },
        ],
      };
    }
  }

  return {
    handled: false,
    intent: 'none',
    answerMarkdown: '',
    groundedFactsForLlm: '',
    rowCount: 0,
  };
}
