import type { AssistantEntityConfig, PageActionConfig, PageDefinitionConfig } from '../../core/index.ts';
import type { UserRecentActivity } from '../../core/engine/datasetState.ts';
import type { AccessScope } from '../../core/security/scope.ts';
import { getRegisteredEntityConfig, getRegisteredKitAdapter } from '../auth.ts';

export type SuggestionChipSlot = 'personal' | 'page' | 'general';

export interface SuggestionChipItem {
  id: string;
  slot: SuggestionChipSlot;
  label: string;
  prompt: string;
  icon?: string;
  priority: number;
}

export interface SuggestionChipUser {
  userId: string;
  role: string;
  scope?: AccessScope;
}

export type SuggestionChipPageInput =
  | string
  | {
      pageId?: string;
      pathname?: string;
      title?: string;
    };

export interface SuggestionChipsOptions {
  appId?: string;
  config?: AssistantEntityConfig;
  lang?: 'en' | 'ml';
  chipUsageMap?: Map<string, { shownCount: number; clickCount: number; lastClickedAt?: string }>;
  rotationSeed?: number;
  bypassCache?: boolean;
}

export interface SuggestionChipsResponse {
  pageId: string;
  pageTitle: string;
  chips: SuggestionChipItem[];
}

const CHIP_CACHE = new Map<string, { expiresAt: number; value: SuggestionChipsResponse }>();
const CACHE_TTL_MS = 15_000;

export function clearSuggestionChipsCache(userId?: string): void {
  if (!userId) {
    CHIP_CACHE.clear();
    return;
  }
  for (const key of CHIP_CACHE.keys()) {
    if (key.includes(`::${userId}::`)) {
      CHIP_CACHE.delete(key);
    }
  }
}

function clampChipWords(text: string, maxWords = 8): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const words = clean.split(' ');
  if (words.length <= maxWords) return clean;
  return `${words.slice(0, maxWords).join(' ')}…`;
}

function matchRoutePattern(pattern: string, pathname: string): boolean {
  const normPat = pattern.toLowerCase().replace(/\/+$/, '') || '/';
  const normPath = pathname.toLowerCase().replace(/\/+$/, '') || '/';
  if (normPat === normPath) return true;
  if (!normPat.includes('*')) return false;
  const escaped = normPat
    .split('*')
    .map((seg) => seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('[^/]+');
  return new RegExp(`^${escaped}$`, 'i').test(normPath);
}

function derivePageTitle(pathname: string): string {
  const clean = (pathname || '/').split('?')[0].replace(/\/+$/, '') || '/';
  if (clean === '/' || clean === 'global') return 'Overview';
  const last = clean.split('/').filter(Boolean).slice(-1)[0] || 'Overview';
  return last.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function roleMatches(allowedRoles: string[] | undefined, userRole: string): boolean {
  if (!allowedRoles || allowedRoles.length === 0) return true;
  const normUser = userRole.trim().toUpperCase();
  return allowedRoles.some((r) => {
    const up = r.trim().toUpperCase();
    return up === 'ALL' || up === '*' || up === normUser;
  });
}

export function getSuggestionChips(
  user: SuggestionChipUser,
  currentPage: SuggestionChipPageInput,
  _recentActivity?: UserRecentActivity,
  opts: SuggestionChipsOptions = {}
): SuggestionChipsResponse {
  const appId = opts.appId || 'default-app';
  const lang = opts.lang || 'en';
  const rawPath =
    typeof currentPage === 'string'
      ? currentPage
      : currentPage.pathname || currentPage.pageId || '/';
  const rawPageId =
    typeof currentPage === 'string'
      ? (currentPage.includes('/') ? '' : currentPage)
      : currentPage.pageId || '';

  const cacheKey = `${appId}::${user.userId}::${user.role}::${rawPath}::${lang}`;
  if (!opts.bypassCache) {
    const cached = CHIP_CACHE.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }
  }

  const adapter = getRegisteredKitAdapter(appId);
  const config = opts.config || getRegisteredEntityConfig(appId);
  const pages: PageDefinitionConfig[] = config?.pages || [];

  let matchedPage: PageDefinitionConfig | undefined;
  if (rawPageId) {
    matchedPage = pages.find((p) => p.pageId === rawPageId);
  }
  if (!matchedPage && rawPath) {
    matchedPage = pages.find((p) =>
      (p.routePatterns || []).some((pat) => matchRoutePattern(pat, rawPath))
    );
  }

  const pageId = matchedPage?.pageId || rawPageId || rawPath || 'global';
  const pageTitle =
    matchedPage?.title ||
    (typeof currentPage === 'object' ? currentPage.title : undefined) ||
    derivePageTitle(rawPath);

  const collected: SuggestionChipItem[] = [];
  const seenPrompts = new Set<string>();

  const pushChip = (item: {
    id: string;
    label: string;
    prompt: string;
    slot: SuggestionChipSlot;
    priority: number;
  }) => {
    if (collected.length >= 3) return;
    const norm = item.prompt.toLowerCase().trim();
    if (!norm || seenPrompts.has(norm)) return;
    seenPrompts.add(norm);
    collected.push({
      id: item.id,
      slot: item.slot,
      label: clampChipWords(item.label, 8),
      prompt: item.prompt,
      priority: item.priority,
    });
  };

  // 1. Page-specific actions from adapter/entityConfig
  const pageActions: PageActionConfig[] = matchedPage?.actions || [];
  for (const act of pageActions) {
    if (roleMatches(act.roles, user.role)) {
      const label = lang === 'ml' && act.labelMl ? act.labelMl : act.label;
      pushChip({
        id: act.id,
        label,
        prompt: act.prompt,
        slot: 'page',
        priority: act.priority ?? 50,
      });
    }
  }

  // 2. General chips from adapter/entityConfig
  for (const act of config?.generalChips || []) {
    if (roleMatches(act.roles, user.role)) {
      const label = lang === 'ml' && act.labelMl ? act.labelMl : act.label;
      pushChip({
        id: act.id,
        label,
        prompt: act.prompt,
        slot: 'general',
        priority: act.priority ?? 30,
      });
    }
  }

  // 3. Generic app-agnostic fallback chips so every page always displays up to 3 useful chips
  const appName = adapter?.app?.name || config?.appName || 'this app';
  const entityLabel = adapter?.entities?.[0]?.pluralLabel || 'records';

  const genericDefaults: Array<{ id: string; label: string; prompt: string }> =
    String(user.role).toUpperCase() === 'PUBLIC'
      ? [
          { id: 'chip-login-guide', label: 'Guide me to log in', prompt: 'Guide me to log in' },
          { id: 'chip-features', label: `What can you do?`, prompt: `What can this AI Assistant help with in ${appName}?` },
          { id: 'chip-help', label: 'How do I get started?', prompt: `How do I get started with ${appName}?` },
        ]
      : [
          { id: 'chip-query', label: `Show recent ${entityLabel}`, prompt: `List recent ${entityLabel}` },
          { id: 'chip-export', label: `Export ${entityLabel} as Excel`, prompt: `Export ${entityLabel} as Excel` },
          { id: 'chip-guide', label: 'Guide me on this page', prompt: `Guide me on how to use ${pageTitle}` },
        ];

  for (const def of genericDefaults) {
    pushChip({
      ...def,
      slot: 'general',
      priority: 10,
    });
  }

  const response: SuggestionChipsResponse = {
    pageId,
    pageTitle,
    chips: collected.slice(0, 3),
  };

  CHIP_CACHE.set(cacheKey, {
    expiresAt: Date.now() + CACHE_TTL_MS,
    value: response,
  });

  return response;
}
