import { getControlPlaneStore } from '../lib/store.js';
import { getSessionContext, sendJson } from '../lib/http.js';
import { signEntitlementToken } from '../lib/session.js';

export default async function handler(req, res) {
  try {
    const store = getControlPlaneStore();
    const policy = await store.getPolicy();
    const ctx = await getSessionContext(req, store);
    if (!ctx) {
      return sendJson(res, 200, { signedIn: false, registrationPolicy: policy });
    }
    const { user, session } = ctx;
    const entitlementPayload = {
      uid: user.id,
      email: user.email,
      role: user.role,
      status: user.status,
      permissions: user.effective_permissions,
      iat: Date.now(),
      exp: Date.now() + 7 * 86400_000,
    };
    const entitlementToken = signEntitlementToken(entitlementPayload, process.env.ENTITLEMENT_PRIVATE_KEY_PEM);
    return sendJson(res, 200, {
      signedIn: true,
      sessionId: session.session_id,
      user: {
        id: user.id,
        email: user.email,
        displayName: user.display_name,
        avatarUrl: user.avatar_url,
        role: user.role,
        roleLabel: user.role_label,
        status: user.status,
      },
      permissions: user.effective_permissions,
      canAccessAdmin: Boolean(user.effective_permissions['admin.users.read']),
      canAccessDevTools: Boolean(user.effective_permissions['dev.logs_and_metrics']),
      registrationPolicy: policy,
      entitlementToken,
    });
  } catch (err) {
    return sendJson(res, 500, {
      signedIn: false,
      error: 'ME_QUERY_FAILED',
      message: err?.message || 'Database error',
    });
  }
}
