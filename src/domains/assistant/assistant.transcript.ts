import type { AssistantCompatibility } from './assistant.generation-input';
import type { TurnReceipts } from './assistant.receipts';
import type { AssistantTurnRequest, TurnContext } from './assistant.turn.types';

import { generationInputFingerprint } from './assistant.generation-input';
import { integrityDigest, visibleBranch } from './assistant.receipts';
import { projectVerifiedTurn } from './assistant.turn.prompt';
import { assistantTurnRequestSchema, turnContextSchema } from './assistant.turn.types';
import { assistantFailure } from './assistant.types';

/** Only authenticated unchanged clean history can authorize another shared publication.
 * Private history is bounded untrusted context; its old catalogs/receipts need no reconstruction. */
function cleanHistory(
  receipts: TurnReceipts,
  context: TurnContext,
  request: AssistantTurnRequest,
  historyWindow: number,
  compatibility: AssistantCompatibility
) {
  if (
    !request.contextReceipt ||
    !request.briefing.receipt ||
    receipts.verify(request.contextReceipt)?.kind !== 'context'
  )
    return null;
  const briefing = receipts.verify(request.briefing.receipt);
  if (
    briefing?.kind !== 'prefix' ||
    !receipts.verifyPrefix(request.briefing, receipts.briefingBinding(briefing.projectionDigest))
  )
    return null;
  let parent = visibleBranch(receipts.contextDigest, null, request.briefing);
  const parents: string[] = [];
  for (const [index, turn] of request.turns.entries()) {
    parents.push(parent);
    const historical = projectVerifiedTurn(
      context,
      {
        ...request,
        dont_cache: false,
        turns: request.turns.slice(0, index),
        submission: {
          kind: 'new',
          turnId: turn.turnId,
          attemptId: turn.selectedAttemptId,
          input: turn.input,
        },
      },
      historyWindow,
      compatibility
    );
    if (!historical.ok) return null;
    for (const attempt of turn.attempts) {
      if (
        !attempt.prefix ||
        !receipts.verifyPrefix(attempt.prefix, {
          operation: 'turn',
          parentDigest: parent,
          inputDigest: integrityDigest('input', turn.input),
          projectionDigest: generationInputFingerprint(historical.generationInput),
        })
      )
        return null;
    }
    const selected = turn.attempts.find((attempt) => attempt.attemptId === turn.selectedAttemptId)!;
    parent = visibleBranch(parent, turn.input, selected.prefix);
  }
  return request.submission.kind === 'retry' ? parents.at(-1)! : parent;
}

/** Call after endpoint authorization and fresh server-side passage resolution. */
export function verifyTurnTranscript(
  receipts: TurnReceipts | null,
  context: TurnContext,
  body: unknown,
  historyWindow: number,
  compatibility: AssistantCompatibility
) {
  if (!receipts) return assistantFailure('temporarily_unavailable');
  const parsed = assistantTurnRequestSchema.safeParse(body);
  if (!parsed.success) return assistantFailure('invalid_request');
  const request = parsed.data;
  const canonical = turnContextSchema.safeParse(context);
  if (!canonical.success) return assistantFailure('context_too_large');
  if (
    receipts.contextDigest !== integrityDigest('context', canonical.data) ||
    request.outputLanguage !== context.outputLanguage ||
    !context.verses.some(
      (verse) =>
        verse.bookCode === request.bookCode.toUpperCase() &&
        verse.chapter === request.chapter &&
        verse.verse === request.activeVerse
    )
  )
    return assistantFailure('context_changed');

  // dont_cache is an unconditional browser veto. Deliberately trust false for the current
  // input after clean-history verification; do NOT parse Markdown to prove a button click.
  // A modified client may share arbitrary current text, only under its exact provider input.
  const parent = request.dont_cache
    ? null
    : cleanHistory(receipts, context, request, historyWindow, compatibility);
  const shareable = parent !== null;
  const projection = projectVerifiedTurn(
    context,
    { ...request, dont_cache: !shareable },
    historyWindow,
    compatibility
  );
  if (!projection.ok) return projection;
  const cachedProjection = projectVerifiedTurn(
    context,
    { ...request, dont_cache: false },
    historyWindow,
    compatibility
  );
  if (!cachedProjection.ok) return cachedProjection;
  return {
    ok: true,
    request,
    shareable,
    projection,
    cachedProjection,
    binding: {
      operation: 'turn' as const,
      parentDigest: parent ?? integrityDigest('private-branch', null),
      inputDigest: integrityDigest('input', request.submission.input),
      projectionDigest: generationInputFingerprint(projection.generationInput),
    },
  } as const;
}
