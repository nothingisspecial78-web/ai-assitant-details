import { z } from 'zod';
import type { AppProfile } from '../../core/index.ts';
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
import { guideService } from '../guides/guideService.ts';
import type { ToolDefinition, ToolExecutionContext, ToolExecutionResult } from './types.ts';

function buildQueryEntitiesTool(): ToolDefinition {
  return {
    name: 'query_entities',
    description:
      'Query and list records from any configured entity in the application (strictly scoped to the logged-in user role). Automatically saves results for follow-up export.',
    risk: 'read',
    inputSchema: z.object({
      entity: z.string().optional().describe('Entity name or collection (e.g. users, invoices, records)'),
      searchText: z.string().optional().describe('Optional filter or search keyword'),
      filters: z.record(z.string(), z.unknown()).optional(),
      limit: z.number().int().min(1).max(200).optional(),
    }),
    jsonParameters: {
      type: 'object',
      properties: {
        entity: { type: 'string', description: 'Entity name to query' },
        searchText: { type: 'string', description: 'Optional search filter' },
        filters: { type: 'object', description: 'Optional key-value filters' },
        limit: { type: 'number', description: 'Max rows to return (default 50)' },
      },
    },
    summarize: (args) =>
      `Query ${args.entity || 'records'}${args.searchText ? ` matching "${args.searchText}"` : ''}`,
    async execute(args, ctx): Promise<ToolExecutionResult> {
      const adapter = getRegisteredKitAdapter(ctx.appId);
      if (!adapter) {
        return { ok: false, summary: 'No application adapter registered.', data: [] };
      }
      const scope: AccessScope = ctx.scope || { role: 'PUBLIC', userId: ctx.userId };
      const res = await queryAdapterEntity({
        adapter,
        entityName: typeof args.entity === 'string' ? args.entity : undefined,
        scope,
        filters: (args.filters as Record<string, unknown>) || undefined,
        searchText: typeof args.searchText === 'string' ? args.searchText : undefined,
        limit: typeof args.limit === 'number' ? args.limit : 50,
        conversationId: ctx.conversationId,
        appState: ctx.appState,
      });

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
    },
  };
}

function buildLookupEntityTool(): ToolDefinition {
  return {
    name: 'lookup_entity',
    description:
      'Identify a person, item, or record ("Who is X?" / "Find X") across all searchable entities permitted for the current user.',
    risk: 'read',
    inputSchema: z.object({
      query: z.string().min(1).describe('Name, email, or identifier to look up'),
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
      if (!adapter) {
        return { ok: false, summary: 'No application adapter registered.', data: [] };
      }
      const scope: AccessScope = ctx.scope || { role: 'PUBLIC', userId: ctx.userId };
      const q = String(args.query || '').trim();
      const matches = await searchAllAdapterEntities({
        adapter,
        queryText: q,
        scope,
        appState: ctx.appState,
      });
      return {
        ok: true,
        summary:
          matches.length > 0
            ? `Found ${matches.length} matching record(s) for "${q}".`
            : `No permitted records matched "${q}".`,
        data: { query: q, matches },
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
      buildExportDataTool(),
      buildStartGuideTool(),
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
