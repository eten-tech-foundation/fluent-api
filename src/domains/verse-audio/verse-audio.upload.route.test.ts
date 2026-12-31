import { beforeEach, describe, expect, it, vi } from 'vitest';

import { isAudioStorageAvailable } from '@/lib/audio-storage';
import { ok } from '@/lib/types';
import { server } from '@/server/server';

import type { UploadTurnContext } from './verse-audio.types';

import * as rangeAudioService from './verse-audio.range.service';
import * as verseAudioService from './verse-audio.service';
import { recordWithUrl } from './verse-audio.test-fixtures';
import './verse-audio.range.route';
import './verse-audio.route';

vi.mock('@/lib/audio-storage', () => ({
  isAudioStorageAvailable: vi.fn(() => true),
}));

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock('@/lib/auth', () => ({
  auth: {
    api: { getSession: vi.fn() },
    handler: vi.fn(),
  },
}));

// Stub global authenticate so this suite does not need vi.mock('@/db') (FA-L7).
vi.mock('@/middlewares/authenticate', async () => {
  const { createMiddleware } = await import('hono/factory');
  return {
    authenticate: createMiddleware(async (c, next) => {
      c.set('user', {
        id: 1,
        email: 'translator@example.com',
        status: 'verified',
        grants: [
          {
            orgId: 1,
            projectId: 1,
            permissions: new Set(['content:update', 'project:view']),
          },
        ],
      });
      await next();
    }),
  };
});

const TURN: UploadTurnContext = {
  assignment: {
    organizationId: 1,
    projectId: 1,
    assignedUserId: 99,
    peerCheckerId: null,
    status: 'draft',
  },
  stages: [],
  uploaderHasTurn: false,
};

// The gate itself is covered in verse-audio-auth.middleware.test.ts; here it only
// hands the routes a turn, as it does for web and for mobile sending `mobileV2`.
vi.mock('./verse-audio-auth.middleware', async () => {
  const { createMiddleware } = await import('hono/factory');
  const allow = () => createMiddleware(async (_c, next) => next());
  return {
    requireReadVerseAudioAccess: allow,
    requireEditVerseAudioAccess: allow,
    requireResolveVerseAudioConflictAccess: allow,
    requireUploadVerseAudioAccess: () =>
      createMiddleware(async (c, next) => {
        c.set('verseAudioUploadTurn', TURN);
        await next();
      }),
  };
});

vi.mock('./verse-audio.service', () => ({
  uploadRecording: vi.fn(),
  getRecording: vi.fn(),
  getCurrentVersionToken: vi.fn(),
  listChapterRecordings: vi.fn(),
  resolveConflict: vi.fn(),
  deleteRecording: vi.fn(),
  deleteTake: vi.fn(),
}));

vi.mock('./verse-audio.range.service', () => ({
  uploadRangeRecording: vi.fn(),
}));

function audioForm() {
  const form = new FormData();
  form.append('file', new File(['abcd'], 'take.m4a', { type: 'audio/mp4' }));
  return form;
}

describe('upload routes hand the turn to the upload rule (#552)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isAudioStorageAvailable).mockReturnValue(true);
    vi.mocked(verseAudioService.uploadRecording).mockResolvedValue(ok(recordWithUrl));
    vi.mocked(rangeAudioService.uploadRangeRecording).mockResolvedValue(ok(recordWithUrl));
  });

  it('PUT /verse-audio/{projectUnitId}/{bibleTextId} forwards the turn', async () => {
    const res = await server.request('/verse-audio/1/10', { method: 'PUT', body: audioForm() });

    expect(res.status).toBe(200);
    expect(verseAudioService.uploadRecording).toHaveBeenCalledWith(
      expect.objectContaining({ turn: TURN })
    );
  });

  it('PUT /verse-audio/{projectUnitId}/range forwards the turn', async () => {
    const form = audioForm();
    form.append('granularity', 'pericope');
    form.append('bibleTextId', '10');
    form.append('startChapter', '1');
    form.append('startVerse', '1');
    form.append('endChapter', '1');
    form.append('endVerse', '5');

    const res = await server.request('/verse-audio/1/range', { method: 'PUT', body: form });

    expect(res.status).toBe(200);
    expect(rangeAudioService.uploadRangeRecording).toHaveBeenCalledWith(
      expect.objectContaining({ turn: TURN })
    );
  });
});
