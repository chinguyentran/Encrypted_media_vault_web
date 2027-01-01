import { sendJson } from '../lib/http.js';

export default async function handler(_req, res) {
  return sendJson(res, 200, {
    ok: true,
    service: 'emv-web-control-plane',
    databaseConfigured: Boolean(process.env.DATABASE_URL),
    oauthConfigured: Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
    entitlementSigningConfigured: Boolean(process.env.ENTITLEMENT_PRIVATE_KEY_PEM),
    timestamp: new Date().toISOString(),
  });
}
