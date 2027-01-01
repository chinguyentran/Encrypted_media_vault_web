import { getControlPlaneStore } from '../../lib/store.js';
import { readJsonBody, requireAuth, sendJson } from '../../lib/http.js';

export default async function handler(req, res) {
  const store = getControlPlaneStore();
  const ctx = await requireAuth(req, res, store);
  if (!ctx) return;

  if (req.method === 'GET') {
    const sessions = await store.listUserSessions(ctx.user.id);
    return sendJson(res, 200, { currentSessionId: ctx.session.session_id, sessions });
  }
  if (req.method === 'DELETE') {
    const body = await readJsonBody(req);
    if (body.revokeAll) {
      const count = await store.revokeAllUserSessions(ctx.user.id);
      return sendJson(res, 200, { ok: true, revokedCount: count });
    }
    const ok = await store.revokeSession(ctx.user.id, body.sessionId);
    return sendJson(res, 200, { ok });
  }
  return sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' });
}
