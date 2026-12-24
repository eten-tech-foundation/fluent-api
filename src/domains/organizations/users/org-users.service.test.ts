import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getUserIdsInOrg } from '@/domains/user-roles/user-roles.service';
import * as usersService from '@/domains/users/users.service';
import { err, ErrorCode, ok } from '@/lib/types';
import { makeUserResponse } from '@/test/utils/test-helpers';

import * as repo from './org-users.repository';
import { removeOrgUser, updateOrgUserRole } from './org-users.service';

vi.mock('@/domains/user-roles/user-roles.service', () => ({
  getUserIdsInOrg: vi.fn(),
}));

vi.mock('@/domains/users/users.service', () => ({
  getUserById: vi.fn(),
  getUsersByIds: vi.fn(),
}));

vi.mock('./org-users.repository', () => ({
  updateOrgUserRole: vi.fn(),
  removeOrgUser: vi.fn(),
}));

vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

const ORG = 10;
const CALLER = 1;
const TARGET = 2;
const ROLE_ID = 7;

const updatedUser = makeUserResponse({
  id: TARGET,
  email: 'target@example.com',
  username: 'target',
});

describe('org-users service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('updateOrgUserRole', () => {
    beforeEach(() => {
      vi.mocked(usersService.getUsersByIds).mockResolvedValue(ok([updatedUser]));
    });

    it('refuses a Project-Level User', async () => {
      vi.mocked(getUserIdsInOrg).mockResolvedValue(new Set([TARGET]));
      vi.mocked(usersService.getUsersByIds).mockResolvedValue(
        ok([makeUserResponse({ id: TARGET, kind: 'project_level' })])
      );

      const result = await updateOrgUserRole(CALLER, ORG, TARGET, ROLE_ID);

      expect(result).toEqual(err(ErrorCode.ACCESS_USER_ROLE_NOT_ALLOWED));
      expect(repo.updateOrgUserRole).not.toHaveBeenCalled();
    });

    it('returns a failed lookup as it is', async () => {
      vi.mocked(getUserIdsInOrg).mockResolvedValue(new Set([TARGET]));
      vi.mocked(usersService.getUsersByIds).mockResolvedValue(err(ErrorCode.INTERNAL_ERROR));

      const result = await updateOrgUserRole(CALLER, ORG, TARGET, ROLE_ID);

      expect(result).toEqual(err(ErrorCode.INTERNAL_ERROR));
      expect(repo.updateOrgUserRole).not.toHaveBeenCalled();
    });

    it('rejects a caller changing their own org-level role (D2)', async () => {
      const result = await updateOrgUserRole(CALLER, ORG, CALLER, ROLE_ID);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(ErrorCode.FORBIDDEN);
      expect(repo.updateOrgUserRole).not.toHaveBeenCalled();
      expect(getUserIdsInOrg).not.toHaveBeenCalled();
    });

    it('rejects when the target user is not a member of the org', async () => {
      vi.mocked(getUserIdsInOrg).mockResolvedValue(new Set());

      const result = await updateOrgUserRole(CALLER, ORG, TARGET, ROLE_ID);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(ErrorCode.USER_NOT_IN_ORGANIZATION);
      expect(repo.updateOrgUserRole).not.toHaveBeenCalled();
    });

    it('delegates to the repository and returns the refreshed user', async () => {
      vi.mocked(getUserIdsInOrg).mockResolvedValue(new Set([TARGET]));
      vi.mocked(repo.updateOrgUserRole).mockResolvedValue({ ok: true, data: undefined });
      vi.mocked(usersService.getUserById).mockResolvedValue({ ok: true, data: updatedUser });

      const result = await updateOrgUserRole(CALLER, ORG, TARGET, ROLE_ID);

      expect(repo.updateOrgUserRole).toHaveBeenCalledWith(ORG, TARGET, ROLE_ID, CALLER);
      expect(usersService.getUserById).toHaveBeenCalledWith(TARGET);
      expect(result).toEqual({ ok: true, data: updatedUser });
    });

    it('propagates repository failures without fetching the user', async () => {
      vi.mocked(getUserIdsInOrg).mockResolvedValue(new Set([TARGET]));
      vi.mocked(repo.updateOrgUserRole).mockResolvedValue({
        ok: false,
        error: { code: ErrorCode.INTERNAL_ERROR, message: 'boom' },
      });

      const result = await updateOrgUserRole(CALLER, ORG, TARGET, ROLE_ID);

      expect(result.ok).toBe(false);
      expect(usersService.getUserById).not.toHaveBeenCalled();
    });
  });

  describe('removeOrgUser', () => {
    function givenTarget(kind: 'standard' | 'project_level', orgId: number) {
      vi.mocked(usersService.getUsersByIds).mockResolvedValue(
        ok([
          makeUserResponse({
            id: TARGET,
            kind,
            orgGrants: [{ roleId: ROLE_ID, roleName: 'Org Member', orgId, projectId: null }],
          }),
        ])
      );
      vi.mocked(repo.removeOrgUser).mockResolvedValue(ok(undefined));
    }

    it('refuses to remove a Project-Level User of the org', async () => {
      givenTarget('project_level', ORG);

      const result = await removeOrgUser(ORG, TARGET);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(ErrorCode.ACCESS_USER_NOT_REMOVABLE);
      expect(repo.removeOrgUser).not.toHaveBeenCalled();
    });

    it('leaves a Project-Level User of another org to the repository', async () => {
      givenTarget('project_level', ORG + 1);
      vi.mocked(repo.removeOrgUser).mockResolvedValue(err(ErrorCode.USER_NOT_IN_ORGANIZATION));

      const result = await removeOrgUser(ORG, TARGET);

      expect(repo.removeOrgUser).toHaveBeenCalledWith(ORG, TARGET);
      expect(result).toEqual(err(ErrorCode.USER_NOT_IN_ORGANIZATION));
    });

    it('removes a standard member', async () => {
      givenTarget('standard', ORG);

      const result = await removeOrgUser(ORG, TARGET);

      expect(repo.removeOrgUser).toHaveBeenCalledWith(ORG, TARGET);
      expect(result).toEqual(ok(undefined));
    });

    it('returns a failed lookup as it is', async () => {
      vi.mocked(usersService.getUsersByIds).mockResolvedValue(err(ErrorCode.INTERNAL_ERROR));

      const result = await removeOrgUser(ORG, TARGET);

      expect(result).toEqual(err(ErrorCode.INTERNAL_ERROR));
      expect(repo.removeOrgUser).not.toHaveBeenCalled();
    });
  });
});
