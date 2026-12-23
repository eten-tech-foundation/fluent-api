import type { AppPolicyUser, DbTransaction, Result } from '@/lib/types';

import { runInTransaction } from '@/db/transaction';
import * as organizationsService from '@/domains/organizations/organizations.service';
import { getRoleGrantsByUserIds } from '@/domains/user-roles/user-roles.service';
import { logger } from '@/lib/logger';
import { PERMISSIONS } from '@/lib/permissions';
import { err, ErrorCode, ok } from '@/lib/types';

import type {
  CreateUserInput,
  CreateUserWithAuthInput,
  UpdateUserInput,
  User,
  UserProfileResponse,
  UserResponse,
} from './users.types';

import { CURRENT_TERMS_VERSION } from './terms-acceptance/terms-acceptance.constants';
import * as repo from './users.repository';

// ─── Response mapper ──────────────────────────────────────────────────────────

export function toUserResponse(user: User): UserResponse {
  return {
    id: user.id,
    email: user.email,
    username: user.username,
    firstName: user.firstName,
    lastName: user.lastName,
    createdBy: user.createdBy,
    status: user.status,
    kind: user.kind,
    lastActiveOrgId: user.lastActiveOrgId,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

// ─── Reads ────────────────────────────────────────────────────────────────────

async function attachGrants(user: User): Promise<UserResponse> {
  const grantsMap = await getRoleGrantsByUserIds([user.id], 'ALL');
  const orgGrants = grantsMap.get(user.id) ?? [];
  const response: UserResponse = {
    ...toUserResponse(user),
    orgGrants,
  };

  logger.debug(
    { userId: user.id, orgGrants: response.orgGrants },
    'Attached grants for user in attachGrants'
  );

  return response;
}

type RoleGrantsMap = Awaited<ReturnType<typeof getRoleGrantsByUserIds>>;

function mapUsersWithGrants(userRows: User[], grantsMap: RoleGrantsMap): UserResponse[] {
  return userRows.map((u) => ({
    ...toUserResponse(u),
    orgGrants: grantsMap.get(u.id) ?? [],
  }));
}

export async function getAllUsers(): Promise<Result<UserResponse[]>> {
  const result = await repo.findAll();
  if (!result.ok) return result;
  return ok(result.data.map(toUserResponse));
}

export async function getUsersForUser(user: AppPolicyUser): Promise<Result<UserResponse[]>> {
  // Global view grant (SuperAdmin) fetches all users
  const hasGlobalView = user.grants.some(
    (g) => g.orgId === null && g.projectId === null && g.permissions.has(PERMISSIONS.USER_VIEW)
  );

  let orgIdsArray: number[] = [];
  let userRows: User[] = [];

  if (hasGlobalView) {
    const result = await repo.findAll();
    if (!result.ok) return result;
    userRows = result.data;
  } else {
    const orgIds = new Set<number>();
    for (const g of user.grants) {
      if (g.permissions.has(PERMISSIONS.USER_VIEW) && g.orgId !== null) {
        orgIds.add(g.orgId);
      }
    }
    orgIdsArray = [...orgIds];
    const result = await repo.findByOrganizations(orgIdsArray);
    if (!result.ok) return result;
    userRows = result.data;
  }

  const userIds = userRows.map((u) => u.id);
  const filter = hasGlobalView ? 'ALL' : orgIdsArray;
  const grantsMap = await getRoleGrantsByUserIds(userIds, filter);

  logger.debug(
    { callerId: user.id, count: userRows.length },
    'Returning users with grants in getUsersForUser'
  );

  return ok(mapUsersWithGrants(userRows, grantsMap));
}

export async function getUsersInOrg(orgId: number): Promise<Result<UserResponse[]>> {
  const orgResult = await organizationsService.getOrganization(orgId);
  if (!orgResult.ok) return orgResult;

  const result = await repo.findByOrganizations([orgId]);
  if (!result.ok) return result;

  const userRows = result.data;
  const grantsMap = await getRoleGrantsByUserIds(
    userRows.map((u) => u.id),
    [orgId]
  );

  return ok(mapUsersWithGrants(userRows, grantsMap));
}

export async function getUserById(id: number): Promise<Result<UserResponse>> {
  const result = await repo.findById(id);
  if (!result.ok) return result;
  return ok(await attachGrants(result.data));
}

export async function getUsersByIds(ids: number[]): Promise<Result<UserResponse[]>> {
  const result = await repo.findByIds(ids);
  if (!result.ok) return result;

  const grantsMap = await getRoleGrantsByUserIds(ids, 'ALL');
  return ok(
    result.data.map((u) => ({
      ...toUserResponse(u),
      orgGrants: grantsMap.get(u.id) ?? [],
    }))
  );
}

export async function getUserByEmail(email: string): Promise<Result<UserResponse>> {
  const result = await repo.findByEmail(email);
  if (!result.ok) return result;
  return ok(await attachGrants(result.data));
}

/** Like `getUserByEmail`, plus the terms fields when `viewerId` is reading their own profile. */
export async function getUserProfileByEmail(
  email: string,
  viewerId: number
): Promise<Result<UserProfileResponse>> {
  const result = await repo.findByEmail(email);
  if (!result.ok) return result;

  const user = result.data;
  const profile = await attachGrants(user);
  if (user.id !== viewerId) return ok(profile);
  return ok({
    ...profile,
    termsAcceptedAt: user.termsAcceptedAt,
    termsVersion: user.termsVersion,
    currentTermsVersion: CURRENT_TERMS_VERSION,
  });
}

export async function getUserByUsername(username: string): Promise<Result<UserResponse>> {
  const result = await repo.findByUsername(username);
  if (!result.ok) return result;
  return ok(await attachGrants(result.data));
}

export async function getUserByEmailOrUsername(identifier: string): Promise<Result<UserResponse>> {
  const result = await repo.findByEmailOrUsername(identifier);
  if (!result.ok) return result;
  return ok(await attachGrants(result.data));
}

// ─── Writes ───────────────────────────────────────────────────────────────────

/** Pass `tx` to create the user inside the caller's transaction. */
export async function createUser(
  input: CreateUserInput,
  tx?: DbTransaction
): Promise<Result<UserResponse>> {
  const result = await repo.insert(input, tx);
  if (!result.ok) return result;
  return ok(toUserResponse(result.data));
}

export async function createUserWithAuth(
  input: CreateUserWithAuthInput
): Promise<Result<UserResponse>> {
  const result = await repo.insert(input);
  if (!result.ok) return result;
  return ok(toUserResponse(result.data));
}

export async function updateUser(
  id: number,
  input: UpdateUserInput
): Promise<Result<UserResponse>> {
  const result = await repo.update(id, input);
  if (!result.ok) return result;
  return ok(toUserResponse(result.data));
}

export async function deleteUser(id: number): Promise<Result<void>> {
  return repo.remove(id);
}

/**
 * Sets the active org for this session and saves it as the user's default for new
 * sessions. Both writes commit or roll back together.
 */
export async function setActiveOrg(
  userId: number,
  sessionId: string,
  orgId: number
): Promise<Result<void>> {
  try {
    return await runInTransaction(async (tx) => {
      await repo.updateActiveOrg(userId, sessionId, orgId, tx);
      return ok(undefined);
    });
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to set active org',
      context: { userId, orgId },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}
