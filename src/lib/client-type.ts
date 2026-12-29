/**
 * The `x-client-type` header names the Fluent mobile build behind a request.
 * `mobile` is every build up to the sync conflict work; `mobileV2` is the first build
 * that handles the verse-audio upload rule (#552, fluent-mobile #1094). The version
 * travels in the value, so a later contract is one more value here and in `parse`.
 */
export const CLIENT_TYPE_HEADER = 'x-client-type';

export const CLIENT_TYPE = {
  MOBILE: 'mobile',
  MOBILE_V2: 'mobileV2',
} as const;

type MobileClientType = (typeof CLIENT_TYPE)[keyof typeof CLIENT_TYPE];

/** Exact, case-sensitive match, as the sign-in check always was. Anything else is not mobile. */
export function parseMobileClientType(value: string | null | undefined): MobileClientType | null {
  return value === CLIENT_TYPE.MOBILE || value === CLIENT_TYPE.MOBILE_V2 ? value : null;
}
