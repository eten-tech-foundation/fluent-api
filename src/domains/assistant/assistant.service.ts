import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';

import type { Result } from '@/lib/types';

import { ok } from '@/lib/types';

import type { BriefingEvent } from './assistant.client';
import type { AssistantError, PublicBriefingEvent } from './assistant.types';

import {
  assistantLanguageConfigurationFailure,
  loadAssistantConfig,
  publicLanguages,
  resolveGrounding,
  selectOutputLanguage,
} from './assistant.config';
import { resolveTurnContext } from './assistant.context';
import { coordinateAssistantGeneration } from './assistant.coordinator';
import { signBriefingDelivery } from './assistant.delivery';
import { createAssistantClient, releasePrivateGeneration } from './assistant.generation';
import {
  createBriefingGenerationInput,
  generationInputFingerprint,
  providerRequest,
} from './assistant.generation-input';
import { btUserId, SHARED_ASSISTANT_ACTIONS, WIDGET_CONTRACT_VERSION } from './assistant.prompt';
import * as repo from './assistant.repository';
import { assistantBriefingRequestSchema, assistantFailure } from './assistant.types';
import { boundedAssistantEvents } from './lib/output';

interface AssistantLogger {
  info: (data: unknown, message: string) => void;
  warn: (data: unknown, message: string) => void;
}
interface CreateBriefingInput {
  projectId: number;
  userId: number;
  body: unknown;
  signal: AbortSignal;
  logger: AssistantLogger;
}
type BriefingServiceResult = Result<
  { events: AsyncGenerator<PublicBriefingEvent> },
  AssistantError
>;

export async function getAssistantLanguages(projectId: number, persisted?: string) {
  const config = loadAssistantConfig();
  if (!config)
    return assistantFailure(
      assistantLanguageConfigurationFailure()?.code ?? 'temporarily_unavailable'
    );
  const sourceLanguage = await repo.findProjectSourceLanguage(projectId);
  return ok({
    languages: publicLanguages(config),
    defaultLanguage: selectOutputLanguage(config, sourceLanguage, persisted),
    englishFallback: 'en' as const,
  });
}

function completeEvent(
  event: Extract<BriefingEvent, { type: 'briefing_complete' }>,
  metadata: { operationVersion: string; cacheEpoch: string; outputLanguage: string },
  cacheHit: boolean
): PublicBriefingEvent {
  return { ...event, ...metadata, outputContractVersion: WIDGET_CONTRACT_VERSION, cacheHit };
}

export async function createPassageBriefing(
  input: CreateBriefingInput
): Promise<BriefingServiceResult> {
  const config = loadAssistantConfig();
  if (!config)
    return assistantFailure(
      assistantLanguageConfigurationFailure()?.code ?? 'temporarily_unavailable'
    );
  const parsed = assistantBriefingRequestSchema.safeParse(input.body);
  if (!parsed.success) return assistantFailure('invalid_request');
  if (!Object.hasOwn(config.languages, parsed.data.outputLanguage))
    return assistantFailure('unsupported_language');
  const language = config.languages[parsed.data.outputLanguage];
  const grounding = resolveGrounding(language, parsed.data.grounding);
  if (!grounding) return assistantFailure('unsupported_language');
  const attemptId = crypto.randomUUID();
  let passage;
  try {
    passage = await repo.resolveCanonicalPassage({
      projectId: input.projectId,
      bookCode: parsed.data.bookCode,
      chapter: parsed.data.chapter,
      activeVerse: parsed.data.activeVerse,
    });
  } catch (error) {
    input.logger.warn(
      {
        err: error,
        operationId: attemptId,
        projectId: input.projectId,
        bookCode: parsed.data.bookCode,
        chapter: parsed.data.chapter,
        activeVerse: parsed.data.activeVerse,
      },
      'Assistant canonical passage resolution failed'
    );
    return assistantFailure('temporarily_unavailable');
  }
  if (!passage) return assistantFailure('invalid_request');
  const sharedCache = !parsed.data.ignore_cache;
  const generationInput = createBriefingGenerationInput({
    operationVersion: config.operationVersion,
    language,
    resourceLanguage: grounding.resourceLanguage,
    groundingInstruction: grounding.instruction,
    sourceBible: passage.sourceBible,
    sourceLanguageCode: passage.sourceLanguageCode,
    verses: passage.verses,
    actions: sharedCache ? SHARED_ASSISTANT_ACTIONS : parsed.data.actions,
    maxOutputBytes: config.budgets.maxOutputBytes,
    cacheEpoch: config.cacheEpoch,
  });
  if (Buffer.byteLength(generationInput.message) > config.budgets.maxInputBytes)
    return assistantFailure('context_too_large');
  const context = resolveTurnContext({
    projectId: input.projectId,
    passage,
    config,
    outputLanguage: parsed.data.outputLanguage,
    resourceLanguage: grounding.resourceLanguage,
    groundingInstruction: grounding.instruction,
  });
  const contextHash = createHash('sha256')
    .update(
      JSON.stringify({
        projectId: input.projectId,
        references: passage.verses.map((verse) => [verse.bookCode, verse.chapter, verse.verse]),
        outputLanguage: parsed.data.outputLanguage,
        grounding: parsed.data.grounding ?? 'configured',
        operationVersion: config.operationVersion,
      })
    )
    .digest('hex');
  const startedAt = Date.now();
  input.logger.info({ attemptId, contextHash }, 'Assistant briefing started');
  let terminalLogged = false;
  const logTerminal = (event: BriefingEvent | { type: 'detached' }) => {
    if (terminalLogged) return;
    terminalLogged = true;
    input.logger.info(
      {
        attemptId,
        contextHash,
        outcome: event.type,
        ...(event.type === 'briefing_error' ? { failureCode: event.code } : {}),
        durationMs: Date.now() - startedAt,
      },
      'Assistant briefing finished'
    );
  };
  input.signal.addEventListener('abort', () => logTerminal({ type: 'detached' }), { once: true });
  const metadata = {
    operationVersion: config.operationVersion,
    cacheEpoch: config.cacheEpoch,
    outputLanguage: parsed.data.outputLanguage,
  };
  const started = {
    type: 'briefing_started',
    attemptId,
    operationVersion: config.operationVersion,
    cacheEpoch: config.cacheEpoch,
    outputContractVersion: WIDGET_CONTRACT_VERSION,
    references: passage.verses.map((verse) => `${verse.bookCode} ${verse.chapter}:${verse.verse}`),
  } as const;
  const coordinated = await coordinateAssistantGeneration({
    mode: sharedCache ? 'shared' : 'full-bypass',
    canonical: generationInput,
    privateInput: generationInput,
    userId: input.userId,
    signal: input.signal,
    source: (generation, signal) =>
      boundedAssistantEvents(
        createAssistantClient(config, input.logger.warn.bind(input.logger)).stream(
          providerRequest(generation, btUserId(input.userId)),
          signal
        ),
        config.budgets,
        input.logger.warn.bind(input.logger),
        signal
      ),
    warn: (reason) =>
      input.logger.warn(
        { attemptId },
        reason === 'incompatible'
          ? 'Assistant briefing cached artifact incompatible'
          : 'Assistant briefing cache unavailable'
      ),
  });
  if (!coordinated.ok) return coordinated;
  const { events, cacheHit, releasePrivate } = coordinated.data;
  const publicEvents = (async function* () {
    try {
      yield started;
      for await (const event of events) {
        yield event.type === 'briefing_complete' ? completeEvent(event, metadata, cacheHit) : event;
        if (event.type === 'briefing_complete' || event.type === 'briefing_error')
          logTerminal(event);
      }
    } finally {
      if (input.signal.aborted) logTerminal({ type: 'detached' });
    }
  })();
  const delivery = signBriefingDelivery(
    publicEvents,
    input.userId,
    context,
    generationInputFingerprint(coordinated.data.generationInput),
    sharedCache
  );
  return ok({
    events: releasePrivate
      ? releasePrivateGeneration(delivery, releasePrivate, input.signal)
      : delivery,
  });
}
