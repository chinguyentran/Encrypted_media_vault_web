/**
 * @fileoverview Ma trận RBAC dùng chung cho Vercel Control Plane & Web Console (khớp SRS-25).
 */

export const ROLES = ['SUPER_ADMIN', 'ADMIN', 'DEVELOPER', 'PRO', 'USER'];

export const ROLE_LABELS = {
  SUPER_ADMIN: 'Chủ sở hữu (Super Admin)',
  ADMIN: 'Quản trị viên',
  DEVELOPER: 'Nhà phát triển',
  PRO: 'Thành viên Pro',
  USER: 'Người dùng',
};

export const USER_STATUSES = ['ACTIVE', 'PENDING', 'SUSPENDED', 'BANNED'];

export const REGISTRATION_POLICIES = ['OPEN', 'APPROVAL', 'INVITE_ONLY', 'WHITELIST'];

export const PERMISSIONS = [
  'vault.web_access',
  'vault.multi_drive_pool',
  'vault.mirror_2x',
  'vault.lan_cast',
  'vault.gacha',
  'vault.private_decoy',
  'dev.logs_and_metrics',
  'admin.users.read',
  'admin.users.write',
  'admin.invites.manage',
  'admin.flags.manage',
  'admin.audit.read',
];

export const PERMISSION_LABELS = {
  'vault.web_access': 'Truy cập Web App (Vercel)',
  'vault.multi_drive_pool': 'Gộp nhiều tài khoản Google Drive',
  'vault.mirror_2x': 'Sao lưu nhân bản kép 2x Mirror',
  'vault.lan_cast': 'Chiếu mạng nội bộ LAN (QR)',
  'vault.gacha': 'Hòm Gacha khám phá',
  'vault.private_decoy': 'Kho Riêng tư & PIN giả Decoy',
  'dev.logs_and_metrics': 'Log kỹ thuật DEV & Startup Profiler',
  'admin.users.read': 'Xem tổng quan & danh bạ người dùng',
  'admin.users.write': 'Thêm/sửa/khóa tài khoản & phân quyền',
  'admin.invites.manage': 'Quản lý mã mời (Invite Codes)',
  'admin.flags.manage': 'Đổi chính sách đăng ký & Feature Flags',
  'admin.audit.read': 'Xem nhật ký kiểm toán quản trị',
};

export const ROLE_DEFAULT_PERMISSIONS = {
  SUPER_ADMIN: [...PERMISSIONS],
  ADMIN: [
    'vault.web_access',
    'vault.multi_drive_pool',
    'vault.mirror_2x',
    'vault.lan_cast',
    'vault.gacha',
    'vault.private_decoy',
    'admin.users.read',
    'admin.users.write',
    'admin.invites.manage',
    'admin.audit.read',
  ],
  DEVELOPER: [
    'vault.web_access',
    'vault.multi_drive_pool',
    'vault.mirror_2x',
    'vault.lan_cast',
    'vault.gacha',
    'vault.private_decoy',
    'dev.logs_and_metrics',
  ],
  PRO: [
    'vault.web_access',
    'vault.multi_drive_pool',
    'vault.mirror_2x',
    'vault.lan_cast',
    'vault.gacha',
    'vault.private_decoy',
  ],
  USER: [
    'vault.web_access',
    'vault.multi_drive_pool',
    'vault.lan_cast',
    'vault.gacha',
    'vault.private_decoy',
  ],
};

export function computeEffectivePermissions(role, overrides = {}) {
  const defaults = new Set(ROLE_DEFAULT_PERMISSIONS[role] || ROLE_DEFAULT_PERMISSIONS.USER);
  const src = overrides && typeof overrides === 'object' ? overrides : {};
  const map = {};
  for (const perm of PERMISSIONS) {
    if (Object.prototype.hasOwnProperty.call(src, perm) && typeof src[perm] === 'boolean') {
      map[perm] = src[perm];
    } else {
      map[perm] = defaults.has(perm);
    }
  }
  return map;
}
