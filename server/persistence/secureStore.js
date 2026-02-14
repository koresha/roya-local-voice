import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function toBase64(buffer) {
  return Buffer.from(buffer).toString('base64');
}

function fromBase64(value) {
  return Buffer.from(String(value), 'base64');
}

function randomSecret() {
  return crypto.randomBytes(32).toString('hex');
}

function deriveKey(secret, salt) {
  return crypto.scryptSync(secret, salt, 32);
}

function encryptJson(snapshot, secret) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = deriveKey(secret, salt);

  const plaintext = Buffer.from(JSON.stringify(snapshot), 'utf8');
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    version: 1,
    algo: 'aes-256-gcm',
    kdf: 'scrypt',
    salt: toBase64(salt),
    iv: toBase64(iv),
    tag: toBase64(tag),
    data: toBase64(ciphertext)
  };
}

function decryptJson(blob, secret) {
  if (!blob || blob.version !== 1 || blob.algo !== 'aes-256-gcm') {
    throw new Error('persistence_blob_invalid');
  }

  const salt = fromBase64(blob.salt);
  const iv = fromBase64(blob.iv);
  const tag = fromBase64(blob.tag);
  const ciphertext = fromBase64(blob.data);

  const key = deriveKey(secret, salt);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);

  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(plaintext.toString('utf8'));
}

function mkdirp(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function ensureFileMode(filePath, mode) {
  try {
    fs.chmodSync(filePath, mode);
  } catch {
    // ignore best-effort permission hardening
  }
}

function loadOrCreateLocalSecret(keyFilePath) {
  if (fs.existsSync(keyFilePath)) {
    const existing = fs.readFileSync(keyFilePath, 'utf8').trim();
    if (!existing) {
      throw new Error('local_secret_file_invalid');
    }
    ensureFileMode(keyFilePath, 0o600);
    return existing;
  }

  const generated = randomSecret();
  fs.writeFileSync(keyFilePath, `${generated}\n`, { mode: 0o600 });
  ensureFileMode(keyFilePath, 0o600);
  return generated;
}

export function createSecureStore(options = {}) {
  const enabled = options.enabled !== false;
  const dataDir = options.dataDir ?? path.join(process.cwd(), 'data');
  const stateFilePath = options.filePath ?? path.join(dataDir, 'server-state.enc');
  const keyFilePath = options.keyFilePath ?? path.join(dataDir, '.server-store.key');

  if (!enabled) {
    return {
      enabled: false,
      loadSnapshot() {
        return null;
      },
      saveSnapshot() {
        return;
      }
    };
  }

  mkdirp(dataDir);

  const secret = options.secret ?? process.env.ROYA_STORE_KEY ?? loadOrCreateLocalSecret(keyFilePath);

  function loadSnapshot() {
    if (!fs.existsSync(stateFilePath)) {
      return null;
    }

    const raw = fs.readFileSync(stateFilePath, 'utf8');
    if (!raw.trim()) {
      return null;
    }

    const blob = JSON.parse(raw);
    return decryptJson(blob, secret);
  }

  function saveSnapshot(snapshot) {
    const blob = encryptJson(snapshot, secret);

    mkdirp(path.dirname(stateFilePath));

    const tempFilePath = `${stateFilePath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tempFilePath, `${JSON.stringify(blob)}\n`, { mode: 0o600 });
    ensureFileMode(tempFilePath, 0o600);
    fs.renameSync(tempFilePath, stateFilePath);
    ensureFileMode(stateFilePath, 0o600);
  }

  return {
    enabled: true,
    loadSnapshot,
    saveSnapshot
  };
}
