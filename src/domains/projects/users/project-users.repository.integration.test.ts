import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import * as schema from '@/db/schema';
import { createTestSchema } from '@/db/testing/create-catalogue-schema';
import { ROLES } from '@/lib/roles';
import { ErrorCode } from '@/lib/types';

import * as repo from './project-users.repository';
import * as projectUsersService from './project-users.service';

// ── PGlite bootstrap ────────────────────────────────────────────────────────
const { client, database } = await vi.hoisted(async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  const client = new PGlite();
  return { client, database: drizzle(client) };
});

vi.mock('@/db', () => ({ db: database }));
vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

// ── Shared fixtures ──────────────────────────────────────────────────────────
// The manager making role changes. The service only checks it isn't the target.
const MANAGER_ID = 999_999;

let orgId: number;
let projectId: number;
let otherProjectId: number;
let projectUnitId: number;

// User pinned to projectId
let pinnedUserId: number;
// User with only an org-level grant (unpinned)
let unpinnedUserId: number;
// User pinned to otherProjectId (not to projectId)
let elsewhereUserId: number;
// User whose only row is the zero-permission Org Member anchor in orgId
let anchorOnlyUserId: number;
// User with the Org Member anchor plus an Org Member row pinned to projectId
let pinnedAnchorUserId: number;
// User with a row that names projectId but was recorded under another organization
let otherOrgRowUserId: number;
let otherOrgId: number;

// Role IDs populated after schema + roles seed
let pmRoleId: number;
let ptRoleId: number;
let poRoleId: number;
let memberRoleId: number;

let bibleId: number;
let bookId: number;

describe('project-users repository (PGlite integration)', () => {
  beforeAll(async () => {
    // ── Schema ────────────────────────────────────────────────────────────
    await createTestSchema(client, schema);

    // ── Seed: org + lang ──────────────────────────────────────────────────
    const [org] = await database
      .insert(schema.organizations)
      .values({ name: 'Test Org' })
      .returning();
    orgId = org.id;

    const [lang] = await database
      .insert(schema.languages)
      .values({ langName: 'English', langCodeIso6393: 'eng' })
      .returning();

    // ── Seed: bible + book ────────────────────────────────────────────────
    const [bible] = await database
      .insert(schema.bibles)
      .values({
        name: 'Test Bible',
        abbreviation: 'TB',
        languageId: lang.id,
      })
      .returning();
    bibleId = bible.id;

    const [book] = await database
      .insert(schema.books)
      .values({
        code: 'GEN',
        eng_display_name: 'Genesis',
      })
      .returning();
    bookId = book.id;

    // ── Seed: roles ───────────────────────────────────────────────────────
    const [pmRole, ptRole, poRole, omRole, memberRole] = await database
      .insert(schema.roles)
      .values([
        { name: ROLES.PROJECT_MANAGER },
        { name: ROLES.PROJECT_TRANSLATOR },
        { name: ROLES.PROJECT_OBSERVER },
        { name: ROLES.ORG_MANAGER },
        { name: ROLES.ORG_MEMBER },
      ])
      .returning();
    pmRoleId = pmRole.id;
    ptRoleId = ptRole.id;
    poRoleId = poRole.id;
    memberRoleId = memberRole.id;

    // ── Seed: projects ────────────────────────────────────────────────────
    const [project] = await database
      .insert(schema.projects)
      .values({
        name: 'Target Project',
        organization: orgId,
        sourceLanguage: lang.id,
        targetLanguage: lang.id,
      })
      .returning();
    projectId = project.id;

    const [otherProject] = await database
      .insert(schema.projects)
      .values({
        name: 'Other Project',
        organization: orgId,
        sourceLanguage: lang.id,
        targetLanguage: lang.id,
      })
      .returning();
    otherProjectId = otherProject.id;

    const [unit] = await database.insert(schema.project_units).values({ projectId }).returning();
    projectUnitId = unit.id;

    await database.insert(schema.project_unit_bible_books).values({
      projectUnitId,
      bibleId,
      bookId,
    });

    // ── Seed: users ───────────────────────────────────────────────────────
    const [pinned] = await database
      .insert(schema.users)
      .values({ username: 'pinned_user', email: 'pinned@example.com', firstName: 'Pinned' })
      .returning();
    pinnedUserId = pinned.id;

    const [unpinned] = await database
      .insert(schema.users)
      .values({ username: 'unpinned_user', email: 'unpinned@example.com' })
      .returning();
    unpinnedUserId = unpinned.id;

    const [elsewhere] = await database
      .insert(schema.users)
      .values({ username: 'elsewhere_user', email: 'elsewhere@example.com' })
      .returning();
    elsewhereUserId = elsewhere.id;

    // ── Seed: grants ──────────────────────────────────────────────────────
    // pinnedUserId  → project-pinned Translator on projectId
    await database.insert(schema.user_roles).values({
      userId: pinnedUserId,
      orgId,
      projectId,
      roleId: ptRoleId,
    });

    // unpinnedUserId → org-level Org Manager (no projectId)
    await database.insert(schema.user_roles).values({
      userId: unpinnedUserId,
      orgId,
      projectId: null,
      roleId: omRole.id,
    });

    // elsewhereUserId → project-pinned Translator on the OTHER project only
    await database.insert(schema.user_roles).values({
      userId: elsewhereUserId,
      orgId,
      projectId: otherProjectId,
      roleId: ptRoleId,
    });

    // Org Member anchor rows for pinned and elsewhere users (zero-permission anchors)
    await database.insert(schema.user_roles).values([
      { userId: pinnedUserId, orgId, projectId: null, roleId: memberRole.id },
      { userId: elsewhereUserId, orgId, projectId: null, roleId: memberRole.id },
    ]);

    const [otherOrg] = await database
      .insert(schema.organizations)
      .values({ name: 'Other Org' })
      .returning();
    otherOrgId = otherOrg.id;

    const [anchorOnly] = await database
      .insert(schema.users)
      .values({ username: 'anchor_only_user', email: 'anchor-only@example.com' })
      .returning();
    anchorOnlyUserId = anchorOnly.id;

    const [otherOrgRow] = await database
      .insert(schema.users)
      .values({ username: 'other_org_row_user', email: 'other-org-row@example.com' })
      .returning();
    otherOrgRowUserId = otherOrgRow.id;

    const [pinnedAnchor] = await database
      .insert(schema.users)
      .values({ username: 'pinned_anchor_user', email: 'pinned-anchor@example.com' })
      .returning();
    pinnedAnchorUserId = pinnedAnchor.id;

    await database.insert(schema.user_roles).values([
      { userId: anchorOnlyUserId, orgId, projectId: null, roleId: memberRole.id },
      { userId: pinnedAnchorUserId, orgId, projectId: null, roleId: memberRole.id },
      { userId: pinnedAnchorUserId, orgId, projectId, roleId: memberRole.id },
      // Names projectId, but under otherOrgId instead of the project's own organization.
      { userId: otherOrgRowUserId, orgId: otherOrgId, projectId, roleId: pmRoleId },
      { userId: otherOrgRowUserId, orgId: otherOrgId, projectId: null, roleId: memberRole.id },
    ]);
  }, 30_000);

  afterAll(async () => {
    await client.close();
  });

  // ── getProjectUsers ────────────────────────────────────────────────────────
  describe('getProjectUsers', () => {
    it('includes only the user pinned to the target project', async () => {
      const result = await repo.getProjectUsers(projectId);

      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const userIds = result.data.map((u) => u.userId);
      expect(userIds).toContain(pinnedUserId);
      expect(result.data.find((u) => u.userId === pinnedUserId)).toMatchObject({
        firstName: 'Pinned',
        kind: 'standard',
        status: 'invited',
      });
    });

    it('excludes the unpinned org-level user (Org Manager with no projectId grant)', async () => {
      const result = await repo.getProjectUsers(projectId);

      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const userIds = result.data.map((u) => u.userId);
      expect(userIds).not.toContain(unpinnedUserId);
    });

    it('excludes the user pinned to a different project', async () => {
      const result = await repo.getProjectUsers(projectId);

      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const userIds = result.data.map((u) => u.userId);
      expect(userIds).not.toContain(elsewhereUserId);
    });

    it('returns PROJECT_NOT_FOUND for an unknown project', async () => {
      const result = await repo.getProjectUsers(99999);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(ErrorCode.PROJECT_NOT_FOUND);
    });
  });

  // ── resolveIsProjectMember ─────────────────────────────────────────────────
  describe('resolveIsProjectMember', () => {
    it('counts a role pinned to the project', async () => {
      expect(await repo.resolveIsProjectMember(projectId, pinnedUserId)).toBe(true);
    });

    it('counts an org-wide role that carries permissions (Org Manager)', async () => {
      expect(await repo.resolveIsProjectMember(projectId, unpinnedUserId)).toBe(true);
    });

    it('does not count the Org Member anchor on its own', async () => {
      expect(await repo.resolveIsProjectMember(projectId, anchorOnlyUserId)).toBe(false);
    });

    it('does not count an Org Member row pinned to the project', async () => {
      expect(await repo.resolveIsProjectMember(projectId, pinnedAnchorUserId)).toBe(false);
    });

    it('does not count a role pinned to another project of the same organization', async () => {
      expect(await repo.resolveIsProjectMember(projectId, elsewhereUserId)).toBe(false);
    });

    it("does not count a row that names the project under another organization's id", async () => {
      expect(await repo.resolveIsProjectMember(projectId, otherOrgRowUserId)).toBe(false);
    });

    it('returns false for a project that does not exist', async () => {
      expect(await repo.resolveIsProjectMember(99999, pinnedUserId)).toBe(false);
    });
  });

  // ── updateProjectUserRole ──────────────────────────────────────────────────
  describe('updateProjectUserRole', () => {
    it('returns USER_NOT_IN_PROJECT and writes nothing for the unpinned org-level user', async () => {
      const before = await database
        .select()
        .from(schema.user_roles)
        .where(
          and(
            eq(schema.user_roles.userId, unpinnedUserId),
            eq(schema.user_roles.projectId, projectId)
          )
        );

      const result = await projectUsersService.updateProjectUserRole(
        MANAGER_ID,
        projectId,
        unpinnedUserId,
        pmRoleId,
        ROLES.PROJECT_MANAGER
      );

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(ErrorCode.USER_NOT_IN_PROJECT);

      // No project-pinned row was created
      const after = await database
        .select()
        .from(schema.user_roles)
        .where(
          and(
            eq(schema.user_roles.userId, unpinnedUserId),
            eq(schema.user_roles.projectId, projectId)
          )
        );
      expect(after).toHaveLength(before.length);
    });

    it('updates role for the pinned user and returns the new record', async () => {
      const result = await projectUsersService.updateProjectUserRole(
        MANAGER_ID,
        projectId,
        pinnedUserId,
        pmRoleId,
        ROLES.PROJECT_MANAGER
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.data.roleId).toBe(pmRoleId);
      expect(result.data.roleName).toBe(ROLES.PROJECT_MANAGER);

      // Restore to Translator so later tests start from a known state
      await projectUsersService.updateProjectUserRole(
        MANAGER_ID,
        projectId,
        pinnedUserId,
        ptRoleId,
        ROLES.PROJECT_TRANSLATOR
      );
    });

    it('clears chapter assignments when updating to Observer role', async () => {
      // Assign a chapter to pinnedUser on projectId
      const [assignment] = await database
        .insert(schema.chapter_assignments)
        .values({
          projectUnitId,
          bibleId,
          bookId,
          chapterNumber: 1,
          status: 'draft',
          assignedUserId: pinnedUserId,
          isAiEnabled: false,
        })
        .returning();

      const result = await projectUsersService.updateProjectUserRole(
        MANAGER_ID,
        projectId,
        pinnedUserId,
        poRoleId,
        ROLES.PROJECT_OBSERVER
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.roleId).toBe(poRoleId);

      // After role change to Observer, the drafter assignment should be cleared
      const [updated] = await database
        .select({ assignedUserId: schema.chapter_assignments.assignedUserId })
        .from(schema.chapter_assignments)
        .where(eq(schema.chapter_assignments.id, assignment.id));

      expect(updated.assignedUserId).toBeNull();

      // ...and records the unassignment and the status it fell back to
      const userHistory = await database
        .select()
        .from(schema.chapter_assignment_assigned_user_history)
        .where(
          eq(schema.chapter_assignment_assigned_user_history.chapterAssignmentId, assignment.id)
        );
      expect(userHistory).toMatchObject([
        { assignedUserId: pinnedUserId, role: 'drafter', status: 'not_started' },
      ]);
      const statusHistory = await database
        .select()
        .from(schema.chapter_assignment_status_history)
        .where(eq(schema.chapter_assignment_status_history.chapterAssignmentId, assignment.id));
      expect(statusHistory).toMatchObject([{ status: 'not_started' }]);

      // Clean up — restore role
      await projectUsersService.updateProjectUserRole(
        MANAGER_ID,
        projectId,
        pinnedUserId,
        ptRoleId,
        ROLES.PROJECT_TRANSLATOR
      );
    });
  });

  // ── removeProjectUser ──────────────────────────────────────────────────────
  describe('removeProjectUser', () => {
    it('returns USER_NOT_IN_PROJECT for the unpinned org-level user', async () => {
      const result = await projectUsersService.removeProjectUser(projectId, unpinnedUserId);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(ErrorCode.USER_NOT_IN_PROJECT);
    });

    it('preserves the elsewhere-project grant when removing from target project', async () => {
      // elsewhereUserId has no pin on projectId, so removal must fail (no row to delete)
      const result = await projectUsersService.removeProjectUser(projectId, elsewhereUserId);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(ErrorCode.USER_NOT_IN_PROJECT);

      // Their grant on otherProjectId must still be intact
      const [grant] = await database
        .select()
        .from(schema.user_roles)
        .where(
          and(
            eq(schema.user_roles.userId, elsewhereUserId),
            eq(schema.user_roles.projectId, otherProjectId)
          )
        );
      expect(grant).toBeDefined();
    });

    it('removes the pinned user grant and returns ok', async () => {
      // Add a temporary user to remove so pinnedUserId tests above stay consistent
      const [tempUser] = await database
        .insert(schema.users)
        .values({ username: 'temp_user', email: 'temp@example.com' })
        .returning();

      await database.insert(schema.user_roles).values({
        userId: tempUser.id,
        orgId,
        projectId,
        roleId: ptRoleId,
      });

      const result = await projectUsersService.removeProjectUser(projectId, tempUser.id);
      expect(result.ok).toBe(true);

      // Row is gone
      const rows = await database
        .select()
        .from(schema.user_roles)
        .where(
          and(eq(schema.user_roles.userId, tempUser.id), eq(schema.user_roles.projectId, projectId))
        );
      expect(rows).toHaveLength(0);

      // Both unrelated grants remain preserved
      const [unpinnedGrant] = await database
        .select()
        .from(schema.user_roles)
        .where(eq(schema.user_roles.userId, unpinnedUserId));
      expect(unpinnedGrant).toBeDefined();

      const [elsewhereGrant] = await database
        .select()
        .from(schema.user_roles)
        .where(eq(schema.user_roles.userId, elsewhereUserId));
      expect(elsewhereGrant).toBeDefined();
    });

    it("clears a removed drafter's chapter and records the history", async () => {
      const [drafter] = await database
        .insert(schema.users)
        .values({ username: 'drafter_to_remove', email: 'drafter-to-remove@example.com' })
        .returning();
      await database.insert(schema.user_roles).values({
        userId: drafter.id,
        orgId,
        projectId,
        roleId: ptRoleId,
      });
      const [assignment] = await database
        .insert(schema.chapter_assignments)
        .values({
          projectUnitId,
          bibleId,
          bookId,
          chapterNumber: 2,
          status: 'draft',
          assignedUserId: drafter.id,
          isAiEnabled: false,
        })
        .returning();

      const result = await projectUsersService.removeProjectUser(projectId, drafter.id);
      expect(result.ok).toBe(true);

      // No text was drafted, so the chapter goes back to not started.
      const [cleared] = await database
        .select({
          assignedUserId: schema.chapter_assignments.assignedUserId,
          status: schema.chapter_assignments.status,
        })
        .from(schema.chapter_assignments)
        .where(eq(schema.chapter_assignments.id, assignment.id));
      expect(cleared).toEqual({ assignedUserId: null, status: 'not_started' });

      const userHistory = await database
        .select()
        .from(schema.chapter_assignment_assigned_user_history)
        .where(
          eq(schema.chapter_assignment_assigned_user_history.chapterAssignmentId, assignment.id)
        );
      expect(userHistory).toMatchObject([
        { assignedUserId: drafter.id, role: 'drafter', status: 'not_started' },
      ]);
      const statusHistory = await database
        .select()
        .from(schema.chapter_assignment_status_history)
        .where(eq(schema.chapter_assignment_status_history.chapterAssignmentId, assignment.id));
      expect(statusHistory).toMatchObject([{ status: 'not_started' }]);
    });
  });

  // ── addProjectUsers ────────────────────────────────────────────────────────
  describe('addProjectUsers', () => {
    it('adds an org member once and answers USER_ALREADY_IN_PROJECT the second time', async () => {
      const [member] = await database
        .insert(schema.users)
        .values({ username: 'member_to_add', email: 'member-to-add@example.com' })
        .returning();
      await database
        .insert(schema.user_roles)
        .values({ userId: member.id, orgId, projectId: null, roleId: memberRoleId });

      const add = () =>
        projectUsersService.addProjectUsers(
          unpinnedUserId,
          projectId,
          [member.id],
          ptRoleId,
          ROLES.PROJECT_TRANSLATOR
        );

      const first = await add();
      expect(first.ok).toBe(true);
      if (first.ok) {
        expect(first.data).toMatchObject([
          { projectId, userId: member.id, roleId: ptRoleId, roleName: ROLES.PROJECT_TRANSLATOR },
        ]);
      }

      // The second insert hits the unique grant index.
      const second = await add();
      expect(second.ok).toBe(false);
      if (!second.ok) expect(second.error.code).toBe(ErrorCode.USER_ALREADY_IN_PROJECT);

      const grants = await database
        .select()
        .from(schema.user_roles)
        .where(
          and(eq(schema.user_roles.userId, member.id), eq(schema.user_roles.projectId, projectId))
        );
      expect(grants).toHaveLength(1);
    });
  });
});
