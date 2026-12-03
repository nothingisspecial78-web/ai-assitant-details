import type {
  AdapterEntityDef,
  AdapterSessionContext,
  AssistantKitAdapter,
} from '../../adapter/contract.ts';
import type { ExportColumn, ExportFilePayload, ExportFormat } from '../../core/index.ts';
import {
  saveConversationDataset,
  getConversationDataset,
} from '../../core/engine/datasetState.ts';
import {
  buildExportSlug,
  normalizeExportFormat,
} from '../../core/import-export/exportTools.ts';
import type { AccessScope } from '../../core/security/scope.ts';
import { MAX_EXPORT_ROWS } from '../../core/constants.ts';

export function scopeToSessionContext(
  scope: AccessScope,
  appState?: Record<string, unknown>
): AdapterSessionContext {
  const effectiveSector = scope.sectorId || scope.scopeId || scope.departmentId;
  const effectiveSectors =
    scope.scopeIds && scope.scopeIds.length > 0
      ? scope.scopeIds
      : effectiveSector
        ? [effectiveSector]
        : undefined;
  return {
    userId: scope.userId,
    role: String(scope.role || 'PUBLIC'),
    organizationId: scope.organizationId ?? undefined,
    sectorId: effectiveSector,
    assignedSectors: effectiveSectors,
    ownerId: scope.ownerId,
    appState,
  };
}

/**
 * Default-deny filter checking visibilityRules & scopePredicates for EVERY returned record.
 */
export function isRecordPermittedByEntityScope(
  entity: AdapterEntityDef,
  ctx: AdapterSessionContext,
  record: Record<string, unknown>
): boolean {
  const roleUpper = ctx.role.toUpperCase();
  if (roleUpper === 'SUPER_ADMIN') return true;
  if (roleUpper === 'PUBLIC') return false;

  // 1. Custom predicate takes priority
  const pred =
    entity.scopePredicates?.[ctx.role] ||
    entity.scopePredicates?.[roleUpper] ||
    entity.scopePredicates?.[ctx.role.toLowerCase()];
  if (typeof pred === 'function') {
    return Boolean(pred(ctx, record));
  }

  // 2. Fallback to visibilityRules
  const vis =
    entity.visibilityRules?.[ctx.role] ||
    entity.visibilityRules?.[roleUpper] ||
    entity.visibilityRules?.[ctx.role.toLowerCase()] ||
    'none';

  if (vis === 'all') return true;
  if (vis === 'none') return false;

  if (vis === 'org') {
    if (entity.orgField) {
      if (!ctx.organizationId) return false;
      if (String(record[entity.orgField] || '') !== String(ctx.organizationId)) return false;
    }
    const adminSectors = ctx.assignedSectors || (ctx.sectorId ? [ctx.sectorId] : []);
    if (adminSectors.length > 0 && entity.sectorField) {
      const recSector = String(record[entity.sectorField] || '').trim();
      return adminSectors.some((s) => s.trim().toLowerCase() === recSector.toLowerCase());
    }
    return true;
  }

  if (vis === 'sector') {
    const recSector = entity.sectorField ? String(record[entity.sectorField] || '') : '';
    const allowed = ctx.assignedSectors || (ctx.sectorId ? [ctx.sectorId] : []);
    return allowed.length > 0 && allowed.includes(recSector);
  }

  if (vis === 'self') {
    const ownerVal = entity.ownerIdField ? String(record[entity.ownerIdField] || '') : String(record[entity.idField] || '');
    return ownerVal === String(ctx.ownerId || ctx.userId);
  }

  return false;
}

export function stripSensitiveFields(
  entity: AdapterEntityDef,
  record: Record<string, unknown>
): Record<string, unknown> {
  const sensitive = new Set((entity.sensitiveFields || []).map((f) => f.toLowerCase()));
  if (sensitive.size === 0) return record;
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    if (!sensitive.has(k.toLowerCase())) {
      clean[k] = v;
    }
  }
  return clean;
}

export async function queryAdapterEntity(params: {
  adapter: AssistantKitAdapter;
  entityName?: string;
  scope: AccessScope;
  filters?: Record<string, unknown>;
  searchText?: string;
  limit?: number;
  conversationId?: string;
  appState?: Record<string, unknown>;
}): Promise<{
  entity: AdapterEntityDef;
  rows: Array<Record<string, unknown>>;
  columns: ExportColumn[];
}> {
  const { adapter, scope, filters, searchText, limit = 50, conversationId, appState } = params;
  const entities = adapter.entities || [];
  if (entities.length === 0) {
    throw new Error('No entities are configured in this app adapter.');
  }

  const target =
    entities.find(
      (e) =>
        e.name.toLowerCase() === (params.entityName || '').toLowerCase() ||
        e.collection.toLowerCase() === (params.entityName || '').toLowerCase() ||
        e.pluralLabel?.toLowerCase() === (params.entityName || '').toLowerCase()
    ) || entities[0];

  const ctx = scopeToSessionContext(scope, appState);
  let rawRows: Array<Record<string, unknown>> = [];

  if (searchText && target.search) {
    rawRows = (await target.search(ctx, searchText)) || [];
  } else if (target.query) {
    rawRows = (await target.query(ctx, { filters, limit: Math.min(limit, MAX_EXPORT_ROWS) })) || [];
  } else if (target.search) {
    rawRows = (await target.search(ctx, '')) || [];
  }

  const permitted = rawRows
    .filter((row) => isRecordPermittedByEntityScope(target, ctx, row))
    .filter((row) => {
      if (!filters || Object.keys(filters).length === 0) return true;
      return Object.entries(filters).every(([fk, fv]) => {
        if (fv === undefined || fv === null || fv === '') return true;
        const cell = row[fk];
        if (cell === undefined || cell === null) return false;
        return String(cell).toLowerCase().includes(String(fv).toLowerCase());
      });
    })
    .map((row) => stripSensitiveFields(target, row))
    .slice(0, Math.min(limit, MAX_EXPORT_ROWS));

  const columns: ExportColumn[] = (target.displayFields || target.fields || []).map((f) => ({
    key: f.key,
    label: f.label || f.key,
    format:
      f.format === 'currency' || f.format === 'date' || f.format === 'boolean' || f.format === 'array'
        ? f.format
        : 'text',
  }));

  saveConversationDataset(
    {
      appId: adapter.app.id,
      conversationId,
      scope,
    },
    {
      entityType: target.name,
      title: target.pluralLabel || target.label,
      filters: filters as Record<string, string | number | boolean> | undefined,
      columns,
      rows: permitted,
      rawRows: permitted,
      totalRows: permitted.length,
      truncated: permitted.length >= MAX_EXPORT_ROWS,
      summaryLine: `Found ${permitted.length} ${target.pluralLabel || target.label}`,
    }
  );

  return { entity: target, rows: permitted, columns };
}

export async function searchAllAdapterEntities(params: {
  adapter: AssistantKitAdapter;
  queryText: string;
  scope: AccessScope;
  appState?: Record<string, unknown>;
}): Promise<Array<{ entity: string; label: string; record: Record<string, unknown> }>> {
  const { adapter, queryText, scope, appState } = params;
  const ctx = scopeToSessionContext(scope, appState);
  const qLower = queryText.trim().toLowerCase();
  const matches: Array<{ entity: string; label: string; record: Record<string, unknown> }> = [];

  for (const entity of adapter.entities || []) {
    let raw: Array<Record<string, unknown>> = [];
    if (entity.search) {
      raw = (await entity.search(ctx, queryText)) || [];
    } else if (entity.query) {
      raw = (await entity.query(ctx, { limit: 100 })) || [];
    }

    for (const row of raw) {
      if (!isRecordPermittedByEntityScope(entity, ctx, row)) continue;
      const hay = entity.searchableFields
        .map((field) => String(row[field] ?? ''))
        .join(' ')
        .toLowerCase();
      if (!qLower || hay.includes(qLower) || String(row[entity.nameField] || '').toLowerCase().includes(qLower)) {
        matches.push({
          entity: entity.name,
          label: String(row[entity.nameField] || row[entity.idField] || entity.label),
          record: stripSensitiveFields(entity, row),
        });
      }
    }
  }

  return matches.slice(0, 20);
}

export function buildExportPayloadFromDataset(params: {
  appId: string;
  scope: AccessScope;
  conversationId?: string;
  formatRaw?: string;
  title?: string;
}): ExportFilePayload | null {
  const cached = getConversationDataset(params.conversationId, params.scope, params.appId);
  if (!cached || cached.rows.length === 0) return null;

  const norm = normalizeExportFormat(params.formatRaw || 'xlsx');
  const format: ExportFormat = norm.format || 'xlsx';
  const title = params.title || cached.title || 'Export';

  return {
    exportId: `exp_${Date.now().toString(36)}`,
    title,
    filename: buildExportSlug(title, format),
    format,
    columns: cached.columns,
    rows: cached.rows,
    previewRows: cached.rows.slice(0, 5),
    totalRows: cached.totalRows,
    exportedRows: cached.rows.length,
    truncated: cached.truncated,
    rowLimit: MAX_EXPORT_ROWS,
    generatedAt: new Date().toISOString(),
    entityType: cached.entityType,
    summaryLine: `Exported ${cached.rows.length} record(s) as ${format.toUpperCase()}`,
  };
}
