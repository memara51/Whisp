// Run with:  node tests/test_crypto.mjs   (Node 20+ has WebCrypto and btoa built in)

import {
  generateECDHKeyPair,
  exportPublicKey,
  importPublicKey,
  generateInviteSecret,
  deriveSessionKeys,
  makeConfirmTag,
  verifyConfirmTag,
  safetyCode,
  encryptMessage,
  decryptMessage,
} from '../frontend/crypto.js';

function pass(name) {
  console.log(`PASS: ${name}`);
}

async function expectThrows(fn, name) {
  try {
    await fn();
  } catch {
    pass(name);
    return;
  }
  throw new Error(`FAIL: ${name} - did not throw`);
}

async function makeParty() {
  const keyPair = await generateECDHKeyPair();
  return { keyPair, pub: await exportPublicKey(keyPair.publicKey) };
}

console.log('\n========== WHISP CRYPTO TESTS ==========\n');

const secret = generateInviteSecret();
if (secret.length !== 43) throw new Error('FAIL: invite secret length');
pass('Invite secret is 32 bytes base64url');

const alice = await makeParty();
const bob = await makeParty();
if (alice.keyPair.privateKey.extractable) throw new Error('FAIL: private key is extractable');
pass('Private key is non-extractable');

const aliceSession = await deriveSessionKeys(alice.keyPair.privateKey, alice.pub, bob.pub, secret);
const bobSession = await deriveSessionKeys(bob.keyPair.privateKey, bob.pub, alice.pub, secret);

// Key confirmation both ways
const aliceTag = await makeConfirmTag(aliceSession.confirmKey, alice.pub);
const bobTag = await makeConfirmTag(bobSession.confirmKey, bob.pub);
if (!(await verifyConfirmTag(bobSession.confirmKey, alice.pub, aliceTag))) throw new Error('FAIL');
if (!(await verifyConfirmTag(aliceSession.confirmKey, bob.pub, bobTag))) throw new Error('FAIL');
pass('Both sides derive the same keys and confirm each other');

// Reflected tag must not verify as the peer's
if (await verifyConfirmTag(aliceSession.confirmKey, bob.pub, aliceTag)) throw new Error('FAIL');
pass('Reflected confirm tag is rejected');

// Encrypt / decrypt
const env = await encryptMessage(aliceSession.aesKey, 'hello bob', 'host', 0);
if ((await decryptMessage(bobSession.aesKey, env, 'host')) !== 'hello bob') throw new Error('FAIL');
pass('Message encrypts and decrypts');

await expectThrows(() => decryptMessage(bobSession.aesKey, env, 'guest'), 'Wrong sender role rejected');
await expectThrows(
  () => decryptMessage(bobSession.aesKey, { ...env, seq: 5 }, 'host'),
  'Changed sequence number rejected',
);
const tampered = { ...env, ct: env.ct.slice(0, -4) + (env.ct.endsWith('AAAA') ? 'BBBB' : 'AAAA') };
await expectThrows(() => decryptMessage(bobSession.aesKey, tampered, 'host'), 'Tampered ciphertext rejected');

// Safety codes match on both sides
if ((await safetyCode(alice.pub, bob.pub)) !== (await safetyCode(bob.pub, alice.pub))) throw new Error('FAIL');
pass('Safety codes match on both sides');

// MITM: relay swaps in its own keys but doesn't know the invite secret
const mallory = await makeParty();
const guessedSecret = generateInviteSecret();
const aliceWithMallory = await deriveSessionKeys(alice.keyPair.privateKey, alice.pub, mallory.pub, secret);
const malloryToAlice = await deriveSessionKeys(mallory.keyPair.privateKey, mallory.pub, alice.pub, guessedSecret);
const forgedTag = await makeConfirmTag(malloryToAlice.confirmKey, mallory.pub);
if (await verifyConfirmTag(aliceWithMallory.confirmKey, mallory.pub, forgedTag)) throw new Error('FAIL');
pass('Server MITM without the invite secret fails key confirmation');

// Wrong secret alone breaks things too
const bobWrongSecret = await deriveSessionKeys(bob.keyPair.privateKey, bob.pub, alice.pub, guessedSecret);
await expectThrows(() => decryptMessage(bobWrongSecret.aesKey, env, 'host'), 'Wrong invite secret cannot decrypt');

// Bad public keys
await expectThrows(() => importPublicKey(btoa('not a key')), 'Garbage public key rejected');
const offCurve = new Uint8Array(65);
offCurve[0] = 4;
offCurve[1] = 1;
await expectThrows(
  () => importPublicKey(btoa(String.fromCharCode(...offCurve))),
  'Point not on the curve rejected',
);
await expectThrows(
  () => deriveSessionKeys(alice.keyPair.privateKey, alice.pub, alice.pub, secret),
  'Own key reflected back is rejected',
);

console.log('\n========== ALL CRYPTO TESTS PASSED ==========\n');
