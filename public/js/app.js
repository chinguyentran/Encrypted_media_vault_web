/**
 * @fileoverview Encrypted Media Vault — Web App v2.0 (Đầy đủ tính năng PC + Tối ưu siêu nhẹ GPU/RAM):
 * - Đăng nhập gọn sạch (chỉ hiện Mã mời khi chế độ INVITE_ONLY)
 * - Trang chủ Explore, Thư viện kèm Cây thư mục, Bộ sưu tập (Playlists & Tags), Riêng tư (PIN 6 số),
 *   Hòm Gacha Cyber Armory (5 bậc + băng chuyền 58 ô + ×1/×5/×10), Thùng rác, Cài đặt & Admin Console
 * - Virtualized Grid/List (rAF + translate3d), Viewport Thumb Observer (tối đa 4 luồng), IndexedDB mã hóa
 * - Tuân thủ nghiêm ngặt CSP: 0 inline event handler, 0 alert/confirm/prompt
 */

import { hexToBytes, unsealStringWeb, unwrapPrivateSlotWeb } from './crypto-web.js';
import {
  clearAllWebCaches,
  createThumbObserver,
  discoverDriveThumbMap,
  downloadDecryptedFileWeb,
  extractVideoPosterThumb,
  findAndLoadCloudCatalog,
  getCachedThumbUrl,
  getThumbDiagnostics,
  loadDecryptedThumbUrl,
  revokeAllThumbUrls,
  revokeHiddenThumbUrls,
  saveCloudCatalogToDrive,
  summarizeCatalogThumbs,
} from './drive-web.js';
import { createWebGachaController } from './gacha-web.js';
import { icon } from './icons-web.js';
import { mountPin6Web } from './pin6-web.js';
import { createWebPlayerController } from './player-web.js';
import {
  applyUiPrefs,
  formatGlassStrengthLabel,
  loadUiPrefs,
  saveUiPrefs,
} from './ui-prefs-web.js';
import { WebVaultStore, normalizeFolderPath } from './vault-state-web.js';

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

const formatDuration = (sec) => {
  const s = Math.max(0, Math.floor(Number(sec || 0)));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
};

const ALL_PERMS = [
  ['vault.web_access', 'Truy cập Web App'],
  ['vault.multi_drive_pool', 'Gộp nhiều tài khoản Google Drive'],
  ['vault.mirror_2x', 'Sao lưu nhân bản kép 2x Mirror'],
  ['vault.lan_cast', 'Chiếu mạng nội bộ LAN (QR)'],
  ['vault.gacha', 'Hòm Gacha khám phá'],
  ['vault.private_decoy', 'Kho Riêng tư & PIN giả Decoy'],
  ['dev.logs_and_metrics', 'Log kỹ thuật DEV'],
  ['admin.users.read', 'Xem tổng quan & danh bạ người dùng'],
  ['admin.users.write', 'Thêm/sửa/khóa tài khoản & phân quyền'],
  ['admin.invites.manage', 'Quản lý mã mời (Invite Codes)'],
  ['admin.flags.manage', 'Đổi chính sách đăng ký & Feature Flags'],
  ['admin.audit.read', 'Xem nhật ký kiểm toán quản trị'],
];
const ROLE_OPTS = ['USER', 'PRO', 'DEVELOPER', 'ADMIN', 'SUPER_ADMIN'];
const TAG_COLORS = ['#a838f5', '#2563eb', '#e11d74', '#059669', '#f59e0b', '#06b6d4', '#ef4444'];

const store = new WebVaultStore();
const state = {
  me: null,
  accessToken: '',
  catalogFileId: null,
  swReg: null,
  mainTab: 'home', // home | library | collections | private | gacha | trash | settings
  view: 'folders', // folders | private | recent | favorites | trash | playlist
  folderPath: '/',
  exploreFilter: 'all', // all | VIDEO | IMAGE | folders
  libPill: 'folders',
  colPill: 'playlists',
  activePlaylistId: null,
  activeTagIds: new Set(),
  untaggedOnly: false,
  typeFilter: '',
  quickFilter: '',
  sortBy: 'date',
  sortDir: 'desc',
  layout: localStorage.getItem('emv_web_layout') === 'list' ? 'list' : 'grid',
  search: '',
  treeOpen: localStorage.getItem('emv_web_tree_open') !== '0' && window.innerWidth >= 960,
  detailsOpen: false,
  expanded: new Set(),
  selectedIds: new Set(),
  anchorIdx: -1,
  shownFiles: [],
  subfolders: [],
  stTab: 'account',
  curtainActive: false,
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

// ==================== SERVICE WORKER & DRIVE SYNC ====================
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

async function registerSwStream(file, dekHex) {
  sendSw({ type: 'SET_TOKEN', accessToken: state.accessToken });
  sendSw({
    type: 'REGISTER_STREAM',
    objectId: file.object_id,
    media: file,
    chunks: store.chunksByObj.get(file.object_id) || [],
    dekHex,
    isHidden: file.key_scope === 'HIDDEN' || Boolean(file.is_hidden_vault),
  });
}

let driveSaveTimer = null;
function scheduleDriveCatalogSave() {
  if (!state.accessToken || !state.catalogFileId || !store.keyring || !store.dirty) return;
  clearTimeout(driveSaveTimer);
  driveSaveTimer = setTimeout(async () => {
    try {
      const body = await store.exportCatalogBody();
      await saveCloudCatalogToDrive(state.accessToken, state.catalogFileId, store.keyring, body);
      store.dirty = false;
    } catch {
      // Bỏ qua nếu offline hoặc token hết hạn; sẽ thử lại ở lần đồng bộ tiếp theo
    }
  }, 2500);
}

function onStoreMutated({ silent = false } = {}) {
  scheduleDriveCatalogSave();
  if (!silent) {
    renderCurrentSpace();
    gachaCtrl.refresh();
  }
}

const thumbObserver = createThumbObserver({
  getAccessToken: () => state.accessToken,
  resolveItem: (oid) => {
    const media = store.mediaById.get(oid);
    if (!media) return null;
    const dekHex = store.getMediaDekHex(media);
    return dekHex ? { media, dekHex } : null;
  },
  onFallbackImage: async (img, media, dekHex) => {
    await registerSwStream(media, dekHex);
    img.src = `/sw-image/${encodeURIComponent(media.object_id)}`;
    img.classList.add('is-loaded');
    return true;
  },
  onFallbackVideo: async (_img, media, dekHex, isVisible) => {
    if (!isVisible?.()) return null;
    return extractVideoPosterThumb({ media, dekHex, registerSwStream });
  },
});

function loadThumbIntoEl(img, file) {
  const dekHex = store.getMediaDekHex(file);
  if (!dekHex || !file?.object_id) return;
  loadDecryptedThumbUrl(state.accessToken, file, dekHex).then((url) => {
    if (url && img.isConnected) {
      img.src = url;
      img.classList.add('is-loaded');
    } else if (!url && img.isConnected && file.media_kind === 'VIDEO') {
      extractVideoPosterThumb({ media: file, dekHex, registerSwStream }).then((pUrl) => {
        if (pUrl && img.isConnected) {
          img.src = pUrl;
          img.classList.add('is-loaded');
        }
      });
    }
  });
}

async function downloadOriginalFile(file) {
  const dekHex = store.getMediaDekHex(file);
  if (!dekHex) return showToast('Chưa có khóa giải mã');
  showToast('Đang tải & giải mã bản gốc...');
  try {
    await downloadDecryptedFileWeb(
      state.accessToken,
      file,
      store.chunksByObj.get(file.object_id) || [],
      dekHex,
      null,
      state.me?.user?.email || ''
    );
    showToast('Đã tải xong bản gốc');
  } catch (err) {
    showToast(`Lỗi tải: ${err.message}`);
  }
}

async function syncCloudCatalog({ forceNetwork = false } = {}) {
  const meter = $('storage-meter');
  if (meter) meter.textContent = 'Đang đồng bộ Drive...';
  try {
    const tokRes = await apiJson('/api/oauth/token');
    state.accessToken = tokRes.accessToken;
    sendSw({ type: 'SET_TOKEN', accessToken: state.accessToken });
    if (state.me?.user?.email) {
      sendSw({ type: 'SET_USER_EMAIL', email: state.me.user.email });
    }
    const loaded = await findAndLoadCloudCatalog(state.accessToken, { forceNetwork });
    if (!loaded) {
      if (meter) meter.textContent = 'Chưa có danh mục Cloud';
      return;
    }
    state.catalogFileId = loaded.fileMeta.id;
    await store.load(loaded.keyring, loaded.body, {
      hiddenDekHex: store.hiddenDekHex,
      fakePrivate: store.fakePrivate,
    });
    const st = store.getExploreSummary().stats;
    if (meter) meter.textContent = `${st.totalFiles.toLocaleString('vi-VN')} tệp · ${formatBytes(st.totalBytes)}`;
    const diag = summarizeCatalogThumbs(Array.from(store.mediaById.values()), state.me?.user?.email || '');
    console.info('[EMV-Thumb]', diag);
    renderCurrentSpace();
    gachaCtrl.refresh();
    if (diag.missingThumbId > 0) {
      discoverDriveThumbMap(state.accessToken).then((map) => {
        if (map.size > 0) {
          thumbObserver.observe(document.getElementById('app-shell'));
        }
      });
    }
    if (forceNetwork) showToast(loaded.fromCache ? 'Dữ liệu đã mới nhất' : 'Đã đồng bộ danh mục Drive');
  } catch (err) {
    if (meter) meter.textContent = 'Chưa kết nối Drive';
    showToast(`Drive: ${err.message}`);
  }
}

// ==================== MODAL HELPERS (0 alert/confirm/prompt) ====================
function openGenericModal({ title, bodyHtml, cardMaxWidth = 460, footerButtons = [] }) {
  const modal = $('generic-modal');
  const card = $('generic-modal-card');
  const body = $('generic-modal-body');
  const foot = $('generic-modal-foot');
  $('generic-modal-title').textContent = title;
  card.style.maxWidth = `${cardMaxWidth}px`;
  body.innerHTML = bodyHtml;
  foot.innerHTML = '';
  for (const btn of footerButtons) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `btn btn-sm ${btn.cls || ''}`;
    b.textContent = btn.label;
    b.addEventListener('click', () => btn.onClick?.(body, closeGenericModal));
    foot.appendChild(b);
  }
  modal.classList.remove('hidden');
  return { body, close: closeGenericModal };
}
function closeGenericModal() {
  $('generic-modal')?.classList.add('hidden');
}

function openPromptModal({ title, label, value = '', placeholder = '', onConfirm }) {
  const { body, close } = openGenericModal({
    title,
    bodyHtml: `<label style="font-size:12px;color:var(--muted)">${escapeHtml(label)}</label><input id="gm-prompt-inp" class="input" type="text" value="${escapeHtml(value)}" placeholder="${escapeHtml(placeholder)}" />`,
    footerButtons: [
      { label: 'Hủy', onClick: () => close() },
      {
        label: 'Lưu',
        cls: 'btn-primary',
        onClick: () => {
          const val = body.querySelector('#gm-prompt-inp').value.trim();
          if (val) onConfirm(val);
          close();
        },
      },
    ],
  });
  const inp = body.querySelector('#gm-prompt-inp');
  inp?.focus();
  inp?.select();
  inp?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      const val = inp.value.trim();
      if (val) onConfirm(val);
      close();
    }
  });
}

function openConfirmModal({ title, message, confirmLabel = 'Xác nhận', danger = false, onConfirm }) {
  openGenericModal({
    title,
    bodyHtml: `<p style="margin:0;font-size:13px;color:var(--text-sec)">${escapeHtml(message)}</p>`,
    footerButtons: [
      { label: 'Hủy', onClick: (_, close) => close() },
      {
        label: confirmLabel,
        cls: danger ? 'btn-danger' : 'btn-primary',
        onClick: (_, close) => { close(); onConfirm?.(); },
      },
    ],
  });
}

function openMultiPicker(mode, fileIds, onDone = null) {
  const ids = [...fileIds].map(Number);
  if (!ids.length) return;
  const first = store.fileById.get(ids[0]);
  if (!first) return;
  const isTags = mode === 'tags';
  const items = isTags
    ? store.tags.filter((t) => t.key_scope === 'NORMAL' || (store.privateUnlocked && t.key_scope === 'HIDDEN'))
    : store.playlists.filter((p) => Boolean(p.is_hidden_vault) === Boolean(first.is_hidden_vault));
  const selected = new Set(isTags ? first.tag_ids : first.playlist_ids);

  const { body, close } = openGenericModal({
    title: isTags ? `Gắn thẻ (${ids.length} tệp)` : `Thêm vào Playlist (${ids.length} tệp)`,
    bodyHtml: items.length
      ? `<div class="tag-pill-list">${items
          .map((it) => {
            const id = isTags ? it.tag_id : it.playlist_id;
            const on = selected.has(id);
            const name = isTags ? `#${it.tag_name}` : `♫ ${it.title}`;
            const color = isTags ? it.color_hex : '#38bdf8';
            return `<button type="button" class="pick-chip ${on ? 'active' : ''}" data-pick-id="${id}" style="--chip-color:${escapeHtml(color)}"><span class="chip-dot" style="background:${escapeHtml(color)}"></span><span>${escapeHtml(name)}</span></button>`;
          })
          .join('')}</div>`
      : `<div style="font-size:13px;color:var(--muted)">Chưa có ${isTags ? 'thẻ' : 'Playlist'} nào. Hãy tạo trong nút <strong>+ Mới</strong>.</div>`,
    footerButtons: [
      { label: 'Đóng', onClick: () => close() },
      {
        label: 'Áp dụng',
        cls: 'btn-primary',
        onClick: () => {
          if (isTags) store.setFileTags(ids, [...selected]);
          else store.setFilePlaylists(ids, [...selected]);
          onStoreMutated();
          onDone?.();
          showToast(isTags ? 'Đã cập nhật thẻ' : 'Đã cập nhật Playlist');
          close();
        },
      },
    ],
  });
  body.addEventListener('click', (ev) => {
    const chip = ev.target.closest('[data-pick-id]');
    if (!chip) return;
    const id = Number(chip.dataset.pickId);
    if (selected.has(id)) selected.delete(id);
    else selected.add(id);
    chip.classList.toggle('active', selected.has(id));
  });
}

function openBatchRenameModal(fileIds) {
  const ids = [...fileIds].map(Number);
  if (!ids.length) return;
  if (ids.length === 1) {
    const f = store.fileById.get(ids[0]);
    if (!f) return;
    openPromptModal({
      title: 'Đổi tên tệp',
      label: 'Tên mới',
      value: f.display_name,
      onConfirm: (val) => {
        store.renameFile(f.file_id, val);
        onStoreMutated();
        showToast('Đã đổi tên tệp');
      },
    });
    return;
  }
  const { body, close } = openGenericModal({
    title: `Đổi tên hàng loạt (${ids.length} tệp)`,
    cardMaxWidth: 560,
    bodyHtml: `
      <label style="font-size:12px;color:var(--muted)">Mẫu tên: {name}, {num:001}, {res}, {ext}</label>
      <input id="br-pattern" class="input" type="text" value="Media_{num:001}_[{res}]{ext}" />
      <div id="br-preview" style="max-height:190px;overflow-y:auto;font-size:12px;display:flex;flex-direction:column;gap:4px"></div>`,
    footerButtons: [
      { label: 'Hoàn tác lần trước', onClick: () => { const c = store.undoBatchRename(); showToast(c ? `Đã hoàn tác ${c} tệp` : 'Chưa có lịch sử'); onStoreMutated(); close(); } },
      { label: 'Hủy', onClick: () => close() },
      {
        label: 'Áp dụng',
        cls: 'btn-primary',
        onClick: () => {
          const pat = body.querySelector('#br-pattern').value;
          const cnt = store.applyBatchRename(ids, pat);
          onStoreMutated();
          showToast(`Đã đổi tên ${cnt} tệp`);
          close();
        },
      },
    ],
  });
  const renderPrev = () => {
    const pat = body.querySelector('#br-pattern').value;
    body.querySelector('#br-preview').innerHTML = store
      .previewBatchRename(ids, pat)
      .slice(0, 15)
      .map((x) => `<div style="color:var(--text-sec)">${escapeHtml(x.old_name)} → <strong style="color:var(--accent-2)">${escapeHtml(x.new_name)}</strong></div>`)
      .join('');
  };
  body.querySelector('#br-pattern').addEventListener('input', renderPrev);
  renderPrev();
}

function openMoveModal(fileIds) {
  const isPriv = state.view === 'private';
  const folders = [{ path: '/' }, ...store.listFolders(isPriv).folders];
  openGenericModal({
    title: `Di chuyển ${fileIds.length} tệp tới...`,
    bodyHtml: `<select id="mv-target" class="select">${folders.map((f) => `<option value="${escapeHtml(f.path)}">${escapeHtml(f.path)}</option>`).join('')}</select>`,
    footerButtons: [
      { label: 'Hủy', onClick: (_, close) => close() },
      {
        label: 'Di chuyển',
        cls: 'btn-primary',
        onClick: (body, close) => {
          const target = body.querySelector('#mv-target').value;
          store.moveFiles(fileIds, target);
          state.selectedIds.clear();
          onStoreMutated();
          showToast(`Đã chuyển tới ${target}`);
          close();
        },
      },
    ],
  });
}

// ==================== PLAYER & GACHA CONTROLLERS ====================
const playerCtrl = createWebPlayerController({
  $,
  store,
  escapeHtml,
  formatDuration,
  formatBytes,
  getThumbUrl: getCachedThumbUrl,
  loadThumbIntoEl,
  registerSwStream,
  downloadOriginalFile,
  showToast,
  onMutated: onStoreMutated,
  openMultiPicker,
  openPromptModal,
});

function openFile(file) {
  if (!file) return;
  const list = state.shownFiles.length ? state.shownFiles : store.files;
  if (file.media_kind === 'VIDEO') playerCtrl.openVideo(file, list);
  else playerCtrl.openImage(file, list);
}

const gachaCtrl = createWebGachaController({
  $,
  store,
  escapeHtml,
  formatDuration,
  formatBytes,
  getThumbUrl: getCachedThumbUrl,
  loadThumbIntoEl,
  openFile,
  showToast,
  onMutated: onStoreMutated,
  openMultiPicker,
});

// ==================== CONTEXT MENU ====================
function hideContextMenu() {
  $('ctx-menu')?.classList.add('hidden');
}
function showContextMenu(x, y, items) {
  const menu = $('ctx-menu');
  if (!menu) return;
  menu.innerHTML = items
    .map((it, idx) =>
      it.sep
        ? '<div class="pop-sep"></div>'
        : `<button type="button" class="pop-item ${it.danger ? 'danger' : ''}" data-cidx="${idx}">${escapeHtml(it.label)}</button>`
    )
    .join('');
  menu.classList.remove('hidden');
  const left = Math.max(8, Math.min(x, window.innerWidth - 210));
  const top = Math.max(8, Math.min(y, window.innerHeight - 260));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  menu.onclick = (ev) => {
    const b = ev.target.closest('[data-cidx]');
    if (!b) return;
    hideContextMenu();
    items[Number(b.dataset.cidx)]?.action?.();
  };
}

// ==================== VIRTUALIZED GRID / LIST ====================
let cleanupVirtual = null;
function cardHtml(f) {
  const sel = state.selectedIds.has(f.file_id);
  const cached = getCachedThumbUrl(f);
  const pct = f.duration_sec && f.resume_position_sec ? Math.min(100, Math.round((f.resume_position_sec / f.duration_sec) * 100)) : 0;
  return `<div class="media-card ${sel ? 'selected' : ''} ${cached ? 'thumb-ready' : ''}" data-fid="${f.file_id}" data-thumb-oid="${escapeHtml(f.object_id)}">
    <div class="card-thumb-wrap">
      <div class="card-thumb-ph" aria-hidden="true">${icon(f.media_kind === 'VIDEO' ? 'video' : 'image', 28)}</div>
      <img data-thumb-img="1" ${cached ? `src="${escapeHtml(cached)}"` : ''} class="${cached ? 'is-loaded' : ''}" loading="lazy" decoding="async" alt="" />
      <input type="checkbox" class="card-check" ${sel ? 'checked' : ''} aria-label="Chọn" />
      <button type="button" class="card-star-btn ${f.is_favorite ? 'is-fav' : ''}" data-act="fav" title="Yêu thích">${icon(f.is_favorite ? 'starFill' : 'star', 13)}</button>
      <button type="button" class="card-more" data-act="more" title="Tùy chọn">${icon('more', 14)}</button>
      <span class="card-badge">${f.media_kind === 'VIDEO' ? formatDuration(f.duration_sec) : 'ẢNH'}</span>
      ${pct > 0 ? `<div class="card-progress"><div class="card-progress-fill" style="width:${pct}%"></div></div>` : ''}
    </div>
    <div class="card-body">
      <div class="card-title" title="${escapeHtml(f.display_name)}">${escapeHtml(f.display_name)}</div>
      <div class="card-sub"><span>${formatBytes(f.original_size)}</span><span>${f.is_hidden_vault ? '🔒 ' : ''}${f.desired_replicas >= 2 ? '2x' : ''}</span></div>
    </div>
  </div>`;
}

function rowHtml(f) {
  const sel = state.selectedIds.has(f.file_id);
  const cached = getCachedThumbUrl(f);
  return `<div class="file-row ${sel ? 'selected' : ''} ${cached ? 'thumb-ready' : ''}" data-fid="${f.file_id}" data-thumb-oid="${escapeHtml(f.object_id)}">
    <input type="checkbox" class="card-check" ${sel ? 'checked' : ''} />
    <img data-thumb-img="1" ${cached ? `src="${escapeHtml(cached)}"` : ''} class="${cached ? 'is-loaded' : ''}" alt="" />
    <div class="row-name" title="${escapeHtml(f.display_name)}">${f.is_favorite ? '★ ' : ''}${escapeHtml(f.display_name)}</div>
    <div>${f.media_kind === 'VIDEO' ? formatDuration(f.duration_sec) : 'Ảnh'}</div>
    <div>${formatBytes(f.original_size)}</div>
    <div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(f.virtual_folder)}</div>
    <button type="button" class="btn-mini-round" data-act="more">${icon('more', 13)}</button>
  </div>`;
}

function mountVirtualExplorer(area, fileHost, files, isList) {
  fileHost.style.position = 'relative';
  fileHost.style.width = '100%';
  const winEl = document.createElement('div');
  winEl.className = isList ? 'file-list' : 'media-grid';
  winEl.style.cssText = 'position:absolute;top:0;left:0;right:0;will-change:transform;transform:translate3d(0,0,0)';
  fileHost.appendChild(winEl);

  const parser = document.createElement('div');
  const nodeMap = new Map();
  let cols = 1;
  let rowH = isList ? 46 : 220;
  let totalRows = files.length;
  let hostOffset = 0;
  let prevStart = -1;
  let prevEnd = -1;
  let rafId = 0;

  const makeNode = (f) => {
    parser.innerHTML = isList ? rowHtml(f) : cardHtml(f);
    return parser.firstElementChild;
  };

  const measure = () => {
    if (!winEl.firstElementChild && files.length) {
      const sample = makeNode(files[0]);
      nodeMap.set(files[0].file_id, sample);
      winEl.appendChild(sample);
      thumbObserver.observeElement(sample);
    }
    if (isList) {
      cols = 1;
      rowH = Math.max(44, (winEl.firstElementChild?.offsetHeight || 42) + 3);
      totalRows = files.length;
    } else {
      const minW = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--grid-min-col'), 10) || 225;
      const w = fileHost.clientWidth || Math.max(260, area.clientWidth - 40);
      cols = Math.max(1, Math.floor((w + 14) / (minW + 14)));
      rowH = Math.max(170, (winEl.firstElementChild?.offsetHeight || 205) + 14);
      totalRows = Math.ceil(files.length / cols);
    }
    fileHost.style.height = `${Math.max(0, totalRows * rowH)}px`;
    hostOffset = fileHost.offsetTop;
  };

  const renderWin = (force = false) => {
    const scrollIn = Math.max(0, area.scrollTop - hostOffset);
    const viewH = area.clientHeight || 720;
    const startRow = Math.max(0, Math.floor(scrollIn / rowH) - 2);
    const endRow = Math.min(totalRows - 1, Math.ceil((scrollIn + viewH) / rowH) + 2);
    if (!force && startRow === prevStart && endRow === prevEnd) return;
    prevStart = startRow;
    prevEnd = endRow;
    const sIdx = startRow * cols;
    const eIdx = Math.min(files.length, (endRow + 1) * cols);
    const keep = new Set();
    for (let i = sIdx; i < eIdx; i++) keep.add(files[i].file_id);
    for (const [fid, node] of nodeMap.entries()) {
      if (!keep.has(fid)) {
        thumbObserver.unobserveElement(node);
        node.remove();
        nodeMap.delete(fid);
      }
    }
    let cursor = winEl.firstElementChild;
    for (let i = sIdx; i < eIdx; i++) {
      const f = files[i];
      let node = nodeMap.get(f.file_id);
      if (!node) {
        node = makeNode(f);
        nodeMap.set(f.file_id, node);
        thumbObserver.observeElement(node);
      }
      if (node === cursor) cursor = cursor.nextElementSibling;
      else winEl.insertBefore(node, cursor);
    }
    winEl.style.transform = `translate3d(0, ${startRow * rowH}px, 0)`;
  };

  measure();
  renderWin(true);
  const onScroll = () => {
    if (rafId) return;
    rafId = requestAnimationFrame(() => { rafId = 0; renderWin(false); });
  };
  area.addEventListener('scroll', onScroll, { passive: true });
  const ro = new ResizeObserver(() => {
    if (rafId) return;
    rafId = requestAnimationFrame(() => { rafId = 0; measure(); renderWin(true); });
  });
  ro.observe(area);

  return () => {
    if (rafId) cancelAnimationFrame(rafId);
    area.removeEventListener('scroll', onScroll);
    ro.disconnect();
    for (const n of nodeMap.values()) thumbObserver.unobserveElement(n);
    nodeMap.clear();
  };
}

// ==================== RENDER SPACES ====================
function renderExploreSpace() {
  const host = $('explore-content');
  if (!host) return;
  const sum = store.getExploreSummary();
  const s = sum.stats;
  const filter = state.exploreFilter;
  const videoPct = s.totalFiles ? Math.round((s.videoCount / s.totalFiles) * 100) : 0;
  const vy = Math.round(120 - Math.max(12, videoPct) * 0.85);
  const iy = Math.round(120 - Math.max(12, 100 - videoPct) * 0.72);
  const topFolder = sum.featuredFolders[0];
  const topResume = sum.continueWatching[0];
  const gridItems = filter === 'VIDEO' ? sum.recentAddedVideos : filter === 'IMAGE' ? sum.recentAddedImages : sum.recentAdded;
  const viewedItems = filter === 'VIDEO' ? sum.recentViewedVideos : filter === 'IMAGE' ? sum.recentViewedImages : sum.recentViewed;

  const avatarStack = (list, fallbackIco) => {
    const srcList = list.slice(0, 3).filter(Boolean);
    if (!srcList.length) return `<div class="sc-avatars"><span class="sc-avatar">${icon(fallbackIco, 15)}</span></div>`;
    return `<div class="sc-avatars">${srcList
      .map((f) => {
        const c = getCachedThumbUrl(f);
        return `<span class="sc-avatar ${c ? 'thumb-ready' : ''}" data-thumb-oid="${escapeHtml(f.object_id)}">${icon(fallbackIco, 14)}<img data-thumb-img="1" ${c ? `src="${escapeHtml(c)}"` : ''} class="${c ? 'is-loaded' : ''}" alt="" /></span>`;
      })
      .join('')}</div>`;
  };

  host.innerHTML = `
    <div class="emv-filter-row">
      <button type="button" class="emv-pill ${filter === 'all' ? 'active' : ''}" data-hf="all">Tất cả</button>
      <button type="button" class="emv-pill ${filter === 'VIDEO' ? 'active' : ''}" data-hf="VIDEO">Video</button>
      <button type="button" class="emv-pill ${filter === 'IMAGE' ? 'active' : ''}" data-hf="IMAGE">Ảnh</button>
      <button type="button" class="emv-pill ${filter === 'folders' ? 'active' : ''}" data-hf="folders">Thư mục nổi bật</button>
    </div>

    <section class="emv-hero-card">
      <div class="hero-chart-col">
        <div class="hero-chart-head">
          <span>Tổng quan kho lưu trữ</span>
          <div class="hero-chart-legend">
            <span><i class="legend-dot" style="background:var(--accent)"></i>Video</span>
            <span><i class="legend-dot" style="background:var(--muted)"></i>Ảnh</span>
          </div>
        </div>
        <svg viewBox="0 0 420 144" class="hero-svg-chart" aria-hidden="true">
          <g stroke="currentColor" stroke-opacity="0.1" stroke-dasharray="3 3">
            <line x1="20" y1="20" x2="405" y2="20"/><line x1="20" y1="54" x2="405" y2="54"/>
            <line x1="20" y1="88" x2="405" y2="88"/><line x1="20" y1="122" x2="405" y2="122"/>
          </g>
          <polyline fill="none" stroke="currentColor" stroke-opacity="0.3" stroke-width="2.4" points="28,116 122,98 214,68 308,82 396,${iy}"/>
          <polyline fill="none" stroke="var(--accent)" stroke-width="3" points="28,96 122,${Math.min(115, vy + 22)} 214,${vy + 8} 308,${Math.max(26, vy + 4)} 396,${vy}"/>
          <g fill="var(--accent)"><circle cx="28" cy="96" r="4"/><circle cx="396" cy="${vy}" r="4"/></g>
          <g font-size="12" fill="currentColor" opacity="0.6">
            <text x="20" y="140">Video ${videoPct}%</text>
            <text x="180" y="140">${s.folderCount} thư mục</text>
            <text x="340" y="140">${formatBytes(s.totalBytes)}</text>
          </g>
        </svg>
        <div class="hero-chart-metrics">
          <span>Video: <strong>${s.videoCount.toLocaleString('vi-VN')}</strong></span><span>·</span>
          <span>Ảnh: <strong>${s.imageCount.toLocaleString('vi-VN')}</strong></span><span>·</span>
          <span>Yêu thích: <strong>${s.favoriteCount.toLocaleString('vi-VN')}</strong></span>
        </div>
      </div>

      <div class="hero-shortcuts-col">
        <button type="button" class="hero-shortcut-card" data-exp-act="top-folder">
          ${avatarStack(sum.featuredFolders.map((x) => x.coverFile), 'folder')}
          <div class="sc-copy">
            <div class="sc-title">${topFolder ? `Thư mục nổi bật · ${escapeHtml(topFolder.name)}` : 'Thư mục của tôi'}</div>
            <div class="sc-desc">${topFolder ? `${topFolder.totalFiles} tệp · ${formatBytes(topFolder.totalBytes)}` : 'Mở toàn bộ thư mục lưu trữ'}</div>
          </div>
        </button>
        <button type="button" class="hero-shortcut-card is-featured" data-exp-act="resume">
          ${avatarStack(sum.continueWatching.length ? sum.continueWatching : sum.recentViewed, 'play')}
          <div class="sc-copy">
            <div class="sc-title">${sum.continueWatching.length ? `Tiếp tục xem (${sum.continueWatching.length} video đang dở)` : 'Tiếp tục xem gần đây'}</div>
            <div class="sc-desc">${topResume ? `${escapeHtml(topResume.display_name)} · ${formatDuration(topResume.resume_position_sec)}` : 'Mở lịch sử xem gần đây'}</div>
          </div>
        </button>
        <button type="button" class="hero-shortcut-card" data-exp-act="favorites">
          ${avatarStack(sum.favoritePreview, 'starFill')}
          <div class="sc-copy">
            <div class="sc-title">Yêu thích &amp; Đã gắn sao</div>
            <div class="sc-desc">${s.favoriteCount} video và ảnh nổi bật</div>
          </div>
        </button>
      </div>
    </section>

    <section>
      <div class="section-head">
        <h3>${filter === 'folders' ? 'Thư mục nổi bật' : filter === 'VIDEO' ? 'Video mới thêm' : filter === 'IMAGE' ? 'Ảnh mới thêm' : 'Mới thêm gần đây'}</h3>
        <button type="button" class="btn-link" data-exp-act="library">Mở toàn bộ Thư viện →</button>
      </div>
      ${
        filter === 'folders'
          ? `<div class="featured-folder-grid">${sum.featuredFolders
              .map(
                (fd) => `<div class="featured-folder-card" data-exp-folder="${escapeHtml(fd.path)}" ${fd.coverFile ? `data-thumb-oid="${escapeHtml(fd.coverFile.object_id)}"` : ''}>
                  <img data-thumb-img="1" alt="" />
                  <div class="ff-overlay">
                    <div class="ff-title">${escapeHtml(fd.name)}</div>
                    <div class="ff-meta"><span>${fd.totalFiles} tệp</span><span>${formatBytes(fd.totalBytes)}</span></div>
                  </div>
                </div>`
              )
              .join('') || '<div class="gacha-empty">Chưa có thư mục nào.</div>'}</div>`
          : `<div class="explore-media-grid">${gridItems.slice(0, 8).map(cardHtml).join('') || '<div class="gacha-empty">Kho chưa có dữ liệu.</div>'}</div>`
      }
    </section>

    ${
      filter === 'folders'
        ? ''
        : `<section>
            <div class="section-head">
              <h3>Xem gần đây${sum.includePrivate ? ' <span class="badge">Kèm Riêng tư</span>' : ''}</h3>
              <div>
                ${viewedItems.length ? '<button type="button" class="btn-link" data-exp-act="clear-history">Xóa lịch sử</button>' : ''}
                <button type="button" class="btn-link" data-exp-act="recent">Xem tất cả →</button>
              </div>
            </div>
            <div class="explore-media-grid">${viewedItems.slice(0, 8).map(cardHtml).join('') || '<div class="gacha-empty">Các video và ảnh bạn vừa mở sẽ xuất hiện tại đây.</div>'}</div>
          </section>`
    }`;

  thumbObserver.observe(host);
  $('view-subtitle').textContent = `${s.totalFiles.toLocaleString('vi-VN')} tệp · ${formatBytes(s.totalBytes)} · ${s.folderCount} thư mục`;

  host.onclick = (ev) => {
    const hf = ev.target.closest('[data-hf]');
    if (hf) { state.exploreFilter = hf.dataset.hf; renderExploreSpace(); return; }
    const fd = ev.target.closest('[data-exp-folder]');
    if (fd) { navigateToFolder(fd.dataset.expFolder, false); return; }
    const card = ev.target.closest('.media-card[data-fid]');
    if (card) {
      const f = store.fileById.get(Number(card.dataset.fid));
      if (!f) return;
      if (ev.target.closest('[data-act="fav"]')) {
        store.setFilesFavorite([f.file_id], !f.is_favorite);
        onStoreMutated();
      } else {
        openFile(f);
      }
      return;
    }
    const act = ev.target.closest('[data-exp-act]')?.dataset.expAct;
    if (act === 'top-folder' && topFolder) navigateToFolder(topFolder.path, false);
    else if (act === 'library' || act === 'top-folder') { state.mainTab = 'library'; state.view = 'folders'; state.folderPath = '/'; renderCurrentSpace(); }
    else if (act === 'resume') { if (topResume) openFile(topResume); else { state.mainTab = 'library'; state.libPill = 'recent'; state.view = 'recent'; renderCurrentSpace(); } }
    else if (act === 'favorites') { state.mainTab = 'library'; state.libPill = 'favorites'; state.view = 'favorites'; renderCurrentSpace(); }
    else if (act === 'recent') { state.mainTab = 'library'; state.libPill = 'recent'; state.view = 'recent'; renderCurrentSpace(); }
    else if (act === 'clear-history') {
      openConfirmModal({
        title: 'Xóa lịch sử xem gần đây?',
        message: 'Chỉ xóa mốc thời gian đã xem, không xóa tệp hay thẻ.',
        confirmLabel: 'Xóa lịch sử',
        danger: true,
        onConfirm: () => { store.clearAllWatchHistory(); onStoreMutated(); showToast('Đã xóa lịch sử xem'); },
      });
    }
  };
}

function renderFolderTree() {
  const listEl = $('tree-list');
  const drawer = $('library-tree-drawer');
  if (!listEl || !drawer) return;
  const isPriv = state.view === 'private';
  const showTree = state.treeOpen && (state.view === 'folders' || state.view === 'private');
  drawer.classList.toggle('hidden', !showTree);
  if (!showTree) return;

  const treeData = store.listFolders(isPriv);
  const childrenOf = new Map();
  for (const n of treeData.folders) {
    if (!childrenOf.has(n.parent)) childrenOf.set(n.parent, []);
    childrenOf.get(n.parent).push(n);
  }
  const rows = [
    `<div class="tree-row ${state.folderPath === '/' ? 'active' : ''}" data-tpath="/">
      <span class="tree-caret"></span>
      ${icon(isPriv ? 'lock' : 'folder', 14)}
      <span class="tree-name">${isPriv ? 'Gốc Riêng tư' : 'Thư mục của tôi'}</span>
      <span class="tree-count">${treeData.totalFiles || ''}</span>
    </div>`,
  ];
  const walk = (parent, depth) => {
    for (const n of childrenOf.get(parent) || []) {
      const kids = childrenOf.get(n.path) || [];
      const key = `${isPriv ? 'p' : 'n'}:${n.path}`;
      const open = state.expanded.has(key);
      rows.push(`<div class="tree-row ${state.folderPath === n.path ? 'active' : ''}" data-tpath="${escapeHtml(n.path)}" style="padding-left:${10 + depth * 14}px">
        <span class="tree-caret" data-caret="${kids.length ? '1' : '0'}">${kids.length ? (open ? '▾' : '▸') : ''}</span>
        ${icon(isPriv ? 'lock' : 'folder', 13)}
        <span class="tree-name">${escapeHtml(n.name)}</span>
        <span class="tree-count">${n.totalFiles || ''}</span>
      </div>`);
      if (kids.length && open) walk(n.path, depth + 1);
    }
  };
  walk('/', 0);
  listEl.innerHTML = rows.join('');

  listEl.onclick = (ev) => {
    const row = ev.target.closest('.tree-row[data-tpath]');
    if (!row) return;
    const p = row.dataset.tpath;
    const key = `${isPriv ? 'p' : 'n'}:${p}`;
    if (ev.target.closest('[data-caret="1"]')) {
      if (state.expanded.has(key)) state.expanded.delete(key);
      else state.expanded.add(key);
      renderFolderTree();
      return;
    }
    navigateToFolder(p, isPriv);
  };
  listEl.oncontextmenu = (ev) => {
    const row = ev.target.closest('.tree-row[data-tpath]');
    if (!row || row.dataset.tpath === '/') return;
    ev.preventDefault();
    const p = row.dataset.tpath;
    showContextMenu(ev.clientX, ev.clientY, [
      { label: 'Mở thư mục', action: () => navigateToFolder(p, isPriv) },
      { label: 'Đổi tên thư mục', action: () => openPromptModal({ title: 'Đổi tên thư mục', label: 'Đường dẫn mới', value: p, onConfirm: (v) => { store.relocateFolder(p, v, isPriv); onStoreMutated(); } }) },
      { sep: true },
      { label: 'Xóa thư mục', danger: true, action: () => openConfirmModal({ title: 'Xóa thư mục?', message: `Chuyển toàn bộ tệp trong ${p} vào Thùng rác?`, danger: true, onConfirm: () => { store.deleteFolder(p, isPriv); if (state.folderPath === p) state.folderPath = '/'; onStoreMutated(); } }) },
    ]);
  };
}

function renderBreadcrumb() {
  const el = $('breadcrumb');
  if (!el) return;
  if (state.view !== 'folders' && state.view !== 'private') {
    el.innerHTML = '';
    return;
  }
  const segs = state.folderPath.split('/').filter(Boolean);
  const rootLbl = state.view === 'private' ? 'Riêng tư' : 'Thư mục của tôi';
  const parts = [`<span class="crumb ${segs.length ? '' : 'current'}" data-bpath="/">${rootLbl}</span>`];
  let acc = '';
  segs.forEach((seg, i) => {
    acc += `/${seg}`;
    parts.push('<span style="color:var(--muted)">›</span>');
    parts.push(`<span class="crumb ${i === segs.length - 1 ? 'current' : ''}" data-bpath="${escapeHtml(acc)}">${escapeHtml(seg)}</span>`);
  });
  for (const tid of state.activeTagIds) {
    const t = store.tags.find((x) => x.tag_id === tid);
    if (t) parts.push(`<span class="crumb-filter" data-clear-tid="${t.tag_id}">#${escapeHtml(t.tag_name)} ✕</span>`);
  }
  el.innerHTML = parts.join('');
  el.onclick = (ev) => {
    const c = ev.target.closest('[data-bpath]');
    if (c) navigateToFolder(c.dataset.bpath, state.view === 'private');
    const ct = ev.target.closest('[data-clear-tid]');
    if (ct) { state.activeTagIds.delete(Number(ct.dataset.clearTid)); renderLibrarySpace(); }
  };
}

function renderDetailsPanel() {
  const panel = $('details-panel');
  if (!panel) return;
  panel.classList.toggle('hidden', !state.detailsOpen || (state.mainTab !== 'library' && state.mainTab !== 'private' && state.mainTab !== 'collections' && state.mainTab !== 'trash'));
  if (panel.classList.contains('hidden')) return;
  if (!state.selectedIds.size) {
    panel.innerHTML = `<div class="dp-title">Chi tiết &amp; Vị trí lưu</div><p style="font-size:12.5px;color:var(--muted)">Chọn 1 tệp để xem tài khoản Google Drive chứa mảnh, thông số video/ảnh, thẻ và ghi chú.</p>`;
    return;
  }
  const fid = [...state.selectedIds][0];
  const d = store.getFileDetails(fid);
  if (!d) return;
  const cached = getCachedThumbUrl(d);
  panel.innerHTML = `
    <img class="dp-thumb" src="${escapeHtml(cached)}" alt="" />
    <div class="dp-title">${escapeHtml(d.display_name)}</div>
    <div class="dp-sub">${d.media_kind === 'VIDEO' ? 'Video' : 'Ảnh'} · ${formatBytes(d.original_size)} ${d.is_hidden_vault ? '· 🔒 Riêng tư' : ''}</div>
    <div class="dp-h">Thông tin</div>
    <div class="dp-kv"><span>Thư mục</span><span>${escapeHtml(d.virtual_folder)}</span></div>
    ${d.width ? `<div class="dp-kv"><span>Độ phân giải</span><span>${d.width}×${d.height}</span></div>` : ''}
    ${d.duration_sec ? `<div class="dp-kv"><span>Thời lượng</span><span>${formatDuration(d.duration_sec)}</span></div>` : ''}
    ${d.video_codec ? `<div class="dp-kv"><span>Codec</span><span>${escapeHtml(d.video_codec.toUpperCase())}</span></div>` : ''}
    <div class="dp-h">Google Drive (${d.replicas.length} bản sao)</div>
    ${d.replicas.map((r) => `<div class="dp-node"><strong>Bản ${r.replica_slot + 1}:</strong> ${escapeHtml(r.email)}<div style="color:var(--muted)">${r.chunks} mảnh · ${formatBytes(r.bytes)}</div></div>`).join('') || '<div class="dp-node">Chưa có thông tin mảnh.</div>'}
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px">
      <button type="button" id="dp-btn-tags" class="btn btn-sm">Gắn thẻ</button>
      <button type="button" id="dp-btn-pl" class="btn btn-sm">Playlist</button>
      <button type="button" id="dp-btn-dl" class="btn btn-sm">Tải gốc</button>
    </div>`;
  panel.querySelector('#dp-btn-tags')?.addEventListener('click', () => openMultiPicker('tags', [fid]));
  panel.querySelector('#dp-btn-pl')?.addEventListener('click', () => openMultiPicker('playlists', [fid]));
  panel.querySelector('#dp-btn-dl')?.addEventListener('click', () => downloadOriginalFile(d));
}

function refreshSelectionBar() {
  const bar = $('selection-bar');
  const cnt = state.selectedIds.size;
  $('content-area')?.classList.toggle('selecting', cnt > 0);
  bar?.classList.toggle('hidden', cnt === 0);
  if (cnt > 0) {
    $('bulk-count').textContent = `${cnt} đã chọn`;
    const inTrash = state.view === 'trash';
    $('btn-bulk-restore')?.classList.toggle('hidden', !inTrash);
    $('btn-bulk-star')?.classList.toggle('hidden', inTrash);
    $('btn-bulk-tag')?.classList.toggle('hidden', inTrash);
    $('btn-bulk-playlist')?.classList.toggle('hidden', inTrash);
    $('btn-bulk-move')?.classList.toggle('hidden', inTrash);
    $('btn-bulk-rename')?.classList.toggle('hidden', inTrash);
    $('btn-bulk-private')?.classList.toggle('hidden', inTrash || !store.privateUnlocked);
    $('btn-bulk-trash').textContent = inTrash ? 'Xóa vĩnh viễn' : 'Xóa';
  }
  renderDetailsPanel();
}

function renderLibrarySpace() {
  const isCol = state.mainTab === 'collections';
  const isPriv = state.mainTab === 'private';
  const isTrash = state.mainTab === 'trash';
  const privLocked = isPriv && !store.privateUnlocked;
  const showAlbumGrid = isCol && state.colPill === 'playlists' && state.view !== 'playlist';

  $('subbar-library')?.classList.toggle('hidden', isCol || isPriv || isTrash);
  $('subbar-collections')?.classList.toggle('hidden', !isCol);
  $('subbar-private')?.classList.toggle('hidden', !isPriv);
  $('subbar-trash')?.classList.toggle('hidden', !isTrash);
  $('btn-private-lock')?.classList.toggle('hidden', !store.privateUnlocked);
  $('btn-back-playlists')?.classList.toggle('hidden', !(isCol && state.view === 'playlist'));

  document.querySelectorAll('[data-lib-pill]').forEach((b) => b.classList.toggle('active', b.dataset.libPill === state.libPill));
  document.querySelectorAll('[data-col-pill]').forEach((b) => b.classList.toggle('active', b.dataset.colPill === state.colPill));

  $('private-inline-lock')?.classList.toggle('hidden', !privLocked);
  $('collections-playlists-view')?.classList.toggle('hidden', !showAlbumGrid);
  $('collections-tags-bar')?.classList.toggle('hidden', !(isCol && state.colPill === 'tags'));

  const showSplit = !privLocked && !showAlbumGrid;
  $('toolbar-normal')?.classList.toggle('hidden', !showSplit);
  $('breadcrumb')?.classList.toggle('hidden', !showSplit);
  $('library-split-body')?.classList.toggle('hidden', !showSplit);

  if (privLocked) {
    $('view-subtitle').textContent = 'Đang khóa bằng PIN 6 số';
    return;
  }

  if (showAlbumGrid) {
    const grid = $('playlist-grid');
    grid.innerHTML = store.playlists.length
      ? store.playlists
          .map((p) => {
            const cover = p.cover_object_id ? store.mediaById.get(p.cover_object_id) : null;
            const cached = cover ? getCachedThumbUrl(cover) : '';
            return `<div class="playlist-album-card" data-pl-id="${p.playlist_id}">
              <div class="pl-cover">${cached ? `<img src="${escapeHtml(cached)}" alt="" />` : icon('playlist', 34)}</div>
              <div class="pl-meta">
                <div style="min-width:0"><div class="pl-title">${escapeHtml(p.title)}</div><div class="pl-count">${p.item_count} tệp</div></div>
                <button type="button" class="btn-mini-round" data-pl-del="${p.playlist_id}" title="Xóa Playlist">✕</button>
              </div>
            </div>`;
          })
          .join('')
      : `<div class="gacha-empty">Chưa có Playlist nào. Bấm <strong>+ Playlist</strong> để tạo.</div>`;
    grid.onclick = (ev) => {
      const del = ev.target.closest('[data-pl-del]');
      if (del) {
        ev.stopPropagation();
        store.deletePlaylist(Number(del.dataset.plDel));
        onStoreMutated();
        return;
      }
      const card = ev.target.closest('[data-pl-id]');
      if (card) {
        state.view = 'playlist';
        state.activePlaylistId = Number(card.dataset.plId);
        renderLibrarySpace();
      }
    };
    $('view-subtitle').textContent = `${store.playlists.length} danh sách phát`;
    return;
  }

  if (isCol && state.colPill === 'tags') {
    const tList = $('tag-pill-list');
    const visTags = store.tags.filter((t) => t.key_scope === 'NORMAL' || (store.privateUnlocked && t.key_scope === 'HIDDEN'));
    tList.innerHTML = visTags
      .map((t) => `<button type="button" class="pick-chip ${state.activeTagIds.has(t.tag_id) ? 'active' : ''}" data-tid="${t.tag_id}" style="--chip-color:${escapeHtml(t.color_hex)}"><span class="chip-dot" style="background:${escapeHtml(t.color_hex)}"></span><span>${t.key_scope === 'HIDDEN' ? '🔒 ' : ''}#${escapeHtml(t.tag_name)} (${t.item_count})</span></button>`)
      .join('') || '<span style="color:var(--muted);font-size:12.5px">Chưa có thẻ nào.</span>';
    tList.onclick = (ev) => {
      const b = ev.target.closest('[data-tid]');
      if (!b) return;
      const id = Number(b.dataset.tid);
      if (state.activeTagIds.has(id)) state.activeTagIds.delete(id);
      else state.activeTagIds.add(id);
      renderLibrarySpace();
    };
  }

  renderFolderTree();
  renderBreadcrumb();

  const isSearch = Boolean(state.search.trim() || state.activeTagIds.size > 0);
  const queryRes = store.queryFiles({
    excludeHidden: state.view !== 'private' && !store.privateUnlocked,
    hiddenOnly: state.view === 'private',
    folder: state.view === 'folders' || state.view === 'private' ? state.folderPath : null,
    includeSub: isSearch,
    trashed: state.view === 'trash',
    recent: state.view === 'recent',
    favoritesOnly: state.view === 'favorites',
    playlistId: state.view === 'playlist' ? state.activePlaylistId : null,
    tagIds: state.activeTagIds.size ? [...state.activeTagIds] : null,
    untaggedOnly: (isCol && state.colPill === 'untagged') || state.quickFilter === 'untagged',
    minHeight: $('filter-res')?.value ? Number($('filter-res').value) : state.quickFilter === '4k' ? 2160 : 0,
    mirroredOnly: $('filter-mirror')?.value === '2' || state.quickFilter === 'mirror',
    search: state.search,
    sortBy: state.sortBy,
    sortDir: state.sortDir,
  });

  let vid = 0;
  let img = 0;
  for (const f of queryRes) {
    if (f.media_kind === 'VIDEO') vid += 1;
    else img += 1;
  }
  $('count-all').textContent = String(queryRes.length);
  $('count-video').textContent = String(vid);
  $('count-image').textContent = String(img);

  state.shownFiles = queryRes.filter((f) => {
    if (state.typeFilter && f.media_kind !== state.typeFilter) return false;
    if (state.quickFilter === 'unwatched' && (f.last_opened_at || f.resume_position_sec > 3)) return false;
    return true;
  });

  const treeData = store.listFolders(state.view === 'private');
  state.subfolders = (state.view === 'folders' || state.view === 'private') && !isSearch
    ? treeData.folders.filter((n) => n.parent === state.folderPath)
    : [];

  $('btn-clear-recent-history')?.classList.toggle('hidden', !(state.view === 'recent' && state.shownFiles.length > 0));
  $('view-subtitle').textContent = `${state.folderPath === '/' ? '' : state.folderPath + ' · '}${state.shownFiles.length} tệp`;

  if (cleanupVirtual) { cleanupVirtual(); cleanupVirtual = null; }
  const area = $('content-area');
  const listHead = $('list-head');
  const root = document.createElement('div');

  listHead.innerHTML = state.shownFiles.length
    ? `<label class="chk-lbl"><input type="checkbox" id="chk-select-all" /> Chọn tất cả</label><span>${state.subfolders.length ? `${state.subfolders.length} thư mục · ` : ''}${state.shownFiles.length} tệp</span>`
    : '';
  listHead.querySelector('#chk-select-all')?.addEventListener('change', (ev) => {
    state.selectedIds.clear();
    if (ev.target.checked) for (const f of state.shownFiles) state.selectedIds.add(f.file_id);
    refreshSelectionBar();
    renderLibrarySpace();
  });

  if (state.subfolders.length) {
    const t = document.createElement('div');
    t.className = 'section-title';
    t.textContent = 'THƯ MỤC';
    const fg = document.createElement('div');
    fg.className = 'folder-grid';
    fg.innerHTML = state.subfolders
      .map(
        (n) => `<div class="folder-card" data-fdpath="${escapeHtml(n.path)}">
          <span class="folder-icon">${icon(state.view === 'private' ? 'lock' : 'folder', 20)}</span>
          <div class="folder-info"><div class="folder-name">${escapeHtml(n.name)}</div><div class="folder-meta">${n.totalFiles} tệp · ${formatBytes(n.totalBytes)}</div></div>
        </div>`
      )
      .join('');
    root.append(t, fg);
  }

  if (state.shownFiles.length) {
    const fileHost = document.createElement('div');
    const isList = state.layout === 'list';
    if (state.subfolders.length) {
      const t = document.createElement('div');
      t.className = 'section-title';
      t.textContent = 'TỆP';
      root.appendChild(t);
    }
    if (isList) {
      const hd = document.createElement('div');
      hd.className = 'file-row head';
      hd.innerHTML = '<span></span><span></span><span>TÊN</span><span>THỜI LƯỢNG</span><span>CỠ</span><span>THƯ MỤC</span><span></span>';
      root.appendChild(hd);
    }
    root.appendChild(fileHost);
    area.replaceChildren(root);

    if (state.shownFiles.length <= 60) {
      fileHost.className = isList ? 'file-list' : 'media-grid';
      fileHost.innerHTML = state.shownFiles.map((f) => (isList ? rowHtml(f) : cardHtml(f))).join('');
      thumbObserver.observe(fileHost);
    } else {
      cleanupVirtual = mountVirtualExplorer(area, fileHost, state.shownFiles, isList);
    }
  } else if (!state.subfolders.length) {
    area.innerHTML = '<div class="gacha-empty" style="text-align:center;padding:42px">Không có tệp hoặc thư mục nào để hiển thị.</div>';
  } else {
    area.replaceChildren(root);
  }

  refreshSelectionBar();

  area.onclick = (ev) => {
    const fc = ev.target.closest('.folder-card[data-fdpath]');
    if (fc) { navigateToFolder(fc.dataset.fdpath, state.view === 'private'); return; }
    const card = ev.target.closest('[data-fid]');
    if (!card) return;
    const fid = Number(card.dataset.fid);
    const f = store.fileById.get(fid);
    if (!f) return;

    if (ev.target.closest('.card-check')) {
      if (state.selectedIds.has(fid)) state.selectedIds.delete(fid);
      else state.selectedIds.add(fid);
      card.classList.toggle('selected', state.selectedIds.has(fid));
      refreshSelectionBar();
      return;
    }
    if (ev.target.closest('[data-act="fav"]')) {
      store.setFilesFavorite([fid], !f.is_favorite);
      onStoreMutated();
      return;
    }
    if (ev.target.closest('[data-act="more"]')) {
      const r = card.getBoundingClientRect();
      openFileContextMenu(r.right - 10, r.top + 32, f);
      return;
    }
    if (ev.shiftKey || ev.ctrlKey || ev.metaKey) {
      if (state.selectedIds.has(fid)) state.selectedIds.delete(fid);
      else state.selectedIds.add(fid);
      card.classList.toggle('selected', state.selectedIds.has(fid));
      refreshSelectionBar();
      return;
    }
    openFile(f);
  };
  area.oncontextmenu = (ev) => {
    const card = ev.target.closest('[data-fid]');
    if (!card) return;
    ev.preventDefault();
    const f = store.fileById.get(Number(card.dataset.fid));
    if (f) openFileContextMenu(ev.clientX, ev.clientY, f);
  };
}

function openFileContextMenu(x, y, f) {
  if (!state.selectedIds.has(f.file_id)) {
    state.selectedIds.clear();
    state.selectedIds.add(f.file_id);
    refreshSelectionBar();
  }
  const ids = [...state.selectedIds];
  if (state.view === 'trash') {
    showContextMenu(x, y, [
      { label: 'Khôi phục', action: () => { store.restoreFromTrash(ids); state.selectedIds.clear(); onStoreMutated(); } },
      { label: 'Xóa vĩnh viễn', danger: true, action: () => { store.purgeTrash(ids); state.selectedIds.clear(); onStoreMutated(); } },
    ]);
    return;
  }
  const items = [
    { label: 'Mở xem', action: () => openFile(f) },
    { label: f.is_favorite ? 'Bỏ yêu thích' : 'Yêu thích', action: () => { store.setFilesFavorite(ids, !f.is_favorite); onStoreMutated(); } },
    { label: 'Gắn thẻ...', action: () => openMultiPicker('tags', ids) },
    { label: 'Thêm vào Playlist...', action: () => openMultiPicker('playlists', ids) },
    { label: 'Di chuyển tới...', action: () => openMoveModal(ids) },
    { label: ids.length > 1 ? 'Đổi tên hàng loạt...' : 'Đổi tên', action: () => openBatchRenameModal(ids) },
  ];
  if (store.privateUnlocked) {
    items.push({ label: f.is_hidden_vault ? 'Bỏ khỏi Riêng tư' : 'Chuyển vào Riêng tư', action: () => { store.setFilesPrivate(ids, !f.is_hidden_vault); state.selectedIds.clear(); onStoreMutated(); } });
  }
  items.push(
    { sep: true },
    { label: 'Tải về bản gốc', action: () => downloadOriginalFile(f) },
    { label: 'Chuyển vào Thùng rác', danger: true, action: () => { store.softTrash(ids); state.selectedIds.clear(); onStoreMutated(); showToast('Đã chuyển vào Thùng rác'); } }
  );
  showContextMenu(x, y, items);
}

// ==================== SETTINGS & ADMIN CONSOLE ====================
async function renderSettingsSpace() {
  document.querySelectorAll('.st-tab[data-st-tab]').forEach((b) => b.classList.toggle('active', b.dataset.stTab === state.stTab));
  const body = $('st-body');
  const titleEl = $('st-title');
  const t = state.stTab;

  if (t === 'account') {
    titleEl.textContent = 'Tài khoản & Phiên';
    const sessRes = await apiJson('/api/me/sessions').catch(() => ({ sessions: [], currentSessionId: '' }));
    const u = state.me.user;
    body.innerHTML = `
      <div class="panel">
        <div class="panel-head">
          <div style="display:flex;align-items:center;gap:12px">
            <div class="avatar" style="width:46px;height:46px">${u.avatarUrl ? `<img alt="" src="${escapeHtml(u.avatarUrl)}" />` : escapeHtml((u.displayName || 'U')[0].toUpperCase())}</div>
            <div><div style="font-weight:800;font-size:15px">${escapeHtml(u.displayName)} <span class="badge">${escapeHtml(u.role)}</span></div><div style="font-size:12px;color:var(--muted)">${escapeHtml(u.email)}</div></div>
          </div>
          <button id="st-logout" type="button" class="btn btn-danger btn-sm">Đăng xuất</button>
        </div>
        <div style="font-size:12px;color:var(--muted)">Trạng thái: <strong>${escapeHtml(u.status)}</strong> · Chính sách hệ thống: <strong>${escapeHtml(state.me.registrationPolicy)}</strong></div>
      </div>
      <div class="panel">
        <div class="panel-head"><strong>Thiết bị đang đăng nhập (${sessRes.sessions.length})</strong></div>
        <div class="table-wrap"><table><thead><tr><th>Nền tảng</th><th>Thiết bị</th><th>IP</th><th>Hoạt động</th><th></th></tr></thead><tbody>
          ${sessRes.sessions.map((s) => `<tr><td><span class="badge">${escapeHtml(s.platform)}</span></td><td>${escapeHtml(s.device_name)}${s.session_id === sessRes.currentSessionId ? ' <strong>(hiện tại)</strong>' : ''}</td><td>${escapeHtml(s.ip_masked || '-')}</td><td>${escapeHtml(String(s.last_active_at || '').slice(0, 16).replace('T', ' '))}</td><td><button type="button" class="btn btn-sm btn-danger" data-rev="${escapeHtml(s.session_id)}">Thu hồi</button></td></tr>`).join('')}
        </tbody></table></div>
      </div>`;
    body.querySelector('#st-logout')?.addEventListener('click', async () => {
      await apiJson('/api/oauth/logout', { method: 'POST' });
      sendSw({ type: 'WIPE_KEYS' });
      revokeAllThumbUrls();
      window.location.reload();
    });
    body.querySelectorAll('[data-rev]').forEach((b) => {
      b.addEventListener('click', async () => {
        await apiJson('/api/me/sessions', { method: 'DELETE', body: JSON.stringify({ sessionId: b.dataset.rev }) });
        showToast('Đã thu hồi phiên');
        renderSettingsSpace();
      });
    });
  } else if (t === 'admin') {
    titleEl.textContent = 'Quản trị viên (Admin Console)';
    const [ov, usersRes, invRes, auditRes] = await Promise.all([
      apiJson('/api/admin/overview'),
      apiJson('/api/admin/users'),
      apiJson('/api/admin/invites').catch(() => ({ invites: [] })),
      apiJson('/api/admin/audit?limit=30').catch(() => ({ logs: [] })),
    ]);
    const users = usersRes.users || [];
    const invites = invRes.invites || [];
    const logs = auditRes.logs || [];
    body.innerHTML = `
      <div class="kpi-grid">
        <div class="kpi"><div class="kpi-lbl">Tổng User</div><div class="kpi-val">${ov.totalUsers}</div></div>
        <div class="kpi"><div class="kpi-lbl">Hoạt động</div><div class="kpi-val" style="color:var(--ok)">${ov.activeUsers}</div></div>
        <div class="kpi"><div class="kpi-lbl">Chờ / Khóa</div><div class="kpi-val" style="color:var(--warn)">${ov.pendingUsers + ov.suspendedUsers}</div></div>
        <div class="kpi"><div class="kpi-lbl">Phiên Online</div><div class="kpi-val">${ov.activeSessions}</div></div>
      </div>
      <div class="panel">
        <div class="panel-head"><strong>Chính sách đăng ký &amp; Mã mời</strong>
          <select id="adm-policy" class="mini-select">
            <option value="OPEN" ${ov.registrationPolicy === 'OPEN' ? 'selected' : ''}>Mở tự do (OPEN)</option>
            <option value="APPROVAL" ${ov.registrationPolicy === 'APPROVAL' ? 'selected' : ''}>Chờ Admin duyệt</option>
            <option value="INVITE_ONLY" ${ov.registrationPolicy === 'INVITE_ONLY' ? 'selected' : ''}>Chỉ qua Mã mời</option>
            <option value="WHITELIST" ${ov.registrationPolicy === 'WHITELIST' ? 'selected' : ''}>Whitelist Email</option>
          </select>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px">
          <select id="adm-inv-role" class="mini-select">${ROLE_OPTS.map((r) => `<option value="${r}">${r}</option>`).join('')}</select>
          <button id="btn-adm-create-inv" type="button" class="btn btn-sm btn-primary">+ Tạo mã mời</button>
          <button id="btn-adm-add-user" type="button" class="btn btn-sm">+ Thêm Whitelist Email</button>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:6px">${invites.map((i) => `<span class="badge">${escapeHtml(i.code)} (${escapeHtml(i.assigned_role)} ${i.used_count}/${i.max_uses}) <button type="button" class="btn-link" style="padding:0 3px;color:inherit" data-rev-inv="${escapeHtml(i.code)}">✕</button></span>`).join('') || '<span style="font-size:12px;color:var(--muted)">Chưa có mã mời.</span>'}</div>
      </div>
      <div class="panel">
        <div class="panel-head"><strong>Danh bạ người dùng (${users.length})</strong></div>
        <div class="table-wrap"><table><thead><tr><th>Người dùng</th><th>Vai trò</th><th>Trạng thái</th><th>Thao tác</th></tr></thead><tbody id="adm-tbody">
          ${users.map((u) => `<tr><td><strong>${escapeHtml(u.display_name)}</strong><div style="font-size:11px;color:var(--muted)">${escapeHtml(u.email)}</div></td><td><select class="mini-select adm-role" data-uid="${escapeHtml(u.id)}">${ROLE_OPTS.map((r) => `<option value="${r}" ${u.role === r ? 'selected' : ''}>${r}</option>`).join('')}</select></td><td><span class="badge ${u.status === 'ACTIVE' ? 'badge-ok' : u.status === 'PENDING' ? 'badge-warn' : 'badge-danger'}">${escapeHtml(u.status)}</span></td><td><button type="button" class="btn btn-sm" data-adm-perms="${escapeHtml(u.id)}">Quyền</button> <button type="button" class="btn btn-sm ${u.status === 'ACTIVE' ? 'btn-danger' : 'btn-primary'}" data-adm-st="${escapeHtml(u.id)}" data-cur="${escapeHtml(u.status)}">${u.status === 'ACTIVE' ? 'Khóa' : 'Mở'}</button></td></tr>`).join('')}
        </tbody></table></div>
      </div>
      <div class="panel">
        <div class="panel-head"><strong>Nhật ký Kiểm toán (${logs.length})</strong></div>
        <div class="stack" style="max-height:200px;overflow-y:auto;gap:6px">${logs.map((l) => `<div style="font-size:12px;border-bottom:1px solid var(--border);padding-bottom:5px"><strong>${escapeHtml(l.action)}</strong> ${l.target_email ? `→ ${escapeHtml(l.target_email)}` : ''}<div style="font-size:11px;color:var(--muted)">${escapeHtml(l.actor_email)} · ${escapeHtml(String(l.created_at || '').slice(0, 19).replace('T', ' '))}</div></div>`).join('') || '<span style="font-size:12px;color:var(--muted)">Chưa có log.</span>'}</div>
      </div>`;
    body.querySelector('#adm-policy')?.addEventListener('change', async (ev) => {
      await apiJson('/api/admin/policy', { method: 'PUT', body: JSON.stringify({ policy: ev.target.value }) });
      state.me.registrationPolicy = ev.target.value;
      showToast(`Đã đổi chính sách sang ${ev.target.value}`);
    });
    body.querySelector('#btn-adm-create-inv')?.addEventListener('click', async () => {
      const role = body.querySelector('#adm-inv-role').value;
      const res = await apiJson('/api/admin/invites', { method: 'POST', body: JSON.stringify({ assignedRole: role, maxUses: 1 }) });
      showToast(`Đã tạo mã mời ${res.invite.code}`);
      renderSettingsSpace();
    });
    body.querySelector('#btn-adm-add-user')?.addEventListener('click', () => {
      openPromptModal({
        title: 'Thêm Email vào Whitelist',
        label: 'Địa chỉ Gmail',
        placeholder: 'banbe@gmail.com',
        onConfirm: async (email) => {
          await apiJson('/api/admin/users', { method: 'POST', body: JSON.stringify({ email, role: 'USER', status: 'ACTIVE' }) });
          showToast(`Đã thêm ${email}`);
          renderSettingsSpace();
        },
      });
    });
    body.querySelectorAll('[data-rev-inv]').forEach((b) => b.addEventListener('click', async () => {
      await apiJson('/api/admin/invites', { method: 'DELETE', body: JSON.stringify({ code: b.dataset.revInv }) });
      renderSettingsSpace();
    }));
    body.querySelectorAll('.adm-role').forEach((sel) => sel.addEventListener('change', async () => {
      try { await apiJson('/api/admin/users', { method: 'PATCH', body: JSON.stringify({ userId: sel.dataset.uid, role: sel.value }) }); showToast(`Đã đổi vai trò sang ${sel.value}`); }
      catch (err) { showToast(err.message); renderSettingsSpace(); }
    }));
    body.querySelectorAll('[data-adm-st]').forEach((b) => b.addEventListener('click', async () => {
      const next = b.dataset.cur === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE';
      try { await apiJson('/api/admin/users', { method: 'PATCH', body: JSON.stringify({ userId: b.dataset.admSt, status: next }) }); renderSettingsSpace(); }
      catch (err) { showToast(err.message); }
    }));
    body.querySelectorAll('[data-adm-perms]').forEach((b) => b.addEventListener('click', () => {
      const u = users.find((x) => x.id === b.dataset.admPerms);
      if (!u) return;
      openGenericModal({
        title: `Phân quyền · ${u.display_name}`,
        cardMaxWidth: 520,
        bodyHtml: ALL_PERMS.map(([k, lbl]) => {
          const ovVal = Object.prototype.hasOwnProperty.call(u.overrides || {}, k) ? u.overrides[k] : null;
          const m = ovVal === true ? 'allow' : ovVal === false ? 'deny' : 'default';
          return `<div style="display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid var(--border);padding-bottom:6px"><div><div style="font-size:12.5px;font-weight:600">${escapeHtml(lbl)}</div><div style="font-size:10.5px;color:var(--muted)">${escapeHtml(k)}</div></div><select class="mini-select" data-pk="${escapeHtml(k)}"><option value="default" ${m === 'default' ? 'selected' : ''}>Mặc định</option><option value="allow" ${m === 'allow' ? 'selected' : ''}>Cho phép</option><option value="deny" ${m === 'deny' ? 'selected' : ''}>Chặn</option></select></div>`;
        }).join(''),
        footerButtons: [{ label: 'Đóng', cls: 'btn-primary', onClick: (_, close) => close() }],
      }).body.querySelectorAll('[data-pk]').forEach((s) => s.addEventListener('change', async () => {
        const granted = s.value === 'allow' ? true : s.value === 'deny' ? false : null;
        await apiJson('/api/admin/users', { method: 'PATCH', body: JSON.stringify({ userId: u.id, permKey: s.dataset.pk, granted }) });
        showToast(`Đã lưu ${s.dataset.pk}`);
      }));
    }));
  } else if (t === 'appearance') {
    titleEl.textContent = 'Giao diện Liquid Glass';
    const p = loadUiPrefs();
    body.innerHTML = `
      <div class="panel stack">
        <div class="panel-head"><strong>Chế độ màu</strong><div class="seg-toggle">${['light', 'dark', 'system'].map((m) => `<button type="button" class="seg-btn ${p.colorMode === m ? 'active' : ''}" data-st-mode="${m}">${m === 'light' ? 'Sáng' : m === 'dark' ? 'Tối' : 'Hệ thống'}</button>`).join('')}</div></div>
        <div class="panel-head"><strong>Độ trong suốt kính (${p.glassOpacity}%)</strong><input id="st-op" class="gp-range" style="max-width:260px" type="range" min="0" max="100" value="${p.glassOpacity}" /></div>
        <div class="panel-head"><strong>Mật độ lưới</strong><div class="seg-toggle">${['compact', 'comfortable', 'large'].map((d) => `<button type="button" class="seg-btn ${p.gridDensity === d ? 'active' : ''}" data-st-den="${d}">${d === 'compact' ? 'Nhỏ (S)' : d === 'comfortable' ? 'Vừa (M)' : 'Lớn (L)'}</button>`).join('')}</div></div>
        <div class="panel-head"><strong>Giảm chuyển động (nhẹ máy)</strong><button id="st-motion" type="button" class="btn btn-sm">${p.reducedMotion === 'on' ? 'Đang bật' : 'Tắt'}</button></div>
      </div>`;
    body.querySelectorAll('[data-st-mode]').forEach((b) => b.addEventListener('click', () => { applyUiPrefs(saveUiPrefs({ colorMode: b.dataset.stMode })); syncGlassPopoverUi(); renderSettingsSpace(); }));
    body.querySelector('#st-op')?.addEventListener('input', (ev) => { applyUiPrefs(saveUiPrefs({ glassOpacity: Number(ev.target.value) })); syncGlassPopoverUi(); });
    body.querySelectorAll('[data-st-den]').forEach((b) => b.addEventListener('click', () => { applyUiPrefs(saveUiPrefs({ gridDensity: b.dataset.stDen })); renderSettingsSpace(); }));
    body.querySelector('#st-motion')?.addEventListener('click', () => { const cur = loadUiPrefs(); applyUiPrefs(saveUiPrefs({ reducedMotion: cur.reducedMotion === 'on' ? 'system' : 'on' })); renderSettingsSpace(); });
  } else if (t === 'playback') {
    titleEl.textContent = 'Phát Video & Bộ nhớ đệm';
    const d = getThumbDiagnostics();
    body.innerHTML = `<div class="panel stack">
      <div class="panel-head"><div><strong>Bộ nhớ đệm mã hóa (IndexedDB &amp; RAM)</strong><div style="font-size:12px;color:var(--muted)">Lưu nguyên bản mã hóa catalog &amp; ảnh bìa để mở tức thì.</div></div><button id="st-clear-cache" type="button" class="btn btn-sm btn-danger">Xóa toàn bộ bộ đệm</button></div>
    </div>
    <div class="panel stack" style="margin-top:12px">
      <div class="panel-head"><div><strong>Chẩn đoán Ảnh bìa (Thumbnail)</strong><div style="font-size:12px;color:var(--muted)">Kiểm tra trạng thái ảnh bìa đồng bộ từ Google Drive &amp; trích xuất tự động.</div></div><button id="st-rescan-thumbs" type="button" class="btn btn-sm btn-primary">Quét lại ảnh bìa từ Drive</button></div>
      <div class="kpi-grid">
        <div class="kpi"><div class="kpi-lbl">Tổng tệp</div><div class="kpi-val">${d.totalMedia.toLocaleString('vi-VN')}</div></div>
        <div class="kpi"><div class="kpi-lbl">Có trên Catalog</div><div class="kpi-val" style="color:var(--ok)">${d.withThumbId.toLocaleString('vi-VN')}</div></div>
        <div class="kpi"><div class="kpi-lbl">Chưa đồng bộ</div><div class="kpi-val" style="color:var(--warn)">${d.missingThumbId.toLocaleString('vi-VN')}</div></div>
        <div class="kpi"><div class="kpi-lbl">Tìm thấy / Trích xuất</div><div class="kpi-val">${(d.discoveredOnDrive + d.generatedFromVideo).toLocaleString('vi-VN')}</div></div>
      </div>
      <div style="font-size:12px;color:var(--muted);line-height:1.6">
        Đã tải từ Drive: <strong>${d.loadedFromDrive}</strong> · Từ bộ đệm: <strong>${d.loadedFromIdb}</strong> · Tự trích từ video: <strong>${d.generatedFromVideo}</strong> · Tài khoản Drive phụ: <strong>${d.otherAccountThumbs}</strong> · Lỗi tải/giải mã: <strong>${d.fetchFailed + d.decryptInvalid}</strong>${d.lastError ? ` · Lỗi gần nhất: <code>${escapeHtml(d.lastError)}</code>` : ''}
      </div>
      ${d.otherAccountThumbs > 0 ? '<div style="font-size:12px;color:#fbbf24">Lưu ý: Một số ảnh bìa nằm trên tài khoản Google Drive phụ nên tài khoản hiện tại không truy cập được.</div>' : ''}
      ${d.missingThumbId > 0 ? '<div style="font-size:12px;color:var(--muted)">Gợi ý: Mở app PC (bỏ tạm dừng đồng bộ) để tự động tải ảnh bìa từ mới nhất về cũ nhất lên Drive.</div>' : ''}
    </div>`;
    body.querySelector('#st-clear-cache')?.addEventListener('click', async () => {
      await clearAllWebCaches();
      sendSw({ type: 'CLEAR_CACHE' });
      showToast('Đã xóa sạch bộ đệm trình duyệt');
      renderSettingsSpace();
    });
    body.querySelector('#st-rescan-thumbs')?.addEventListener('click', async () => {
      if (!state.accessToken) return showToast('Chưa kết nối Google Drive');
      showToast('Đang quét ảnh bìa trên Google Drive...');
      const map = await discoverDriveThumbMap(state.accessToken, { force: true });
      thumbObserver.observe(document.getElementById('app-shell'));
      showToast(`Tìm thấy ${map.size.toLocaleString('vi-VN')} ảnh bìa trên Drive`);
      renderSettingsSpace();
    });
  } else if (t === 'security') {
    titleEl.textContent = 'Bảo mật & Riêng tư';
    const hasAppLock = Boolean(localStorage.getItem('emv_web_applock_pin'));
    body.innerHTML = `<div class="panel stack">
      <div class="panel-head"><div><strong>Khóa nhanh phiên Web (PIN 6 số)</strong><div style="font-size:12px;color:var(--muted)">Tùy chọn khóa toàn giao diện khi rời khỏi máy.</div></div><button id="st-applock-btn" type="button" class="btn btn-sm btn-primary">${hasAppLock ? 'Tắt khóa PIN' : 'Đặt PIN 6 số'}</button></div>
      ${store.privateUnlocked ? '<div class="panel-head"><strong>Kho Riêng tư đang mở</strong><button id="st-lock-priv" type="button" class="btn btn-sm btn-danger">Khóa ngay</button></div>' : ''}
    </div>`;
    body.querySelector('#st-applock-btn')?.addEventListener('click', () => {
      if (localStorage.getItem('emv_web_applock_pin')) {
        localStorage.removeItem('emv_web_applock_pin');
        $('btn-quick-lock')?.classList.add('hidden');
        showToast('Đã tắt khóa nhanh');
        renderSettingsSpace();
      } else {
        openPromptModal({
          title: 'Đặt PIN 6 số khóa Web',
          label: 'Nhập đúng 6 chữ số',
          onConfirm: (pin) => {
            if (!/^\d{6}$/.test(pin)) return showToast('PIN phải gồm đúng 6 chữ số');
            localStorage.setItem('emv_web_applock_pin', btoa(`emv:${pin}`));
            $('btn-quick-lock')?.classList.remove('hidden');
            showToast('Đã bật khóa nhanh PIN 6 số');
            renderSettingsSpace();
          },
        });
      }
    });
    body.querySelector('#st-lock-priv')?.addEventListener('click', () => lockPrivateVault());
  } else {
    titleEl.textContent = 'Phím tắt & Hướng dẫn';
    body.innerHTML = `<div class="panel table-wrap"><table><thead><tr><th>Phím</th><th>Chức năng</th></tr></thead><tbody>
      <tr><td><kbd>Space</kbd></td><td>Phát / Tạm dừng video · Mở / Quay Gacha</td></tr>
      <tr><td><kbd>B</kbd></td><td>Gắn mốc thời gian (Bookmark) khi xem video</td></tr>
      <tr><td><kbd>[</kbd> / <kbd>]</kbd> / <kbd>\\</kbd></td><td>Đặt điểm A / Điểm B / Tắt lặp A–B</td></tr>
      <tr><td><kbd>I</kbd> / <kbd>T</kbd> / <kbd>F</kbd></td><td>Mini-Player / Rạp chiếu phim / Toàn màn hình</td></tr>
      <tr><td><kbd>←</kbd> / <kbd>→</kbd></td><td>Tua ±5 giây · Chuyển ảnh trước/sau</td></tr>
      <tr><td><kbd>R</kbd> / <kbd>G</kbd> / <kbd>0</kbd></td><td>Xoay 90° / Dải ảnh / Reset tỉ lệ 1:1 (Lightbox)</td></tr>
      <tr><td><kbd>\`</kbd> hoặc <kbd>Esc</kbd></td><td>Che nhanh màn hình / Đóng trình phát</td></tr>
    </tbody></table></div>`;
  }
}

// ==================== PRIVATE VAULT & APP LOCK ====================
async function lockPrivateVault() {
  revokeHiddenThumbUrls();
  sendSw({ type: 'WIPE_HIDDEN_KEYS' });
  await store.lockPrivate();
  showToast('Đã khóa Kho Riêng tư');
  renderCurrentSpace();
  gachaCtrl.refresh();
}

function openPrivatePinModal() {
  const kr = store.keyring;
  if (!kr?.masterSlot) return showToast('Kho Cloud chưa có khe khóa Riêng tư');
  const isLegacy = kr.masterSlot.secret_kind !== 'PIN6';
  const modal = $('pin-modal');
  const errEl = $('pin-error');
  const host = $('pin-host');
  const legacyWrap = $('legacy-pass-wrap');
  const submitBtn = $('btn-pin-submit');
  errEl.classList.add('hidden');
  modal.classList.remove('hidden');

  const unlock = async (secret, ctrl = null) => {
    try {
      const argonFn = globalThis.hashwasm?.argon2id;
      if (!argonFn) throw new Error('Thiếu module Argon2 WASM');
      let pepperBytes = null;
      if (kr.masterSlot.pepper_id === 'ACCOUNT_PEPPER' && kr.accountPepperEnc) {
        const plainHex = await unsealStringWeb(hexToBytes(kr.normalDekHex), kr.accountPepperEnc);
        pepperBytes = hexToBytes(plainHex);
      }
      const master = await unwrapPrivateSlotWeb(kr.masterSlot, secret, pepperBytes, argonFn);
      if (master?.hidden_dek) {
        await store.unlockPrivate(master.hidden_dek, { fakePrivate: false });
        modal.classList.add('hidden');
        showToast('Đã mở Kho Riêng tư');
        renderCurrentSpace();
        gachaCtrl.refresh();
        return;
      }
      const decoy = kr.decoySlot ? await unwrapPrivateSlotWeb(kr.decoySlot, secret, pepperBytes, argonFn) : null;
      if (decoy) {
        await store.unlockPrivate(null, { fakePrivate: true });
        modal.classList.add('hidden');
        renderCurrentSpace();
        return;
      }
      errEl.textContent = isLegacy ? 'Mật khẩu không chính xác.' : 'Mã PIN 6 số không chính xác.';
      errEl.classList.remove('hidden');
      ctrl?.shake?.();
      ctrl?.reset?.();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  };

  if (isLegacy) {
    host.classList.add('hidden');
    legacyWrap.classList.remove('hidden');
    submitBtn.classList.remove('hidden');
    $('pin-modal-desc').textContent = 'Nhập mật khẩu Riêng tư cũ (≥ 8 ký tự).';
    const inp = $('legacy-pass-input');
    inp.value = '';
    inp.focus();
    submitBtn.onclick = () => unlock(inp.value);
  } else {
    host.classList.remove('hidden');
    legacyWrap.classList.add('hidden');
    submitBtn.classList.add('hidden');
    $('pin-modal-desc').textContent = 'Nhập mã PIN 6 số để mở khóa.';
    const ctrl = mountPin6Web(host, { autoSubmit: true, onComplete: (pin) => unlock(pin, ctrl) });
    ctrl?.focus?.();
  }
}

function showAppLock() {
  const saved = localStorage.getItem('emv_web_applock_pin');
  if (!saved) return;
  const overlay = $('app-lock-overlay');
  const host = $('applock-pin-host');
  const errEl = $('applock-error');
  errEl.classList.add('hidden');
  overlay.classList.remove('hidden');
  const ctrl = mountPin6Web(host, {
    autoSubmit: true,
    onComplete: (pin) => {
      if (btoa(`emv:${pin}`) === saved) overlay.classList.add('hidden');
      else { errEl.textContent = 'PIN không đúng'; errEl.classList.remove('hidden'); ctrl?.shake?.(); ctrl?.reset?.(); }
    },
  });
  ctrl?.focus?.();
}

// ==================== NAVIGATION & UI SYNC ====================
const TAB_TITLES = {
  home: 'Trang chủ',
  library: 'Thư viện',
  collections: 'Bộ sưu tập',
  private: 'Riêng tư',
  gacha: 'Hòm Gacha',
  trash: 'Thùng rác',
  settings: 'Cài đặt',
};

function navigateToFolder(path, isPriv = false) {
  state.folderPath = normalizeFolderPath(path);
  state.view = isPriv ? 'private' : 'folders';
  state.mainTab = isPriv ? 'private' : 'library';
  state.libPill = 'folders';
  state.selectedIds.clear();
  const area = $('content-area');
  if (area) area.scrollTop = 0;
  renderCurrentSpace();
}

function renderCurrentSpace() {
  const tab = state.mainTab;
  $('view-title').textContent = TAB_TITLES[tab] || 'Media Vault';
  document.querySelectorAll('.nav-btn[data-main-tab]').forEach((b) => b.classList.toggle('active', b.dataset.mainTab === tab));

  const isExplore = tab === 'home';
  const isLib = tab === 'library' || tab === 'collections' || tab === 'private' || tab === 'trash';
  const isGacha = tab === 'gacha';
  const isSettings = tab === 'settings';

  $('explore-stage')?.classList.toggle('hidden', !isExplore);
  $('library-stage')?.classList.toggle('hidden', !isLib);
  $('gacha-stage')?.classList.toggle('hidden', !isGacha);
  $('settings-stage')?.classList.toggle('hidden', !isSettings);
  $('search-wrap')?.classList.toggle('hidden', isSettings || isGacha);
  $('btn-toggle-filters')?.classList.toggle('hidden', !isLib);
  if (!isLib) $('details-panel')?.classList.add('hidden');
  if (!isGacha) gachaCtrl.stop();

  if (isExplore) renderExploreSpace();
  else if (isLib) renderLibrarySpace();
  else if (isGacha) gachaCtrl.open();
  else if (isSettings) renderSettingsSpace();
}

function syncGlassPopoverUi() {
  const p = loadUiPrefs();
  document.querySelectorAll('[data-gp-mode]').forEach((b) => b.classList.toggle('active', b.dataset.gpMode === p.colorMode));
  document.querySelectorAll('[data-gp-accent]').forEach((b) => b.classList.toggle('active', b.dataset.gpAccent === p.accent));
  if ($('gp-opacity-slider')) $('gp-opacity-slider').value = String(p.glassOpacity);
  if ($('gp-opacity-val')) $('gp-opacity-val').textContent = formatGlassStrengthLabel(p.glassOpacity);
  if ($('gp-gpu-note')) {
    $('gp-gpu-note').textContent =
      p.glassOpacity === 0
        ? '0%: Nền đục đặc màu chủ đề — 0% tải GPU kính'
        : 'Kính nổi 3D: Chữ & thẻ nét căng, 0 blur trên card lưới';
  }
}

function injectStaticIcons() {
  const navDefs = [
    ['home', 'home', 'Trang chủ'],
    ['library', 'folder', 'Thư viện'],
    ['collections', 'collections', 'Bộ sưu tập'],
    ['private', 'lock', 'Riêng tư'],
    ['gacha', 'gacha', 'Hòm Gacha'],
    ['trash', 'trash', 'Thùng rác'],
    ['settings', 'settings', 'Cài đặt'],
  ];
  for (const [tab, ico, lbl] of navDefs) {
    const el = document.querySelector(`[data-main-tab="${tab}"]`);
    if (el) el.innerHTML = `${icon(ico, 17)}<span class="lbl">${lbl}</span>`;
  }
  $('btn-curtain').innerHTML = `${icon('eyeOff', 16)}<span class="lbl">Che màn hình</span>`;
  $('btn-quick-lock').innerHTML = `${icon('lock', 16)}<span class="lbl">Khóa nhanh</span>`;
  $('btn-toggle-sidebar').innerHTML = icon('sidebar', 16);
  $('search-ico').innerHTML = icon('search', 14);
  $('btn-toggle-filters').innerHTML = icon('filter', 14);
  $('btn-new-menu').innerHTML = `${icon('plus', 14)}<span>Mới</span>`;
  $('btn-sync-catalog').innerHTML = `${icon('refresh', 14)}<span>Đồng bộ</span>`;
  $('btn-glass-popover').innerHTML = `${icon('drop', 14)}<span>Kính</span>`;
  $('btn-theme-toggle').innerHTML = icon('moon', 15);
  $('btn-toggle-folder-tree').innerHTML = `${icon('sidebar', 13)}<span>Cây thư mục</span>`;
  $('btn-toggle-private-tree').innerHTML = `${icon('sidebar', 13)}<span>Cây thư mục</span>`;
  $('btn-private-lock').innerHTML = `${icon('lock', 13)}<span>Khóa lại</span>`;
  $('btn-layout-grid').innerHTML = icon('grid', 14);
  $('btn-layout-list').innerHTML = icon('list', 14);
  $('btn-toggle-details').innerHTML = icon('info', 15);
  $('priv-lock-ico').innerHTML = icon('lock', 28);
}

function toggleCurtain() {
  state.curtainActive = !state.curtainActive;
  $('quick-curtain')?.classList.toggle('hidden', !state.curtainActive);
  document.documentElement.dataset.forceOpaque = state.curtainActive ? '1' : '0';
  applyUiPrefs(loadUiPrefs());
  if (state.curtainActive) playerCtrl.pauseForCurtain();
}

function bindEvents() {
  $('btn-google-login')?.addEventListener('click', () => {
    const inv = $('invite-input')?.value?.trim() || '';
    window.location.href = `/api/oauth/start${inv ? `?invite=${encodeURIComponent(inv)}` : ''}`;
  });
  $('btn-pending-logout')?.addEventListener('click', async () => {
    await apiJson('/api/oauth/logout', { method: 'POST' });
    window.location.href = '/';
  });
  $('btn-generic-close')?.addEventListener('click', closeGenericModal);
  $('btn-pin-cancel')?.addEventListener('click', () => $('pin-modal')?.classList.add('hidden'));
  $('btn-open-pin-inline')?.addEventListener('click', openPrivatePinModal);
  $('btn-private-lock')?.addEventListener('click', lockPrivateVault);
  $('btn-curtain')?.addEventListener('click', toggleCurtain);
  $('btn-quick-lock')?.addEventListener('click', showAppLock);
  $('btn-sync-catalog')?.addEventListener('click', () => syncCloudCatalog({ forceNetwork: true }));

  $('btn-toggle-sidebar')?.addEventListener('click', () => {
    const sh = $('app-shell');
    if (window.innerWidth <= 860) sh?.classList.toggle('mobile-sb-open');
    else sh?.classList.toggle('sb-collapsed');
  });
  $('mobile-sb-backdrop')?.addEventListener('click', () => $('app-shell')?.classList.remove('mobile-sb-open'));

  document.querySelectorAll('.nav-btn[data-main-tab]').forEach((b) => {
    b.addEventListener('click', () => {
      const tab = b.dataset.mainTab;
      state.mainTab = tab;
      state.selectedIds.clear();
      $('app-shell')?.classList.remove('mobile-sb-open');
      if (tab === 'library') { state.view = state.libPill === 'folders' ? 'folders' : state.libPill; }
      else if (tab === 'private') { state.view = 'private'; state.folderPath = '/'; }
      else if (tab === 'trash') { state.view = 'trash'; }
      else if (tab === 'collections') { state.view = state.colPill === 'untagged' ? 'folders' : 'folders'; }
      renderCurrentSpace();
    });
  });

  $('sb-profile-btn')?.addEventListener('click', () => { state.mainTab = 'settings'; state.stTab = 'account'; renderCurrentSpace(); });
  document.querySelectorAll('[data-lib-pill]').forEach((b) => b.addEventListener('click', () => {
    state.libPill = b.dataset.libPill;
    state.view = state.libPill;
    if (state.libPill === 'folders') state.folderPath = '/';
    renderLibrarySpace();
  }));
  document.querySelectorAll('[data-col-pill]').forEach((b) => b.addEventListener('click', () => {
    state.colPill = b.dataset.colPill;
    state.view = 'folders';
    renderLibrarySpace();
  }));
  $('btn-back-playlists')?.addEventListener('click', () => { state.activePlaylistId = null; state.view = 'folders'; renderLibrarySpace(); });
  $('btn-toggle-folder-tree')?.addEventListener('click', () => {
    state.treeOpen = !state.treeOpen;
    localStorage.setItem('emv_web_tree_open', state.treeOpen ? '1' : '0');
    renderFolderTree();
  });
  $('btn-toggle-private-tree')?.addEventListener('click', () => {
    state.treeOpen = !state.treeOpen;
    localStorage.setItem('emv_web_tree_open', state.treeOpen ? '1' : '0');
    renderFolderTree();
  });
  $('btn-tree-new-folder')?.addEventListener('click', () => {
    openPromptModal({
      title: 'Tạo thư mục mới',
      label: 'Tên thư mục',
      onConfirm: (name) => {
        const path = state.folderPath === '/' ? `/${name}` : `${state.folderPath}/${name}`;
        store.createFolder(path, state.view === 'private');
        onStoreMutated();
      },
    });
  });
  $('btn-new-playlist')?.addEventListener('click', () => openPromptModal({ title: 'Tạo Playlist mới', label: 'Tên Playlist', onConfirm: (v) => { store.createPlaylist(v, state.view === 'private'); onStoreMutated(); } }));
  $('btn-new-tag')?.addEventListener('click', () => openPromptModal({ title: 'Tạo thẻ (Tag) mới', label: 'Tên thẻ', onConfirm: (v) => { store.createTag(v, state.view === 'private' ? 'HIDDEN' : 'NORMAL', TAG_COLORS[store.tags.length % TAG_COLORS.length]); onStoreMutated(); } }));
  $('btn-new-menu')?.addEventListener('click', (ev) => { ev.stopPropagation(); $('new-menu')?.classList.toggle('hidden'); });
  $('new-menu')?.addEventListener('click', (ev) => {
    const act = ev.target.closest('[data-new-act]')?.dataset.newAct;
    $('new-menu')?.classList.add('hidden');
    if (act === 'folder') $('btn-tree-new-folder')?.click();
    else if (act === 'playlist') $('btn-new-playlist')?.click();
    else if (act === 'tag') $('btn-new-tag')?.click();
  });

  // Search debounce 120ms
  let searchTimer = null;
  $('search-input')?.addEventListener('input', (ev) => {
    const val = ev.target.value;
    $('btn-clear-search')?.classList.toggle('hidden', !val);
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.search = val;
      if (state.mainTab === 'home' && val.trim()) { state.mainTab = 'library'; state.view = 'folders'; renderCurrentSpace(); }
      else if (state.mainTab === 'library' || state.mainTab === 'private' || state.mainTab === 'collections') renderLibrarySpace();
    }, 120);
  });
  $('btn-clear-search')?.addEventListener('click', () => {
    $('search-input').value = '';
    $('btn-clear-search').classList.add('hidden');
    state.search = '';
    renderCurrentSpace();
  });
  $('btn-toggle-filters')?.addEventListener('click', () => $('filter-drawer')?.classList.toggle('hidden'));
  $('filter-res')?.addEventListener('change', renderLibrarySpace);
  $('filter-mirror')?.addEventListener('change', renderLibrarySpace);
  $('btn-reset-filters')?.addEventListener('click', () => { $('filter-res').value = ''; $('filter-mirror').value = ''; state.quickFilter = ''; renderLibrarySpace(); });

  document.querySelectorAll('.type-tab[data-type]').forEach((b) => b.addEventListener('click', () => {
    state.typeFilter = b.dataset.type;
    document.querySelectorAll('.type-tab').forEach((x) => x.classList.toggle('active', x === b));
    renderLibrarySpace();
  }));
  document.querySelectorAll('.qchip[data-qf]').forEach((b) => b.addEventListener('click', () => {
    state.quickFilter = state.quickFilter === b.dataset.qf ? '' : b.dataset.qf;
    document.querySelectorAll('.qchip').forEach((x) => x.classList.toggle('active', x.dataset.qf === state.quickFilter));
    renderLibrarySpace();
  }));
  $('sort-select')?.addEventListener('change', (ev) => {
    const [sb, sd] = ev.target.value.split(':');
    state.sortBy = sb; state.sortDir = sd;
    renderLibrarySpace();
  });
  $('grid-density-group')?.addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-density]');
    if (!b) return;
    applyUiPrefs(saveUiPrefs({ gridDensity: b.dataset.density }));
    document.querySelectorAll('#grid-density-group .seg-btn').forEach((x) => x.classList.toggle('active', x === b));
    renderLibrarySpace();
  });
  $('btn-layout-grid')?.addEventListener('click', () => { state.layout = 'grid'; localStorage.setItem('emv_web_layout', 'grid'); $('btn-layout-grid').classList.add('active'); $('btn-layout-list').classList.remove('active'); renderLibrarySpace(); });
  $('btn-layout-list')?.addEventListener('click', () => { state.layout = 'list'; localStorage.setItem('emv_web_layout', 'list'); $('btn-layout-list').classList.add('active'); $('btn-layout-grid').classList.remove('active'); renderLibrarySpace(); });
  $('btn-toggle-details')?.addEventListener('click', () => { state.detailsOpen = !state.detailsOpen; $('btn-toggle-details').classList.toggle('active', state.detailsOpen); renderDetailsPanel(); });

  // Trash & Selection bulk actions
  $('btn-clear-recent-history')?.addEventListener('click', () => { store.clearAllWatchHistory(); onStoreMutated(); showToast('Đã xóa lịch sử'); });
  $('btn-restore-all-trash')?.addEventListener('click', () => { store.restoreFromTrash(store.files.filter((f) => f.is_trashed).map((f) => f.file_id)); onStoreMutated(); });
  $('btn-empty-trash')?.addEventListener('click', () => openConfirmModal({ title: 'Dọn sạch Thùng rác?', message: 'Các mục đã xóa sẽ bị gỡ khỏi danh mục hiện tại.', danger: true, confirmLabel: 'Dọn sạch', onConfirm: () => { store.purgeTrash(); onStoreMutated(); } }));
  $('btn-sel-clear')?.addEventListener('click', () => { state.selectedIds.clear(); refreshSelectionBar(); renderLibrarySpace(); });
  $('btn-bulk-star')?.addEventListener('click', () => { store.setFilesFavorite([...state.selectedIds], true); onStoreMutated(); });
  $('btn-bulk-tag')?.addEventListener('click', () => openMultiPicker('tags', [...state.selectedIds]));
  $('btn-bulk-playlist')?.addEventListener('click', () => openMultiPicker('playlists', [...state.selectedIds]));
  $('btn-bulk-move')?.addEventListener('click', () => openMoveModal([...state.selectedIds]));
  $('btn-bulk-rename')?.addEventListener('click', () => openBatchRenameModal([...state.selectedIds]));
  $('btn-bulk-private')?.addEventListener('click', () => { store.setFilesPrivate([...state.selectedIds], state.view !== 'private'); state.selectedIds.clear(); onStoreMutated(); });
  $('btn-bulk-restore')?.addEventListener('click', () => { store.restoreFromTrash([...state.selectedIds]); state.selectedIds.clear(); onStoreMutated(); });
  $('btn-bulk-trash')?.addEventListener('click', () => {
    const ids = [...state.selectedIds];
    if (state.view === 'trash') store.purgeTrash(ids);
    else store.softTrash(ids);
    state.selectedIds.clear();
    onStoreMutated();
  });

  // Settings tabs
  document.querySelectorAll('.st-tab[data-st-tab]').forEach((b) => b.addEventListener('click', () => { state.stTab = b.dataset.stTab; renderSettingsSpace(); }));

  // Glass popover & theme toggle
  $('btn-theme-toggle')?.addEventListener('click', () => {
    const cur = loadUiPrefs();
    const nextMode = cur.colorMode === 'dark' ? 'light' : 'dark';
    applyUiPrefs(saveUiPrefs({ colorMode: nextMode }));
    $('btn-theme-toggle').innerHTML = icon(nextMode === 'dark' ? 'moon' : 'sun', 15);
    syncGlassPopoverUi();
  });
  document.querySelectorAll('[data-glass-trigger]').forEach((btn) => btn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    syncGlassPopoverUi();
    $('glass-popover')?.classList.toggle('hidden');
  }));
  $('glass-popover')?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const m = ev.target.closest('[data-gp-mode]');
    if (m) { applyUiPrefs(saveUiPrefs({ colorMode: m.dataset.gpMode })); syncGlassPopoverUi(); return; }
    const a = ev.target.closest('[data-gp-accent]');
    if (a) { applyUiPrefs(saveUiPrefs({ accent: a.dataset.gpAccent })); syncGlassPopoverUi(); }
  });
  let opRaf = 0;
  $('gp-opacity-slider')?.addEventListener('input', (ev) => {
    const val = Number(ev.target.value);
    if (opRaf) return;
    opRaf = requestAnimationFrame(() => { opRaf = 0; applyUiPrefs(saveUiPrefs({ glassOpacity: val })); syncGlassPopoverUi(); });
  });

  document.addEventListener('click', (ev) => {
    if (!ev.target.closest('#glass-popover, [data-glass-trigger]')) $('glass-popover')?.classList.add('hidden');
    if (!ev.target.closest('.new-menu-wrap')) $('new-menu')?.classList.add('hidden');
    if (!ev.target.closest('#ctx-menu')) hideContextMenu();
  });

  // Global keyboard shortcuts
  window.addEventListener('keydown', (ev) => {
    const inInput = ev.target?.matches?.('input, textarea, select');
    if (ev.code === 'Backquote' && !inInput) { ev.preventDefault(); toggleCurtain(); return; }
    if (state.curtainActive && ev.code === 'Escape') { toggleCurtain(); return; }
    if (playerCtrl.handleKeyDown(ev)) return;
    if (inInput) return;
    if (state.mainTab === 'gacha' && ev.code === 'Space') { ev.preventDefault(); gachaCtrl.handleSpace(); return; }
    if ((ev.ctrlKey || ev.metaKey) && ev.code === 'KeyA' && (state.mainTab === 'library' || state.mainTab === 'private')) {
      ev.preventDefault();
      for (const f of state.shownFiles) state.selectedIds.add(f.file_id);
      refreshSelectionBar();
      renderLibrarySpace();
    }
    if (ev.code === 'Escape') { hideContextMenu(); closeGenericModal(); $('pin-modal')?.classList.add('hidden'); }
  });

  playerCtrl.bindEvents();
  gachaCtrl.bindEvents();
}

// ==================== BOOT ====================
async function boot() {
  applyUiPrefs(loadUiPrefs());
  injectStaticIcons();
  bindEvents();

  const params = new URLSearchParams(window.location.search);
  const authErr = params.get('authError');
  if (authErr) {
    const el = $('auth-error');
    el.textContent = `Đăng nhập thất bại: ${authErr}`;
    el.classList.remove('hidden');
  }

  await registerSw();
  const me = await apiJson('/api/me').catch(() => ({ signedIn: false, registrationPolicy: 'OPEN' }));
  state.me = me;

  // Chỉ hiện ô Mã mời khi hệ thống thực sự bật INVITE_ONLY
  $('invite-wrap')?.classList.toggle('hidden', me.registrationPolicy !== 'INVITE_ONLY');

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
  $('st-tab-admin')?.classList.toggle('hidden', !me.canAccessAdmin);
  if (localStorage.getItem('emv_web_applock_pin')) {
    $('btn-quick-lock')?.classList.remove('hidden');
    showAppLock();
  }

  if (state.layout === 'list') {
    $('btn-layout-list')?.classList.add('active');
    $('btn-layout-grid')?.classList.remove('active');
  }
  if (me.user?.email) {
    sendSw({ type: 'SET_USER_EMAIL', email: me.user.email });
  }
  renderCurrentSpace();
  syncCloudCatalog({ forceNetwork: false });
}

boot();
