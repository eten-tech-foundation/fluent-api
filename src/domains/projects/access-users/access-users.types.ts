import { z } from '@hono/zod-openapi';

import type { RequestOrigin } from '@/lib/request-origin';

import { userResponseSchema } from '@/domains/users/users.types';
import { ROLES } from '@/lib/roles';

// Project-Level Users: people who sign in to one project with an Access Link instead of
// an email address and password. See docs/features/project-level-users/design.md.

/** The only roles a Project-Level User can hold. */
export const ACCESS_USER_ROLES = [ROLES.PROJECT_TRANSLATOR, ROLES.PROJECT_OBSERVER] as const;

export type AccessUserRole = (typeof ACCESS_USER_ROLES)[number];

/** What the audit log records about an Access Link (design.md, D22). */
export const ACCESS_LINK_AUDIT_EVENTS = {
  CREATED: 'access_link.created',
  VIEWED: 'access_link.viewed',
  REGENERATED: 'access_link.regenerated',
  REVOKED: 'access_link.revoked',
  RESTORED: 'access_link.restored',
} as const;

export type AccessLinkAuditEvent =
  (typeof ACCESS_LINK_AUDIT_EVENTS)[keyof typeof ACCESS_LINK_AUDIT_EVENTS];

const accessUserFields = {
  // Unique among the project's Project-Level Users, ignoring case.
  displayName: z.string().trim().min(1).max(100).openapi({ example: 'Yohana M' }),
  role: z.enum(ACCESS_USER_ROLES),
};

export const createAccessUserRequestSchema = z
  .object(accessUserFields)
  .openapi('CreateAccessUserRequest');

export const updateAccessUserRequestSchema = z
  .object({
    displayName: accessUserFields.displayName.optional(),
    role: accessUserFields.role.optional(),
  })
  .refine((body) => body.displayName !== undefined || body.role !== undefined, {
    message: 'Send displayName, role or both',
  })
  .openapi('UpdateAccessUserRequest');

export const accessUserSchema = z
  .object({ user: userResponseSchema, role: accessUserFields.role })
  .openapi('AccessUser');

export type AccessUser = z.infer<typeof accessUserSchema>;

export const createdAccessUserSchema = accessUserSchema
  .extend({
    // Signs whoever opens it in as this user. Show it only to the manager who asked.
    accessLinkUrl: z.string().url(),
  })
  .openapi('CreatedAccessUser');

export type CreatedAccessUser = z.infer<typeof createdAccessUserSchema>;

export const accessLinkSchema = z
  .object({
    // Signs whoever opens it in as the Project-Level User. Show it only to a manager.
    accessLinkUrl: z.string().url(),
  })
  .openapi('AccessLink');

export type AccessLink = z.infer<typeof accessLinkSchema>;

export interface CreateAccessUserInput {
  projectId: number;
  displayName: string;
  role: AccessUserRole;
  /** users.id of the manager creating the user. */
  actorUserId: number;
  request: RequestOrigin;
}

/** What a manager acts on: one Project-Level User of one project. */
export interface AccessUserActionInput {
  projectId: number;
  targetUserId: number;
  /** users.id of the manager. */
  actorUserId: number;
  request: RequestOrigin;
}

/** An edit of one Project-Level User of one project: a new name, a new role or both. */
export interface UpdateAccessUserInput {
  projectId: number;
  targetUserId: number;
  displayName?: string;
  role?: AccessUserRole;
}

/** What a valid Access Link signs in as. */
export interface AccessLinkSignIn {
  authUserId: string;
}
