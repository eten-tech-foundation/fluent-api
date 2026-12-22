import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { UserResponse } from '@/domains/users/users.types';

import * as chapterAssignmentService from '@/domains/chapter-assignments/chapter-assignments.service';
import { CHAPTER_ASSIGNMENT_STATUS } from '@/domains/chapter-assignments/chapter-assignments.types';
import { getRoleId, getUserIdsInOrg } from '@/domains/user-roles/user-roles.service';
import * as usersService from '@/domains/users/users.service';
import { logger } from '@/lib/logger';
import { ROLES } from '@/lib/roles';
import { err, ErrorCode, ok } from '@/lib/types';
import { makeUserResponse } from '@/test/utils/test-helpers';

import * as repo from './project-users.repository';
import {
  addProjectUsers,
  getProjectUsers,
  removeProjectUser,
  updateProjectUserRole,
} from './project-users.service';

const tx = Symbol('tx');

vi.mock('@/db/transaction', () => ({
  runInTransaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(tx)),
}));

vi.mock('./project-users.repository', () => ({
  getProjectUsers: vi.fn(),
  findProjectOrganization: vi.fn(),
  insertProjectUsers: vi.fn(),
  clearUserAssignments: vi.fn(),
  chapterHasContent: vi.fn(),
  removeProjectUser: vi.fn(),
  resolveIsProjectMember: vi.fn(),
  updateProjectUserRole: vi.fn(),
}));

vi.mock('@/domains/users/users.service', () => ({
  getUsersByIds: vi.fn(),
}));

vi.mock('@/domains/user-roles/user-roles.service', () => ({
  getRoleId: vi.fn(),
  getUserIdsInOrg: vi.fn(),
}));

vi.mock('@/domains/chapter-assignments/chapter-assignments.service', () => ({
  recordStatusHistory: vi.fn(),
  recordUserAssignmentHistory: vi.fn(),
}));

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

const ORG_ID = 7;
const ROLE_IDS: Record<string, number> = {
  [ROLES.PROJECT_MANAGER]: 2,
  [ROLES.PROJECT_TRANSLATOR]: 3,
  [ROLES.PROJECT_OBSERVER]: 4,
};

function givenProjectRoles() {
  vi.mocked(getRoleId).mockImplementation(async (name: string) => ROLE_IDS[name]);
}

function userResponse(id: number, username: string): UserResponse {
  return makeUserResponse({ id, email: `${username}@example.com`, username });
}

type HeldChapter = Awaited<ReturnType<typeof repo.clearUserAssignments>>[number];

function grantRow(overrides: Partial<repo.ProjectUserGrantRow> = {}): repo.ProjectUserGrantRow {
  return {
    userId: 10,
    username: 'alice',
    firstName: null,
    kind: 'standard',
    status: 'verified',
    roleId: 3,
    roleName: ROLES.PROJECT_TRANSLATOR,
    createdAt: null,
    ...overrides,
  };
}

function heldChapter(overrides: Partial<HeldChapter>): HeldChapter {
  return {
    id: 1,
    bibleId: 1,
    bookId: 1,
    chapterNumber: 1,
    projectUnitId: 1,
    status: CHAPTER_ASSIGNMENT_STATUS.DRAFT,
    assignedUserId: null,
    peerCheckerId: null,
    ...overrides,
  };
}

describe('project-users service', () => {
  describe('getProjectUsers', () => {
    const projectId = 1;

    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('maps grant rows to the response contract', async () => {
      vi.mocked(repo.getProjectUsers).mockResolvedValue(
        ok([
          grantRow({ createdAt: new Date('2026-01-01') }),
          grantRow({
            userId: 20,
            username: 'bob',
            firstName: 'Bob',
            status: 'invited',
            roleId: 4,
            roleName: ROLES.PROJECT_OBSERVER,
          }),
        ])
      );

      const result = await getProjectUsers(projectId);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.data).toEqual([
          {
            projectId,
            userId: 10,
            displayName: 'alice',
            kind: 'standard',
            status: 'verified',
            roleID: 3,
            roleName: 'Project Translator',
            createdAt: new Date('2026-01-01'),
          },
          {
            projectId,
            userId: 20,
            displayName: 'bob',
            kind: 'standard',
            status: 'invited',
            roleID: 4,
            roleName: 'Project Observer',
            createdAt: null,
          },
        ]);
      }
    });

    it('shows a Project-Level User by display name', async () => {
      vi.mocked(repo.getProjectUsers).mockResolvedValue(
        ok([
          grantRow({
            username: 'pl-0123456789ab',
            firstName: 'Yohana M',
            kind: 'project_level',
            status: 'inactive',
          }),
        ])
      );

      const result = await getProjectUsers(projectId);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.data[0]).toMatchObject({ displayName: 'Yohana M', status: 'inactive' });
      }
    });

    it('returns one record per user, keeping the highest-priority project role', async () => {
      vi.mocked(repo.getProjectUsers).mockResolvedValue(
        ok([grantRow(), grantRow({ roleId: 2, roleName: ROLES.PROJECT_MANAGER })])
      );

      const result = await getProjectUsers(projectId);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.data).toHaveLength(1);
        expect(result.data[0].roleID).toBe(2);
        expect(result.data[0].roleName).toBe(ROLES.PROJECT_MANAGER);
      }
    });

    it('passes through repository errors', async () => {
      vi.mocked(repo.getProjectUsers).mockResolvedValue(err(ErrorCode.PROJECT_NOT_FOUND));

      const result = await getProjectUsers(projectId);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(ErrorCode.PROJECT_NOT_FOUND);
    });
  });

  describe('addProjectUsers', () => {
    const projectId = 1;
    const roleId = 3;
    const roleName = 'Project Translator';
    const userIds = [10, 20];
    const mockUsers = [userResponse(10, 'alice'), userResponse(20, 'bob')];

    beforeEach(() => {
      vi.clearAllMocks();
      givenProjectRoles();
      vi.mocked(repo.findProjectOrganization).mockResolvedValue(ORG_ID);
      vi.mocked(getUserIdsInOrg).mockResolvedValue(new Set(userIds));
    });

    const createdBy = 5;

    it('returns USER_NOT_FOUND if any userId does not exist', async () => {
      vi.mocked(usersService.getUsersByIds).mockResolvedValue(ok([userResponse(10, 'alice')]));

      const result = await addProjectUsers(createdBy, projectId, [10, 99], roleId, roleName);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(ErrorCode.USER_NOT_FOUND);
      expect(repo.insertProjectUsers).not.toHaveBeenCalled();
    });

    it('returns INTERNAL_ERROR if user lookup fails', async () => {
      vi.mocked(usersService.getUsersByIds).mockResolvedValue(err(ErrorCode.INTERNAL_ERROR));

      const result = await addProjectUsers(createdBy, projectId, userIds, roleId, roleName);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(ErrorCode.INTERNAL_ERROR);
      expect(repo.insertProjectUsers).not.toHaveBeenCalled();
    });

    it('returns NOT_FOUND for a role that is not a project role', async () => {
      vi.mocked(usersService.getUsersByIds).mockResolvedValue(ok(mockUsers));

      const result = await addProjectUsers(createdBy, projectId, userIds, 99, 'Org Manager');

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(ErrorCode.NOT_FOUND);
      expect(repo.insertProjectUsers).not.toHaveBeenCalled();
    });

    it('returns PROJECT_NOT_FOUND when the project does not exist', async () => {
      vi.mocked(usersService.getUsersByIds).mockResolvedValue(
        ok([userResponse(10, 'alice'), userResponse(20, 'bob')])
      );
      vi.mocked(repo.findProjectOrganization).mockResolvedValue(null);

      const result = await addProjectUsers(createdBy, projectId, userIds, roleId, roleName);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(ErrorCode.PROJECT_NOT_FOUND);
      expect(getUserIdsInOrg).not.toHaveBeenCalled();
      expect(repo.insertProjectUsers).not.toHaveBeenCalled();
    });

    it("returns USER_NOT_FOUND when a user is not in the project's organization", async () => {
      vi.mocked(usersService.getUsersByIds).mockResolvedValue(
        ok([userResponse(10, 'alice'), userResponse(20, 'bob')])
      );
      vi.mocked(getUserIdsInOrg).mockResolvedValue(new Set([10]));

      const result = await addProjectUsers(createdBy, projectId, userIds, roleId, roleName);

      expect(getUserIdsInOrg).toHaveBeenCalledWith(ORG_ID, userIds);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(ErrorCode.USER_NOT_FOUND);
      expect(repo.insertProjectUsers).not.toHaveBeenCalled();
    });

    it('returns USER_ALREADY_IN_PROJECT when the insert hits the unique grant', async () => {
      vi.mocked(usersService.getUsersByIds).mockResolvedValue(
        ok([userResponse(10, 'alice'), userResponse(20, 'bob')])
      );
      vi.mocked(repo.insertProjectUsers).mockRejectedValue(
        new Error('insert failed', {
          cause: { code: '23505', constraint_name: 'user_roles_unique' },
        })
      );

      const result = await addProjectUsers(createdBy, projectId, userIds, roleId, roleName);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(ErrorCode.USER_ALREADY_IN_PROJECT);
    });

    it('returns INTERNAL_ERROR and logs when a lookup throws', async () => {
      vi.mocked(usersService.getUsersByIds).mockResolvedValue(
        ok([userResponse(10, 'alice'), userResponse(20, 'bob')])
      );
      vi.mocked(getUserIdsInOrg).mockRejectedValue(new Error('connection lost'));

      const result = await addProjectUsers(createdBy, projectId, userIds, roleId, roleName);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(ErrorCode.INTERNAL_ERROR);
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Failed to bulk add users to project' })
      );
    });

    it('passes roleId through to the repository', async () => {
      vi.mocked(usersService.getUsersByIds).mockResolvedValue(ok(mockUsers));
      vi.mocked(repo.insertProjectUsers).mockResolvedValue([
        { projectId, userId: 10, roleId, createdAt: null },
        { projectId, userId: 20, roleId, createdAt: null },
      ]);

      await addProjectUsers(createdBy, projectId, userIds, roleId, roleName);

      expect(repo.insertProjectUsers).toHaveBeenCalledWith(
        createdBy,
        projectId,
        ORG_ID,
        userIds,
        roleId
      );
    });

    it('returns enriched user records with displayName and roleID on success', async () => {
      vi.mocked(usersService.getUsersByIds).mockResolvedValue(ok(mockUsers));
      vi.mocked(repo.insertProjectUsers).mockResolvedValue([
        { projectId, userId: 10, roleId, createdAt: null },
        { projectId, userId: 20, roleId, createdAt: null },
      ]);

      const result = await addProjectUsers(createdBy, projectId, userIds, roleId, roleName);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.data).toEqual([
          {
            projectId,
            userId: 10,
            roleId,
            roleName,
            createdAt: null,
            displayName: 'alice',
            kind: 'standard',
            status: 'verified',
            roleID: roleId,
          },
          {
            projectId,
            userId: 20,
            roleId,
            roleName,
            createdAt: null,
            displayName: 'bob',
            kind: 'standard',
            status: 'verified',
            roleID: roleId,
          },
        ]);
      }
    });
  });

  describe('updateProjectUserRole', () => {
    const createdBy = 5;
    const projectId = 1;
    const userId = 10;
    const roleId = 3;
    const roleName = 'Project Translator';
    const mockUser = userResponse(10, 'alice');

    beforeEach(() => {
      vi.clearAllMocks();
      givenProjectRoles();
    });

    it('returns FORBIDDEN if the caller tries to change their own role', async () => {
      const result = await updateProjectUserRole(userId, projectId, userId, roleId, roleName);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(ErrorCode.FORBIDDEN);
      expect(repo.updateProjectUserRole).not.toHaveBeenCalled();
    });

    it('returns USER_NOT_FOUND if the target userId does not exist', async () => {
      vi.mocked(usersService.getUsersByIds).mockResolvedValue(ok([]));

      const result = await updateProjectUserRole(createdBy, projectId, userId, roleId, roleName);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(ErrorCode.USER_NOT_FOUND);
      expect(repo.updateProjectUserRole).not.toHaveBeenCalled();
    });

    it('returns error if repository update fails', async () => {
      vi.mocked(usersService.getUsersByIds).mockResolvedValue(ok([mockUser]));
      vi.mocked(repo.updateProjectUserRole).mockResolvedValue(err(ErrorCode.USER_NOT_IN_PROJECT));

      // Observer: the role that clears chapters, so this fails if the update's error is ignored.
      const result = await updateProjectUserRole(
        createdBy,
        projectId,
        userId,
        ROLE_IDS[ROLES.PROJECT_OBSERVER],
        ROLES.PROJECT_OBSERVER
      );

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(ErrorCode.USER_NOT_IN_PROJECT);
      expect(repo.clearUserAssignments).not.toHaveBeenCalled();
    });

    it('returns NOT_FOUND for a role that is not a project role', async () => {
      vi.mocked(usersService.getUsersByIds).mockResolvedValue(ok([userResponse(userId, 'alice')]));

      const result = await updateProjectUserRole(createdBy, projectId, userId, 99, 'Org Manager');

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(ErrorCode.NOT_FOUND);
      expect(repo.updateProjectUserRole).not.toHaveBeenCalled();
    });

    it('takes a new Project Observer off their chapters and records the history', async () => {
      const observerRoleId = ROLE_IDS[ROLES.PROJECT_OBSERVER];
      vi.mocked(usersService.getUsersByIds).mockResolvedValue(ok([userResponse(userId, 'alice')]));
      vi.mocked(repo.updateProjectUserRole).mockResolvedValue(
        ok({
          projectId,
          userId,
          roleId: observerRoleId,
          roleName: ROLES.PROJECT_OBSERVER,
          createdAt: null,
        })
      );
      vi.mocked(repo.clearUserAssignments).mockResolvedValue([
        heldChapter({ id: 31, assignedUserId: userId, status: CHAPTER_ASSIGNMENT_STATUS.DRAFT }),
      ]);
      vi.mocked(repo.chapterHasContent).mockResolvedValue(false);

      const result = await updateProjectUserRole(
        createdBy,
        projectId,
        userId,
        observerRoleId,
        ROLES.PROJECT_OBSERVER
      );

      expect(result.ok).toBe(true);
      expect(repo.clearUserAssignments).toHaveBeenCalledWith(projectId, userId, tx);
      expect(chapterAssignmentService.recordUserAssignmentHistory).toHaveBeenCalledWith(
        tx,
        31,
        userId,
        'drafter',
        CHAPTER_ASSIGNMENT_STATUS.NOT_STARTED
      );
      expect(chapterAssignmentService.recordStatusHistory).toHaveBeenCalledWith(
        tx,
        31,
        CHAPTER_ASSIGNMENT_STATUS.NOT_STARTED
      );
    });

    it('returns INTERNAL_ERROR and logs when the update throws', async () => {
      vi.mocked(usersService.getUsersByIds).mockResolvedValue(ok([userResponse(userId, 'alice')]));
      vi.mocked(repo.updateProjectUserRole).mockRejectedValue(new Error('connection lost'));

      const result = await updateProjectUserRole(createdBy, projectId, userId, roleId, roleName);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(ErrorCode.INTERNAL_ERROR);
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Failed to update project user role' })
      );
    });

    it('returns updated and enriched user record on success', async () => {
      vi.mocked(usersService.getUsersByIds).mockResolvedValue(ok([mockUser]));
      vi.mocked(repo.updateProjectUserRole).mockResolvedValue(
        ok({ projectId, userId, roleId, roleName, createdAt: null })
      );

      const result = await updateProjectUserRole(createdBy, projectId, userId, roleId, roleName);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.data).toEqual({
          projectId,
          userId,
          roleId,
          roleName,
          createdAt: null,
          displayName: 'alice',
          kind: 'standard',
          status: 'verified',
          roleID: roleId,
        });
      }
      expect(repo.updateProjectUserRole).toHaveBeenCalledWith(
        projectId,
        userId,
        roleId,
        roleName,
        tx
      );
      expect(repo.clearUserAssignments).not.toHaveBeenCalled();
    });
  });

  describe('removeProjectUser', () => {
    const projectId = 1;
    const userId = 10;

    beforeEach(() => {
      vi.clearAllMocks();
      vi.mocked(usersService.getUsersByIds).mockResolvedValue(ok([userResponse(userId, 'alice')]));
    });

    it('refuses to remove a Project-Level User', async () => {
      const grants = [{ roleId: 3, roleName: ROLES.PROJECT_TRANSLATOR, orgId: ORG_ID, projectId }];
      vi.mocked(usersService.getUsersByIds).mockResolvedValue(
        ok([makeUserResponse({ id: userId, kind: 'project_level', orgGrants: grants })])
      );

      const result = await removeProjectUser(projectId, userId);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(ErrorCode.ACCESS_USER_NOT_REMOVABLE);
      expect(repo.removeProjectUser).not.toHaveBeenCalled();
    });

    it('returns USER_NOT_IN_PROJECT and leaves chapters alone when the user has no grant', async () => {
      vi.mocked(repo.removeProjectUser).mockResolvedValue(err(ErrorCode.USER_NOT_IN_PROJECT));

      const result = await removeProjectUser(projectId, userId);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(ErrorCode.USER_NOT_IN_PROJECT);
      expect(repo.clearUserAssignments).not.toHaveBeenCalled();
    });

    it('records the history of each chapter the user comes off', async () => {
      vi.mocked(repo.removeProjectUser).mockResolvedValue(ok(undefined));
      vi.mocked(repo.clearUserAssignments).mockResolvedValue([
        // Drafter of an empty draft: back to not started.
        heldChapter({ id: 1, assignedUserId: userId, status: CHAPTER_ASSIGNMENT_STATUS.DRAFT }),
        // Drafter of a draft with text: keeps its status.
        heldChapter({ id: 2, assignedUserId: userId, status: CHAPTER_ASSIGNMENT_STATUS.DRAFT }),
        heldChapter({
          id: 3,
          assignedUserId: 99,
          peerCheckerId: userId,
          status: CHAPTER_ASSIGNMENT_STATUS.PEER_CHECK,
        }),
        // Drafter past draft: still assigned, so no history.
        heldChapter({
          id: 4,
          assignedUserId: userId,
          status: CHAPTER_ASSIGNMENT_STATUS.PEER_CHECK,
        }),
      ]);
      vi.mocked(repo.chapterHasContent).mockResolvedValueOnce(false).mockResolvedValueOnce(true);

      const result = await removeProjectUser(projectId, userId);

      expect(result).toEqual(ok(undefined));
      expect(repo.removeProjectUser).toHaveBeenCalledWith(projectId, userId, tx);
      expect(repo.clearUserAssignments).toHaveBeenCalledWith(projectId, userId, tx);
      expect(repo.chapterHasContent).toHaveBeenCalledTimes(2);
      expect(repo.chapterHasContent).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ id: 1 }),
        tx
      );
      expect(repo.chapterHasContent).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ id: 2 }),
        tx
      );
      expect(vi.mocked(chapterAssignmentService.recordUserAssignmentHistory).mock.calls).toEqual([
        [tx, 1, userId, 'drafter', CHAPTER_ASSIGNMENT_STATUS.NOT_STARTED],
        [tx, 2, userId, 'drafter', CHAPTER_ASSIGNMENT_STATUS.DRAFT],
        [tx, 3, userId, 'peer_checker', CHAPTER_ASSIGNMENT_STATUS.PEER_CHECK],
      ]);
      expect(vi.mocked(chapterAssignmentService.recordStatusHistory).mock.calls).toEqual([
        [tx, 1, CHAPTER_ASSIGNMENT_STATUS.NOT_STARTED],
      ]);
    });

    it('returns INTERNAL_ERROR and logs when the transaction fails', async () => {
      vi.mocked(repo.removeProjectUser).mockRejectedValue(new Error('connection lost'));

      const result = await removeProjectUser(projectId, userId);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(ErrorCode.INTERNAL_ERROR);
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Failed to remove user from project' })
      );
    });
  });
});
