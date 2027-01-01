/**
 * @fileoverview Helper HTTP / Cookie / Auth cho Vercel Serverless Functions.
 */

import { verifySessionCookie } from './session.js';

export const SESSION_COOKIE_NAME = 'emv_session';
export const REFRESH_COOKIE_NAME = 'emv_gtok';
export const OAUTH_STATE_COOKIE_NAME = 'emv_oauth_state';

export function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(body);
}

export function redirect(res, location, cookies = []) {
  res.statusCode = 302;
  if (cookies.length) res.setHeader('Set-Cookie', cookies);
  res.setHeader('Location', location);
  res.setHeader('Cache-Control', 'no-store');
  res.end();
}

export function parseCookies(req) {
  const out = {};
  const raw = req.headers?.cookie || '';
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

export function serializeCookie(name, value, { maxAge = 0, path = '/', httpOnly = true, secure = true, sameSite = 'Lax' } = {}) {
  const bits = [`${name}=${encodeURIComponent(value)}`, `Path=${path}`, `Max-Age=${maxAge}`, `SameSite=${sameSite}`];
  if (httpOnly) bits.push('HttpOnly');
  if (secure) bits.push('Secure');
  return bits.join('; ');
}

export function isSecureRequest(req) {
  const proto = req.headers?.['x-forwarded-proto'] || '';
  const host = req.headers?.host || '';
  if (proto === 'https') return true;
  if (host.startsWith('localhost') || host.startsWith('127.0.0.1')) return false;
  return true;
}

export async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  const chunks = [];
  for await (const ch of req) chunks.push(ch);
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text);
}

export async function getSessionContext(req, store, secret = process.env.SESSION_SECRET || 'dev-fallback-secret') {
  const authHeader = req.headers?.authorization || '';
  const cookies = parseCookies(req);
  const rawToken = authHeader.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : cookies[SESSION_COOKIE_NAME] || '';
  if (!rawToken) return null;

  const claims = verifySessionCookie(rawToken, secret);
  if (!claims?.uid || !claims?.sid) return null;
  const sess = await store.getActiveSession(claims.sid);
  if (!sess) return null;
  const user = await store.findUserById(claims.uid);
  if (!user || user.status === 'SUSPENDED' || user.status === 'BANNED') return null;
  return { user, session: sess, claims };
}

export async function requireAuth(req, res, store, secret) {
  const ctx = await getSessionContext(req, store, secret);
  if (!ctx) {
    sendJson(res, 401, { error: 'UNAUTHENTICATED', message: 'Vui lòng đăng nhập Google để tiếp tục.' });
    return null;
  }
  return ctx;
}

export function requirePermission(ctx, res, permKey) {
  if (!ctx?.user?.effective_permissions?.[permKey]) {
    sendJson(res, 403, { error: 'AUTH_FORBIDDEN_PERMISSION', message: `Thiếu quyền "${permKey}"` });
    return false;
  }
  return true;
}
