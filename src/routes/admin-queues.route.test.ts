import type { Context, Next } from 'hono';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppBindings, Grant } from '@/lib/types';

import { PERMISSIONS } from '@/lib/permissions';
import { closeQueueDashboard } from '@/lib/queue-dashboard';
import { QUEUE_NAMES } from '@/lib/queue-names';
import { server } from '@/server/server';

import './admin-queues.route';

const mocks = vi.hoisted(() => ({
  dashboard: vi.fn(),
  closeDashboard: vi.fn(),
}));

vi.mock('@pg-boss/dashboard/handler', () => ({
  createDashboardHandler: () =>
    Object.assign((request: Request) => mocks.dashboard(request), {
      close: () => mocks.closeDashboard(),
    }),
}));

vi.mock('@/middlewares/authenticate', () => ({
  authenticate: async (c: Context<AppBindings>, next: Next) => {
    const identity = c.req.header('x-test-identity');
    if (identity) {
      const isSuperAdmin = identity.includes('superadmin');
      const grants: Grant[] = [
        {
          orgId: isSuperAdmin ? null : 10,
          projectId: null,
          permissions: new Set([PERMISSIONS.ROLE_ASSIGN_ORG_MANAGER]),
        },
      ];
      c.set('user', {
        id: 1,
        email: 'admin@example.com',
        status: identity === 'inactive-superadmin' ? 'inactive' : 'verified',
        grants,
      });
    }
    await next();
  },
}));

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn(), metric: vi.fn() },
}));

describe('queue admin dashboard routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.dashboard.mockImplementation(
      async (request: Request) =>
        new Response('dashboard', {
          headers: { 'x-dashboard-path': new URL(request.url).pathname },
        })
    );
  });

  it('returns 401 without an authenticated user', async () => {
    const response = await server.request('/admin/queues');

    expect(response.status).toBe(401);
    expect(mocks.dashboard).not.toHaveBeenCalled();
  });

  it('returns 403 for an authenticated non-SuperAdmin', async () => {
    const response = await server.request('/admin/queues', {
      headers: { 'x-test-identity': 'org-manager' },
    });

    expect(response.status).toBe(403);
    expect(mocks.dashboard).not.toHaveBeenCalled();
  });

  it('returns 403 for an inactive SuperAdmin before reaching the dashboard', async () => {
    const response = await server.request('/admin/queues', {
      headers: { 'x-test-identity': 'inactive-superadmin' },
    });

    expect(response.status).toBe(403);
    expect(mocks.dashboard).not.toHaveBeenCalled();
  });

  it('allows a SuperAdmin through index, data, wildcard, and action routes', async () => {
    for (const [path, method] of [
      ['/admin/queues', 'GET'],
      ['/admin/queues.data', 'GET'],
      ['/admin/queues/jobs', 'GET'],
      ['/admin/queues/send', 'GET'],
    ]) {
      const response = await server.request(path, {
        method,
        headers: { 'x-test-identity': 'superadmin' },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('x-dashboard-path')).toBe(path);
    }

    expect(mocks.dashboard).toHaveBeenCalledTimes(4);
  });

  it.each([
    ['send', 'queueName', QUEUE_NAMES.USFM_EXPORT],
    ['send.data?db=default', 'queueName', '  usfm-export  '],
    ['%73end.data', 'queueName', QUEUE_NAMES.USFM_EXPORT],
    ['schedules/new.data', 'name', QUEUE_NAMES.USFM_EXPORT],
    ['send.data', 'queueName', '__pgboss__send-it'],
    ['schedules/new', 'name', '__pgboss__send-it'],
    ['queues/create', 'deadLetter', QUEUE_NAMES.USFM_EXPORT],
    ['queues/create.data', 'deadLetter', '__pgboss__send-it'],
  ])('denies raw delivery via %s even to a SuperAdmin', async (path, key, queue) => {
    const body = new FormData();
    body.append(key, queue);
    body.append('data', JSON.stringify({ requestedBy: 99, projectUnitId: 1 }));
    const response = await server.request(`/admin/queues/${path}`, {
      method: 'POST',
      headers: { 'x-test-identity': 'superadmin' },
      body,
    });
    expect(response.status).toBe(403);
    expect(mocks.dashboard).not.toHaveBeenCalled();
  });

  it.each([
    'not a form',
    new URLSearchParams([
      ['queueName', QUEUE_NAMES.AI_SUGGESTIONS],
      ['queueName', QUEUE_NAMES.USFM_EXPORT],
    ]),
  ])('rejects unreadable or ambiguous submissions', async (body) => {
    const response = await server.request('/admin/queues/send.data', {
      method: 'POST',
      headers: { 'x-test-identity': 'superadmin' },
      body,
    });
    expect(response.status).toBe(403);
    expect(mocks.dashboard).not.toHaveBeenCalled();
  });

  it.each([
    ['send.data', new URLSearchParams({ queueName: QUEUE_NAMES.AI_SUGGESTIONS, data: '{}' })],
    ['queues/create', new URLSearchParams({ queueName: 'custom', deadLetter: 'custom-dlq' })],
    ['send', new URLSearchParams({ queueName: 'custom', data: '{}' })],
    ['schedules/new.data', new URLSearchParams({ name: 'custom', cron: '0 * * * *' })],
    ['queues/usfm-export/jobs/123.data', new URLSearchParams({ intent: 'retry' })],
  ] as const)('preserves the request body on allowed %s actions', async (path, body) => {
    const response = await server.request(`/admin/queues/${path}`, {
      method: 'POST',
      headers: { 'x-test-identity': 'superadmin' },
      body,
    });
    expect(response.status).toBe(200);
    expect(await mocks.dashboard.mock.calls[0][0].text()).toBe(body.toString());
  });

  it('closes the dashboard connection pool during shutdown', async () => {
    await closeQueueDashboard();

    expect(mocks.closeDashboard).toHaveBeenCalledOnce();
  });
});
