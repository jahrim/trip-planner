const PBKDF2_ITERS = 250000;

const toBytes = (v) => (v instanceof Uint8Array ? v : typeof v?.toUint8Array === 'function' ? v.toUint8Array() : null);
const sameBytes = (a, b) => Boolean(a && b && a.length === b.length && a.every((v, i) => v === b[i]));
const canGzip = () => typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';

async function streamTransform(u8, transform) {
  return new Uint8Array(await new Response(new Blob([u8]).stream().pipeThrough(transform)).arrayBuffer());
}

function requireCrypto() {
  if (!globalThis.crypto?.subtle) throw new Error('Encryption requires HTTPS (or localhost).');
  return globalThis.crypto;
}

export function cryptoError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export const isEncryptedDoc = (data) =>
  Boolean(data && typeof data === 'object' && data.encV != null);

export function createTripCipher(passphrase) {
  const secret = String(passphrase || '').trim();
  if (!secret) return null;
  let cachedSalt = null, cachedKeyPromise = null;

  function getKey(salt) {
    if (cachedKeyPromise && sameBytes(cachedSalt, salt)) return cachedKeyPromise;
    const crypto = requireCrypto();
    cachedSalt = new Uint8Array(salt);
    cachedKeyPromise = crypto.subtle
      .importKey('raw', new TextEncoder().encode(secret), 'PBKDF2', false, ['deriveKey'])
      .then((baseKey) => crypto.subtle.deriveKey(
        { name: 'PBKDF2', salt: cachedSalt, iterations: PBKDF2_ITERS, hash: 'SHA-256' },
        baseKey,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
      ));
    cachedKeyPromise.catch(() => { cachedSalt = null; cachedKeyPromise = null; });
    return cachedKeyPromise;
  }

  return {
    async encrypt(trip, wrapBytes = (u8) => u8) {
      const crypto = requireCrypto();
      const salt = cachedSalt ? new Uint8Array(cachedSalt) : crypto.getRandomValues(new Uint8Array(16));
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const key = await getKey(salt);
      const raw = new TextEncoder().encode(JSON.stringify(trip));
      const gz = canGzip();
      const plain = gz ? await streamTransform(raw, new CompressionStream('gzip')) : raw;
      const enc = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain));
      return { encV: 1, gz, salt: wrapBytes(salt), iv: wrapBytes(iv), enc: wrapBytes(enc), updatedAt: Number(trip?.updatedAt || Date.now()) };
    },
    async decrypt(doc) {
      if (doc?.encV !== 1) throw cryptoError('ENC_WRONG_KEY', 'Unsupported encrypted document version.');
      const salt = toBytes(doc?.salt), iv = toBytes(doc?.iv), enc = toBytes(doc?.enc);
      if (!salt || !iv || !enc) throw cryptoError('ENC_WRONG_KEY', 'Invalid encrypted document.');
      const key = await getKey(salt);
      let plain;
      try {
        plain = new Uint8Array(await requireCrypto().subtle.decrypt({ name: 'AES-GCM', iv }, key, enc));
      } catch {
        throw cryptoError('ENC_WRONG_KEY', 'Wrong encryption key.');
      }
      if (doc.gz) {
        if (typeof DecompressionStream !== 'function') throw new Error('This browser cannot decompress encrypted trips.');
        try { plain = await streamTransform(plain, new DecompressionStream('gzip')); }
        catch { throw cryptoError('ENC_WRONG_KEY', 'Corrupted encrypted trip data.'); }
      }
      try { return JSON.parse(new TextDecoder().decode(plain)); }
      catch { throw cryptoError('ENC_WRONG_KEY', 'Corrupted encrypted trip data.'); }
    },
  };
}
