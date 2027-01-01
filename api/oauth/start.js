import crypto from 'node:crypto';
import { generatePkcePair, sealCookieValue } from '../../lib/session.js';
import { OAUTH_STATE_COOKIE_NAME, isSecureRequest, redirect, sendJson, serializeCookie } from '../../lib/http.js';

export default async function handler(req, res) {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  if (!clientId) {
    return sendJson(res, 500, { error: 'OAUTH_NOT_CONFIGURED', message: 'Thiếu GOOGLE_CLIENT_ID trên Vercel.' });
  }
  const secret = process.env.SESSION_SECRET || 'dev-fallback-secret';
  const baseUrl = (process.env.APP_BASE_URL || `https://${req.headers.host}`).replace(/\/+$/, '');
  const redirectUri = `${baseUrl}/api/oauth/callback`;
  const urlObj = new URL(req.url, baseUrl);
  const inviteCode = urlObj.searchParams.get('invite') || '';
  const platform = urlObj.searchParams.get('platform') === 'desktop' ? 'DESKTOP' : 'WEB';

  const state = crypto.randomBytes(32).toString('hex');
  const { codeVerifier, codeChallenge } = generatePkcePair();
  const stateCookie = sealCookieValue(JSON.stringify({ state, codeVerifier, inviteCode, platform }), secret);

  const authParams = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    access_type: 'offline',
    prompt: 'consent',
    scope: [
      'openid',
      'https://www.googleapis.com/auth/userinfo.email',
      'https://www.googleapis.com/auth/userinfo.profile',
      'https://www.googleapis.com/auth/drive.file',
    ].join(' '),
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  });

  const secure = isSecureRequest(req);
  return redirect(
    res,
    `https://accounts.google.com/o/oauth2/v2/auth?${authParams.toString()}`,
    [serializeCookie(OAUTH_STATE_COOKIE_NAME, stateCookie, { maxAge: 600, httpOnly: true, secure, sameSite: 'Lax' })]
  );
}
