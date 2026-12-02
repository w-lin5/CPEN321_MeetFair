import { isPlaceOpenAt } from '../../src/integrations/place-opening-hours';
import { freezeDate } from '../helpers/clock';

const requestedAt = new Date('2025-02-03T20:00:00Z');
const daytime = {
  businessStatus: 'OPERATIONAL', timeZone: { id: 'America/Vancouver' },
  regularOpeningHours: { periods: Array.from({ length: 7 }, (_, day) => ({
    open: { day, hour: 9, minute: 0 }, close: { day, hour: 22, minute: 0 },
  })) },
};
const aroundTheClock = { ...daytime, regularOpeningHours: { periods: [{ open: { day: 0, hour: 0, minute: 0 } }] } };
const openAt = (place: unknown, instant: string) => isPlaceOpenAt(place, new Date(instant), requestedAt);

// Interface isPlaceOpenAt (pure)
describe('venue opening hours at the scheduled instant', () => {
  // Input: a Vancouver venue whose only regular period is null, has a null open, or has a null close; checked at 10:00 local time
  // Expected status code: N/A (pure function, no HTTP request)
  // Expected behavior: a malformed period never makes the venue count as open
  // Expected output: false
  test.each([null, { open: null }, { open: { day: 2, hour: 9 }, close: null }])('rejects malformed regular periods without inventing opening hours: %j', period => {
    expect(openAt({ ...daytime, regularOpeningHours: { periods: [period] } }, '2025-02-04T18:00:00Z')).toBe(false);
  });

  // Input: a 24-hour venue whose current (dated) hours contain a null, null-open or null-close period; checked at 01:03 local time
  // Expected status code: N/A (pure function, no HTTP request)
  // Expected behavior: malformed dated hours do not fall back to the 24-hour regular schedule
  // Expected output: false
  test.each([null, { open: null }, { open: { date: { year: 2025, month: 2, day: 4 } }, close: null }])('rejects malformed dated periods without falling back to a regular schedule: %j', period => {
    expect(openAt({ ...aroundTheClock, currentOpeningHours: { periods: [period] } }, '2025-02-04T09:03:00Z')).toBe(false);
  });

  // Input: a daytime venue whose current hours contain only { open: { day: 0 } }; checked at 01:03 local time
  // Expected status code: N/A (pure function, no HTTP request)
  // Expected behavior: the always-open marker in current hours overrides the daytime regular hours
  // Expected output: true
  test('accepts the provider always-open marker in current hours', () => {
    expect(openAt({ ...daytime, currentOpeningHours: { periods: [{ open: { day: 0 } }] } }, '2025-02-04T09:03:00Z')).toBe(true);
  });

  // Mocked behavior: the clock is frozen at the request time
  // Input: a 24-hour venue with empty current hours, checked the next day without passing a request date
  // Expected status code: N/A (pure function, no HTTP request)
  // Expected behavior: the current time is used as the start of the 7-day window, so the empty current hours mean closed
  // Expected output: false
  test('uses the controlled current date when the request date is omitted', () => {
    freezeDate(requestedAt);
    try {
      expect(isPlaceOpenAt({ ...aroundTheClock, currentOpeningHours: { periods: [] } }, new Date('2025-02-04T09:03:00Z'))).toBe(false);
    } finally { jest.useRealTimers(); }
  });
  // Input: a Vancouver venue open 09:00-22:00, checked at 09:03 UTC (01:03 local)
  // Expected status code: N/A (pure function, no HTTP request)
  // Expected behavior: the venue's local time is used, not the server's UTC clock
  // Expected output: false
  test('regression: 01:03 Vancouver is closed even when the server UTC clock reads 09:03', () => {
    expect(openAt(daytime, '2025-02-04T09:03:00Z')).toBe(false);
  });

  // Input: a Vancouver venue open 09:00-22:00, checked at 09:00, 21:59:59, 22:00 local time and on a summer-time date
  // Expected status code: N/A (pure function, no HTTP request)
  // Expected behavior: opening time is inclusive, closing time exclusive, and daylight saving time is respected
  // Expected output: true, true, false, true
  test.each([
    ['2025-02-04T17:00:00Z', true], // 09:00: opening inclusive
    ['2025-02-05T05:59:59Z', true],
    ['2025-02-05T06:00:00Z', false], // 22:00: closing exclusive
    ['2025-07-04T16:30:00Z', true], // summer offset, 09:30
  ])('uses venue local time and correct boundaries at %s', (instant, expected) => {
    expect(openAt(daytime, instant)).toBe(expected);
  });

  // Input: the same 09:00-22:00 hours and instant (09:03 UTC) for a Vancouver venue and a London venue
  // Expected status code: N/A (pure function, no HTTP request)
  // Expected behavior: each venue's own timezone decides its local time
  // Expected output: false for Vancouver; true for London
  test('uses a venue timezone rather than one hard-coded city or a fixed UTC offset', () => {
    const instant = '2025-02-04T09:03:00Z';
    expect(openAt(daytime, instant)).toBe(false);
    expect(openAt({ ...daytime, timeZone: { id: 'Europe/London' } }, instant)).toBe(true);
  });

  // Input: a venue open Monday 22:00-Tuesday 02:00 and Saturday 22:00-Sunday 02:00, checked inside, after, and across the week boundary
  // Expected status code: N/A (pure function, no HTTP request)
  // Expected behavior: periods that cross midnight and the end of the week are handled
  // Expected output: true, false, true
  test('handles overnight periods and the Saturday-to-Sunday week boundary', () => {
    const overnight = { ...daytime, regularOpeningHours: { periods: [
      { open: { day: 1, hour: 22 }, close: { day: 2, hour: 2 } },
      { open: { day: 6, hour: 22 }, close: { day: 0, hour: 2 } },
    ] } };
    expect(openAt(overnight, '2025-02-04T09:03:00Z')).toBe(true);
    expect(openAt(overnight, '2025-02-04T10:00:00Z')).toBe(false);
    expect(openAt(overnight, '2025-02-09T09:03:00Z')).toBe(true);
  });

  // Input: regular hours with only { open: { day: 0, hour: 0, minute: 0 } }, and with an empty open object
  // Expected status code: N/A (pure function, no HTTP request)
  // Expected behavior: fields Google omits because they are zero are read as 0, so both mean always open
  // Expected output: true for both
  test('recognizes the documented always-open marker and omitted protobuf zero values', () => {
    expect(openAt(aroundTheClock, '2025-02-04T09:03:00Z')).toBe(true);
    expect(openAt({ ...daytime, regularOpeningHours: { periods: [{ open: {} }] } }, '2025-02-04T09:03:00Z')).toBe(true);
  });

  // Input: a 24-hour venue whose business status is CLOSED_TEMPORARILY, CLOSED_PERMANENTLY, FUTURE_OPENING or missing
  // Expected status code: N/A (pure function, no HTTP request)
  // Expected behavior: only OPERATIONAL venues can be open
  // Expected output: false
  test.each(['CLOSED_TEMPORARILY', 'CLOSED_PERMANENTLY', 'FUTURE_OPENING', undefined])('rejects business status %s', businessStatus => {
    expect(openAt({ ...aroundTheClock, businessStatus }, '2025-02-04T09:03:00Z')).toBe(false);
  });

  // Input: a venue with no regular hours, empty periods, an invalid closing hour, only a UTC offset instead of a timezone, or an unknown timezone
  // Expected status code: N/A (pure function, no HTTP request)
  // Expected behavior: missing or unusable data is treated as not confirmed open
  // Expected output: false
  test.each([
    { regularOpeningHours: undefined },
    { regularOpeningHours: { periods: [] } },
    { regularOpeningHours: { periods: [{ open: { day: 2, hour: 9 }, close: { day: 2, hour: 99 } }] } },
    { timeZone: undefined, utcOffsetMinutes: -480 },
    { timeZone: { id: 'not-a-timezone' } },
  ])('does not treat missing or malformed availability data as open: %j', overrides => {
    expect(openAt({ ...daytime, ...overrides }, '2025-02-04T18:00:00Z')).toBe(false);
  });

  // Input: a 24-hour venue whose current hours are {} or have no periods
  // Expected status code: N/A (pure function, no HTTP request)
  // Expected behavior: a closure in the current hours wins over the regular schedule
  // Expected output: false
  test.each([{}, { periods: [] }])('a current closure does not fall back to the regular 24-hour schedule', currentOpeningHours => {
    expect(openAt({ ...aroundTheClock, currentOpeningHours }, '2025-02-04T09:03:00Z')).toBe(false);
  });

  const special = { periods: [{
    open: { date: { year: 2025, month: 2, day: 4 }, hour: 0 },
    close: { date: { year: 2025, month: 2, day: 4 }, hour: 2 },
  }] };

  // Input: a daytime venue with special hours 00:00-02:00 on one date; checked inside and outside those hours that day, and on the same times a week later
  // Expected status code: N/A (pure function, no HTTP request)
  // Expected behavior: dated hours replace the regular hours inside the 7-day window only; later dates use the regular schedule
  // Expected output: true, false, false, true
  test('dated exceptional hours override regular hours for the current seven-day window', () => {
    const place = { ...daytime, currentOpeningHours: special };
    expect(openAt(place, '2025-02-04T09:03:00Z')).toBe(true);
    expect(openAt(place, '2025-02-04T18:00:00Z')).toBe(false);
    expect(openAt(place, '2025-02-11T09:03:00Z')).toBe(false); // do not repeat last week's exception
    expect(openAt(place, '2025-02-11T18:00:00Z')).toBe(true); // use the regular schedule beyond the window
  });

  // Input: daytime regular hours with openNow true checked at 01:03, and with openNow false checked at 10:00 local time
  // Expected status code: N/A (pure function, no HTTP request)
  // Expected behavior: openNow (about the current time) is ignored; the periods decide
  // Expected output: false; true
  test('does not use openNow to decide availability at a different meetup time', () => {
    expect(openAt({ ...daytime, regularOpeningHours: { ...daytime.regularOpeningHours, openNow: true } }, '2025-02-04T09:03:00Z')).toBe(false);
    expect(openAt({ ...daytime, regularOpeningHours: { ...daytime.regularOpeningHours, openNow: false } }, '2025-02-04T18:00:00Z')).toBe(true);
  });

  // Input: dated hours from Saturday 22:00 to Sunday 23:59 marked truncated; checked at 01:03 Sunday and at 23:59:59 Sunday
  // Expected status code: N/A (pure function, no HTTP request)
  // Expected behavior: a dated period can cross midnight; a truncated closing time includes its final minute
  // Expected output: true; true
  test('handles dated overnight hours and a window-truncated final minute', () => {
    const place = { ...daytime, currentOpeningHours: { periods: [{
      open: { date: { year: 2025, month: 2, day: 8 }, hour: 22 },
      close: { date: { year: 2025, month: 2, day: 9 }, hour: 23, minute: 59, truncated: true },
    }] } };
    expect(openAt(place, '2025-02-09T09:03:00Z')).toBe(true);
    expect(openAt(place, '2025-02-10T07:59:59Z')).toBe(true);
  });

  // Input: an unparseable instant; a dated period starting on February 31
  // Expected status code: N/A (pure function, no HTTP request)
  // Expected behavior: invalid input is never treated as open
  // Expected output: false; false
  test('invalid instants or malformed dated periods are not accepted', () => {
    expect(openAt(daytime, 'invalid')).toBe(false);
    expect(openAt({ ...daytime, currentOpeningHours: { periods: [{
      open: { date: { year: 2025, month: 2, day: 31 } }, close: {},
    }] } }, '2025-02-04T18:00:00Z')).toBe(false);
  });
});
