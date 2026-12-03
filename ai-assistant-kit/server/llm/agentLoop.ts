import crypto from 'node:crypto';
import {
  buildRoleScopedPageCatalog,
  DEFAULT_AGENT_MAX_STEPS,
  DEFAULT_MAX_HISTORY_TOKENS,
  parseNavigationIntent,
  type AppProfile,
  type AssistantSseEvent,
  type ChatAttachment,
  type ChatMessage,
  type PageNavigationResolution,
  type PersonalizationSettings,
  type RetrievedChunk,
  type RightClickContext,
  type SourceCitation,
} from '../../core/index.ts';
import { createConfirmationToken, type ActionLogStore } from '../../core/security/confirmation.ts';
import { getUserRecentActivity } from '../../core/engine/datasetState.ts';
import { detectLanguage, wrapUntrustedData } from '../../core/security/sanitize.ts';
import type { ResponseCache } from '../../core/security/limits.ts';
import type { AccessScope } from '../../core/security/scope.ts';
import {
  buildPublicGuardRefusalMessage,
  buildOfflinePublicReply,
  classifyPublicAuthQuery,
  isPublicAuthContext,
  type PublicGuardPolicy,
} from '../../core/security/publicGuard.ts';
import { compressScreenshotDataUrl, type LlmChatMessage, type LlmGateway } from '../../core/providers/client.ts';
import { estimateTokens } from '../../core/providers/rag/chunker.ts';
import { retrieveForQuery } from '../../core/providers/rag/retriever.ts';
import type { Embedder } from '../../core/providers/rag/embedder.ts';
import type { VectorStore } from '../../core/providers/rag/store.ts';
import type { AssistantRepository } from '../../core/history/historyStore.ts';
import type { OrgCreditStore } from '../../core/credits/creditStore.ts';
import { getRegisteredKitAdapter } from '../auth.ts';
import type { ServerConfig } from '../config.ts';
import { resolveAppNavigationForUser, type ToolRegistry } from '../tools/registry.ts';
import { buildContextualFollowUpChips } from '../chips/suggestionChips.ts';
import { resolveDeterministicDatabaseQuery } from '../db/deterministicQueryResolver.ts';
import { ensureAdapterKnowledgeIngested } from '../rag/ensureIngested.ts';

function trimHistory(messages: ChatMessage[], maxTokens = DEFAULT_MAX_HISTORY_TOKENS): ChatMessage[] {
  const kept: ChatMessage[] = [];
  let total = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    const tok = estimateTokens(msg.content);
    if (kept.length > 0 && total + tok > maxTokens) break;
    kept.unshift(msg);
    total += tok;
  }
  return kept;
}

function buildAdapterSystemPrompt(params: {
  profile: AppProfile;
  language: 'en' | 'ml';
  chunks: RetrievedChunk[];
  scope?: AccessScope;
  context?: RightClickContext;
  contexts?: RightClickContext[];
  personalization?: PersonalizationSettings;
  appState?: Record<string, unknown>;
}): string {
  const { profile, language, chunks, scope, context, contexts, personalization, appState } = params;
  const adapter = getRegisteredKitAdapter(profile.appId);
  const appName = adapter?.app?.name || profile.displayName || 'this application';
  const roleLabel = scope?.role || 'PUBLIC';
  const roleUpper = roleLabel.toUpperCase();
  const roleDef = adapter?.roles?.find((r) => r.id.toUpperCase() === roleUpper);
  const scopeDesc = roleDef?.scopeDescription || `Authorized records for role ${roleLabel}`;

  // Build dynamic app capability & database entity map scoped strictly to the verified user's role
  let appCatalogBlock = '';
  if (adapter && roleUpper !== 'PUBLIC') {
    const visibleEntities = (adapter.entities || []).filter((e) => {
      const vis =
        e.visibilityRules?.[roleLabel] ??
        e.visibilityRules?.[roleUpper] ??
        e.visibilityRules?.[roleLabel.toLowerCase()];
      return vis && vis !== 'none';
    });
    const entityLines = visibleEntities.map(
      (e) =>
        `- entity="${e.name}" (${e.label}): searchable=[${e.searchableFields.join(', ')}], fields=[${e.displayFields.map((f) => f.key).join(', ')}]`
    );
    const pageLines = (adapter.pages || []).map(
      (p) => `- ${p.route} (${p.pageName})${p.description ? `: ${p.description}` : ''}`
    );
    const guideLines = (adapter.guideFlows || [])
      .filter((g) => !g.roles?.length || g.roles.some((r) => r.toUpperCase() === roleUpper || r === '*'))
      .map((g) => `- guideId="${g.id}": ${g.title}`);
    const toolLines = (adapter.tools || [])
      .filter((t) => !t.roles?.length || t.roles.some((r) => r.toUpperCase() === roleUpper || r === '*'))
      .map((t) => `- ${t.name} (${t.risk}): ${t.description}`);
    const importLines = (adapter.importTemplates || []).map(
      (t) => `- ${t.templateId || t.id}: ${t.name || t.label}`
    );

    const sections: string[] = [];
    if (entityLines.length > 0) sections.push(`Permitted Database Entities (use query_entities / lookup_entity / export_data):\n${entityLines.join('\n')}`);
    if (pageLines.length > 0) sections.push(`App Pages & Features:\n${pageLines.join('\n')}`);
    if (guideLines.length > 0) sections.push(`Available 3D Guide Walkthroughs (use start_guide):\n${guideLines.join('\n')}`);
    if (toolLines.length > 0) sections.push(`Permitted App Action Tools:\n${toolLines.join('\n')}`);
    if (importLines.length > 0) sections.push(`Supported Spreadsheet Import Templates:\n${importLines.join('\n')}`);
    appCatalogBlock = sections.join('\n\n');
  }

  const mergedContexts = contexts && contexts.length > 0 ? contexts : context ? [context] : [];
  const contextBlock =
    mergedContexts.length > 0
      ? wrapUntrustedData('ui_context', JSON.stringify(mergedContexts))
      : '';

  const docsBlock =
    chunks.length > 0
      ? chunks
          .map((c, idx) => wrapUntrustedData(`doc_${idx + 1}_${c.source}`, `${c.heading}\n${c.content}`))
          .join('\n')
      : '';

  const langInstr =
    language === 'ml'
      ? 'Respond in clear natural Malayalam (or bilingual technical labels when helpful).'
      : 'Respond in clear, concise English.';

  return [
    `You are the AI Assistant embedded inside **${appName}**.`,
    adapter?.app?.shortDescription ? `App summary: ${adapter.app.shortDescription}` : '',
    `Scope rules: ${adapter?.scopeGuard?.appTopicDescription || profile.systemPrompt}`,
    `Off-topic refusal policy: ${adapter?.scopeGuard?.offTopicRefusal || profile.refusalMessage}`,
    `Current verified user: id="${scope?.userId || 'guest'}", role="${roleLabel}", org="${scope?.organizationId || 'default-org'}".`,
    `Access boundary (enforced server-side): ${scopeDesc}. Never invent, guess, or leak records outside this scope.`,
    personalization?.displayName ? `Address the user as "${personalization.displayName}" when greeting.` : '',
    personalization?.customInstructions ? `User preference: ${personalization.customInstructions}` : '',
    appState ? `Active UI state: ${JSON.stringify(appState).slice(0, 600)}` : '',
    appCatalogBlock,
    langInstr,
    contextBlock,
    docsBlock,
    'Always use registered tools (navigate_to_page, query_entities, lookup_entity, export_data, start_guide, or custom tools) to navigate pages, read or modify real data rather than guessing. When the user asks to open or go to a page, call navigate_to_page so the app navigates directly or offers matching suggested pages.',
  ]
    .filter(Boolean)
    .join('\n\n');
}

export async function runChatAgent(params: {
  profile: AppProfile;
  messages: ChatMessage[];
  context?: RightClickContext;
  contexts?: RightClickContext[];
  attachments?: ChatAttachment[];
  language?: string;
  requestedLanguage?: string;
  appState?: Record<string, unknown>;
  personalization?: PersonalizationSettings;
  conversationId?: string;
  userId: string;
  authToken: string;
  scope?: AccessScope;
  cfg: ServerConfig;
  embedder: Embedder;
  vectorStore: VectorStore;
  llm: LlmGateway;
  toolRegistry: ToolRegistry;
  actionStore: ActionLogStore;
  cache: ResponseCache;
  repository: AssistantRepository;
  creditStore?: OrgCreditStore;
  signal?: AbortSignal;
  emit: (event: AssistantSseEvent) => void;
}): Promise<{
  fullText: string;
  refusal: boolean;
  modelUsed: string;
  model: string;
  provider: string;
  latencyMs: number;
  sources: SourceCitation[];
}> {
  const startedAt = Date.now();
  const {
    profile,
    messages,
    context,
    contexts,
    attachments,
    appState,
    personalization,
    conversationId,
    userId,
    authToken,
    scope,
    cfg,
    embedder,
    vectorStore,
    llm,
    toolRegistry,
    actionStore,
    creditStore,
    emit,
    signal,
  } = params;

  const lastUserMsg = [...messages].reverse().find((m) => m.role === 'user');
  const latestQuestion = lastUserMsg?.content || '';
  const reqLang = params.requestedLanguage || params.language;
  const lang = (
    reqLang === 'ml' || personalization?.preferredLanguage === 'ml'
      ? 'ml'
      : detectLanguage(latestQuestion)
  ) as 'en' | 'ml';

  const adapter = getRegisteredKitAdapter(profile.appId);
  const publicPolicy: PublicGuardPolicy = {
    appName: adapter?.app?.name || profile.displayName,
    scopeGuard: adapter?.scopeGuard,
  };

  // Public auth-screen guard
  if (isPublicAuthContext(scope, context?.routePath, appState, publicPolicy)) {
    const cls = classifyPublicAuthQuery(latestQuestion, {
      hasAttachments: Boolean(attachments && attachments.length > 0),
      hasContext: Boolean(context),
      contextText: context?.text || context?.nearbyLabel,
      policy: publicPolicy,
    });
    if (!cls.allowed || cls.category === 'blocked') {
      const refusal = buildPublicGuardRefusalMessage(lang, publicPolicy);
      const latencyMs = Date.now() - startedAt;
      emit({ type: 'token', delta: refusal });
      emit({ type: 'done', refusal: true, model: 'public-guard', latencyMs, sources: [] });
      return {
        fullText: refusal,
        refusal: true,
        modelUsed: 'public-guard',
        model: 'public-guard',
        provider: 'public-guard',
        latencyMs,
        sources: [],
      };
    }
    if (!llm.hasLiveProvider) {
      const reply = buildOfflinePublicReply(cls.category, latestQuestion, lang, publicPolicy);
      const latencyMs = Date.now() - startedAt;
      emit({ type: 'token', delta: reply });
      emit({ type: 'done', refusal: false, model: 'public-offline', latencyMs, sources: [] });
      return {
        fullText: reply,
        refusal: false,
        modelUsed: 'public-offline',
        model: 'public-offline',
        provider: 'public-offline',
        latencyMs,
        sources: [],
      };
    }
  }

  emit({ type: 'status', phase: 'retrieving', label: 'Searching app context & live database…' });

  // Serverless-safe awaited knowledge + Supabase schema indexing on cold start (hash-skipped if warm)
  await ensureAdapterKnowledgeIngested({
    appId: profile.appId,
    adapter,
    embedder,
    vectorStore,
    supabaseUrl: cfg.supabaseUrl,
    supabaseServiceRoleKey: cfg.supabaseServiceRoleKey,
  });

  const activeScope: AccessScope = scope || { role: 'PUBLIC', userId };
  const activeRoutePath =
    context?.routePath || (typeof appState?.pathname === 'string' ? appState.pathname : '/');

  // Deterministic pre-LLM page navigation fast-path: handles "go to <page>", duplicate/ambiguous pages,
  // role-restricted checks, typos via Fuse, and suggested-pages cards even offline or on Free keys.
  const domRoutesFromState = Array.isArray(appState?.availableRoutes)
    ? (appState.availableRoutes as Array<{ route: string; label: string; description?: string }>)
    : [];
  const { permittedPages: navPermittedPages, restrictedPages: navRestrictedPages } =
    buildRoleScopedPageCatalog({
      adapterPages: adapter?.pages,
      featureMap: adapter?.featureMap,
      domRoutes: domRoutesFromState,
      userRole: String(activeScope.canonicalRole || activeScope.role || 'PUBLIC'),
    });

  if (
    (!attachments || attachments.length === 0) &&
    (navPermittedPages.length > 0 || navRestrictedPages.length > 0)
  ) {
    const navIntent = parseNavigationIntent(latestQuestion, [
      ...navPermittedPages,
      ...navRestrictedPages,
    ]);
    if (navIntent) {
      const navResolution = resolveAppNavigationForUser({
        query: latestQuestion,
        appId: profile.appId,
        scope: activeScope,
        appState,
        contextRoute: activeRoutePath,
      });

      emit({
        type: 'tool_call',
        toolName: 'navigate_to_page',
        risk: 'read',
        args: { query: navIntent.targetQuery },
        status: navResolution.status === 'forbidden' ? 'failed' : 'completed',
        summary: navResolution.message,
      });

      if (navResolution.status === 'navigate' && navResolution.targetRoute) {
        emit({
          type: 'ui_action',
          actionId: `nav_${crypto.randomUUID().slice(0, 8)}`,
          action: 'navigate',
          route: navResolution.targetRoute,
          label: navResolution.targetLabel || navResolution.targetRoute,
          appCommand: {
            command: 'NAVIGATE',
            payload: { route: navResolution.targetRoute },
          },
        });
      } else if (navResolution.status === 'history_back') {
        emit({
          type: 'ui_action',
          actionId: `nav_back_${crypto.randomUUID().slice(0, 8)}`,
          action: 'go_back',
          label: 'Previous Page',
          appCommand: {
            command: 'GO_BACK',
            payload: {},
          },
        });
      }

      if (navResolution.suggestedPages.length > 0) {
        emit({
          type: 'suggested_pages',
          status: navResolution.status,
          question: navResolution.question,
          pages: navResolution.suggestedPages,
          postNavTask: navResolution.postNavTask,
        });
      }

      const replyText =
        navResolution.postNavTask && navResolution.status === 'navigate'
          ? `${navResolution.message}\n\nNext step: click **"Guide: ${navResolution.postNavTask}"** below if you want me to highlight it on this screen.`
          : navResolution.message;

      emit({ type: 'token', delta: replyText });

      const effectiveRoute = navResolution.targetRoute || activeRoutePath;
      const navChips = buildContextualFollowUpChips({
        question: latestQuestion,
        scope: activeScope,
        appId: profile.appId,
        pathname: effectiveRoute,
        retrievedChunks: [],
        recentActivity: getUserRecentActivity(profile.appId, activeScope, userId),
        lang,
      });
      if (navResolution.postNavTask) {
        navChips.unshift({
          id: 'post-nav-guide',
          label: `Guide: ${navResolution.postNavTask}`.slice(0, 48),
          prompt: `Guide me to ${navResolution.postNavTask}`,
        });
      }
      if (navChips.length > 0) {
        emit({ type: 'follow_up_chips', chips: navChips.slice(0, 3) });
      }

      const latencyMs = Date.now() - startedAt;
      emit({
        type: 'done',
        refusal: navResolution.status === 'forbidden',
        model: 'navigation-resolver',
        provider: 'fuse-navigator',
        latencyMs,
        sources: [],
      });

      return {
        fullText: replyText,
        refusal: navResolution.status === 'forbidden',
        modelUsed: 'navigation-resolver',
        model: 'navigation-resolver',
        provider: 'fuse-navigator',
        latencyMs,
        sources: [],
      };
    }
  }

  // Deterministic live DB lookup / Super Admin analytics / strict role-isolation check
  const dbResolution = await resolveDeterministicDatabaseQuery({
    question: latestQuestion,
    appId: profile.appId,
    adapter,
    scope: activeScope,
    conversationId,
    appState,
    creditStore,
    supabaseUrl: cfg.supabaseUrl,
    supabaseServiceRoleKey: cfg.supabaseServiceRoleKey,
  });

  if (dbResolution.handled && dbResolution.denied) {
    emit({ type: 'token', delta: dbResolution.answerMarkdown });
    const deniedChips = buildContextualFollowUpChips({
      question: latestQuestion,
      scope: activeScope,
      appId: profile.appId,
      pathname: context?.routePath || (typeof appState?.pathname === 'string' ? appState.pathname : '/'),
      dbResolution,
      recentActivity: getUserRecentActivity(profile.appId, activeScope, userId),
      lang,
    });
    if (deniedChips.length > 0) {
      emit({ type: 'follow_up_chips', chips: deniedChips });
    }
    const latencyMs = Date.now() - startedAt;
    emit({
      type: 'done',
      refusal: true,
      model: 'scope-enforcer',
      provider: 'scope-enforcer',
      latencyMs,
      sources: [],
    });
    return {
      fullText: dbResolution.answerMarkdown,
      refusal: true,
      modelUsed: 'scope-enforcer',
      model: 'scope-enforcer',
      provider: 'scope-enforcer',
      latencyMs,
      sources: [],
    };
  }

  const retrieval = await retrieveForQuery({
    profile,
    question: latestQuestion,
    context,
    contexts,
    scope: activeScope,
    embedder,
    store: vectorStore,
    routePath: context?.routePath || (typeof appState?.pathname === 'string' ? appState.pathname : undefined),
  }).catch(() => ({ chunks: [] as RetrievedChunk[], citations: [] as SourceCitation[] }));

  const sysPrompt = buildAdapterSystemPrompt({
    profile,
    language: lang,
    chunks: retrieval.chunks,
    scope: activeScope,
    context,
    contexts,
    personalization,
    appState,
  });

  const trimmed = trimHistory(messages);
  const llmMessages: LlmChatMessage[] = [{ role: 'system', content: sysPrompt }];
  if (dbResolution.handled && dbResolution.groundedFactsForLlm) {
    llmMessages.push({
      role: 'system',
      content: `PRE-VERIFIED LIVE DATABASE RESULTS (strictly scoped to caller's role; cite ONLY these verified facts if answering from database):\n${wrapUntrustedData('verified_db_query', dbResolution.groundedFactsForLlm)}`,
    });
  }

  for (let i = 0; i < trimmed.length; i += 1) {
    const m = trimmed[i];
    const isLast = i === trimmed.length - 1 && m.role === 'user';
    const msgAttachments = isLast && attachments && attachments.length > 0 ? attachments : m.attachments;

    if (m.role === 'user' && msgAttachments && msgAttachments.length > 0) {
      const parts: Array<
        | { type: 'text'; text: string }
        | { type: 'image_url'; image_url: { url: string } }
      > = [{ type: 'text', text: m.content || 'Please analyze the attached file(s).' }];

      for (const att of msgAttachments) {
        if (att.type === 'image' && att.dataUrl) {
          const compressed = await compressScreenshotDataUrl(att.dataUrl);
          parts.push({ type: 'image_url', image_url: { url: compressed } });
        } else if (att.extractedText || att.previewSummary) {
          parts.push({
            type: 'text',
            text: wrapUntrustedData(`attachment_${att.name}`, att.extractedText || att.previewSummary || ''),
          });
        }
      }
      llmMessages.push({ role: 'user', content: parts });
    } else {
      llmMessages.push({ role: m.role, content: m.content });
    }
  }

  const openAiTools = toolRegistry.toOpenAiTools(profile);
  let fullText = '';
  let modelUsed = cfg.modelFast;
  let providerUsed = 'openrouter';

  // Run tool-calling loop when tools exist and live LLM is configured
  if (llm.hasLiveProvider && openAiTools.length > 0) {
    for (let step = 0; step < DEFAULT_AGENT_MAX_STEPS; step += 1) {
      const completion = await llm.completeWithTools({
        model: cfg.modelStrong,
        messages: llmMessages,
        tools: openAiTools,
        retrievedChunks: retrieval.chunks,
        language: lang,
        signal,
      });
      modelUsed = completion.modelUsed || modelUsed;
      providerUsed = completion.provider || providerUsed;

      if (!completion.toolCalls || completion.toolCalls.length === 0) {
        fullText = completion.content || '';
        break;
      }

      llmMessages.push({
        role: 'assistant',
        content: completion.content || '',
        tool_calls: completion.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: tc.argumentsJson },
        })),
      });

      for (const tc of completion.toolCalls) {
        const tool = toolRegistry.getTool(profile, tc.name);
        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs = tc.argumentsJson ? JSON.parse(tc.argumentsJson) : {};
        } catch {
          parsedArgs = {};
        }

        if (!tool) {
          llmMessages.push({
            role: 'tool',
            tool_call_id: tc.id,
            name: tc.name,
            content: JSON.stringify({ error: `Tool "${tc.name}" not found.` }),
          });
          continue;
        }

        emit({
          type: 'tool_call',
          toolName: tool.name,
          risk: tool.risk,
          args: parsedArgs,
          status: 'running',
        });

        // Write tools without autoExecute require explicit human confirmation card
        if (tool.risk === 'write' && !tool.autoExecute) {
          const actionId = `act_${crypto.randomUUID().slice(0, 12)}`;
          const { token, expiresAt } = createConfirmationToken(
            { actionId, appId: profile.appId, userId, toolName: tool.name, args: parsedArgs },
            cfg.confirmationSecret
          );
          const summary = tool.summarize(parsedArgs);
          actionStore.savePendingAction(
            {
              id: actionId,
              appId: profile.appId,
              userId,
              toolName: tool.name,
              risk: tool.risk,
              status: 'pending',
              summary,
              args: parsedArgs,
              createdIds: [],
              createdAt: new Date().toISOString(),
            },
            parsedArgs
          );

          emit({
            type: 'confirmation_required',
            actionId,
            confirmationToken: token,
            toolName: tool.name,
            summary,
            details: parsedArgs,
            expiresAt,
          });
          fullText = `Please confirm the requested action: **${summary}**.`;
          break;
        }

        const execRes = await tool.execute(parsedArgs, {
          appId: profile.appId,
          profile,
          userId,
          authToken,
          cfg,
          actionStore,
          creditStore,
          appState,
          scope,
          conversationId,
        });

        emit({
          type: 'tool_call',
          toolName: tool.name,
          risk: tool.risk,
          args: parsedArgs,
          status: execRes.ok ? 'completed' : 'failed',
          summary: execRes.summary,
        });

        if (execRes.exportFile) {
          emit({ type: 'export_file', exportFile: execRes.exportFile });
        }
        if (execRes.uiAction) {
          emit({
            type: 'ui_action',
            actionId: `ui_${crypto.randomUUID().slice(0, 8)}`,
            ...execRes.uiAction,
          });
        }
        if (execRes.navigation && execRes.navigation.suggestedPages.length > 0) {
          emit({
            type: 'suggested_pages',
            status: execRes.navigation.status,
            question: execRes.navigation.question,
            pages: execRes.navigation.suggestedPages,
            postNavTask: execRes.navigation.postNavTask,
          });
        }
        if (tool.name === 'start_guide' && execRes.ok && (execRes.data as any)?.guideId) {
          emit({ type: 'start_guide', guideId: String((execRes.data as any).guideId) });
        }

        llmMessages.push({
          role: 'tool',
          tool_call_id: tc.id,
          name: tool.name,
          content: wrapUntrustedData(`tool_${tool.name}`, JSON.stringify(execRes)),
        });
      }

      if (fullText) break;
    }
  }

  if (!fullText) {
    if (
      dbResolution.handled &&
      dbResolution.answerMarkdown &&
      (!llm.hasLiveProvider || dbResolution.rowCount === 0)
    ) {
      fullText = dbResolution.answerMarkdown;
      modelUsed = 'deterministic-db-engine';
      providerUsed = 'deterministic-db';
      emit({ type: 'token', delta: fullText });
    } else {
      try {
        const streamed = await llm.streamChat({
          model: cfg.modelFast,
          messages: llmMessages,
          onDelta: (delta) => emit({ type: 'token', delta }),
          onStreamReset: () => emit({ type: 'stream_reset', reason: 'provider_failover' }),
          retrievedChunks: retrieval.chunks,
          language: lang,
          signal,
        });
        const weakOrLocal =
          streamed.provider === 'local' ||
          /could not match an exact record|don'?t have enough documentation context/i.test(streamed.fullText);
        if (weakOrLocal && dbResolution.handled && dbResolution.answerMarkdown) {
          emit({ type: 'stream_reset', reason: 'deterministic_db_fallback' });
          fullText = dbResolution.answerMarkdown;
          modelUsed = 'deterministic-db-fallback';
          providerUsed = 'deterministic-db';
          emit({ type: 'token', delta: fullText });
        } else {
          fullText = streamed.fullText;
          modelUsed = streamed.modelUsed || modelUsed;
          providerUsed = streamed.provider || providerUsed;
        }
      } catch (err) {
        if (dbResolution.handled && dbResolution.answerMarkdown) {
          fullText = dbResolution.answerMarkdown;
          modelUsed = 'deterministic-db-fallback';
          providerUsed = 'deterministic-db';
          emit({ type: 'token', delta: fullText });
        } else {
          throw err;
        }
      }
    }
  } else {
    emit({ type: 'token', delta: fullText });
  }

  const recentActivity = getUserRecentActivity(profile.appId, activeScope, userId);
  const currentPathname =
    context?.routePath || (typeof appState?.pathname === 'string' ? appState.pathname : '/');
  const chips = buildContextualFollowUpChips({
    question: latestQuestion,
    scope: activeScope,
    appId: profile.appId,
    pathname: currentPathname,
    dbResolution,
    retrievedChunks: retrieval.chunks,
    recentActivity,
    lang,
  });

  if (chips.length > 0) {
    emit({
      type: 'follow_up_chips',
      chips,
    });
  }

  const latencyMs = Date.now() - startedAt;
  emit({
    type: 'done',
    refusal: false,
    model: modelUsed,
    provider: providerUsed,
    latencyMs,
    sources: retrieval.citations || [],
  });

  return {
    fullText,
    refusal: false,
    modelUsed,
    model: modelUsed,
    provider: providerUsed,
    latencyMs,
    sources: retrieval.citations || [],
  };
}
