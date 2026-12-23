import { z } from '@hono/zod-openapi';

export const acceptTermsRequestSchema = z.object({
  termsVersion: z.string().min(1).max(64),
});

export const termsAcceptanceSchema = z.object({
  termsAcceptedAt: z.date(),
  termsVersion: z.string(),
});

export type TermsAcceptance = z.infer<typeof termsAcceptanceSchema>;
