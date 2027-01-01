/**
 * @fileoverview Client Google Drive REST API v3 trực tiếp trên trình duyệt (0 byte media đi qua Vercel).
 */

import { decodeCloudCatalogBuffer, decryptCacheBufferWeb, hexToBytes } from './crypto-web.js';

export async function findAndLoadCloudCatalog(accessToken) {
  const q = encodeURIComponent("name = 'emv_cloud_catalog.enc' and trashed = false");
  const searchRes = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=5&fields=files(id,name,modifiedTime,size)&orderBy=modifiedTime desc`,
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
  const dlRes = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}?alt=media`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!dlRes.ok) {
    throw new Error(`DRIVE_CATALOG_${dlRes.status}`);
  }
  const buf = await dlRes.arrayBuffer();
  const decoded = await decodeCloudCatalogBuffer(buf);
  return { fileMeta: file, ...decoded };
}

const thumbUrlCache = new Map();

export async function loadDecryptedThumbUrl(accessToken, media, dekHex) {
  if (!media?.thumb_drive_file_id || !dekHex || !media.cache_iv_hex) return null;
  if (thumbUrlCache.has(media.object_id)) return thumbUrlCache.get(media.object_id);
  try {
    const res = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(media.thumb_drive_file_id)}?alt=media`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (!res.ok) return null;
    const encBytes = new Uint8Array(await res.arrayBuffer());
    const plain = await decryptCacheBufferWeb(hexToBytes(dekHex), media.cache_iv_hex, 0x01, encBytes);
    const blob = new Blob([plain], { type: 'image/webp' });
    const url = URL.createObjectURL(blob);
    thumbUrlCache.set(media.object_id, url);
    return url;
  } catch {
    return null;
  }
}

export function revokeAllThumbUrls() {
  for (const u of thumbUrlCache.values()) {
    try { URL.revokeObjectURL(u); } catch {}
  }
  thumbUrlCache.clear();
}
