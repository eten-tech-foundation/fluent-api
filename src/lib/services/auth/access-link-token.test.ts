import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  accessLinkUrl,
  decryptAccessLinkToken,
  encryptAccessLinkToken,
  generateAccessLinkToken,
  hashAccessLinkToken,
  isAccessLinkToken,
  parseAccessLinkKey,
} from './access-link-token';

const KEY = randomBytes(32);
const SECRET = 'a-server-secret-of-at-least-32-characters';

describe('access link tokens', () => {
  it('generates 32 random bytes, base64url-encoded', () => {
    const token = generateAccessLinkToken();

    expect(token).toMatch(/^[\w-]{43}$/);
    expect(Buffer.from(token, 'base64url')).toHaveLength(32);
    expect(generateAccessLinkToken()).not.toBe(token);
  });

  it('accepts only the shape a generated token has', () => {
    const token = generateAccessLinkToken();

    expect(isAccessLinkToken(token)).toBe(true);
    expect(isAccessLinkToken('')).toBe(false);
    expect(isAccessLinkToken('not-a-token')).toBe(false);
    expect(isAccessLinkToken(`${token}=`)).toBe(false);
    expect(isAccessLinkToken(`${token.slice(0, 42)}+`)).toBe(false);
  });

  it('hashes a token the same way each time, keyed by the server secret', () => {
    const token = generateAccessLinkToken();
    const hash = hashAccessLinkToken(token, SECRET);

    expect(hash).toMatch(/^[\da-f]{64}$/);
    expect(hashAccessLinkToken(token, SECRET)).toBe(hash);
    expect(hashAccessLinkToken(token, `${SECRET}-rotated`)).not.toBe(hash);
    expect(hashAccessLinkToken(generateAccessLinkToken(), SECRET)).not.toBe(hash);
  });

  it('encrypts a token that only the same key decrypts', () => {
    const token = generateAccessLinkToken();
    const ciphertext = encryptAccessLinkToken(token, KEY);

    expect(ciphertext).not.toContain(token);
    // A fresh IV each time, so the same token never encrypts to the same text twice.
    expect(encryptAccessLinkToken(token, KEY)).not.toBe(ciphertext);
    expect(decryptAccessLinkToken(ciphertext, KEY)).toBe(token);
    expect(() => decryptAccessLinkToken(ciphertext, randomBytes(32))).toThrow();
  });

  it('refuses a ciphertext that was changed', () => {
    const ciphertext = encryptAccessLinkToken(generateAccessLinkToken(), KEY);
    const [version, iv, body, tag] = ciphertext.split('.');
    const changed = Buffer.from(body, 'base64url');
    changed[0] ^= 1;

    expect(() =>
      decryptAccessLinkToken([version, iv, changed.toString('base64url'), tag].join('.'), KEY)
    ).toThrow();
    expect(() => decryptAccessLinkToken('not-a-ciphertext', KEY)).toThrow();
  });

  it('reads the encryption key only when it is 32 bytes of base64', () => {
    expect(parseAccessLinkKey(KEY.toString('base64'))).toEqual(KEY);
    expect(parseAccessLinkKey(undefined)).toBeNull();
    expect(parseAccessLinkKey(randomBytes(16).toString('base64'))).toBeNull();
    expect(parseAccessLinkKey(KEY.toString('hex'))).toBeNull();
  });

  it('points the link at the fluent-web route for the token', () => {
    expect(accessLinkUrl('https://app.fluent.test', 'abc')).toBe('https://app.fluent.test/a/abc');
    expect(accessLinkUrl('https://app.fluent.test/', 'abc')).toBe('https://app.fluent.test/a/abc');
  });
});
