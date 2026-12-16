import { Buffer } from 'node:buffer';

import type { Result } from '@/lib/types';

import env from '@/env';
import { ok } from '@/lib/types';

import type { AssistantServiceError } from './assistant.types';

import {
  assistantLanguageConfigurationFailure,
  loadAssistantConfig,
  resolveGrounding,
} from './assistant.config';
import { resolveTurnContext } from './assistant.context';
import { coordinateAssistantGeneration } from './assistant.coordinator';
import { createAssistantClient, releasePrivateGeneration } from './assistant.generation';
import { generationInputFingerprint, providerRequest } from './assistant.generation-input';
import { btUserId } from './assistant.prompt';
import { loadReceiptKey, TurnReceipts } from './assistant.receipts';
import * as repo from './assistant.repository';
import { verifyTurnTranscript } from './assistant.transcript';
import { deliverTurn } from './assistant.turn.delivery';
import {
  assistantTurnRequestSchema,
  historyWindowSchema,
  TURN_LIMITS,
} from './assistant.turn.types';
import { assistantFailure } from './assistant.types';
import { boundedAssistantEvents } from './lib/output';

interface TurnInput {
  projectId: number;
  userId: number;
  body: unknown;
  signal: AbortSignal;
  logger: { warn: (data: unknown, message: string) => void };
}

export async function createPassageTurn(
  input: TurnInput
): Promise<Result<{ events: ReturnType<typeof deliverTurn> }, AssistantServiceError>> {
  const fail = assistantFailure;
  const parsed = assistantTurnRequestSchema.safeParse(input.body);
  if (!parsed.success) return fail('invalid_request');
  const config = loadAssistantConfig();
  if (!config)
    return fail(assistantLanguageConfigurationFailure()?.code ?? 'temporarily_unavailable');
  const key = loadReceiptKey();
  // Five pairs was measured on staging; operators must match deployment configuration.
  const windowSetting = env.ASSISTANT_HISTORY_WINDOW ?? '5';
  const historyWindow = /^\d+$/.test(windowSetting) ? Number(windowSetting) : Number.NaN;
  if (!key || !historyWindowSchema.safeParse(historyWindow).success)
    return fail('temporarily_unavailable');
  const request = parsed.data;
  if (!Object.hasOwn(config.languages, request.outputLanguage)) return fail('unsupported_language');
  const grounding = resolveGrounding(config.languages[request.outputLanguage], request.grounding);
  if (!grounding) return fail('unsupported_language');
  const operationId = crypto.randomUUID();
  let passage;
  try {
    passage = await repo.resolveCanonicalPassage({
      projectId: input.projectId,
      bookCode: request.bookCode,
      chapter: request.chapter,
      activeVerse: request.activeVerse,
    });
  } catch (error) {
    input.logger.warn(
      {
        err: error,
        operationId,
        projectId: input.projectId,
        bookCode: request.bookCode,
        chapter: request.chapter,
        activeVerse: request.activeVerse,
      },
      'Assistant canonical passage resolution failed'
    );
    return fail('temporarily_unavailable');
  }
  if (!passage) return fail('context_changed');
  const context = resolveTurnContext({
    projectId: input.projectId,
    passage,
    config,
    outputLanguage: request.outputLanguage,
    resourceLanguage: grounding.resourceLanguage,
    groundingInstruction: grounding.instruction,
  });
  if (!context) return fail('context_too_large');
  const budgets = {
    ...config.budgets,
    maxFrameBytes: Math.min(config.budgets.maxFrameBytes, TURN_LIMITS.frameBytes),
    connectMs: Math.min(config.budgets.connectMs, TURN_LIMITS.connectMs),
    idleMs: Math.min(config.budgets.idleMs, TURN_LIMITS.idleMs),
    totalMs: Math.min(config.budgets.totalMs, TURN_LIMITS.totalMs),
    maxOutputBytes: Math.min(config.budgets.maxOutputBytes, TURN_LIMITS.outputBytes),
  };
  const receipts = new TurnReceipts(key, input.userId, context);
  const verified = verifyTurnTranscript(receipts, context, request, historyWindow, {
    cacheEpoch: config.cacheEpoch,
    maxOutputBytes: budgets.maxOutputBytes,
  });
  if (!verified.ok) return verified;
  if (Buffer.byteLength(verified.projection.generationInput.message) > config.budgets.maxInputBytes)
    return fail('context_too_large');
  const coordinated = await coordinateAssistantGeneration({
    mode: verified.shareable ? 'shared' : 'completed-read-private-miss',
    canonical: verified.cachedProjection.generationInput,
    privateInput: verified.projection.generationInput,
    userId: input.userId,
    signal: input.signal,
    source: (generation, signal) =>
      boundedAssistantEvents(
        createAssistantClient(config, input.logger.warn.bind(input.logger), budgets).stream(
          providerRequest(generation, btUserId(input.userId)),
          signal
        ),
        budgets,
        input.logger.warn.bind(input.logger),
        signal
      ),
    warn: () => input.logger.warn({ operationId }, 'Assistant turn cache unavailable'),
  });
  if (!coordinated.ok) return coordinated;
  const { events, generationInput, releasePrivate } = coordinated.data;
  const deliveryVerified = {
    ...verified,
    projection: { ...verified.projection, generationInput },
    binding: { ...verified.binding, projectionDigest: generationInputFingerprint(generationInput) },
  };
  const delivery = deliverTurn(events, receipts, deliveryVerified, operationId, input.signal);
  return ok({
    events: releasePrivate
      ? releasePrivateGeneration(delivery, releasePrivate, input.signal)
      : delivery,
  });
}
