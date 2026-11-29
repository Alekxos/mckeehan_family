#!/usr/bin/env node
// Set the family passwords for the locked site.
//
//   SITE_PASSWORD='password' node tools/set-password.mjs
//       Start over with this one password. Makes a new key pair, so every
//       device has to unlock again.
//   SITE_PASSWORD='a current password' NEW_PASSWORD='another' node tools/set-password.mjs --add
//       Add another password that also opens the site. Devices stay unlocked.
//   SITE_PASSWORD='password to drop' node tools/set-password.mjs --remove
//       Stop that password from working (from the next publish on). Devices
//       already unlocked stay unlocked; start over to lock everyone out.
//
// Add --out path to write somewhere other than content/lock.json. Passwords
// not given in the environment are asked for.
//
// Passwords are never written anywhere. The public half of the key pair lets
// any later build encrypt the site without a password; the private half is
// stored only wrapped (encrypted) once per password, and is unwrapped by a
// password in the visitor's browser. Everything in the output file is safe to
// publish, but the protection is only as strong as the weakest password,
// because each wrapped copy can be guessed at offline.

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { webcrypto, randomBytes, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const { subtle } = webcrypto;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const i = argv.indexOf('--out');
const out = path.resolve(ROOT, i >= 0 ? argv[i + 1] : 'content/lock.json');
const mode = argv.includes('--add') ? 'add' : argv.includes('--remove') ? 'remove' : 'new';
const ITERATIONS = 600000;
const RSA = { name: 'RSA-OAEP', hash: 'SHA-256' };

// Must match normalizePassword() in web/lock.js: capitals and spaces do not count.
const normalizePassword = (pw) => pw.normalize('NFC').toLowerCase().replace(/\s+/g, '');

async function ask(label) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  const answer = await new Promise((res) => rl.question(label + ': ', res));
  rl.close();
  return answer;
}
async function password(envName, label) {
  const pw = normalizePassword(process.env[envName] || (await ask(label)));
  if (pw.length < 8) throw new Error('Use a password of at least 8 letters (a few words works well).');
  return pw;
}

async function kekFor(pw, kdf, usage) {
  const base = await subtle.importKey('raw', new TextEncoder().encode(pw), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'PBKDF2', hash: kdf.hash, salt: Buffer.from(kdf.salt, 'base64'), iterations: kdf.iterations },
    base, { name: 'AES-GCM', length: 256 }, false, [usage],
  );
}
async function wrapFor(pw, privateKey) {
  const kdf = { name: 'PBKDF2', hash: 'SHA-256', iterations: ITERATIONS, salt: randomBytes(16).toString('base64') };
  const iv = randomBytes(12);
  const data = Buffer.from(await subtle.wrapKey('pkcs8', privateKey, await kekFor(pw, kdf, 'wrapKey'), { name: 'AES-GCM', iv }));
  return { added: new Date().toISOString().slice(0, 10), kdf, wrapped: { alg: 'AES-GCM', iv: iv.toString('base64'), data: data.toString('base64') } };
}
async function unwrapWith(pw, entry) {
  try {
    const kek = await kekFor(pw, entry.kdf, 'unwrapKey');
    const iv = Buffer.from(entry.wrapped.iv, 'base64');
    return await subtle.unwrapKey('pkcs8', Buffer.from(entry.wrapped.data, 'base64'), kek, { name: 'AES-GCM', iv }, RSA, true, ['decrypt']);
  } catch {
    return null;
  }
}

function readLock() {
  if (!fs.existsSync(out)) throw new Error(`${path.relative(ROOT, out)} does not exist yet; set a first password without --add.`);
  const lock = JSON.parse(fs.readFileSync(out, 'utf8'));
  // Older files held a single password at the top level.
  if (!lock.keys) {
    lock.keys = [{ added: lock.created, kdf: lock.kdf, wrapped: lock.wrapped }];
    delete lock.kdf;
    delete lock.wrapped;
  }
  return lock;
}
function writeLock(lock, what) {
  lock._note = 'Made by tools/set-password.mjs. Safe to publish; no password is stored here. Each entry in keys is the site key wrapped for one family password.';
  lock.v = 2;
  const ordered = { _note: lock._note, v: 2, keyId: lock.keyId, created: lock.created, keys: lock.keys, publicKey: lock.publicKey };
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(ordered, null, 2) + '\n');
  console.log(`${what} ${path.relative(ROOT, out)} now has ${lock.keys.length} password(s) for key ${lock.keyId}. Rebuild and publish the site to use it.`);
}

if (mode === 'new') {
  const pw = await password('SITE_PASSWORD', 'Family password');
  const pair = await subtle.generateKey({ ...RSA, modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]) }, true, ['encrypt', 'decrypt']);
  const publicKey = await subtle.exportKey('jwk', pair.publicKey);
  writeLock({
    keyId: createHash('sha256').update(publicKey.n).digest('hex').slice(0, 16),
    created: new Date().toISOString().slice(0, 10),
    keys: [await wrapFor(pw, pair.privateKey)],
    publicKey,
  }, 'Started over:');
} else if (mode === 'add') {
  const lock = readLock();
  const current = await password('SITE_PASSWORD', 'A password that works now');
  let privateKey = null;
  for (const e of lock.keys) if ((privateKey = await unwrapWith(current, e))) break;
  if (!privateKey) throw new Error('SITE_PASSWORD does not open the site, so another password cannot be added.');
  const extra = await password('NEW_PASSWORD', 'Password to add');
  for (const e of lock.keys) if (await unwrapWith(extra, e)) throw new Error('That password already works.');
  lock.keys.push(await wrapFor(extra, privateKey));
  writeLock(lock, 'Added a password:');
} else {
  const lock = readLock();
  const drop = await password('SITE_PASSWORD', 'Password to remove');
  const keep = [];
  for (const e of lock.keys) if (!(await unwrapWith(drop, e))) keep.push(e);
  if (keep.length === lock.keys.length) throw new Error('That password is not one of the site passwords.');
  if (!keep.length) throw new Error('That is the only password; set a new one without --remove instead.');
  lock.keys = keep;
  writeLock(lock, 'Removed a password:');
}
