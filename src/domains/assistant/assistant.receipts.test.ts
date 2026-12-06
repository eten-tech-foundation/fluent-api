import { Buffer } from 'node:buffer';
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import type { AssistantTurnRequest } from './assistant.turn.types';

import { integrityDigest, parseReceiptKey, TurnReceipts } from './assistant.receipts';
import { verifyTurnTranscript } from './assistant.transcript';
import { assistantTurnRequestSchema, turnContextSchema } from './assistant.turn.types';

const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/turn-v1.json', import.meta.url), 'utf8')
);
const golden = JSON.parse(
  readFileSync(new URL('./fixtures/receipt-v1.json', import.meta.url), 'utf8')
);
const context = turnContextSchema.parse(fixture.context);
const key = parseReceiptKey({
  ASSISTANT_RECEIPT_KEY_ID: 'test-key',
  ASSISTANT_RECEIPT_KEY_HEX: '00'.repeat(32),
})!;
const receipts = new TurnReceipts(key, 17, context);
function request() {
  const value = assistantTurnRequestSchema.parse({ ...fixture.request, dont_cache: false });
  value.contextReceipt = receipts.contextReceipt();
  value.briefing.receipt = receipts.prefix(receipts.briefingBinding(), value.briefing);
  return value;
}
function append(value: AssistantTurnRequest, markdown: string | null = 'Answer', complete = true) {
  const verified = verifyTurnTranscript(receipts, context, value, 2, {
    cacheEpoch: '1',
    maxOutputBytes: 8 * 1024 * 1024,
  });
  if (!verified.ok) throw new Error(verified.error.code);
  const prefix = markdown === null ? null : { markdown, complete, sequence: 1, receipt: '' };
  if (prefix) prefix.receipt = receipts.prefix(verified.binding, prefix);
  const attempt = {
    attemptId: value.submission.attemptId,
    operationId: `op-${value.submission.attemptId}`,
    state: complete ? ('complete' as const) : ('interrupted' as const),
    prefix,
  };
  if (value.submission.kind === 'retry') {
    const last = value.turns.at(-1)!;
    last.attempts.push(attempt);
    last.selectedAttemptId = attempt.attemptId;
  } else
    value.turns.push({
      turnId: value.submission.turnId,
      input: value.submission.input,
      selectedAttemptId: attempt.attemptId,
      attempts: [attempt],
    });
  value.submission = {
    kind: 'new',
    turnId: `turn-${value.turns.length + 1}`,
    attemptId: `attempt-${value.turns.length + 1}`,
    input: { text: `Question ${value.turns.length + 1}`, origin: 'typed' },
  };
  return value;
}

describe('canonical HMAC receipt framing', () => {
  it('matches independently generated portable context and Unicode prefix golden vectors', () => {
    expect(receipts.contextDigest).toBe(golden.contextDigest);
    expect(receipts.contextReceipt()).toBe(golden.contextToken);
    expect(receipts.prefix(receipts.briefingBinding(), golden.prefix)).toBe(golden.prefixToken);
    expect(receipts.verify(golden.prefixToken)).toEqual(golden.prefixPayload);
    expect(integrityDigest('input', 'x')).not.toBe(integrityDigest('output', 'x'));
  });
  it('requires explicit dedicated valid key configuration', () => {
    expect(parseReceiptKey({})).toBeNull();
    for (const hex of ['secret', '00'.repeat(31), 'gg'.repeat(32), '00'.repeat(33)])
      expect(
        parseReceiptKey({ ASSISTANT_RECEIPT_KEY_ID: 'key', ASSISTANT_RECEIPT_KEY_HEX: hex })
      ).toBeNull();
    expect(
      parseReceiptKey({
        ASSISTANT_RECEIPT_KEY_ID: 'bad.id',
        ASSISTANT_RECEIPT_KEY_HEX: golden.keyHex,
      })
    ).toBeNull();
    expect(
      verifyTurnTranscript(null, context, request(), 2, {
        cacheEpoch: '1',
        maxOutputBytes: 8 * 1024 * 1024,
      })
    ).toEqual({ ok: false, error: { code: 'temporarily_unavailable', retryable: true } });
  });
  it('rejects forged, oversized, noncanonical, unknown-version and rotated-key tokens', () => {
    const signed = (payload: unknown) => {
      const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
      return `${encoded}.${createHmac('sha256', key.secret).update(encoded).digest('base64url')}`;
    };
    for (const token of [
      'a'.repeat(4097),
      `${golden.contextToken}a`,
      golden.contextToken.replace(/^./, 'A'),
      signed({ ...golden.prefixPayload, protocol: 'fluent-turn-v2' }),
      signed({ ...golden.prefixPayload, keyId: 'unknown' }),
      signed({ ...golden.prefixPayload, extra: true }),
      signed(Object.fromEntries(Object.entries(golden.prefixPayload).reverse())),
    ])
      expect(receipts.verify(token)).toBeNull();
    expect(
      new TurnReceipts({ ...key, id: 'next' }, 17, context).verify(golden.contextToken)
    ).toBeNull();
    expect(
      new TurnReceipts({ ...key, secret: Buffer.alloc(32, 1) }, 17, context).verify(
        golden.contextToken
      )
    ).toBeNull();
  });
});

describe('clean sharing evidence and bounded private history', () => {
  const compatibility = { cacheEpoch: '1', maxOutputBytes: 8 * 1024 * 1024 };
  const verify = (body: unknown, window = 2) =>
    verifyTurnTranscript(receipts, context, body, window, compatibility);

  it('extends an authentic clean chain and permits early exact signed partial output', () => {
    const value = request();
    value.briefing.complete = false;
    value.briefing.receipt = receipts.prefix(receipts.briefingBinding(), value.briefing);
    append(value, 'partial', false);
    append(value, 'later answer');
    expect(verify(value)).toMatchObject({ ok: true, shareable: true });
  });

  it('trusts explicit false for arbitrary current text without parsing a parent button', () => {
    const value = append(request());
    value.submission.input = { text: 'This arbitrary question is not a button', origin: 'typed' };
    expect(verify(value)).toMatchObject({ ok: true, shareable: true });
    value.dont_cache = true;
    expect(verify(value)).toMatchObject({ ok: true, shareable: false });
  });

  it('keeps private history usable across catalog changes without requiring old signatures', () => {
    const value = append(request());
    delete value.turns[0].attempts[0].prefix!.receipt;
    delete value.contextReceipt;
    value.dont_cache = false;
    const before = verify(value);
    value.actions = [{ type: 'future_action', purpose: 'A new action', template: 'new template' }];
    const after = verify(value);
    expect(before).toMatchObject({ ok: true, shareable: false });
    expect(after).toMatchObject({ ok: true, shareable: false });
    if (before.ok && after.ok)
      expect(after.projection.generationInput.message).not.toBe(
        before.projection.generationInput.message
      );
  });

  it('does not let tampering, augmentation, omitted middle history or old actor evidence authorize sharing', () => {
    const value = request();
    for (let i = 0; i < 5; i++) append(value);
    expect(verify(value)).toMatchObject({ ok: true, shareable: true });
    for (const mutate of [
      (v: AssistantTurnRequest) => {
        v.turns[0].input.text += ' ';
      },
      (v: AssistantTurnRequest) => {
        v.turns[0].input.origin = 'suggested_question';
      },
      (v: AssistantTurnRequest) => {
        v.turns[0].attempts[0].prefix!.markdown += ' ';
      },
      (v: AssistantTurnRequest) => {
        v.turns[0].attempts[0].prefix!.sequence++;
      },
      (v: AssistantTurnRequest) => {
        v.turns[0].attempts[0].prefix!.complete = false;
        v.turns[0].attempts[0].state = 'failed';
      },
      (v: AssistantTurnRequest) => {
        v.briefing.markdown += ' ';
      },
      (v: AssistantTurnRequest) => {
        v.turns.splice(1, 1);
      },
      (v: AssistantTurnRequest) => {
        [v.turns[0], v.turns[1]] = [v.turns[1], v.turns[0]];
      },
      (v: AssistantTurnRequest) => {
        v.turns[2].attempts[0].prefix = v.turns[1].attempts[0].prefix;
      },
      (v: AssistantTurnRequest) => {
        v.turns[0].attempts[0].prefix = null;
        v.turns[0].attempts[0].state = 'failed';
      },
      (v: AssistantTurnRequest) => {
        v.contextReceipt = 'invalid';
      },
    ]) {
      const copy = structuredClone(value);
      mutate(copy);
      expect(verify(copy)).toMatchObject({ ok: true, shareable: false });
    }
    expect(
      verifyTurnTranscript(new TurnReceipts(key, 18, context), context, value, 2, compatibility)
    ).toMatchObject({ ok: true, shareable: false });
    expect(verify(value, 1)).toMatchObject({ ok: true, shareable: false });
  });

  it('permits branching from older clean evidence only after private descendants are omitted', () => {
    const value = append(request());
    const clean = structuredClone(value);
    append(value, 'private answer');
    delete value.turns.at(-1)!.attempts[0].prefix!.receipt;
    expect(verify(value)).toMatchObject({ ok: true, shareable: false });
    expect(verify(clean)).toMatchObject({ ok: true, shareable: true });
  });

  it('preserves current canonical selectors and bounded admission on every mode', () => {
    expect(verify({ ...request(), chapter: 999 })).toEqual({
      ok: false,
      error: { code: 'context_changed', retryable: false },
    });
    expect(verify({ ...request(), extra: true })).toEqual({
      ok: false,
      error: { code: 'invalid_request', retryable: false },
    });
    expect(
      verifyTurnTranscript(receipts, { ...context, epoch: 'next' }, request(), 2, compatibility)
    ).toEqual({ ok: false, error: { code: 'context_changed', retryable: false } });
  });
});

it('verifies current-format golden receipts and incremental snapshots with exact text binding', () => {
  expect(
    receipts.verifyPrefix(
      { ...golden.prefix, receipt: golden.prefixToken },
      receipts.briefingBinding()
    )
  ).toBe(true);
  const binding = receipts.briefingBinding();
  const signer = receipts.prefixSigner(binding);
  let markdown = '';
  const oldSnapshots: Array<{
    markdown: string;
    sequence: number;
    complete: boolean;
    receipt: string;
  }> = [];
  for (const part of ['a', '\uD83D', '\uDE00', '\u0000', '\uD800']) {
    markdown += part;
    signer.append(part);
    const prefix = {
      markdown,
      sequence: oldSnapshots.length + 1,
      complete: false,
      receipt: signer.receipt(oldSnapshots.length + 1, false),
    };
    expect(receipts.verifyPrefix(prefix, binding)).toBe(true);
    expect(receipts.verify(prefix.receipt)).toMatchObject({
      outputDigestAlgorithm: 'sha256-utf16le-v1',
      outputDigest: createHash('sha256')
        .update('fluent-turn-v1:output:utf16le-v1\0')
        .update(Buffer.from(markdown, 'utf16le'))
        .digest('hex'),
    });
    expect(receipts.verifyPrefix({ ...prefix, markdown: `${markdown}x` }, binding)).toBe(false);
    oldSnapshots.push(prefix);
  }
  // UTF-8 replacement would collapse these distinct JS strings; the new digest does not.
  expect(
    receipts.verifyPrefix(
      { ...oldSnapshots.at(-1)!, markdown: `${markdown.slice(0, -1)}\uFFFD` },
      binding
    )
  ).toBe(false);
  signer.replace('');
  signer.append('replacement');
  expect(
    receipts.verifyPrefix(
      { markdown: 'replacement', sequence: 6, complete: true, receipt: signer.receipt(6, true) },
      binding
    )
  ).toBe(true);
  for (const prefix of oldSnapshots) expect(receipts.verifyPrefix(prefix, binding)).toBe(true);
  const token = signer.receipt(6, true);
  const [payload, mac] = token.split('.');
  const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  delete decoded.outputDigestAlgorithm;
  const altered = Buffer.from(JSON.stringify(decoded)).toString('base64url');
  expect(receipts.verify(`${altered}.${mac}`)).toBeNull();
});
