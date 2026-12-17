import { and, desc, eq, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '@/db/schema';
import { seedRbac } from '@/db/seeds/rbac';
import { createTestSchema } from '@/db/testing/create-catalogue-schema';
import * as accessUsersService from '@/domains/projects/access-users/access-users.service';
import { withoutAccessLinksTable } from '@/domains/projects/access-users/access-users.test-fixtures';
import env from '@/env';
import { auth } from '@/lib/auth';
import { logger } from '@/lib/logger';
import { ROLES } from '@/lib/roles';
import {
  decryptAccessLinkToken,
  hashAccessLinkToken,
  parseAccessLinkKey,
} from '@/lib/services/auth/access-link-token';
import { ErrorCode } from '@/lib/types';
import { server } from '@/server/server';
import { signInAs } from '@/test/utils/session';
import '@/domains/projects/access-users/access-users.route';
import '@/domains/users/users.route';

const { client, database } = await vi.hoisted(async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  const client = new PGlite();
  return { client, database: drizzle(client) };
});

// Only the session lookup and the logger are replaced. Users, grants, projects, links and
// audit rows come from real queries.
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
  authUserId: string;
}

interface CreatedAccessUser {
  user: {
    id: number;
    email: string;
    username: string;
    firstName: string | null;
    lastName: string | null;
    kind: string;
    status: string;
    createdBy: number | null;
  };
  role: string;
  accessLinkUrl: string;
}

// What App Service forwards: the addresses the client sent, then the one it saw, with a port.
const CLIENT_IP = '198.51.100.7';
const FORWARDED_FOR = `192.0.2.66, ${CLIENT_IP}:51234`;
const CLIENT_AGENT = 'access-users-test';

let orgId: number;
let ownProjectId: number;
let siblingProjectId: number;

let projectManager: Person;
let orgManager: Person;
let superAdmin: Person;
let translator: Person;
let observer: Person;
let siblingProjectManager: Person;
let otherOrgManager: Person;

async function roleId(name: string): Promise<number> {
  const [row] = await database
    .select({ id: schema.roles.id })
    .from(schema.roles)
    .where(eq(schema.roles.name, name));
  return row.id;
}

async function insertPerson(username: string, firstName: string | null = null): Promise<Person> {
  const authUserId = randomUUID();
  const email = `${username}@example.com`;
  await database.insert(schema.authUser).values({ id: authUserId, name: username, email });
  const [row] = await database
    .insert(schema.users)
    .values({ username, email, firstName, authUserId, status: 'verified' })
    .returning();
  return { id: row.id, email: row.email, username: row.username, authUserId };
}

async function grant(
  person: Person,
  role: string,
  grantOrgId: number | null,
  projectId: number | null
) {
  await database
    .insert(schema.user_roles)
    .values({ userId: person.id, orgId: grantOrgId, projectId, roleId: await roleId(role) });
}

function grantsOf(userId: number) {
  return database
    .select({
      orgId: schema.user_roles.orgId,
      projectId: schema.user_roles.projectId,
      role: schema.roles.name,
    })
    .from(schema.user_roles)
    .innerJoin(schema.roles, eq(schema.roles.id, schema.user_roles.roleId))
    .where(eq(schema.user_roles.userId, userId));
}

// Project-Level Users with this display name, compared the way the API compares them.
function accessUsersNamed(displayName: string) {
  return database
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(
      and(
        eq(schema.users.kind, 'project_level'),
        sql`lower(${schema.users.firstName}) = lower(${displayName})`
      )
    );
}

function createAccessUser(projectId: number, body: object) {
  return server.request(`/projects/${projectId}/access-users`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': CLIENT_AGENT,
      'X-Forwarded-For': FORWARDED_FOR,
    },
    body: JSON.stringify(body),
  });
}

async function created(res: Response): Promise<CreatedAccessUser> {
  expect(res.status).toBe(201);
  return (await res.json()) as CreatedAccessUser;
}

// The token at the end of the link, after checking the link opens the fluent-web route.
function tokenOf(accessLinkUrl: string): string {
  const prefix = `${env.FRONTEND_URL.replace(/\/+$/, '')}/a/`;
  expect(accessLinkUrl.startsWith(prefix)).toBe(true);
  const token = accessLinkUrl.slice(prefix.length);
  expect(token).toMatch(/^[\w-]{43}$/);
  return token;
}

describe('project-level users', () => {
  beforeAll(async () => {
    await createTestSchema(client, schema);

    const [org, otherOrg] = await database
      .insert(schema.organizations)
      .values([{ name: 'Owning org' }, { name: 'Other org' }])
      .returning();
    orgId = org.id;
    const [lang] = await database
      .insert(schema.languages)
      .values({ langName: 'English', langCodeIso6393: 'eng' })
      .returning();

    await database.insert(schema.roles).values(Object.values(ROLES).map((name) => ({ name })));
    await seedRbac();

    const [ownProject, siblingProject] = await database
      .insert(schema.projects)
      .values([
        {
          name: 'Own project',
          organization: org.id,
          sourceLanguage: lang.id,
          targetLanguage: lang.id,
        },
        {
          name: 'Sibling project',
          organization: org.id,
          sourceLanguage: lang.id,
          targetLanguage: lang.id,
        },
      ])
      .returning();
    ownProjectId = ownProject.id;
    siblingProjectId = siblingProject.id;

    projectManager = await insertPerson('project_manager');
    orgManager = await insertPerson('org_manager');
    superAdmin = await insertPerson('super_admin');
    translator = await insertPerson('translator', 'Grace');
    observer = await insertPerson('observer');
    siblingProjectManager = await insertPerson('sibling_project_manager');
    otherOrgManager = await insertPerson('other_org_manager');

    for (const person of [projectManager, translator, observer, siblingProjectManager]) {
      await grant(person, ROLES.ORG_MEMBER, orgId, null);
    }
    await grant(projectManager, ROLES.PROJECT_MANAGER, orgId, ownProjectId);
    await grant(orgManager, ROLES.ORG_MANAGER, orgId, null);
    await grant(superAdmin, ROLES.SUPER_ADMIN, null, null);
    await grant(translator, ROLES.PROJECT_TRANSLATOR, orgId, ownProjectId);
    await grant(observer, ROLES.PROJECT_OBSERVER, orgId, ownProjectId);
    await grant(siblingProjectManager, ROLES.PROJECT_MANAGER, orgId, siblingProjectId);
    await grant(otherOrgManager, ROLES.ORG_MANAGER, otherOrg.id, null);
  }, 60_000);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await client.close();
  });

  describe('POST /projects/{projectId}/access-users', () => {
    it('creates a Project Translator with no email address and no password', async () => {
      signInAs(projectManager);

      const body = await created(
        await createAccessUser(ownProjectId, {
          displayName: 'Yohana M',
          role: ROLES.PROJECT_TRANSLATOR,
        })
      );

      expect(body.role).toBe(ROLES.PROJECT_TRANSLATOR);
      expect(body.user).toMatchObject({
        firstName: 'Yohana M',
        lastName: null,
        kind: 'project_level',
        status: 'verified',
        createdBy: projectManager.id,
      });
      expect(body.user.email).toMatch(
        /^pl-[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}@fluent\.invalid$/
      );
      expect(body.user.username).toMatch(/^pl-[\da-f]{12}$/);

      const [authRow] = await database
        .select()
        .from(schema.authUser)
        .where(eq(schema.authUser.email, body.user.email));
      expect(authRow.name).toBe('Yohana M');
      const [userRow] = await database
        .select()
        .from(schema.users)
        .where(eq(schema.users.id, body.user.id));
      expect(userRow.authUserId).toBe(authRow.id);
      expect(
        await database
          .select()
          .from(schema.authAccount)
          .where(eq(schema.authAccount.userId, authRow.id))
      ).toEqual([]);

      const grants = await grantsOf(body.user.id);
      expect(grants).toHaveLength(2);
      expect(grants).toEqual(
        expect.arrayContaining([
          { orgId, projectId: null, role: ROLES.ORG_MEMBER },
          { orgId, projectId: ownProjectId, role: ROLES.PROJECT_TRANSLATOR },
        ])
      );
    });

    it('stores the Access Link encrypted and returns its fluent-web URL', async () => {
      signInAs(projectManager);

      const body = await created(
        await createAccessUser(ownProjectId, {
          displayName: 'Tablet 3',
          role: ROLES.PROJECT_TRANSLATOR,
        })
      );
      const token = tokenOf(body.accessLinkUrl);

      const links = await database
        .select()
        .from(schema.access_links)
        .where(eq(schema.access_links.userId, body.user.id));
      expect(links).toHaveLength(1);
      const [link] = links;
      expect(link).toMatchObject({ createdBy: projectManager.id, revokedAt: null });
      expect(link.tokenLookupHash).toBe(hashAccessLinkToken(token, env.BETTER_AUTH_SECRET));
      expect(link.tokenCiphertext).not.toContain(token);
      const key = parseAccessLinkKey(env.ACCESS_LINK_ENCRYPTION_KEY);
      expect(key).not.toBeNull();
      expect(decryptAccessLinkToken(link.tokenCiphertext, key!)).toBe(token);
    });

    it('never stores the token in plain text', async () => {
      signInAs(projectManager);

      const body = await created(
        await createAccessUser(ownProjectId, {
          displayName: 'Plain text check',
          role: ROLES.PROJECT_OBSERVER,
        })
      );
      const token = tokenOf(body.accessLinkUrl);

      const tables = [
        'access_links',
        'auth_audit_log',
        'auth_user',
        'auth_account',
        'auth_session',
        'auth_verification',
        'users',
        'user_roles',
      ];
      for (const table of tables) {
        const { rows } = await client.query<{ row: string }>(
          `SELECT row_to_json(t)::text AS row FROM ${table} t`
        );
        expect(
          rows.filter(({ row }) => row.includes(token)),
          table
        ).toEqual([]);
      }
    });

    it('records access_link.created under the acting manager', async () => {
      signInAs(projectManager);

      const body = await created(
        await createAccessUser(ownProjectId, {
          displayName: 'Audit check',
          role: ROLES.PROJECT_TRANSLATOR,
        })
      );

      const [link] = await database
        .select({ id: schema.access_links.id })
        .from(schema.access_links)
        .where(eq(schema.access_links.userId, body.user.id));
      const [event] = await database
        .select()
        .from(schema.authAuditLog)
        .where(eq(schema.authAuditLog.event, 'access_link.created'))
        .orderBy(desc(schema.authAuditLog.id))
        .limit(1);
      expect(event).toMatchObject({
        userId: projectManager.authUserId,
        ipAddress: CLIENT_IP,
        userAgent: CLIENT_AGENT,
        metadata: {
          actorUserId: projectManager.id,
          targetUserId: body.user.id,
          projectId: ownProjectId,
          accessLinkId: link.id,
        },
      });
    });

    it.each([
      ['an Org Manager of the organization', () => orgManager],
      ['a SuperAdmin', () => superAdmin],
    ])('lets %s create one', async (label, caller) => {
      signInAs(caller());

      const body = await created(
        await createAccessUser(ownProjectId, {
          displayName: `Made by ${label}`,
          role: ROLES.PROJECT_OBSERVER,
        })
      );

      expect(await grantsOf(body.user.id)).toEqual(
        expect.arrayContaining([{ orgId, projectId: ownProjectId, role: ROLES.PROJECT_OBSERVER }])
      );
    });

    it.each([
      ['a Translator of the project', () => translator, 403],
      ['an Observer of the project', () => observer, 403],
      ['a Project Manager of another project', () => siblingProjectManager, 404],
      ['an Org Manager of another organization', () => otherOrgManager, 404],
    ])('refuses %s and creates nothing', async (_label, caller, status) => {
      signInAs(caller());

      const res = await createAccessUser(ownProjectId, {
        displayName: 'Not allowed',
        role: ROLES.PROJECT_TRANSLATOR,
      });

      expect(res.status).toBe(status);
      expect(await accessUsersNamed('Not allowed')).toEqual([]);
    });

    it('answers 401 without a session', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(null);

      const res = await createAccessUser(ownProjectId, {
        displayName: 'No session',
        role: ROLES.PROJECT_TRANSLATOR,
      });

      expect(res.status).toBe(401);
      expect(await accessUsersNamed('No session')).toEqual([]);
    });

    it.each([ROLES.PROJECT_MANAGER, ROLES.ORG_MANAGER, ROLES.ORG_MEMBER, ROLES.SUPER_ADMIN])(
      'refuses the %s role',
      async (role) => {
        signInAs(projectManager);

        const res = await createAccessUser(ownProjectId, { displayName: `As ${role}`, role });

        expect(res.status).toBe(400);
        expect(await accessUsersNamed(`As ${role}`)).toEqual([]);
      }
    );

    it('refuses a blank display name', async () => {
      signInAs(projectManager);

      const res = await createAccessUser(ownProjectId, {
        displayName: '   ',
        role: ROLES.PROJECT_TRANSLATOR,
      });

      expect(res.status).toBe(400);
    });

    it('refuses a display name another PL User of the project has, ignoring case and spaces', async () => {
      signInAs(projectManager);
      await created(
        await createAccessUser(ownProjectId, {
          displayName: 'Team 2',
          role: ROLES.PROJECT_TRANSLATOR,
        })
      );

      const res = await createAccessUser(ownProjectId, {
        displayName: '  TEAM 2 ',
        role: ROLES.PROJECT_OBSERVER,
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        message: 'Display name is already taken in this project',
      });
      expect(await accessUsersNamed('team 2')).toHaveLength(1);
    });

    it('allows a display name a PL User of another project has', async () => {
      signInAs(orgManager);
      await created(
        await createAccessUser(siblingProjectId, {
          displayName: 'Elias',
          role: ROLES.PROJECT_TRANSLATOR,
        })
      );

      await created(
        await createAccessUser(ownProjectId, {
          displayName: 'Elias',
          role: ROLES.PROJECT_TRANSLATOR,
        })
      );

      expect(await accessUsersNamed('Elias')).toHaveLength(2);
    });

    it('does not count a standard user of the project with that first name', async () => {
      signInAs(projectManager);

      await created(
        await createAccessUser(ownProjectId, {
          displayName: 'Grace',
          role: ROLES.PROJECT_TRANSLATOR,
        })
      );
    });

    it('answers 503 and creates nothing while no encryption key is configured', async () => {
      const configuredKey = env.ACCESS_LINK_ENCRYPTION_KEY;
      env.ACCESS_LINK_ENCRYPTION_KEY = undefined;
      try {
        signInAs(projectManager);

        const res = await createAccessUser(ownProjectId, {
          displayName: 'No key',
          role: ROLES.PROJECT_TRANSLATOR,
        });

        expect(res.status).toBe(503);
        expect(await res.json()).toEqual({ message: 'Access links are not configured' });
        expect(await accessUsersNamed('No key')).toEqual([]);
        expect(logger.warn).toHaveBeenCalledWith(
          'ACCESS_LINK_ENCRYPTION_KEY is missing or is not base64 of 32 bytes'
        );
      } finally {
        env.ACCESS_LINK_ENCRYPTION_KEY = configuredKey;
      }
    });

    it('rolls the whole user back when a later step fails', async () => {
      signInAs(projectManager);

      const res = await withoutAccessLinksTable(client, async () =>
        createAccessUser(ownProjectId, {
          displayName: 'Half made',
          role: ROLES.PROJECT_TRANSLATOR,
        })
      );

      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ message: 'An unexpected error occurred' });
      expect(await accessUsersNamed('Half made')).toEqual([]);
      expect(
        await database.select().from(schema.authUser).where(eq(schema.authUser.name, 'Half made'))
      ).toEqual([]);
    });
  });

  describe('createAccessUser', () => {
    it('reports a project that is gone by the time it is locked', async () => {
      const result = await accessUsersService.createAccessUser({
        projectId: 999_999,
        displayName: 'Gone project',
        role: ROLES.PROJECT_TRANSLATOR,
        actorUserId: projectManager.id,
        request: { ipAddress: null, userAgent: null },
      });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(ErrorCode.PROJECT_NOT_FOUND);
      expect(await accessUsersNamed('Gone project')).toEqual([]);
    });
  });

  describe('GET /users/{id}', () => {
    it('says which kind of user it returns', async () => {
      signInAs(projectManager);
      const body = await created(
        await createAccessUser(ownProjectId, {
          displayName: 'Kind check',
          role: ROLES.PROJECT_TRANSLATOR,
        })
      );
      signInAs(orgManager);

      const accessUser = await server.request(`/users/${body.user.id}`);
      const standardUser = await server.request(`/users/${translator.id}`);

      expect(accessUser.status).toBe(200);
      expect(await accessUser.json()).toMatchObject({ id: body.user.id, kind: 'project_level' });
      expect(standardUser.status).toBe(200);
      expect(await standardUser.json()).toMatchObject({ id: translator.id, kind: 'standard' });
    });
  });
});
