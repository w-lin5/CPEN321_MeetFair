import { searchNearby } from '../../src/integrations/places.client';
import { travelSeconds } from '../../src/integrations/routes.client';

// Contracts of the internal Google client interfaces that the REST endpoints never exercise: the recommendation
// endpoints always pass place types and a meetup time, and always request at least one origin and destination.
const UBC = { lat: 49.26, lng: -123.25 };
const originalKey = process.env.GOOGLE_PLACES_API_KEY;
let fetchMock: jest.SpiedFunction<typeof fetch>;

beforeEach(() => {
  process.env.GOOGLE_PLACES_API_KEY = 'google-clients-test-key';
  fetchMock = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected Google request'));
});
afterEach(() => {
  jest.restoreAllMocks();
  if (originalKey === undefined) delete process.env.GOOGLE_PLACES_API_KEY;
  else process.env.GOOGLE_PLACES_API_KEY = originalKey;
});

// Interface searchNearby (internal; used by the recommendation endpoints)
describe('Mocked: searchNearby', () => {
  // Mocked behavior: Google Places returns two venues whose only date-specific hours start yesterday; one closes
  //                  tomorrow and the other closed yesterday
  // Input: a center, without place types or a time
  // Expected status code: N/A (direct client call, no HTTP request to our API)
  // Expected behavior: one request for cafes; opening hours are checked against the current time
  // Expected output: only the venue that is open now
  test('searches for cafes that are open now when no types or time are given', async () => {
    const dayFromNow = (days: number) => {
      const day = new Date(Date.now() + days * 86_400_000);
      return { year: day.getUTCFullYear(), month: day.getUTCMonth() + 1, day: day.getUTCDate() };
    };
    const venue = (id: string, close: object) => ({
      id, displayName: { text: id }, location: { latitude: UBC.lat, longitude: UBC.lng }, types: ['cafe'],
      businessStatus: 'OPERATIONAL', timeZone: { id: 'UTC' },
      currentOpeningHours: { periods: [{ open: { date: dayFromNow(-1) }, close }] },
    });
    fetchMock.mockResolvedValueOnce(Response.json({ places: [
      venue('open-now', { date: dayFromNow(1), hour: 23 }),
      venue('closed-yesterday', { date: dayFromNow(-1), hour: 23 }),
    ] }));

    const found = await searchNearby(UBC);

    expect(found.map(place => place.placeId)).toEqual(['open-now']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).includedTypes).toEqual(['cafe']);
  });
});

// Interface travelSeconds (internal; used by recommendation generation and settlement)
describe('Mocked: travelSeconds', () => {
  // Mocked behavior: any request to Google fails the test
  // Input: no origins and one destination; two origins and no destinations
  // Expected status code: N/A (direct client call, no HTTP request to our API)
  // Expected behavior: Google is not called for an empty matrix
  // Expected output: no rows; one empty row per origin
  test('returns an empty matrix without calling Google', async () => {
    const origins = [{ location: UBC, mode: 'WALK' as const }, { location: UBC, mode: 'DRIVE' as const }];

    expect(await travelSeconds([], [UBC])).toEqual([]);
    expect(await travelSeconds(origins, [])).toEqual([[], []]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
