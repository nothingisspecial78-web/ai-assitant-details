import { z } from 'zod';
import {
  buildRoleScopedPageCatalog,
  resolvePageNavigation,
  type AppProfile,
  type PageNavigationResolution,
} from '../../core/index.ts';
import type { OpenAiToolSpec } from '../../core/providers/client.ts';
import type { AccessScope } from '../../core/security/scope.ts';
import type { AdapterToolDef, AssistantKitAdapter } from '../../adapter/contract.ts';
import { getRegisteredKitAdapter } from '../auth.ts';
import {
  buildExportPayloadFromDataset,
  queryAdapterEntity,
  scopeToSessionContext,
  searchAllAdapterEntities,
} from '../entityRegistry/adapterQueryEngine.ts';
import {
  executeScopedTableQuery,
  getSuperAdminPlatformAnalytics,
  searchIntrospectedTables,
} from '../db/scopedDbExecutor.ts';
import { introspectSupabaseSchema } from '../db/supabaseIntrospector.ts';
import { resolveCanonicalRole } from '../../core/security/scope.ts';
import { guideService } from '../guides/guideService.ts';
import type { ToolDefinition, ToolExecutionContext, ToolExecutionResult } from './types.ts';

function buildQueryEntitiesTool(): ToolDefinition {
  return {
    name: 'query_entities',
    description:
      'Query and list records from any configured entity or Supabase table in the application (strictly scoped to the logged-in user role/sector). Automatically saves results for follow-up export.',
    risk: 'read',
    inputSchema: z.object({
      entity: z.string().optional().describe('Entity or database table name (e.g. users, profiles, payments, records)'),
      searchText: z.string().optional().describe('Optional filter or search keyword'),
      filters: z.record(z.string(), z.unknown()).optional(),
      limit: z.number().int().min(1).max(200).optional(),
    }),
    jsonParameters: {
      type: 'object',
      properties: {
        entity: { type: 'string', description: 'Entity or database table name to query' },
        searchText: { type: 'string', description: 'Optional search filter' },
        filters: { type: 'object', description: 'Optional key-value filters' },
        limit: { type: 'number', description: 'Max rows to return (default 50)' },
      },
    },
    summarize: (args) =>
      `Query ${args.entity || 'records'}${args.searchText ? ` matching "${args.searchText}"` : ''}`,
    async execute(args, ctx): Promise<ToolExecutionResult> {
      const adapter = getRegisteredKitAdapter(ctx.appId);
      const scope: AccessScope = ctx.scope || { role: 'PUBLIC', userId: ctx.userId };
      const requestedEntity = typeof args.entity === 'string' ? args.entity : undefined;

      // 1. Check registered adapter entity handler when present
      if (adapter && adapter.entities.length > 0) {
        const res = await queryAdapterEntity({
          adapter,
          entityName: requestedEntity,
          scope,
          filters: (args.filters as Record<string, unknown>) || undefined,
          searchText: typeof args.searchText === 'string' ? args.searchText : undefined,
          limit: typeof args.limit === 'number' ? args.limit : 50,
          conversationId: ctx.conversationId,
          appState: ctx.appState,
        });

        const exactAdapterMatch =
          !requestedEntity ||
          adapter.entities.some(
            (e) =>
              e.name.toLowerCase() === requestedEntity.toLowerCase() ||
              e.collection.toLowerCase() === requestedEntity.toLowerCase() ||
              (e.pluralLabel || '').toLowerCase() === requestedEntity.toLowerCase()
          );

        if (res.rows.length > 0 || exactAdapterMatch) {
          return {
            ok: true,
            summary: `Found ${res.rows.length} ${res.entity.pluralLabel || res.entity.label} record(s).`,
            data: {
              entity: res.entity.name,
              columns: res.columns,
              count: res.rows.length,
              rows: res.rows.slice(0, 50),
            },
          };
        }
      }

      // 2. Fallback / auto-introspect live Supabase tables with verified tenant/role scoping
      const schema = await introspectSupabaseSchema({
        supabaseUrl: ctx.cfg.supabaseUrl,
        supabaseServiceRoleKey: ctx.cfg.supabaseServiceRoleKey,
        supabaseConfig: adapter?.supabase,
      });

      const targetTable = requestedEntity
        ? schema.tableMap.get(requestedEntity.toLowerCase()) ||
          schema.tables.find((t) => t.name.toLowerCase().includes(requestedEntity.toLowerCase()))
        : schema.tables[0];

      if (!targetTable) {
        return {
          ok: false,
          summary: adapter
            ? `No matching entity or database table found for "${requestedEntity || 'records'}".`
            : 'No application adapter or introspected database tables are configured.',
          data: [],
        };
      }

      const dbRes = await executeScopedTableQuery({
        table: targetTable,
        scope,
        supabaseUrl: ctx.cfg.supabaseUrl,
        supabaseServiceRoleKey: ctx.cfg.supabaseServiceRoleKey,
        supabaseConfig: adapter?.supabase,
        searchText: typeof args.searchText === 'string' ? args.searchText : undefined,
        filters: (args.filters as Record<string, unknown>) || undefined,
        limit: typeof args.limit === 'number' ? args.limit : 50,
      });

      if (dbRes.denied) {
        return {
          ok: false,
          summary: dbRes.reason || `Access denied for "${dbRes.table}".`,
          data: [],
        };
      }

      return {
        ok: dbRes.ok,
        summary: dbRes.ok
          ? `Found ${dbRes.rows.length} record(s) in ${dbRes.table}.`
          : dbRes.reason || `Query on ${dbRes.table} failed.`,
        data: {
          entity: dbRes.table,
          columns: dbRes.columns,
          count: dbRes.rows.length,
          rows: dbRes.rows.slice(0, 50),
        },
      };
    },
  };
}

function buildLookupEntityTool(): ToolDefinition {
  return {
    name: 'lookup_entity',
    description:
      'Identify a person, account, ID, or record ("Who is 1027?" / "Find X") across all adapter entities and permitted Supabase database tables.',
    risk: 'read',
    inputSchema: z.object({
      query: z.string().min(1).describe('Name, email, or identifier (e.g. 1027) to look up'),
    }),
    jsonParameters: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'Name, email, or ID to search for' },
      },
    },
    summarize: (args) => `Look up "${args.query}"`,
    async execute(args, ctx): Promise<ToolExecutionResult> {
      const adapter = getRegisteredKitAdapter(ctx.appId);
      const scope: AccessScope = ctx.scope || { role: 'PUBLIC', userId: ctx.userId };
      const q = String(args.query || '').trim();

      const adapterMatches = adapter
        ? await searchAllAdapterEntities({
            adapter,
            queryText: q,
            scope,
            appState: ctx.appState,
          })
        : [];

      const schema = await introspectSupabaseSchema({
        supabaseUrl: ctx.cfg.supabaseUrl,
        supabaseServiceRoleKey: ctx.cfg.supabaseServiceRoleKey,
        supabaseConfig: adapter?.supabase,
      });

      const dbMatches =
        schema.tables.length > 0
          ? await searchIntrospectedTables({
              schema,
              queryText: q,
              scope,
              supabaseUrl: ctx.cfg.supabaseUrl,
              supabaseServiceRoleKey: ctx.cfg.supabaseServiceRoleKey,
              supabaseConfig: adapter?.supabase,
            })
          : [];

      const combined = [
        ...adapterMatches,
        ...dbMatches.flatMap((m) =>
          m.rows.map((record) => ({
            entity: m.table,
            label: m.table,
            record,
          }))
        ),
      ];

      return {
        ok: true,
        summary:
          combined.length > 0
            ? `Found ${combined.length} matching record(s) for "${q}".`
            : `No permitted records matched "${q}".`,
        data: { query: q, matches: combined },
      };
    },
  };
}

function buildPlatformOverviewTool(): ToolDefinition {
  return {
    name: 'query_platform_overview',
    description:
      'Super Admin only: aggregate platform-wide totals for all organizations/sectors, admins, users, and Free vs. Premium subscription counts from Supabase.',
    risk: 'read',
    inputSchema: z.object({}),
    jsonParameters: {
      type: 'object',
      properties: {},
    },
    summarize: () => 'Query Super Admin platform overview (users, admins, Free vs. Premium)',
    async execute(_args, ctx): Promise<ToolExecutionResult> {
      const scope: AccessScope = ctx.scope || { role: 'PUBLIC', userId: ctx.userId };
      const canonical = scope.canonicalRole || resolveCanonicalRole(scope.role);
      if (canonical !== 'SUPER_ADMIN') {
        return {
          ok: false,
          summary: 'Access denied: platform-wide subscription and multi-admin analytics are restricted to Super Admin.',
          data: null,
        };
      }
      const adapter = getRegisteredKitAdapter(ctx.appId);
      const schema = await introspectSupabaseSchema({
        supabaseUrl: ctx.cfg.supabaseUrl,
        supabaseServiceRoleKey: ctx.cfg.supabaseServiceRoleKey,
        supabaseConfig: adapter?.supabase,
      });
      const analytics = await getSuperAdminPlatformAnalytics({
        scope,
        schema,
        creditStore: ctx.creditStore,
        supabaseUrl: ctx.cfg.supabaseUrl,
        supabaseServiceRoleKey: ctx.cfg.supabaseServiceRoleKey,
        supabaseConfig: adapter?.supabase,
      });
      return {
        ok: analytics.ok,
        summary: `Platform totals: ${analytics.totals.totalUsers} user(s), ${analytics.totals.totalAdmins} admin(s), ${analytics.totals.premiumCount} Premium, ${analytics.totals.freeCount} Free.`,
        data: analytics,
      };
    },
  };
}

function buildExportDataTool(): ToolDefinition {
  return {
    name: 'export_data',
    description:
      'Generate a downloadable file (xlsx, csv, pdf, docx, json, txt) from the current conversation dataset or a queried entity.',
    risk: 'read',
    inputSchema: z.object({
      format: z.enum(['xlsx', 'csv', 'pdf', 'docx', 'json', 'txt']).default('xlsx'),
      entity: z.string().optional(),
      title: z.string().optional(),
      searchText: z.string().optional(),
    }),
    jsonParameters: {
      type: 'object',
      properties: {
        format: { type: 'string', enum: ['xlsx', 'csv', 'pdf', 'docx', 'json', 'txt'] },
        entity: { type: 'string', description: 'Optional entity name if no prior query exists' },
        title: { type: 'string', description: 'Optional export title' },
        searchText: { type: 'string', description: 'Optional filter text' },
      },
    },
    summarize: (args) => `Export dataset as ${String(args.format || 'xlsx').toUpperCase()}`,
    async execute(args, ctx): Promise<ToolExecutionResult> {
      const adapter = getRegisteredKitAdapter(ctx.appId);
      const scope: AccessScope = ctx.scope || { role: 'PUBLIC', userId: ctx.userId };
      const formatRaw = typeof args.format === 'string' ? args.format : 'xlsx';
      const title = typeof args.title === 'string' ? args.title : undefined;

      let exportFile = buildExportPayloadFromDataset({
        appId: ctx.appId,
        scope,
        conversationId: ctx.conversationId,
        formatRaw,
        title,
      });

      if (!exportFile && adapter) {
        await queryAdapterEntity({
          adapter,
          entityName: typeof args.entity === 'string' ? args.entity : undefined,
          scope,
          searchText: typeof args.searchText === 'string' ? args.searchText : undefined,
          conversationId: ctx.conversationId,
          appState: ctx.appState,
        });
        exportFile = buildExportPayloadFromDataset({
          appId: ctx.appId,
          scope,
          conversationId: ctx.conversationId,
          formatRaw,
          title,
        });
      }

      if (!exportFile) {
        return {
          ok: false,
          summary: 'No records are available to export yet. Ask me to list or filter data first.',
          data: null,
        };
      }

      return {
        ok: true,
        summary: `Prepared ${exportFile.exportedRows} row(s) as ${exportFile.filename}.`,
        data: { filename: exportFile.filename, format: exportFile.format, rows: exportFile.exportedRows },
        exportFile,
      };
    },
  };
}

function buildStartGuideTool(): ToolDefinition {
  return {
    name: 'start_guide',
    description:
      'Launch an interactive 3D avatar walkthrough guide on the user screen when they ask how to perform a task.',
    risk: 'read',
    inputSchema: z.object({
      guideId: z.string().optional(),
      query: z.string().optional(),
    }),
    jsonParameters: {
      type: 'object',
      properties: {
        guideId: { type: 'string', description: 'Exact guide ID to launch' },
        query: { type: 'string', description: 'User goal or keywords to match a guide' },
      },
    },
    summarize: (args) => `Start guide ${args.guideId || args.query || ''}`.trim(),
    async execute(args, ctx): Promise<ToolExecutionResult> {
      const scope: AccessScope = ctx.scope || { role: 'PUBLIC', userId: ctx.userId };
      const explicitId = typeof args.guideId === 'string' ? args.guideId : '';
      let matchedId = explicitId;
      if (!matchedId) {
        const matches = guideService.searchGuides(String(args.query || ''), scope, 1, ctx.appId);
        matchedId = matches[0]?.guideId || '';
      }
      if (!matchedId) {
        return {
          ok: false,
          summary: 'No matching guide flow found for your role.',
          data: null,
        };
      }
      return {
        ok: true,
        summary: `Launching interactive walkthrough "${matchedId}".`,
        data: { guideId: matchedId },
      };
    },
  };
}

function buildNavigateToPageTool(): ToolDefinition {
  return {
    name: 'navigate_to_page',
    description:
      'Navigate the user to an application page matching their request, list suggested pages, or ask which page they want when multiple matching pages exist.',
    risk: 'read',
    inputSchema: z.object({
      query: z.string().min(1).describe('Page name, route path, or user navigation request'),
      confirmedRoute: z.string().optional().describe('Optional confirmed route chosen by the user'),
    }),
    jsonParameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Page name, route, or destination keyword' },
        confirmedRoute: { type: 'string', description: 'Optional exact route path confirmed by the user' },
      },
      required: ['query'],
    },
    summarize: (args) => `Navigate to "${String(args.query || args.confirmedRoute || 'page')}"`,
    async execute(args, ctx): Promise<ToolExecutionResult> {
      const resolution = resolveAppNavigationForUser({
        query: typeof args.query === 'string' ? args.query : String(args.confirmedRoute || ''),
        confirmedRoute: typeof args.confirmedRoute === 'string' ? args.confirmedRoute : undefined,
        appId: ctx.appId,
        scope: ctx.scope,
        appState: ctx.appState,
      });

      const uiAction =
        resolution.status === 'navigate' && resolution.targetRoute
          ? {
              action: 'navigate' as const,
              route: resolution.targetRoute,
              label: resolution.targetLabel || resolution.targetRoute,
              appCommand: {
                command: 'NAVIGATE',
                payload: { route: resolution.targetRoute },
              },
            }
          : resolution.status === 'history_back'
            ? {
                action: 'go_back' as const,
                label: 'Previous Page',
                appCommand: {
                  command: 'GO_BACK',
                  payload: {},
                },
              }
            : undefined;

      return {
        ok: resolution.status !== 'forbidden',
        summary: resolution.message,
        data: resolution,
        navigation: resolution,
        ...(uiAction ? { uiAction } : {}),
      };
    },
  };
}

export function resolveAppNavigationForUser(params: {
  query: string;
  appId?: string;
  scope?: AccessScope;
  appState?: Record<string, unknown>;
  contextRoute?: string;
  confirmedRoute?: string;
}): PageNavigationResolution {
  const adapter = getRegisteredKitAdapter(params.appId);
  const rawDomRoutes = Array.isArray(params.appState?.availableRoutes)
    ? (params.appState!.availableRoutes as Array<{ route: string; label: string; description?: string }>)
    : [];
  const currentRoute =
    params.contextRoute ||
    (typeof params.appState?.pathname === 'string' ? params.appState.pathname : '/');
  const userRole = String(params.scope?.canonicalRole || params.scope?.role || 'PUBLIC');

  const { permittedPages, restrictedPages } = buildRoleScopedPageCatalog({
    adapterPages: adapter?.pages,
    featureMap: adapter?.featureMap,
    domRoutes: rawDomRoutes,
    userRole,
  });

  return resolvePageNavigation({
    query: params.query,
    pages: permittedPages,
    restrictedPages,
    currentRoute,
    confirmedRoute: params.confirmedRoute,
  });
}

function adaptCustomTool(tool: AdapterToolDef): ToolDefinition {
  const props: Record<string, { type: string; description: string; enum?: string[] }> = {};
  const required: string[] = [];
  for (const [k, spec] of Object.entries(tool.parameters || {})) {
    props[k] = {
      type: spec.type,
      description: spec.description,
      ...(spec.enum ? { enum: spec.enum } : {}),
    };
    if (spec.required) required.push(k);
  }

  return {
    name: tool.name,
    description: tool.description,
    risk: tool.risk,
    autoExecute: !tool.needsConfirmation,
    inputSchema: z.record(z.string(), z.unknown()),
    jsonParameters: {
      type: 'object',
      properties: props,
      ...(required.length > 0 ? { required } : {}),
    },
    summarize: () => tool.description || tool.name,
    async execute(args, ctx): Promise<ToolExecutionResult> {
      const scope: AccessScope = ctx.scope || { role: 'PUBLIC', userId: ctx.userId };
      const roleUpper = String(scope.role || '').toUpperCase();
      if (
        tool.roles &&
        tool.roles.length > 0 &&
        roleUpper !== 'SUPER_ADMIN' &&
        !tool.roles.some((r) => r.toUpperCase() === roleUpper)
      ) {
        return {
          ok: false,
          summary: `Access denied: your role (${scope.role}) cannot execute "${tool.name}".`,
          data: null,
        };
      }
      const res = await tool.handler(args, scopeToSessionContext(scope, ctx.appState));
      return {
        ok: res.ok,
        summary: res.summary,
        data: res.data ?? null,
      };
    },
  };
}

export class ToolRegistry {
  private readonly builtins = new Map<string, ToolDefinition>();
  private readonly adapterTools = new Map<string, Map<string, ToolDefinition>>();

  constructor() {
    for (const t of [
      buildQueryEntitiesTool(),
      buildLookupEntityTool(),
      buildPlatformOverviewTool(),
      buildExportDataTool(),
      buildStartGuideTool(),
      buildNavigateToPageTool(),
    ]) {
      this.builtins.set(t.name, t);
    }
  }

  registerAdapter(adapter: AssistantKitAdapter): void {
    const appMap = new Map<string, ToolDefinition>();
    for (const custom of adapter.tools || []) {
      appMap.set(custom.name, adaptCustomTool(custom));
    }
    this.adapterTools.set(adapter.app.id, appMap);
  }

  getTool(profile: AppProfile, toolName: string): ToolDefinition | undefined {
    const appCustom = this.adapterTools.get(profile.appId)?.get(toolName);
    if (appCustom) return appCustom;

    const registeredAdapter = getRegisteredKitAdapter(profile.appId);
    if (registeredAdapter) {
      this.registerAdapter(registeredAdapter);
      const loaded = this.adapterTools.get(profile.appId)?.get(toolName);
      if (loaded) return loaded;
    }

    return this.builtins.get(toolName);
  }

  listTools(profile: AppProfile): ToolDefinition[] {
    const registeredAdapter = getRegisteredKitAdapter(profile.appId);
    if (registeredAdapter && !this.adapterTools.has(profile.appId)) {
      this.registerAdapter(registeredAdapter);
    }
    const merged = new Map<string, ToolDefinition>(this.builtins);
    const appMap = this.adapterTools.get(profile.appId);
    if (appMap) {
      for (const [k, v] of appMap.entries()) {
        merged.set(k, v);
      }
    }
    return Array.from(merged.values());
  }

  toOpenAiTools(profile: AppProfile): OpenAiToolSpec[] {
    return this.listTools(profile).map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.jsonParameters,
      },
    }));
  }
}
