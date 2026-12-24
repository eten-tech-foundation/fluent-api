import type { Buffer } from 'node:buffer';

import { randomUUID } from 'node:crypto';

import type { RequestOrigin } from '@/lib/request-origin';
import type { DbTransaction, Result } from '@/lib/types';

import { USER_KINDS } from '@/db/schema';
import { runInTransaction } from '@/db/transaction';
import { applyProjectRole } from '@/domains/projects/users/project-users.service';
import { getRoleId, grantRole } from '@/domains/user-roles/user-roles.service';
import { createUser, toUserResponse, updateUser } from '@/domains/users/users.service';
import env from '@/env';
import { logger } from '@/lib/logger';
import { ROLES } from '@/lib/roles';
import {
  accessLinkUrl,
  decryptAccessLinkToken,
  encryptAccessLinkToken,
  generateAccessLinkToken,
  hashAccessLinkToken,
  isAccessLinkToken,
  parseAccessLinkKey,
} from '@/lib/services/auth/access-link-token';
import {
  deleteAuthSessions,
  insertAuthUser,
  recordAuthEvent,
  renameAuthUser,
} from '@/lib/services/auth/auth-records.service';
import { err, ErrorCode, ok } from '@/lib/types';

import type {
  AccessLink,
  AccessLinkAuditEvent,
  AccessLinkSignIn,
  AccessUser,
  AccessUserActionInput,
  AccessUserRole,
  CreateAccessUserInput,
  CreatedAccessUser,
  UpdateAccessUserInput,
} from './access-users.types';

import * as repo from './access-users.repository';
import { ACCESS_LINK_AUDIT_EVENTS } from './access-users.types';

// A Project-Level User has no mailbox. The address only keeps users.email unique and
// nothing is ever sent to it: .invalid is a reserved domain that cannot receive mail.
const SYNTHETIC_EMAIL_DOMAIN = 'fluent.invalid';

interface AccessLinkEventIds {
  actorUserId: number;
  /** The BetterAuth id of the manager, which the audit log records. */
  actorAuthUserId: string | null;
  targetUserId: number;
  projectId: number;
  accessLinkId: number | null;
}

/** The key that encrypts stored links, or null (after a warning) when none is configured. */
function loadAccessLinkKey(): Buffer | null {
  const key = parseAccessLinkKey(env.ACCESS_LINK_ENCRYPTION_KEY);
  if (!key) logger.warn('ACCESS_LINK_ENCRYPTION_KEY is missing or is not base64 of 32 bytes');
  return key;
}

/** Adds the audit row of an Access Link event, in the transaction of the change it records. */
async function recordAccessLinkEvent(
  event: AccessLinkAuditEvent,
  ids: AccessLinkEventIds,
  request: RequestOrigin,
  tx: DbTransaction
): Promise<void> {
  const { actorUserId, actorAuthUserId, targetUserId, projectId, accessLinkId } = ids;
  await recordAuthEvent(
    {
      userId: actorAuthUserId,
      event,
      ...request,
      metadata: { actorUserId, targetUserId, projectId, accessLinkId },
    },
    tx
  );
}

/** Stores a new Access Link for the user, encrypted and hashed, and returns its id and URL. */
async function issueAccessLink(
  userId: number,
  createdBy: number,
  key: Buffer,
  tx: DbTransaction
): Promise<{ id: number; url: string }> {
  const token = generateAccessLinkToken();
  const id = await repo.insertAccessLink(
    {
      userId,
      tokenCiphertext: encryptAccessLinkToken(token, key),
      tokenLookupHash: hashAccessLinkToken(token, env.BETTER_AUTH_SECRET),
      createdBy,
    },
    tx
  );
  return { id, url: accessLinkUrl(env.FRONTEND_URL, token) };
}

/**
 * Creates a Project-Level User in one project: the Org Member anchor, the project role
 * and a standing Access Link, all in one transaction. The link comes back once, as the
 * fluent-web URL that signs its holder in.
 */
export async function createAccessUser(
  input: CreateAccessUserInput
): Promise<Result<CreatedAccessUser>> {
  const key = loadAccessLinkKey();
  if (!key) return err(ErrorCode.ACCESS_LINKS_NOT_CONFIGURED);

  try {
    const [roleId, memberRoleId, actorAuthUserId] = await Promise.all([
      getRoleId(input.role),
      getRoleId(ROLES.ORG_MEMBER),
      repo.findAuthUserId(input.actorUserId),
    ]);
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

      const link = await issueAccessLink(user.data.id, input.actorUserId, key, tx);
      await recordAccessLinkEvent(
        ACCESS_LINK_AUDIT_EVENTS.CREATED,
        {
          actorUserId: input.actorUserId,
          actorAuthUserId,
          targetUserId: user.data.id,
          projectId: input.projectId,
          accessLinkId: link.id,
        },
        input.request,
        tx
      );

      return ok({
        user: user.data,
        role: input.role,
        accessLinkUrl: link.url,
      });
    });
  } catch (error) {
    logger.error('Failed to create a Project-Level User', { error, projectId: input.projectId });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

/**
 * Shows the current Access Link of a Project-Level User of the project and records that
 * a manager looked at it. The link is decrypted only here, and never logged.
 */
export async function revealAccessLink(input: AccessUserActionInput): Promise<Result<AccessLink>> {
  const key = loadAccessLinkKey();
  if (!key) return err(ErrorCode.ACCESS_LINKS_NOT_CONFIGURED);

  const { projectId, targetUserId, actorUserId } = input;
  try {
    const actorAuthUserId = await repo.findAuthUserId(actorUserId);

    return await runInTransaction(async (tx) => {
      const target = await repo.lockAccessUser(projectId, targetUserId, tx);
      if (!target) return err(ErrorCode.ACCESS_USER_NOT_FOUND);
      if (target.status === 'inactive') return err(ErrorCode.ACCESS_USER_REVOKED);

      const link = await repo.findActiveAccessLink(target.id, tx);
      if (!link) {
        logger.error('Active Project-Level User has no active Access Link', {
          projectId,
          targetUserId,
        });
        return err(ErrorCode.INTERNAL_ERROR);
      }

      const token = decryptAccessLinkToken(link.tokenCiphertext, key);
      await recordAccessLinkEvent(
        ACCESS_LINK_AUDIT_EVENTS.VIEWED,
        { actorUserId, actorAuthUserId, targetUserId, projectId, accessLinkId: link.id },
        input.request,
        tx
      );
      return ok({ accessLinkUrl: accessLinkUrl(env.FRONTEND_URL, token) });
    });
  } catch (error) {
    logger.error('Failed to show an Access Link', { error, projectId, targetUserId });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

/**
 * Replaces the Access Link of a Project-Level User: the old link is revoked, a new one is
 * stored and every session of the user ends, all in one transaction. A user left with no
 * active link gets one too. The new link is returned once and never logged.
 */
export async function regenerateAccessLink(
  input: AccessUserActionInput
): Promise<Result<AccessLink>> {
  const key = loadAccessLinkKey();
  if (!key) return err(ErrorCode.ACCESS_LINKS_NOT_CONFIGURED);

  const { projectId, targetUserId, actorUserId } = input;
  try {
    const actorAuthUserId = await repo.findAuthUserId(actorUserId);

    return await runInTransaction(async (tx) => {
      const target = await repo.lockAccessUser(projectId, targetUserId, tx);
      if (!target) return err(ErrorCode.ACCESS_USER_NOT_FOUND);
      if (target.status === 'inactive') return err(ErrorCode.ACCESS_USER_REVOKED);

      await repo.revokeActiveAccessLink(target.id, tx);
      const link = await issueAccessLink(target.id, actorUserId, key, tx);
      if (target.authUserId) await deleteAuthSessions(target.authUserId, tx);

      await recordAccessLinkEvent(
        ACCESS_LINK_AUDIT_EVENTS.REGENERATED,
        { actorUserId, actorAuthUserId, targetUserId, projectId, accessLinkId: link.id },
        input.request,
        tx
      );
      return ok({ accessLinkUrl: link.url });
    });
  } catch (error) {
    logger.error('Failed to regenerate an Access Link', { error, projectId, targetUserId });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

/**
 * Revokes a Project-Level User: the user becomes inactive, the active link is revoked and
 * every session ends, all in one transaction. The user keeps their place in the project.
 */
export async function revokeAccessUser(input: AccessUserActionInput): Promise<Result<void>> {
  const { projectId, targetUserId, actorUserId } = input;
  try {
    const actorAuthUserId = await repo.findAuthUserId(actorUserId);

    return await runInTransaction(async (tx) => {
      const target = await repo.lockAccessUser(projectId, targetUserId, tx);
      if (!target) return err(ErrorCode.ACCESS_USER_NOT_FOUND);
      if (target.status === 'inactive') return err(ErrorCode.ACCESS_USER_REVOKED);

      const updated = await updateUser(target.id, { status: 'inactive' }, tx);
      if (!updated.ok) return updated;
      const accessLinkId = await repo.revokeActiveAccessLink(target.id, tx);
      if (target.authUserId) await deleteAuthSessions(target.authUserId, tx);

      await recordAccessLinkEvent(
        ACCESS_LINK_AUDIT_EVENTS.REVOKED,
        { actorUserId, actorAuthUserId, targetUserId, projectId, accessLinkId },
        input.request,
        tx
      );
      return ok(undefined);
    });
  } catch (error) {
    logger.error('Failed to revoke a Project-Level User', { error, projectId, targetUserId });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

/**
 * Restores a revoked Project-Level User: the user becomes active again with a brand-new
 * link, any link still marked active is revoked, so the old link keeps failing, and every
 * session of the user ends. All in one transaction. The new link is returned once and never
 * logged.
 */
export async function restoreAccessUser(input: AccessUserActionInput): Promise<Result<AccessLink>> {
  const key = loadAccessLinkKey();
  if (!key) return err(ErrorCode.ACCESS_LINKS_NOT_CONFIGURED);

  const { projectId, targetUserId, actorUserId } = input;
  try {
    const actorAuthUserId = await repo.findAuthUserId(actorUserId);

    return await runInTransaction(async (tx) => {
      const target = await repo.lockAccessUser(projectId, targetUserId, tx);
      if (!target) return err(ErrorCode.ACCESS_USER_NOT_FOUND);
      if (target.status !== 'inactive') return err(ErrorCode.ACCESS_USER_NOT_REVOKED);

      const updated = await updateUser(target.id, { status: 'verified' }, tx);
      if (!updated.ok) return updated;
      await repo.revokeActiveAccessLink(target.id, tx);
      const link = await issueAccessLink(target.id, actorUserId, key, tx);
      if (target.authUserId) await deleteAuthSessions(target.authUserId, tx);

      await recordAccessLinkEvent(
        ACCESS_LINK_AUDIT_EVENTS.RESTORED,
        { actorUserId, actorAuthUserId, targetUserId, projectId, accessLinkId: link.id },
        input.request,
        tx
      );
      return ok({ accessLinkUrl: link.url });
    });
  } catch (error) {
    logger.error('Failed to restore a Project-Level User', { error, projectId, targetUserId });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

// Someone with both roles works as a Translator, and the project's user list shows them as one.
function effectiveRole(projectRoles: string[]): AccessUserRole {
  return projectRoles.includes(ROLES.PROJECT_TRANSLATOR)
    ? ROLES.PROJECT_TRANSLATOR
    : ROLES.PROJECT_OBSERVER;
}

/**
 * Renames a Project-Level User, changes their role, or both, in one transaction. A new
 * display name must be free among the project's Project-Level Users, ignoring case. A new
 * role replaces every role they hold in the project. A revoked user cannot be edited.
 */
export async function updateAccessUser(input: UpdateAccessUserInput): Promise<Result<AccessUser>> {
  const { projectId, targetUserId, displayName, role } = input;
  try {
    const newRole = role && { name: role, id: await getRoleId(role) };

    return await runInTransaction(async (tx) => {
      // As in the create, the project is locked before the user, so the name check holds.
      if (displayName !== undefined && !(await repo.lockProject(projectId, tx))) {
        return err(ErrorCode.PROJECT_NOT_FOUND);
      }
      const target = await repo.lockAccessUser(projectId, targetUserId, tx);
      if (!target) return err(ErrorCode.ACCESS_USER_NOT_FOUND);
      if (target.status === 'inactive') return err(ErrorCode.ACCESS_USER_REVOKED);

      let user = toUserResponse(target);
      if (displayName !== undefined) {
        if (await repo.hasAccessUserNamed(projectId, displayName, tx, target.id)) {
          return err(ErrorCode.DISPLAY_NAME_CONFLICT);
        }
        const updated = await updateUser(target.id, { firstName: displayName }, tx);
        if (!updated.ok) return updated;
        user = updated.data;
        if (target.authUserId) await renameAuthUser(target.authUserId, displayName, tx);
      }

      // Nothing to do when it is already their only role.
      if (newRole && target.projectRoles.some((held) => held !== newRole.name)) {
        const applied = await applyProjectRole(projectId, target.id, newRole.id, newRole.name, tx);
        if (!applied.ok) return applied;
      }
      return ok({ user, role: role ?? effectiveRole(target.projectRoles) });
    });
  } catch (error) {
    logger.error('Failed to update a Project-Level User', { error, projectId, targetUserId });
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
