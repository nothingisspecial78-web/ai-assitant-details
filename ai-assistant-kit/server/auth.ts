import type { NextFunction, Request, Response } from 'express';
import {
  registerAdapterGuideFlows,
  type AdapterFlowInput,
  type AppProfile,
  type AssistantEntityConfig,
  type SheetTemplate,
} from '../core/index.ts';
import { toAssistantEntityConfig, type AssistantKitAdapter } from '../adapter/contract.ts';
import { registerExternalTokenScopeResolver, verifyScopeToken } from '../core/security/scope.ts';
import { resolveSupabaseJwtScope } from './middleware/supabaseScopeResolver.ts';
import type { ServerConfig } from './config.ts';

export interface AuthenticatedUser {
  userId: string;
  role: string;
  organizationId?: string;
  sectorId?: string;
  scopeIds?: string[];
  name?: string;
  rawToken: string;
}

export interface AuthedRequest extends Request {
  authUser?: AuthenticatedUser;
  appProfile?: AppProfile;
  adapterConfig?: AssistantKitAdapter;
}

const ADAPTER_REGISTRY = new Map<string, AssistantKitAdapter>();
const ENTITY_CONFIG_REGISTRY = new Map<string, AssistantEntityConfig>();
let defaultAppId = 'default-app';

export function registerKitAdapter(config: AssistantKitAdapter | AssistantEntityConfig | Record<string, unknown>): {
  appId: string;
  adapter?: AssistantKitAdapter;
  entityConfig: AssistantEntityConfig;
  profile: AppProfile;
  templates: SheetTemplate[];
} {
  const anyCfg = config as Record<string, unknown>;
  const isAdapterContract = Boolean(anyCfg && typeof anyCfg.app === 'object' && anyCfg.app !== null);

  if (isAdapterContract) {
    const adapter = config as AssistantKitAdapter;
    const appId = adapter.app.id || 'default-app';
    defaultAppId = appId;
    ADAPTER_REGISTRY.set(appId, adapter);
    const entityConfig = toAssistantEntityConfig(adapter);
    ENTITY_CONFIG_REGISTRY.set(appId, entityConfig);

    if (Array.isArray(adapter.guideFlows) && adapter.guideFlows.length > 0) {
      registerAdapterGuideFlows(appId, adapter.guideFlows as AdapterFlowInput[]);
    }

    const profile: AppProfile = {
      appId,
      displayName: adapter.app.name || appId,
      systemPrompt:
        adapter.scopeGuard?.appTopicDescription ||
        adapter.app.shortDescription ||
        `You are the AI Assistant for ${adapter.app.name}.`,
      languages: adapter.app.languages || ['en'],
      refusalMessage:
        adapter.scopeGuard?.offTopicRefusal ||
        `I can only help with ${adapter.app.name} data and workflows.`,
      retrieval: { topK: 5, minScore: 0.35 },
      tools: (adapter.tools || []).map((t) => t.name),
      customTools: [],
      api: { baseUrl: '' },
      auth: { mode: 'hybrid' },
      corsOrigins: ['*'],
      templates: (adapter.importTemplates || []).map((t) => t.templateId || t.id || 'import'),
    };

    const normalizedTemplates: SheetTemplate[] = (adapter.importTemplates || []).map((t) => ({
      templateId: t.templateId || t.id || 'import',
      name: t.name || t.label || 'Spreadsheet Import',
      description: t.description,
      targetTool: t.targetTool || 'import',
      allowedRoles: t.allowedRoles,
      areaAliases: t.areaAliases,
      columns: (t.columns || []).map((c) => ({
        key: c.key,
        label: c.label,
        aliases: c.aliases || [],
        type: c.type === 'currency' ? ('number' as const) : c.type,
        required: Boolean(c.required),
        enumValues: c.enumValues,
        min: c.min,
        max: c.max,
        minLength: c.minLength,
        maxLength: c.maxLength,
        pattern: c.pattern,
      })),
    }));

    return {
      appId,
      adapter,
      entityConfig,
      profile,
      templates: normalizedTemplates,
    };
  }

  const entityConfig = config as AssistantEntityConfig;
  const appId = entityConfig.appId || 'default-app';
  defaultAppId = appId;
  ENTITY_CONFIG_REGISTRY.set(appId, entityConfig);

  const profile: AppProfile = {
    appId,
    displayName: entityConfig.appName || appId,
    systemPrompt: entityConfig.scopeGuard?.appTopicDescription || `You are the AI Assistant for ${entityConfig.appName || appId}.`,
    languages: ['en'],
    refusalMessage:
      entityConfig.scopeGuard?.offTopicRefusal ||
      `I can only assist with ${entityConfig.appName || appId} questions.`,
    retrieval: { topK: 5, minScore: 0.35 },
    tools: [],
    customTools: [],
    api: { baseUrl: '' },
    auth: { mode: 'hybrid' },
    corsOrigins: ['*'],
    templates: [],
  };

  return { appId, entityConfig, profile, templates: [] };
}

export function getRegisteredKitAdapter(appId?: string): AssistantKitAdapter | undefined {
  if (appId && ADAPTER_REGISTRY.has(appId)) return ADAPTER_REGISTRY.get(appId);
  return ADAPTER_REGISTRY.get(defaultAppId) || Array.from(ADAPTER_REGISTRY.values())[0];
}

export function getRegisteredEntityConfig(appId?: string): AssistantEntityConfig | undefined {
  if (appId && ENTITY_CONFIG_REGISTRY.has(appId)) return ENTITY_CONFIG_REGISTRY.get(appId);
  return ENTITY_CONFIG_REGISTRY.get(defaultAppId) || Array.from(ENTITY_CONFIG_REGISTRY.values())[0];
}

export function buildProfileFromConfig(appId?: string): AppProfile {
  const adapter = getRegisteredKitAdapter(appId);
  if (adapter) {
    return registerKitAdapter(adapter).profile;
  }
  const ent = getRegisteredEntityConfig(appId);
  return {
    appId: ent?.appId || appId || defaultAppId,
    displayName: ent?.appName || appId || 'AI Assistant',
    systemPrompt: ent?.scopeGuard?.appTopicDescription || 'You are a helpful AI Assistant for this web application.',
    languages: ['en'],
    refusalMessage: ent?.scopeGuard?.offTopicRefusal || 'I can only help with topics related to this web application.',
    retrieval: { topK: 5, minScore: 0.35 },
    tools: [],
    customTools: [],
    api: { baseUrl: '' },
    auth: { mode: 'hybrid' },
    corsOrigins: ['*'],
    templates: [],
  };
}

/**
 * Middleware attaching `req.appProfile`, `req.adapterConfig`, and `req.authUser`.
 * Never rejects unauthenticated traffic when an adapter or public context allows PUBLIC role.
 */
export function createAuthMiddleware(cfg: ServerConfig, primaryAppId?: string) {
  registerExternalTokenScopeResolver(async ({ token, cfg: tokenCfg }) => {
    const activeAdapter = getRegisteredKitAdapter(primaryAppId);
    return resolveSupabaseJwtScope({
      token,
      supabaseUrl: tokenCfg.supabaseUrl || cfg.supabaseUrl,
      supabaseServiceRoleKey: tokenCfg.supabaseServiceRoleKey || cfg.supabaseServiceRoleKey,
      adapter: activeAdapter,
    });
  });

  return async (req: AuthedRequest, _res: Response, next: NextFunction) => {
    const requestedAppId =
      (req.body && typeof req.body.appId === 'string' && req.body.appId.trim()) ||
      (typeof req.query.appId === 'string' && req.query.appId.trim()) ||
      (typeof req.headers['x-app-id'] === 'string' && req.headers['x-app-id'].trim()) ||
      primaryAppId ||
      defaultAppId;

    const adapter = getRegisteredKitAdapter(requestedAppId);
    req.adapterConfig = adapter;
    req.appProfile = buildProfileFromConfig(requestedAppId);

    const authHeader = String(req.headers.authorization || '');
    const rawToken = authHeader.replace(/^Bearer\s+/i, '').trim();

    if (rawToken) {
      const verified = verifyScopeToken(rawToken, cfg.jwtSecret);
      if (verified) {
        req.authUser = {
          userId: verified.userId,
          role: verified.role,
          organizationId: verified.organizationId || undefined,
          sectorId: verified.sectorId,
          scopeIds: verified.scopeIds,
          name: verified.displayName,
          rawToken,
        };
        next();
        return;
      }

      if (!rawToken.startsWith('demo:') && cfg.supabaseUrl && cfg.supabaseServiceRoleKey) {
        const supabaseVerified = await resolveSupabaseJwtScope({
          token: rawToken,
          supabaseUrl: cfg.supabaseUrl,
          supabaseServiceRoleKey: cfg.supabaseServiceRoleKey,
          adapter,
        });
        if (supabaseVerified) {
          req.authUser = {
            userId: supabaseVerified.userId,
            role: supabaseVerified.role,
            organizationId: supabaseVerified.organizationId || undefined,
            sectorId: supabaseVerified.sectorId,
            scopeIds: supabaseVerified.scopeIds,
            name: supabaseVerified.displayName,
            rawToken,
          };
          next();
          return;
        }
      }

      if (rawToken.startsWith('demo:')) {
        const parts = rawToken.split(':');
        req.authUser = {
          userId: parts[2] || 'demo-user',
          role: (parts[1] || 'ADMIN').toUpperCase(),
          organizationId: parts[5] || 'default-org',
          rawToken,
        };
        next();
        return;
      }
    }

    // Check adapter.auth.extractSession hook if provided by the host app
    if (adapter?.auth?.extractSession) {
      try {
        const extracted = adapter.auth.extractSession({
          headers: req.headers,
          body: req.body,
          query: req.query,
          appState: req.body?.appState,
        });
        if (extracted && extracted.userId) {
          req.authUser = {
            userId: extracted.userId,
            role: extracted.role,
            organizationId: extracted.organizationId,
            name: extracted.displayName,
            rawToken,
          };
          next();
          return;
        }
      } catch {
        // Fall through to default scope
      }
    }

    // Fallback to appState from dev/demo clients or PUBLIC guest
    const appState = (req.body?.appState || {}) as Record<string, unknown>;
    if (appState && appState.role) {
      req.authUser = {
        userId: String(appState.userId || appState.ownerId || 'session-user'),
        role: String(appState.role).toUpperCase(),
        organizationId: String(appState.activeOrgId || appState.organizationId || 'default-org'),
        name: typeof appState.displayName === 'string' ? appState.displayName : undefined,
        rawToken,
      };
      next();
      return;
    }

    req.authUser = {
      userId: 'guest',
      role: 'PUBLIC',
      rawToken: '',
    };
    next();
  };
}
