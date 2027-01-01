import { getControlPlaneStore } from '../../lib/store.js';
import { maskIp, safeEqual, sealCookieValue, signSessionCookie, unsealCookieValue } from '../../lib/session.js';
import {
  OAUTH_STATE_COOKIE_NAME,
  REFRESH_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  isSecureRequest,
  parseCookies,
  redirect,
  serializeCookie,
} from '../../lib/http.js';

export default async function handler(req, res) {
  const secret = process.env.SESSION_SECRET || 'dev-fallback-secret';
  const baseUrl = (process.env.APP_BASE_URL || `https://${req.headers.host}`).replace(/\/+$/, '');
  const redirectUri = `${baseUrl}/api/oauth/callback`;
  const urlObj = new URL(req.url, baseUrl);
  const secure = isSecureRequest(req);
  const clearOauthCookie = serializeCookie(OAUTH_STATE_COOKIE_NAME, '', { maxAge: 0, httpOnly: true, secure });

  const errParam = urlObj.searchParams.get('error');
  const code = urlObj.searchParams.get('code');
  const returnedState = urlObj.searchParams.get('state');
  if (errParam || !code) {
    return redirect(res, `/?authError=${encodeURIComponent(errParam || 'missing_code')}`, [clearOauthCookie]);
  }

  const cookies = parseCookies(req);
  const stateJson = unsealCookieValue(cookies[OAUTH_STATE_COOKIE_NAME], secret);
  if (!stateJson) {
    return redirect(res, '/?authError=oauth_state_expired', [clearOauthCookie]);
  }
  let stateData;
  try {
    stateData = JSON.parse(stateJson);
  } catch {
    return redirect(res, '/?authError=oauth_state_invalid', [clearOauthCookie]);
  }
  if (!safeEqual(stateData.state, returnedState)) {
    return redirect(res, '/?authError=oauth_state_mismatch', [clearOauthCookie]);
  }

  const tokenBody = new URLSearchParams({
    code,
    client_id: process.env.GOOGLE_CLIENT_ID || '',
    client_secret: process.env.GOOGLE_CLIENT_SECRET || '',
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
    code_verifier: stateData.codeVerifier,
  });
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: tokenBody.toString(),
  });
  const tokens = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokens.access_token) {
    return redirect(res, `/?authError=${encodeURIComponent(tokens.error || 'token_exchange_failed')}`, [clearOauthCookie]);
  }

  const infoRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });
  const info = await infoRes.json().catch(() => ({}));
  if (!infoRes.ok || !info.email) {
    return redirect(res, '/?authError=userinfo_failed', [clearOauthCookie]);
  }

  const store = getControlPlaneStore();
  let user;
  try {
    user = await store.upsertGoogleUser({
      googleSub: info.sub || null,
      email: info.email,
      displayName: info.name || info.email.split('@')[0],
      avatarUrl: info.picture || null,
      inviteCode: stateData.inviteCode || '',
      superAdminEmail: process.env.SUPER_ADMIN_EMAIL || '',
    });
  } catch (err) {
    return redirect(res, `/?authError=${encodeURIComponent(err.message || 'registration_blocked')}`, [clearOauthCookie]);
  }

  if (user.status === 'SUSPENDED' || user.status === 'BANNED') {
    return redirect(res, '/?authError=account_suspended', [clearOauthCookie]);
  }

  const ua = String(req.headers['user-agent'] || 'Browser').slice(0, 80);
  const ip = maskIp(req.headers['x-forwarded-for']?.split(',')[0] || req.socket?.remoteAddress || '');
  const sess = await store.createSession(user.id, {
    platform: stateData.platform || 'WEB',
    deviceName: ua,
    appVersion: '2.0.0',
    ipMasked: ip,
  });

  const sessionToken = signSessionCookie(
    { uid: user.id, sid: sess.session_id, exp: Date.now() + 30 * 86400_000 },
    secret
  );
  const outCookies = [
    clearOauthCookie,
    serializeCookie(SESSION_COOKIE_NAME, sessionToken, { maxAge: 30 * 86400, httpOnly: true, secure, sameSite: 'Lax' }),
  ];
  if (tokens.refresh_token) {
    outCookies.push(
      serializeCookie(REFRESH_COOKIE_NAME, sealCookieValue(tokens.refresh_token, secret), {
        maxAge: 30 * 86400,
        httpOnly: true,
        secure,
        sameSite: 'Lax',
      })
    );
  }
  return redirect(res, user.status === 'PENDING' ? '/?status=pending' : '/', outCookies);
}
