import crypto from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const CANONICAL_BASE64_RE =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{4})$/;

function getKeyBuffer(key: string | Buffer): Buffer {
  if (Buffer.isBuffer(key)) {
    if (key.length !== KEY_BYTES) {
      throw new Error(`Invalid secret key length: expected ${KEY_BYTES}-byte Buffer`);
    }
    return key;
  }
  if (typeof key !== 'string') {
    throw new Error('Invalid secret key: expected string or Buffer');
  }
  if (key.length === 64 && /^[0-9a-fA-F]+$/.test(key)) {
    return Buffer.from(key, 'hex');
  }
  const buf = Buffer.from(key, 'utf8');
  if (buf.length === KEY_BYTES) return buf;
  return crypto.createHash('sha256').update(key).digest();
}

function decodeBase64Strict(value: string, label: string): Buffer {
  if (!CANONICAL_BASE64_RE.test(value)) {
    throw new Error(`Invalid encrypted credentials format: invalid base64 ${label}`);
  }
  const decoded = Buffer.from(value, 'base64');
  if (decoded.toString('base64') !== value) {
    throw new Error(`Invalid encrypted credentials format: non-canonical base64 ${label}`);
  }
  return decoded;
}

/**
 * Encrypts arbitrary JSON-serializable credentials with AES-256-GCM.
 * Format: v1:${base64(iv)}:${base64(auth_tag)}:${base64(ciphertext)}
 */
export function encryptCredentials(raw: Record<string, any>, secretKey: string | Buffer): string {
  const key = getKeyBuffer(secretKey);
  const iv = crypto.randomBytes(IV_BYTES);
  if (iv.length !== IV_BYTES) {
    throw new Error(`Invalid IV length: expected ${IV_BYTES} bytes`);
  }

  let plaintext: string | undefined;
  try {
    plaintext = JSON.stringify(raw);
  } catch {
    throw new Error('Invalid credentials payload: failed to serialize');
  }
  if (typeof plaintext !== 'string') {
    throw new Error('Invalid credentials payload: expected JSON-serializable value');
  }

  const cipher = crypto.createCipheriv(ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_BYTES,
  });
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  if (tag.length !== AUTH_TAG_BYTES) {
    throw new Error(`Invalid auth tag length: expected ${AUTH_TAG_BYTES} bytes`);
  }

  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

/**
 * Decrypts authenticated AES-256-GCM encrypted credentials string.
 * Throws an error if tampered, corrupted, or formatted incorrectly.
 */
export function decryptCredentials<T = Record<string, any>>(
  encrypted: string,
  secretKey: string | Buffer
): T {
  if (!encrypted || typeof encrypted !== 'string') {
    throw new Error('Invalid encrypted credentials format: expected string');
  }

  const parts = encrypted.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Invalid encrypted credentials format: expected v1:iv:tag:ciphertext');
  }

  const [, ivB64, tagB64, dataB64] = parts;
  if (!ivB64 || !tagB64 || !dataB64) {
    throw new Error('Invalid encrypted credentials format: missing token parts');
  }

  const iv = decodeBase64Strict(ivB64, 'iv');
  if (iv.length !== IV_BYTES) {
    throw new Error(`Invalid encrypted credentials format: expected ${IV_BYTES}-byte IV`);
  }

  const tag = decodeBase64Strict(tagB64, 'auth tag');
  if (tag.length !== AUTH_TAG_BYTES) {
    throw new Error(`Invalid encrypted credentials format: expected ${AUTH_TAG_BYTES}-byte auth tag`);
  }

  const data = decodeBase64Strict(dataB64, 'ciphertext');
  if (data.length === 0) {
    throw new Error('Invalid encrypted credentials format: empty ciphertext');
  }

  const key = getKeyBuffer(secretKey);
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_BYTES,
  });
  decipher.setAuthTag(tag);

  let decrypted: Buffer;
  try {
    decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
  } catch {
    throw new Error('Failed to authenticate or decrypt credentials');
  }

  try {
    return JSON.parse(decrypted.toString('utf8')) as T;
  } catch {
    throw new Error('Invalid decrypted credentials payload');
  }
}
