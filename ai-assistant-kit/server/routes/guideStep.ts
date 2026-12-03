import { GoogleGenAI } from '@google/genai';
import { Router, type Request, type Response } from 'express';
import {
  buildDeterministicGuideStep,
  detectAmbiguousGuidePaths,
  estimateRequiredGuideSteps,
  GUIDE_SYSTEM_PROMPT,
  GuideStepRequestSchema,
  MAX_GUIDE_STEPS,
  OPENROUTER_FREE_GUIDE_MODELS,
  OPENROUTER_GUIDE_MODELS,
  resolveGuideTroubleshootingStep,
  sanitizeGuideStepDecision,
  type AvailableRouteHint,
  type GuideRouteMetaHint,
  type GuideStepResponse,
  type GuideTroubleshootingContext,
  type PageMapElement,
} from '../../core/index.ts';
import { getRegisteredKitAdapter } from '../auth.ts';
import { logger, type ServerConfig } from '../config.ts';
import { checkAndConsume } from '../../core/credits/checkAndConsume.ts';
import type { OrgCreditStore } from '../../core/credits/creditStore.ts';
import { extractAccessScope } from '../../core/security/scope.ts';
import { isPublicAuthContext, isPublicGuideGoalAllowed } from '../../core/security/publicGuard.ts';

export interface GuideStepRouteDeps {
  cfg: Pick<ServerConfig, 'openRouterApiKey' | 'llmTimeoutMs' | 'jwtSecret'> &
    Partial<Pick<ServerConfig, 'geminiApiKey' | 'groqApiKey'>>;
  creditStore?: OrgCreditStore;
  fetchImpl?: typeof fetch;
}

export interface OpenRouterGuidePayload {
  models: string[];
  route: 'fallback';
  response_format: { type: 'json_object' };
  temperature: number;
  max_tokens: number;
  messages: Array<{ role: 'system' | 'user'; content: string }>;
}

export function parseGuideJsonResponse(rawText: string): Record<string, unknown> | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const withoutFence = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    const parsed = JSON.parse(withoutFence);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    const firstBrace = withoutFence.indexOf('{');
    const lastBrace = withoutFence.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        const sliced = JSON.parse(withoutFence.slice(firstBrace, lastBrace + 1));
        return sliced && typeof sliced === 'object' && !Array.isArray(sliced)
          ? (sliced as Record<string, unknown>)
          : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function normalizeRouteForMatch(route?: string): string {
  const clean = (route || '').split('?')[0].split('#')[0].trim().replace(/\/+$/, '');
  return clean || '/';
}

function routeMatchesCurrent(pattern: string | undefined, currentRoute: string): boolean {
  if (!pattern) return false;
  const pNorm = normalizeRouteForMatch(pattern);
  const cNorm = normalizeRouteForMatch(currentRoute);
  if (pNorm === cNorm) return true;
  if (pNorm !== '/' && cNorm.startsWith(`${pNorm}/`)) return true;
  if (pNorm.includes(':')) {
    const escaped = pNorm
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replace(/:[^/]+/g, '[^/]+');
    return new RegExp(`^${escaped}$`, 'i').test(cNorm);
  }
  return false;
}

function isRejectedGuideTarget(
  targetEl: PageMapElement | undefined,
  goal: string,
  currentRoute: string,
  wantsDemo: boolean
): boolean {
  if (!targetEl) return false;
  const targetHay = `${targetEl.id} ${targetEl.label}`.trim();

  if (!wantsDemo && /\bdemo\b|try-demo|sample-account|quick-demo/i.test(targetHay)) {
    return true;
  }

  // Always block breadcrumbs and sidebar collapse toggles
  if (/\bbreadcrumbs?\b|(collapse|expand|toggle)[-_ ]sidebar/i.test(targetHay)) {
    return true;
  }

  // Block global header search unless the user is purely asking to search/find/filter (and not export/download/etc.)
  const lowerGoal = goal.toLowerCase();
  const wantsPureSearch =
    /\b(search|find|lookup|look up|filter)\b/i.test(lowerGoal) &&
    !/\b(download|export|pdf|excel|xlsx|csv|print|report|statement|receipt|import|create|add|edit|delete|pay)\b/i.test(
      lowerGoal
    );
  const isHeaderSearch =
    (targetEl.region === 'header' || /^global[-_]?search|header[-_]?search/i.test(targetEl.id)) &&
    /\b(search|find|lookup|submit)\b/i.test(targetHay);
  if (isHeaderSearch && !wantsPureSearch) {
    return true;
  }

  // Block sidebar/nav link that points to the page the user is already viewing
  const lastSeg = normalizeRouteForMatch(currentRoute)
    .split('/')
    .filter(Boolean)
    .pop()
    ?.toLowerCase()
    .replace(/[-_]+/g, ' ');
  if (
    lastSeg &&
    lastSeg.length >= 3 &&
    (targetEl.region === 'nav' || (targetEl.tag === 'a' && targetEl.region !== 'main' && targetEl.region !== 'dialog'))
  ) {
    const normLabel = targetEl.label.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
    const normId = targetEl.id.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (
      normLabel === lastSeg ||
      normLabel.startsWith(`${lastSeg} `) ||
      normId === lastSeg ||
      normId === `nav ${lastSeg}` ||
      normId.endsWith(` ${lastSeg}`)
    ) {
      return true;
    }
  }

  return false;
}

function extractCurrentPageGuideHint(
  adapter: ReturnType<typeof getRegisteredKitAdapter>,
  currentRoute: string,
  goal: string
): string | undefined {
  if (!adapter) return undefined;
  const parts: string[] = [];

  const matchedPage = (adapter.pages || []).find(
    (p) =>
      routeMatchesCurrent(p.route, currentRoute) ||
      p.routePatterns?.some((pat) => routeMatchesCurrent(pat, currentRoute))
  );
  if (matchedPage) {
    const how = matchedPage.howToUse?.slice(0, 2).join(' -> ');
    const acts = matchedPage.actions
      ?.slice(0, 4)
      .map((a) => a.label)
      .filter(Boolean)
      .join(', ');
    const pageSummary = [
      matchedPage.pageName,
      matchedPage.description,
      matchedPage.whereLocated ? `Location: ${matchedPage.whereLocated}` : '',
      how ? `Steps: ${how}` : '',
      acts ? `Actions: ${acts}` : '',
    ]
      .filter(Boolean)
      .join('. ');
    if (pageSummary) parts.push(pageSummary);
  }

  const goalTerms = goal
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length >= 3);
  const matchedFeatures = (adapter.featureMap || []).filter((f) => {
    if (routeMatchesCurrent(f.route, currentRoute)) return true;
    const hay = `${f.title} ${f.what}`.toLowerCase();
    return goalTerms.some((t) => hay.includes(t));
  });
  if (matchedFeatures.length > 0) {
    const topFeat = matchedFeatures[0];
    const featText = `${topFeat.title} (${topFeat.where}): ${topFeat.howToUse?.slice(0, 2).join(' -> ') || topFeat.what}`;
    parts.push(featText);
  }

  const matchedFlow = (adapter.guideFlows || []).find((flow) => {
    const onRoute = flow.steps?.some((s) => routeMatchesCurrent(s.route, currentRoute));
    if (!onRoute) return false;
    const flowHay = `${flow.title} ${(flow.triggerPhrases || []).join(' ')}`.toLowerCase();
    return goalTerms.some((t) => flowHay.includes(t));
  });
  if (matchedFlow) {
    const routeSteps = matchedFlow.steps
      .filter((s) => routeMatchesCurrent(s.route, currentRoute))
      .slice(0, 2)
      .map((s) => s.instructionEn)
      .join(' -> ');
    if (routeSteps) parts.push(`Flow ${matchedFlow.title}: ${routeSteps}`);
  }

  if (parts.length === 0) return undefined;
  return parts.join(' | ').slice(0, 320);
}

function buildCompactGuideUserJson(params: {
  goal: string;
  previousStepSummary: string;
  currentRoute: string;
  stepNumber: number;
  pageMap: PageMapElement[];
  confirmedPath?: boolean;
  preferredTargetId?: string;
  preferredRoute?: string;
  availableRoutes?: AvailableRouteHint[];
  appContext?: string;
  pageGuideHint?: string;
}): string {
  const compactElements = params.pageMap.slice(0, 60).map((el) => ({
    id: el.id,
    tag: el.tag,
    type: el.type,
    label: el.label,
    hasValue: el.hasValue,
    ...(el.region ? { region: el.region } : {}),
    ...(el.sensitive ? { sensitive: true } : {}),
  }));

  const compactPrev =
    params.previousStepSummary.length > 380
      ? params.previousStepSummary.slice(-380)
      : params.previousStepSummary;

  const userPayload: Record<string, unknown> = {
    goal: params.goal,
    route: params.currentRoute,
    step: params.stepNumber,
    prev: compactPrev,
    pageMap: compactElements,
  };

  if (typeof params.confirmedPath === 'boolean') {
    userPayload.confirmedPath = params.confirmedPath;
  }
  if (params.preferredTargetId) {
    userPayload.preferredTargetId = params.preferredTargetId;
  }
  if (params.preferredRoute) {
    userPayload.preferredRoute = params.preferredRoute;
  }
  if (params.availableRoutes && params.availableRoutes.length > 0) {
    userPayload.routes = params.availableRoutes.slice(0, 25);
  }
  if (params.pageGuideHint) {
    userPayload.pageHint = params.pageGuideHint.slice(0, 320);
  }
  if (params.appContext) {
    userPayload.ctx = params.appContext.slice(0, 240);
  }

  return JSON.stringify(userPayload);
}

/**
 * Builds the token-minimized OpenRouter chat completions payload.
 * Sends ONLY compact pageMap JSON, goal, route, stepNumber, previousStepSummary,
 * and (on unconfirmed step 1) compact route/app hints for dynamic disambiguation.
 */
export function buildOpenRouterGuidePayload(params: {
  goal: string;
  previousStepSummary: string;
  currentRoute: string;
  stepNumber: number;
  pageMap: PageMapElement[];
  confirmedPath?: boolean;
  preferredTargetId?: string;
  preferredRoute?: string;
  availableRoutes?: AvailableRouteHint[];
  appContext?: string;
  pageGuideHint?: string;
}): OpenRouterGuidePayload {
  return {
    models: [...OPENROUTER_GUIDE_MODELS],
    route: 'fallback',
    response_format: { type: 'json_object' },
    temperature: 0.1,
    max_tokens: params.stepNumber === 1 && !params.confirmedPath ? 360 : 180,
    messages: [
      { role: 'system', content: GUIDE_SYSTEM_PROMPT },
      {
        role: 'user',
        content: buildCompactGuideUserJson(params),
      },
    ],
  };
}

export async function resolveGuideStepDecision(params: {
  goal: string;
  previousStepSummary: string;
  currentRoute: string;
  stepNumber: number;
  pageMap: PageMapElement[];
  confirmedPath?: boolean;
  preferredTargetId?: string;
  preferredRoute?: string;
  availableRoutes?: AvailableRouteHint[];
  appContext?: string;
  pageErrors?: string[];
  userReply?: string;
  troubleshootingContext?: GuideTroubleshootingContext;
  userRole?: string;
  routeMetadata?: GuideRouteMetaHint[];
  pageGuideHint?: string;
  openRouterApiKey?: string;
  geminiApiKey?: string;
  groqApiKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<GuideStepResponse> {
  const {
    goal: rawGoal,
    previousStepSummary: rawPreviousStepSummary,
    currentRoute,
    stepNumber: rawStepNumber,
    pageMap,
    confirmedPath: rawConfirmedPath = false,
    preferredTargetId,
    preferredRoute,
    availableRoutes = [],
    appContext,
    pageErrors = [],
    userReply,
    troubleshootingContext,
    userRole,
    routeMetadata = [],
    pageGuideHint,
    openRouterApiKey = '',
    geminiApiKey = '',
    groqApiKey = '',
    timeoutMs = 12000,
    fetchImpl = fetch,
  } = params;

  // Dynamic error recovery & follow-up guide handling
  const troubleshootingDecision = resolveGuideTroubleshootingStep({
    goal: rawGoal,
    currentRoute,
    pageErrors,
    userReply,
    troubleshootingContext,
  });
  if (troubleshootingDecision) {
    return {
      ...troubleshootingDecision,
      totalSteps: Math.max(1, Math.min(MAX_GUIDE_STEPS, rawStepNumber)),
      provider: 'guide-troubleshooting',
    };
  }

  // If user answered the follow-up prompt ("Do you want any other guide?") with a new topic,
  // restart step planning seamlessly for that new goal.
  const switchingToNewGuide =
    troubleshootingContext?.stage === 'follow_up_guide' && Boolean(userReply?.trim());
  const goal = switchingToNewGuide ? userReply!.trim() : rawGoal;
  const previousStepSummary = switchingToNewGuide ? '' : rawPreviousStepSummary;
  const stepNumber = switchingToNewGuide ? 1 : rawStepNumber;
  const confirmedPath = switchingToNewGuide ? false : rawConfirmedPath;

  // Hard 10-step limit enforced before any LLM call
  if (stepNumber > MAX_GUIDE_STEPS) {
    return {
      ...sanitizeGuideStepDecision({ action: 'complete' }, pageMap, stepNumber),
      totalSteps: MAX_GUIDE_STEPS,
    };
  }

  const allowClarify = stepNumber === 1 && !confirmedPath;
  const localClarify = allowClarify
    ? detectAmbiguousGuidePaths({
        goal,
        pageMap,
        currentRoute,
        availableRoutes,
        appContext,
        confirmedPath,
        stepNumber,
        userRole,
        routeMetadata,
      })
    : null;

  const lowerGoal = goal.toLowerCase();
  const coreGoalForScope = lowerGoal.replace(/\b(?:using|via)\s+"[^"]*"/gi, ' ').trim();
  const wantsDemo = /\b(demo|domo|sample|preview|trial)\b/i.test(lowerGoal);
  const wantsLogout = /\b(log\s*out|logout|sign\s*out|signout)\b/i.test(lowerGoal);
  const isAuthRoute =
    /^\/(?:login|signin|auth)(?:\/|$)|\/(?:login|signin)$/i.test(currentRoute);
  const hasPostLoginTask =
    /\b(add|create|enroll|invite|import|upload|export|download|delete|remove|edit|update|void|pay|payment|fee|deposit|bulk|batch|report|statement|password|reset|profile|notification|notice|ledger|institution|audit|receipt|settings)\b/i.test(
      coreGoalForScope
    );
  const isLoginOnlyGoal =
    /\b(log\s*in|sign\s*in|login|signin)\b/i.test(coreGoalForScope) && !hasPostLoginTask;
  const isDemoOnlyGoal = wantsDemo && !hasPostLoginTask;

  // Hard stop once login-only or demo-only goal has reached a non-auth overview route
  if (
    (isLoginOnlyGoal || isDemoOnlyGoal) &&
    !isAuthRoute &&
    (stepNumber >= 2 ||
      /login|sign\s*in|signin|demo|domo|clicked/i.test(previousStepSummary))
  ) {
    return {
      ...sanitizeGuideStepDecision(
        {
          action: 'complete',
          tip: isDemoOnlyGoal
            ? 'Demo mode opened and ready.'
            : 'Signed in and on the overview page.',
        },
        pageMap,
        stepNumber
      ),
      totalSteps: stepNumber,
      provider: 'goal-guard',
    };
  }

  // Use deterministic local clarification directly for demo/logout sibling clusters so typos like "domo model" never elicit "I can't find..."
  if (allowClarify && localClarify && (wantsDemo || wantsLogout)) {
    return {
      ...localClarify,
      provider: 'deterministic-dom-clarify',
    };
  }

  // Fast-path: When user clicked a route clarification option (e.g. Statements -> /statements),
  // navigate directly in <1ms before scanning destination workspace controls.
  if (
    stepNumber === 1 &&
    confirmedPath &&
    preferredRoute &&
    preferredRoute.trim() &&
    normalizeRouteForMatch(preferredRoute) !== normalizeRouteForMatch(currentRoute)
  ) {
    return {
      ...buildDeterministicGuideStep({
        goal,
        previousStepSummary,
        pageMap,
        stepNumber,
        currentRoute,
        confirmedPath,
        preferredTargetId,
        preferredRoute: preferredRoute.trim(),
        availableRoutes,
      }),
      action: 'navigate',
      route: preferredRoute.trim(),
      provider: 'confirmed-route',
    };
  }

  // When user clicked a clarification option with an explicit preferredTargetId, execute that exact control directly
  if (
    stepNumber === 1 &&
    confirmedPath &&
    preferredTargetId &&
    pageMap.some((el) => el.id === preferredTargetId)
  ) {
    return {
      ...buildDeterministicGuideStep({
        goal,
        previousStepSummary,
        pageMap,
        stepNumber,
        currentRoute,
        confirmedPath,
        preferredTargetId,
        preferredRoute,
        availableRoutes,
      }),
      provider: 'confirmed-target',
    };
  }

  // Fast-path mid-guide & post-clarification <main>/<dialog> actions (<1ms) so users never stall on "Finding next step..."
  if (stepNumber >= 2 || confirmedPath) {
    const fastCandidate = buildDeterministicGuideStep({
      goal,
      previousStepSummary,
      pageMap,
      stepNumber,
      currentRoute,
      confirmedPath,
      preferredTargetId,
      preferredRoute,
      availableRoutes,
    });
    const targetEl = fastCandidate.targetId
      ? pageMap.find((el) => el.id === fastCandidate.targetId)
      : undefined;
    const isAllowedWorkspaceTarget =
      Boolean(targetEl) &&
      targetEl!.region !== 'header' &&
      targetEl!.region !== 'nav' &&
      !isRejectedGuideTarget(targetEl, goal, currentRoute, wantsDemo);
    const isInputStep =
      fastCandidate.action === 'point_and_wait' &&
      isAllowedWorkspaceTarget &&
      ['input', 'select', 'textarea'].includes(targetEl!.tag);
    const isActionStep =
      fastCandidate.action === 'point_and_wait' &&
      isAllowedWorkspaceTarget &&
      (targetEl!.region === 'dialog' ||
        /(submit|save|create|confirm|pay|post|import|export|download|csv|excel|xlsx|pdf|print|generate|receipt|statement|filter|apply|continue|next|done|view)/i.test(
          `${targetEl!.id} ${targetEl!.label}`
        ));

    if ((fastCandidate.action === 'complete' && stepNumber >= 2) || isInputStep || isActionStep) {
      return {
        ...fastCandidate,
        provider: 'deterministic-fast-path',
      };
    }
  }

  const finalizeParsedDecision = (
    parsed: Record<string, unknown>,
    providerName: string
  ): GuideStepResponse => {
    const safe = sanitizeGuideStepDecision(parsed, pageMap, stepNumber, {
      allowClarify,
      availableRoutes,
      currentRoute,
    });

    // Block LLM from picking demo controls (unasked), breadcrumbs, global header search on non-search goals,
    // or sidebar nav links that point to the page the user is already viewing
    const targetEl = safe.targetId
      ? pageMap.find((el) => el.id === safe.targetId)
      : undefined;
    const isCircularNav =
      safe.action === 'navigate' &&
      normalizeRouteForMatch(safe.route) === normalizeRouteForMatch(currentRoute);

    if (isCircularNav || isRejectedGuideTarget(targetEl, goal, currentRoute, wantsDemo)) {
      return {
        ...buildDeterministicGuideStep({
          goal,
          previousStepSummary,
          pageMap,
          stepNumber,
          currentRoute,
          confirmedPath,
          preferredTargetId,
          preferredRoute,
          availableRoutes,
        }),
        provider: `${providerName}:filtered`,
      };
    }

    // Enforce crisp localClarify when a clear sibling cluster exists and LLM either guessed one or got confused by typos
    if (
      allowClarify &&
      localClarify &&
      (safe.action !== 'clarify' ||
        /can'?t find|cannot find|not found/i.test(safe.question || '') ||
        !safe.options?.some((o) => Boolean(o.targetId || o.route)))
    ) {
      return {
        ...localClarify,
        provider: providerName,
      };
    }

    const totalSteps = estimateRequiredGuideSteps({
      goal,
      currentRoute,
      stepNumber,
      pageMap,
      decision: safe,
      previousStepSummary,
      llmTotalSteps: safe.totalSteps,
    });

    return {
      ...safe,
      totalSteps,
      provider: providerName,
    };
  };

  const sharedDeadlineMs = Date.now() + Math.min(Math.max(timeoutMs, 2500), 5500);
  const remainingBudgetMs = () => sharedDeadlineMs - Date.now();

  // 1. Primary OpenRouter call (with automatic :free downgrade on $0 free-tier 402 responses)
  if (openRouterApiKey && remainingBudgetMs() > 700) {
    const stepBudget = Math.max(700, Math.min(2800, remainingBudgetMs()));
    const basePayload = buildOpenRouterGuidePayload({
      goal,
      previousStepSummary,
      currentRoute,
      stepNumber,
      pageMap,
      confirmedPath,
      preferredTargetId,
      preferredRoute,
      availableRoutes,
      appContext,
      pageGuideHint,
    });

    const tryOpenRouterModels = async (modelsList: string[], budgetMs: number): Promise<GuideStepResponse | null> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error('GUIDE_OPENROUTER_TIMEOUT')), budgetMs);
      try {
        const res = await fetchImpl('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${openRouterApiKey}`,
            'X-Title': 'Interactive Guide Co-Browser',
          },
          body: JSON.stringify({ ...basePayload, models: modelsList }),
          signal: controller.signal,
        });

        if (res.status === 402) {
          return { action: 'complete', tip: '__RETRY_FREE__' } as GuideStepResponse;
        }
        if (res.ok) {
          const data = (await res.json()) as {
            model?: string;
            choices?: Array<{ message?: { content?: string } }>;
          };
          const content = data?.choices?.[0]?.message?.content;
          if (typeof content === 'string') {
            const parsed = parseGuideJsonResponse(content);
            if (parsed) {
              return finalizeParsedDecision(parsed, data.model || 'openrouter');
            }
          }
        }
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
      return null;
    };

    const primaryRes = await tryOpenRouterModels(basePayload.models, stepBudget);
    if (primaryRes?.tip === '__RETRY_FREE__' && remainingBudgetMs() > 700) {
      const freeRes = await tryOpenRouterModels(
        [...OPENROUTER_FREE_GUIDE_MODELS],
        Math.max(700, Math.min(2400, remainingBudgetMs()))
      );
      if (freeRes && freeRes.tip !== '__RETRY_FREE__') return freeRes;
    } else if (primaryRes && primaryRes.tip !== '__RETRY_FREE__') {
      return primaryRes;
    }
  }

  // 2. Direct Gemini fallback via @google/genai when GEMINI_API_KEY is configured
  if (geminiApiKey && remainingBudgetMs() > 700) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const ai = new GoogleGenAI({
        apiKey: geminiApiKey,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          },
        },
      });
      const geminiUserJson = buildCompactGuideUserJson({
        goal,
        previousStepSummary,
        currentRoute,
        stepNumber,
        pageMap,
        confirmedPath,
        preferredTargetId,
        preferredRoute,
        availableRoutes,
        appContext,
        pageGuideHint,
      });

      const budgetMs = Math.max(700, Math.min(2500, remainingBudgetMs()));
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Gemini guide-step timeout')), budgetMs);
      });

      const geminiModel = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
      const response = await Promise.race([
        ai.models.generateContent({
          model: geminiModel,
          contents: [
            {
              role: 'user',
              parts: [{ text: geminiUserJson }],
            },
          ],
          config: {
            systemInstruction: GUIDE_SYSTEM_PROMPT,
            responseMimeType: 'application/json',
          },
        }),
        timeoutPromise,
      ]);

      const rawText = response.text || '';
      const parsed = parseGuideJsonResponse(rawText);
      if (parsed) {
        return finalizeParsedDecision(parsed, `gemini:${geminiModel}`);
      }
      logger.warn({ rawLen: rawText.length }, 'Gemini guide-step returned non-JSON or empty output');
    } catch (err) {
      logger.warn({ err }, 'Gemini guide-step fallback failed');
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // 3. Direct Groq fallback when GROQ_API_KEY is configured
  if (groqApiKey && remainingBudgetMs() > 600) {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error('GUIDE_GROQ_TIMEOUT')),
      Math.max(600, Math.min(2200, remainingBudgetMs()))
    );
    try {
      const groqUserJson = buildCompactGuideUserJson({
        goal,
        previousStepSummary,
        currentRoute,
        stepNumber,
        pageMap,
        confirmedPath,
        preferredTargetId,
        preferredRoute,
        availableRoutes,
        appContext,
        pageGuideHint,
      });

      const res = await fetchImpl('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${groqApiKey}`,
        },
        body: JSON.stringify({
          model: 'llama-3.3-70b-versatile',
          response_format: { type: 'json_object' },
          temperature: 0.1,
          max_tokens: allowClarify ? 360 : 180,
          messages: [
            { role: 'system', content: GUIDE_SYSTEM_PROMPT },
            { role: 'user', content: groqUserJson },
          ],
        }),
        signal: controller.signal,
      });

      if (res.ok) {
        const data = (await res.json()) as {
          model?: string;
          choices?: Array<{ message?: { content?: string } }>;
        };
        const content = data?.choices?.[0]?.message?.content;
        if (typeof content === 'string') {
          const parsed = parseGuideJsonResponse(content);
          if (parsed) {
            return finalizeParsedDecision(parsed, `groq:${data.model || 'llama-3.3-70b-versatile'}`);
          }
        }
      }
    } catch {
      // Fall through cleanly to deterministic local DOM planner
    } finally {
      clearTimeout(timer);
    }
  }

  if (localClarify) {
    return {
      ...localClarify,
      provider: 'deterministic-dom-fallback',
    };
  }

  const deterministic = buildDeterministicGuideStep({
    goal,
    previousStepSummary,
    pageMap,
    stepNumber,
    currentRoute,
    confirmedPath,
    preferredTargetId,
    preferredRoute,
    availableRoutes,
  });

  return {
    ...deterministic,
    provider: 'deterministic-dom-fallback',
  };
}

export function createGuideStepRouter({ cfg, creditStore, fetchImpl }: GuideStepRouteDeps): Router {
  const router = Router();

  router.post('/', async (req: Request, res: Response) => {
    const parsed = GuideStepRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Invalid guide-step request payload',
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
      return;
    }

    const scope = await extractAccessScope(req, cfg as ServerConfig, {
      defaultUnauthenticatedRole: 'PUBLIC',
    });

    if (isPublicAuthContext(scope, parsed.data.currentRoute)) {
      if (!isPublicGuideGoalAllowed(parsed.data.goal, parsed.data.userReply)) {
        res.json({
          action: 'complete',
          totalSteps: parsed.data.stepNumber,
          tip: 'On the sign-in screen I can guide you to log in, reset your password, or create an organization. Please sign in first for other tasks.',
          provider: 'public-auth-guard',
        });
        return;
      }
    }

    let consumedOrgId: string | null = null;
    let consumptionId: string | undefined;
    if (creditStore && scope.role !== 'PUBLIC') {
      const orgId =
        'organizationId' in scope && scope.organizationId ? scope.organizationId : 'demo';
      const gate = await checkAndConsume(creditStore, orgId, scope.userId, scope.role, 'guide');
      if (!gate.allowed) {
        res.status(gate.errorCode === 'UPGRADE_REQUIRED' ? 403 : 402).json({
          error: gate.message,
          errorCode: gate.errorCode,
          plan: gate.plan,
          creditsRemaining: gate.creditsRemaining,
          creditsMonthlyAllowance: gate.creditsMonthlyAllowance,
          resetDate: gate.resetDate,
        });
        return;
      }
      consumedOrgId = orgId;
      consumptionId = gate.consumptionId;
    }

    const {
      goal,
      previousStepSummary,
      currentRoute,
      stepNumber,
      pageMap,
      confirmedPath,
      preferredTargetId,
      preferredRoute,
      availableRoutes,
      appContext,
      pageErrors,
      userReply,
      troubleshootingContext,
    } = parsed.data;

    try {
      const reqAppId = typeof req.headers['x-app-id'] === 'string' ? req.headers['x-app-id'] : undefined;
      const adapter = getRegisteredKitAdapter(reqAppId);
      const routeMetadata: GuideRouteMetaHint[] = (adapter?.pages || []).map((p) => ({
        route: p.route,
        roles: p.roles,
        category: p.category,
        description: p.description || p.pageName,
      }));
      const pageGuideHint = extractCurrentPageGuideHint(adapter, currentRoute, goal);

      const decision = await resolveGuideStepDecision({
        goal,
        previousStepSummary,
        currentRoute,
        stepNumber,
        pageMap,
        confirmedPath,
        preferredTargetId,
        preferredRoute,
        availableRoutes,
        appContext,
        pageErrors,
        userReply,
        troubleshootingContext,
        userRole: String(scope.canonicalRole || scope.role || 'PUBLIC'),
        routeMetadata,
        pageGuideHint,
        openRouterApiKey: cfg.openRouterApiKey,
        geminiApiKey: cfg.geminiApiKey,
        groqApiKey: cfg.groqApiKey,
        timeoutMs: cfg.llmTimeoutMs,
        fetchImpl,
      });

      res.json(decision);
    } catch (err) {
      if (creditStore && consumedOrgId && consumptionId) {
        await creditStore.refundConsumption(
          consumedOrgId,
          consumptionId,
          err instanceof Error ? err.message : 'Guide step failed'
        );
      }
      res.status(500).json({ error: 'Guide step failed.' });
    }
  });

  return router;
}
