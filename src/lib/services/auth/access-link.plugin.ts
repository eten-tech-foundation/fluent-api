import type { BetterAuthPlugin } from 'better-auth';

import { z } from '@hono/zod-openapi';
import { APIError, createAuthEndpoint, formCsrfMiddleware } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import { parseUserOutput } from 'better-auth/db';

import { resolveAccessLinkSignIn } from '@/domains/projects/access-users/access-users.service';
import { err, ErrorCode } from '@/lib/types';

const INVALID_ACCESS_LINK = err(ErrorCode.INVALID_ACCESS_LINK).error;
const INTERNAL_ERROR = err(ErrorCode.INTERNAL_ERROR).error;

/**
 * POST /api/auth/sign-in/access-link signs a Project-Level User in with the token from
 * their Access Link. It opens an ordinary session and answers like the email sign-in.
 * Living under /sign-in/ gives it BetterAuth's sign-in rate limit and the after-hooks
 * that match that path (mobile session length, bearer token header).
 */
export function accessLink() {
  return {
    id: 'access-link',
    endpoints: {
      signInAccessLink: createAuthEndpoint(
        '/sign-in/access-link',
        {
          method: 'POST',
          use: [formCsrfMiddleware],
          body: z.object({ token: z.string() }),
        },
        async (ctx) => {
          const link = await resolveAccessLinkSignIn(ctx.body.token);
          if (!link.ok) {
            throw link.error.code === ErrorCode.INVALID_ACCESS_LINK
              ? APIError.from('UNAUTHORIZED', INVALID_ACCESS_LINK)
              : APIError.from('INTERNAL_SERVER_ERROR', INTERNAL_ERROR);
          }

          const user = await ctx.context.internalAdapter.findUserById(link.data.authUserId);
          if (!user) throw APIError.from('UNAUTHORIZED', INVALID_ACCESS_LINK);

          const session = await ctx.context.internalAdapter.createSession(user.id);
          if (!session) throw APIError.from('INTERNAL_SERVER_ERROR', INTERNAL_ERROR);

          await setSessionCookie(ctx, { session, user });
          return ctx.json({
            redirect: false,
            token: session.token,
            url: undefined,
            user: parseUserOutput(ctx.context.options, user),
          });
        }
      ),
    },
  } satisfies BetterAuthPlugin;
}
