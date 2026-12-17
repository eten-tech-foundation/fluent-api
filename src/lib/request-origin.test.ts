import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { clientIp, requestOrigin } from './request-origin';

// Live object so tests can vary the number of trusted proxies.
const { mockEnv } = vi.hoisted(() => ({ mockEnv: { RATE_LIMIT_TRUSTED_HOPS: 1 } }));

vi.mock('@/env', () => ({ default: mockEnv }));

const app = new Hono()
  .get('/ip', (c) => c.json(clientIp(c)))
  .get('/origin', (c) => c.json(requestOrigin(c)));

async function get(path: string, headers: Record<string, string>, remoteAddress?: string) {
  // @hono/node-server exposes the raw request as c.env.incoming.
  const bindings = remoteAddress ? { incoming: { socket: { remoteAddress } } } : {};
  const res = await app.request(path, { headers }, bindings);
  return res.json();
}

beforeEach(() => {
  mockEnv.RATE_LIMIT_TRUSTED_HOPS = 1;
});

describe('clientIp', () => {
  it.each([
    ['the address the proxy added', '198.51.100.7', '198.51.100.7'],
    ['the last address when the client sent its own', '192.0.2.66, 198.51.100.7', '198.51.100.7'],
    ['an IPv4 address without its port', '198.51.100.7:51234', '198.51.100.7'],
    ['an IPv6 address without its brackets and port', '[2001:db8::7]:51234', '2001:db8::7'],
    ['a bare IPv6 address as it is', '2001:db8::7', '2001:db8::7'],
  ])('returns %s', async (_label, forwarded, expected) => {
    expect(await get('/ip', { 'X-Forwarded-For': forwarded })).toBe(expected);
  });

  it('counts from the end when there are more trusted proxies', async () => {
    mockEnv.RATE_LIMIT_TRUSTED_HOPS = 2;

    expect(await get('/ip', { 'X-Forwarded-For': '192.0.2.66, 198.51.100.7, 203.0.113.9' })).toBe(
      '198.51.100.7'
    );
  });

  it('returns null when a trusted proxy is missing from the header', async () => {
    mockEnv.RATE_LIMIT_TRUSTED_HOPS = 2;

    expect(await get('/ip', { 'X-Forwarded-For': '192.0.2.66' }, '203.0.113.9')).toBeNull();
  });

  it('returns null without the header, whatever X-Real-IP says', async () => {
    expect(await get('/ip', { 'X-Real-IP': '192.0.2.66' })).toBeNull();
  });

  it('uses the socket address when no proxy is trusted', async () => {
    mockEnv.RATE_LIMIT_TRUSTED_HOPS = 0;

    expect(await get('/ip', { 'X-Forwarded-For': '192.0.2.66' }, '198.51.100.7')).toBe(
      '198.51.100.7'
    );
    expect(await get('/ip', { 'X-Forwarded-For': '192.0.2.66' })).toBeNull();
  });
});

describe('requestOrigin', () => {
  it('gives the client address and the user agent', async () => {
    expect(
      await get('/origin', {
        'X-Forwarded-For': '192.0.2.66, 198.51.100.7',
        'User-Agent': 'fluent-mobile',
      })
    ).toEqual({ ipAddress: '198.51.100.7', userAgent: 'fluent-mobile' });
  });

  it('gives null for what the request does not say', async () => {
    expect(await get('/origin', {})).toEqual({ ipAddress: null, userAgent: null });
  });
});
