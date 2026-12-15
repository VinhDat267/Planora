import crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { decryptCredentials, encryptCredentials } from '../src/crypto.js';

describe('0D credential GCM tag validation (@wap/tool-adapters)', () => {
  // Synthetic non-secret test fixtures only.
  const secretKey = '01234567890123456789012345678901';
  const fixture = {
    apiKey: 'test-only-api-key',
    token: 'test-only-token',
    allowedScope: { boards: ['board-1'] },
  };
  // Genuine pre-change v1:iv:tag:ciphertext produced by crypto.ts before Task 0D changes.
  const legacyCiphertext =
    'v1:xjTs605PHm4AuAeF:VUKT+Z1GwjjmL3gMM6jz0w==:2ywGVhsyk/DkgBb3jVrPvNLWD+v7a5GmIiFOu+IRpV3ArdgiAuEyblPUrKRBBYpmkNBBKdtSX002nhNjb5poVA5YlW+cLZdaKxJHsRc+RUHlSnVUlqSS3qSqlen41g==';

  function sliceTagToBytes(encrypted: string, tagBytes: number): string {
    const [version, ivB64, tagB64, dataB64] = encrypted.split(':');
    const truncatedTag = Buffer.from(tagB64!, 'base64').subarray(0, tagBytes);
    return `${version}:${ivB64}:${truncatedTag.toString('base64')}:${dataB64}`;
  }

  function flipFirstByte(b64: string): string {
    const buf = Buffer.from(b64, 'base64');
    buf[0] = (buf[0]! ^ 0x01) & 0xff;
    return buf.toString('base64');
  }

  it('0D Xác thực tag GCM', () => {
    const decryptLegacy = () => decryptCredentials<typeof fixture>(legacyCiphertext, secretKey);
    const decryptTruncated = (tagBytes: number) =>
      decryptCredentials<typeof fixture>(sliceTagToBytes(legacyCiphertext, tagBytes), secretKey);

    expect(decryptLegacy()).toEqual(fixture);
    expect(() => decryptTruncated(12)).toThrow();
  });

  it('rejects 0-byte, 4-byte, 8-byte, 12-byte, 15-byte, and 17-byte auth tags', () => {
    const [version, ivB64, tagB64, dataB64] = legacyCiphertext.split(':');
    const fullTag = Buffer.from(tagB64!, 'base64');
    expect(fullTag.length).toBe(16);

    // 0-byte empty string and 0-byte base64 encoding
    expect(() => decryptCredentials(`${version}:${ivB64}::${dataB64}`, secretKey)).toThrow();
    expect(() => decryptCredentials(`${version}:${ivB64}:====:${dataB64}`, secretKey)).toThrow();

    // Truncated NIST-valid GCM tag lengths that Node accepts without authTagLength: 16
    for (const truncatedLen of [4, 8, 12, 15]) {
      const shortened = sliceTagToBytes(legacyCiphertext, truncatedLen);
      expect(() => decryptCredentials(shortened, secretKey)).toThrow();
    }

    // Oversized 17-byte tag
    const oversizedTag = Buffer.concat([fullTag, Buffer.from([0xab])]).toString('base64');
    expect(() =>
      decryptCredentials(`${version}:${ivB64}:${oversizedTag}:${dataB64}`, secretKey)
    ).toThrow();
  });

  it('rejects non-12-byte IVs even when encrypted with a matching key and 16-byte tag', () => {
    const keyBuf = Buffer.from(secretKey, 'utf8');

    // Genuine AES-256-GCM ciphertexts with non-standard IV sizes (8 and 16 bytes)
    for (const ivLen of [8, 11, 13, 16]) {
      const iv = crypto.randomBytes(ivLen);
      const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv, { authTagLength: 16 });
      const ct = Buffer.concat([cipher.update(JSON.stringify({ ivLen }), 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      const payload = `v1:${iv.toString('base64')}:${tag.toString('base64')}:${ct.toString('base64')}`;

      expect(() => decryptCredentials(payload, secretKey)).toThrow(/12-byte IV|Invalid encrypted/i);
    }

    // 0-byte IV variants
    const [, , tagB64, dataB64] = legacyCiphertext.split(':');
    expect(() => decryptCredentials(`v1::${tagB64}:${dataB64}`, secretKey)).toThrow();
    expect(() => decryptCredentials(`v1:====:${tagB64}:${dataB64}`, secretKey)).toThrow();
  });

  it('rejects tampered ciphertext, tampered tag, tampered IV, and wrong secret keys', () => {
    const [version, ivB64, tagB64, dataB64] = legacyCiphertext.split(':');

    const tamperedCt = `${version}:${ivB64}:${tagB64}:${flipFirstByte(dataB64!)}`;
    const tamperedTag = `${version}:${ivB64}:${flipFirstByte(tagB64!)}:${dataB64}`;
    const tamperedIv = `${version}:${flipFirstByte(ivB64!)}:${tagB64}:${dataB64}`;

    expect(() => decryptCredentials(tamperedCt, secretKey)).toThrow();
    expect(() => decryptCredentials(tamperedTag, secretKey)).toThrow();
    expect(() => decryptCredentials(tamperedIv, secretKey)).toThrow();

    expect(() => decryptCredentials(legacyCiphertext, '99999999999999999999999999999999')).toThrow();
    expect(() =>
      decryptCredentials(legacyCiphertext, Buffer.from('99999999999999999999999999999999', 'utf8'))
    ).toThrow();
  });

  it('rejects malformed v1 formats and non-canonical or corrupted base64 encodings', () => {
    const [version, ivB64, tagB64, dataB64] = legacyCiphertext.split(':');

    // Non-string / bad format
    expect(() => decryptCredentials(null as unknown as string, secretKey)).toThrow(
      /Invalid encrypted credentials format/i
    );
    expect(() => decryptCredentials('', secretKey)).toThrow(/Invalid encrypted credentials format/i);
    expect(() => decryptCredentials(`v2:${ivB64}:${tagB64}:${dataB64}`, secretKey)).toThrow(
      /Invalid encrypted credentials format/i
    );
    expect(() => decryptCredentials(`v1:${ivB64}:${tagB64}`, secretKey)).toThrow(
      /Invalid encrypted credentials format/i
    );
    expect(() => decryptCredentials(`v1:${ivB64}:${tagB64}:${dataB64}:extra`, secretKey)).toThrow(
      /Invalid encrypted credentials format/i
    );
    expect(() => decryptCredentials(`v1:${ivB64}:${tagB64}:====`, secretKey)).toThrow(
      /Invalid encrypted credentials format/i
    );

    // Non-canonical base64 that Buffer.from(..., 'base64') silently accepts without strict validation
    expect(() => decryptCredentials(`${version}:${ivB64}:${tagB64}!:${dataB64}`, secretKey)).toThrow();
    expect(() => decryptCredentials(`${version}:${ivB64}: ${tagB64}:${dataB64}`, secretKey)).toThrow();
    expect(() =>
      decryptCredentials(`${version}:${ivB64}:${tagB64!.replace(/=+$/, '')}:${dataB64}`, secretKey)
    ).toThrow();

    // Flip unused trailing bits in the 22nd char ('w' -> 'x') of the 16-byte tag base64 string
    expect(tagB64!.endsWith('w==')).toBe(true);
    const corruptedUnusedBitTag = `${tagB64!.slice(0, -3)}x==`;
    expect(Buffer.from(corruptedUnusedBitTag, 'base64')).toEqual(Buffer.from(tagB64!, 'base64'));
    expect(() =>
      decryptCredentials(`${version}:${ivB64}:${corruptedUnusedBitTag}:${dataB64}`, secretKey)
    ).toThrow();

    // Base64url characters must be rejected
    const base64UrlTag = tagB64!.replace(/\+/g, '-').replace(/\//g, '_');
    if (base64UrlTag !== tagB64) {
      expect(() =>
        decryptCredentials(`${version}:${ivB64}:${base64UrlTag}:${dataB64}`, secretKey)
      ).toThrow();
    }
  });

  it('round-trips v1:<12-byte-iv>:<16-byte-tag>:<ciphertext> with string and Buffer keys', () => {
    const bufferKey = Buffer.from(secretKey, 'utf8');
    const hexKey = bufferKey.toString('hex'); // 64 hex chars representing the exact same 32 bytes
    const passphraseKey = 'test-passphrase-for-sha256-derivation';

    for (const key of [secretKey, bufferKey, hexKey, passphraseKey]) {
      const encrypted = encryptCredentials(fixture, key);
      const parts = encrypted.split(':');
      expect(parts).toHaveLength(4);
      expect(parts[0]).toBe('v1');

      const iv = Buffer.from(parts[1]!, 'base64');
      const tag = Buffer.from(parts[2]!, 'base64');
      const ciphertext = Buffer.from(parts[3]!, 'base64');

      expect(iv.toString('base64')).toBe(parts[1]);
      expect(tag.toString('base64')).toBe(parts[2]);
      expect(ciphertext.toString('base64')).toBe(parts[3]);
      expect(iv.length).toBe(12);
      expect(tag.length).toBe(16);
      expect(ciphertext.length).toBeGreaterThan(0);

      expect(decryptCredentials<typeof fixture>(encrypted, key)).toEqual(fixture);
    }

    // Cross-compat: encrypted with 64-hex string decrypts with equivalent 32-byte Buffer and vice versa
    const encryptedHex = encryptCredentials(fixture, hexKey);
    expect(decryptCredentials<typeof fixture>(encryptedHex, bufferKey)).toEqual(fixture);
    expect(decryptCredentials<typeof fixture>(legacyCiphertext, bufferKey)).toEqual(fixture);

    // Invalid Buffer key length must throw
    expect(() => encryptCredentials(fixture, Buffer.alloc(16, 1))).toThrow();
    expect(() => decryptCredentials(legacyCiphertext, Buffer.alloc(16, 1))).toThrow();
  });

  it('never leaks secret keys or plaintext in error messages or console logs', () => {
    const sensitiveMarkerKey = 'test-secret-key-do-not-leak-0001'; // 32 bytes
    const sensitivePayload = { secretToken: 'plaintext-marker-do-not-leak-9999' };
    const encrypted = encryptCredentials(sensitivePayload, sensitiveMarkerKey);
    const wrongKey = 'wrong-secret-key-do-not-leak-002';

    const consoleSpies = [
      vi.spyOn(console, 'log').mockImplementation(() => {}),
      vi.spyOn(console, 'info').mockImplementation(() => {}),
      vi.spyOn(console, 'warn').mockImplementation(() => {}),
      vi.spyOn(console, 'error').mockImplementation(() => {}),
      vi.spyOn(console, 'debug').mockImplementation(() => {}),
    ];

    try {
      const capturedErrors: string[] = [];
      const capture = (fn: () => unknown) => {
        try {
          fn();
        } catch (err) {
          capturedErrors.push(err instanceof Error ? err.message : String(err));
        }
      };

      capture(() => decryptCredentials(encrypted, wrongKey));
      capture(() => decryptCredentials(sliceTagToBytes(encrypted, 12), sensitiveMarkerKey));
      capture(() => decryptCredentials(`v1:${encrypted.split(':')[1]}:${encrypted.split(':')[2]}:AAAA`, sensitiveMarkerKey));
      capture(() => decryptCredentials('bad-format', sensitiveMarkerKey));
      capture(() => decryptCredentials(encrypted, Buffer.alloc(16, 0xaa)));

      // Valid key + valid 16-byte tag over non-JSON plaintext must not leak plaintext in SyntaxError
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv(
        'aes-256-gcm',
        Buffer.from(sensitiveMarkerKey, 'utf8'),
        iv,
        { authTagLength: 16 }
      );
      const nonJson = Buffer.concat([
        cipher.update('plaintext-marker-do-not-leak-9999-invalid-json', 'utf8'),
        cipher.final(),
      ]);
      const validTagNonJson = `v1:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${nonJson.toString('base64')}`;
      capture(() => decryptCredentials(validTagNonJson, sensitiveMarkerKey));

      expect(capturedErrors.length).toBe(6);
      for (const msg of capturedErrors) {
        expect(msg).not.toContain(sensitiveMarkerKey);
        expect(msg).not.toContain(wrongKey);
        expect(msg).not.toContain('plaintext-marker-do-not-leak-9999');
      }

      for (const spy of consoleSpies) {
        expect(spy).not.toHaveBeenCalled();
      }
    } finally {
      for (const spy of consoleSpies) {
        spy.mockRestore();
      }
    }
  });
});
