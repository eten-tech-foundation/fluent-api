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

export const createAccessUserRequestSchema = z
  .object({
    // Unique among the project's Project-Level Users, ignoring case.
    displayName: z.string().trim().min(1).max(100).openapi({ example: 'Yohana M' }),
    role: z.enum(ACCESS_USER_ROLES),
  })
  .openapi('CreateAccessUserRequest');

export const createdAccessUserSchema = z
  .object({
    user: userResponseSchema,
    role: z.enum(ACCESS_USER_ROLES),
    // Signs whoever opens it in as this user. Show it only to the manager who asked.
    accessLinkUrl: z.string().url(),
  })
  .openapi('CreatedAccessUser');

export type CreatedAccessUser = z.infer<typeof createdAccessUserSchema>;

export interface CreateAccessUserInput {
  projectId: number;
  displayName: string;
  role: AccessUserRole;
  /** users.id of the manager creating the user. */
  actorUserId: number;
  request: RequestOrigin;
}

/** What a valid Access Link signs in as. */
export interface AccessLinkSignIn {
  authUserId: string;
}
