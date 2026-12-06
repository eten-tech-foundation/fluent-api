import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import env from '@/env';

import type { MockBtInstance } from './assistant.route.test-fixtures';

import * as receiptsModule from './assistant.receipts';
import {
  assistantRouteMocks,
  authenticate,
  resetAssistantRouteTestFixture,
} from './assistant.route.test-fixtures';
import {
  turnRouteKey as key,
  turnRoutePassage as passage,
  turnRouteRequest as request,
} from './assistant.turn.route.fixtures';
import { assistantTurnEventSchema } from './assistant.turn.types';
import * as cache from './cache/assistant-cache.repository';

const { BtServantClient } = assistantRouteMocks;

function post(body: unknown, signal?: AbortSignal) {
  return assistantRouteMocks.server.request('/projects/7/assistant/turns', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    signal,
  });
}
async function events(response: Response) {
  expect(response.status).toBe(200);
  const wire = await response.text();
  const ids = wire
    .split('\n')
    .filter((line) => line.startsWith('id: '))
    .map((line) => Number(line.slice(4)));
  expect(ids).toEqual(ids.map((_, index) => index + 1));
  return wire
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => assistantTurnEventSchema.parse(JSON.parse(line.slice(6))));
}
beforeEach(async () => {
  await resetAssistantRouteTestFixture();
  authenticate();
  vi.spyOn(receiptsModule, 'loadReceiptKey').mockReturnValue(key);
  vi.mocked(assistantRouteMocks.resolveCanonicalPassage).mockResolvedValue(passage);
  vi.mocked(cache.findCompletedArtifact).mockResolvedValue(null);
  vi.mocked(cache.publishCompletedArtifact).mockResolvedValue(true);
  env.ASSISTANT_HISTORY_WINDOW = undefined;
});
afterEach(() => vi.restoreAllMocks());

it.each([false, true])(
  'private %s cache hit/miss never restores sharing, and private catalogs can evolve',
  async (hit) => {
    const body = request();
    body.dont_cache = true;
    body.actions = [
      { type: 'private_one', purpose: 'First private action', template: '{{private_one|TEXT}}' },
    ];
    if (hit)
      vi.mocked(cache.findCompletedArtifact).mockResolvedValue({
        cacheKey: 'a'.repeat(64),
        markdown: 'brief',
        cacheEpoch: '1',
        outputContractVersion: 'fluent-widgets-v1',
      });
    const first = await events(await post(body));
    const terminal = first.at(-1)!;
    expect(terminal.type).toBe('turn_complete');
    if (terminal.type !== 'turn_complete') throw new Error('Expected completion');
    expect(terminal.receipt).toBeUndefined();
    body.turns.push({
      turnId: body.submission.turnId,
      input: body.submission.input,
      selectedAttemptId: body.submission.attemptId,
      attempts: [
        {
          attemptId: body.submission.attemptId,
          operationId: terminal.operationId,
          state: 'complete',
          prefix: { markdown: 'brief', sequence: terminal.sequence, complete: true },
        },
      ],
    });
    body.submission = {
      kind: 'new',
      turnId: 'next',
      attemptId: 'next',
      input: { text: 'Later button', origin: 'suggested_question' },
    };
    body.dont_cache = false; // Even a modified client cannot attach private descendants to clean proof.
    body.actions = [
      { type: 'private_two', purpose: 'Evolved private action', template: '{{private_two|TEXT}}' },
    ];
    vi.mocked(cache.findCompletedArtifact).mockResolvedValue(null);
    const next = await events(await post(body));
    expect(next.at(-1)?.type).toBe('turn_complete');
    expect(next.every((event) => !('receipt' in event))).toBe(true);
    expect(cache.publishCompletedArtifact).not.toHaveBeenCalled();
    const instance = vi.mocked(BtServantClient).mock.results.at(-1)!.value as MockBtInstance;
    expect(instance.stream.mock.calls[0][0].message).toContain('private_two');
  }
);

it('logs canonical resolution failure with safe selectors and a correlation ID', async () => {
  const error = new Error('database resolution failed');
  vi.mocked(assistantRouteMocks.resolveCanonicalPassage).mockRejectedValue(error);
  const response = await post(request());
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ code: 'temporarily_unavailable', retryable: true });
  expect(assistantRouteMocks.logger.warn).toHaveBeenCalledWith(
    {
      err: error,
      operationId: expect.any(String),
      projectId: 7,
      bookCode: request().bookCode,
      chapter: request().chapter,
      activeVerse: request().activeVerse,
    },
    'Assistant canonical passage resolution failed'
  );
  expect(cache.findCompletedArtifact).not.toHaveBeenCalled();
  expect(BtServantClient).not.toHaveBeenCalled();
});
