/**
 * @fileoverview Service Worker giả lập HTTP 206 Range Streaming giải mã AES-256-CTR trực tiếp từ Google Drive:
 * - CryptoKey cache trên RAM (giảm chi phí importKey mỗi Range request)
 * - Aligned 2 MB Block RAM LRU Cache (tối đa 16 block = 32 MB) + Singleflight coalescing
 * - Tự động Failover 2x Mirror (replica_slot 0 -> 1)
 * - Hỗ trợ HEAD & xóa sạch khóa/cache vùng ẩn ngay khi nhận WIPE_HIDDEN_KEYS / WIPE_KEYS
 */

const MOD_128 = 1n << 128n;
const BLOCK_SIZE = 2 * 1024 * 1024; // 2 MB aligned block
const MAX_CACHE_BLOCKS = 16; // tối đa 32 MB RAM
const MAX_OPEN_WINDOW_BYTES = 4 * 1024 * 1024;

const streamRegistry = new Map();
const cryptoKeyCache = new Map();
const blockCache = new Map(); // key -> { bytes: Uint8Array, isHidden: boolean }
const inflightBlocks = new Map(); // key -> Promise<Uint8Array>
let currentAccessToken = '';
let currentUserEmail = '';

function hexToBytes(hex) {
  const clean = String(hex || '');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function getCtrKey(dekHex) {
  let p = cryptoKeyCache.get(dekHex);
  if (!p) {
    p = crypto.subtle.importKey('raw', hexToBytes(dekHex), { name: 'AES-CTR' }, false, ['decrypt']);
    cryptoKeyCache.set(dekHex, p);
    p.catch(() => cryptoKeyCache.delete(dekHex));
  }
  return p;
}

function deriveCounterIV(baseIvHex, alignedOffsetBig) {
  const baseCounter = BigInt('0x' + baseIvHex);
  const target = (baseCounter + alignedOffsetBig / 16n) % MOD_128;
  return hexToBytes(target.toString(16).padStart(32, '0'));
}

function getBlockFromLru(cacheKey) {
  const hit = blockCache.get(cacheKey);
  if (!hit) return null;
  blockCache.delete(cacheKey);
  blockCache.set(cacheKey, hit);
  return hit.bytes;
}

function putBlockToLru(cacheKey, bytes, isHidden) {
  if (blockCache.has(cacheKey)) blockCache.delete(cacheKey);
  while (blockCache.size >= MAX_CACHE_BLOCKS) {
    const oldest = blockCache.keys().next().value;
    blockCache.delete(oldest);
  }
  blockCache.set(cacheKey, { bytes, isHidden });
}

function getSortedReplicas(chunks, chunkIndex) {
  const email = currentUserEmail;
  return chunks
    .filter((x) => Number(x.chunk_index) === chunkIndex && x.drive_file_id)
    .sort((a, b) => {
      if (email) {
        const aMatch = String(a.account_email || '').trim().toLowerCase() === email ? 0 : 1;
        const bMatch = String(b.account_email || '').trim().toLowerCase() === email ? 0 : 1;
        if (aMatch !== bMatch) return aMatch - bMatch;
      }
      return Number(a.replica_slot || 0) - Number(b.replica_slot || 0);
    });
}

async function fetchCipherWithMirrorFailover(replicas, startInChunk, endInChunk) {
  let lastErr = null;
  for (const rep of replicas) {
    try {
      const driveRes = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(rep.drive_file_id)}?alt=media&supportsAllDrives=true`,
        {
          headers: {
            Authorization: `Bearer ${currentAccessToken}`,
            Range: `bytes=${startInChunk}-${endInChunk}`,
          },
        }
      );
      if (driveRes.ok || driveRes.status === 206) {
        return new Uint8Array(await driveRes.arrayBuffer());
      }
      lastErr = new Error(`DRIVE_FETCH_${driveRes.status}`);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('MISSING_CHUNK_REPLICA');
}

async function fetchDecryptedBlock(entry, chunkIdx, blockIdx) {
  const { media, chunks, dekHex, isHidden } = entry;
  const cacheKey = `${media.object_id}:${chunkIdx}:${blockIdx}`;
  const cached = getBlockFromLru(cacheKey);
  if (cached) return cached;

  const existing = inflightBlocks.get(cacheKey);
  if (existing) return existing;

  const p = (async () => {
    const chunkSize = Number(media.chunk_size || 52428800);
    const totalSize = Number(media.original_size || 0);
    const origin = chunkIdx * chunkSize;
    const chunkLen = Math.min(chunkSize, totalSize - origin);
    const bStartInChunk = blockIdx * BLOCK_SIZE;
    const bEndInChunk = Math.min(chunkLen - 1, bStartInChunk + BLOCK_SIZE - 1);

    const replicas = getSortedReplicas(chunks, chunkIdx);
    if (!replicas.length) throw new Error(`MISSING_CHUNK_${chunkIdx}`);

    const cipherBytes = await fetchCipherWithMirrorFailover(replicas, bStartInChunk, bEndInChunk);
    const key = await getCtrKey(dekHex);
    const alignedAbsStart = BigInt(origin + bStartInChunk);
    const iv = deriveCounterIV(media.iv_hex, alignedAbsStart);
    const plainBuf = await crypto.subtle.decrypt(
      { name: 'AES-CTR', counter: iv, length: 128 },
      key,
      cipherBytes
    );
    const plain = new Uint8Array(plainBuf);
    putBlockToLru(cacheKey, plain, Boolean(isHidden));
    return plain;
  })();

  inflightBlocks.set(cacheKey, p);
  p.finally(() => inflightBlocks.delete(cacheKey));
  return p;
}

async function readDecryptedRange(entry, globalStart, globalEnd) {
  const { media } = entry;
  const chunkSize = Number(media.chunk_size || 52428800);
  const firstChunk = Math.floor(globalStart / chunkSize);
  const lastChunk = Math.floor(globalEnd / chunkSize);

  const slices = [];
  for (let c = firstChunk; c <= lastChunk; c++) {
    const origin = c * chunkSize;
    const chunkLen = Math.min(chunkSize, Number(media.original_size) - origin);
    const reqStart = Math.max(globalStart, origin) - origin;
    const reqEnd = Math.min(globalEnd, origin + chunkLen - 1) - origin;

    const firstBlock = Math.floor(reqStart / BLOCK_SIZE);
    const lastBlock = Math.floor(reqEnd / BLOCK_SIZE);

    for (let b = firstBlock; b <= lastBlock; b++) {
      const blockPlain = await fetchDecryptedBlock(entry, c, b);
      const bOrigin = b * BLOCK_SIZE;
      const sliceFrom = Math.max(0, reqStart - bOrigin);
      const sliceTo = Math.min(blockPlain.length, reqEnd - bOrigin + 1);
      slices.push(blockPlain.subarray(sliceFrom, sliceTo));
    }
  }

  if (slices.length === 1) return slices[0];
  const totalLen = slices.reduce((s, p) => s + p.length, 0);
  const merged = new Uint8Array(totalLen);
  let pos = 0;
  for (const s of slices) {
    merged.set(s, pos);
    pos += s.length;
  }
  return merged;
}

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (ev) => ev.waitUntil(self.clients.claim()));

self.addEventListener('message', (ev) => {
  const msg = ev.data || {};
  if (msg.type === 'SET_TOKEN') {
    currentAccessToken = String(msg.accessToken || '');
  } else if (msg.type === 'SET_USER_EMAIL') {
    currentUserEmail = String(msg.email || '').trim().toLowerCase();
  } else if (msg.type === 'REGISTER_STREAM' && msg.objectId) {
    streamRegistry.set(msg.objectId, {
      media: msg.media,
      chunks: msg.chunks || [],
      dekHex: msg.dekHex,
      isHidden: Boolean(msg.isHidden),
    });
  } else if (msg.type === 'WIPE_HIDDEN_KEYS') {
    for (const [oid, entry] of streamRegistry.entries()) {
      if (entry.isHidden) streamRegistry.delete(oid);
    }
    for (const [k, blk] of blockCache.entries()) {
      if (blk.isHidden) blockCache.delete(k);
    }
  } else if (msg.type === 'CLEAR_CACHE') {
    blockCache.clear();
  } else if (msg.type === 'WIPE_KEYS') {
    currentAccessToken = '';
    currentUserEmail = '';
    streamRegistry.clear();
    cryptoKeyCache.clear();
    blockCache.clear();
    inflightBlocks.clear();
  }
});

self.addEventListener('fetch', (ev) => {
  const url = new URL(ev.request.url);
  if (url.pathname.startsWith('/sw-stream/')) {
    const objectId = decodeURIComponent(url.pathname.slice('/sw-stream/'.length));
    ev.respondWith(handleMediaRequest(ev.request, objectId, false));
  } else if (url.pathname.startsWith('/sw-image/')) {
    const objectId = decodeURIComponent(url.pathname.slice('/sw-image/'.length));
    ev.respondWith(handleMediaRequest(ev.request, objectId, true));
  }
});

async function handleMediaRequest(req, objectId, isImage) {
  const entry = streamRegistry.get(objectId);
  if (!entry || !currentAccessToken) {
    return new Response('Stream not registered or token expired', { status: 403 });
  }
  const totalSize = Number(entry.media.original_size || 0);
  if (totalSize <= 0) {
    return new Response('Empty media file', { status: 404 });
  }
  const mimeType = entry.media.mime_type || (isImage ? 'image/jpeg' : 'video/mp4');

  if (req.method === 'HEAD') {
    return new Response(null, {
      status: 200,
      headers: {
        'Accept-Ranges': 'bytes',
        'Content-Length': String(totalSize),
        'Content-Type': mimeType,
        'Cache-Control': 'no-store',
      },
    });
  }

  const rangeHdr = req.headers.get('Range');

  try {
    if (isImage && !rangeHdr) {
      const bytes = await readDecryptedRange(entry, 0, totalSize - 1);
      return new Response(bytes, {
        status: 200,
        headers: {
          'Content-Type': mimeType,
          'Content-Length': String(bytes.length),
          'Cache-Control': 'no-store',
        },
      });
    }

    let start = 0;
    let end = Math.min(MAX_OPEN_WINDOW_BYTES - 1, Math.max(0, totalSize - 1));
    if (rangeHdr) {
      const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHdr.trim());
      if (m) {
        if (!m[1] && m[2]) {
          start = Math.max(0, totalSize - Number(m[2]));
          end = totalSize - 1;
        } else {
          start = Number(m[1] || 0);
          const reqEnd = m[2] ? Number(m[2]) : start + MAX_OPEN_WINDOW_BYTES - 1;
          end = Math.min(reqEnd, start + MAX_OPEN_WINDOW_BYTES - 1, totalSize - 1);
        }
      }
    }
    if (start < 0 || start >= totalSize || end < start) {
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${totalSize}` } });
    }
    const bytes = await readDecryptedRange(entry, start, end);
    return new Response(bytes, {
      status: 206,
      headers: {
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${totalSize}`,
        'Content-Length': String(bytes.length),
        'Content-Type': mimeType,
        'Cache-Control': 'no-store',
      },
    });
  } catch (err) {
    return new Response(String(err?.message || err), { status: 502 });
  }
}
