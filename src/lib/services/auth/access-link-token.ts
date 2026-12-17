import { Buffer } from 'node:buffer';
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';

// An Access Link token is 32 random bytes in base64url (43 characters, no padding).
// The database keeps two things derived from it and never the token itself:
// - an HMAC of it, keyed by the server secret, to find the link at sign-in;
// - an AES-256-GCM ciphertext, so a manager can be shown the same link again.

const TOKEN_BYTES = 32;
const TOKEN_PATTERN = /^[\w-]{43}$/;
// Base64 of exactly 32 bytes: 43 characters and one padding character.
const KEY_PATTERN = /^[A-Z0-9+/]{43}=$/i;
const LOOKUP_CONTEXT = 'fluent.access-link.lookup.v1:';
const CIPHERTEXT_VERSION = 'v1';
const IV_BYTES = 12;

export function generateAccessLinkToken(): string {
  return randomBytes(TOKEN_BYTES).toString('base64url');
}

export function isAccessLinkToken(value: string): boolean {
  return TOKEN_PATTERN.test(value);
}

export function hashAccessLinkToken(token: string, secret: string): string {
  return createHmac('sha256', secret).update(`${LOOKUP_CONTEXT}${token}`).digest('hex');
}

/** Reads ACCESS_LINK_ENCRYPTION_KEY. Anything but base64 of 32 bytes gives null. */
export function parseAccessLinkKey(value: string | undefined): Buffer | null {
  if (!value || !KEY_PATTERN.test(value)) return null;
  return Buffer.from(value, 'base64');
}

/** Stored as `v1.<iv>.<ciphertext>.<auth tag>`, each part in base64url. */
export function encryptAccessLinkToken(token: string, key: Buffer): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return [
    CIPHERTEXT_VERSION,
    iv.toString('base64url'),
    body.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
  ].join('.');
}

/** Throws when the ciphertext was changed or the key is not the one that encrypted it. */
export function decryptAccessLinkToken(ciphertext: string, key: Buffer): string {
  const [version, iv, body, tag, ...rest] = ciphertext.split('.');
  if (version !== CIPHERTEXT_VERSION || !iv || !body || !tag || rest.length > 0) {
    throw new Error('Unrecognized Access Link ciphertext');
  }
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(body, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}

/** The fluent-web page that signs the holder of the link in. */
export function accessLinkUrl(frontendUrl: string, token: string): string {
  return `${frontendUrl.replace(/\/+$/, '')}/a/${token}`;
}
