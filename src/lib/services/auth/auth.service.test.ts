import { beforeEach, describe, expect, it, vi } from 'vitest';

import * as userRolesService from '@/domains/user-roles/user-roles.service';
import * as mailgunService from '@/lib/services/notifications/mailgun.service';
import { err, ErrorCode, ok } from '@/lib/types';
import { makeUserResponse } from '@/test/utils/test-helpers';

import { inviteExistingUserToOrg } from './auth.service';

// ─── Mocks ────────────────────────────────────────────────────────────────────

vi.mock('@/domains/user-roles/user-roles.service', () => ({
  getRoleId: vi.fn(),
  grantRole: vi.fn(),
  inviteUserToOrg: vi.fn(),
}));

vi.mock('@/lib/services/notifications/mailgun.service', () => ({
  sendExistingUserOrgInviteEmail: vi.fn(),
}));

vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@/env', () => ({
  default: { FRONTEND_URL: 'https://app.fluent.test' },
}));

// ─── Sample data ──────────────────────────────────────────────────────────────

const existingUser = makeUserResponse({
  id: 42,
  email: 'joel@example.com',
  username: 'joel',
  firstName: 'Joel',
  lastName: 'George',
});

const baseInput = {
  existingUser,
  orgId: 2,
  projectId: 83,
  roleId: 2,
  createdBy: 59,
  orgName: 'orgb',
  inviterName: 'Patricia PM',
};

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('inviteExistingUserToOrg', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(userRolesService.inviteUserToOrg).mockResolvedValue(ok(undefined));
    vi.mocked(userRolesService.grantRole).mockResolvedValue(ok(undefined));
    vi.mocked(mailgunService.sendExistingUserOrgInviteEmail).mockResolvedValue(undefined);
  });

  it('refuses a Project-Level User before any write', async () => {
    const result = await inviteExistingUserToOrg({
      ...baseInput,
      existingUser: makeUserResponse({ id: 43, kind: 'project_level' }),
    });

    expect(result).toEqual(err(ErrorCode.ACCESS_USER_ROLE_NOT_ALLOWED));
    expect(userRolesService.inviteUserToOrg).not.toHaveBeenCalled();
    expect(userRolesService.grantRole).not.toHaveBeenCalled();
    expect(mailgunService.sendExistingUserOrgInviteEmail).not.toHaveBeenCalled();
  });

  it('creates anchor row before project grant', async () => {
    await inviteExistingUserToOrg(baseInput);

    expect(userRolesService.inviteUserToOrg).toHaveBeenCalledWith(
      existingUser.id,
      baseInput.orgId,
      baseInput.createdBy
    );
    // inviteUserToOrg must be called before grantRole
    const anchorOrder = vi.mocked(userRolesService.inviteUserToOrg).mock.invocationCallOrder[0]!;
    const grantOrder = vi.mocked(userRolesService.grantRole).mock.invocationCallOrder[0]!;
    expect(anchorOrder).toBeLessThan(grantOrder);
  });

  it('grants the project-scoped role with correct params', async () => {
    await inviteExistingUserToOrg(baseInput);

    expect(userRolesService.grantRole).toHaveBeenCalledWith({
      userId: existingUser.id,
      orgId: baseInput.orgId,
      projectId: baseInput.projectId,
      roleId: 2,
      createdBy: baseInput.createdBy,
    });
  });

  it('returns ok with user data on success', async () => {
    const result = await inviteExistingUserToOrg(baseInput);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.user.id).toBe(existingUser.id);
      expect(result.data.user.email).toBe(existingUser.email);
    }
  });

  it('sends login-link email with correct data', async () => {
    await inviteExistingUserToOrg(baseInput);

    expect(mailgunService.sendExistingUserOrgInviteEmail).toHaveBeenCalledWith({
      email: existingUser.email,
      firstName: existingUser.username,
      inviterName: baseInput.inviterName,
      orgName: baseInput.orgName,
      loginUrl: 'https://app.fluent.test/login',
    });
  });

  it('returns error when grantRole fails', async () => {
    vi.mocked(userRolesService.grantRole).mockResolvedValue(err(ErrorCode.INTERNAL_ERROR));

    const result = await inviteExistingUserToOrg(baseInput);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(ErrorCode.INTERNAL_ERROR);
    }
    // Email should NOT be sent if the grant failed
    expect(mailgunService.sendExistingUserOrgInviteEmail).not.toHaveBeenCalled();
  });

  it('handles missing orgName and inviterName gracefully', async () => {
    const minimalInput = {
      existingUser,
      orgId: 2,
      projectId: 83,
      roleId: 2,
      createdBy: 59,
    };

    const result = await inviteExistingUserToOrg(minimalInput);

    expect(result.ok).toBe(true);
    expect(mailgunService.sendExistingUserOrgInviteEmail).toHaveBeenCalledWith(
      expect.objectContaining({ inviterName: null, orgName: null })
    );
  });
});
