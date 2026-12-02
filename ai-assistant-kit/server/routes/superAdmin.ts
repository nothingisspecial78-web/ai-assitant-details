import express, { type Request, type Response, type NextFunction } from 'express';
import { extractAccessScope, type AccessScope } from '../../core/security/scope.ts';
import { globalUsageAndAuditStore } from '../../core/usage/index.ts';
import type { ServerConfig } from '../config.ts';
import type { OrgCreditStore } from '../../core/credits/creditStore.ts';

export function createSuperAdminRouter(params: {
  cfg: ServerConfig;
  creditStore: OrgCreditStore;
}): express.Router {
  const router = express.Router();

  const requireSuperAdmin = async (req: Request, res: Response, next: NextFunction) => {
    const scope = await extractAccessScope(req, params.cfg, { defaultUnauthenticatedRole: 'PUBLIC' });
    const roleUpper = String(scope.role || '').toUpperCase();
    if (roleUpper !== 'SUPER_ADMIN' && scope.canonicalRole !== 'SUPER_ADMIN') {
      res.status(403).json({ error: 'Forbidden: Super Admin role required.' });
      return;
    }
    (req as Request & { superAdminScope: AccessScope }).superAdminScope = scope;
    next();
  };

  router.get('/usage', requireSuperAdmin, async (req: Request, res: Response) => {
    const orgId = typeof req.query.orgId === 'string' && req.query.orgId ? req.query.orgId : 'demo';
    const logs = await params.creditStore.fetchUsageLogs(orgId, 100);
    res.json({ ok: true, orgId, logs });
  });

  router.get('/audit-logs', requireSuperAdmin, (_req: Request, res: Response) => {
    res.json({ ok: true, auditLogs: globalUsageAndAuditStore.getAuditLogs(undefined, 200) });
  });

  return router;
}

export const superAdminRouter = express.Router();
superAdminRouter.get('/audit-logs', (_req: Request, res: Response) => {
  res.json({ ok: true, auditLogs: globalUsageAndAuditStore.getAuditLogs(undefined, 200) });
});
