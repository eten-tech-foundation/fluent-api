import { beforeEach, describe, expect, it, vi } from 'vitest';

import { isAudioStorageAvailable } from '@/lib/audio-storage';
import { server } from '@/server/server';

import * as verseAudioService from './verse-audio.service';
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

// Pass-through verse-audio auth: access is not what this suite is about.
vi.mock('./verse-audio-auth.middleware', async () => {
  const { createMiddleware } = await import('hono/factory');
  const allow = () =>
    createMiddleware(async (c, next) => {
      c.set('project', { id: 1, name: 'Test Project', organization: 1 });
      await next();
    });
  return {
    requireReadVerseAudioAccess: allow,
    requireEditVerseAudioAccess: allow,
    requireResolveVerseAudioConflictAccess: allow,
    requireUploadVerseAudioAccess: allow,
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

// A verse and a pericope that start on the same verse are two recordings (#554), so the two
// routes that name a recording by project unit and verse alone take an optional type.
describe('verse-audio routes: ?granularity= (#554)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isAudioStorageAvailable).mockReturnValue(true);
    vi.mocked(verseAudioService.getRecording).mockResolvedValue({ ok: true, data: {} } as never);
    vi.mocked(verseAudioService.deleteRecording).mockResolvedValue({
      ok: true,
      data: undefined,
    });
  });

  it.each([
    ['GET', 'pericope', 'getRecording'],
    ['GET', 'verse', 'getRecording'],
    ['DELETE', 'pericope', 'deleteRecording'],
    ['DELETE', 'verse', 'deleteRecording'],
  ] as const)('%s forwards granularity=%s to the service', async (method, granularity, fn) => {
    const res = await server.request(`/verse-audio/1/10?granularity=${granularity}`, { method });

    expect(res.status).toBe(200);
    expect(verseAudioService[fn]).toHaveBeenCalledWith(1, 10, granularity);
  });

  it.each(['GET', 'DELETE'])(
    '%s with no granularity leaves the choice to the service (verse, else pericope)',
    async (method) => {
      const res = await server.request('/verse-audio/1/10', { method });

      expect(res.status).toBe(200);
      const fn = method === 'GET' ? 'getRecording' : 'deleteRecording';
      expect(verseAudioService[fn]).toHaveBeenCalledWith(1, 10, undefined);
    }
  );

  it.each(['GET', 'DELETE'])(
    '%s rejects a granularity that is not verse or pericope',
    async (method) => {
      const res = await server.request('/verse-audio/1/10?granularity=chapter', { method });

      expect(res.status).toBe(400);
      expect(verseAudioService.getRecording).not.toHaveBeenCalled();
      expect(verseAudioService.deleteRecording).not.toHaveBeenCalled();
    }
  );
});
