import { and, eq, isNull, ne, or } from 'drizzle-orm';

import type { Result } from '@/lib/types';

import { db } from '@/db';
import { users } from '@/db/schema';
import { logger } from '@/lib/logger';
import { err, ErrorCode, ok } from '@/lib/types';

/**
 * Saves the acceptance and returns its date. When the version is already stored, the date
 * stays as it was. The condition is part of the UPDATE, so of two requests sent together
 * only the first one writes.
 */
export async function saveAcceptance(userId: number, termsVersion: string): Promise<Result<Date>> {
  try {
    const [saved] = await db
      .update(users)
      .set({ termsAcceptedAt: new Date(), termsVersion })
      .where(
        and(
          eq(users.id, userId),
          or(isNull(users.termsVersion), ne(users.termsVersion, termsVersion))
        )
      )
      .returning({ termsAcceptedAt: users.termsAcceptedAt });
    if (saved?.termsAcceptedAt) return ok(saved.termsAcceptedAt);

    const [stored] = await db
      .select({ termsAcceptedAt: users.termsAcceptedAt })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!stored?.termsAcceptedAt) return err(ErrorCode.USER_NOT_FOUND);
    return ok(stored.termsAcceptedAt);
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to save terms acceptance',
      context: { userId, termsVersion },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}
