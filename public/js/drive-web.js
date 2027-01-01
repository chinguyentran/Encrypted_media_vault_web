/**
 * @fileoverview Client Google Drive REST API v3 trực tiếp trên trình duyệt (0 byte media đi qua Vercel):
 * - Cache mã hóa IndexedDB (`emv_web_cache_v1`): giữ nguyên bản ciphertext `emv_cloud_catalog.enc` & `.webp.enc`
 * - Kiểm tra `modifiedTime` + `size` trước khi tải lại catalog
 * - Tải ảnh bìa theo Viewport (`IntersectionObserver`), tối đa 4 luồng đồng thời, ưu tiên thẻ đang nhìn thấy (LIFO)
 * - Ghi ngược catalog đã mã hóa lên Drive (`saveCloudCatalogToDrive`) & tải bản gốc (`downloadDecryptedFileWeb`)
 */

import {
  decodeCloudCatalogBuffer,
  decryptAesCtrRange,
  decryptCacheBufferWeb,
  detectImageMime,
  encodeCloudCatalogBuffer,
  encryptCacheBufferWeb,
  hexToBytes,
} from './crypto-web.js';

const IDB_NAME = 'emv_web_cache_v1';
const IDB_VERSION = 1;
const MAX_IDB_THUMBS = 450;
const MAX_THUMB_CONCURRENCY = 4;
const MAX_DISCOVERY_PAGES = 6;
const VIDEO_POSTER_TIMEOUT_MS = 12000;
const VIDEO_POSTER_MAX_WIDTH = 360;

let idbPromise = null;

function openCacheDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (idbPromise) return idbPromise;
  idbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('catalogs')) db.createObjectStore('catalogs', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('thumbs')) db.createObjectStore('thumbs', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('overlays')) db.createObjectStore('overlays', { keyPath: 'keyringId' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return idbPromise;
}

async function idbGet(storeName, key) {
  const db = await openCacheDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbPut(storeName, value) {
  const db = await openCacheDb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put(value);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

async function idbDelete(storeName, key) {
  const db = await openCacheDb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

async function pruneThumbIdb(db) {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction('thumbs', 'readwrite');
      const store = tx.objectStore('thumbs');
      const req = store.getAll();
      req.onsuccess = () => {
        const all = req.result || [];
        if (all.length > MAX_IDB_THUMBS) {
          all.sort((a, b) => (a.at || 0) - (b.at || 0));
          const dropCount = all.length - MAX_IDB_THUMBS;
          for (let i = 0; i < dropCount; i++) {
            store.delete(all[i].id);
          }
        }
        resolve();
      };
      req.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function clearAllWebCaches() {
  revokeAllThumbUrls();
  resetThumbDiagnostics();
  const db = await openCacheDb();
  if (!db) return;
  await Promise.all(
    ['catalogs', 'thumbs', 'overlays'].map(
      (name) =>
        new Promise((resolve) => {
          try {
            const tx = db.transaction(name, 'readwrite');
            tx.objectStore(name).clear();
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
          } catch {
            resolve();
          }
        })
    )
  );
}

export async function loadOverlayFromIdb(keyringId) {
  if (!keyringId) return null;
  const rec = await idbGet('overlays', keyringId);
  return rec?.overlay || null;
}

export async function saveOverlayToIdb(keyringId, overlay) {
  if (!keyringId) return false;
  return idbPut('overlays', { keyringId, overlay, updatedAt: Date.now() });
}

export async function findAndLoadCloudCatalog(accessToken, { forceNetwork = false } = {}) {
  const q = encodeURIComponent("name = 'emv_cloud_catalog.enc' and trashed = false");
  const searchRes = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=5&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id,name,modifiedTime,size,md5Checksum)&orderBy=modifiedTime desc`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!searchRes.ok) {
    throw new Error(`DRIVE_SEARCH_${searchRes.status}`);
  }
  const data = await searchRes.json();
  const file = (data.files || [])[0];
  if (!file?.id) {
    return null;
  }

  // Dùng bản mã hóa trong IndexedDB nếu modifiedTime & size không đổi
  if (!forceNetwork) {
    const cached = await idbGet('catalogs', file.id);
    if (
      cached?.encBytes &&
      cached.modifiedTime === file.modifiedTime &&
      String(cached.size || '') === String(file.size || '')
    ) {
      try {
        const decoded = await decodeCloudCatalogBuffer(cached.encBytes);
        return { fileMeta: file, fromCache: true, ...decoded };
      } catch {
        // Fallback tải lại từ Drive nếu cache hỏng
      }
    }
  }

  const dlRes = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}?alt=media&supportsAllDrives=true`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!dlRes.ok) {
    throw new Error(`DRIVE_CATALOG_${dlRes.status}`);
  }
  const rawBytes = new Uint8Array(await dlRes.arrayBuffer());
  const decoded = await decodeCloudCatalogBuffer(rawBytes);

  // Chỉ lưu bản mã hóa vào IndexedDB (zero-knowledge)
  idbPut('catalogs', {
    key: file.id,
    modifiedTime: file.modifiedTime || '',
    size: file.size || String(rawBytes.length),
    md5Checksum: file.md5Checksum || '',
    encBytes: rawBytes,
    savedAt: Date.now(),
  }).catch(() => {});

  return { fileMeta: file, fromCache: false, ...decoded };
}

export async function saveCloudCatalogToDrive(accessToken, fileId, keyringBundle, bodyObj) {
  if (!accessToken || !fileId || !keyringBundle) {
    throw new Error('MISSING_DRIVE_CATALOG_PARAMS');
  }
  const encBytes = await encodeCloudCatalogBuffer(keyringBundle, bodyObj);
  const res = await fetch(
    `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=media&supportsAllDrives=true&fields=id,modifiedTime,size,md5Checksum`,
    {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/octet-stream',
      },
      body: encBytes,
    }
  );
  if (!res.ok) {
    throw new Error(`DRIVE_CATALOG_SAVE_${res.status}`);
  }
  const meta = await res.json().catch(() => ({ id: fileId }));
  await idbPut('catalogs', {
    key: fileId,
    modifiedTime: meta.modifiedTime || '',
    size: meta.size || String(encBytes.length),
    md5Checksum: meta.md5Checksum || '',
    encBytes,
    savedAt: Date.now(),
  });
  return meta;
}

// ==================== THUMBNAIL LOADER (VIEWPORT PRIORITY + DISCOVERY + POSTER FALLBACK) ====================

/** @type {Map<string, { url: string, isHiddenScope: boolean }>} */
const thumbUrlCache = new Map();
/** @type {Map<string, Promise<string|null>>} */
const thumbInflight = new Map();
/** @type {Map<string, string>} objectId -> driveFileId */
const discoveredThumbMap = new Map();
const failedPosterOids = new Set();
let discoveryDone = false;
let discoveryPromise = null;
let thumbPutCounter = 0;
let posterQueueTail = Promise.resolve();

const thumbDiag = {
  totalMedia: 0,
  withThumbId: 0,
  missingThumbId: 0,
  otherAccountThumbs: 0,
  discoveredOnDrive: 0,
  loadedFromDrive: 0,
  loadedFromIdb: 0,
  generatedFromVideo: 0,
  fetchFailed: 0,
  decryptInvalid: 0,
  lastError: '',
};

export function resetThumbDiagnostics() {
  discoveredThumbMap.clear();
  failedPosterOids.clear();
  discoveryDone = false;
  discoveryPromise = null;
  thumbDiag.totalMedia = 0;
  thumbDiag.withThumbId = 0;
  thumbDiag.missingThumbId = 0;
  thumbDiag.otherAccountThumbs = 0;
  thumbDiag.discoveredOnDrive = 0;
  thumbDiag.loadedFromDrive = 0;
  thumbDiag.loadedFromIdb = 0;
  thumbDiag.generatedFromVideo = 0;
  thumbDiag.fetchFailed = 0;
  thumbDiag.decryptInvalid = 0;
  thumbDiag.lastError = '';
}

export function getThumbDiagnostics() {
  return { ...thumbDiag };
}

export function summarizeCatalogThumbs(mediaObjects, userEmail = '') {
  const email = String(userEmail || '').trim().toLowerCase();
  const list = Array.isArray(mediaObjects) ? mediaObjects : [];
  let withThumbId = 0;
  let missingThumbId = 0;
  let otherAccountThumbs = 0;
  for (const m of list) {
    if (m?.thumb_drive_file_id) {
      withThumbId += 1;
      const tEmail = String(m.thumb_drive_email || '').trim().toLowerCase();
      if (email && tEmail && tEmail !== email) otherAccountThumbs += 1;
    } else {
      missingThumbId += 1;
    }
  }
  thumbDiag.totalMedia = list.length;
  thumbDiag.withThumbId = withThumbId;
  thumbDiag.missingThumbId = missingThumbId;
  thumbDiag.otherAccountThumbs = otherAccountThumbs;
  return getThumbDiagnostics();
}

export function getDiscoveredThumbId(objectId) {
  return objectId ? discoveredThumbMap.get(objectId) || '' : '';
}

export async function discoverDriveThumbMap(accessToken, { force = false } = {}) {
  if (!accessToken) return discoveredThumbMap;
  if (discoveryPromise && !force) return discoveryPromise;
  if (discoveryDone && !force) return discoveredThumbMap;

  if (force) {
    discoveredThumbMap.clear();
    failedPosterOids.clear();
    discoveryDone = false;
  }

  discoveryPromise = (async () => {
    let pageToken = '';
    const q = encodeURIComponent("name contains 'thumb_' and trashed = false");
    try {
      for (let page = 0; page < MAX_DISCOVERY_PAGES; page++) {
        const pt = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
        const url = `https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=nextPageToken,files(id,name)${pt}`;
        const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
        if (!res.ok) {
          thumbDiag.lastError = `DISCOVERY_HTTP_${res.status}`;
          break;
        }
        const data = await res.json();
        for (const f of data.files || []) {
          const match = /^thumb_(.+?)\.webp\.enc$/i.exec(String(f.name || ''));
          if (match?.[1] && f.id) {
            discoveredThumbMap.set(match[1], f.id);
          }
        }
        pageToken = data.nextPageToken || '';
        if (!pageToken) break;
      }
      thumbDiag.discoveredOnDrive = discoveredThumbMap.size;
      discoveryDone = true;
    } catch (err) {
      thumbDiag.lastError = String(err?.message || 'DISCOVERY_ERROR');
    } finally {
      discoveryPromise = null;
    }
    return discoveredThumbMap;
  })();

  return discoveryPromise;
}

export async function loadDecryptedThumbUrl(accessToken, media, dekHex, { signal } = {}) {
  if (!media?.object_id || !dekHex || !media.cache_iv_hex) return null;
  const cacheKey = `${media.object_id}:${media.key_scope || 'NORMAL'}`;
  const hit = thumbUrlCache.get(cacheKey);
  if (hit) return hit.url;

  const inflight = thumbInflight.get(cacheKey);
  if (inflight) return inflight;

  const driveThumbId = media.thumb_drive_file_id || getDiscoveredThumbId(media.object_id);
  const localIdbKey = `local:${media.object_id}`;

  const p = (async () => {
    let idbKeyUsed = '';
    try {
      let encBytes = null;
      let source = '';
      if (driveThumbId) {
        const idbRec = await idbGet('thumbs', driveThumbId);
        if (idbRec?.bytes instanceof Uint8Array && idbRec.bytes.length >= 4) {
          encBytes = idbRec.bytes;
          idbKeyUsed = driveThumbId;
          source = 'idb';
        }
      }
      if (!encBytes) {
        const localRec = await idbGet('thumbs', localIdbKey);
        if (localRec?.bytes instanceof Uint8Array && localRec.bytes.length >= 4) {
          encBytes = localRec.bytes;
          idbKeyUsed = localIdbKey;
          source = 'idb';
        }
      }
      if (!encBytes && driveThumbId && accessToken) {
        const res = await fetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveThumbId)}?alt=media&supportsAllDrives=true`,
          {
            headers: { Authorization: `Bearer ${accessToken}` },
            signal,
          }
        );
        if (!res.ok) {
          thumbDiag.fetchFailed += 1;
          thumbDiag.lastError = `THUMB_HTTP_${res.status}`;
          return null;
        }
        encBytes = new Uint8Array(await res.arrayBuffer());
        if (encBytes.length < 4) {
          thumbDiag.fetchFailed += 1;
          thumbDiag.lastError = 'THUMB_EMPTY';
          return null;
        }
        idbKeyUsed = driveThumbId;
        source = 'drive';
        idbPut('thumbs', { id: driveThumbId, bytes: encBytes, at: Date.now() }).then(() => {
          thumbPutCounter += 1;
          if (thumbPutCounter % 40 === 0) {
            openCacheDb().then((db) => db && pruneThumbIdb(db));
          }
        });
      }
      if (!encBytes) return null;

      const plain = await decryptCacheBufferWeb(hexToBytes(dekHex), media.cache_iv_hex, 0x01, encBytes);
      const mime = detectImageMime(plain);
      if (!mime) {
        if (idbKeyUsed) idbDelete('thumbs', idbKeyUsed).catch(() => {});
        thumbDiag.decryptInvalid += 1;
        thumbDiag.lastError = 'THUMB_INVALID_IMAGE';
        return null;
      }

      if (source === 'drive') thumbDiag.loadedFromDrive += 1;
      else if (source === 'idb') thumbDiag.loadedFromIdb += 1;

      const blob = new Blob([plain], { type: mime });
      const url = URL.createObjectURL(blob);
      thumbUrlCache.set(cacheKey, {
        url,
        isHiddenScope: media.key_scope === 'HIDDEN',
      });
      return url;
    } catch (err) {
      thumbDiag.lastError = String(err?.message || 'THUMB_ERROR');
      return null;
    } finally {
      thumbInflight.delete(cacheKey);
    }
  })();

  thumbInflight.set(cacheKey, p);
  return p;
}

function capturePosterFrameOnce({ media, dekHex, registerSwStream }) {
  return new Promise(async (resolve) => {
    if (
      typeof document === 'undefined' ||
      !navigator.serviceWorker?.controller ||
      !media?.object_id ||
      !dekHex ||
      failedPosterOids.has(media.object_id)
    ) {
      return resolve(null);
    }

    const cacheKey = `${media.object_id}:${media.key_scope || 'NORMAL'}`;
    const hit = thumbUrlCache.get(cacheKey);
    if (hit) return resolve(hit.url);

    let settled = false;
    let video = null;
    let timer = null;
    const finish = (url) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (video) {
        try {
          video.pause();
          video.removeAttribute('src');
          video.load();
        } catch {}
        video = null;
      }
      if (!url) failedPosterOids.add(media.object_id);
      resolve(url);
    };

    try {
      await registerSwStream(media, dekHex);
    } catch {
      return finish(null);
    }

    video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';

    timer = setTimeout(() => finish(null), VIDEO_POSTER_TIMEOUT_MS);

    const drawAndCache = async () => {
      if (settled || !video || video.videoWidth <= 0 || video.videoHeight <= 0) return finish(null);
      try {
        const scale = Math.min(1, VIDEO_POSTER_MAX_WIDTH / video.videoWidth);
        const w = Math.max(16, Math.round(video.videoWidth * scale));
        const h = Math.max(16, Math.round(video.videoHeight * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) return finish(null);
        ctx.drawImage(video, 0, 0, w, h);

        let blob = await new Promise((r) => canvas.toBlob(r, 'image/webp', 0.72));
        if (!blob || blob.size < 12) {
          blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.75));
        }
        if (!blob || blob.size < 12) return finish(null);

        const imgBytes = new Uint8Array(await blob.arrayBuffer());
        if (!detectImageMime(imgBytes)) return finish(null);

        if (media.cache_iv_hex) {
          const encBytes = await encryptCacheBufferWeb(hexToBytes(dekHex), media.cache_iv_hex, 0x01, imgBytes);
          idbPut('thumbs', { id: `local:${media.object_id}`, bytes: encBytes, at: Date.now() }).then(() => {
            thumbPutCounter += 1;
            if (thumbPutCounter % 40 === 0) {
              openCacheDb().then((db) => db && pruneThumbIdb(db));
            }
          });
        }

        const url = URL.createObjectURL(blob);
        thumbUrlCache.set(cacheKey, {
          url,
          isHiddenScope: media.key_scope === 'HIDDEN',
        });
        thumbDiag.generatedFromVideo += 1;
        finish(url);
      } catch {
        finish(null);
      }
    };

    const onLoadedMeta = () => {
      if (settled || !video) return;
      const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 2;
      const seekAt = Math.min(1.2, Math.max(0.1, dur * 0.08));
      try {
        video.currentTime = seekAt;
      } catch {
        drawAndCache();
      }
    };

    video.addEventListener('loadedmetadata', onLoadedMeta, { once: true });
    video.addEventListener('seeked', () => drawAndCache(), { once: true });
    video.addEventListener('loadeddata', () => {
      if (video && video.currentTime === 0 && video.readyState >= 2) {
        setTimeout(() => { if (!settled && video && video.readyState >= 2) drawAndCache(); }, 600);
      }
    }, { once: true });
    video.addEventListener('error', () => finish(null), { once: true });

    video.src = `/sw-stream/${encodeURIComponent(media.object_id)}`;
  });
}

/**
 * Trích xuất 1 khung hình poster nhẹ (tối đa 1 luồng đồng thời) từ luồng Service Worker cho video chưa có thumb trên Drive.
 */
export function extractVideoPosterThumb({ media, dekHex, registerSwStream }) {
  const cacheKey = `${media?.object_id || ''}:${media?.key_scope || 'NORMAL'}`;
  const hit = thumbUrlCache.get(cacheKey);
  if (hit) return Promise.resolve(hit.url);
  if (!media?.object_id || failedPosterOids.has(media.object_id)) return Promise.resolve(null);

  const job = posterQueueTail.then(
    () => capturePosterFrameOnce({ media, dekHex, registerSwStream }),
    () => capturePosterFrameOnce({ media, dekHex, registerSwStream })
  );
  posterQueueTail = job.then(() => undefined, () => undefined);
  return job;
}

export function getCachedThumbUrl(media) {
  if (!media?.object_id) return '';
  return thumbUrlCache.get(`${media.object_id}:${media.key_scope || 'NORMAL'}`)?.url || '';
}

export function revokeHiddenThumbUrls() {
  for (const [key, entry] of thumbUrlCache.entries()) {
    if (entry.isHiddenScope) {
      try { URL.revokeObjectURL(entry.url); } catch {}
      thumbUrlCache.delete(key);
    }
  }
}

export function revokeAllThumbUrls() {
  for (const entry of thumbUrlCache.values()) {
    try { URL.revokeObjectURL(entry.url); } catch {}
  }
  thumbUrlCache.clear();
  thumbInflight.clear();
}

function markThumbReady(el, img, url) {
  img.src = url;
  img.classList.add('is-loaded');
  el?.classList?.add('thumb-ready');
  el?.classList?.remove('thumb-unavailable');
}

/**
 * Tạo 1 IntersectionObserver duy nhất giới hạn tối đa 4 luồng tải ảnh bìa đồng thời (ưu tiên LIFO).
 */
export function createThumbObserver({ getAccessToken, resolveItem, onFallbackImage, onFallbackVideo }) {
  const queue = []; // LIFO: thẻ vừa cuộn vào khung nhìn được tải trước
  const visibleSet = new WeakSet();
  const queuedEls = new Set();
  let activeCount = 0;

  const runFallback = (el, img, oid, media, dekHex) => {
    const stillValid = () => img.isConnected && (el.dataset.thumbOid || el.dataset.oid) === oid;
    if (media.media_kind === 'IMAGE' && onFallbackImage) {
      Promise.resolve(onFallbackImage(img, media, dekHex))
        .then((ok) => {
          if (stillValid() && ok !== false) {
            el.classList.add('thumb-ready');
            el.classList.remove('thumb-unavailable');
          }
        })
        .catch(() => {
          if (stillValid()) el.classList.add('thumb-unavailable');
        });
    } else if (media.media_kind === 'VIDEO' && onFallbackVideo) {
      Promise.resolve(onFallbackVideo(img, media, dekHex, () => stillValid() && visibleSet.has(el)))
        .then((url) => {
          if (url && stillValid()) markThumbReady(el, img, url);
          else if (stillValid()) el.classList.add('thumb-unavailable');
        })
        .catch(() => {
          if (stillValid()) el.classList.add('thumb-unavailable');
        });
    } else {
      el.classList.add('thumb-unavailable');
    }
  };

  const pump = () => {
    while (activeCount < MAX_THUMB_CONCURRENCY && queue.length > 0) {
      const el = queue.pop();
      queuedEls.delete(el);
      if (!el.isConnected || !visibleSet.has(el)) continue;

      const oid = el.dataset.thumbOid || el.dataset.oid;
      if (!oid) continue;
      const resolved = resolveItem(oid);
      if (!resolved?.media || !resolved?.dekHex) continue;
      const { media, dekHex } = resolved;

      const img = el.tagName === 'IMG' ? el : el.querySelector('img[data-thumb-img], img');
      if (!img) continue;

      const cached = getCachedThumbUrl(media);
      if (cached) {
        markThumbReady(el, img, cached);
        continue;
      }

      const token = getAccessToken();
      if (!token) continue;

      activeCount += 1;
      loadDecryptedThumbUrl(token, media, dekHex)
        .then((url) => {
          if (url && img.isConnected && (el.dataset.thumbOid || el.dataset.oid) === oid) {
            markThumbReady(el, img, url);
          } else if (!url && img.isConnected && (el.dataset.thumbOid || el.dataset.oid) === oid) {
            runFallback(el, img, oid, media, dekHex);
          }
        })
        .finally(() => {
          activeCount -= 1;
          pump();
        });
    }
  };

  const io =
    typeof IntersectionObserver !== 'undefined'
      ? new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              const el = entry.target;
              if (entry.isIntersecting) {
                visibleSet.add(el);
                const oid = el.dataset.thumbOid || el.dataset.oid;
                const resolved = oid ? resolveItem(oid) : null;
                if (resolved?.media) {
                  const cached = getCachedThumbUrl(resolved.media);
                  if (cached) {
                    const img = el.tagName === 'IMG' ? el : el.querySelector('img[data-thumb-img], img');
                    if (img) markThumbReady(el, img, cached);
                    continue;
                  }
                }
                if (!queuedEls.has(el)) {
                  queuedEls.add(el);
                  queue.push(el);
                }
              } else {
                visibleSet.delete(el);
              }
            }
            pump();
          },
          { rootMargin: '280px 0px', threshold: 0.01 }
        )
      : null;

  return {
    observe(container) {
      if (!container) return;
      const nodes = container.querySelectorAll('[data-thumb-oid], .media-card[data-oid]');
      nodes.forEach((el) => {
        const oid = el.dataset.thumbOid || el.dataset.oid;
        const resolved = oid ? resolveItem(oid) : null;
        if (resolved?.media) {
          const cached = getCachedThumbUrl(resolved.media);
          const img = el.tagName === 'IMG' ? el : el.querySelector('img[data-thumb-img], img');
          if (cached && img) {
            markThumbReady(el, img, cached);
            return;
          }
        }
        if (io) {
          if (!el.classList.contains('thumb-ready')) {
            io.unobserve(el);
            el.classList.remove('thumb-unavailable');
          }
          io.observe(el);
        } else {
          visibleSet.add(el);
          queue.push(el);
        }
      });
      if (!io) pump();
    },
    disconnect() {
      io?.disconnect();
      queue.length = 0;
      queuedEls.clear();
    },
    observeElement(el) {
      if (!el) return;
      if (io) io.observe(el);
      else {
        visibleSet.add(el);
        queue.push(el);
        pump();
      }
    },
    unobserveElement(el) {
      if (!el) return;
      visibleSet.delete(el);
      queuedEls.delete(el);
      io?.unobserve(el);
    },
  };
}

/**
 * Tải xuống & giải mã bản gốc từ Google Drive (hỗ trợ 2x Mirror failover & ưu tiên tài khoản đang đăng nhập).
 */
export async function downloadDecryptedFileWeb(accessToken, media, chunks, dekHex, onProgress = null, userEmail = '') {
  const dekBytes = hexToBytes(dekHex);
  const chunkSize = Number(media.chunk_size || 52428800);
  const totalSize = Number(media.original_size || 0);
  const totalChunks = Math.max(1, Math.ceil(totalSize / chunkSize));
  const email = String(userEmail || '').trim().toLowerCase();
  const plainParts = [];
  let downloaded = 0;

  for (let c = 0; c < totalChunks; c++) {
    const replicas = chunks
      .filter((x) => Number(x.chunk_index) === c && x.drive_file_id)
      .sort((a, b) => {
        if (email) {
          const aMatch = String(a.account_email || '').trim().toLowerCase() === email ? 0 : 1;
          const bMatch = String(b.account_email || '').trim().toLowerCase() === email ? 0 : 1;
          if (aMatch !== bMatch) return aMatch - bMatch;
        }
        return Number(a.replica_slot || 0) - Number(b.replica_slot || 0);
      });
    if (!replicas.length) throw new Error(`Thiếu mảnh dữ liệu #${c}`);

    let cipherBytes = null;
    let lastErr = null;
    for (const rep of replicas) {
      try {
        const res = await fetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(rep.drive_file_id)}?alt=media&supportsAllDrives=true`,
          { headers: { Authorization: `Bearer ${accessToken}` } }
        );
        if (res.ok) {
          cipherBytes = new Uint8Array(await res.arrayBuffer());
          break;
        }
        lastErr = new Error(`DRIVE_DOWNLOAD_${res.status}`);
      } catch (err) {
        lastErr = err;
      }
    }
    if (!cipherBytes) throw lastErr || new Error(`Không tải được mảnh #${c}`);

    const plain = await decryptAesCtrRange(dekBytes, media.iv_hex, c * chunkSize, cipherBytes);
    plainParts.push(plain);
    downloaded += plain.length;
    onProgress?.(Math.min(100, Math.round((downloaded / Math.max(1, totalSize)) * 100)));
  }

  const blob = new Blob(plainParts, { type: media.mime_type || 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = media.displayName || media.display_name || 'media-file';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
