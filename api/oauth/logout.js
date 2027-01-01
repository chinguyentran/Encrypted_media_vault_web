import { getControlPlaneStore } from '../../lib/store.js';
import {
  REFRESH_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  getSessionContext,
  isSecureRequest,
  sendJson,
  serializeCookie,
} from '../../lib/http.js';

export default async function handler(req, res) {
  const secret = process.env.SESSION_SECRET || 'dev-fallback-secret';
  const store = getControlPlaneStore();
  const ctx = await getSessionContext(req, store, secret);
  if (ctx?.session?.session_id && ctx?.user?.id) {
    await store.revokeSession(ctx.user.id, ctx.session.session_id);
  }
  const secure = isSecureRequest(req);
  res.setHeader('Set-Cookie', [
    serializeCookie(SESSION_COOKIE_NAME, '', { maxAge: 0, httpOnly: true, secure }),
    serializeCookie(REFRESH_COOKIE_NAME, '', { maxAge: 0, httpOnly: true, secure }),
  ]);
  return sendJson(res, 200, { ok: true });
}
