// Whisp crypto layer
//
// Flow:
//   1. Each side makes a fresh ECDH P-256 key pair (private key never leaves WebCrypto).
//   2. The host makes a 32-byte invite secret that only travels inside the invite link's
//      #fragment, so the server never sees it.
//   3. Public keys are swapped through the server. Both sides run ECDH, then HKDF with
//      salt = invite secret and info = both public keys, which gives an AES-GCM key and
//      an HMAC key.
//   4. Each side sends HMAC(confirmKey, its own public key). If the server swapped a key,
//      it can't produce a valid tag because it doesn't know the invite secret.
//   5. Messages are AES-GCM with a random IV and AAD = "whisp|<role>|<seq>" so a message
//      can't be replayed, reordered, or reflected back to its sender.

const PROTOCOL = 'whisp-v1';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

// ---------- encoding helpers ----------

export function bytesToBase64(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

export function base64ToBytes(b64) {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

export function bytesToBase64Url(bytes) {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlToBytes(b64url) {
  let b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  return base64ToBytes(b64);
}

function concatBytes(...parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

// Compare two byte arrays so both public keys go into HKDF in the same order on both sides
function compareBytes(a, b) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

// ---------- key generation ----------

export async function generateECDHKeyPair() {
  const KeyPair = await crypto.subtle.generateKey(
    {
      name: 'ECDH',
      namedCurve: 'P-256',
    },
    false,
    ['deriveBits'],
  );
  return KeyPair;
}

export async function exportPublicKey(publicKey) {
  const raw = await crypto.subtle.exportKey('raw', publicKey);
  return btoa(String.fromCharCode(...new Uint8Array(raw)));
}

export async function importPublicKey(b64) {
  const raw = base64ToBytes(b64);
  // Uncompressed P-256 point: 0x04 || X (32) || Y (32)
  if (raw.length !== 65 || raw[0] !== 0x04) {
    throw new Error('Invalid public key');
  }
  // importKey also checks the point is actually on the curve
  return crypto.subtle.importKey('raw', raw, { name: 'ECDH', namedCurve: 'P-256' }, true, []);
}

// 32 random bytes, base64url so it sits cleanly in a URL fragment
export function generateInviteSecret() {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

// ---------- session key derivation ----------

export async function deriveSessionKeys(privateKey, myPublicB64, peerPublicB64, inviteSecret) {
  const myRaw = base64ToBytes(myPublicB64);
  const peerRaw = base64ToBytes(peerPublicB64);
  if (compareBytes(myRaw, peerRaw) === 0) {
    throw new Error('Peer sent our own public key back');
  }
  const peerKey = await importPublicKey(peerPublicB64);

  const sharedBits = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: peerKey },
    privateKey,
    256,
  );

  const hkdfKey = await crypto.subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveBits']);

  const [first, second] = compareBytes(myRaw, peerRaw) < 0 ? [myRaw, peerRaw] : [peerRaw, myRaw];
  const info = concatBytes(encoder.encode(PROTOCOL), first, second);

  // 512 bits out: first half encrypts, second half is for key confirmation
  const okm = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: base64UrlToBytes(inviteSecret), info },
      hkdfKey,
      512,
    ),
  );

  const aesKey = await crypto.subtle.importKey(
    'raw',
    okm.slice(0, 32),
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt'],
  );

  const confirmKey = await crypto.subtle.importKey(
    'raw',
    okm.slice(32, 64),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );

  okm.fill(0);
  return { aesKey, confirmKey };
}

// ---------- key confirmation ----------

export async function makeConfirmTag(confirmKey, myPublicB64) {
  const data = concatBytes(encoder.encode(`${PROTOCOL}|confirm|`), base64ToBytes(myPublicB64));
  const tag = await crypto.subtle.sign('HMAC', confirmKey, data);
  return bytesToBase64(tag);
}

export async function verifyConfirmTag(confirmKey, peerPublicB64, tagB64) {
  const data = concatBytes(encoder.encode(`${PROTOCOL}|confirm|`), base64ToBytes(peerPublicB64));
  // verify() is constant-time
  return crypto.subtle.verify('HMAC', confirmKey, base64ToBytes(tagB64), data);
}

// Short code both people can read out loud to double-check (optional, extra layer)
export async function safetyCode(myPublicB64, peerPublicB64) {
  const a = base64ToBytes(myPublicB64);
  const b = base64ToBytes(peerPublicB64);
  const [first, second] = compareBytes(a, b) < 0 ? [a, b] : [b, a];
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', concatBytes(first, second)));
  const groups = [];
  for (let i = 0; i < 6; i++) {
    const n = ((hash[i * 2] << 8) | hash[i * 2 + 1]) % 100000;
    groups.push(String(n).padStart(5, '0'));
  }
  return groups.join(' ');
}

// ---------- messages ----------

function messageAAD(senderRole, seq) {
  return encoder.encode(`${PROTOCOL}|${senderRole}|${seq}`);
}

export async function encryptMessage(aesKey, plaintext, senderRole, seq) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: messageAAD(senderRole, seq) },
    aesKey,
    encoder.encode(plaintext),
  );
  return { iv: bytesToBase64(iv), ct: bytesToBase64(ciphertext), seq };
}

export async function decryptMessage(aesKey, envelope, senderRole) {
  const plaintext = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: base64ToBytes(envelope.iv),
      additionalData: messageAAD(senderRole, envelope.seq),
    },
    aesKey,
    base64ToBytes(envelope.ct),
  );
  return decoder.decode(plaintext);
}
