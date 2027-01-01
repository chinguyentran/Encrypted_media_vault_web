/**
 * @fileoverview EMV Zero-Knowledge Web App & Admin Console (SRS-24, SRS-25).
 * Tuân thủ nghiêm ngặt CSP: 0 inline event handler, 0 alert/confirm/prompt.
 */

import { hexToBytes, unsealStringWeb, unwrapPrivateSlotWeb } from './crypto-web.js';
import { findAndLoadCloudCatalog, loadDecryptedThumbUrl, revokeAllThumbUrls } from './drive-web.js';
import { mountPin6Web } from './pin6-web.js';

const $ = (id) => document.getElementById(id);
const escapeHtml = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const formatBytes = (b) => {
  const n = Number(b || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
};

const formatDur = (sec) => {
  const s = Math.max(0, Math.floor(Number(sec || 0)));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, '0')}`;
};

const ALL_PERMS = [
  ['vault.web_access', 'Truy cập Web App (Vercel)'],
  ['vault.multi_drive_pool', 'Gộp nhiều tài khoản Google Drive'],
  ['vault.mirror_2x', 'Sao lưu nhân bản kép 2x Mirror'],
  ['vault.lan_cast', 'Chiếu mạng nội bộ LAN (QR)'],
  ['vault.gacha', 'Hòm Gacha khám phá'],
  ['vault.private_decoy', 'Kho Riêng tư & PIN giả Decoy'],
  ['dev.logs_and_metrics', 'Log kỹ thuật DEV & Startup Profiler'],
  ['admin.users.read', 'Xem tổng quan & danh bạ người dùng'],
  ['admin.users.write', 'Thêm/sửa/khóa tài khoản & phân quyền'],
  ['admin.invites.manage', 'Quản lý mã mời (Invite Codes)'],
  ['admin.flags.manage', 'Đổi chính sách đăng ký & Feature Flags'],
  ['admin.audit.read', 'Xem nhật ký kiểm toán quản trị'],
];
const ROLE_OPTS = ['USER', 'PRO', 'DEVELOPER', 'ADMIN', 'SUPER_ADMIN'];

const state = {
  me: null,
  accessToken: '',
  catalog: null, // { keyring, body }
  files: [],
  chunksByObj: new Map(),
  view: 'library',
  filterKind: 'ALL',
  search: '',
  privateUnlocked: false,
  fakePrivate: false,
  hiddenDekHex: null,
  swReg: null,
  gachaResult: null,
};

let toastTimer = null;
function showToast(msg) {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3000);
}

async function apiJson(url, opts = {}) {
  const res = await fetch(url, {
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
  return data;
}

async function registerSw() {
  if (!('serviceWorker' in navigator)) return null;
  try {
    const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    await navigator.serviceWorker.ready;
    state.swReg = reg;
    return reg;
  } catch {
    return null;
  }
}

function sendSw(msg) {
  const target = navigator.serviceWorker?.controller || state.swReg?.active;
  if (target) target.postMessage(msg);
}

async function hydrateCatalogFiles() {
  const body = state.catalog?.body || {};
  const normalDek = hexToBytes(state.catalog.keyring.normalDekHex);
  const hiddenDek = state.hiddenDekHex ? hexToBytes(state.hiddenDekHex) : null;
  const mediaById = new Map((body.mediaObjects || []).map((m) => [m.object_id, m]));
  const chunksMap = new Map();
  for (const c of body.fileChunks || []) {
    if (!chunksMap.has(c.object_id)) chunksMap.set(c.object_id, []);
    chunksMap.get(c.object_id).push(c);
  }
  state.chunksByObj = chunksMap;

  const out = [];
  for (const vf of body.virtualFiles || []) {
    const m = mediaById.get(vf.object_id);
    if (!m) continue;
    if (vf.is_hidden_vault && (!state.privateUnlocked || state.fakePrivate || !hiddenDek)) continue;
    let displayName = vf.display_name || m.object_id;
    let folder = vf.virtual_folder || '/';
    if (vf.is_hidden_vault && hiddenDek) {
      try { displayName = await unsealStringWeb(hiddenDek, displayName); } catch {}
      try { folder = await unsealStringWeb(hiddenDek, folder); } catch {}
    }
    out.push({
      ...vf,
      ...m,
      displayName,
      virtualFolder: folder,
    });
  }
  state.files = out;
  void normalDek;
}

async function refreshAccessTokenAndCatalog() {
  const badge = $('catalog-status');
  if (badge) badge.textContent = 'Đang kết nối Drive...';
  try {
    const tokRes = await apiJson('/api/oauth/token');
    state.accessToken = tokRes.accessToken;
    sendSw({ type: 'SET_TOKEN', accessToken: state.accessToken });
    const loaded = await findAndLoadCloudCatalog(state.accessToken);
    if (!loaded) {
      if (badge) badge.textContent = 'Chưa có danh mục Cloud';
      return;
    }
    state.catalog = loaded;
    await hydrateCatalogFiles();
    if (badge) badge.textContent = `${state.files.length} tệp Cloud`;
    renderCurrentView();
  } catch (err) {
    if (badge) badge.textContent = 'Chưa đồng bộ Drive';
    showToast(`Drive: ${err.message}`);
  }
}

async function openMediaPlayer(file) {
  const modal = $('media-modal');
  const title = $('media-modal-title');
  const body = $('media-modal-body');
  const dekHex = file.is_hidden_vault ? state.hiddenDekHex : state.catalog?.keyring?.normalDekHex;
  if (!dekHex) return showToast('Chưa có khóa giải mã');
  sendSw({ type: 'SET_TOKEN', accessToken: state.accessToken });
  sendSw({
    type: 'REGISTER_STREAM',
    objectId: file.object_id,
    media: file,
    chunks: state.chunksByObj.get(file.object_id) || [],
    dekHex,
  });
  title.textContent = file.displayName;
  if (file.media_kind === 'VIDEO') {
    body.innerHTML = `<video controls autoplay playsinline src="/sw-stream/${encodeURIComponent(file.object_id)}"></video>`;
  } else {
    body.innerHTML = `<img alt="" src="/sw-image/${encodeURIComponent(file.object_id)}" />`;
  }
  modal.classList.remove('hidden');
}

function getVisibleFiles({ privateOnly = false } = {}) {
  const q = state.search.trim().toLowerCase();
  return state.files.filter((f) => {
    if (privateOnly && !f.is_hidden_vault) return false;
    if (!privateOnly && f.is_hidden_vault) return false;
    if (state.filterKind !== 'ALL' && f.media_kind !== state.filterKind) return false;
    if (q && !f.displayName.toLowerCase().includes(q) && !String(f.virtualFolder || '').toLowerCase().includes(q)) return false;
    return true;
  });
}

function attachLazyThumbs(container) {
  const dekHex = state.catalog?.keyring?.normalDekHex;
  container.querySelectorAll('.media-card[data-oid]').forEach((card) => {
    const oid = card.dataset.oid;
    const f = state.files.find((x) => x.object_id === oid);
    if (!f || !f.thumb_drive_file_id) return;
    const targetDek = f.is_hidden_vault ? state.hiddenDekHex : dekHex;
    if (!targetDek) return;
    loadDecryptedThumbUrl(state.accessToken, f, targetDek).then((url) => {
      if (!url) return;
      const img = card.querySelector('img');
      if (img) img.src = url;
    });
  });
}

function renderMediaGrid(container, list) {
  if (!list.length) {
    container.innerHTML = `<div class="panel" style="text-align:center;color:var(--muted)">Không có tệp nào để hiển thị.</div>`;
    return;
  }
  const grid = document.createElement('div');
  grid.className = 'media-grid';
  grid.innerHTML = list
    .map(
      (f) => `<div class="media-card" data-oid="${escapeHtml(f.object_id)}">
        <div class="card-thumb">
          <img alt="" src="" />
          <span class="card-badge">${f.media_kind === 'VIDEO' ? formatDur(f.duration_sec) : 'ẢNH'}</span>
        </div>
        <div class="card-meta">
          <div class="card-name" title="${escapeHtml(f.displayName)}">${escapeHtml(f.displayName)}</div>
          <div class="card-sub">${formatBytes(f.original_size)} · ${escapeHtml(f.virtualFolder)}</div>
        </div>
      </div>`
    )
    .join('');
  grid.addEventListener('click', (ev) => {
    const card = ev.target.closest('.media-card[data-oid]');
    if (!card) return;
    const f = list.find((x) => x.object_id === card.dataset.oid);
    if (f) openMediaPlayer(f);
  });
  container.appendChild(grid);
  attachLazyThumbs(grid);
}

function renderLibraryView(host, privateOnly = false) {
  host.innerHTML = '';
  if (privateOnly && !state.privateUnlocked) {
    host.innerHTML = `<div class="panel" style="text-align:center"><h3>Kho Riêng tư đang khóa</h3><p style="color:var(--muted);font-size:13px">Mở khóa bằng PIN 6 số để xem dữ liệu đã mã hóa riêng.</p><button id="btn-open-pin" type="button" class="btn btn-primary">Mở bằng PIN 6 số</button></div>`;
    host.querySelector('#btn-open-pin')?.addEventListener('click', openPrivatePinModal);
    return;
  }
  const bar = document.createElement('div');
  bar.className = 'filter-bar';
  bar.innerHTML = `
    <button type="button" class="pill ${state.filterKind === 'ALL' ? 'active' : ''}" data-fk="ALL">Tất cả</button>
    <button type="button" class="pill ${state.filterKind === 'VIDEO' ? 'active' : ''}" data-fk="VIDEO">Video</button>
    <button type="button" class="pill ${state.filterKind === 'IMAGE' ? 'active' : ''}" data-fk="IMAGE">Ảnh</button>
    ${privateOnly ? '<button type="button" id="btn-lock-priv" class="btn btn-sm" style="margin-left:auto">Khóa Riêng tư</button>' : ''}`;
  bar.addEventListener('click', (ev) => {
    const p = ev.target.closest('[data-fk]');
    if (p) {
      state.filterKind = p.dataset.fk;
      renderLibraryView(host, privateOnly);
    }
  });
  bar.querySelector('#btn-lock-priv')?.addEventListener('click', async () => {
    state.privateUnlocked = false;
    state.fakePrivate = false;
    state.hiddenDekHex = null;
    sendSw({ type: 'WIPE_KEYS' });
    sendSw({ type: 'SET_TOKEN', accessToken: state.accessToken });
    await hydrateCatalogFiles();
    renderLibraryView(host, true);
  });
  host.appendChild(bar);
  renderMediaGrid(host, getVisibleFiles({ privateOnly }));
}

function renderGachaView(host) {
  const pool = state.files.filter((f) => state.privateUnlocked || !f.is_hidden_vault);
  host.innerHTML = `
    <div class="panel" style="text-align:center">
      <h3 style="margin:0 0 6px">Hòm Gacha Web Vault</h3>
      <p style="margin:0 0 12px;color:var(--muted);font-size:13px">Bể quay hiện có <strong>${pool.length}</strong> tệp${state.privateUnlocked ? ' (gồm cả Riêng tư)' : ''}.</p>
      <button id="btn-gacha-spin" type="button" class="btn btn-primary" ${pool.length ? '' : 'disabled'}>🎲 Quay ngẫu nhiên</button>
      <div id="gacha-res" style="margin-top:16px"></div>
    </div>`;
  host.querySelector('#btn-gacha-spin')?.addEventListener('click', () => {
    if (!pool.length) return;
    const pick = pool[Math.floor(Math.random() * pool.length)];
    state.gachaResult = pick;
    const box = host.querySelector('#gacha-res');
    box.innerHTML = `<div class="panel" style="max-width:420px;margin:0 auto"><strong>${escapeHtml(pick.displayName)}</strong><div style="font-size:12px;color:var(--muted);margin:6px 0">${formatBytes(pick.original_size)} · ${escapeHtml(pick.virtualFolder)}</div><button id="btn-gacha-open" type="button" class="btn btn-sm btn-primary">Mở xem ngay</button></div>`;
    box.querySelector('#btn-gacha-open')?.addEventListener('click', () => openMediaPlayer(pick));
  });
}

async function renderAccountView(host) {
  const sessRes = await apiJson('/api/me/sessions').catch(() => ({ sessions: [], currentSessionId: '' }));
  const u = state.me.user;
  host.innerHTML = `
    <div class="stack">
      <div class="panel">
        <div class="panel-head">
          <div style="display:flex;align-items:center;gap:12px">
            <div class="avatar" style="width:48px;height:48px">${u.avatarUrl ? `<img alt="" src="${escapeHtml(u.avatarUrl)}" />` : escapeHtml((u.displayName || 'U')[0].toUpperCase())}</div>
            <div>
              <div style="font-weight:800;font-size:16px">${escapeHtml(u.displayName)} <span class="badge">${escapeHtml(u.role)}</span></div>
              <div style="font-size:12.5px;color:var(--muted)">${escapeHtml(u.email)}</div>
            </div>
          </div>
          <button id="btn-logout-all" type="button" class="btn btn-danger btn-sm">Đăng xuất</button>
        </div>
        <div style="font-size:12.5px;color:var(--muted)">Trạng thái: <strong>${escapeHtml(u.status)}</strong> · Chính sách hệ thống: <strong>${escapeHtml(state.me.registrationPolicy)}</strong></div>
      </div>
      <div class="panel">
        <div class="panel-head"><strong>Thiết bị &amp; Phiên đang hoạt động (${sessRes.sessions.length})</strong></div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Nền tảng</th><th>Thiết bị</th><th>IP</th><th>Hoạt động</th><th></th></tr></thead>
            <tbody id="sess-tbody"></tbody>
          </table>
        </div>
      </div>
    </div>`;
  const tbody = host.querySelector('#sess-tbody');
  tbody.innerHTML = sessRes.sessions
    .map(
      (s) => `<tr>
        <td><span class="badge">${escapeHtml(s.platform)}</span></td>
        <td>${escapeHtml(s.device_name)}${s.session_id === sessRes.currentSessionId ? ' <strong>(hiện tại)</strong>' : ''}</td>
        <td>${escapeHtml(s.ip_masked || '-')}</td>
        <td>${escapeHtml(String(s.last_active_at || '').slice(0, 16).replace('T', ' '))}</td>
        <td><button type="button" class="btn btn-sm btn-danger" data-revoke-sid="${escapeHtml(s.session_id)}">Thu hồi</button></td>
      </tr>`
    )
    .join('');
  tbody.addEventListener('click', async (ev) => {
    const b = ev.target.closest('[data-revoke-sid]');
    if (!b) return;
    await apiJson('/api/me/sessions', { method: 'DELETE', body: JSON.stringify({ sessionId: b.dataset.revokeSid }) });
    showToast('Đã thu hồi phiên thiết bị');
    renderAccountView(host);
  });
  host.querySelector('#btn-logout-all')?.addEventListener('click', async () => {
    await apiJson('/api/oauth/logout', { method: 'POST' });
    sendSw({ type: 'WIPE_KEYS' });
    revokeAllThumbUrls();
    window.location.reload();
  });
}

async function renderAdminView(host) {
  const [ov, usersRes, invRes, auditRes] = await Promise.all([
    apiJson('/api/admin/overview'),
    apiJson('/api/admin/users'),
    apiJson('/api/admin/invites').catch(() => ({ invites: [] })),
    apiJson('/api/admin/audit?limit=30').catch(() => ({ logs: [] })),
  ]);
  const users = usersRes.users || [];
  const invites = invRes.invites || [];
  const logs = auditRes.logs || [];

  host.innerHTML = `
    <div class="stack">
      <div class="kpi-grid">
        <div class="kpi"><div class="kpi-lbl">Tổng User</div><div class="kpi-val">${ov.totalUsers}</div></div>
        <div class="kpi"><div class="kpi-lbl">Hoạt động</div><div class="kpi-val" style="color:var(--ok)">${ov.activeUsers}</div></div>
        <div class="kpi"><div class="kpi-lbl">Chờ duyệt / Khóa</div><div class="kpi-val" style="color:var(--warn)">${ov.pendingUsers + ov.suspendedUsers}</div></div>
        <div class="kpi"><div class="kpi-lbl">Phiên Online</div><div class="kpi-val">${ov.activeSessions}</div></div>
      </div>

      <div class="panel">
        <div class="panel-head">
          <strong>Chính sách đăng ký &amp; Mã mời</strong>
          <select id="adm-policy" class="select" style="width:200px">
            <option value="OPEN" ${ov.registrationPolicy === 'OPEN' ? 'selected' : ''}>Mở tự do (OPEN)</option>
            <option value="APPROVAL" ${ov.registrationPolicy === 'APPROVAL' ? 'selected' : ''}>Chờ Admin duyệt</option>
            <option value="INVITE_ONLY" ${ov.registrationPolicy === 'INVITE_ONLY' ? 'selected' : ''}>Chỉ qua Mã mời</option>
            <option value="WHITELIST" ${ov.registrationPolicy === 'WHITELIST' ? 'selected' : ''}>Whitelist Email</option>
          </select>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <select id="adm-inv-role" class="select" style="width:140px">${ROLE_OPTS.map((r) => `<option value="${r}">${r}</option>`).join('')}</select>
          <button id="btn-adm-create-inv" type="button" class="btn btn-sm btn-primary">+ Tạo mã mời</button>
        </div>
        <div style="margin-top:8px;font-size:12px;color:var(--muted)" id="adm-inv-list">${invites.map((i) => `<span class="badge" style="margin-right:6px">${escapeHtml(i.code)} (${escapeHtml(i.assigned_role)} ${i.used_count}/${i.max_uses})</span>`).join('') || 'Chưa có mã mời đang hoạt động.'}</div>
      </div>

      <div class="panel">
        <div class="panel-head"><strong>Danh bạ người dùng (${users.length})</strong></div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Người dùng</th><th>Vai trò</th><th>Trạng thái</th><th>Thao tác</th></tr></thead>
            <tbody id="adm-users-tbody"></tbody>
          </table>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head"><strong>Nhật ký Kiểm toán (${logs.length})</strong></div>
        <div class="stack" style="gap:6px;max-height:220px;overflow-y:auto">
          ${logs.map((l) => `<div style="font-size:12px;border-bottom:1px solid var(--border);padding-bottom:6px"><strong>${escapeHtml(l.action)}</strong> ${l.target_email ? `→ ${escapeHtml(l.target_email)}` : ''}<div style="font-size:11px;color:var(--muted)">${escapeHtml(l.actor_email)} · ${escapeHtml(String(l.created_at || '').slice(0, 19).replace('T', ' '))}</div></div>`).join('') || '<div style="color:var(--muted);font-size:12px">Chưa có log.</div>'}
        </div>
      </div>
    </div>`;

  host.querySelector('#adm-policy')?.addEventListener('change', async (ev) => {
    await apiJson('/api/admin/policy', { method: 'PUT', body: JSON.stringify({ policy: ev.target.value }) });
    showToast(`Đã đổi chính sách sang ${ev.target.value}`);
  });
  host.querySelector('#btn-adm-create-inv')?.addEventListener('click', async () => {
    const role = host.querySelector('#adm-inv-role').value;
    const res = await apiJson('/api/admin/invites', { method: 'POST', body: JSON.stringify({ assignedRole: role, maxUses: 1 }) });
    showToast(`Đã tạo mã mời ${res.invite.code}`);
    renderAdminView(host);
  });

  const tbody = host.querySelector('#adm-users-tbody');
  tbody.innerHTML = users
    .map(
      (u) => `<tr>
        <td><strong>${escapeHtml(u.display_name)}</strong><div style="font-size:11px;color:var(--muted)">${escapeHtml(u.email)}</div></td>
        <td><select class="select adm-role" data-uid="${escapeHtml(u.id)}" style="width:135px">${ROLE_OPTS.map((r) => `<option value="${r}" ${u.role === r ? 'selected' : ''}>${r}</option>`).join('')}</select></td>
        <td><span class="badge ${u.status === 'ACTIVE' ? 'badge-ok' : u.status === 'PENDING' ? 'badge-warn' : 'badge-danger'}">${escapeHtml(u.status)}</span></td>
        <td style="white-space:nowrap">
          <button type="button" class="btn btn-sm adm-perms" data-uid="${escapeHtml(u.id)}">Quyền</button>
          <button type="button" class="btn btn-sm ${u.status === 'ACTIVE' ? 'btn-danger' : 'btn-primary'} adm-toggle-st" data-uid="${escapeHtml(u.id)}" data-st="${escapeHtml(u.status)}">${u.status === 'ACTIVE' ? 'Khóa' : 'Mở'}</button>
        </td>
      </tr>`
    )
    .join('');

  tbody.addEventListener('change', async (ev) => {
    const sel = ev.target.closest('.adm-role');
    if (!sel) return;
    try {
      await apiJson('/api/admin/users', { method: 'PATCH', body: JSON.stringify({ userId: sel.dataset.uid, role: sel.value }) });
      showToast(`Đã đổi vai trò sang ${sel.value}`);
    } catch (err) {
      showToast(err.message);
      renderAdminView(host);
    }
  });
  tbody.addEventListener('click', async (ev) => {
    const stBtn = ev.target.closest('.adm-toggle-st');
    if (stBtn) {
      const next = stBtn.dataset.st === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE';
      try {
        await apiJson('/api/admin/users', { method: 'PATCH', body: JSON.stringify({ userId: stBtn.dataset.uid, status: next }) });
        showToast(next === 'ACTIVE' ? 'Đã mở khóa' : 'Đã tạm khóa');
        renderAdminView(host);
      } catch (err) {
        showToast(err.message);
      }
      return;
    }
    const pBtn = ev.target.closest('.adm-perms');
    if (pBtn) {
      const u = users.find((x) => x.id === pBtn.dataset.uid);
      if (!u) return;
      $('perm-modal-title').textContent = `Phân quyền · ${u.display_name}`;
      const bodyEl = $('perm-modal-body');
      bodyEl.innerHTML = ALL_PERMS.map(([k, lbl]) => {
        const ovVal = Object.prototype.hasOwnProperty.call(u.overrides || {}, k) ? u.overrides[k] : null;
        const mode = ovVal === true ? 'allow' : ovVal === false ? 'deny' : 'default';
        return `<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;border-bottom:1px solid var(--border);padding-bottom:6px">
          <div><div style="font-size:12.5px;font-weight:600">${escapeHtml(lbl)}</div><div style="font-size:10.5px;color:var(--muted)">${escapeHtml(k)}</div></div>
          <select class="select" style="width:130px" data-pk="${escapeHtml(k)}">
            <option value="default" ${mode === 'default' ? 'selected' : ''}>Mặc định</option>
            <option value="allow" ${mode === 'allow' ? 'selected' : ''}>Cho phép</option>
            <option value="deny" ${mode === 'deny' ? 'selected' : ''}>Chặn</option>
          </select>
        </div>`;
      }).join('');
      bodyEl.querySelectorAll('select[data-pk]').forEach((s) => {
        s.addEventListener('change', async () => {
          const granted = s.value === 'allow' ? true : s.value === 'deny' ? false : null;
          await apiJson('/api/admin/users', { method: 'PATCH', body: JSON.stringify({ userId: u.id, permKey: s.dataset.pk, granted }) });
          showToast(`Đã lưu ${s.dataset.pk}`);
        });
      });
      $('perm-modal').classList.remove('hidden');
    }
  });
}

function openPrivatePinModal() {
  const kr = state.catalog?.keyring;
  if (!kr?.masterSlot) return showToast('Kho Cloud chưa có khe khóa Riêng tư');
  const isLegacy = kr.masterSlot.secret_kind !== 'PIN6';
  const modal = $('pin-modal');
  const errEl = $('pin-error');
  const host = $('pin-host');
  const legacyWrap = $('legacy-pass-wrap');
  const submitBtn = $('btn-pin-submit');
  errEl.classList.add('hidden');
  modal.classList.remove('hidden');

  const unlockWithSecret = async (secret, pinCtrl = null) => {
    try {
      const argonFn = globalThis.hashwasm?.argon2id;
      if (!argonFn) throw new Error('Thiếu module Argon2 WASM (/vendor/argon2.umd.min.js)');
      let pepperBytes = null;
      if (kr.masterSlot.pepper_id === 'ACCOUNT_PEPPER' && kr.accountPepperEnc) {
        const plainHex = await unsealStringWeb(hexToBytes(kr.normalDekHex), kr.accountPepperEnc);
        pepperBytes = hexToBytes(plainHex);
      }
      const masterPayload = await unwrapPrivateSlotWeb(kr.masterSlot, secret, pepperBytes, argonFn);
      if (masterPayload?.hidden_dek) {
        state.privateUnlocked = true;
        state.fakePrivate = false;
        state.hiddenDekHex = masterPayload.hidden_dek;
        modal.classList.add('hidden');
        await hydrateCatalogFiles();
        showToast('🔓 Đã mở Kho Riêng tư');
        renderCurrentView();
        return;
      }
      const decoyPayload = kr.decoySlot
        ? await unwrapPrivateSlotWeb(kr.decoySlot, secret, pepperBytes, argonFn)
        : null;
      if (decoyPayload) {
        state.privateUnlocked = true;
        state.fakePrivate = true;
        state.hiddenDekHex = null;
        modal.classList.add('hidden');
        await hydrateCatalogFiles();
        renderCurrentView();
        return;
      }
      errEl.textContent = isLegacy ? 'Mật khẩu không chính xác.' : 'Mã PIN 6 số không chính xác.';
      errEl.classList.remove('hidden');
      pinCtrl?.shake();
      pinCtrl?.reset();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  };

  if (isLegacy) {
    host.classList.add('hidden');
    legacyWrap.classList.remove('hidden');
    submitBtn.classList.remove('hidden');
    $('pin-modal-desc').textContent = 'Kho này đang dùng mật khẩu cũ (≥ 8 ký tự).';
    $('legacy-pass-input').value = '';
    $('legacy-pass-input').focus();
    submitBtn.onclick = () => unlockWithSecret($('legacy-pass-input').value);
  } else {
    host.classList.remove('hidden');
    legacyWrap.classList.add('hidden');
    submitBtn.classList.add('hidden');
    $('pin-modal-desc').textContent = 'Nhập mã PIN 6 số (giải mã 100% trên trình duyệt).';
    const ctrl = mountPin6Web(host, { autoSubmit: true, onComplete: (pin) => unlockWithSecret(pin, ctrl) });
    ctrl?.focus();
  }
}

const VIEW_TITLES = {
  library: 'Thư viện',
  private: 'Kho Riêng tư',
  gacha: 'Hòm Gacha',
  account: 'Tài khoản & Phiên',
  admin: 'Quản trị viên (Admin Console)',
};

function renderCurrentView() {
  const host = $('main-content');
  $('view-title').textContent = VIEW_TITLES[state.view] || 'Thư viện';
  document.querySelectorAll('.nav-btn[data-view]').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === state.view);
  });
  if (state.view === 'library') renderLibraryView(host, false);
  else if (state.view === 'private') renderLibraryView(host, true);
  else if (state.view === 'gacha') renderGachaView(host);
  else if (state.view === 'account') renderAccountView(host);
  else if (state.view === 'admin') renderAdminView(host);
}

function bindGlobalEvents() {
  $('btn-google-login')?.addEventListener('click', () => {
    const inv = $('invite-input')?.value?.trim() || '';
    const qs = inv ? `?invite=${encodeURIComponent(inv)}` : '';
    window.location.href = `/api/oauth/start${qs}`;
  });
  $('btn-pending-logout')?.addEventListener('click', async () => {
    await apiJson('/api/oauth/logout', { method: 'POST' });
    window.location.href = '/';
  });
  document.querySelectorAll('.nav-btn[data-view]').forEach((b) => {
    b.addEventListener('click', () => {
      state.view = b.dataset.view;
      renderCurrentView();
    });
  });
  $('sb-profile-btn')?.addEventListener('click', () => {
    state.view = 'account';
    renderCurrentView();
  });
  $('search-box')?.addEventListener('input', (ev) => {
    state.search = ev.target.value;
    if (state.view === 'library' || state.view === 'private') renderCurrentView();
  });
  $('btn-sync-catalog')?.addEventListener('click', () => refreshAccessTokenAndCatalog());
  $('btn-theme-toggle')?.addEventListener('click', () => {
    const root = document.documentElement;
    const next = root.dataset.theme === 'dark' ? 'light' : 'dark';
    root.dataset.theme = next;
    $('btn-theme-toggle').textContent = next === 'dark' ? '🌙' : '☀️';
  });
  $('btn-close-media')?.addEventListener('click', () => {
    const body = $('media-modal-body');
    const v = body.querySelector('video');
    if (v) { v.pause(); v.removeAttribute('src'); v.load(); }
    body.innerHTML = '';
    $('media-modal').classList.add('hidden');
  });
  $('btn-pin-cancel')?.addEventListener('click', () => $('pin-modal').classList.add('hidden'));
  $('btn-perm-close')?.addEventListener('click', () => $('perm-modal').classList.add('hidden'));
}

async function boot() {
  bindGlobalEvents();
  const params = new URLSearchParams(window.location.search);
  const authErr = params.get('authError');
  if (authErr) {
    const errEl = $('auth-error');
    errEl.textContent = `Đăng nhập thất bại: ${authErr}`;
    errEl.classList.remove('hidden');
  }
  await registerSw();
  const me = await apiJson('/api/me').catch(() => ({ signedIn: false }));
  state.me = me;
  if (!me.signedIn) {
    $('login-view').classList.remove('hidden');
    return;
  }
  if (me.user?.status === 'PENDING') {
    $('login-view').classList.add('hidden');
    $('pending-view').classList.remove('hidden');
    return;
  }
  $('login-view').classList.add('hidden');
  $('app-shell').classList.remove('hidden');
  $('sb-name').textContent = me.user.displayName;
  $('sb-role').textContent = me.user.role;
  if (me.user.avatarUrl) $('sb-avatar').innerHTML = `<img alt="" src="${escapeHtml(me.user.avatarUrl)}" />`;
  else $('sb-avatar').textContent = String(me.user.displayName || 'U')[0].toUpperCase();
  $('nav-admin').classList.toggle('hidden', !me.canAccessAdmin);
  renderCurrentView();
  refreshAccessTokenAndCatalog();
}

boot();
