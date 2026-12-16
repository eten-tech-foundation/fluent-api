import { Buffer } from 'node:buffer';

import type { AssistantError } from './assistant.types';

import { ASSISTANT_SAFETY_LIMITS, boundedAssistantEvents } from './lib/output';

export type BriefingFailureCode = AssistantError['code'];

export type BriefingEvent =
  | { type: 'briefing_delta'; delta: string }
  | { type: 'briefing_replace'; markdown: string }
  | { type: 'briefing_complete'; markdown: string }
  | { type: 'briefing_error'; code: BriefingFailureCode; retryable: boolean; retryAfter?: number };

export interface BtHistoryPair {
  user_message: string;
  assistant_response: string;
}

interface ClientOptions {
  baseUrl: string;
  engineKey: string;
  org: string;
  connectMs: number;
  idleMs: number;
  totalMs: number;
  maxOutputBytes: number;
  maxRetainedBytes?: number;
  maxFrameBytes: number;
  fetch?: typeof globalThis.fetch;
  warn?: (data: unknown, message: string) => void;
}

const VALID_ACTIVITY_EVENTS = new Set([
  'status',
  'progress',
  'retract',
  'tool_use',
  'tool_result',
  'keepalive',
  'complete',
  'error',
]);
const MAX_LOGGED_EVENT_TYPE_BYTES = 64;

export function boundedEventType(value: string): string {
  if (Buffer.byteLength(value) <= MAX_LOGGED_EVENT_TYPE_BYTES) return value;
  let prefix = '';
  for (const codePoint of value) {
    if (Buffer.byteLength(prefix + codePoint) > MAX_LOGGED_EVENT_TYPE_BYTES - 3) break;
    prefix += codePoint;
  }
  return `${prefix}...`;
}

function failure(
  code: BriefingFailureCode,
  retryable: boolean,
  retryAfter?: number
): BriefingEvent {
  return {
    type: 'briefing_error',
    code,
    retryable,
    ...(retryAfter !== undefined ? { retryAfter } : {}),
  };
}

function parseRetryAfter(value: string | null): number | undefined {
  if (value === null) return undefined;
  const normalized = value.trim();
  if (/^[+-]?\d+(?:\.\d+)?$/.test(normalized)) {
    if (!/^\d+$/.test(normalized)) return undefined;
    const seconds = Number(normalized);
    return Number.isFinite(seconds) ? seconds : undefined;
  }
  const timestamp = Date.parse(normalized);
  if (!Number.isFinite(timestamp)) return undefined;
  return Math.max(0, Math.ceil((timestamp - Date.now()) / 1000));
}

export class BtServantClient {
  constructor(private readonly options: ClientOptions) {}

  stream(
    request: {
      userId: string;
      message: string;
      responseLanguageHint: string;
      history?: BtHistoryPair[];
    },
    signal?: AbortSignal
  ): AsyncGenerator<BriefingEvent> {
    return boundedAssistantEvents(
      this.read(request, signal),
      {
        maxOutputBytes: this.options.maxOutputBytes,
        maxRetainedBytes: this.options.maxRetainedBytes ?? ASSISTANT_SAFETY_LIMITS.retainedBytes,
      },
      this.options.warn,
      signal
    );
  }

  private async *read(
    request: {
      userId: string;
      message: string;
      responseLanguageHint: string;
      history?: BtHistoryPair[];
    },
    signal?: AbortSignal
  ): AsyncGenerator<BriefingEvent> {
    if (signal?.aborted) return;
    const fetcher = this.options.fetch ?? fetch;
    const controller = new AbortController();
    let subscriberCancelled = false;
    let deadlineExpired = false;
    let terminal = false;
    const abortForSubscriber = () => {
      subscriberCancelled = true;
      controller.abort();
    };
    const abortForDeadline = () => {
      if (terminal || subscriberCancelled) return;
      deadlineExpired = true;
      controller.abort();
    };
    signal?.addEventListener('abort', abortForSubscriber, { once: true });
    const total = setTimeout(abortForDeadline, this.options.totalMs);
    const connect = setTimeout(abortForDeadline, this.options.connectMs);
    let idle: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await fetcher(`${this.options.baseUrl}/api/v1/chat/stream`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.options.engineKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          client_id: 'fluent-passage-briefing',
          user_id: request.userId,
          message_type: 'text',
          org: this.options.org,
          message: request.message,
          history: request.history ?? [],
          suppress_welcome: true,
          suppress_memory: true,
          response_language_hint: request.responseLanguageHint,
        }),
        signal: controller.signal,
      });
      clearTimeout(connect);
      if (subscriberCancelled) return;
      if (deadlineExpired) {
        terminal = true;
        yield failure('timed_out', true);
        return;
      }
      if (!response.ok || !response.body) {
        terminal = true;
        const retryAfter = parseRetryAfter(response.headers.get('retry-after'));
        yield response.status === 429
          ? failure('rate_limited', true, retryAfter)
          : failure('temporarily_unavailable', true);
        return;
      }
      const decoder = new TextDecoder();
      let tail = '';
      let pending = '';
      let frameParts: string[] = [];
      let bufferBytes = 0;
      let previousWasCr = false;
      let accumulated = '';
      idle = setTimeout(abortForDeadline, this.options.idleMs);
      for await (const bytes of response.body as unknown as AsyncIterable<Uint8Array>) {
        if (subscriberCancelled) return;
        if (deadlineExpired) {
          terminal = true;
          yield failure('timed_out', true);
          return;
        }
        // Normalize SSE line endings while remembering a CR across network chunks.
        let normalized = '';
        for (const character of decoder.decode(bytes, { stream: true })) {
          if (character === '\n' && previousWasCr) {
            previousWasCr = false;
            continue;
          }
          normalized += character === '\r' ? '\n' : character;
          previousWasCr = character === '\r';
        }
        let buffer = tail + normalized;
        bufferBytes += Buffer.byteLength(normalized);
        const frames: string[] = [];
        let boundary = buffer.indexOf('\n\n');
        while (boundary >= 0) {
          const frame = frameParts.join('') + pending + buffer.slice(0, boundary);
          frameParts = [];
          pending = '';
          frames.push(frame);
          bufferBytes -= Buffer.byteLength(frame) + 2;
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf('\n\n');
        }
        pending += buffer.slice(0, Math.max(0, buffer.length - 1));
        tail = buffer.slice(-1);
        if (pending.length >= 16384) {
          frameParts.push(pending);
          pending = '';
        }
        if (bufferBytes > this.options.maxFrameBytes) {
          terminal = true;
          controller.abort();
          yield failure('malformed_upstream_response', false);
          return;
        }
        for (const frame of frames) {
          if (subscriberCancelled) return;
          if (deadlineExpired) {
            terminal = true;
            yield failure('timed_out', true);
            return;
          }
          if (Buffer.byteLength(frame) > this.options.maxFrameBytes) {
            terminal = true;
            controller.abort();
            yield failure('malformed_upstream_response', false);
            return;
          }
          const data = frame
            .split(/\n/)
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trimStart())
            .join('\n');
          if (!data) {
            if (frame.split('\n').some((line) => line.trim() && !line.startsWith(':')))
              this.options.warn?.({ reason: 'missing_data' }, 'Assistant upstream frame skipped');
            continue;
          }
          let event: unknown;
          try {
            event = JSON.parse(data);
          } catch {
            terminal = true;
            yield failure('malformed_upstream_response', false);
            return;
          }
          if (!event || typeof event !== 'object' || !('type' in event)) {
            terminal = true;
            yield failure('malformed_upstream_response', false);
            return;
          }
          const eventRecord = event as Record<string, unknown>;
          if (typeof eventRecord.type !== 'string') {
            terminal = true;
            yield failure('malformed_upstream_response', false);
            return;
          }
          if (!VALID_ACTIVITY_EVENTS.has(eventRecord.type))
            this.options.warn?.(
              { eventType: boundedEventType(eventRecord.type) },
              'Assistant upstream event unsupported'
            );
          if (eventRecord.type === 'progress' && typeof eventRecord.text !== 'string')
            this.options.warn?.(
              { eventType: boundedEventType(eventRecord.type), textType: typeof eventRecord.text },
              'Assistant upstream progress skipped'
            );
          const isValidActivity = VALID_ACTIVITY_EVENTS.has(eventRecord.type);
          if (isValidActivity) {
            clearTimeout(idle);
            idle = setTimeout(abortForDeadline, this.options.idleMs);
          }
          if (eventRecord.type === 'progress' && typeof eventRecord.text === 'string') {
            accumulated += eventRecord.text;
            if (subscriberCancelled) return;
            if (deadlineExpired) {
              terminal = true;
              yield failure('timed_out', true);
              return;
            }
            yield { type: 'briefing_delta', delta: eventRecord.text };
          } else if (eventRecord.type === 'retract') {
            this.options.warn?.(
              {
                provider: 'bt-servant',
                reportedChars: typeof eventRecord.chars === 'number' ? eventRecord.chars : null,
                iterationValid: Number.isSafeInteger(eventRecord.iteration),
                utf16CodeUnits: accumulated.length,
                unicodeCodePoints: [...accumulated].length,
                utf8Bytes: Buffer.byteLength(accumulated),
              },
              'Assistant upstream retract'
            );
            accumulated = '';
            yield { type: 'briefing_replace', markdown: '' };
          } else if (eventRecord.type === 'complete') {
            const responseRecord =
              eventRecord.response && typeof eventRecord.response === 'object'
                ? (eventRecord.response as Record<string, unknown>)
                : undefined;
            const responses = responseRecord?.responses;
            const final =
              Array.isArray(responses) && responses.every((value) => typeof value === 'string')
                ? responses.join('\n')
                : null;
            terminal = true;
            if (typeof final !== 'string' || !final.trim()) {
              yield failure('malformed_upstream_response', false);
            } else {
              if (subscriberCancelled) return;
              if (deadlineExpired) {
                yield failure('timed_out', true);
                return;
              }
              yield { type: 'briefing_complete', markdown: final };
            }
            return;
          } else if (eventRecord.type === 'error') {
            terminal = true;
            yield failure('temporarily_unavailable', true);
            return;
          }
        }
      }
      if (!terminal && !subscriberCancelled) {
        terminal = true;
        yield deadlineExpired
          ? failure('timed_out', true)
          : failure('malformed_upstream_response', false);
      }
    } catch {
      if (subscriberCancelled || terminal) return;
      terminal = true;
      yield failure(deadlineExpired ? 'timed_out' : 'temporarily_unavailable', true);
    } finally {
      clearTimeout(connect);
      clearTimeout(total);
      if (idle) clearTimeout(idle);
      signal?.removeEventListener('abort', abortForSubscriber);
    }
  }
}
