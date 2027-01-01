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
  encodeCloudCatalogBuffer,
  hexToBytes,
} from './crypto-web.js';

const IDB_NAME = 'emv_web_cache_v1';
const IDB_VERSION = 1;
const MAX_IDB_THUMBS = 450;
const MAX_THUMB_CONCURRENCY = 4;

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
    `https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=5&fields=files(id,name,modifiedTime,size,md5Checksum)&orderBy=modifiedTime desc`,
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
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}?alt=media`,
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
    `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=media&fields=id,modifiedTime,size,md5Checksum`,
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

// ==================== THUMBNAIL LOADER (VIEWPORT PRIORITY + ENCRYPTED IDB) ====================

/** @type {Map<string, { url: string, isHiddenScope: boolean }>} */
const thumbUrlCache = new Map();
/** @type {Map<string, Promise<string|null>>} */
const thumbInflight = new Map();
let thumbPutCounter = 0;

export async function loadDecryptedThumbUrl(accessToken, media, dekHex, { signal } = {}) {
  if (!media?.thumb_drive_file_id || !dekHex || !media.cache_iv_hex) return null;
  const cacheKey = `${media.object_id}:${media.key_scope || 'NORMAL'}`;
  const hit = thumbUrlCache.get(cacheKey);
  if (hit) return hit.url;

  const inflight = thumbInflight.get(cacheKey);
  if (inflight) return inflight;

  const p = (async () => {
    try {
      let encBytes = null;
      const idbRec = await idbGet('thumbs', media.thumb_drive_file_id);
      if (idbRec?.bytes instanceof Uint8Array && idbRec.bytes.length >= 4) {
        encBytes = idbRec.bytes;
      } else {
        const res = await fetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(media.thumb_drive_file_id)}?alt=media`,
          {
            headers: { Authorization: `Bearer ${accessToken}` },
            signal,
          }
        );
        if (!res.ok) return null;
        encBytes = new Uint8Array(await res.arrayBuffer());
        if (encBytes.length < 4) return null;
        idbPut('thumbs', { id: media.thumb_drive_file_id, bytes: encBytes, at: Date.now() }).then(() => {
          thumbPutCounter += 1;
          if (thumbPutCounter % 40 === 0) {
            openCacheDb().then((db) => db && pruneThumbIdb(db));
          }
        });
      }

      const plain = await decryptCacheBufferWeb(hexToBytes(dekHex), media.cache_iv_hex, 0x01, encBytes);
      const blob = new Blob([plain], { type: 'image/webp' });
      const url = URL.createObjectURL(blob);
      thumbUrlCache.set(cacheKey, {
        url,
        isHiddenScope: media.key_scope === 'HIDDEN',
      });
      return url;
    } catch {
      return null;
    } finally {
      thumbInflight.delete(cacheKey);
    }
  })();

  thumbInflight.set(cacheKey, p);
  return p;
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

/**
 * Tạo 1 IntersectionObserver duy nhất giới hạn tối đa 4 luồng tải ảnh bìa đồng thời (ưu tiên LIFO).
 */
export function createThumbObserver({ getAccessToken, resolveItem, onFallbackImage }) {
  const queue = []; // LIFO: thẻ vừa cuộn vào khung nhìn được tải trước
  const visibleSet = new WeakSet();
  const queuedEls = new Set();
  let activeCount = 0;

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

      if (!media.thumb_drive_file_id) {
        if (media.media_kind === 'IMAGE' && onFallbackImage) {
          onFallbackImage(img, media, dekHex);
        }
        continue;
      }

      const cached = getCachedThumbUrl(media);
      if (cached) {
        img.src = cached;
        img.classList.add('is-loaded');
        continue;
      }

      const token = getAccessToken();
      if (!token) continue;

      activeCount += 1;
      loadDecryptedThumbUrl(token, media, dekHex)
        .then((url) => {
          if (url && img.isConnected && (el.dataset.thumbOid || el.dataset.oid) === oid) {
            img.src = url;
            img.classList.add('is-loaded');
          } else if (!url && media.media_kind === 'IMAGE' && onFallbackImage && img.isConnected) {
            onFallbackImage(img, media, dekHex);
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
                    if (img) {
                      img.src = cached;
                      img.classList.add('is-loaded');
                    }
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
            img.src = cached;
            img.classList.add('is-loaded');
            return;
          }
        }
        if (io) {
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
 * Tải xuống & giải mã bản gốc từ Google Drive (hỗ trợ 2x Mirror failover).
 */
export async function downloadDecryptedFileWeb(accessToken, media, chunks, dekHex, onProgress = null) {
  const dekBytes = hexToBytes(dekHex);
  const chunkSize = Number(media.chunk_size || 52428800);
  const totalSize = Number(media.original_size || 0);
  const totalChunks = Math.max(1, Math.ceil(totalSize / chunkSize));
  const plainParts = [];
  let downloaded = 0;

  for (let c = 0; c < totalChunks; c++) {
    const replicas = chunks
      .filter((x) => Number(x.chunk_index) === c && x.drive_file_id)
      .sort((a, b) => Number(a.replica_slot || 0) - Number(b.replica_slot || 0));
    if (!replicas.length) throw new Error(`Thiếu mảnh dữ liệu #${c}`);

    let cipherBytes = null;
    let lastErr = null;
    for (const rep of replicas) {
      try {
        const res = await fetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(rep.drive_file_id)}?alt=media`,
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
