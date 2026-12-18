import { and, asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '@/db/schema';
import { seedRbac } from '@/db/seeds/rbac';
import { createTestSchema } from '@/db/testing/create-catalogue-schema';
import { PERMISSIONS } from '@/lib/permissions';
import { PROJECT_ROLES, ROLES } from '@/lib/roles';
import { server } from '@/server/server';
import { signInAs } from '@/test/utils/session';
import '@/domains/projects/users/project-users.route';

const { client, database } = await vi.hoisted(async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  const client = new PGlite();
  return { client, database: drizzle(client) };
});

vi.mock('@/db', () => ({ db: database }));
vi.mock('@/lib/auth', () => ({
  auth: { api: { getSession: vi.fn() }, handler: vi.fn() },
}));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

interface Person {
  id: number;
  email: string;
  username: string;
}

let orgId: number;
let projectId: number;
let projectManager: Person;
let orgManager: Person;
let superAdmin: Person;
let updateOnlyCaller: Person;
let existingMember: Person;

let memberRoleId: number;
let ptRoleId: number;

const INVALID_ROLE_RESPONSE = {
  message: 'Invalid role: only project roles can be assigned to a project.',
};
const DENIED_ROLES = [ROLES.ORG_MEMBER, ROLES.ORG_MANAGER, ROLES.SUPER_ADMIN, 'Unknown Role'];

async function insertPerson(username: string): Promise<Person> {
  const [row] = await database
    .insert(schema.users)
    .values({ username, email: `${username}@example.com`, status: 'verified' })
    .returning();
  return { id: row.id, email: row.email, username: row.username };
}

async function insertOrgMember(username: string): Promise<Person> {
  const person = await insertPerson(username);
  await database
    .insert(schema.user_roles)
    .values({ userId: person.id, orgId, projectId: null, roleId: memberRoleId });
  return person;
}

function allGrantsOf(userId: number) {
  return database
    .select({
      id: schema.user_roles.id,
      orgId: schema.user_roles.orgId,
      projectId: schema.user_roles.projectId,
      role: schema.roles.name,
    })
    .from(schema.user_roles)
    .innerJoin(schema.roles, eq(schema.roles.id, schema.user_roles.roleId))
    .where(eq(schema.user_roles.userId, userId))
    .orderBy(asc(schema.user_roles.id));
}

function projectGrantsOf(userId: number) {
  return database
    .select({
      orgId: schema.user_roles.orgId,
      projectId: schema.user_roles.projectId,
      role: schema.roles.name,
    })
    .from(schema.user_roles)
    .innerJoin(schema.roles, eq(schema.roles.id, schema.user_roles.roleId))
    .where(and(eq(schema.user_roles.userId, userId), eq(schema.user_roles.projectId, projectId)));
}

function requestJson(method: 'POST' | 'PATCH', path: string, body: object) {
  return server.request(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('project-users routes role scope enforcement (PGlite integration)', () => {
  beforeAll(async () => {
    await createTestSchema(client, schema);

    const [org] = await database
      .insert(schema.organizations)
      .values({ name: 'Scope Test Org' })
      .returning();
    orgId = org.id;

    const [lang] = await database
      .insert(schema.languages)
      .values({ langName: 'English', langCodeIso6393: 'eng' })
      .returning();

    await database.insert(schema.roles).values(Object.values(ROLES).map((name) => ({ name })));
    await seedRbac();

    const seededRoles = await database.select().from(schema.roles);
    const roleIdByName = new Map(seededRoles.map((r) => [r.name, r.id]));
    memberRoleId = roleIdByName.get(ROLES.ORG_MEMBER)!;
    ptRoleId = roleIdByName.get(ROLES.PROJECT_TRANSLATOR)!;
    const pmRoleId = roleIdByName.get(ROLES.PROJECT_MANAGER)!;
    const omRoleId = roleIdByName.get(ROLES.ORG_MANAGER)!;
    const suRoleId = roleIdByName.get(ROLES.SUPER_ADMIN)!;

    // Custom role with project:update + project:view, but without role:assign:project
    const [updateOnlyRole] = await database
      .insert(schema.roles)
      .values({ name: 'Project Updater Only' })
      .returning();
    const seededPermissions = await database.select().from(schema.permissions);
    const permIdByName = new Map(seededPermissions.map((p) => [p.name, p.id]));
    await database.insert(schema.role_permissions).values([
      { roleId: updateOnlyRole.id, permissionId: permIdByName.get(PERMISSIONS.PROJECT_UPDATE)! },
      { roleId: updateOnlyRole.id, permissionId: permIdByName.get(PERMISSIONS.PROJECT_VIEW)! },
    ]);

    const [project] = await database
      .insert(schema.projects)
      .values({
        name: 'Scoped Project',
        organization: orgId,
        sourceLanguage: lang.id,
        targetLanguage: lang.id,
      })
      .returning();
    projectId = project.id;

    projectManager = await insertPerson('pm_caller');
    orgManager = await insertPerson('om_caller');
    superAdmin = await insertPerson('su_caller');
    updateOnlyCaller = await insertPerson('updater_only');
    existingMember = await insertPerson('existing_member');

    await database.insert(schema.user_roles).values([
      { userId: projectManager.id, orgId, projectId: null, roleId: memberRoleId },
      { userId: projectManager.id, orgId, projectId, roleId: pmRoleId },
      { userId: orgManager.id, orgId, projectId: null, roleId: memberRoleId },
      { userId: orgManager.id, orgId, projectId: null, roleId: omRoleId },
      { userId: superAdmin.id, orgId: null, projectId: null, roleId: suRoleId },
      { userId: updateOnlyCaller.id, orgId, projectId: null, roleId: memberRoleId },
      { userId: updateOnlyCaller.id, orgId, projectId, roleId: updateOnlyRole.id },
      { userId: existingMember.id, orgId, projectId: null, roleId: memberRoleId },
      { userId: existingMember.id, orgId, projectId, roleId: ptRoleId },
    ]);
  }, 30_000);

  beforeEach(() => {
    vi.clearAllMocks();
    signInAs(projectManager);
  });

  afterAll(async () => {
    await client.close();
  });

  describe('POST /projects/{projectId}/users', () => {
    it.each(DENIED_ROLES)(
      'rejects %s with 400 and persists no grant for Project Manager',
      async (roleName) => {
        const candidate = await insertOrgMember(
          `add_pm_${roleName.replace(/\W+/g, '_').toLowerCase()}`
        );
        const before = await allGrantsOf(candidate.id);

        const res = await requestJson('POST', `/projects/${projectId}/users`, {
          userIds: [candidate.id],
          roleName,
        });

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual(INVALID_ROLE_RESPONSE);
        expect(await allGrantsOf(candidate.id)).toEqual(before);
      }
    );

    it.each(DENIED_ROLES)(
      'rejects %s with 400 and persists no grant even for SuperAdmin',
      async (roleName) => {
        signInAs(superAdmin);
        const candidate = await insertOrgMember(
          `add_su_${roleName.replace(/\W+/g, '_').toLowerCase()}`
        );
        const before = await allGrantsOf(candidate.id);

        const res = await requestJson('POST', `/projects/${projectId}/users`, {
          userIds: [candidate.id],
          roleName,
        });

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual(INVALID_ROLE_RESPONSE);
        expect(await allGrantsOf(candidate.id)).toEqual(before);
      }
    );

    it('rejects a caller without role:assign:project with 403 and persists nothing', async () => {
      signInAs(updateOnlyCaller);
      const candidate = await insertOrgMember('add_denied_perm');
      const before = await allGrantsOf(candidate.id);

      const res = await requestJson('POST', `/projects/${projectId}/users`, {
        userIds: [candidate.id],
        roleName: ROLES.PROJECT_TRANSLATOR,
      });

      expect(res.status).toBe(403);
      expect(await allGrantsOf(candidate.id)).toEqual(before);
    });

    it.each(PROJECT_ROLES)(
      'allows adding a member with supported project role %s',
      async (roleName) => {
        const candidate = await insertOrgMember(
          `add_ok_${roleName.replace(/\W+/g, '_').toLowerCase()}`
        );

        const res = await requestJson('POST', `/projects/${projectId}/users`, {
          userIds: [candidate.id],
          roleName,
        });

        expect(res.status).toBe(201);
        expect(await projectGrantsOf(candidate.id)).toEqual([{ orgId, projectId, role: roleName }]);
      }
    );

    it('allows an Org Manager to add a member with a project role', async () => {
      signInAs(orgManager);
      const candidate = await insertOrgMember('add_om_ok');

      const res = await requestJson('POST', `/projects/${projectId}/users`, {
        userIds: [candidate.id],
        roleName: ROLES.PROJECT_MANAGER,
      });

      expect(res.status).toBe(201);
      expect(await projectGrantsOf(candidate.id)).toEqual([
        { orgId, projectId, role: ROLES.PROJECT_MANAGER },
      ]);
    });
  });

  describe('PATCH /projects/{projectId}/users/{userId}', () => {
    it.each(DENIED_ROLES)(
      'rejects %s with 400 and leaves existing grants unchanged for Project Manager',
      async (roleName) => {
        const before = await allGrantsOf(existingMember.id);

        const res = await requestJson(
          'PATCH',
          `/projects/${projectId}/users/${existingMember.id}`,
          { roleName }
        );

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual(INVALID_ROLE_RESPONSE);
        expect(await allGrantsOf(existingMember.id)).toEqual(before);
      }
    );

    it.each(DENIED_ROLES)(
      'rejects %s with 400 and leaves existing grants unchanged even for SuperAdmin',
      async (roleName) => {
        signInAs(superAdmin);
        const before = await allGrantsOf(existingMember.id);

        const res = await requestJson(
          'PATCH',
          `/projects/${projectId}/users/${existingMember.id}`,
          { roleName }
        );

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual(INVALID_ROLE_RESPONSE);
        expect(await allGrantsOf(existingMember.id)).toEqual(before);
      }
    );

    it('rejects a caller without role:assign:project with 403 and leaves existing grants unchanged', async () => {
      signInAs(updateOnlyCaller);
      const before = await allGrantsOf(existingMember.id);

      const res = await requestJson('PATCH', `/projects/${projectId}/users/${existingMember.id}`, {
        roleName: ROLES.PROJECT_OBSERVER,
      });

      expect(res.status).toBe(403);
      expect(await allGrantsOf(existingMember.id)).toEqual(before);
    });

    it.each(PROJECT_ROLES)(
      'allows updating a member to supported project role %s',
      async (roleName) => {
        const res = await requestJson(
          'PATCH',
          `/projects/${projectId}/users/${existingMember.id}`,
          { roleName }
        );

        expect(res.status).toBe(200);
        expect(await projectGrantsOf(existingMember.id)).toEqual([
          { orgId, projectId, role: roleName },
        ]);
      }
    );

    it('allows an Org Manager to update a member to a project role', async () => {
      signInAs(orgManager);

      const res = await requestJson('PATCH', `/projects/${projectId}/users/${existingMember.id}`, {
        roleName: ROLES.PROJECT_TRANSLATOR,
      });

      expect(res.status).toBe(200);
      expect(await projectGrantsOf(existingMember.id)).toEqual([
        { orgId, projectId, role: ROLES.PROJECT_TRANSLATOR },
      ]);
    });
  });
});
