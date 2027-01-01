import { getControlPlaneStore } from '../../lib/store.js';
import { requireAuth, requirePermission, sendJson } from '../../lib/http.js';

export default async function handler(req, res) {
  const store = getControlPlaneStore();
  const ctx = await requireAuth(req, res, store);
  if (!ctx || !requirePermission(ctx, res, 'admin.audit.read')) return;
  const u = new URL(req.url, 'http://localhost');
  const limit = Number(u.searchParams.get('limit') || 50);
  return sendJson(res, 200, { logs: await store.listAuditLogs(limit) });
}
