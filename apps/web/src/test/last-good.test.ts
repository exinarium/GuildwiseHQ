import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/client.ts';
import { isSessionEnded, lastGood } from '../lib/lastGood.ts';

describe('lastGood', () => {
  const data = { items: [1] };

  it('gives the data of a good fetch', () => {
    expect(lastGood({ data, error: null })).toBe(data);
  });

  it('keeps the last good data while a refresh fails with 500 or 403', () => {
    expect(lastGood({ data, error: new ApiError(500, 'internal', 'boom') })).toBe(data);
    expect(lastGood({ data, error: new ApiError(403, 'forbidden', 'no access') })).toBe(data);
    expect(lastGood({ data, error: new TypeError('Failed to fetch') })).toBe(data);
  });

  it('drops the data when the session ended (401)', () => {
    expect(lastGood({ data, error: new ApiError(401, 'unauthenticated', 'Not signed in') })).toBeUndefined();
  });

  it('has nothing when there never was a good fetch', () => {
    expect(lastGood({ data: undefined, error: new ApiError(500, 'internal', 'boom') })).toBeUndefined();
  });

  it('isSessionEnded is true only for a 401 ApiError', () => {
    expect(isSessionEnded(new ApiError(401, 'unauthenticated', 'x'))).toBe(true);
    expect(isSessionEnded(new ApiError(403, 'forbidden', 'x'))).toBe(false);
    expect(isSessionEnded(new Error('401'))).toBe(false);
    expect(isSessionEnded(null)).toBe(false);
  });
});
