import { getControlPlaneStore } from '../../lib/store.js';
import { REFRESH_COOKIE_NAME, parseCookies, requireAuth, sendJson } from '../../lib/http.js';
import { unsealCookieValue } from '../../lib/session.js';

export default async function handler(req, res) {
  const secret = process.env.SESSION_SECRET || 'dev-fallback-secret';
  const store = getControlPlaneStore();
  const ctx = await requireAuth(req, res, store, secret);
  if (!ctx) return;

  const cookies = parseCookies(req);
  const refreshToken = unsealCookieValue(cookies[REFRESH_COOKIE_NAME], secret);
  if (!refreshToken) {
    return sendJson(res, 401, { error: 'MISSING_DRIVE_TOKEN', message: 'Hãy đăng nhập lại Google để cấp quyền Drive.' });
  }

  const body = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID || '',
    client_secret: process.env.GOOGLE_CLIENT_SECRET || '',
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  });
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const data = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !data.access_token) {
    return sendJson(res, 401, { error: data.error || 'REFRESH_FAILED', message: 'Phiên Google Drive đã hết hạn.' });
  }
  return sendJson(res, 200, {
    accessToken: data.access_token,
    expiresIn: Number(data.expires_in || 3600),
  });
}
