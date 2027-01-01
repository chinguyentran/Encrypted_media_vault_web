/**
 * @fileoverview Tầng dữ liệu Control Plane (SRS-25):
 * - PostgresStore: kết nối Supabase/Neon Postgres qua `pg.Pool` (DATABASE_URL).
 * - InMemoryControlPlaneStore: dùng cho Unit Test & xem trước không cần Postgres.
 */

import crypto from 'node:crypto';
import pg from 'pg';
import {
  PERMISSIONS,
  REGISTRATION_POLICIES,
  ROLE_LABELS,
  ROLES,
  USER_STATUSES,
  computeEffectivePermissions,
} from './rbac.js';

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function hydrateUser(row, overrides = {}) {
  if (!row) return null;
  return {
    id: row.id,
    google_sub: row.google_sub || null,
    email: row.email,
    display_name: row.display_name || row.email.split('@')[0],
    avatar_url: row.avatar_url || null,
    role: row.role,
    role_label: ROLE_LABELS[row.role] || row.role,
    status: row.status,
    note: row.note || '',
    overrides,
    effective_permissions: computeEffectivePermissions(row.role, overrides),
    created_at: row.created_at,
    last_seen_at: row.last_seen_at,
    updated_at: row.updated_at,
  };
}

export class InMemoryControlPlaneStore {
  #users = new Map();
  #perms = new Map();
  #sessions = new Map();
  #invites = new Map();
  #flags = new Map();
  #audits = [];
  #policy = 'OPEN';
  #auditSeq = 1;

  #writeAudit(actor, action, target = null, beforeObj = null, afterObj = null) {
    this.#audits.unshift({
      id: this.#auditSeq++,
      actor_user_id: actor?.id || null,
      actor_email: actor?.email || 'system',
      action,
      target_user_id: target?.id || null,
      target_email: target?.email || null,
      before: beforeObj,
      after: afterObj,
      created_at: new Date().toISOString(),
    });
  }

  async getPolicy() {
    return this.#policy;
  }

  async setPolicy(actor, policy) {
    const next = String(policy || '').toUpperCase();
    if (!REGISTRATION_POLICIES.includes(next)) {
      throw new Error(`INVALID_POLICY: ${policy}`);
    }
    const prev = this.#policy;
    this.#policy = next;
    this.#writeAudit(actor, 'POLICY_CHANGE', null, { policy: prev }, { policy: next });
    return { policy: next };
  }

  async findUserByEmail(email) {
    const clean = normalizeEmail(email);
    for (const u of this.#users.values()) {
      if (u.email === clean) return hydrateUser(u, { ...(this.#perms.get(u.id) || {}) });
    }
    return null;
  }

  async findUserById(id) {
    const u = this.#users.get(id);
    return u ? hydrateUser(u, { ...(this.#perms.get(u.id) || {}) }) : null;
  }

  async upsertGoogleUser({ googleSub, email, displayName, avatarUrl, inviteCode = '', superAdminEmail = '' }) {
    const clean = normalizeEmail(email);
    if (!clean) throw new Error('ACCOUNT_EMAIL_REQUIRED');
    const existing = await this.findUserByEmail(clean);
    const now = new Date().toISOString();

    if (existing) {
      const raw = this.#users.get(existing.id);
      raw.google_sub = googleSub || raw.google_sub;
      raw.display_name = displayName || raw.display_name;
      raw.avatar_url = avatarUrl || raw.avatar_url;
      raw.last_seen_at = now;
      raw.updated_at = now;
      return hydrateUser(raw, { ...(this.#perms.get(raw.id) || {}) });
    }

    const isOwner = this.#users.size === 0 || (superAdminEmail && clean === normalizeEmail(superAdminEmail));
    let role = isOwner ? 'SUPER_ADMIN' : 'USER';
    let status = 'ACTIVE';

    if (!isOwner) {
      if (this.#policy === 'WHITELIST') {
        throw new Error('REGISTRATION_WHITELIST_ONLY: Email chưa có trong danh sách được phép');
      }
      if (this.#policy === 'INVITE_ONLY') {
        const inv = this.#invites.get(String(inviteCode || '').trim().toUpperCase());
        const expired = inv?.expires_at && Date.now() > Date.parse(inv.expires_at);
        if (!inv || inv.revoked_at || expired || inv.used_count >= inv.max_uses) {
          throw new Error('INVITE_CODE_INVALID: Mã mời không hợp lệ hoặc đã hết lượt');
        }
        inv.used_count += 1;
        role = inv.assigned_role || 'USER';
      } else if (this.#policy === 'APPROVAL') {
        status = 'PENDING';
      }
    }

    const id = crypto.randomUUID();
    const row = {
      id,
      google_sub: googleSub || null,
      email: clean,
      display_name: displayName || clean.split('@')[0],
      avatar_url: avatarUrl || null,
      role,
      status,
      note: '',
      created_at: now,
      last_seen_at: now,
      updated_at: now,
    };
    this.#users.set(id, row);
    this.#perms.set(id, {});
    return hydrateUser(row, {});
  }

  async createSession(userId, { platform = 'WEB', deviceName = 'Browser', appVersion = '2.0.0', ipMasked = '' } = {}) {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const sess = {
      session_id: id,
      user_id: userId,
      platform,
      device_name: deviceName,
      app_version: appVersion,
      ip_masked: ipMasked,
      revoked_at: null,
      created_at: now,
      last_active_at: now,
    };
    this.#sessions.set(id, sess);
    return sess;
  }

  async getActiveSession(sessionId) {
    const s = this.#sessions.get(sessionId);
    if (!s || s.revoked_at) return null;
    s.last_active_at = new Date().toISOString();
    return s;
  }

  async listUserSessions(userId) {
    return [...this.#sessions.values()]
      .filter((s) => s.user_id === userId && !s.revoked_at)
      .sort((a, b) => (a.last_active_at < b.last_active_at ? 1 : -1));
  }

  async revokeSession(userId, sessionId) {
    const s = this.#sessions.get(sessionId);
    if (!s || s.user_id !== userId) return false;
    s.revoked_at = new Date().toISOString();
    return true;
  }

  async revokeAllUserSessions(userId) {
    const now = new Date().toISOString();
    let count = 0;
    for (const s of this.#sessions.values()) {
      if (s.user_id === userId && !s.revoked_at) {
        s.revoked_at = now;
        count += 1;
      }
    }
    return count;
  }

  async getAdminOverview() {
    const all = [...this.#users.values()];
    const activeSessions = [...this.#sessions.values()].filter((s) => !s.revoked_at);
    return {
      totalUsers: all.length,
      activeUsers: all.filter((u) => u.status === 'ACTIVE').length,
      pendingUsers: all.filter((u) => u.status === 'PENDING').length,
      suspendedUsers: all.filter((u) => u.status === 'SUSPENDED' || u.status === 'BANNED').length,
      activeSessions: activeSessions.length,
      desktopSessions: activeSessions.filter((s) => s.platform === 'DESKTOP').length,
      webSessions: activeSessions.filter((s) => s.platform === 'WEB').length,
      inviteCount: [...this.#invites.values()].filter((i) => !i.revoked_at).length,
      auditCount: this.#audits.length,
      registrationPolicy: this.#policy,
    };
  }

  async listUsers({ search = '', role = '', status = '' } = {}) {
    const q = String(search || '').trim().toLowerCase();
    return [...this.#users.values()]
      .filter((u) => (!role || u.role === role) && (!status || u.status === status))
      .filter((u) => !q || u.email.includes(q) || u.display_name.toLowerCase().includes(q))
      .map((u) => hydrateUser(u, { ...(this.#perms.get(u.id) || {}) }));
  }

  async adminUpsertUser(actor, { email, displayName = '', role = 'USER', status = 'ACTIVE', note = '' }) {
    const clean = normalizeEmail(email);
    if (!clean || !clean.includes('@')) throw new Error('INVALID_EMAIL');
    if (!ROLES.includes(role)) throw new Error('INVALID_ROLE');
    if (!USER_STATUSES.includes(status)) throw new Error('INVALID_STATUS');
    const existing = await this.findUserByEmail(clean);
    const now = new Date().toISOString();
    if (existing) {
      const raw = this.#users.get(existing.id);
      const before = { role: raw.role, status: raw.status };
      raw.display_name = displayName || raw.display_name;
      raw.role = role;
      raw.status = status;
      raw.note = note;
      raw.updated_at = now;
      this.#writeAudit(actor, 'USER_UPDATE', raw, before, { role, status, note });
      return hydrateUser(raw, { ...(this.#perms.get(raw.id) || {}) });
    }
    const id = crypto.randomUUID();
    const row = {
      id,
      google_sub: null,
      email: clean,
      display_name: displayName || clean.split('@')[0],
      avatar_url: null,
      role,
      status,
      note,
      created_at: now,
      last_seen_at: now,
      updated_at: now,
    };
    this.#users.set(id, row);
    this.#perms.set(id, {});
    this.#writeAudit(actor, 'USER_CREATE', row, null, { role, status, note });
    return hydrateUser(row, {});
  }

  async adminUpdateUser(actor, userId, { role, status, note } = {}) {
    const raw = this.#users.get(userId);
    if (!raw) throw new Error('USER_NOT_FOUND');
    const nextRole = role !== undefined ? role : raw.role;
    const nextStatus = status !== undefined ? status : raw.status;
    const nextNote = note !== undefined ? String(note) : raw.note;
    if (!ROLES.includes(nextRole)) throw new Error('INVALID_ROLE');
    if (!USER_STATUSES.includes(nextStatus)) throw new Error('INVALID_STATUS');

    if (
      raw.role === 'SUPER_ADMIN' &&
      raw.status === 'ACTIVE' &&
      (nextRole !== 'SUPER_ADMIN' || nextStatus !== 'ACTIVE')
    ) {
      const others = [...this.#users.values()].filter(
        (u) => u.id !== raw.id && u.role === 'SUPER_ADMIN' && u.status === 'ACTIVE'
      );
      if (others.length === 0) {
        throw new Error('CANNOT_DEMOTE_LAST_SUPER_ADMIN');
      }
    }

    const before = { role: raw.role, status: raw.status, note: raw.note };
    raw.role = nextRole;
    raw.status = nextStatus;
    raw.note = nextNote;
    raw.updated_at = new Date().toISOString();
    if (nextStatus === 'SUSPENDED' || nextStatus === 'BANNED') {
      await this.revokeAllUserSessions(raw.id);
    }
    this.#writeAudit(actor, 'USER_UPDATE', raw, before, { role: nextRole, status: nextStatus, note: nextNote });
    return hydrateUser(raw, { ...(this.#perms.get(raw.id) || {}) });
  }

  async adminSetPermissionOverride(actor, userId, permKey, granted) {
    if (!PERMISSIONS.includes(permKey)) throw new Error('INVALID_PERMISSION');
    const raw = this.#users.get(userId);
    if (!raw) throw new Error('USER_NOT_FOUND');
    const map = this.#perms.get(userId) || {};
    const before = Object.prototype.hasOwnProperty.call(map, permKey) ? map[permKey] : null;
    if (granted === null || granted === undefined) delete map[permKey];
    else map[permKey] = Boolean(granted);
    this.#perms.set(userId, map);
    this.#writeAudit(actor, 'PERMISSION_OVERRIDE', raw, { [permKey]: before }, { [permKey]: granted ?? null });
    return hydrateUser(raw, { ...map });
  }

  async listInvites() {
    return [...this.#invites.values()].filter((i) => !i.revoked_at);
  }

  async createInvite(actor, { assignedRole = 'USER', maxUses = 1, expiresInDays = 7, note = '' } = {}) {
    if (!ROLES.includes(assignedRole)) throw new Error('INVALID_ROLE');
    const code = `EMV-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    const inv = {
      code,
      assigned_role: assignedRole,
      max_uses: Math.max(1, Number(maxUses) || 1),
      used_count: 0,
      expires_at: expiresInDays > 0 ? new Date(Date.now() + expiresInDays * 86400_000).toISOString() : null,
      created_by: actor?.id || null,
      note: String(note || ''),
      revoked_at: null,
      created_at: new Date().toISOString(),
    };
    this.#invites.set(code, inv);
    this.#writeAudit(actor, 'INVITE_CREATE', null, null, { code, assignedRole, maxUses: inv.max_uses });
    return inv;
  }

  async revokeInvite(actor, code) {
    const key = String(code || '').trim().toUpperCase();
    const inv = this.#invites.get(key);
    if (!inv) return false;
    inv.revoked_at = new Date().toISOString();
    this.#writeAudit(actor, 'INVITE_REVOKE', null, { code: key }, { revoked: true });
    return true;
  }

  async listFeatureFlags() {
    return [...this.#flags.values()];
  }

  async upsertFeatureFlag(actor, flag) {
    const key = String(flag.flag_key || '').trim();
    if (!key) throw new Error('INVALID_FLAG');
    const next = {
      flag_key: key,
      enabled_global: Boolean(flag.enabled_global),
      allowed_roles: Array.isArray(flag.allowed_roles) ? flag.allowed_roles : [],
      min_app_version: flag.min_app_version || '2.0.0',
      payload_json: flag.payload_json || {},
      updated_at: new Date().toISOString(),
    };
    this.#flags.set(key, next);
    this.#writeAudit(actor, 'FLAG_UPDATE', null, null, next);
    return next;
  }

  async listAuditLogs(limit = 50) {
    return this.#audits.slice(0, Math.max(1, Math.min(200, Number(limit) || 50)));
  }
}

export function buildPgPoolConfig(connectionString) {
  let cleanUrl = String(connectionString || '').trim();
  let sslDisabled = cleanUrl.includes('localhost') || cleanUrl.includes('127.0.0.1');
  try {
    const u = new URL(cleanUrl);
    const mode = (u.searchParams.get('sslmode') || '').toLowerCase();
    if (mode === 'disable') {
      sslDisabled = true;
    }
    // pg-connection-string ghi đè config.ssl = {} (rejectUnauthorized: true) khi URL có ?sslmode=require,
    // làm Node TLS từ chối chuỗi chứng chỉ của Supabase Transaction Pooler.
    if (!u.searchParams.has('sslrootcert')) {
      u.searchParams.delete('sslmode');
      u.searchParams.delete('ssl');
      cleanUrl = u.toString();
    }
  } catch {
    // Giữ nguyên cleanUrl nếu là socket path không chuẩn URL
  }
  return {
    connectionString: cleanUrl,
    max: 5,
    idleTimeoutMillis: 15_000,
    connectionTimeoutMillis: 10_000,
    ssl: sslDisabled ? false : { rejectUnauthorized: false },
  };
}

export class PostgresControlPlaneStore {
  constructor(connectionString) {
    this.pool = new pg.Pool(buildPgPoolConfig(connectionString));
  }

  async #getOverridesMap(userId) {
    const res = await this.pool.query(
      `SELECT permission_key, granted FROM user_permissions
       WHERE user_id = $1 AND (expires_at IS NULL OR expires_at > NOW())`,
      [userId]
    );
    const map = {};
    for (const r of res.rows) map[r.permission_key] = Boolean(r.granted);
    return map;
  }

  async #writeAudit(actor, action, target = null, beforeObj = null, afterObj = null) {
    await this.pool.query(
      `INSERT INTO admin_audit_logs (actor_user_id, actor_email, action, target_user_id, target_email, before_json, after_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        actor?.id || null,
        actor?.email || 'system',
        action,
        target?.id || null,
        target?.email || null,
        beforeObj ? JSON.stringify(beforeObj) : null,
        afterObj ? JSON.stringify(afterObj) : null,
      ]
    );
  }

  async getPolicy() {
    const res = await this.pool.query(`SELECT value FROM system_settings WHERE key = 'registration_policy'`);
    const v = res.rows[0]?.value;
    return REGISTRATION_POLICIES.includes(v) ? v : 'OPEN';
  }

  async setPolicy(actor, policy) {
    const next = String(policy || '').toUpperCase();
    if (!REGISTRATION_POLICIES.includes(next)) throw new Error(`INVALID_POLICY: ${policy}`);
    const prev = await this.getPolicy();
    await this.pool.query(
      `INSERT INTO system_settings (key, value, updated_at) VALUES ('registration_policy', $1, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [next]
    );
    await this.#writeAudit(actor, 'POLICY_CHANGE', null, { policy: prev }, { policy: next });
    return { policy: next };
  }

  async findUserByEmail(email) {
    const res = await this.pool.query(`SELECT * FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1`, [
      normalizeEmail(email),
    ]);
    const row = res.rows[0];
    if (!row) return null;
    return hydrateUser(row, await this.#getOverridesMap(row.id));
  }

  async findUserById(id) {
    const res = await this.pool.query(`SELECT * FROM users WHERE id = $1 LIMIT 1`, [id]);
    const row = res.rows[0];
    if (!row) return null;
    return hydrateUser(row, await this.#getOverridesMap(row.id));
  }

  async upsertGoogleUser({ googleSub, email, displayName, avatarUrl, inviteCode = '', superAdminEmail = '' }) {
    const clean = normalizeEmail(email);
    const existing = await this.findUserByEmail(clean);
    if (existing) {
      const upd = await this.pool.query(
        `UPDATE users SET google_sub = COALESCE($1, google_sub), display_name = COALESCE($2, display_name),
         avatar_url = COALESCE($3, avatar_url), last_seen_at = NOW(), updated_at = NOW()
         WHERE id = $4 RETURNING *`,
        [googleSub, displayName, avatarUrl, existing.id]
      );
      return hydrateUser(upd.rows[0], await this.#getOverridesMap(existing.id));
    }

    const cntRes = await this.pool.query(`SELECT COUNT(*)::int AS cnt FROM users`);
    const isOwner = cntRes.rows[0].cnt === 0 || (superAdminEmail && clean === normalizeEmail(superAdminEmail));
    const policy = await this.getPolicy();
    let role = isOwner ? 'SUPER_ADMIN' : 'USER';
    let status = 'ACTIVE';

    if (!isOwner) {
      if (policy === 'WHITELIST') {
        throw new Error('REGISTRATION_WHITELIST_ONLY: Email chưa có trong danh sách được phép');
      }
      if (policy === 'INVITE_ONLY') {
        const cleanCode = String(inviteCode || '').trim().toUpperCase();
        const invRes = await this.pool.query(
          `UPDATE invite_codes SET used_count = used_count + 1
           WHERE code = $1 AND revoked_at IS NULL AND used_count < max_uses
             AND (expires_at IS NULL OR expires_at > NOW())
           RETURNING *`,
          [cleanCode]
        );
        if (!invRes.rows[0]) {
          throw new Error('INVITE_CODE_INVALID: Mã mời không hợp lệ hoặc đã hết lượt');
        }
        role = invRes.rows[0].assigned_role || 'USER';
      } else if (policy === 'APPROVAL') {
        status = 'PENDING';
      }
    }

    const ins = await this.pool.query(
      `INSERT INTO users (google_sub, email, display_name, avatar_url, role, status)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [googleSub, clean, displayName || clean.split('@')[0], avatarUrl, role, status]
    );
    return hydrateUser(ins.rows[0], {});
  }

  async createSession(userId, { platform = 'WEB', deviceName = 'Browser', appVersion = '2.0.0', ipMasked = '' } = {}) {
    const res = await this.pool.query(
      `INSERT INTO user_sessions (user_id, platform, device_name, app_version, ip_masked)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [userId, platform, deviceName, appVersion, ipMasked]
    );
    return res.rows[0];
  }

  async getActiveSession(sessionId) {
    const res = await this.pool.query(
      `UPDATE user_sessions SET last_active_at = NOW()
       WHERE session_id = $1 AND revoked_at IS NULL RETURNING *`,
      [sessionId]
    );
    return res.rows[0] || null;
  }

  async listUserSessions(userId) {
    const res = await this.pool.query(
      `SELECT * FROM user_sessions WHERE user_id = $1 AND revoked_at IS NULL ORDER BY last_active_at DESC`,
      [userId]
    );
    return res.rows;
  }

  async revokeSession(userId, sessionId) {
    const res = await this.pool.query(
      `UPDATE user_sessions SET revoked_at = NOW() WHERE user_id = $1 AND session_id = $2 AND revoked_at IS NULL`,
      [userId, sessionId]
    );
    return res.rowCount > 0;
  }

  async revokeAllUserSessions(userId) {
    const res = await this.pool.query(
      `UPDATE user_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL`,
      [userId]
    );
    return res.rowCount;
  }

  async getAdminOverview() {
    const [uRes, sRes, iRes, aRes, policy] = await Promise.all([
      this.pool.query(
        `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE status = 'ACTIVE')::int AS active,
                COUNT(*) FILTER (WHERE status = 'PENDING')::int AS pending,
                COUNT(*) FILTER (WHERE status IN ('SUSPENDED', 'BANNED'))::int AS suspended
         FROM users`
      ),
      this.pool.query(
        `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE platform = 'DESKTOP')::int AS desktop,
                COUNT(*) FILTER (WHERE platform = 'WEB')::int AS web
         FROM user_sessions WHERE revoked_at IS NULL`
      ),
      this.pool.query(`SELECT COUNT(*)::int AS cnt FROM invite_codes WHERE revoked_at IS NULL`),
      this.pool.query(`SELECT COUNT(*)::int AS cnt FROM admin_audit_logs`),
      this.getPolicy(),
    ]);
    return {
      totalUsers: uRes.rows[0].total,
      activeUsers: uRes.rows[0].active,
      pendingUsers: uRes.rows[0].pending,
      suspendedUsers: uRes.rows[0].suspended,
      activeSessions: sRes.rows[0].total,
      desktopSessions: sRes.rows[0].desktop,
      webSessions: sRes.rows[0].web,
      inviteCount: iRes.rows[0].cnt,
      auditCount: aRes.rows[0].cnt,
      registrationPolicy: policy,
    };
  }

  async listUsers({ search = '', role = '', status = '' } = {}) {
    const conds = ['1=1'];
    const vals = [];
    if (role && ROLES.includes(role)) {
      vals.push(role);
      conds.push(`role = $${vals.length}`);
    }
    if (status && USER_STATUSES.includes(status)) {
      vals.push(status);
      conds.push(`status = $${vals.length}`);
    }
    if (search && String(search).trim()) {
      vals.push(`%${String(search).trim().toLowerCase()}%`);
      conds.push(`(LOWER(email) LIKE $${vals.length} OR LOWER(display_name) LIKE $${vals.length})`);
    }
    const res = await this.pool.query(
      `SELECT * FROM users WHERE ${conds.join(' AND ')} ORDER BY created_at ASC`,
      vals
    );
    const out = [];
    for (const r of res.rows) {
      out.push(hydrateUser(r, await this.#getOverridesMap(r.id)));
    }
    return out;
  }

  async adminUpsertUser(actor, { email, displayName = '', role = 'USER', status = 'ACTIVE', note = '' }) {
    const clean = normalizeEmail(email);
    if (!clean || !clean.includes('@')) throw new Error('INVALID_EMAIL');
    if (!ROLES.includes(role)) throw new Error('INVALID_ROLE');
    if (!USER_STATUSES.includes(status)) throw new Error('INVALID_STATUS');
    const before = await this.findUserByEmail(clean);
    const res = await this.pool.query(
      `INSERT INTO users (email, display_name, role, status, note)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (email) DO UPDATE SET
         display_name = EXCLUDED.display_name,
         role = EXCLUDED.role,
         status = EXCLUDED.status,
         note = EXCLUDED.note,
         updated_at = NOW()
       RETURNING *`,
      [clean, displayName || clean.split('@')[0], role, status, note]
    );
    const row = res.rows[0];
    await this.#writeAudit(
      actor,
      before ? 'USER_UPDATE' : 'USER_CREATE',
      row,
      before ? { role: before.role, status: before.status } : null,
      { role: row.role, status: row.status, note: row.note }
    );
    return hydrateUser(row, await this.#getOverridesMap(row.id));
  }

  async adminUpdateUser(actor, userId, { role, status, note } = {}) {
    const cur = await this.findUserById(userId);
    if (!cur) throw new Error('USER_NOT_FOUND');
    const nextRole = role !== undefined ? role : cur.role;
    const nextStatus = status !== undefined ? status : cur.status;
    const nextNote = note !== undefined ? String(note) : cur.note;
    if (!ROLES.includes(nextRole)) throw new Error('INVALID_ROLE');
    if (!USER_STATUSES.includes(nextStatus)) throw new Error('INVALID_STATUS');

    if (
      cur.role === 'SUPER_ADMIN' &&
      cur.status === 'ACTIVE' &&
      (nextRole !== 'SUPER_ADMIN' || nextStatus !== 'ACTIVE')
    ) {
      const cnt = await this.pool.query(
        `SELECT COUNT(*)::int AS cnt FROM users WHERE role = 'SUPER_ADMIN' AND status = 'ACTIVE' AND id != $1`,
        [cur.id]
      );
      if (cnt.rows[0].cnt === 0) throw new Error('CANNOT_DEMOTE_LAST_SUPER_ADMIN');
    }

    const res = await this.pool.query(
      `UPDATE users SET role = $1, status = $2, note = $3, updated_at = NOW() WHERE id = $4 RETURNING *`,
      [nextRole, nextStatus, nextNote, cur.id]
    );
    if (nextStatus === 'SUSPENDED' || nextStatus === 'BANNED') {
      await this.revokeAllUserSessions(cur.id);
    }
    await this.#writeAudit(
      actor,
      'USER_UPDATE',
      res.rows[0],
      { role: cur.role, status: cur.status, note: cur.note },
      { role: nextRole, status: nextStatus, note: nextNote }
    );
    return hydrateUser(res.rows[0], await this.#getOverridesMap(cur.id));
  }

  async adminSetPermissionOverride(actor, userId, permKey, granted) {
    if (!PERMISSIONS.includes(permKey)) throw new Error('INVALID_PERMISSION');
    const cur = await this.findUserById(userId);
    if (!cur) throw new Error('USER_NOT_FOUND');
    const before = Object.prototype.hasOwnProperty.call(cur.overrides, permKey) ? cur.overrides[permKey] : null;
    if (granted === null || granted === undefined) {
      await this.pool.query(`DELETE FROM user_permissions WHERE user_id = $1 AND permission_key = $2`, [userId, permKey]);
    } else {
      await this.pool.query(
        `INSERT INTO user_permissions (user_id, permission_key, granted, granted_by, updated_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (user_id, permission_key) DO UPDATE SET granted = EXCLUDED.granted, granted_by = EXCLUDED.granted_by, updated_at = NOW()`,
        [userId, permKey, Boolean(granted), actor?.id || null]
      );
    }
    await this.#writeAudit(actor, 'PERMISSION_OVERRIDE', cur, { [permKey]: before }, { [permKey]: granted ?? null });
    return this.findUserById(userId);
  }

  async listInvites() {
    const res = await this.pool.query(`SELECT * FROM invite_codes WHERE revoked_at IS NULL ORDER BY created_at DESC`);
    return res.rows;
  }

  async createInvite(actor, { assignedRole = 'USER', maxUses = 1, expiresInDays = 7, note = '' } = {}) {
    if (!ROLES.includes(assignedRole)) throw new Error('INVALID_ROLE');
    const code = `EMV-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    const expiresAt = expiresInDays > 0 ? new Date(Date.now() + expiresInDays * 86400_000).toISOString() : null;
    const res = await this.pool.query(
      `INSERT INTO invite_codes (code, assigned_role, max_uses, expires_at, created_by, note)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [code, assignedRole, Math.max(1, Number(maxUses) || 1), expiresAt, actor?.id || null, String(note || '')]
    );
    await this.#writeAudit(actor, 'INVITE_CREATE', null, null, { code, assignedRole, maxUses: res.rows[0].max_uses });
    return res.rows[0];
  }

  async revokeInvite(actor, code) {
    const key = String(code || '').trim().toUpperCase();
    const res = await this.pool.query(
      `UPDATE invite_codes SET revoked_at = NOW() WHERE code = $1 AND revoked_at IS NULL`,
      [key]
    );
    if (res.rowCount > 0) await this.#writeAudit(actor, 'INVITE_REVOKE', null, { code: key }, { revoked: true });
    return res.rowCount > 0;
  }

  async listFeatureFlags() {
    const res = await this.pool.query(`SELECT * FROM feature_flags ORDER BY flag_key ASC`);
    return res.rows;
  }

  async upsertFeatureFlag(actor, flag) {
    const res = await this.pool.query(
      `INSERT INTO feature_flags (flag_key, enabled_global, allowed_roles, min_app_version, payload_json, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (flag_key) DO UPDATE SET enabled_global = EXCLUDED.enabled_global, allowed_roles = EXCLUDED.allowed_roles,
         min_app_version = EXCLUDED.min_app_version, payload_json = EXCLUDED.payload_json, updated_at = NOW()
       RETURNING *`,
      [
        flag.flag_key,
        Boolean(flag.enabled_global),
        JSON.stringify(flag.allowed_roles || []),
        flag.min_app_version || '2.0.0',
        JSON.stringify(flag.payload_json || {}),
      ]
    );
    await this.#writeAudit(actor, 'FLAG_UPDATE', null, null, res.rows[0]);
    return res.rows[0];
  }

  async listAuditLogs(limit = 50) {
    const res = await this.pool.query(`SELECT * FROM admin_audit_logs ORDER BY created_at DESC LIMIT $1`, [
      Math.max(1, Math.min(200, Number(limit) || 50)),
    ]);
    return res.rows.map((r) => ({ ...r, before: r.before_json, after: r.after_json }));
  }
}

let sharedStore = null;
export function getControlPlaneStore() {
  if (sharedStore) return sharedStore;
  if (process.env.DATABASE_URL) {
    sharedStore = new PostgresControlPlaneStore(process.env.DATABASE_URL);
  } else {
    sharedStore = new InMemoryControlPlaneStore();
  }
  return sharedStore;
}
