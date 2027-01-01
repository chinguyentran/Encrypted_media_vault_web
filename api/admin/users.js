import { getControlPlaneStore } from '../../lib/store.js';
import { readJsonBody, requireAuth, requirePermission, sendJson } from '../../lib/http.js';

export default async function handler(req, res) {
  const store = getControlPlaneStore();
  const ctx = await requireAuth(req, res, store);
  if (!ctx) return;

  try {
    if (req.method === 'GET') {
      if (!requirePermission(ctx, res, 'admin.users.read')) return;
      const u = new URL(req.url, 'http://localhost');
      const users = await store.listUsers({
        search: u.searchParams.get('search') || '',
        role: u.searchParams.get('role') || '',
        status: u.searchParams.get('status') || '',
      });
      return sendJson(res, 200, { users });
    }
    if (req.method === 'POST') {
      if (!requirePermission(ctx, res, 'admin.users.write')) return;
      const body = await readJsonBody(req);
      const user = await store.adminUpsertUser(ctx.user, body);
      return sendJson(res, 200, { user });
    }
    if (req.method === 'PATCH') {
      if (!requirePermission(ctx, res, 'admin.users.write')) return;
      const body = await readJsonBody(req);
      if (body.permKey !== undefined) {
        const user = await store.adminSetPermissionOverride(ctx.user, body.userId, body.permKey, body.granted);
        return sendJson(res, 200, { user });
      }
      if (body.revokeSessions) {
        const count = await store.revokeAllUserSessions(body.userId);
        return sendJson(res, 200, { ok: true, revokedCount: count });
      }
      const user = await store.adminUpdateUser(ctx.user, body.userId, body);
      return sendJson(res, 200, { user });
    }
    return sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' });
  } catch (err) {
    return sendJson(res, 400, { error: err.message });
  }
}
