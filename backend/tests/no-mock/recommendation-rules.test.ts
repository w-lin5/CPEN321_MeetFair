import { isPlaceOpenAt } from '../../src/integrations/place-opening-hours';
import { rankCandidates } from '../../src/recommendation/scoring';

// Contracts of the internal recommendation interfaces that the REST endpoints never exercise: the endpoints require
// participants, remove duplicate places before ranking, and always pass the time of the search.
const DAY_MS = 86_400_000;

// Interface rankCandidates (internal; used by POST /api/meetups/:meetupId/recommendations/from-places)
describe('Unmocked: rankCandidates', () => {
  const place = (placeId: string, name: string) =>
    ({ placeId, name, address: '', location: { lat: 49.26, lng: -123.25 }, types: ['cafe'] });

  // Input: one place and no members
  // Expected status code: N/A (pure function call, no HTTP request)
  // Expected behavior: no score is computed, because an average over no members is undefined
  // Expected output: []
  test('ranks nothing when there are no members', () => {
    expect(rankCandidates([], [place('cafe', 'Cafe')], [])).toEqual([]);
  });

  // Input: one member; the same place ID listed twice with 10-minute trips, plus a different place 5 minutes away
  // Expected status code: N/A (pure function call, no HTTP request)
  // Expected behavior: the closer place ranks first; the equal entries keep their input order
  // Expected output: Closer, First listing, Second listing
  test('keeps the input order of equally scored entries for the same place', () => {
    const member = { userId: 'member', mode: 'WALK' as const, fairCredit: 0, preferences: [] };
    const places = [place('same', 'First listing'), place('same', 'Second listing'), place('closer', 'Closer')];

    const ranked = rankCandidates([member], places, [[600, 600, 300]]);

    expect(ranked.map(candidate => candidate.name)).toEqual(['Closer', 'First listing', 'Second listing']);
  });
});

// Interface isPlaceOpenAt (internal; used by the Google Places client)
describe('Unmocked: isPlaceOpenAt', () => {
  // Input: a venue with 24-hour weekly hours whose date-specific hours list no openings; a time 1 day from now and a time
  //        8 days from now, both without a request time
  // Expected status code: N/A (pure function call, no HTTP request)
  // Expected behavior: the 7-day window for date-specific hours starts today, so the closure applies only to the first time
  // Expected output: false; true
  test('applies date-specific hours to the next seven days when no request time is given', () => {
    const venue = {
      businessStatus: 'OPERATIONAL', timeZone: { id: 'UTC' },
      regularOpeningHours: { periods: [{ open: { day: 0, hour: 0 } }] },
      currentOpeningHours: { periods: [] },
    };

    expect(isPlaceOpenAt(venue, new Date(Date.now() + DAY_MS))).toBe(false);
    expect(isPlaceOpenAt(venue, new Date(Date.now() + 8 * DAY_MS))).toBe(true);
  });
});
