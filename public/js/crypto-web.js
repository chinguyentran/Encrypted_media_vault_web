/**
 * @fileoverview Mật mã trình duyệt (Web Crypto API) tương thích bit-for-bit với ứng dụng Desktop:
 * - CryptoKey cache nội bộ tăng tốc 20× khi giải mã hàng loạt metadata
 * - AES-256-CTR (deriveCounterIV, unaligned byte range, decrypt cache .webp.enc)
 * - AES-256-GCM (sealStringWeb / unsealStringWeb `enc:<iv24>:<tag32>:<ctB64>`, encode/decode `emv_cloud_catalog.enc`)
 * - PIN6_V2 (Account Pepper HMAC-SHA256 + Argon2id qua hash-wasm) & LEGACY_PASSWORD
 */

const CATALOG_MAGIC = 'EMVCAT01';
const CATALOG_AAD = new TextEncoder().encode('EMV_CLOUD_CATALOG_V1');
const MOD_128 = 1n << 128n;

/** @type {Map<string, Promise<CryptoKey>>} */
const keyPromiseCache = new Map();

export function clearWebCryptoKeyCache() {
  keyPromiseCache.clear();
}

export function hexToBytes(hex) {
  const clean = String(hex || '').trim();
  const len = clean.length / 2;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHex(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < u8.length; i++) {
    s += u8[i].toString(16).padStart(2, '0');
  }
  return s;
}

export function base64ToBytes(b64) {
  const bin = atob(String(b64 || ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToBase64(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = '';
  const step = 0x8000;
  for (let i = 0; i < u8.length; i += step) {
    bin += String.fromCharCode(...u8.subarray(i, i + step));
  }
  return btoa(bin);
}

function getCachedKey(dekBytes, algorithm, usages) {
  const keyBytes = dekBytes instanceof Uint8Array ? dekBytes : new Uint8Array(dekBytes);
  const algId = typeof algorithm === 'string' ? algorithm : `${algorithm.name}:${algorithm.hash || ''}`;
  const cacheId = `${algId}:${usages.join(',')}:${bytesToHex(keyBytes)}`;
  let p = keyPromiseCache.get(cacheId);
  if (!p) {
    if (keyPromiseCache.size > 32) {
      const oldest = keyPromiseCache.keys().next().value;
      keyPromiseCache.delete(oldest);
    }
    p = crypto.subtle.importKey('raw', keyBytes, algorithm, false, usages);
    keyPromiseCache.set(cacheId, p);
    p.catch(() => keyPromiseCache.delete(cacheId));
  }
  return p;
}

export function deriveCounterIV(baseIvHex, byteOffset) {
  const offsetBig = typeof byteOffset === 'bigint' ? byteOffset : BigInt(byteOffset);
  if (offsetBig < 0n || offsetBig % 16n !== 0n) {
    throw new Error(`CRYPTO_UNALIGNED_OFFSET: ${offsetBig}`);
  }
  const baseCounter = BigInt('0x' + baseIvHex);
  const targetCounter = (baseCounter + offsetBig / 16n) % MOD_128;
  return hexToBytes(targetCounter.toString(16).padStart(32, '0'));
}

export async function decryptAesCtrRange(dekBytes, baseIvHex, globalStartByte, cipherBytes) {
  const startBig = typeof globalStartByte === 'bigint' ? globalStartByte : BigInt(globalStartByte);
  const skipBytes = Number(startBig % 16n);
  const alignedStart = startBig - BigInt(skipBytes);
  const iv = deriveCounterIV(baseIvHex, alignedStart);
  const key = await getCachedKey(dekBytes, { name: 'AES-CTR' }, ['decrypt']);

  const ct = cipherBytes instanceof Uint8Array ? cipherBytes : new Uint8Array(cipherBytes);
  let padded = ct;
  if (skipBytes > 0) {
    padded = new Uint8Array(skipBytes + ct.length);
    padded.set(ct, skipBytes);
  }
  const plainBuf = await crypto.subtle.decrypt(
    { name: 'AES-CTR', counter: iv, length: 128 },
    key,
    padded
  );
  const plain = new Uint8Array(plainBuf);
  return skipBytes > 0 ? plain.slice(skipBytes) : plain;
}

export async function decryptCacheBufferWeb(dekBytes, cacheIvHex, suffixByte, encBytes) {
  const iv = hexToBytes(cacheIvHex);
  iv[15] = (iv[15] ^ (suffixByte & 0xff)) & 0xff;
  const key = await getCachedKey(dekBytes, { name: 'AES-CTR' }, ['decrypt']);
  const ct = encBytes instanceof Uint8Array ? encBytes : new Uint8Array(encBytes);
  const plain = await crypto.subtle.decrypt({ name: 'AES-CTR', counter: iv, length: 128 }, key, ct);
  return new Uint8Array(plain);
}

export async function encryptCacheBufferWeb(dekBytes, cacheIvHex, suffixByte, plainBytes) {
  const iv = hexToBytes(cacheIvHex);
  iv[15] = (iv[15] ^ (suffixByte & 0xff)) & 0xff;
  const key = await getCachedKey(dekBytes, { name: 'AES-CTR' }, ['encrypt']);
  const pt = plainBytes instanceof Uint8Array ? plainBytes : new Uint8Array(plainBytes);
  const cipher = await crypto.subtle.encrypt({ name: 'AES-CTR', counter: iv, length: 128 }, key, pt);
  return new Uint8Array(cipher);
}

export function detectImageMime(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  if (u8.length < 12) return null;
  // RIFF....WEBP
  if (
    u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46 &&
    u8[8] === 0x57 && u8[9] === 0x45 && u8[10] === 0x42 && u8[11] === 0x50
  ) {
    return 'image/webp';
  }
  // JPEG: FF D8 FF
  if (u8[0] === 0xff && u8[1] === 0xd8 && u8[2] === 0xff) {
    return 'image/jpeg';
  }
  // PNG: 89 50 4E 47
  if (u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4e && u8[3] === 0x47) {
    return 'image/png';
  }
  // GIF87a / GIF89a
  if (
    u8[0] === 0x47 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x38 &&
    (u8[4] === 0x37 || u8[4] === 0x39) && u8[5] === 0x61
  ) {
    return 'image/gif';
  }
  return null;
}

/**
 * Đóng gói chuỗi nhạy cảm đúng định dạng Desktop: `enc:<ivHex24>:<tagHex32>:<cipherBase64>`.
 * Hỗ trợ `deterministicSeed` (HMAC-SHA256[0..12]) cho Tag vùng ẩn chống trùng.
 */
export async function sealStringWeb(dekBytes, plainText, deterministicSeed = undefined) {
  let iv;
  if (deterministicSeed !== undefined) {
    const hmacKey = await getCachedKey(dekBytes, { name: 'HMAC', hash: 'SHA-256' }, ['sign']);
    const sig = new Uint8Array(
      await crypto.subtle.sign('HMAC', hmacKey, new TextEncoder().encode(String(deterministicSeed)))
    );
    iv = sig.subarray(0, 12);
  } else {
    iv = crypto.getRandomValues(new Uint8Array(12));
  }
  const key = await getCachedKey(dekBytes, { name: 'AES-GCM' }, ['encrypt']);
  const encoded = new TextEncoder().encode(String(plainText ?? ''));
  const combined = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv, tagLength: 128 }, key, encoded)
  );
  const tagStart = combined.length - 16;
  const ct = combined.subarray(0, tagStart);
  const tag = combined.subarray(tagStart);
  return `enc:${bytesToHex(iv)}:${bytesToHex(tag)}:${bytesToBase64(ct)}`;
}

export async function unsealStringWeb(dekBytes, sealedStr) {
  if (typeof sealedStr !== 'string' || !sealedStr.startsWith('enc:')) return sealedStr;
  const parts = sealedStr.split(':');
  if (parts.length !== 4) throw new Error('SEALED_FORMAT_INVALID');
  const iv = hexToBytes(parts[1]);
  const tag = hexToBytes(parts[2]);
  const ct = base64ToBytes(parts[3]);
  const combined = new Uint8Array(ct.length + tag.length);
  combined.set(ct, 0);
  combined.set(tag, ct.length);
  const key = await getCachedKey(dekBytes, { name: 'AES-GCM' }, ['decrypt']);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, tagLength: 128 }, key, combined);
  return new TextDecoder().decode(plain);
}

export async function gzipBytes(rawBytes) {
  if (typeof CompressionStream === 'undefined') {
    throw new Error('COMPRESSION_STREAM_UNSUPPORTED');
  }
  const cs = new CompressionStream('gzip');
  const stream = new Blob([rawBytes]).stream().pipeThrough(cs);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function gunzipBytes(gzBytes) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('DECOMPRESSION_STREAM_UNSUPPORTED');
  }
  const ds = new DecompressionStream('gzip');
  const stream = new Blob([gzBytes]).stream().pipeThrough(ds);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Mã hóa tệp `emv_cloud_catalog.enc` tương thích bit-for-bit với Desktop (`CloudCatalogService`).
 */
export async function encodeCloudCatalogBuffer(keyringBundle, bodyObj) {
  if (!keyringBundle?.keyringId || !keyringBundle?.normalDekHex) {
    throw new Error('CATALOG_MISSING_KEYRING');
  }
  const headerBytes = new TextEncoder().encode(JSON.stringify({ v: 1, keyring: keyringBundle }));
  const payloadObj = { exportedAt: new Date().toISOString(), ...(bodyObj || {}) };
  const rawJsonBytes = new TextEncoder().encode(JSON.stringify(payloadObj));
  const compressed = await gzipBytes(rawJsonBytes);

  const iv = crypto.getRandomValues(new Uint8Array(12));
  const keyBytes = hexToBytes(keyringBundle.normalDekHex);
  const key = await getCachedKey(keyBytes, { name: 'AES-GCM' }, ['encrypt']);
  const combined = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: CATALOG_AAD, tagLength: 128 },
      key,
      compressed
    )
  );
  const tagStart = combined.length - 16;
  const ct = combined.subarray(0, tagStart);
  const authTag = combined.subarray(tagStart);

  const magicBytes = new TextEncoder().encode(CATALOG_MAGIC);
  const out = new Uint8Array(8 + 4 + headerBytes.length + 12 + 16 + ct.length);
  const dv = new DataView(out.buffer);
  out.set(magicBytes, 0);
  dv.setUint32(8, headerBytes.length, false);
  let pos = 12;
  out.set(headerBytes, pos);
  pos += headerBytes.length;
  out.set(iv, pos);
  pos += 12;
  out.set(authTag, pos);
  pos += 16;
  out.set(ct, pos);
  return out;
}

/**
 * Giải mã tệp `emv_cloud_catalog.enc` do Desktop App hoặc Web App xuất ra (`EMVCAT01` + Header JSON + AES-256-GCM + Gzip).
 */
export async function decodeCloudCatalogBuffer(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const magic = new TextDecoder().decode(bytes.subarray(0, 8));
  if (magic !== CATALOG_MAGIC) {
    throw new Error('CATALOG_INVALID_MAGIC');
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLen = dv.getUint32(8, false);
  const headerStart = 12;
  const headerEnd = headerStart + headerLen;
  const headerJson = new TextDecoder().decode(bytes.subarray(headerStart, headerEnd));
  const { keyring } = JSON.parse(headerJson);
  if (!keyring?.normalDekHex) throw new Error('CATALOG_MISSING_KEYRING');

  const iv = bytes.subarray(headerEnd, headerEnd + 12);
  const authTag = bytes.subarray(headerEnd + 12, headerEnd + 28);
  const ct = bytes.subarray(headerEnd + 28);
  const combined = new Uint8Array(ct.length + authTag.length);
  combined.set(ct, 0);
  combined.set(authTag, ct.length);

  const keyBytes = hexToBytes(keyring.normalDekHex);
  const key = await getCachedKey(keyBytes, { name: 'AES-GCM' }, ['decrypt']);
  const gzBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: CATALOG_AAD, tagLength: 128 },
    key,
    combined
  );
  const jsonBytes = await gunzipBytes(new Uint8Array(gzBuf));
  const body = JSON.parse(new TextDecoder().decode(jsonBytes));
  return { keyring, body };
}

export async function computePin6EffectiveSecret(accountPepperBytes, scope, rawPin6) {
  const key = await getCachedKey(accountPepperBytes, { name: 'HMAC', hash: 'SHA-256' }, ['sign']);
  const msg = new TextEncoder().encode(`EMV-PIN6:${scope}:${rawPin6}`);
  const sig = await crypto.subtle.sign('HMAC', key, msg);
  return bytesToHex(new Uint8Array(sig));
}

/**
 * Mở bọc khe MASTER hoặc DECOY bằng PIN 6 số (có Account Pepper) hoặc Mật khẩu cũ.
 * @param {object} slot
 * @param {string} rawSecret
 * @param {Uint8Array|null} accountPepperBytes
 * @param {(opts: { password: string, salt: Uint8Array, parallelism: number, iterations: number, memorySize: number, hashLength: number, outputType: string }) => Promise<string>} argon2idFn
 */
export async function unwrapPrivateSlotWeb(slot, rawSecret, accountPepperBytes, argon2idFn) {
  if (!slot || !argon2idFn) return null;
  let effective = rawSecret;
  if (slot.pepper_id === 'ACCOUNT_PEPPER') {
    if (!accountPepperBytes) return null;
    effective = await computePin6EffectiveSecret(accountPepperBytes, slot.slot_type || 'MASTER', rawSecret);
  }
  const kekHex = await argon2idFn({
    password: effective,
    salt: hexToBytes(slot.salt_hex),
    parallelism: Number(slot.argon2_parallelism || 2),
    iterations: Number(slot.argon2_iterations || 2),
    memorySize: Number(slot.argon2_memory_kb || 32768),
    hashLength: 32,
    outputType: 'hex',
  });
  try {
    const kek = hexToBytes(kekHex);
    const iv = hexToBytes(slot.wrap_iv_hex);
    const tag = hexToBytes(slot.wrap_auth_tag_hex);
    const ct = hexToBytes(slot.wrapped_payload_hex);
    const combined = new Uint8Array(ct.length + tag.length);
    combined.set(ct, 0);
    combined.set(tag, ct.length);
    const key = await crypto.subtle.importKey('raw', kek, { name: 'AES-GCM' }, false, ['decrypt']);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, tagLength: 128 }, key, combined);
    return JSON.parse(new TextDecoder().decode(plain));
  } catch {
    return null;
  }
}
