import type {
  ProgressBibleOrganization,
  ProgressBibleOrganizationList,
} from '@/lib/services/progressbible/progressbible.types';

import type { StoredProgressBibleOrg } from './progressbible-orgs.types';

export function buildPbOrg(
  id: number,
  overrides: Partial<ProgressBibleOrganization> = {}
): ProgressBibleOrganization {
  return { id, name: `Organization ${id}`, ...overrides };
}

export function buildOrgList(
  organizations: ProgressBibleOrganization[],
  skippedInvalid = 0
): ProgressBibleOrganizationList {
  return { organizations, skippedInvalid };
}

export function buildStoredOrg(
  pbOrgId: number,
  overrides: Partial<StoredProgressBibleOrg> = {}
): StoredProgressBibleOrg {
  return { pbOrgId, name: `Organization ${pbOrgId}`, removedAt: null, ...overrides };
}
