import type { Result } from '@/lib/types';

import { err, ErrorCode, ok } from '@/lib/types';

import type { TermsAcceptance } from './terms-acceptance.types';

import { CURRENT_TERMS_VERSION } from './terms-acceptance.constants';
import * as repo from './terms-acceptance.repository';

/** Records that the user accepted the current version. Any other version is refused. */
export async function acceptTerms(
  userId: number,
  termsVersion: string
): Promise<Result<TermsAcceptance>> {
  if (termsVersion !== CURRENT_TERMS_VERSION) return err(ErrorCode.TERMS_VERSION_NOT_CURRENT);

  const result = await repo.saveAcceptance(userId, termsVersion);
  if (!result.ok) return result;
  return ok({ termsAcceptedAt: result.data, termsVersion });
}
