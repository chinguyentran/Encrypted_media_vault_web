/**
 * @fileoverview Service Worker giả lập HTTP 206 Range Streaming giải mã AES-256-CTR trực tiếp từ Google Drive.
 * 0 byte video/ảnh đi qua Vercel; khóa DEK chỉ nằm trên RAM Service Worker và bị xóa sạch khi nhận WIPE_KEYS.
 */

const MOD_128 = 1n << 128n;
const MAX_OPEN_WINDOW_BYTES = 4 * 1024 * 1024;
const streamRegistry = new Map();
let currentAccessToken = '';

function hexToBytes(hex) {
  const clean = String(hex || '');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function deriveCounterIV(baseIvHex, alignedOffsetBig) {
  const baseCounter = BigInt('0x' + baseIvHex);
  const target = (baseCounter + alignedOffsetBig / 16n) % MOD_128;
  return hexToBytes(target.toString(16).padStart(32, '0'));
}

async function fetchAndDecryptRange(entry, globalStart, globalEnd) {
  const { media, chunks, dekHex } = entry;
  const chunkSize = Number(media.chunk_size || 52428800);
  const dekBytes = hexToBytes(dekHex);
  const key = await crypto.subtle.importKey('raw', dekBytes, { name: 'AES-CTR' }, false, ['decrypt']);
  const firstChunk = Math.floor(globalStart / chunkSize);
  const lastChunk = Math.floor(globalEnd / chunkSize);

  const parts = [];
  for (let c = firstChunk; c <= lastChunk; c++) {
    const chunkInfo = chunks.find((x) => Number(x.chunk_index) === c);
    if (!chunkInfo?.drive_file_id) throw new Error(`MISSING_CHUNK_${c}`);
    const origin = c * chunkSize;
    const chunkLen = Math.min(chunkSize, Number(media.original_size) - origin);
    const reqStartInChunk = Math.max(globalStart, origin) - origin;
    const reqEndInChunk = Math.min(globalEnd, origin + chunkLen - 1) - origin;

    const absStart = BigInt(origin + reqStartInChunk);
    const skip = Number(absStart % 16n);
    const alignedChunkStart = reqStartInChunk - skip;
    const alignedAbsStart = absStart - BigInt(skip);

    const driveRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(chunkInfo.drive_file_id)}?alt=media`,
      {
        headers: {
          Authorization: `Bearer ${currentAccessToken}`,
          Range: `bytes=${alignedChunkStart}-${reqEndInChunk}`,
        },
      }
    );
    if (!driveRes.ok && driveRes.status !== 206) {
      throw new Error(`DRIVE_FETCH_${driveRes.status}`);
    }
    const cipherBuf = await driveRes.arrayBuffer();
    const iv = deriveCounterIV(media.iv_hex, alignedAbsStart);
    const plainBuf = await crypto.subtle.decrypt(
      { name: 'AES-CTR', counter: iv, length: 128 },
      key,
      cipherBuf
    );
    const plain = new Uint8Array(plainBuf);
    parts.push(skip > 0 ? plain.slice(skip) : plain);
  }

  if (parts.length === 1) return parts[0];
  const totalLen = parts.reduce((s, p) => s + p.length, 0);
  const merged = new Uint8Array(totalLen);
  let pos = 0;
  for (const p of parts) {
    merged.set(p, pos);
    pos += p.length;
  }
  return merged;
}

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (ev) => ev.waitUntil(self.clients.claim()));

self.addEventListener('message', (ev) => {
  const msg = ev.data || {};
  if (msg.type === 'SET_TOKEN') {
    currentAccessToken = String(msg.accessToken || '');
  } else if (msg.type === 'REGISTER_STREAM' && msg.objectId) {
    streamRegistry.set(msg.objectId, {
      media: msg.media,
      chunks: msg.chunks || [],
      dekHex: msg.dekHex,
    });
  } else if (msg.type === 'WIPE_KEYS') {
    currentAccessToken = '';
    streamRegistry.clear();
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
  const mimeType = entry.media.mime_type || (isImage ? 'image/jpeg' : 'video/mp4');
  const rangeHdr = req.headers.get('Range');

  try {
    if (isImage && !rangeHdr) {
      const bytes = await fetchAndDecryptRange(entry, 0, totalSize - 1);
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
    const bytes = await fetchAndDecryptRange(entry, start, end);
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
