import { getControlPlaneStore } from '../../lib/store.js';
import { readJsonBody, requireAuth, requirePermission, sendJson } from '../../lib/http.js';

export default async function handler(req, res) {
  const store = getControlPlaneStore();
  const ctx = await requireAuth(req, res, store);
  if (!ctx || !requirePermission(ctx, res, 'admin.invites.manage')) return;

  if (req.method === 'GET') {
    return sendJson(res, 200, { invites: await store.listInvites() });
  }
  if (req.method === 'POST') {
    const body = await readJsonBody(req);
    const invite = await store.createInvite(ctx.user, body);
    return sendJson(res, 200, { invite });
  }
  if (req.method === 'DELETE') {
    const body = await readJsonBody(req);
    const ok = await store.revokeInvite(ctx.user, body.code);
    return sendJson(res, 200, { ok });
  }
  return sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' });
}
