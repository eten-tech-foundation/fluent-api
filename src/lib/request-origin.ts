import type { Context } from 'hono';

import env from '@/env';

/** Where a request came from, for the audit log. */
export interface RequestOrigin {
  ipAddress: string | null;
  userAgent: string | null;
}

// Under @hono/node-server, c.env carries the raw Node request as `incoming`;
// AppBindings declares no Bindings, so narrow the shape locally.
interface NodeServerEnv {
  incoming?: { socket?: { remoteAddress?: string } };
}

/**
 * The address of the client, or null when the request has none we can trust. Use this
 * instead of reading x-forwarded-for, where a client can put any address it wants.
 */
export function clientIp(c: Context): string | null {
  const trustedHops = env.RATE_LIMIT_TRUSTED_HOPS;

  // No proxy in front of us: x-forwarded-for is entirely client-controlled,
  // so use the TCP socket address instead.
  if (trustedHops === 0) {
    return (c.env as NodeServerEnv)?.incoming?.socket?.remoteAddress ?? null;
  }

  // Trust only the proxy-appended tail of x-forwarded-for: each trusted hop
  // APPENDS one entry (Azure App Service appends the real client IP as
  // ip[:port]), so with N trusted hops the client is the Nth entry from the
  // end, while leading entries are client-controlled and spoofable. Requests
  // with no header or fewer entries than trusted hops (e.g. local dev, or a
  // request that bypassed a proxy layer) have no entry we can trust.
  const forwarded = c.req.header('x-forwarded-for');
  if (forwarded) {
    const entries = forwarded
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    const client = entries[entries.length - trustedHops];
    if (client) return stripPort(client);
  }
  return null;
}

// App Service formats IPv4 entries as "ip:port"; bracketed IPv6 as "[::1]:port".
// Bare IPv6 addresses contain multiple colons and are returned unchanged.
function stripPort(entry: string): string {
  if (entry.startsWith('[')) {
    const end = entry.indexOf(']');
    return end === -1 ? entry : entry.slice(1, end);
  }
  const parts = entry.split(':');
  return parts.length === 2 ? parts[0] : entry;
}

export function requestOrigin(c: Context): RequestOrigin {
  return { ipAddress: clientIp(c), userAgent: c.req.header('user-agent') ?? null };
}
