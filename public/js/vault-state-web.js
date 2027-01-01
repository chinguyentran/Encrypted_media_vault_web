/**
 * @fileoverview Bộ máy dữ liệu phía trình duyệt (WebVaultStore) tương thích 100% Desktop SQLite & `emv_cloud_catalog.enc`:
 * - Giải mã đầy đủ 10 bảng trong catalog: mediaObjects, fileChunks, mediaTracks, virtualFiles,
 *   tags, fileTags, playlists, playlistItems, virtualFolders, videoBookmarks.
 * - QUY TẮC BẤT BIẾN MÃ HÓA (từ Desktop `LibraryService.setPrivate`):
 *   + Media chunks & thumbnail `.webp.enc` dùng `media.key_scope === 'HIDDEN' ? hiddenDek : normalDek`.
 *   + Metadata (`display_name`, `virtual_folder`) dùng `vf.is_hidden_vault ? hiddenDek : plain`.
 *   + Ghi chú `notes_enc` luôn mã hóa bằng `vf.is_hidden_vault ? hiddenDek : normalDek`.
 * - Độc lập DOM để chạy unit test trực tiếp trong Node/Vitest.
 */

import { hexToBytes, sealStringWeb, unsealStringWeb } from './crypto-web.js';

const ILLEGAL_NAME_CHARS = /[<>:"|?*\u0000-\u001f]/g;

export function normalizeFolderPath(input) {
  const segs = String(input ?? '')
    .split(/[\\/]+/)
    .map((s) => s.replace(ILLEGAL_NAME_CHARS, '').trim())
    .filter((s) => s && s !== '.' && s !== '..');
  return segs.length ? `/${segs.join('/')}` : '/';
}

export function sanitizeName(input) {
  return String(input ?? '').replace(ILLEGAL_NAME_CHARS, '').replace(/[\\/]+/g, '_').trim();
}

export function parentFolderPath(p) {
  const norm = normalizeFolderPath(p);
  const idx = norm.lastIndexOf('/');
  return idx <= 0 ? '/' : norm.slice(0, idx);
}

export function folderBaseName(p) {
  const norm = normalizeFolderPath(p);
  return norm === '/' ? '/' : norm.slice(norm.lastIndexOf('/') + 1);
}

function makeFileKey(objectId, isHidden) {
  return `${objectId}|${isHidden ? 1 : 0}`;
}

function applyRenamePattern(pattern, file, indexOneBased) {
  const rawName = String(file.display_name || file.displayName || 'file');
  const dot = rawName.lastIndexOf('.');
  const baseName = dot > 0 ? rawName.slice(0, dot) : rawName;
  const ext = dot > 0 ? rawName.slice(dot) : '';
  const h = Number(file.height || 0);
  const res = h >= 2160 ? '4K' : h >= 1440 ? '2K' : h >= 1080 ? '1080p' : h >= 720 ? '720p' : h > 0 ? `${h}p` : 'SD';

  let out = String(pattern || '{name}{ext}')
    .replace(/\{name\}/gi, baseName)
    .replace(/\{res\}/gi, res)
    .replace(/\{ext\}/gi, ext)
    .replace(/\{num(?::(\d+))?\}/gi, (_, padSpec) => {
      if (!padSpec) return String(indexOneBased);
      const startNum = Math.max(0, Number(padSpec) || 1);
      return String(startNum + indexOneBased - 1).padStart(padSpec.length, '0');
    });
  if (!out.toLowerCase().endsWith(ext.toLowerCase()) && ext && !pattern.includes('{ext}')) {
    out += ext;
  }
  return sanitizeName(out) || rawName;
}

export class WebVaultStore {
  #keyring = null;
  #normalDekHex = '';
  #hiddenDekHex = null;
  #normalDekBytes = null;
  #hiddenDekBytes = null;
  #fakePrivate = false;
  #rawBody = null;
  #unsealCache = new Map();

  // Trạng thái đã hydrate
  mediaById = new Map();
  chunksByObj = new Map();
  tracksByObj = new Map();
  files = [];
  fileById = new Map();
  tags = [];
  playlists = [];
  explicitFolders = []; // { path, is_hidden_vault }
  bookmarks = [];
  #lastRenameSnap = null;
  #folderCache = new Map();
  #nextFileId = 1;
  #nextTagId = 1;
  #nextPlaylistId = 1;
  #nextBookmarkId = 1;
  dirty = false;

  get keyring() {
    return this.#keyring;
  }
  get normalDekHex() {
    return this.#normalDekHex;
  }
  get hiddenDekHex() {
    return this.#hiddenDekHex;
  }
  get privateUnlocked() {
    return Boolean(this.#hiddenDekHex) && !this.#fakePrivate;
  }
  get fakePrivate() {
    return this.#fakePrivate;
  }

  /**
   * Trả về khóa DEK dùng để giải mã **mảnh video/ảnh & thumbnail `.webp.enc`** của 1 media object.
   * Luôn bám `media.key_scope` (KHÔNG bám `vf.is_hidden_vault`).
   */
  getMediaDekHex(mediaOrFile) {
    if (!mediaOrFile) return '';
    return mediaOrFile.key_scope === 'HIDDEN' ? this.#hiddenDekHex || '' : this.#normalDekHex;
  }

  async #safeUnseal(dekBytes, stored, fallback = '') {
    if (stored == null) return fallback;
    const str = String(stored);
    if (!str.startsWith('enc:')) return str;
    if (!dekBytes) return fallback;
    const hit = this.#unsealCache.get(str);
    if (hit !== undefined) return hit;
    try {
      const plain = await unsealStringWeb(dekBytes, str);
      if (this.#unsealCache.size < 40000) this.#unsealCache.set(str, plain);
      return plain;
    } catch {
      return fallback;
    }
  }

  async load(keyring, body, { hiddenDekHex = null, fakePrivate = false } = {}) {
    this.#keyring = keyring;
    this.#normalDekHex = keyring?.normalDekHex || '';
    this.#normalDekBytes = this.#normalDekHex ? hexToBytes(this.#normalDekHex) : null;
    this.#hiddenDekHex = hiddenDekHex || null;
    this.#hiddenDekBytes = hiddenDekHex ? hexToBytes(hiddenDekHex) : null;
    this.#fakePrivate = Boolean(fakePrivate);
    this.#rawBody = structuredClone(body || {});
    this.#folderCache.clear();
    this.dirty = false;
    await this.#hydrate();
  }

  async unlockPrivate(hiddenDekHex, { fakePrivate = false } = {}) {
    this.#fakePrivate = Boolean(fakePrivate);
    this.#hiddenDekHex = fakePrivate ? null : hiddenDekHex || null;
    this.#hiddenDekBytes = this.#hiddenDekHex ? hexToBytes(this.#hiddenDekHex) : null;
    this.#folderCache.clear();
    await this.#hydrate();
  }

  async lockPrivate() {
    this.#hiddenDekHex = null;
    this.#hiddenDekBytes = null;
    this.#fakePrivate = false;
    this.#unsealCache.clear();
    this.#folderCache.clear();
    await this.#hydrate();
  }

  async #hydrate() {
    const body = this.#rawBody || {};
    const allowHidden = this.privateUnlocked;
    const hDek = this.#hiddenDekBytes;
    const nDek = this.#normalDekBytes;

    this.mediaById = new Map();
    for (const m of body.mediaObjects || []) {
      this.mediaById.set(m.object_id, m);
    }

    this.chunksByObj = new Map();
    for (const c of body.fileChunks || []) {
      let arr = this.chunksByObj.get(c.object_id);
      if (!arr) {
        arr = [];
        this.chunksByObj.set(c.object_id, arr);
      }
      arr.push(c);
    }
    for (const arr of this.chunksByObj.values()) {
      arr.sort((a, b) => Number(a.chunk_index) - Number(b.chunk_index) || Number(a.replica_slot || 0) - Number(b.replica_slot || 0));
    }

    this.tracksByObj = new Map();
    for (const t of body.mediaTracks || []) {
      let arr = this.tracksByObj.get(t.object_id);
      if (!arr) {
        arr = [];
        this.tracksByObj.set(t.object_id, arr);
      }
      arr.push(t);
    }

    // 1. Tags
    this.#nextTagId = 1;
    const tagByScopeName = new Map();
    const tagsOut = [];
    for (const t of body.tags || []) {
      const scope = t.key_scope === 'HIDDEN' ? 'HIDDEN' : 'NORMAL';
      if (scope === 'HIDDEN' && !allowHidden) continue;
      const plainName = scope === 'HIDDEN' ? await this.#safeUnseal(hDek, t.tag_name, '') : String(t.tag_name || '');
      if (!plainName) continue;
      const tagObj = {
        tag_id: this.#nextTagId++,
        key_scope: scope,
        tag_name: plainName,
        raw_tag_name: t.tag_name,
        color_hex: t.color_hex || '#a855f7',
        item_count: 0,
      };
      tagsOut.push(tagObj);
      tagByScopeName.set(`${scope}|${t.tag_name}`, tagObj);
      tagByScopeName.set(`${scope}|${plainName.toLowerCase()}`, tagObj);
    }
    this.tags = tagsOut;

    // 2. Playlists
    this.#nextPlaylistId = 1;
    const plByKey = new Map();
    const plsOut = [];
    for (const p of body.playlists || []) {
      const hidden = Boolean(p.is_hidden_vault);
      if (hidden && !allowHidden) continue;
      const title = hidden ? await this.#safeUnseal(hDek, p.title, 'Playlist') : String(p.title || 'Playlist');
      const plObj = {
        playlist_id: this.#nextPlaylistId++,
        is_hidden_vault: hidden ? 1 : 0,
        title,
        raw_title: p.title,
        description: p.description || '',
        item_count: 0,
        cover_object_id: null,
      };
      plsOut.push(plObj);
      plByKey.set(`${hidden ? 1 : 0}|${p.title}`, plObj);
      plByKey.set(`${hidden ? 1 : 0}|${title.toLowerCase()}`, plObj);
    }
    this.playlists = plsOut;

    // 3. File-to-Tag & File-to-Playlist maps
    const ftMap = new Map();
    for (const ft of body.fileTags || []) {
      const scope = ft.tag_scope === 'HIDDEN' ? 'HIDDEN' : 'NORMAL';
      if (scope === 'HIDDEN' && !allowHidden) continue;
      if (ft.is_hidden_vault && !allowHidden) continue;
      const tag = tagByScopeName.get(`${scope}|${ft.tag_name}`);
      if (!tag) continue;
      const key = `${ft.object_id}|${ft.is_hidden_vault ? 1 : 0}|${ft.display_name}`;
      let list = ftMap.get(key);
      if (!list) { list = []; ftMap.set(key, list); }
      if (!list.includes(tag.tag_id)) list.push(tag.tag_id);
    }

    const piMap = new Map();
    for (const pi of body.playlistItems || []) {
      const pHidden = Boolean(pi.playlist_hidden);
      if ((pHidden || pi.is_hidden_vault) && !allowHidden) continue;
      const pl = plByKey.get(`${pHidden ? 1 : 0}|${pi.playlist_title}`);
      if (!pl) continue;
      const key = `${pi.object_id}|${pi.is_hidden_vault ? 1 : 0}|${pi.display_name}`;
      let list = piMap.get(key);
      if (!list) { list = []; piMap.set(key, list); }
      if (!list.includes(pl.playlist_id)) {
        list.push(pl.playlist_id);
        if (!pl.cover_object_id) pl.cover_object_id = pi.object_id;
      }
    }

    // 4. Virtual Files
    this.#nextFileId = 1;
    const filesOut = [];
    const fileMap = new Map();
    const tagCountMap = new Map();
    const plCountMap = new Map();

    for (const vf of body.virtualFiles || []) {
      const m = this.mediaById.get(vf.object_id);
      if (!m) continue;
      const isHidden = Boolean(vf.is_hidden_vault);
      if (isHidden && !allowHidden) continue;
      // Nếu media object mã hóa bằng HIDDEN_DEK nhưng không có khóa -> không hiển thị lỗi
      if (m.key_scope === 'HIDDEN' && !allowHidden) continue;

      const displayName = isHidden
        ? await this.#safeUnseal(hDek, vf.display_name, m.object_id)
        : String(vf.display_name || m.object_id);
      const rawFolder = isHidden
        ? await this.#safeUnseal(hDek, vf.virtual_folder, '/')
        : String(vf.virtual_folder || '/');
      const virtualFolder = normalizeFolderPath(rawFolder);
      const notes = vf.notes_enc
        ? await this.#safeUnseal(isHidden ? hDek : nDek, vf.notes_enc, '')
        : '';

      const joinKey = `${vf.object_id}|${isHidden ? 1 : 0}|${vf.display_name}`;
      const tagIds = ftMap.get(joinKey) ? [...ftMap.get(joinKey)] : [];
      const playlistIds = piMap.get(joinKey) ? [...piMap.get(joinKey)] : [];
      const chunks = this.chunksByObj.get(m.object_id) || [];
      const replicaSlots = new Set(chunks.map((c) => Number(c.replica_slot || 0)));

      const item = {
        file_id: this.#nextFileId++,
        object_id: m.object_id,
        key_scope: m.key_scope || 'NORMAL',
        media_kind: m.media_kind || 'VIDEO',
        mime_type: m.mime_type || 'video/mp4',
        original_size: Number(m.original_size || 0),
        duration_sec: Number(m.duration_sec || 0),
        width: Number(m.width || 0),
        height: Number(m.height || 0),
        video_codec: m.video_codec || '',
        audio_codec: m.audio_codec || '',
        container_format: m.container_format || '',
        iv_hex: m.iv_hex,
        cache_iv_hex: m.cache_iv_hex,
        chunk_size: Number(m.chunk_size || 52428800),
        total_chunks: Number(m.total_chunks || 1),
        desired_replicas: Math.max(Number(m.desired_replicas || 1), replicaSlots.size || 1),
        upload_status: m.upload_status || 'COMPLETED',
        thumb_drive_file_id: m.thumb_drive_file_id || null,
        thumb_drive_email: m.thumb_drive_email || null,
        has_timeline_sprite: Boolean(m.has_timeline_sprite),
        created_at: m.created_at || vf.added_at || '',
        // virtual_files fields
        display_name: displayName,
        displayName,
        raw_display_name: vf.display_name,
        virtual_folder: virtualFolder,
        virtualFolder,
        raw_virtual_folder: vf.virtual_folder,
        notes,
        notes_enc: vf.notes_enc || null,
        resume_position_sec: Number(vf.resume_position_sec || 0),
        is_favorite: vf.is_favorite ? 1 : 0,
        is_hidden_vault: isHidden ? 1 : 0,
        is_trashed: vf.is_trashed ? 1 : 0,
        added_at: vf.added_at || m.created_at || '',
        last_opened_at: vf.last_opened_at || null,
        tag_ids: tagIds,
        has_any_tag: tagIds.length > 0,
        playlist_ids: playlistIds,
        location: 'DRIVE',
        subtitle_count: (this.tracksByObj.get(m.object_id) || []).filter((t) => t.track_type === 'SUBTITLE').length,
        _rawRef: vf,
      };
      if (!item.is_trashed) {
        for (const tid of tagIds) tagCountMap.set(tid, (tagCountMap.get(tid) || 0) + 1);
        for (const pid of playlistIds) plCountMap.set(pid, (plCountMap.get(pid) || 0) + 1);
      }
      filesOut.push(item);
      fileMap.set(item.file_id, item);
    }
    this.files = filesOut;
    this.fileById = fileMap;
    for (const t of this.tags) t.item_count = tagCountMap.get(t.tag_id) || 0;
    for (const p of this.playlists) p.item_count = plCountMap.get(p.playlist_id) || 0;

    // 5. Explicit Virtual Folders
    const foldersOut = [];
    for (const fd of body.virtualFolders || []) {
      const hidden = Boolean(fd.is_hidden_vault);
      if (hidden && !allowHidden) continue;
      const plainPath = hidden ? await this.#safeUnseal(hDek, fd.path, '') : String(fd.path || '');
      const norm = normalizeFolderPath(plainPath);
      if (norm !== '/') {
        foldersOut.push({ path: norm, is_hidden_vault: hidden ? 1 : 0 });
      }
    }
    this.explicitFolders = foldersOut;

    // 6. Video Bookmarks
    this.#nextBookmarkId = 1;
    const bmsOut = [];
    for (const bm of body.videoBookmarks || []) {
      const m = this.mediaById.get(bm.object_id);
      if (!m) continue;
      const rawLbl = String(bm.label || '');
      const isEnc = rawLbl.startsWith('enc:');
      if (isEnc && !allowHidden) continue;
      const label = isEnc ? await this.#safeUnseal(hDek, rawLbl, 'Mốc') : rawLbl;
      bmsOut.push({
        bookmark_id: this.#nextBookmarkId++,
        object_id: bm.object_id,
        time_sec: Number(bm.time_sec || 0),
        label,
      });
    }
    this.bookmarks = bmsOut;
  }

  // ==================== CÂY THƯ MỤC (FOLDER TREE) ====================

  listFolders(isPrivate = false) {
    if (isPrivate && !this.privateUnlocked) {
      return { folders: [], rootFiles: 0, totalFiles: 0, totalBytes: 0 };
    }
    const cacheKey = isPrivate ? '1' : '0';
    const hit = this.#folderCache.get(cacheKey);
    if (hit) return hit;

    const targetHidden = isPrivate ? 1 : 0;
    const directMap = new Map();
    for (const f of this.files) {
      if (f.is_trashed || f.is_hidden_vault !== targetHidden) continue;
      const p = normalizeFolderPath(f.virtual_folder);
      let d = directMap.get(p);
      if (!d) {
        d = { path: p, direct: 0, bytes: 0, videos: 0, coverFile: null };
        directMap.set(p, d);
      }
      d.direct += 1;
      d.bytes += f.original_size;
      if (f.media_kind === 'VIDEO') d.videos += 1;
      if (!d.coverFile && f.thumb_drive_file_id) d.coverFile = f;
      else if (!d.coverFile) d.coverFile = f;
    }

    const nodes = new Map();
    const ensure = (p) => {
      if (p === '/' || nodes.has(p)) return;
      const parent = parentFolderPath(p);
      ensure(parent);
      nodes.set(p, {
        path: p,
        name: folderBaseName(p),
        parent,
        directFiles: 0,
        totalFiles: 0,
        totalBytes: 0,
        totalVideos: 0,
        coverFile: null,
      });
    };

    for (const p of directMap.keys()) ensure(p);
    for (const fd of this.explicitFolders) {
      if (fd.is_hidden_vault === targetHidden) ensure(fd.path);
    }

    for (const d of directMap.values()) {
      if (d.path === '/') continue;
      nodes.get(d.path).directFiles += d.direct;
      let cur = d.path;
      while (cur !== '/') {
        const n = nodes.get(cur);
        n.totalFiles += d.direct;
        n.totalBytes += d.bytes;
        n.totalVideos += d.videos;
        if (!n.coverFile && d.coverFile) n.coverFile = d.coverFile;
        cur = parentFolderPath(cur);
      }
    }

    const rootDirect = directMap.get('/');
    const result = {
      folders: [...nodes.values()].sort((a, b) => a.path.localeCompare(b.path, 'vi')),
      rootFiles: rootDirect?.direct || 0,
      totalFiles: [...directMap.values()].reduce((s, d) => s + d.direct, 0),
      totalBytes: [...directMap.values()].reduce((s, d) => s + d.bytes, 0),
    };
    this.#folderCache.set(cacheKey, result);
    return result;
  }

  // ==================== TRANG CHỦ EXPLORE DASHBOARD ====================

  getExploreSummary() {
    const includePrivate = this.privateUnlocked;
    const normalActive = this.files.filter((f) => !f.is_trashed && !f.is_hidden_vault);
    const historyPool = this.files.filter((f) => !f.is_trashed && (includePrivate || !f.is_hidden_vault));

    const totalFiles = normalActive.length;
    const totalBytes = normalActive.reduce((s, f) => s + f.original_size, 0);
    const videoCount = normalActive.filter((f) => f.media_kind === 'VIDEO').length;
    const imageCount = totalFiles - videoCount;
    const favoriteCount = normalActive.filter((f) => f.is_favorite).length;
    const folderTree = this.listFolders(false);
    const featuredFolders = [...folderTree.folders]
      .filter((fd) => fd.totalFiles > 0)
      .sort((a, b) => b.totalFiles - a.totalFiles || b.totalBytes - a.totalBytes)
      .slice(0, 8);

    const byAddedDesc = (a, b) => String(b.added_at || '').localeCompare(String(a.added_at || ''));
    const byOpenedDesc = (a, b) => String(b.last_opened_at || '').localeCompare(String(a.last_opened_at || ''));

    const recentAdded = [...normalActive].sort(byAddedDesc).slice(0, 12);
    const recentAddedVideos = normalActive.filter((f) => f.media_kind === 'VIDEO').sort(byAddedDesc).slice(0, 8);
    const recentAddedImages = normalActive.filter((f) => f.media_kind === 'IMAGE').sort(byAddedDesc).slice(0, 8);

    const continueWatching = historyPool
      .filter((f) => f.media_kind === 'VIDEO' && f.resume_position_sec > 3 && (!f.duration_sec || f.resume_position_sec < f.duration_sec - 15))
      .sort(byOpenedDesc)
      .slice(0, 8);

    const recentViewed = historyPool
      .filter((f) => Boolean(f.last_opened_at))
      .sort(byOpenedDesc)
      .slice(0, 12);
    const recentViewedVideos = recentViewed.filter((f) => f.media_kind === 'VIDEO').slice(0, 8);
    const recentViewedImages = recentViewed.filter((f) => f.media_kind === 'IMAGE').slice(0, 8);
    const favoritePreview = normalActive.filter((f) => f.is_favorite).slice(0, 4);

    return {
      includePrivate,
      stats: {
        totalFiles,
        totalBytes,
        videoCount,
        imageCount,
        driveCount: totalFiles,
        folderCount: folderTree.folders.length,
        favoriteCount,
      },
      featuredFolders,
      continueWatching,
      recentAdded,
      recentAddedVideos,
      recentAddedImages,
      recentViewed,
      recentViewedVideos,
      recentViewedImages,
      favoritePreview,
    };
  }

  // ==================== TRUY VẤN & LỌC ĐA TIÊU CHÍ ====================

  queryFiles(opts = {}) {
    const {
      excludeHidden = true,
      hiddenOnly = false,
      folder = null,
      includeSub = false,
      trashed = false,
      recent = false,
      favoritesOnly = false,
      playlistId = null,
      tagIds = null,
      untaggedOnly = false,
      mediaKind = '',
      minHeight = 0,
      mirroredOnly = false,
      search = '',
      sortBy = 'date',
      sortDir = 'desc',
    } = opts;

    const q = String(search || '').trim().toLowerCase();
    const normFolder = folder ? normalizeFolderPath(folder) : null;
    const tagSet = Array.isArray(tagIds) && tagIds.length > 0 ? tagIds.map(Number) : null;

    let out = this.files.filter((f) => {
      if (trashed ? !f.is_trashed : f.is_trashed) return false;
      if (hiddenOnly && !f.is_hidden_vault) return false;
      if (excludeHidden && !hiddenOnly && f.is_hidden_vault) return false;
      if (recent && !f.last_opened_at && !(f.resume_position_sec > 0)) return false;
      if (favoritesOnly && !f.is_favorite) return false;
      if (playlistId && !f.playlist_ids.includes(Number(playlistId))) return false;
      if (untaggedOnly && f.tag_ids.length > 0) return false;
      if (tagSet && !tagSet.every((tid) => f.tag_ids.includes(tid))) return false;
      if (mediaKind && f.media_kind !== mediaKind) return false;
      if (minHeight && f.height < Number(minHeight)) return false;
      if (mirroredOnly && f.desired_replicas < 2) return false;
      if (normFolder && !trashed) {
        if (includeSub) {
          if (normFolder !== '/' && f.virtual_folder !== normFolder && !f.virtual_folder.startsWith(`${normFolder}/`)) {
            return false;
          }
        } else if (f.virtual_folder !== normFolder) {
          return false;
        }
      }
      if (q) {
        if (!f.display_name.toLowerCase().includes(q) && !f.virtual_folder.toLowerCase().includes(q) && !String(f.notes || '').toLowerCase().includes(q)) {
          return false;
        }
      }
      return true;
    });

    const dir = sortDir === 'asc' ? 1 : -1;
    out.sort((a, b) => {
      if (recent && sortBy === 'date') {
        return String(b.last_opened_at || '').localeCompare(String(a.last_opened_at || ''));
      }
      if (sortBy === 'name') return a.display_name.localeCompare(b.display_name, 'vi') * dir;
      if (sortBy === 'size') return (a.original_size - b.original_size) * dir;
      if (sortBy === 'duration') return (a.duration_sec - b.duration_sec) * dir;
      return String(a.added_at || '').localeCompare(String(b.added_at || '')) * dir;
    });
    return out;
  }

  getFileDetails(fileId) {
    const f = this.fileById.get(Number(fileId));
    if (!f) return null;
    const chunks = this.chunksByObj.get(f.object_id) || [];
    const bySlot = new Map();
    for (const c of chunks) {
      const slot = Number(c.replica_slot || 0);
      let entry = bySlot.get(slot);
      if (!entry) {
        entry = { replica_slot: slot, email: c.account_email || 'Google Drive', chunks: 0, bytes: 0, verified: 0 };
        bySlot.set(slot, entry);
      }
      entry.chunks += 1;
      entry.bytes += Number(c.chunk_byte_length || 0);
      if (c.status === 'VERIFIED') entry.verified += 1;
    }
    return {
      ...f,
      replicas: [...bySlot.values()].sort((a, b) => a.replica_slot - b.replica_slot),
      tracks: this.tracksByObj.get(f.object_id) || [],
    };
  }

  // ==================== MUTATIONS (ĐỒNG BỘ LÊN DRIVE + CACHE) ====================

  #markDirty() {
    this.dirty = true;
    this.#folderCache.clear();
  }

  #syncFileCounts() {
    const tc = new Map();
    const pc = new Map();
    for (const f of this.files) {
      if (f.is_trashed) continue;
      for (const tid of f.tag_ids) tc.set(tid, (tc.get(tid) || 0) + 1);
      for (const pid of f.playlist_ids) pc.set(pid, (pc.get(pid) || 0) + 1);
    }
    for (const t of this.tags) t.item_count = tc.get(t.tag_id) || 0;
    for (const p of this.playlists) p.item_count = pc.get(p.playlist_id) || 0;
  }

  createFolder(path, isPrivate = false) {
    const norm = normalizeFolderPath(path);
    if (norm === '/') throw new Error('Tên thư mục không hợp lệ');
    const hidden = isPrivate ? 1 : 0;
    if (!this.explicitFolders.some((x) => x.is_hidden_vault === hidden && x.path.toLowerCase() === norm.toLowerCase())) {
      this.explicitFolders.push({ path: norm, is_hidden_vault: hidden });
      this.#markDirty();
    }
    return { path: norm };
  }

  relocateFolder(oldPath, newPath, isPrivate = false) {
    const from = normalizeFolderPath(oldPath);
    const to = normalizeFolderPath(newPath);
    if (from === '/' || to === '/' || to.startsWith(`${from}/`)) throw new Error('Đường dẫn đích không hợp lệ');
    const hidden = isPrivate ? 1 : 0;
    const remap = (p) => (p === from ? to : p.startsWith(`${from}/`) ? to + p.slice(from.length) : null);
    for (const f of this.files) {
      if (f.is_hidden_vault !== hidden) continue;
      const next = remap(f.virtual_folder);
      if (next) {
        f.virtual_folder = next;
        f.virtualFolder = next;
      }
    }
    for (const fd of this.explicitFolders) {
      if (fd.is_hidden_vault !== hidden) continue;
      const next = remap(fd.path);
      if (next) fd.path = next;
    }
    this.createFolder(to, isPrivate);
    this.#markDirty();
  }

  deleteFolder(folderPath, isPrivate = false) {
    const target = normalizeFolderPath(folderPath);
    const hidden = isPrivate ? 1 : 0;
    for (const f of this.files) {
      if (f.is_hidden_vault !== hidden) continue;
      if (f.virtual_folder === target || f.virtual_folder.startsWith(`${target}/`)) {
        f.is_trashed = 1;
      }
    }
    this.explicitFolders = this.explicitFolders.filter(
      (fd) => !(fd.is_hidden_vault === hidden && (fd.path === target || fd.path.startsWith(`${target}/`)))
    );
    this.#markDirty();
  }

  moveFiles(fileIds, targetFolder) {
    const norm = normalizeFolderPath(targetFolder);
    for (const id of fileIds) {
      const f = this.fileById.get(Number(id));
      if (!f) continue;
      f.virtual_folder = norm;
      f.virtualFolder = norm;
    }
    this.#markDirty();
  }

  renameFile(fileId, newName) {
    const f = this.fileById.get(Number(fileId));
    const clean = sanitizeName(newName);
    if (!f || !clean) throw new Error('Tên tệp không hợp lệ');
    f.display_name = clean;
    f.displayName = clean;
    this.#markDirty();
    return clean;
  }

  previewBatchRename(fileIds, pattern) {
    const snap = [];
    let i = 1;
    for (const id of fileIds) {
      const f = this.fileById.get(Number(id));
      if (!f) continue;
      snap.push({
        file_id: f.file_id,
        old_name: f.display_name,
        new_name: applyRenamePattern(pattern, f, i++),
      });
    }
    return snap;
  }

  applyBatchRename(fileIds, pattern) {
    const preview = this.previewBatchRename(fileIds, pattern);
    this.#lastRenameSnap = preview.map((x) => ({ ...x }));
    for (const item of preview) {
      const f = this.fileById.get(item.file_id);
      if (f) {
        f.display_name = item.new_name;
        f.displayName = item.new_name;
      }
    }
    this.#markDirty();
    return preview.length;
  }

  undoBatchRename() {
    if (!this.#lastRenameSnap?.length) return 0;
    const count = this.#lastRenameSnap.length;
    for (const item of this.#lastRenameSnap) {
      const f = this.fileById.get(item.file_id);
      if (f) {
        f.display_name = item.old_name;
        f.displayName = item.old_name;
      }
    }
    this.#lastRenameSnap = null;
    this.#markDirty();
    return count;
  }

  setFilesFavorite(fileIds, value) {
    const v = value ? 1 : 0;
    for (const id of fileIds) {
      const f = this.fileById.get(Number(id));
      if (f) f.is_favorite = v;
    }
    this.#markDirty();
  }

  setFilesPrivate(fileIds, toPrivate) {
    if (!this.privateUnlocked) throw new Error('Cần mở khóa mục Riêng tư trước');
    const v = toPrivate ? 1 : 0;
    let changed = 0;
    for (const id of fileIds) {
      const f = this.fileById.get(Number(id));
      if (!f || f.is_hidden_vault === v) continue;
      f.is_hidden_vault = v;
      changed += 1;
    }
    if (changed) this.#markDirty();
    return changed;
  }

  setFileNotes(fileId, notes) {
    const f = this.fileById.get(Number(fileId));
    if (!f) return;
    f.notes = String(notes ?? '');
    this.#markDirty();
  }

  softTrash(fileIds) {
    for (const id of fileIds) {
      const f = this.fileById.get(Number(id));
      if (f) f.is_trashed = 1;
    }
    this.#syncFileCounts();
    this.#markDirty();
  }

  restoreFromTrash(fileIds) {
    for (const id of fileIds) {
      const f = this.fileById.get(Number(id));
      if (f) f.is_trashed = 0;
    }
    this.#syncFileCounts();
    this.#markDirty();
  }

  purgeTrash(fileIds = null) {
    const target = fileIds ? new Set(fileIds.map(Number)) : null;
    this.files = this.files.filter((f) => !(f.is_trashed && (!target || target.has(f.file_id))));
    this.fileById = new Map(this.files.map((f) => [f.file_id, f]));
    this.#syncFileCounts();
    this.#markDirty();
  }

  createTag(name, scope = 'NORMAL', colorHex = '#a838f5') {
    const clean = String(name || '').trim();
    if (!clean) throw new Error('Tên thẻ không được để trống');
    const existing = this.tags.find((t) => t.key_scope === scope && t.tag_name.toLowerCase() === clean.toLowerCase());
    if (existing) return existing;
    const tag = {
      tag_id: this.#nextTagId++,
      key_scope: scope === 'HIDDEN' ? 'HIDDEN' : 'NORMAL',
      tag_name: clean,
      color_hex: colorHex,
      item_count: 0,
    };
    this.tags.push(tag);
    this.#markDirty();
    return tag;
  }

  deleteTag(tagId) {
    const id = Number(tagId);
    this.tags = this.tags.filter((t) => t.tag_id !== id);
    for (const f of this.files) {
      f.tag_ids = f.tag_ids.filter((x) => x !== id);
      f.has_any_tag = f.tag_ids.length > 0;
    }
    this.#markDirty();
  }

  setFileTags(fileIds, tagIds) {
    const cleanIds = [...new Set(tagIds.map(Number))];
    for (const fid of fileIds) {
      const f = this.fileById.get(Number(fid));
      if (!f) continue;
      f.tag_ids = [...cleanIds];
      f.has_any_tag = cleanIds.length > 0;
    }
    this.#syncFileCounts();
    this.#markDirty();
  }

  createPlaylist(title, isPrivate = false, description = '') {
    const clean = String(title || '').trim();
    if (!clean) throw new Error('Tên Playlist không được để trống');
    const pl = {
      playlist_id: this.#nextPlaylistId++,
      is_hidden_vault: isPrivate ? 1 : 0,
      title: clean,
      description,
      item_count: 0,
      cover_object_id: null,
    };
    this.playlists.push(pl);
    this.#markDirty();
    return pl;
  }

  renamePlaylist(playlistId, newTitle) {
    const pl = this.playlists.find((p) => p.playlist_id === Number(playlistId));
    const clean = String(newTitle || '').trim();
    if (!pl || !clean) throw new Error('Tên không hợp lệ');
    pl.title = clean;
    this.#markDirty();
  }

  deletePlaylist(playlistId) {
    const id = Number(playlistId);
    this.playlists = this.playlists.filter((p) => p.playlist_id !== id);
    for (const f of this.files) f.playlist_ids = f.playlist_ids.filter((x) => x !== id);
    this.#markDirty();
  }

  setFilePlaylists(fileIds, playlistIds) {
    const cleanIds = [...new Set(playlistIds.map(Number))];
    for (const fid of fileIds) {
      const f = this.fileById.get(Number(fid));
      if (!f) continue;
      f.playlist_ids = [...cleanIds];
    }
    this.#syncFileCounts();
    this.#markDirty();
  }

  touchOpened(fileId) {
    const f = this.fileById.get(Number(fileId));
    if (!f) return;
    f.last_opened_at = new Date().toISOString();
    this.#markDirty();
  }

  saveResumePosition(fileId, sec) {
    const f = this.fileById.get(Number(fileId));
    if (!f) return;
    f.resume_position_sec = Math.max(0, Math.round(Number(sec || 0) * 10) / 10);
    this.#markDirty();
  }

  removeWatchHistory(fileIds) {
    for (const id of fileIds) {
      const f = this.fileById.get(Number(id));
      if (f) {
        f.last_opened_at = null;
        f.resume_position_sec = 0;
      }
    }
    this.#markDirty();
  }

  clearAllWatchHistory() {
    const allowHidden = this.privateUnlocked;
    for (const f of this.files) {
      if (f.is_trashed) continue;
      if (!allowHidden && f.is_hidden_vault) continue;
      f.last_opened_at = null;
      f.resume_position_sec = 0;
    }
    this.#markDirty();
  }

  listBookmarks(objectId) {
    return this.bookmarks
      .filter((b) => b.object_id === objectId)
      .sort((a, b) => a.time_sec - b.time_sec || a.bookmark_id - b.bookmark_id);
  }

  addBookmark(objectId, timeSec, label = '') {
    const sec = Math.max(0, Math.round(Number(timeSec || 0) * 100) / 100);
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    const bm = {
      bookmark_id: this.#nextBookmarkId++,
      object_id: objectId,
      time_sec: sec,
      label: String(label || '').trim() || `Mốc ${m}:${String(s).padStart(2, '0')}`,
    };
    this.bookmarks.push(bm);
    this.#markDirty();
    return bm;
  }

  updateBookmark(bookmarkId, label) {
    const bm = this.bookmarks.find((b) => b.bookmark_id === Number(bookmarkId));
    if (!bm) return null;
    bm.label = String(label || '').trim() || bm.label;
    this.#markDirty();
    return bm;
  }

  deleteBookmark(bookmarkId) {
    this.bookmarks = this.bookmarks.filter((b) => b.bookmark_id !== Number(bookmarkId));
    this.#markDirty();
  }

  /**
   * Xuất lại toàn bộ catalog JSON đúng chuẩn Desktop để mã hóa `EMVCAT01` ghi lên Drive.
   * Giữ nguyên dữ liệu vùng ẩn từ `#rawBody` khi Kho Riêng tư đang khóa (không bao giờ làm mất dữ liệu ẩn!).
   */
  async exportCatalogBody() {
    const raw = this.#rawBody || {};
    const allowHidden = this.privateUnlocked;
    const hDek = this.#hiddenDekBytes;
    const nDek = this.#normalDekBytes;

    const virtualFiles = [];
    // Giữ lại file ẩn chưa mở khóa nguyên trạng
    if (!allowHidden) {
      for (const vf of raw.virtualFiles || []) {
        if (vf.is_hidden_vault) virtualFiles.push(vf);
      }
    }

    const activeVfJoinById = new Map();
    for (const f of this.files) {
      if (f.is_trashed) continue;
      if (f.is_hidden_vault && !allowHidden) continue;
      const storedName = f.is_hidden_vault
        ? await sealStringWeb(hDek, f.display_name)
        : f.display_name;
      const storedFolder = f.is_hidden_vault
        ? await sealStringWeb(hDek, f.virtual_folder)
        : f.virtual_folder;
      const storedNotes = f.notes
        ? await sealStringWeb(f.is_hidden_vault ? hDek : nDek, f.notes)
        : null;
      virtualFiles.push({
        object_id: f.object_id,
        display_name: storedName,
        virtual_folder: storedFolder,
        notes_enc: storedNotes,
        resume_position_sec: f.resume_position_sec,
        version_number: 1,
        is_favorite: f.is_favorite ? 1 : 0,
        is_hidden_vault: f.is_hidden_vault ? 1 : 0,
        added_at: f.added_at,
        last_opened_at: f.last_opened_at,
      });
      activeVfJoinById.set(f.file_id, { object_id: f.object_id, is_hidden_vault: f.is_hidden_vault, display_name: storedName });
    }

    const virtualFolders = [];
    if (!allowHidden) {
      for (const fd of raw.virtualFolders || []) {
        if (fd.is_hidden_vault) virtualFolders.push(fd);
      }
    }
    for (const fd of this.explicitFolders) {
      if (fd.is_hidden_vault && !allowHidden) continue;
      virtualFolders.push({
        path: fd.is_hidden_vault ? await sealStringWeb(hDek, fd.path) : fd.path,
        is_hidden_vault: fd.is_hidden_vault ? 1 : 0,
      });
    }

    const tags = [];
    const tagStoredNameById = new Map();
    if (!allowHidden) {
      for (const t of raw.tags || []) {
        if (t.key_scope === 'HIDDEN') tags.push(t);
      }
    }
    for (const t of this.tags) {
      if (t.key_scope === 'HIDDEN' && !allowHidden) continue;
      const storedName = t.key_scope === 'HIDDEN'
        ? await sealStringWeb(hDek, t.tag_name, `TAG:${t.tag_name.toLowerCase()}`)
        : t.tag_name;
      tags.push({ key_scope: t.key_scope, tag_name: storedName, color_hex: t.color_hex });
      tagStoredNameById.set(t.tag_id, { tag_scope: t.key_scope, tag_name: storedName });
    }

    const fileTags = [];
    if (!allowHidden) {
      for (const ft of raw.fileTags || []) {
        if (ft.is_hidden_vault || ft.tag_scope === 'HIDDEN') fileTags.push(ft);
      }
    }
    for (const f of this.files) {
      if (f.is_trashed) continue;
      const ref = activeVfJoinById.get(f.file_id);
      if (!ref) continue;
      for (const tid of f.tag_ids) {
        const tRef = tagStoredNameById.get(tid);
        if (tRef) fileTags.push({ ...ref, ...tRef });
      }
    }

    const playlists = [];
    const plStoredById = new Map();
    if (!allowHidden) {
      for (const p of raw.playlists || []) {
        if (p.is_hidden_vault) playlists.push(p);
      }
    }
    for (const p of this.playlists) {
      if (p.is_hidden_vault && !allowHidden) continue;
      const storedTitle = p.is_hidden_vault ? await sealStringWeb(hDek, p.title) : p.title;
      playlists.push({ is_hidden_vault: p.is_hidden_vault ? 1 : 0, title: storedTitle, description: p.description || '' });
      plStoredById.set(p.playlist_id, { playlist_hidden: p.is_hidden_vault ? 1 : 0, playlist_title: storedTitle });
    }

    const playlistItems = [];
    if (!allowHidden) {
      for (const pi of raw.playlistItems || []) {
        if (pi.is_hidden_vault || pi.playlist_hidden) playlistItems.push(pi);
      }
    }
    for (const f of this.files) {
      if (f.is_trashed) continue;
      const ref = activeVfJoinById.get(f.file_id);
      if (!ref) continue;
      f.playlist_ids.forEach((pid, idx) => {
        const pRef = plStoredById.get(pid);
        if (pRef) playlistItems.push({ ...ref, ...pRef, sort_order: idx });
      });
    }

    const videoBookmarks = [];
    if (!allowHidden) {
      for (const bm of raw.videoBookmarks || []) {
        if (String(bm.label || '').startsWith('enc:')) videoBookmarks.push(bm);
      }
    }
    for (const bm of this.bookmarks) {
      const m = this.mediaById.get(bm.object_id);
      const isHiddenMedia = m?.key_scope === 'HIDDEN' || this.files.some((f) => f.object_id === bm.object_id && f.is_hidden_vault);
      if (isHiddenMedia && !allowHidden) continue;
      videoBookmarks.push({
        object_id: bm.object_id,
        time_sec: bm.time_sec,
        label: isHiddenMedia ? await sealStringWeb(hDek, bm.label) : bm.label,
      });
    }

    return {
      mediaObjects: raw.mediaObjects || [],
      fileChunks: raw.fileChunks || [],
      mediaTracks: raw.mediaTracks || [],
      virtualFiles,
      tags,
      fileTags,
      playlists,
      playlistItems,
      virtualFolders,
      videoBookmarks,
    };
  }

  getRawSnapshotKey(file) {
    return makeFileKey(file.object_id, file.is_hidden_vault);
  }
}
