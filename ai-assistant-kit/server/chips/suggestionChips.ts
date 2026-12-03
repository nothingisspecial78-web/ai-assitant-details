import type {
  AssistantEntityConfig,
  PageActionConfig,
  PageDefinitionConfig,
  RetrievedChunk,
} from '../../core/index.ts';
import type { UserRecentActivity } from '../../core/engine/datasetState.ts';
import { resolveCanonicalRole, type AccessScope } from '../../core/security/scope.ts';
import { getRegisteredEntityConfig, getRegisteredKitAdapter } from '../auth.ts';
import type { DeterministicDbResolution } from '../db/deterministicQueryResolver.ts';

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
  recentTopic?: string;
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
  const userCanonical = resolveCanonicalRole(normUser);
  return allowedRoles.some((r) => {
    const up = r.trim().toUpperCase();
    if (up === 'ALL' || up === '*' || up === normUser) return true;
    return resolveCanonicalRole(up) === userCanonical;
  });
}

export function getSuggestionChips(
  user: SuggestionChipUser,
  currentPage: SuggestionChipPageInput,
  recentActivity?: UserRecentActivity,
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

  const canonical = user.scope?.canonicalRole || resolveCanonicalRole(user.role);
  const sectorLabel = user.scope?.sectorName || user.scope?.sectorId;
  const entityLabel = adapter?.entities?.[0]?.pluralLabel || 'records';

  // 1. Live activity-driven personal slot (unexported dataset or abandoned form recovery)
  if (recentActivity?.lastDataset && !recentActivity.lastDataset.exported && canonical !== 'PUBLIC') {
    pushChip({
      id: 'ctx-export-last',
      label: `Export ${recentActivity.lastDataset.title}`,
      prompt: `Export ${recentActivity.lastDataset.title} to Excel`,
      slot: 'personal',
      priority: 90,
    });
  }

  // 2. Scanned codebase feature actions matching the active pathname
  const matchingFeature = (adapter?.featureMap || []).find(
    (f) => f.route && matchRoutePattern(f.route, rawPath)
  );
  if (matchingFeature && roleMatches(matchingFeature.who, user.role)) {
    pushChip({
      id: `feat-${matchingFeature.id}-guide`,
      label: `How to use ${matchingFeature.title}`,
      prompt: `Explain what ${matchingFeature.title} does, where options are, and alternative methods`,
      slot: 'page',
      priority: 75,
    });
  }

  // 3. Page-specific actions from adapter/entityConfig (ranked by user click affinity)
  const pageActions: PageActionConfig[] = [...(matchedPage?.actions || [])];
  if (opts.chipUsageMap) {
    pageActions.sort((a, b) => {
      const ca = opts.chipUsageMap?.get(a.id)?.clickCount || 0;
      const cb = opts.chipUsageMap?.get(b.id)?.clickCount || 0;
      return cb - ca || (b.priority ?? 50) - (a.priority ?? 50);
    });
  }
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

  // 4. General chips from adapter/entityConfig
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

  // 5. Role-personalized context fallback chips (never generic one-size-fits-all)
  const appName = adapter?.app?.name || config?.appName || 'this app';

  let roleDefaults: Array<{ id: string; label: string; prompt: string }>;
  if (canonical === 'PUBLIC') {
    roleDefaults = [
      { id: 'chip-login-guide', label: 'Guide me to log in', prompt: 'Guide me to log in' },
      { id: 'chip-features', label: `What can ${appName} do?`, prompt: `What are all features in ${appName} and where are they located?` },
      { id: 'chip-help', label: 'How do I get started?', prompt: `How do I get started with ${appName}?` },
    ];
  } else if (canonical === 'SUPER_ADMIN') {
    roleDefaults = [
      { id: 'chip-sa-plans', label: 'Free vs Premium breakdown', prompt: 'How many Free vs Premium users and organizations exist?' },
      { id: 'chip-sa-admins', label: 'All admins by sector', prompt: 'List all admins, sectors, and total users' },
      { id: 'chip-sa-guide', label: `Guide on ${pageTitle}`, prompt: `Guide me on how to use ${pageTitle}` },
    ];
  } else if (canonical === 'ADMIN' || canonical === 'SCOPED_MANAGER') {
    roleDefaults = [
      {
        id: 'chip-adm-summary',
        label: sectorLabel ? `${sectorLabel} summary` : `Show ${entityLabel}`,
        prompt: `List recent ${entityLabel}${sectorLabel ? ` for ${sectorLabel}` : ''}`,
      },
      { id: 'chip-adm-export', label: `Export ${pageTitle} report`, prompt: `Export ${entityLabel} as Excel` },
      { id: 'chip-adm-guide', label: `Guide me on ${pageTitle}`, prompt: `Guide me on how to use ${pageTitle}` },
    ];
  } else {
    roleDefaults = [
      { id: 'chip-usr-own', label: 'My account summary', prompt: 'Show my account summary and details' },
      { id: 'chip-usr-features', label: `Where are my tools?`, prompt: `What features can I use on ${pageTitle} and are there alternative ways?` },
      { id: 'chip-usr-guide', label: `Guide me on ${pageTitle}`, prompt: `Guide me on how to use ${pageTitle}` },
    ];
  }

  for (const def of roleDefaults) {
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

/**
 * Generates up to 3 conversation-aware, strictly role-scoped follow-up chips
 * attached directly to each assistant answer (`follow_up_chips` SSE event).
 */
export function buildContextualFollowUpChips(params: {
  question: string;
  scope: AccessScope;
  appId: string;
  pathname?: string;
  dbResolution?: DeterministicDbResolution;
  retrievedChunks?: RetrievedChunk[];
  recentActivity?: UserRecentActivity;
  lang?: 'en' | 'ml';
}): Array<{ id: string; label: string; prompt: string }> {
  const { question, scope, appId, pathname, dbResolution, retrievedChunks = [], recentActivity, lang } = params;
  const out: Array<{ id: string; label: string; prompt: string }> = [];
  const seen = new Set<string>();
  const add = (chip: { id: string; label: string; prompt: string }) => {
    if (out.length >= 3) return;
    const norm = chip.prompt.trim().toLowerCase();
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    out.push({
      id: chip.id,
      label: clampChipWords(chip.label, 8),
      prompt: chip.prompt,
    });
  };

  // 1. Direct DB query follow-ups (e.g., "Who is 1027" -> export 1027 / activity for 1027)
  if (dbResolution?.handled && dbResolution.followUpHints) {
    for (const h of dbResolution.followUpHints) {
      add(h);
    }
  }

  // 2. Unexported active dataset recovery
  if (out.length < 3 && recentActivity?.lastDataset && !recentActivity.lastDataset.exported) {
    add({
      id: 'fu-export-dataset',
      label: `Export ${recentActivity.lastDataset.title}`,
      prompt: `Export ${recentActivity.lastDataset.title} to Excel`,
    });
  }

  // 3. Retrieved RAG feature/page location follow-ups
  for (const chunk of retrievedChunks.slice(0, 2)) {
    if (out.length >= 3) break;
    if (chunk.source.startsWith('page:') || chunk.source.startsWith('feature:')) {
      const route = chunk.source.replace(/^(?:page|feature):/, '');
      const headingClean = chunk.heading.split('>')[0]?.replace(/^(?:Feature Page|App Feature):\s*/i, '').trim() || route;
      add({
        id: `fu-guide-${route.replace(/[^a-z0-9]/gi, '-')}`,
        label: `Walk me through ${headingClean}`,
        prompt: `Guide me to use ${headingClean}`,
      });
    }
  }

  // 4. Contextual fallback using current route & verified role (never unrelated static promos)
  if (out.length < 3) {
    const pageFallback = getSuggestionChips(
      { userId: scope.userId, role: String(scope.role || 'PUBLIC'), scope },
      { pathname: pathname || '/' },
      recentActivity,
      { appId, lang, recentTopic: question, bypassCache: true }
    );
    for (const c of pageFallback.chips) {
      add({ id: c.id, label: c.label, prompt: c.prompt });
    }
  }

  return out.slice(0, 3);
}
