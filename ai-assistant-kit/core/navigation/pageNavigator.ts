import type { SuggestedPageItem } from '../schemas.ts';
import { fuzzySearchItems } from '../search/fuzzyMatcher.ts';

export interface PageCatalogEntry {
  route: string;
  label: string;
  description?: string;
  category?: string;
  whereLocated?: string;
  keywords?: string[];
  roles?: string[];
}

export interface NavigationIntent {
  isNavigationRequest: boolean;
  kind: 'back' | 'home' | 'route' | 'compound';
  targetQuery: string;
  postNavTask?: string;
}

export interface PageNavigationResolution {
  status: 'navigate' | 'ambiguous' | 'already_here' | 'not_found' | 'forbidden' | 'history_back';
  query: string;
  message: string;
  question?: string;
  targetRoute?: string;
  targetLabel?: string;
  postNavTask?: string;
  suggestedPages: SuggestedPageItem[];
}

export function normalizeRoutePath(route?: string): string {
  if (!route) return '/';
  const clean = route.split('?')[0].split('#')[0].trim().replace(/\/+$/, '');
  return clean || '/';
}

function normalizeLabel(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9/\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isPageAllowedForRole(
  page: Pick<PageCatalogEntry, 'route' | 'roles'>,
  userRole?: string
): boolean {
  const roleUpper = String(userRole || 'PUBLIC').trim().toUpperCase();
  if (roleUpper === 'SUPER_ADMIN') return true;

  const roles = (page.roles || []).map((r) => String(r).trim().toUpperCase()).filter(Boolean);
  if (roleUpper === 'PUBLIC') {
    if (roles.some((r) => r === 'PUBLIC' || r === '*')) return true;
    return /^\/(?:$|login|signin|signup|register|auth|forgot-password|reset-password)/i.test(
      normalizeRoutePath(page.route)
    );
  }

  if (roles.length > 0) {
    if (roles.includes('*') || roles.includes('PUBLIC') || roles.includes('AUTHENTICATED USERS')) {
      return true;
    }
    if (roles.includes(roleUpper)) return true;
    if (roleUpper === 'ADMIN' && roles.includes('MANAGER')) return true;
    return false;
  }

  const normRoute = normalizeRoutePath(page.route).toLowerCase();
  if (/^\/super[-_]?admin(?:\/|$)/.test(normRoute)) return false;
  if (/^\/admin(?:\/|$)/.test(normRoute) && roleUpper !== 'ADMIN') return false;
  return true;
}

export function buildRoleScopedPageCatalog(params: {
  adapterPages?: Array<{
    route?: string;
    routePatterns?: string[];
    pageName?: string;
    title?: string;
    description?: string;
    category?: string;
    whereLocated?: string;
    roles?: string[];
    actions?: Array<{ label?: string }>;
  }>;
  featureMap?: Array<{
    title?: string;
    what?: string;
    where?: string;
    route?: string;
    who?: string[];
  }>;
  domRoutes?: Array<{
    route: string;
    label: string;
    description?: string;
  }>;
  userRole?: string;
}): {
  permittedPages: PageCatalogEntry[];
  restrictedPages: PageCatalogEntry[];
} {
  const byRoute = new Map<string, PageCatalogEntry>();

  const upsert = (entry: PageCatalogEntry) => {
    const route = normalizeRoutePath(entry.route);
    if (!route.startsWith('/')) return;
    const key = route.toLowerCase();
    const existing = byRoute.get(key);
    if (!existing) {
      byRoute.set(key, {
        ...entry,
        route,
        label: (entry.label || route).trim(),
        keywords: Array.from(new Set((entry.keywords || []).filter(Boolean))),
        roles: entry.roles?.length ? Array.from(new Set(entry.roles)) : undefined,
      });
      return;
    }
    byRoute.set(key, {
      route: existing.route,
      label: existing.label && existing.label !== existing.route ? existing.label : entry.label || existing.route,
      description: existing.description || entry.description,
      category: existing.category || entry.category,
      whereLocated: existing.whereLocated || entry.whereLocated,
      keywords: Array.from(new Set([...(existing.keywords || []), ...(entry.keywords || [])])),
      roles: existing.roles?.length ? existing.roles : entry.roles,
    });
  };

  for (const p of params.adapterPages || []) {
    const primaryRoute = p.route || p.routePatterns?.[0];
    if (!primaryRoute) continue;
    upsert({
      route: primaryRoute,
      label: p.pageName || p.title || primaryRoute,
      description: p.description,
      category: p.category,
      whereLocated: p.whereLocated,
      keywords: (p.actions || []).map((a) => a.label || '').filter(Boolean),
      roles: p.roles,
    });
  }

  for (const f of params.featureMap || []) {
    if (!f.route) continue;
    upsert({
      route: f.route,
      label: f.title || f.route,
      description: f.what,
      whereLocated: f.where,
      keywords: f.title ? [f.title] : [],
      roles: f.who,
    });
  }

  for (const d of params.domRoutes || []) {
    if (!d.route) continue;
    upsert({
      route: d.route,
      label: d.label || d.route,
      description: d.description,
    });
  }

  const permittedPages: PageCatalogEntry[] = [];
  const restrictedPages: PageCatalogEntry[] = [];
  for (const item of byRoute.values()) {
    if (isPageAllowedForRole(item, params.userRole)) {
      permittedPages.push(item);
    } else {
      restrictedPages.push(item);
    }
  }

  return { permittedPages, restrictedPages };
}

/**
 * Detects natural-language navigation intents ("go to X", "open reports page",
 * "take me to settings", "go back", "go home", or compound "go to X and do Y")
 * while refusing to hijack data/analytics queries ("who is 1027", "total dues").
 */
export function parseNavigationIntent(
  rawText: string,
  knownPages: ReadonlyArray<Pick<PageCatalogEntry, 'route' | 'label'>> = []
): NavigationIntent | null {
  const trimmed = rawText.trim();
  if (!trimmed || trimmed.length > 220) return null;

  // Never intercept explicit walkthrough/guide requests (Guide Mode handles those)
  if (
    /\b(guide\s+me|walk\s*me\s*through|walkthrough|show\s+me\s+how|step\s+by\s+step)\b/i.test(
      trimmed
    )
  ) {
    return null;
  }

  // Never intercept analytical / entity lookup / modal-export-inside-chat requests
  if (
    /^(who|what|when|where|why|how\s+many|how\s+much|count|list|find|search|calculate|total|compare|check|summarize)\b/i.test(
      trimmed
    ) &&
    !/\b(go\s+to|navigate\s+to|take\s+me\s+to|open\s+.+\s+page)\b/i.test(trimmed)
  ) {
    return null;
  }

  if (/^(?:please\s+)?(?:go\s+back|navigate\s+back|previous\s+page|back\s+to\s+previous(?:\s+page)?)[.!?]*$/i.test(trimmed)) {
    return { isNavigationRequest: true, kind: 'back', targetQuery: 'back' };
  }

  if (/^(?:please\s+)?(?:go\s+(?:to\s+)?(?:the\s+)?home(?:\s+page)?|take\s+me\s+home|go\s+to\s+main\s+page|home\s+page)[.!?]*$/i.test(trimmed)) {
    return { isNavigationRequest: true, kind: 'home', targetQuery: 'home' };
  }

  const navPrefix =
    /^(?:please\s+|can\s+you\s+|could\s+you\s+|now\s+)?(?:go\s+to|go\s+into|go\s+on|go|navigate\s+to|navigate|take\s+me\s+to|bring\s+me\s+to|bring\s+up|switch\s+to|jump\s+to|move\s+to|visit|redirect\s+(?:me\s+)?to|open(?:\s+up)?|show\s+(?:me\s+)?)\s+(.+)$/i;
  const suffixOnly = /^(?:the\s+)?(.+?)\s+(?:page|screen|route|view|tab)\b[.!?]*$/i;

  let extracted = '';
  let explicitVerbNav = false;
  const mPrefix = navPrefix.exec(trimmed);
  if (mPrefix?.[1]) {
    extracted = mPrefix[1].trim();
    explicitVerbNav = true;
  } else {
    const mSuffix = suffixOnly.exec(trimmed);
    if (mSuffix?.[1]) {
      extracted = mSuffix[1].trim();
    }
  }

  if (!extracted) {
    if (trimmed.startsWith('/') && !/\s/.test(trimmed)) {
      return { isNavigationRequest: true, kind: 'route', targetQuery: trimmed };
    }
    return null;
  }

  // Split compound phrasing BEFORE non-page-noun checks: "reports and download student statement"
  let targetPart = extracted;
  let postNavTask: string | undefined;
  const compoundMatch =
    /^(.+?)\s+(?:and|then|to)\s+((?:download|export|create|add|edit|delete|search|check|view|print|import|find|show|do|upload|update)\b.+)$/i.exec(
      extracted
    );
  if (compoundMatch?.[1] && compoundMatch[2]) {
    targetPart = compoundMatch[1].trim();
    postNavTask = compoundMatch[2].trim();
  }

  // Reject non-page nouns after "open" / "show" unless user explicitly wrote "page/screen/tab/route" or matched compound route
  const explicitlyNamesPageWord = /\b(page|screen|section|route|tab|view)\b/i.test(trimmed);
  if (
    !explicitlyNamesPageWord &&
    /\b(csv|xlsx|excel|pdf|docx|file|attachment|modal|dialog|receipt|invoice|account\s+\d+|student\s+\d+|who\s+is)\b/i.test(
      targetPart
    )
  ) {
    return null;
  }

  // Clean trailing filler words ("the reports page please" -> "reports")
  const cleanTarget = targetPart
    .replace(/^(?:the|my|our|this|that)\s+/i, '')
    .replace(/\s+(?:page|screen|section|route|tab|view|please|now)$/i, '')
    .replace(/[.!?]+$/, '')
    .trim();

  if (!cleanTarget) return null;

  // If user only wrote "show <X>" (without "go to" / "navigate to" / "page"), require an actual page match
  if (!explicitVerbNav && !explicitlyNamesPageWord && !cleanTarget.startsWith('/')) {
    return null;
  }
  if (/^show\b/i.test(trimmed) && !explicitlyNamesPageWord && !cleanTarget.startsWith('/')) {
    const hasExactKnown = knownPages.some(
      (p) =>
        normalizeLabel(p.label) === normalizeLabel(cleanTarget) ||
        normalizeRoutePath(p.route).toLowerCase() === `/${cleanTarget.toLowerCase().replace(/^\/+/, '')}`
    );
    if (!hasExactKnown) return null;
  }

  return {
    isNavigationRequest: true,
    kind: postNavTask ? 'compound' : 'route',
    targetQuery: cleanTarget,
    ...(postNavTask ? { postNavTask } : {}),
  };
}

function toSuggestedItem(
  page: PageCatalogEntry,
  currentRouteNorm: string,
  recommended = false,
  forceCurrent = false
): SuggestedPageItem {
  const norm = normalizeRoutePath(page.route).toLowerCase();
  const idSlug = norm.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '') || 'home';
  return {
    id: `page-${idSlug}`,
    route: page.route,
    label: page.label,
    ...(page.description ? { description: page.description.slice(0, 140) } : {}),
    ...(page.category ? { category: page.category } : {}),
    isCurrent: forceCurrent || norm === currentRouteNorm,
    recommended,
  };
}

/**
 * Resolves any user page navigation request against role-scoped pages using `Fuse` (`fuse.js`).
 * - Single clear match -> `{ status: 'navigate', targetRoute }` (+ related pages in `suggestedPages`)
 * - Multiple same/competing pages -> `{ status: 'ambiguous' }` asking user which page they want
 * - Restricted page -> `{ status: 'forbidden' }` with permitted `suggestedPages`
 * - Unknown / typo -> `{ status: 'not_found' }` with fuzzy closest `suggestedPages`
 */
export function resolvePageNavigation(params: {
  query: string;
  pages: PageCatalogEntry[];
  restrictedPages?: PageCatalogEntry[];
  currentRoute?: string;
  postNavTask?: string;
  confirmedRoute?: string;
}): PageNavigationResolution {
  const currentNorm = normalizeRoutePath(params.currentRoute).toLowerCase();
  const permitted = params.pages;
  const restricted = params.restrictedPages || [];
  const rawQuery = params.query.trim();

  if (params.confirmedRoute) {
    const targetNorm = normalizeRoutePath(params.confirmedRoute).toLowerCase();
    const matched = permitted.find((p) => normalizeRoutePath(p.route).toLowerCase() === targetNorm);
    const matchedRestricted = restricted.find((p) => normalizeRoutePath(p.route).toLowerCase() === targetNorm);
    if (!matched && matchedRestricted) {
      return {
        status: 'forbidden',
        query: rawQuery,
        message: `You don't have permission to open **${matchedRestricted.label}** (\`${matchedRestricted.route}\`). Here are the pages available to you:`,
        suggestedPages: permitted.slice(0, 5).map((p) => toSuggestedItem(p, currentNorm)),
      };
    }
    const route = matched?.route || normalizeRoutePath(params.confirmedRoute);
    const label = matched?.label || route;
    if (normalizeRoutePath(route).toLowerCase() === currentNorm) {
      return {
        status: 'already_here',
        query: rawQuery,
        targetRoute: route,
        targetLabel: label,
        postNavTask: params.postNavTask,
        message: `You're already on **${label}** (\`${route}\`).`,
        suggestedPages: [
          toSuggestedItem(matched || { route, label }, currentNorm, true, true),
          ...permitted
            .filter((p) => normalizeRoutePath(p.route).toLowerCase() !== targetNorm)
            .slice(0, 3)
            .map((p) => toSuggestedItem(p, currentNorm)),
        ],
      };
    }
    return {
      status: 'navigate',
      query: rawQuery,
      targetRoute: route,
      targetLabel: label,
      postNavTask: params.postNavTask,
      message: `Opening **${label}** (\`${route}\`).`,
      suggestedPages: [
        toSuggestedItem(matched || { route, label }, currentNorm, true, true),
        ...permitted
          .filter((p) => normalizeRoutePath(p.route).toLowerCase() !== targetNorm)
          .slice(0, 3)
          .map((p) => toSuggestedItem(p, currentNorm)),
      ],
    };
  }

  const intent = parseNavigationIntent(rawQuery, permitted);
  if (intent?.kind === 'back') {
    return {
      status: 'history_back',
      query: rawQuery,
      message: 'Returning to your previous page.',
      suggestedPages: permitted.slice(0, 4).map((p) => toSuggestedItem(p, currentNorm)),
    };
  }

  const cleanTarget = (intent?.targetQuery || rawQuery).replace(/^\/+/, '').trim();
  const targetNormQuery = normalizeLabel(cleanTarget);
  const postNavTask = params.postNavTask || intent?.postNavTask;

  if (intent?.kind === 'home') {
    const homeCandidate =
      permitted.find((p) => normalizeRoutePath(p.route) === '/dashboard') ||
      permitted.find((p) => normalizeRoutePath(p.route) === '/') ||
      permitted.find((p) => /\b(home|dashboard|overview)\b/i.test(p.label)) ||
      permitted[0];
    if (homeCandidate) {
      const homeNorm = normalizeRoutePath(homeCandidate.route).toLowerCase();
      const others = permitted
        .filter((p) => normalizeRoutePath(p.route).toLowerCase() !== homeNorm)
        .slice(0, 3)
        .map((p) => toSuggestedItem(p, currentNorm));
      if (homeNorm === currentNorm) {
        return {
          status: 'already_here',
          query: rawQuery,
          targetRoute: homeCandidate.route,
          targetLabel: homeCandidate.label,
          message: `You're already on **${homeCandidate.label}** (\`${homeCandidate.route}\`).`,
          suggestedPages: [toSuggestedItem(homeCandidate, currentNorm, true, true), ...others],
        };
      }
      return {
        status: 'navigate',
        query: rawQuery,
        targetRoute: homeCandidate.route,
        targetLabel: homeCandidate.label,
        message: `Opening **${homeCandidate.label}** (\`${homeCandidate.route}\`).`,
        suggestedPages: [toSuggestedItem(homeCandidate, currentNorm, true, true), ...others],
      };
    }
  }

  if (permitted.length === 0) {
    if (restricted.length > 0) {
      return {
        status: 'forbidden',
        query: rawQuery,
        message: 'No matching pages are available for your current role.',
        suggestedPages: [],
      };
    }
    return {
      status: 'not_found',
      query: rawQuery,
      message: `No pages were found matching "${rawQuery}".`,
      suggestedPages: [],
    };
  }

  // Prepare searchable strings
  const searchable = permitted.map((page) => ({
    page,
    label: page.label,
    normLabel: normalizeLabel(page.label),
    route: page.route,
    slug: normalizeRoutePath(page.route).replace(/^\//, '').replace(/[/\-_]+/g, ' '),
    description: page.description || '',
    category: page.category || '',
    keywords: (page.keywords || []).join(' '),
  }));

  // 1. Exact slash-route match (e.g. "/reports")
  if (rawQuery.trim().startsWith('/') || /^\/?[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/i.test(rawQuery.trim())) {
    const slashNorm = `/${cleanTarget.toLowerCase()}`;
    const exactRouteMatches = permitted.filter(
      (p) => normalizeRoutePath(p.route).toLowerCase() === slashNorm
    );
    if (exactRouteMatches.length === 1) {
      const target = exactRouteMatches[0]!;
      const related = permitted
        .filter((p) => normalizeRoutePath(p.route).toLowerCase() !== slashNorm)
        .slice(0, 3)
        .map((p) => toSuggestedItem(p, currentNorm));
      const isHere = slashNorm === currentNorm;
      return {
        status: isHere ? 'already_here' : 'navigate',
        query: rawQuery,
        targetRoute: target.route,
        targetLabel: target.label,
        postNavTask,
        message: isHere
          ? `You're already on **${target.label}** (\`${target.route}\`).`
          : `Opening **${target.label}** (\`${target.route}\`).`,
        suggestedPages: [toSuggestedItem(target, currentNorm, true, true), ...related],
      };
    }
  }

  // 2. Duplicate exact label check ("Settings" under multiple sections/routes)
  const exactLabelMatches = searchable.filter((s) => s.normLabel === targetNormQuery);
  if (exactLabelMatches.length > 1) {
    return {
      status: 'ambiguous',
      query: rawQuery,
      postNavTask,
      question: `Multiple pages named "${cleanTarget}" are available. Which one would you like to open?`,
      message: `Multiple pages match "${cleanTarget}". Please choose which one you want to open:`,
      suggestedPages: exactLabelMatches.slice(0, 5).map((m) => toSuggestedItem(m.page, currentNorm)),
    };
  }

  // 3. Weighted Fuse fuzzy search (`fuse.js`)
  const fuseMatches = fuzzySearchItems(cleanTarget || rawQuery, searchable, {
    keys: [
      { name: 'label', weight: 0.48 },
      { name: 'slug', weight: 0.24 },
      { name: 'keywords', weight: 0.14 },
      { name: 'description', weight: 0.1 },
      { name: 'category', weight: 0.04 },
    ],
    threshold: 0.52,
    useTokenSearch: false,
  });

  // Check closely competing candidates -> if >= 2 close matches and NO unique exact label win, ask user which page!
  const goodMatches = fuseMatches.filter((m) => m.distance <= 0.46);

  if (exactLabelMatches.length === 1) {
    const exactWinner = exactLabelMatches[0]!.page;
    const exactNorm = normalizeRoutePath(exactWinner.route).toLowerCase();
    const related = goodMatches
      .map((m) => m.item.page)
      .filter((p) => normalizeRoutePath(p.route).toLowerCase() !== exactNorm)
      .slice(0, 3);
    const isHere = exactNorm === currentNorm;
    return {
      status: isHere ? 'already_here' : 'navigate',
      query: rawQuery,
      targetRoute: exactWinner.route,
      targetLabel: exactWinner.label,
      postNavTask,
      message: isHere
        ? `You're already on **${exactWinner.label}** (\`${exactWinner.route}\`).`
        : `Opening **${exactWinner.label}** (\`${exactWinner.route}\`).`,
      suggestedPages: [
        toSuggestedItem(exactWinner, currentNorm, true, true),
        ...related.map((p) => toSuggestedItem(p, currentNorm)),
      ],
    };
  }

  if (goodMatches.length >= 2) {
    const first = goodMatches[0]!;
    const second = goodMatches[1]!;
    const distanceSpread = second.distance - first.distance;
    const qWords = targetNormQuery.split(' ').filter((w) => w.length >= 2);
    const matchingWordPages = qWords.length > 0
      ? goodMatches.filter((m) => {
          const hay = `${m.item.normLabel} ${m.item.slug}`;
          return qWords.every((w) => hay.includes(w));
        })
      : [];

    if (matchingWordPages.length >= 2 || (distanceSpread < 0.15 && first.distance > 0.05)) {
      const candidates = (matchingWordPages.length >= 2 ? matchingWordPages : goodMatches)
        .slice(0, 5)
        .map((m) => toSuggestedItem(m.item.page, currentNorm));
      return {
        status: 'ambiguous',
        query: rawQuery,
        postNavTask,
        question: `Multiple pages match "${cleanTarget}". Which one would you like to open?`,
        message: `Multiple pages match "${cleanTarget}". Choose which page you want:`,
        suggestedPages: candidates,
      };
    }
  }

  if (goodMatches.length >= 1 && goodMatches[0]!.distance <= 0.34) {
    const winner = goodMatches[0]!.item.page;
    const winNorm = normalizeRoutePath(winner.route).toLowerCase();
    const related = fuseMatches
      .slice(1, 4)
      .map((m) => m.item.page)
      .filter((p) => normalizeRoutePath(p.route).toLowerCase() !== winNorm);
    const isHere = winNorm === currentNorm;
    return {
      status: isHere ? 'already_here' : 'navigate',
      query: rawQuery,
      targetRoute: winner.route,
      targetLabel: winner.label,
      postNavTask,
      message: isHere
        ? `You're already on **${winner.label}** (\`${winner.route}\`).`
        : `Opening **${winner.label}** (\`${winner.route}\`).`,
      suggestedPages: [
        toSuggestedItem(winner, currentNorm, true, true),
        ...related.map((p) => toSuggestedItem(p, currentNorm)),
      ],
    };
  }

  // 4. Check whether the user requested a restricted page (RBAC safety check)
  if (restricted.length > 0) {
    const restrictedSearchable = restricted.map((page) => ({
      page,
      label: page.label,
      slug: normalizeRoutePath(page.route).replace(/^\//, '').replace(/[/\-_]+/g, ' '),
      description: page.description || '',
    }));
    const restrictedHit = fuzzySearchItems(cleanTarget || rawQuery, restrictedSearchable, {
      keys: [
        { name: 'label', weight: 0.6 },
        { name: 'slug', weight: 0.3 },
        { name: 'description', weight: 0.1 },
      ],
      threshold: 0.32,
    })[0];

    if (restrictedHit && restrictedHit.distance <= 0.3) {
      return {
        status: 'forbidden',
        query: rawQuery,
        message: `You don't have access to **${restrictedHit.item.page.label}** with your current role. Here are the pages you can open:`,
        suggestedPages: permitted.slice(0, 5).map((p) => toSuggestedItem(p, currentNorm)),
      };
    }
  }

  // 5. Fallback: not found -> return closest Fuse matches or top permitted pages as clickable suggestions
  const closest =
    fuseMatches.length > 0
      ? fuseMatches.slice(0, 4).map((m) => toSuggestedItem(m.item.page, currentNorm))
      : permitted.slice(0, 4).map((p) => toSuggestedItem(p, currentNorm));

  return {
    status: 'not_found',
    query: rawQuery,
    question: `I couldn't find an exact page named "${cleanTarget}". Did you mean one of these?`,
    message: `I couldn't find an exact page named "${cleanTarget}". Choose a suggested page below:`,
    suggestedPages: closest,
  };
}
