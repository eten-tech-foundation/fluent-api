import { z } from '@hono/zod-openapi';

import { userResponseSchema } from '@/domains/users/users.types';

export const projectUserResponseSchema = z.object({
  projectId: z.number().int(),
  userId: z.number().int(),
  displayName: z.string(),
  status: userResponseSchema.shape.status,
  kind: userResponseSchema.shape.kind,
  roleID: z.number().int(),
  roleName: z.string(),
  createdAt: z.union([z.date(), z.string()]).nullable(),
});

export const projectIdParamSchema = z.object({
  projectId: z.coerce
    .number()
    .int()
    .positive()
    .openapi({
      param: { name: 'projectId', in: 'path', required: true },
    }),
});

export const projectUserParamSchema = z.object({
  projectId: z.coerce
    .number()
    .int()
    .positive()
    .openapi({
      param: { name: 'projectId', in: 'path', required: true },
    }),
  userId: z.coerce
    .number()
    .int()
    .positive()
    .openapi({
      param: { name: 'userId', in: 'path', required: true },
    }),
});

export const addProjectUserSchema = z.object({
  userIds: z.array(z.number().int().positive()).min(1, 'At least one user ID is required'),
  roleName: z.string().min(1),
});

export const updateProjectUserRoleBodySchema = z.object({
  roleName: z.string().min(1),
});

// Domain types inferred from zod

export type ProjectUserRecord = z.infer<typeof projectUserResponseSchema>;
export type AddProjectUserInput = z.infer<typeof addProjectUserSchema>;
export type UpdateProjectUserRoleInput = z.infer<typeof updateProjectUserRoleBodySchema>;
