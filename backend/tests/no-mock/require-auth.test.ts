import type { Request } from 'express';

import { Unauthorized } from '../../src/common/errors';
import { getUserId } from '../../src/common/middleware/require-auth';

// Interface: getUserId
describe('Unmocked: getUserId', () => {
  // Input: request that went through requireAuth (userId set)
  // Expected status code: N/A (function call, no HTTP request)
  // Expected behavior: the id set by requireAuth is returned unchanged
  // Expected output: the user id
  test('Returns the authenticated user id', () => {
    expect(getUserId({ userId: 'abc' } as unknown as Request)).toBe('abc');
  });

  // Input: request that never passed requireAuth (userId unset)
  // Expected status code: N/A (function call; Unauthorized maps to 401)
  // Expected behavior: Unauthorized is thrown
  // Expected output: throws Unauthorized
  test('Throws when no user is attached', () => {
    expect(() => getUserId({} as unknown as Request)).toThrow(Unauthorized);
  });
});
