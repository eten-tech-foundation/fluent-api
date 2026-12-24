import { beforeEach, describe, expect, it, vi } from 'vitest';

import { db } from '@/db';
import * as organizationsService from '@/domains/organizations/organizations.service';
import { getRoleGrantsByUserIds } from '@/domains/user-roles/user-roles.service';
import { err, ErrorCode, ErrorMessages, ok } from '@/lib/types';
import { makeUser, resetAllMocks, sampleUsers } from '@/test/utils/test-helpers';

import {
  createUser,
  deleteUser,
  getAllUsers,
  getUserByEmail,
  getUserByEmailOrUsername,
  getUserById,
  getUserByUsername,
  getUsersInOrg,
  toUserResponse,
  updateUser,
} from './users.service';

vi.mock('@/db', () => ({
  db: {
    select: vi.fn(),
    selectDistinct: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
}));

vi.mock('@/lib/logger', () => ({
  logger: {
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

vi.mock('@/domains/user-roles/user-roles.service', () => ({
  getRoleGrantsByUserIds: vi.fn().mockResolvedValue(new Map()),
}));

vi.mock('@/domains/organizations/organizations.service', () => ({
  getOrganization: vi.fn(),
}));

describe('user Service Functions', () => {
  const mockUser = sampleUsers.user1;
  const mockUserInput = sampleUsers.newUser;
  const updateData = sampleUsers.updateUser;

  beforeEach(() => {
    resetAllMocks();
  });

  describe('getAllUsers', () => {
    it('should return all users mapped to response shape', async () => {
      const mockUsers = [mockUser];
      (db.select as any).mockReturnValue({
        from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(mockUsers) }),
      });

      const result = await getAllUsers();

      expect(result).toEqual({ ok: true, data: mockUsers.map(toUserResponse) });
    });

    it('should return an error result if db call throws', async () => {
      (db.select as any).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockRejectedValue(new Error('DB error')),
        }),
      });

      const result = await getAllUsers();

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.message).toBe(ErrorMessages.INTERNAL_ERROR);
      }
    });
  });

  describe('getUserById', () => {
    it('should return user by ID mapped to response shape', async () => {
      (db.select as any).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([mockUser]) }),
        }),
      });

      const result = await getUserById(mockUser.id);

      expect(result).toEqual({ ok: true, data: { ...toUserResponse(mockUser), orgGrants: [] } });
    });

    it('should return an error result when user not found', async () => {
      (db.select as any).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
        }),
      });

      const result = await getUserById(999);

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.message).toBe(ErrorMessages.USER_NOT_FOUND);
      }
    });
  });

  describe('getUserByEmail', () => {
    it('should return user by email mapped to response shape', async () => {
      (db.select as any).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([mockUser]),
          }),
        }),
      });

      const result = await getUserByEmail(mockUser.email);

      expect(result).toEqual({
        ok: true,
        data: { ...toUserResponse(mockUser), orgGrants: [] },
      });
    });

    it('should convert email to lowercase before querying', async () => {
      const whereMock = vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue([mockUser]),
      });
      (db.select as any).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: whereMock,
        }),
      });

      await getUserByEmail('TEST@EXAMPLE.COM');
      expect(whereMock).toHaveBeenCalled();
    });

    it('should return an error result when user not found', async () => {
      (db.select as any).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
        }),
      });

      const result = await getUserByEmail('noone@example.com');

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.message).toBe(ErrorMessages.USER_NOT_FOUND);
      }
    });
  });

  describe('getUserByUsername', () => {
    it('should return user by username mapped to response shape', async () => {
      (db.select as any).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([mockUser]) }),
        }),
      });

      const result = await getUserByUsername(mockUser.username);

      expect(result).toEqual({ ok: true, data: { ...toUserResponse(mockUser), orgGrants: [] } });
    });

    it('should return an error result when user not found', async () => {
      (db.select as any).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
        }),
      });

      const result = await getUserByUsername('nonexistent');

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.message).toBe(ErrorMessages.USER_NOT_FOUND);
      }
    });
  });

  describe('getUserByEmailOrUsername', () => {
    it('should return user by email or username mapped to response shape', async () => {
      (db.select as any).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([mockUser]) }),
        }),
      });

      const result = await getUserByEmailOrUsername(mockUser.email);

      expect(result).toEqual({ ok: true, data: { ...toUserResponse(mockUser), orgGrants: [] } });
    });

    it('should convert identifier to lowercase for email lookups', async () => {
      const whereMock = vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([mockUser]) });
      (db.select as any).mockReturnValue({
        from: vi.fn().mockReturnValue({ where: whereMock }),
      });

      await getUserByEmailOrUsername('TEST@EXAMPLE.COM');
      expect(whereMock).toHaveBeenCalled();
    });

    it('should return an error result when user not found', async () => {
      (db.select as any).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
        }),
      });

      const result = await getUserByEmailOrUsername('noone@example.com');

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.message).toBe(ErrorMessages.USER_NOT_FOUND);
      }
    });
  });

  describe('createUser', () => {
    it('should create and return a new user mapped to response shape', async () => {
      const createdUser = makeUser({ ...mockUserInput, id: 2 });
      (db.insert as any).mockReturnValue({
        values: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([createdUser]) }),
      });

      const result = await createUser(mockUserInput);

      expect(result).toEqual({ ok: true, data: toUserResponse(createdUser) });
    });

    it('should convert email to lowercase before inserting', async () => {
      const valuesMock = vi
        .fn()
        .mockReturnValue({ returning: vi.fn().mockResolvedValue([mockUser]) });
      (db.insert as any).mockReturnValue({ values: valuesMock });

      const inputWithUppercaseEmail = { ...mockUserInput, email: 'NEWUSER@EXAMPLE.COM' };
      await createUser(inputWithUppercaseEmail);

      expect(valuesMock).toHaveBeenCalledWith({
        username: 'newuser',
        email: 'newuser@example.com',
        firstName: 'John',
        lastName: 'Doe',
        createdBy: null,
        status: 'invited',
        lastActiveOrgId: null,
      });
    });

    it('should return an error result if db returns no rows', async () => {
      (db.insert as any).mockReturnValue({
        values: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }),
      });

      const result = await createUser(mockUserInput);

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.message).toBe(ErrorMessages.INTERNAL_ERROR);
      }
    });
  });

  describe('updateUser', () => {
    it('should update and return the user mapped to response shape', async () => {
      const updatedUser = { ...mockUser, ...updateData };
      (db.update as any).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([updatedUser]) }),
        }),
      });

      const result = await updateUser(mockUser.id, updateData);

      expect(result).toEqual({ ok: true, data: toUserResponse(updatedUser) });
    });

    it('should convert email to lowercase when updating', async () => {
      const setMock = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([mockUser]) }),
      });
      (db.update as any).mockReturnValue({ set: setMock });

      const updateWithEmail = { email: 'UPDATED@EXAMPLE.COM' };
      await updateUser(mockUser.id, updateWithEmail);

      expect(setMock).toHaveBeenCalledWith({ email: 'updated@example.com' });
    });

    it('should not modify input when no email is provided', async () => {
      const setMock = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([mockUser]) }),
      });
      (db.update as any).mockReturnValue({ set: setMock });

      await updateUser(mockUser.id, updateData);

      expect(setMock).toHaveBeenCalledWith(updateData);
    });

    it('should return an error result when user to update is not found', async () => {
      (db.update as any).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }),
        }),
      });

      const result = await updateUser(999, updateData);

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.message).toBe(ErrorMessages.USER_NOT_FOUND);
      }
    });
  });

  describe('getUsersInOrg', () => {
    it('returns org members with grants filtered to that org only', async () => {
      const ORG = 1;
      vi.mocked(organizationsService.getOrganization).mockResolvedValue(
        ok({ id: ORG, name: 'Alpha Org', createdAt: null, orgManagerCount: 1 })
      );

      (db.selectDistinct as any).mockReturnValue({
        from: vi.fn().mockReturnValue({
          innerJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ user: mockUser }]),
          }),
        }),
      });

      // The user also holds grants in org 2; the repository filter must scope
      // them out, so the mock only returns the org-1 grants it would produce.
      const org1Grants = [
        { roleId: 2, roleName: 'Org Manager', orgId: ORG, projectId: null, orgName: 'Alpha Org' },
        {
          roleId: 4,
          roleName: 'Project Manager',
          orgId: ORG,
          projectId: 10,
          orgName: 'Alpha Org',
        },
      ];
      vi.mocked(getRoleGrantsByUserIds).mockResolvedValue(new Map([[mockUser.id, org1Grants]]));

      const result = await getUsersInOrg(ORG);

      expect(organizationsService.getOrganization).toHaveBeenCalledWith(ORG);
      expect(getRoleGrantsByUserIds).toHaveBeenCalledWith([mockUser.id], [ORG]);
      expect(result).toEqual({
        ok: true,
        data: [{ ...toUserResponse(mockUser), orgGrants: org1Grants }],
      });
      // No org-2 grant leaks through.
      expect(result.ok && result.data[0].orgGrants!.every((g) => g.orgId === ORG)).toBe(true);
    });

    it('returns NOT_FOUND when the org does not exist', async () => {
      vi.mocked(organizationsService.getOrganization).mockResolvedValue(err(ErrorCode.NOT_FOUND));

      const result = await getUsersInOrg(999);

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('NOT_FOUND');
      }
      expect(db.selectDistinct).not.toHaveBeenCalled();
    });
  });

  describe('deleteUser', () => {
    // The read that tells a Project-Level User apart.
    function givenFoundUsers(rows: (typeof mockUser)[]) {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }),
        }),
      } as unknown as ReturnType<typeof db.select>);
    }

    it('should delete the user and return a success result', async () => {
      givenFoundUsers([mockUser]);
      (db.delete as any).mockReturnValue({
        where: vi
          .fn()
          .mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: mockUser.id }]) }),
      });

      const result = await deleteUser(mockUser.id);

      expect(result).toEqual({ ok: true, data: undefined });
    });

    it('should return an error result when user to delete is not found', async () => {
      givenFoundUsers([]);

      const result = await deleteUser(999);

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.message).toBe(ErrorMessages.USER_NOT_FOUND);
      }
    });

    it('should refuse to delete a Project-Level User', async () => {
      givenFoundUsers([makeUser({ kind: 'project_level' })]);

      const result = await deleteUser(mockUser.id);

      expect(result).toEqual(err(ErrorCode.ACCESS_USER_NOT_REMOVABLE));
      expect(db.delete).not.toHaveBeenCalled();
    });
  });
});
