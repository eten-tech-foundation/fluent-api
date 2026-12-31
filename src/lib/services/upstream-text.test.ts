import { describe, expect, it } from 'vitest';

import { bodySnippet, redactSecrets } from './upstream-text';

describe('redactSecrets', () => {
  it('redacts secret-looking fields, bearer tokens and the given secrets', () => {
    const text =
      '{"api_key":"abc123","session_token":"s3ss10n"} Authorization: Bearer tok.en-1 raw=supersecretvalue';

    const out = redactSecrets(text, ['supersecretvalue']);

    expect(out).toBe(
      '{"api_key":"[redacted]","session_token":"[redacted]"} Authorization: [redacted] [redacted] raw=[redacted]'
    );
  });

  it('hides the token in an "Authorization: Bearer <token>" header, not just the word Bearer', () => {
    const out = redactSecrets('Authorization: Bearer eyJhbGciOi.payload.sig', []);

    expect(out).not.toContain('eyJhbGciOi');
  });

  it('ignores missing and very short secrets, so common words are not blanked out', () => {
    expect(redactSecrets('the key was abc', [undefined, 'abc'])).toBe('the key was abc');
  });
});

describe('bodySnippet', () => {
  it('collapses whitespace and caps the length', () => {
    expect(bodySnippet('  a \n  b  ')).toBe('a b');
    expect(bodySnippet('   ')).toBe('<empty body>');
    expect(bodySnippet('x'.repeat(400))).toBe(`${'x'.repeat(300)}…[truncated]`);
  });
});
