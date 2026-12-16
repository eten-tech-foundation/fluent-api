import { Buffer } from 'node:buffer';

import { ok } from '@/lib/types';

import type { BriefingEvent } from './assistant.client';
import type { AssistantGenerationInput } from './assistant.generation-input';
import type { CompletedAssistantArtifact } from './cache/assistant-cache.repository';

import {
  beginGenerationCacheLookup,
  findInFlightGeneration,
  installOrJoinGeneration,
  removeInFlightGeneration,
} from './assistant.cache';
import { acquireGeneration } from './assistant.generation';
import { generationInputFingerprint } from './assistant.generation-input';
import { assistantFailure } from './assistant.types';
import * as repo from './cache/assistant-cache.repository';

interface CoordinationInput {
  mode: 'shared' | 'completed-read-private-miss' | 'full-bypass';
  canonical: AssistantGenerationInput;
  privateInput: AssistantGenerationInput;
  userId: number;
  signal: AbortSignal;
  source: (
    generation: AssistantGenerationInput,
    signal: AbortSignal
  ) => AsyncIterable<BriefingEvent>;
  warn: (reason?: 'incompatible') => void;
}

interface CoordinatedGeneration {
  events: AsyncIterable<BriefingEvent>;
  generationInput: AssistantGenerationInput;
  cacheHit: boolean;
  // The public delivery owns this lease, including its started event before source iteration.
  releasePrivate?: () => void;
}

function compatible(artifact: CompletedAssistantArtifact, generation: AssistantGenerationInput) {
  return (
    artifact.markdown.trim().length > 0 &&
    artifact.cacheEpoch === generation.cacheEpoch &&
    artifact.outputContractVersion === generation.outputConstraints.contractVersion &&
    Buffer.byteLength(artifact.markdown) <= generation.outputConstraints.maxBytes
  );
}

/** Endpoint authorization and exact provider-input construction must precede coordination.
 * Only shared mode can install/publish. A private source never sees a canonical publication key. */
export async function coordinateAssistantGeneration(input: CoordinationInput) {
  const shared = input.mode === 'shared';
  const cacheKey = generationInputFingerprint(input.canonical);
  let producer = shared ? findInFlightGeneration(cacheKey) : undefined;
  let completed: CompletedAssistantArtifact | null = null;
  let installed = false;
  if (!producer && input.mode !== 'full-bypass') {
    const releaseLookup = shared ? beginGenerationCacheLookup(cacheKey) : () => {};
    try {
      completed = await repo.findCompletedArtifact(cacheKey, input.signal);
      if (completed && !compatible(completed, input.canonical)) {
        input.warn('incompatible');
        completed = null;
      }
    } catch {
      input.warn();
    } finally {
      // No await between installation and releasing the lookup lease: stale reads must join
      // the retained completion rather than starting a duplicate generation.
      if (!completed && shared && !input.signal.aborted) {
        const result = installOrJoinGeneration(cacheKey);
        producer = result.producer;
        installed = result.installed;
      }
      releaseLookup();
    }
    repo.requestExpiredArtifactCleanup(input.warn);
  }
  if (completed) {
    const markdown = completed.markdown;
    return ok<CoordinatedGeneration>({
      generationInput: input.canonical,
      cacheHit: true,
      events: (async function* () {
        yield { type: 'briefing_delta', delta: markdown } as const;
        yield { type: 'briefing_complete', markdown } as const;
      })(),
    });
  }
  if (input.signal.aborted) return assistantFailure('temporarily_unavailable');
  if (!shared) {
    const releasePrivate = acquireGeneration(input.userId);
    if (!releasePrivate)
      return assistantFailure('generation_busy', { retryable: true, retryAfter: 1 });
    return ok<CoordinatedGeneration>({
      generationInput: input.privateInput,
      cacheHit: false,
      events: (async function* () {
        yield* input.source(input.privateInput, input.signal);
      })(),
      releasePrivate,
    });
  }
  if (!producer) return assistantFailure('temporarily_unavailable');
  const retained = producer;
  if (installed) {
    const release = acquireGeneration(input.userId);
    if (!release) {
      const failure = assistantFailure('generation_busy', { retryable: true, retryAfter: 1 });
      retained.publish({ type: 'briefing_error', ...failure.error });
      removeInFlightGeneration(cacheKey, retained, false);
      return failure;
    }
    const production = (async () => {
      let settled = false;
      try {
        for await (const event of input.source(input.canonical, retained.upstreamSignal)) {
          if (event.type === 'briefing_complete') {
            if (
              !compatible(
                {
                  cacheKey,
                  markdown: event.markdown,
                  cacheEpoch: input.canonical.cacheEpoch,
                  outputContractVersion: input.canonical.outputConstraints.contractVersion,
                },
                input.canonical
              )
            ) {
              retained.publish({
                type: 'briefing_error',
                code: 'malformed_upstream_response',
                retryable: false,
              });
              settled = true;
              return;
            }
            retained.beginCompletionWrite();
            try {
              await repo.publishCompletedArtifact(
                {
                  cacheKey,
                  markdown: event.markdown,
                  cacheEpoch: input.canonical.cacheEpoch,
                  outputContractVersion: input.canonical.outputConstraints.contractVersion,
                },
                retained.upstreamSignal
              );
            } catch {
              input.warn();
            }
            retained.finishCompletionWrite(event);
            settled = true;
            return;
          }
          if (!retained.publish(event) || event.type === 'briefing_error') {
            settled = true;
            return;
          }
        }
      } catch {
        retained.publish({
          type: 'briefing_error',
          code: 'temporarily_unavailable',
          retryable: true,
        });
        settled = true;
      } finally {
        if (!settled)
          retained.publish({
            type: 'briefing_error',
            code: 'malformed_upstream_response',
            retryable: false,
          });
        removeInFlightGeneration(cacheKey, retained);
        release();
      }
    })();
    retained.attachProduction(production);
  }
  return ok<CoordinatedGeneration>({
    generationInput: input.canonical,
    cacheHit: false,
    events: retained.subscribe(input.signal),
  });
}
