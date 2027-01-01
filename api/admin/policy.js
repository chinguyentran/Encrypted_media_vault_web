import { getControlPlaneStore } from '../../lib/store.js';
import { readJsonBody, requireAuth, requirePermission, sendJson } from '../../lib/http.js';

export default async function handler(req, res) {
  const store = getControlPlaneStore();
  const ctx = await requireAuth(req, res, store);
  if (!ctx) return;

  if (req.method === 'GET') {
    if (!requirePermission(ctx, res, 'admin.users.read')) return;
    return sendJson(res, 200, { policy: await store.getPolicy() });
  }
  if (req.method === 'PUT') {
    if (!requirePermission(ctx, res, 'admin.flags.manage')) return;
    try {
      const body = await readJsonBody(req);
      return sendJson(res, 200, await store.setPolicy(ctx.user, body.policy));
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }
  return sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' });
}
