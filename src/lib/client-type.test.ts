import { describe, expect, it } from 'vitest';

import { CLIENT_TYPE, parseMobileClientType } from './client-type';

describe('parseMobileClientType', () => {
  it.each([
    [CLIENT_TYPE.MOBILE, CLIENT_TYPE.MOBILE],
    [CLIENT_TYPE.MOBILE_V2, CLIENT_TYPE.MOBILE_V2],
  ])('knows %s', (value, expected) => {
    expect(parseMobileClientType(value)).toBe(expected);
  });

  it.each([undefined, null, '', 'web', 'Mobile', 'mobilev2', 'mobileV3', ' mobile'])(
    'is not a mobile build for %j',
    (value) => {
      expect(parseMobileClientType(value)).toBeNull();
    }
  );
});
