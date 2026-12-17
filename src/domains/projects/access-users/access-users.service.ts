import { randomUUID } from 'node:crypto';

import type { Result } from '@/lib/types';

import { USER_KINDS } from '@/db/schema';
import { runInTransaction } from '@/db/transaction';
import { getRoleId, grantRole } from '@/domains/user-roles/user-roles.service';
import { createUser } from '@/domains/users/users.service';
import env from '@/env';
import { logger } from '@/lib/logger';
import { ROLES } from '@/lib/roles';
import {
  accessLinkUrl,
  encryptAccessLinkToken,
  generateAccessLinkToken,
  hashAccessLinkToken,
  isAccessLinkToken,
  parseAccessLinkKey,
} from '@/lib/services/auth/access-link-token';
import { insertAuthUser, recordAuthEvent } from '@/lib/services/auth/auth-records.service';
import { err, ErrorCode, ok } from '@/lib/types';

import type {
  AccessLinkSignIn,
  CreateAccessUserInput,
  CreatedAccessUser,
} from './access-users.types';

import * as repo from './access-users.repository';
import { ACCESS_LINK_AUDIT_EVENTS } from './access-users.types';

// A Project-Level User has no mailbox. The address only keeps users.email unique and
// nothing is ever sent to it: .invalid is a reserved domain that cannot receive mail.
const SYNTHETIC_EMAIL_DOMAIN = 'fluent.invalid';

/**
 * Creates a Project-Level User in one project: the Org Member anchor, the project role
 * and a standing Access Link, all in one transaction. The link comes back once, as the
 * fluent-web URL that signs its holder in.
 */
export async function createAccessUser(
  input: CreateAccessUserInput
): Promise<Result<CreatedAccessUser>> {
  const key = parseAccessLinkKey(env.ACCESS_LINK_ENCRYPTION_KEY);
  if (!key) {
    logger.warn('ACCESS_LINK_ENCRYPTION_KEY is missing or is not base64 of 32 bytes');
    return err(ErrorCode.ACCESS_LINKS_NOT_CONFIGURED);
  }

  try {
    const [roleId, memberRoleId, actorAuthUserId] = await Promise.all([
      getRoleId(input.role),
      getRoleId(ROLES.ORG_MEMBER),
      repo.findAuthUserId(input.actorUserId),
    ]);
    const token = generateAccessLinkToken();
    const identity = randomUUID();
    const email = `pl-${identity}@${SYNTHETIC_EMAIL_DOMAIN}`;

    return await runInTransaction(async (tx) => {
      const project = await repo.lockProject(input.projectId, tx);
      if (!project) return err(ErrorCode.PROJECT_NOT_FOUND);
      if (await repo.hasAccessUserNamed(input.projectId, input.displayName, tx)) {
        return err(ErrorCode.DISPLAY_NAME_CONFLICT);
      }

      await insertAuthUser({ id: identity, name: input.displayName, email }, tx);
      const user = await createUser(
        {
          authUserId: identity,
          username: `pl-${identity.replaceAll('-', '').slice(0, 12)}`,
          email,
          firstName: input.displayName,
          status: 'verified',
          kind: USER_KINDS.PROJECT_LEVEL,
          createdBy: input.actorUserId,
        },
        tx
      );
      if (!user.ok) return user;

      const grants = [
        { projectId: null, roleId: memberRoleId }, // the Org Member anchor
        { projectId: input.projectId, roleId },
      ];
      // One transaction runs one query at a time, so the grants go in order.
      for (const grant of grants) {
        const granted = await grantRole(
          {
            ...grant,
            userId: user.data.id,
            orgId: project.organization,
            createdBy: input.actorUserId,
          },
          tx
        );
        if (!granted.ok) return granted;
      }

      const accessLinkId = await repo.insertAccessLink(
        {
          userId: user.data.id,
          tokenCiphertext: encryptAccessLinkToken(token, key),
          tokenLookupHash: hashAccessLinkToken(token, env.BETTER_AUTH_SECRET),
          createdBy: input.actorUserId,
        },
        tx
      );
      await recordAuthEvent(
        {
          userId: actorAuthUserId,
          event: ACCESS_LINK_AUDIT_EVENTS.CREATED,
          ...input.request,
          metadata: {
            actorUserId: input.actorUserId,
            targetUserId: user.data.id,
            projectId: input.projectId,
            accessLinkId,
          },
        },
        tx
      );

      return ok({
        user: user.data,
        role: input.role,
        accessLinkUrl: accessLinkUrl(env.FRONTEND_URL, token),
      });
    });
  } catch (error) {
    logger.error('Failed to create a Project-Level User', { error, projectId: input.projectId });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

/**
 * The BetterAuth user an Access Link signs in as. A malformed, unknown or revoked link,
 * the link of a deactivated user and a link that is not a Project-Level User's all get
 * the same INVALID_ACCESS_LINK, so the answer never says whether a user exists.
 */
export async function resolveAccessLinkSignIn(token: string): Promise<Result<AccessLinkSignIn>> {
  if (!isAccessLinkToken(token)) return err(ErrorCode.INVALID_ACCESS_LINK);

  try {
    const link = await repo.findAccessLinkByLookupHash(
      hashAccessLinkToken(token, env.BETTER_AUTH_SECRET)
    );
    if (
      !link?.authUserId ||
      link.revokedAt !== null ||
      link.kind !== USER_KINDS.PROJECT_LEVEL ||
      link.status === 'inactive'
    ) {
      return err(ErrorCode.INVALID_ACCESS_LINK);
    }
    return ok({ authUserId: link.authUserId });
  } catch (error) {
    logger.error('Failed to look up an Access Link', { error });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}
