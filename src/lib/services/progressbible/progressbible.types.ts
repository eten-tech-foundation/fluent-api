import { z } from '@hono/zod-openapi';

/**
 * DreamFactory wraps table and view rows in `resource`. Rows are validated one at a time
 * (see progressbibleOrganizationRowSchema) so one bad row can't discard the whole list.
 */
export const progressbibleTableResponseSchema = z.object({
  resource: z.array(z.unknown()),
});

/** One row of `view_api_Organization_v1`, as ProgressBible sends it. */
export const progressbibleOrganizationRowSchema = z.object({
  OrganizationId: z.number().int().positive(),
  OrganizationName: z.string().trim().min(1),
});

/** An organization from ProgressBible's authoritative list, in Fluent's naming. */
export interface ProgressBibleOrganization {
  id: number;
  name: string;
}

export interface ProgressBibleOrganizationList {
  organizations: ProgressBibleOrganization[];
  /** Rows that failed validation; each is logged at warn by the client. */
  skippedInvalid: number;
}
