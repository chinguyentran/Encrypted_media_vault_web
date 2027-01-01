/**
 * @fileoverview Mật mã trình duyệt (Web Crypto API) tương thích bit-for-bit với ứng dụng Desktop:
 * - AES-256-CTR (deriveCounterIV, unaligned byte range, decrypt cache .webp.enc)
 * - AES-256-GCM (unsealString `enc:<iv24>:<tag32>:<ct>`, decode `emv_cloud_catalog.enc`)
 * - PIN6_V2 (Account Pepper HMAC-SHA256 + Argon2id qua hash-wasm) & LEGACY_PASSWORD
 */

const CATALOG_MAGIC = 'EMVCAT01';
const CATALOG_AAD = new TextEncoder().encode('EMV_CLOUD_CATALOG_V1');
const MOD_128 = 1n << 128n;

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
  const key = await crypto.subtle.importKey('raw', dekBytes, { name: 'AES-CTR' }, false, ['decrypt']);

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
  const key = await crypto.subtle.importKey('raw', dekBytes, { name: 'AES-CTR' }, false, ['decrypt']);
  const ct = encBytes instanceof Uint8Array ? encBytes : new Uint8Array(encBytes);
  const plain = await crypto.subtle.decrypt({ name: 'AES-CTR', counter: iv, length: 128 }, key, ct);
  return new Uint8Array(plain);
}

export function base64ToBytes(b64) {
  const bin = atob(String(b64 || ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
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
  const key = await crypto.subtle.importKey('raw', dekBytes, { name: 'AES-GCM' }, false, ['decrypt']);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, tagLength: 128 }, key, combined);
  return new TextDecoder().decode(plain);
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
 * Giải mã tệp `emv_cloud_catalog.enc` do Desktop App xuất ra (`EMVCAT01` + Header JSON + AES-256-GCM + Gzip).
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
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['decrypt']);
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
  const key = await crypto.subtle.importKey(
    'raw',
    accountPepperBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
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
