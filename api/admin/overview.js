import { getControlPlaneStore } from '../../lib/store.js';
import { requireAuth, requirePermission, sendJson } from '../../lib/http.js';

export default async function handler(req, res) {
  const store = getControlPlaneStore();
  const ctx = await requireAuth(req, res, store);
  if (!ctx || !requirePermission(ctx, res, 'admin.users.read')) return;
  const overview = await store.getAdminOverview();
  return sendJson(res, 200, overview);
}
