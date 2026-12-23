import type { PGlite } from '@electric-sql/pglite';
import type { PgliteDatabase } from 'drizzle-orm/pglite';

import { and, desc, eq, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';

import type { AccessUserRole } from '@/domains/projects/access-users/access-users.types';

import * as schema from '@/db/schema';
import { seedRbac } from '@/db/seeds/rbac';
import * as accessUsersService from '@/domains/projects/access-users/access-users.service';
import env from '@/env';
import { ROLES } from '@/lib/roles';
import { server } from '@/server/server';
import { signInAs } from '@/test/utils/session';

// What App Service forwards: the addresses the client sent, then the one it saw, with a port.
export const CLIENT_IP = '198.51.100.7';
const FORWARDED_FOR = `192.0.2.66, ${CLIENT_IP}:51234`;
export const CLIENT_AGENT = 'access-users-test';

/** Headers of a JSON request that came through the proxy from CLIENT_IP. */
export const CLIENT_HEADERS = {
  'Content-Type': 'application/json',
  'User-Agent': CLIENT_AGENT,
  'X-Forwarded-For': FORWARDED_FOR,
};

export interface Person {
  id: number;
  email: string;
  username: string;
  authUserId: string;
}

/** An organization with two projects, and the people who may or may not manage one of them. */
export interface AccessUsersWorld {
  orgId: number;
  /** The organization `otherOrgManager` manages. */
  otherOrgId: number;
  ownProjectId: number;
  siblingProjectId: number;
  people: Record<
    | 'projectManager'
    | 'orgManager'
    | 'superAdmin'
    | 'translator'
    | 'observer'
    | 'siblingProjectManager'
    | 'otherOrgManager',
    Person
  >;
}

/**
 * Runs `work` while a table is renamed away, so every query on it fails as it would if the
 * database broke in the middle of a request. The table comes back afterwards, even when
 * `work` throws.
 */
export async function withoutTable<T>(
  client: PGlite,
  table: 'access_links' | 'auth_audit_log' | 'chapter_assignment_assigned_user_history' | 'users',
  work: () => Promise<T>
): Promise<T> {
  await client.exec(`ALTER TABLE ${table} RENAME TO ${table}_hidden`);
  try {
    return await work();
  } finally {
    await client.exec(`ALTER TABLE ${table}_hidden RENAME TO ${table}`);
  }
}

// The token at the end of a link, after checking the link opens the fluent-web route.
export function tokenOf(accessLinkUrl: string): string {
  const prefix = `${env.FRONTEND_URL.replace(/\/+$/, '')}/a/`;
  expect(accessLinkUrl.startsWith(prefix)).toBe(true);
  const token = accessLinkUrl.slice(prefix.length);
  expect(token).toMatch(/^[\w-]{43}$/);
  return token;
}

async function roleId(database: PgliteDatabase, name: string): Promise<number> {
  const [row] = await database
    .select({ id: schema.roles.id })
    .from(schema.roles)
    .where(eq(schema.roles.name, name));
  return row.id;
}

async function insertPerson(
  database: PgliteDatabase,
  username: string,
  firstName: string | null = null
): Promise<Person> {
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
  database: PgliteDatabase,
  person: Person,
  role: string,
  orgId: number | null,
  projectId: number | null
) {
  await database
    .insert(schema.user_roles)
    .values({ userId: person.id, orgId, projectId, roleId: await roleId(database, role) });
}

/**
 * Fills a test database that already has the schema: two projects of one organization,
 * the roles with their permissions, and seven people. The test file must mock `@/db` with
 * this same database, because the permissions are seeded through it.
 */
export async function seedAccessUsersWorld(database: PgliteDatabase): Promise<AccessUsersWorld> {
  const [org, otherOrg] = await database
    .insert(schema.organizations)
    .values([{ name: 'Owning org' }, { name: 'Other org' }])
    .returning();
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

  const people = {
    projectManager: await insertPerson(database, 'project_manager'),
    orgManager: await insertPerson(database, 'org_manager'),
    superAdmin: await insertPerson(database, 'super_admin'),
    translator: await insertPerson(database, 'translator', 'Grace'),
    observer: await insertPerson(database, 'observer'),
    siblingProjectManager: await insertPerson(database, 'sibling_project_manager'),
    otherOrgManager: await insertPerson(database, 'other_org_manager'),
  };

  const grants: [Person, string, number | null, number | null][] = [
    [people.projectManager, ROLES.ORG_MEMBER, org.id, null],
    [people.translator, ROLES.ORG_MEMBER, org.id, null],
    [people.observer, ROLES.ORG_MEMBER, org.id, null],
    [people.siblingProjectManager, ROLES.ORG_MEMBER, org.id, null],
    [people.projectManager, ROLES.PROJECT_MANAGER, org.id, ownProject.id],
    [people.orgManager, ROLES.ORG_MANAGER, org.id, null],
    [people.superAdmin, ROLES.SUPER_ADMIN, null, null],
    [people.translator, ROLES.PROJECT_TRANSLATOR, org.id, ownProject.id],
    [people.observer, ROLES.PROJECT_OBSERVER, org.id, ownProject.id],
    [people.siblingProjectManager, ROLES.PROJECT_MANAGER, org.id, siblingProject.id],
    [people.otherOrgManager, ROLES.ORG_MANAGER, otherOrg.id, null],
  ];
  for (const [person, role, orgId, projectId] of grants) {
    await grant(database, person, role, orgId, projectId);
  }

  return {
    orgId: org.id,
    otherOrgId: otherOrg.id,
    ownProjectId: ownProject.id,
    siblingProjectId: siblingProject.id,
    people,
  };
}

/**
 * A standard user who is a member of the organization and a Translator in its own project.
 * For a test that changes their roles, which the shared people must keep.
 */
export async function makeStandardMember(
  database: PgliteDatabase,
  world: AccessUsersWorld,
  username: string
): Promise<Person> {
  const person = await insertPerson(database, username);
  await grant(database, person, ROLES.ORG_MEMBER, world.orgId, null);
  await grant(database, person, ROLES.PROJECT_TRANSLATOR, world.orgId, world.ownProjectId);
  return person;
}

/** One call to a route that manages the Access Link or the account of a Project-Level User. */
export interface ManageRoute {
  name: string;
  method: 'GET' | 'POST' | 'PATCH';
  path: (projectId: number, userId: number) => string;
  body?: object;
}

export const REVEAL_ROUTE: ManageRoute = {
  name: 'GET link',
  method: 'GET',
  path: (projectId, userId) => `/projects/${projectId}/access-users/${userId}/link`,
};

export const REGENERATE_ROUTE: ManageRoute = {
  name: 'POST link/regenerate',
  method: 'POST',
  path: (projectId, userId) => `/projects/${projectId}/access-users/${userId}/link/regenerate`,
};

export const REVOKE_ROUTE: ManageRoute = {
  name: 'POST revoke',
  method: 'POST',
  path: (projectId, userId) => `/projects/${projectId}/access-users/${userId}/revoke`,
};

export const RESTORE_ROUTE: ManageRoute = {
  name: 'POST restore',
  method: 'POST',
  path: (projectId, userId) => `/projects/${projectId}/access-users/${userId}/restore`,
};

export const PATCH_ROUTE: ManageRoute = {
  name: 'PATCH',
  method: 'PATCH',
  body: { displayName: 'Matrix name' },
  path: (projectId, userId) => `/projects/${projectId}/access-users/${userId}`,
};

export function callRoute(route: ManageRoute, projectId: number, userId: number) {
  return server.request(route.path(projectId, userId), {
    method: route.method,
    headers: CLIENT_HEADERS,
    body: route.body ? JSON.stringify(route.body) : undefined,
  });
}

export interface SeededAccessUser {
  id: number;
  accessLinkUrl: string;
}

let accessUserSequence = 0;

interface AccessUserOptions {
  displayName?: string;
  role?: AccessUserRole;
}

/**
 * A Project-Level User made the way the API makes one. Without a display name it gets one
 * no other call uses.
 */
export async function makeAccessUser(
  world: AccessUsersWorld,
  projectId: number,
  options: AccessUserOptions = {}
): Promise<SeededAccessUser> {
  accessUserSequence += 1;
  const result = await accessUsersService.createAccessUser({
    projectId,
    displayName: options.displayName ?? `Link user ${accessUserSequence}`,
    role: options.role ?? ROLES.PROJECT_TRANSLATOR,
    actorUserId: world.people.projectManager.id,
    request: { ipAddress: CLIENT_IP, userAgent: CLIENT_AGENT },
  });
  if (!result.ok) throw new Error(result.error.message);
  return { id: result.data.user.id, accessLinkUrl: result.data.accessLinkUrl };
}

export async function activeLinkOf(database: PgliteDatabase, userId: number) {
  const [link] = await database
    .select()
    .from(schema.access_links)
    .where(
      and(eq(schema.access_links.userId, userId), sql`${schema.access_links.revokedAt} IS NULL`)
    );
  return link;
}

export function auditRows(database: PgliteDatabase, event: string) {
  return database
    .select()
    .from(schema.authAuditLog)
    .where(eq(schema.authAuditLog.event, event))
    .orderBy(desc(schema.authAuditLog.id));
}

export async function sessionsOf(database: PgliteDatabase, authUserId: string) {
  return database
    .select()
    .from(schema.authSession)
    .where(eq(schema.authSession.userId, authUserId));
}

export async function insertSession(
  database: PgliteDatabase,
  authUserId: string,
  id: string = randomUUID()
): Promise<void> {
  await database.insert(schema.authSession).values({
    id,
    token: randomUUID(),
    userId: authUserId,
    expiresAt: new Date(Date.now() + 3_600_000),
  });
}

/** Signs in as a Project-Level User, with the session row `authenticate` reads. */
export async function signInAsAccessUser(database: PgliteDatabase, userId: number): Promise<void> {
  const [user] = await database
    .select({ email: schema.users.email, username: schema.users.username })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  await insertSession(database, await authUserIdOf(database, userId), `session-${user.username}`);
  signInAs(user);
}

/** The names of the roles the user holds in the project. */
export async function projectRoleOf(
  database: PgliteDatabase,
  userId: number,
  projectId: number
): Promise<string[]> {
  const rows = await database
    .select({ role: schema.roles.name })
    .from(schema.user_roles)
    .innerJoin(schema.roles, eq(schema.roles.id, schema.user_roles.roleId))
    .where(and(eq(schema.user_roles.userId, userId), eq(schema.user_roles.projectId, projectId)));
  return rows.map((row) => row.role);
}

/** The names of the roles the user holds anywhere in the organization, sorted. */
export async function orgRolesOf(
  database: PgliteDatabase,
  userId: number,
  orgId: number
): Promise<string[]> {
  const rows = await database
    .select({ role: schema.roles.name })
    .from(schema.user_roles)
    .innerJoin(schema.roles, eq(schema.roles.id, schema.user_roles.roleId))
    .where(and(eq(schema.user_roles.userId, userId), eq(schema.user_roles.orgId, orgId)));
  return rows.map((row) => row.role).sort();
}

let chapterSequence = 0;

/**
 * A draft chapter of one verse in the project, with the user as its drafter. Returns the
 * assignment id.
 */
export async function assignChapterTo(
  database: PgliteDatabase,
  projectId: number,
  userId: number
): Promise<number> {
  const [language] = await database.select({ id: schema.languages.id }).from(schema.languages);
  // Bibles and books are unique by name and code, so every call makes its own.
  chapterSequence += 1;
  const [bible] = await database
    .insert(schema.bibles)
    .values({
      name: `Test Bible ${chapterSequence}`,
      abbreviation: `TB${chapterSequence}`,
      languageId: language.id,
    })
    .returning();
  const [book] = await database
    .insert(schema.books)
    .values({ code: `B${chapterSequence}`, eng_display_name: `Book ${chapterSequence}` })
    .returning();
  const [unit] = await database.insert(schema.project_units).values({ projectId }).returning();
  await database
    .insert(schema.project_unit_bible_books)
    .values({ projectUnitId: unit.id, bibleId: bible.id, bookId: book.id });
  // The progress queries list a chapter only when its text has verses.
  await database
    .insert(schema.bible_texts)
    .values({ bibleId: bible.id, bookId: book.id, chapterNumber: 1, verseNumber: 1, text: 'One' });
  const [assignment] = await database
    .insert(schema.chapter_assignments)
    .values({
      projectUnitId: unit.id,
      bibleId: bible.id,
      bookId: book.id,
      chapterNumber: 1,
      status: 'draft',
      assignedUserId: userId,
      isAiEnabled: false,
    })
    .returning();
  return assignment.id;
}

export async function authUserIdOf(database: PgliteDatabase, userId: number): Promise<string> {
  const [row] = await database
    .select({ authUserId: schema.users.authUserId })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  return row.authUserId!;
}
