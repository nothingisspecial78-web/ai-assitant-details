import { getAllRegisteredGuides, type GuideDef } from '../../core/index.ts';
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
    const tokens = normalized.split(' ').filter(Boolean);

    const scored = allowed.map((guide) => {
      let score = 0;
      const guideIdLower = guide.guideId.toLowerCase();
      const titleEn = guide.title.en.toLowerCase();
      const titleMl = (guide.title.ml || '').toLowerCase();
      const summaryEn = guide.summary.en.toLowerCase();

      for (const kw of guide.keywords) {
        const kwLower = kw.toLowerCase();
        if (normalized === kwLower) score += 20;
        else if (normalized.includes(kwLower) || kwLower.includes(normalized)) score += 10;
        else {
          for (const token of tokens) {
            if (token.length >= 3 && (kwLower.includes(token) || token.includes(kwLower))) {
              score += 5;
            }
          }
        }
      }

      if (titleEn.includes(normalized) || (titleMl && titleMl.includes(normalized))) score += 15;
      if (summaryEn.includes(normalized)) score += 6;
      if (guideIdLower.includes(normalized.replace(/\s+/g, '.'))) score += 12;

      return { guide, score };
    });

    return scored
      .filter((item) => item.score > 0 || tokens.length === 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ guide }) => ({
        guideId: guide.guideId,
        title: guide.title.en,
        summary: guide.summary.en,
        roles: guide.roles,
        startRoute: guide.startRoute,
        stepCount: guide.steps.length,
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
