import { fuzzySearchItems, getAllRegisteredGuides, type GuideDef } from '../../core/index.ts';
import type { AccessScope } from '../../core/security/scope.ts';

export interface GuideSearchResult {
  guideId: string;
  title: string;
  summary: string;
  roles: string[] | string;
  startRoute?: string;
  stepCount: number;
}

export interface GuideProgressRecord {
  userId: string;
  guideId: string;
  stepId: string;
  status: 'started' | 'step_reached' | 'completed' | 'abandoned';
  updatedAt: string;
}

const progressStore = new Map<string, GuideProgressRecord>();
const analyticsEvents: Array<{
  userId: string;
  guideId: string;
  stepId?: string;
  event: string;
  deviceType?: string;
  timestamp: string;
}> = [];

export function normalizeQuery(q: string): string {
  return q
    .toLowerCase()
    .trim()
    .replace(/[.,/#!$%^&*;:{}=\-_`~()]/g, '')
    .replace(/\s+/g, ' ');
}

function isGuideAllowedForScope(guide: GuideDef, scope?: AccessScope | null): boolean {
  if (guide.roles === 'public') return true;
  if (!scope) return false;
  const normRole = String(scope.role || '').toUpperCase();
  if (normRole === 'SUPER_ADMIN' || scope.canonicalRole === 'SUPER_ADMIN') return true;
  if (Array.isArray(guide.roles)) {
    return guide.roles.some((r) => String(r).toUpperCase() === normRole);
  }
  return false;
}

export class GuideService {
  getGuidesForScope(scope?: AccessScope | null, appId?: string): GuideDef[] {
    const all = getAllRegisteredGuides(appId);
    return all.filter((g) => isGuideAllowedForScope(g, scope));
  }

  getGuideById(guideId: string, scope?: AccessScope | null, appId?: string): GuideDef | null {
    const all = getAllRegisteredGuides(appId);
    const guide = all.find((g) => g.guideId === guideId) || null;
    if (!guide) return null;
    return isGuideAllowedForScope(guide, scope) ? guide : null;
  }

  searchGuides(query: string, scope?: AccessScope | null, limit = 5, appId?: string): GuideSearchResult[] {
    const allowed = this.getGuidesForScope(scope, appId);
    const normalized = normalizeQuery(query);
    if (!normalized) {
      return allowed.slice(0, limit).map((guide) => ({
        guideId: guide.guideId,
        title: guide.title.en,
        summary: guide.summary.en,
        roles: guide.roles,
        startRoute: guide.startRoute,
        stepCount: guide.steps.length,
      }));
    }

    const searchable = allowed.map((guide) => ({
      guide,
      guideId: guide.guideId,
      titleEn: guide.title.en,
      titleMl: guide.title.ml || '',
      summaryEn: guide.summary.en,
      keywordsText: guide.keywords.join(' '),
    }));

    const matches = fuzzySearchItems(normalized, searchable, {
      keys: [
        { name: 'titleEn', weight: 0.4 },
        { name: 'keywordsText', weight: 0.3 },
        { name: 'titleMl', weight: 0.12 },
        { name: 'summaryEn', weight: 0.1 },
        { name: 'guideId', weight: 0.08 },
      ],
      threshold: 0.5,
      limit,
      useTokenSearch: true,
    });

    return matches.map(({ item }) => ({
      guideId: item.guide.guideId,
      title: item.guide.title.en,
      summary: item.guide.summary.en,
      roles: item.guide.roles,
      startRoute: item.guide.startRoute,
      stepCount: item.guide.steps.length,
    }));
  }

  recordProgress(record: GuideProgressRecord): void {
    const key = `${record.userId}:${record.guideId}`;
    progressStore.set(key, record);
    analyticsEvents.push({
      userId: record.userId,
      guideId: record.guideId,
      stepId: record.stepId,
      event: record.status,
      timestamp: record.updatedAt || new Date().toISOString(),
    });
  }

  getAnalytics() {
    const started = analyticsEvents.filter((e) => e.event === 'started').length;
    const completed = analyticsEvents.filter((e) => e.event === 'completed').length;
    const abandoned = analyticsEvents.filter((e) => e.event === 'abandoned').length;
    return {
      totalEvents: analyticsEvents.length,
      started,
      completed,
      abandoned,
      completionRate: started > 0 ? Math.round((completed / started) * 100) : 0,
      recentEvents: analyticsEvents.slice(-50),
    };
  }
}

export const guideService = new GuideService();
