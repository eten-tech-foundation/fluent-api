/**
 * Helpers for echoing third-party response text into errors and logs safely.
 *
 * The Aquifer and YouVersion clients carry their own copies of these; new
 * upstream clients use this module instead of adding another copy.
 */

/** Cap on upstream body text echoed into logs. */
const MAX_LOGGED_BODY_CHARS = 300;

/** Secret-bearing fields an upstream might echo back into an error body. */
const SECRET_FIELD_PATTERN =
  /("?(?:api[-_]?key|token|access[-_]?token|refresh[-_]?token|session[-_]?token|secret|password|authorization)"?\s*[:=]\s*)("?)([^"',}\s]+)\2/gi;

/**
 * Strips credentials from text that came from (or is about) an upstream call: secret-looking
 * fields, bearer tokens, and every exact occurrence of the given secrets. A length cap alone
 * would not stop a secret from landing in logs.
 */
export function redactSecrets(text: string, secrets: Array<string | undefined>): string {
  // Bearer tokens first: otherwise the field rule takes the word "Bearer" in
  // `Authorization: Bearer <token>` as the secret and leaves the token in place.
  let out = text.replace(/\bBearer\s+[\w.~+/=-]+/gi, 'Bearer [redacted]');
  out = out.replace(SECRET_FIELD_PATTERN, '$1$2[redacted]$2');
  for (const secret of secrets) {
    const value = secret?.trim();
    if (value && value.length >= 8) out = out.split(value).join('[redacted]');
  }
  return out;
}

/** A whitespace-collapsed, length-capped excerpt of an upstream body, for error detail. */
export function bodySnippet(raw: string): string {
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  if (!trimmed) return '<empty body>';
  return trimmed.length > MAX_LOGGED_BODY_CHARS
    ? `${trimmed.slice(0, MAX_LOGGED_BODY_CHARS)}…[truncated]`
    : trimmed;
}
