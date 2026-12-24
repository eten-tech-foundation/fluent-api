import type { BetterAuthPlugin, GenericEndpointContext } from 'better-auth';

import { z } from '@hono/zod-openapi';
import { APIError, createAuthEndpoint, formCsrfMiddleware } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import { parseUserOutput } from 'better-auth/db';

import type { AppError } from '@/lib/types';

import { resolveAccessLinkSignIn } from '@/domains/projects/access-users/access-users.service';
import { getUserByEmail } from '@/domains/users/users.service';
import { displayNameOf } from '@/domains/users/users.types';
import { err, ErrorCode } from '@/lib/types';

const INVALID_ACCESS_LINK = err(ErrorCode.INVALID_ACCESS_LINK).error;
const OTHER_USER_SIGNED_IN = err(ErrorCode.OTHER_USER_SIGNED_IN).error;
const INTERNAL_ERROR = err(ErrorCode.INTERNAL_ERROR).error;

function refusal(error: AppError): APIError {
  return error.code === ErrorCode.INVALID_ACCESS_LINK
    ? APIError.from('UNAUTHORIZED', INVALID_ACCESS_LINK)
    : APIError.from('INTERNAL_SERVER_ERROR', INTERNAL_ERROR);
}

/**
 * The name of whoever is signed in, when that is not the user the link is for. A read that
 * fails is an error: a session is never replaced without asking.
 */
async function otherUserSignedIn(
  ctx: GenericEndpointContext,
  linkUserId: string
): Promise<string | null> {
  const { authCookies, internalAdapter, secret } = ctx.context;
  const token = await ctx.getSignedCookie(authCookies.sessionToken.name, secret);
  const current = token ? await internalAdapter.findSession(token) : null;
  if (!current || current.session.expiresAt <= new Date() || current.user.id === linkUserId) {
    return null;
  }

  // Not the name in BetterAuth, which is empty for someone who accepted an invitation.
  const user = await getUserByEmail(current.user.email);
  if (user.ok) return displayNameOf(user.data);
  if (user.error.code === ErrorCode.USER_NOT_FOUND) return null;
  throw refusal(user.error);
}

/**
 * POST /api/auth/sign-in/access-link signs a Project-Level User in with the token from
 * their Access Link. It opens an ordinary session and answers like the email sign-in.
 * While someone else is signed in it answers 409 with both names instead, and replaces
 * their session only for a request with `replaceSession: true`.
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
          body: z.object({ token: z.string(), replaceSession: z.boolean().optional() }),
        },
        async (ctx) => {
          const link = await resolveAccessLinkSignIn(ctx.body.token);
          if (!link.ok) throw refusal(link.error);

          const user = await ctx.context.internalAdapter.findUserById(link.data.authUserId);
          if (!user) throw APIError.from('UNAUTHORIZED', INVALID_ACCESS_LINK);

          const currentName = ctx.body.replaceSession
            ? null
            : await otherUserSignedIn(ctx, user.id);
          if (currentName !== null) {
            throw new APIError('CONFLICT', {
              ...OTHER_USER_SIGNED_IN,
              currentUser: { name: currentName },
              linkUser: { name: user.name },
            });
          }

          const session = await ctx.context.internalAdapter.createSession(user.id);
          if (!session) throw APIError.from('INTERNAL_SERVER_ERROR', INTERNAL_ERROR);

          // A manager may have replaced or revoked the link after the first check, when this
          // session was not there to be deleted yet. A change from here on does delete it.
          const current = await resolveAccessLinkSignIn(ctx.body.token);
          if (!current.ok) {
            await ctx.context.internalAdapter.deleteSession(session.token);
            throw refusal(current.error);
          }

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
