/**
 * @fileoverview Ký cookie phiên (HMAC-SHA256), mã hóa refresh_token trong HttpOnly Cookie (AES-256-GCM),
 * PKCE S256 & Signed Entitlement Token (Ed25519) cho Desktop App xác thực quyền offline.
 */

import crypto from 'node:crypto';

export function safeEqual(aStr, bStr) {
  if (!aStr || !bStr) return false;
  const a = Buffer.from(String(aStr), 'utf8');
  const b = Buffer.from(String(bStr), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function generatePkcePair() {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

function deriveSecretKey(secret, label) {
  return crypto.createHash('sha256').update(`${label}:${secret || 'dev-fallback-secret'}`).digest();
}

export function signSessionCookie(payload, secret) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', deriveSecretKey(secret, 'EMV_SESSION'))
    .update(body)
    .digest('base64url');
  return `${body}.${sig}`;
}

export function verifySessionCookie(token, secret) {
  if (!token || typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = crypto
    .createHmac('sha256', deriveSecretKey(secret, 'EMV_SESSION'))
    .update(body)
    .digest('base64url');
  if (!safeEqual(expected, sig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (parsed.exp && Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function sealCookieValue(plainText, secret) {
  const key = deriveSecretKey(secret, 'EMV_REFRESH_COOKIE');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(String(plainText), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64url')}.${tag.toString('base64url')}.${ct.toString('base64url')}`;
}

export function unsealCookieValue(sealed, secret) {
  if (!sealed || typeof sealed !== 'string') return null;
  const parts = sealed.split('.');
  if (parts.length !== 3) return null;
  try {
    const key = deriveSecretKey(secret, 'EMV_REFRESH_COOKIE');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(parts[0], 'base64url'));
    decipher.setAuthTag(Buffer.from(parts[1], 'base64url'));
    const plain = Buffer.concat([decipher.update(Buffer.from(parts[2], 'base64url')), decipher.final()]);
    return plain.toString('utf8');
  } catch {
    return null;
  }
}

export function generateEd25519KeyPair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  return {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
  };
}

export function signEntitlementToken(payload, privateKeyPem) {
  if (!privateKeyPem) return null;
  const normPem = String(privateKeyPem).replace(/\\n/g, '\n');
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.sign(null, Buffer.from(body, 'utf8'), normPem).toString('base64url');
  return `emv_ent.${body}.${sig}`;
}

export function verifyEntitlementToken(token, publicKeyPem) {
  if (!token || !publicKeyPem) return null;
  const parts = String(token).split('.');
  if (parts.length !== 3 || parts[0] !== 'emv_ent') return null;
  try {
    const normPem = String(publicKeyPem).replace(/\\n/g, '\n');
    const ok = crypto.verify(
      null,
      Buffer.from(parts[1], 'utf8'),
      normPem,
      Buffer.from(parts[2], 'base64url')
    );
    if (!ok) return null;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (payload.exp && Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

export function maskIp(ipStr) {
  const s = String(ipStr || '').trim();
  if (!s) return '';
  if (s.includes('.')) {
    const p = s.split('.');
    return p.length === 4 ? `${p[0]}.${p[1]}.${p[2]}.***` : s;
  }
  if (s.includes(':')) {
    return `${s.split(':').slice(0, 3).join(':')}:****`;
  }
  return s;
}
