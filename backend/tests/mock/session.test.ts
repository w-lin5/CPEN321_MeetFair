import { Unauthorized } from '../../src/common/errors';
import { signSessionToken, verifySessionToken } from '../../src/common/session';
import { tuning } from '../../src/config';

const USER_ID = '507f1f77bcf86cd799439011';
const T0 = 1_700_000_000_000; // aligned to a whole second
const TTL_MS = tuning.jwtTtlSeconds * tuning.msPerSecond;

afterEach(() => jest.restoreAllMocks());

// Interface: signSessionToken / verifySessionToken
describe('Mocked: session token expiry', () => {
  // Mocked behavior: Date.now returns T0 while signing, then T0 + TTL - 1 ms while verifying
  // Input: token verified 1 ms before the TTL elapses (i.e., "app reopened days later")
  // Expected status code: N/A (function call, no HTTP request)
  // Expected behavior: still valid, so the user stays signed in
  // Expected output: USER_ID
  test('Valid until just before expiry', () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(T0);
    const token = signSessionToken(USER_ID);
    now.mockReturnValue(T0 + TTL_MS - 1);

    expect(verifySessionToken(token)).toBe(USER_ID);
  });

  // Mocked behavior: Date.now returns T0 while signing, then T0 + TTL while verifying
  // Input: token verified exactly at the TTL
  // Expected status code: N/A (function call; Unauthorized maps to 401)
  // Expected behavior: rejected with Unauthorized
  // Expected output: throws Unauthorized
  test('Rejected at expiry', () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(T0);
    const token = signSessionToken(USER_ID);
    now.mockReturnValue(T0 + TTL_MS);

    expect(() => verifySessionToken(token)).toThrow(Unauthorized);
  });
});
