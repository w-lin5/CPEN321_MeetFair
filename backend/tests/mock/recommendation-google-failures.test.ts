import request, { type Test } from 'supertest';
import { createApp } from '../../src/app';
import { RecommendationModel } from '../../src/recommendation/models';
import { setTransport } from '../../src/realtime/publisher';
import { MeetupModel } from '../../src/users-groups/models';
import { VoteModel } from '../../src/voting-fairness/models';
import { bearer } from '../helpers/auth';
import { clearDb, startDb, stopDb } from '../helpers/db';
import { addMember, addParticipants, createGroup, createMeetup, createUserN, futureScheduledAt, PARTICIPATION } from '../helpers/factories';

// Real routes, clients, services and MongoDB. Mock only Google's HTTP boundary.
const app = createApp();
const secret = 'google-failure-test-secret';
const originalKey = process.env.GOOGLE_PLACES_API_KEY;
const place = (number: number) => ({
  id: `open-venue-${number}`, displayName: { text: `Open venue ${number}` },
  location: { latitude: 49.26, longitude: -123.25 }, types: ['cafe'],
  businessStatus: 'OPERATIONAL', timeZone: { id: 'America/Vancouver' },
  regularOpeningHours: { periods: [{ open: { day: 0, hour: 0 } }] },
});
// A fixed-length tuple, so destructured and indexed fixtures are never undefined
const places = [place(1), place(2), place(3)] as const;
beforeAll(startDb);
beforeEach(() => { process.env.GOOGLE_PLACES_API_KEY = secret; });
afterEach(async () => {
  jest.restoreAllMocks();
  setTransport(null);
  if (originalKey === undefined) delete process.env.GOOGLE_PLACES_API_KEY;
  else process.env.GOOGLE_PLACES_API_KEY = originalKey;
  await clearDb();
});
afterAll(stopDb);

async function setup(endpoint: string, scheduledAt = new Date(futureScheduledAt())) {
  const organizer = await createUserN(1);
  const group = await createGroup(organizer.id);
  const meetup = await createMeetup(group.id, organizer.id, { scheduledAt });
  await addParticipants(meetup.id, [organizer.id]);
  const before = await MeetupModel.findById(meetup.id).lean();
  const events: unknown[] = [];
  setTransport((room, event, payload) => events.push({ room, event, payload }));
  return {
    meetupId: meetup.id,
    organizerId: organizer.id,
    groupId: group.id,
    call: (): Test => request(app).post(`/api/meetups/${meetup.id}/${endpoint}`).set('Authorization', bearer(organizer.id)),
    assertUnchanged: async () => {
      expect(await MeetupModel.findById(meetup.id).lean()).toEqual(before);
      expect(await RecommendationModel.countDocuments({ meetupId: meetup.id })).toBe(0);
      expect(await VoteModel.countDocuments({ meetupId: meetup.id })).toBe(0);
      expect(events).toEqual([]);
    },
  };
}

function googleResponses(...responses: Response[]) {
  const fetchMock = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected Google request'));
  for (const response of responses) fetchMock.mockResolvedValueOnce(response);
  return fetchMock;
}

// The UTC calendar date in the format of Google's date-specific opening hours
function calendarDate(date: Date) {
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

// A raw write stands in for an older meetup: the schema no longer accepts retired preference values
async function storePreferences(meetupId: string, preferences: string[]) {
  const { _id } = await MeetupModel.findById(meetupId).orFail();
  await MeetupModel.collection.updateOne({ _id }, { $set: { 'participants.0.preferences': preferences } });
}

const scenarios = [
  { endpoint: 'places/search', provider: 'Places', requests: 1, message: 'Unable to retrieve nearby places. Please try again later.' },
  { endpoint: 'recommendations/from-places', provider: 'Places', requests: 1, message: 'Unable to retrieve nearby places. Please try again later.' },
  { endpoint: 'recommendations/from-places', provider: 'Routes', requests: 2, message: 'Unable to estimate travel times. Please try again later.' },
] as const;

// Interface POST /api/meetups/:meetupId/places/search, POST /api/meetups/:meetupId/recommendations/from-places
describe.each(scenarios)('Mocked Google failures: $endpoint / $provider', scenario => {
  // Mocked behavior: global fetch: Google Places (or Routes, after a successful Places call) responds with HTTP 403, 429 or 500 and an error body containing a secret
  // Input: organizer previews places or generates recommendations for a valid SETUP meetup
  // Expected status code: 502
  // Expected behavior: the secret is not echoed; Google is called the expected number of times; meetup, recommendations, votes and events are unchanged
  // Expected output: { error: "Unable to retrieve nearby places. Please try again later." } or { error: "Unable to estimate travel times. Please try again later." }
  test.each([403, 429, 500])('sanitizes Google HTTP %i and preserves all meetup state', async status => {
    const fixture = await setup(scenario.endpoint);
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(url => {
      if (scenario.provider === 'Routes' && String(url).includes('places.googleapis.com')) {
        return Promise.resolve(new Response(JSON.stringify({ places })));
      }
      return Promise.resolve(new Response(JSON.stringify({ error: { message: secret } }), { status }));
    });
    const result = await fixture.call();
    expect(result.status).toBe(502);
    expect(result.body).toEqual({ error: scenario.message });
    expect(JSON.stringify(result.body)).not.toContain(secret);
    expect(fetchMock).toHaveBeenCalledTimes(scenario.requests);
    if (scenario.provider === 'Routes') expect(String(fetchMock.mock.calls[1]?.[0])).toContain('routes.googleapis.com');
    await fixture.assertUnchanged();
  });

  // Mocked behavior: AbortSignal.timeout returns a controllable signal; fetch waits until that signal aborts with a TimeoutError (no real 10-second sleep, fake clock or fake timers)
  // Input: organizer previews places or generates recommendations for a valid SETUP meetup, and the deadline fires while Google is being called
  // Expected status code: 502
  // Expected behavior: the 10-second deadline is passed to fetch; the abort is reported safely; meetup, recommendations, votes and events are unchanged
  // Expected output: { error: "Unable to retrieve nearby places. Please try again later." } or { error: "Unable to estimate travel times. Please try again later." }
  test('handles an aborted Google deadline without starting voting or leaking details', async () => {
    const fixture = await setup(scenario.endpoint);
    const controller = new AbortController();
    const deadline = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    let entered!: () => void;
    const fetching = new Promise<void>(resolve => { entered = resolve; });
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
      if (scenario.provider === 'Routes' && String(url).includes('places.googleapis.com')) {
        return new Response(JSON.stringify({ places }));
      }
      return new Promise<Response>((_resolve, reject) => {
        const signal = options?.signal;
        if (!signal) { reject(new Error('Missing timeout signal')); return; }
        // The abort reason is a DOMException, which is an Error.
        signal.addEventListener('abort', () => { reject(signal.reason as Error); }, { once: true });
        entered();
      });
    });
    // then() sends the request now and resolves with its response.
    const pending = fixture.call().then();
    try {
      await fetching;
      expect(deadline).toHaveBeenCalledWith(10_000);
      controller.abort(new DOMException(secret, 'TimeoutError'));
      const result = await pending;
      expect(result.status).toBe(502);
      expect(result.body).toEqual({ error: scenario.message });
      expect(JSON.stringify(result.body)).not.toContain(secret);
      expect(fetchMock).toHaveBeenCalledTimes(scenario.requests);
      await fixture.assertUnchanged();
    } finally {
      controller.abort();
      await pending;
    }
  });
});

// Interface POST /api/meetups/:meetupId/places/search
describe('Mocked: POST /api/meetups/:meetupId/places/search (provider data)', () => {
  // Mocked behavior: Google Places responds with {} (no places field) for an empty result
  // Input: organizer previews places for a valid SETUP meetup
  // Expected status code: 200
  // Expected behavior: voting is not opened and no candidates are saved
  // Expected output: { candidates: [], message: "No nearby places could be confirmed open at the meetup time." }
  test('treats an omitted places field as an empty search', async () => {
    const fixture = await setup('places/search');
    googleResponses(Response.json({}));
    const result = await fixture.call();
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ candidates: [], message: 'No nearby places could be confirmed open at the meetup time.' });
    await fixture.assertUnchanged();
  });

  // Mocked behavior: Google Places returns weekly hours, a dated closure, a dated special opening, incomplete opening-hours records, invalid addresses and a duplicate venue
  // Input: organizer previews places for a meetup two days from now at noon UTC
  // Expected status code: 200
  // Expected behavior: the current (date-specific) hours override weekly hours; invalid or duplicate entries are dropped; nothing is saved
  // Expected output: { candidates: [the weekly-open venue, the specially opened venue], message: null }
  test('filters a mixed provider response using the scheduled time and current-hours override', async () => {
    const scheduledAt = new Date(Date.now() + 2 * 86_400_000);
    scheduledAt.setUTCHours(12, 0, 0, 0);
    const fixture = await setup('places/search', scheduledAt);
    const [open, closed, malformed] = places;
    const day = scheduledAt.getUTCDay();
    const regularOpeningHours = { periods: [{ open: { day, hour: 9 }, close: { day, hour: 17 } }] };
    const valid = { ...open, timeZone: { id: 'UTC' }, regularOpeningHours, formattedAddress: '123 Test Street' };
    const date = { year: scheduledAt.getUTCFullYear(), month: scheduledAt.getUTCMonth() + 1, day: scheduledAt.getUTCDate() };
    const special = { ...closed, id: 'exceptional-open', timeZone: valid.timeZone, regularOpeningHours: { periods: [] },
      currentOpeningHours: { periods: [{ open: { date, hour: 11 }, close: { date, hour: 13 } }] } };
    googleResponses(Response.json({ places: [
      valid,
      { ...closed, timeZone: valid.timeZone, regularOpeningHours, currentOpeningHours: { periods: [] } },
      special,
      { ...malformed, id: 'invalid-hours', regularOpeningHours: { periods: [null, { open: null }] } },
      { ...malformed, id: 'invalid-address', formattedAddress: 42 },
      { ...malformed, id: 'oversized-address', formattedAddress: 'x'.repeat(301) },
      valid,
    ] }));
    const result = await fixture.call();
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ candidates: [
      { placeId: valid.id, name: valid.displayName.text, address: '123 Test Street', location: { lat: 49.26, lng: -123.25 }, types: ['cafe'] },
      { placeId: special.id, name: special.displayName.text, address: '', location: { lat: 49.26, lng: -123.25 }, types: ['cafe'] },
    ], message: null });
    await fixture.assertUnchanged();
  });

  // Mocked behavior: Google Places returns venues open from Saturday 22:00 until Sunday 01:00 or 00:30, plus a venue with an unsupported timezone
  // Input: organizer previews places for a meetup on a Sunday at 00:30 in the venue timezone
  // Expected status code: 200
  // Expected behavior: the overnight period wraps across the week boundary; a venue closing at the meetup time or with an unknown timezone is excluded; meetup state is unchanged
  // Expected output: { candidates: [the venue open until 01:00], message: null }
  test('keeps an overnight venue open across the week boundary until its closing time', async () => {
    const scheduledAt = new Date(Date.now() + 86_400_000);
    scheduledAt.setUTCDate(scheduledAt.getUTCDate() + (7 - scheduledAt.getUTCDay()) % 7);
    scheduledAt.setUTCHours(0, 30, 0, 0);
    const fixture = await setup('places/search', scheduledAt);
    const [overnight, closesAtMeetup, invalidZone] = places;
    const open = { day: 6, hour: 22 };
    const hours = (hour: number, minute: number) => ({ periods: [{ open, close: { day: 0, hour, minute } }] });
    googleResponses(Response.json({ places: [
      { ...overnight, timeZone: { id: 'UTC' }, regularOpeningHours: hours(1, 0) },
      { ...closesAtMeetup, timeZone: { id: 'UTC' }, regularOpeningHours: hours(0, 30) },
      { ...invalidZone, timeZone: { id: 'Unknown/Timezone' }, regularOpeningHours: hours(1, 0) },
    ] }));
    const result = await fixture.call();
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ candidates: [{ placeId: overnight.id, name: overnight.displayName.text, address: '',
      location: { lat: 49.26, lng: -123.25 }, types: ['cafe'] }], message: null });
    await fixture.assertUnchanged();
  });

  // Mocked behavior: Google Places returns HTTP 200 with a body that is not a list of places
  // Input: organizer previews places for a SETUP meetup
  // Expected status code: 502
  // Expected behavior: the body is not mistaken for an empty search; meetup, recommendations, votes and events are unchanged
  // Expected output: { error: "Unable to retrieve nearby places. Please try again later." }
  test.each([null, [], { places: 'invalid' }])('reports an unexpected Places body as an upstream failure: %j', async body => {
    const fixture = await setup('places/search');
    googleResponses(Response.json(body));
    const result = await fixture.call();
    expect(result.status).toBe(502);
    expect(result.body).toEqual({ error: 'Unable to retrieve nearby places. Please try again later.' });
    await fixture.assertUnchanged();
  });

  // Mocked behavior: Google Places returns an always-open venue without address or types, after seven always-open
  //                  entries that are each invalid in one way (not an object, identity, name, location or coordinates)
  // Input: organizer previews places for a SETUP meetup
  // Expected status code: 200
  // Expected behavior: invalid entries are dropped without failing the search; nothing is saved or broadcast
  // Expected output: only the valid venue, with address "" and types []
  test('drops venues without a usable identity or position and defaults optional details', async () => {
    const fixture = await setup('places/search');
    const [venue] = places;
    const invalid = (id: string, overrides: object) => ({ ...venue, id, ...overrides });
    googleResponses(Response.json({ places: [
      null,
      invalid('', {}),
      invalid('x'.repeat(257), {}),
      invalid('blank-name', { displayName: { text: '  ' } }),
      invalid('no-location', { location: undefined }),
      invalid('latitude-out-of-range', { location: { latitude: 90.1, longitude: 0 } }),
      invalid('text-longitude', { location: { latitude: 0, longitude: '-123.25' } }),
      { ...venue, types: undefined },
    ] }));
    const result = await fixture.call();
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ candidates: [
      { placeId: 'open-venue-1', name: 'Open venue 1', address: '', location: { lat: 49.26, lng: -123.25 }, types: [] },
    ], message: null });
    await fixture.assertUnchanged();
  });

  // Mocked behavior: Google Places returns venues whose status, timezone or weekly hours do not confirm they are open,
  //                  and one venue open from 00:00 to 01:00 on Sundays (Google omits the zero-valued day and hour)
  // Input: organizer previews places for a meetup on a Sunday at 00:30 in the venues' timezone
  // Expected status code: 200
  // Expected behavior: omitted zeros are read as Sunday midnight; every unconfirmed venue is excluded; nothing is saved
  // Expected output: only the Sunday venue
  test('reads omitted zero-valued hours and excludes venues whose weekly hours are not confirmed', async () => {
    const scheduledAt = new Date(Date.now() + 86_400_000);
    scheduledAt.setUTCDate(scheduledAt.getUTCDate() + (7 - scheduledAt.getUTCDay()) % 7);
    scheduledAt.setUTCHours(0, 30, 0, 0);
    const fixture = await setup('places/search', scheduledAt);
    const venue = (id: string, overrides: object) => ({ ...places[0], id, timeZone: { id: 'UTC' }, ...overrides });
    googleResponses(Response.json({ places: [
      venue('temporarily-closed', { businessStatus: 'CLOSED_TEMPORARILY' }),
      venue('no-timezone', { timeZone: undefined }),
      venue('no-hours', { regularOpeningHours: undefined }),
      venue('invalid-hour', { regularOpeningHours: { periods: [{ open: {}, close: { day: 1, hour: 24 } }] } }),
      venue('invalid-day', { regularOpeningHours: { periods: [{ open: {}, close: { day: 7, hour: 1 } }] } }),
      venue('sunday-opening', { regularOpeningHours: { periods: [{ open: {}, close: { hour: 1 } }] } }),
    ] }));
    const result = await fixture.call();
    expect(result.status).toBe(200);
    expect(result.body.candidates.map((candidate: { placeId: string }) => candidate.placeId)).toEqual(['sunday-opening']);
    expect(result.body.message).toBeNull();
    await fixture.assertUnchanged();
  });

  // Mocked behavior: every venue has 24-hour weekly hours, but all except one also have malformed date-specific hours
  //                  (such as February 31 or hour 24) that would include the meetup if their invalid fields were accepted or ignored
  // Input: organizer previews places for a meetup two days from now at noon in the venues' timezone
  // Expected status code: 200
  // Expected behavior: malformed date-specific hours exclude the venue, with no fallback to its weekly hours; nothing is saved
  // Expected output: only the venue without date-specific hours
  test('does not fall back to weekly hours when the date-specific hours are malformed', async () => {
    const scheduledAt = new Date(Date.now() + 2 * 86_400_000);
    scheduledAt.setUTCHours(12, 0, 0, 0);
    const fixture = await setup('places/search', scheduledAt);
    const date = calendarDate(scheduledAt);
    const open = { date };
    const close = { date, hour: 23 };
    const venue = (id: string, currentOpeningHours?: object) =>
      ({ ...places[0], id, timeZone: { id: 'UTC' }, currentOpeningHours });
    googleResponses(Response.json({ places: [
      venue('no-periods', {}),
      venue('null-period', { periods: [null] }),
      venue('null-opening', { periods: [{ open: null, close }] }),
      venue('no-opening-date', { periods: [{ open: {}, close }] }),
      venue('impossible-date', { periods: [{ open: { date: { year: 2025, month: 2, day: 31 } }, close }] }),
      venue('invalid-closing-hour', { periods: [{ open, close: { date, hour: 24 } }] }),
      venue('weekly-hours-only'),
    ] }));
    const result = await fixture.call();
    expect(result.status).toBe(200);
    expect(result.body.candidates.map((candidate: { placeId: string }) => candidate.placeId)).toEqual(['weekly-hours-only']);
    await fixture.assertUnchanged();
  });

  // Mocked behavior: Google Places returns venues without weekly hours. One has the always-open marker in its
  //                  date-specific hours; two close at 23:59, but Google marks only one of those times as truncated by its 7-day window
  // Input: organizer previews places for a meetup two days from now at 23:59:30 in the venues' timezone
  // Expected status code: 200
  // Expected behavior: a truncated closing time includes its final minute; a real 23:59 closing time does not; nothing is saved
  // Expected output: the always-open venue and the venue with the truncated closing time
  test('honours always-open and window-truncated date-specific hours', async () => {
    const scheduledAt = new Date(Date.now() + 2 * 86_400_000);
    scheduledAt.setUTCHours(23, 59, 30, 0);
    const fixture = await setup('places/search', scheduledAt);
    const date = calendarDate(scheduledAt);
    const close = { date, hour: 23, minute: 59 };
    const venue = (id: string, period: object) => ({ ...places[0], id, timeZone: { id: 'UTC' },
      regularOpeningHours: { periods: [] }, currentOpeningHours: { periods: [period] } });
    googleResponses(Response.json({ places: [
      venue('always-open', { open: {} }),
      venue('truncated-closing', { open: { date }, close: { ...close, truncated: true } }),
      venue('real-closing', { open: { date }, close }),
    ] }));
    const result = await fixture.call();
    expect(result.status).toBe(200);
    expect(result.body.candidates.map((candidate: { placeId: string }) => candidate.placeId))
      .toEqual(['always-open', 'truncated-closing']);
    await fixture.assertUnchanged();
  });

  // Mocked behavior: Google Places returns no matches and its request body is captured
  // Input: organizer previews places for a stored meetup that still has the retired STUDY preference, alone or with OUTDOORS
  // Expected status code: 200
  // Expected behavior: STUDY is ignored; Google receives the remaining preference's types, or cafes when none remain;
  //                    the meetup stays in SETUP and no recommendation is saved
  // Expected output: { candidates: [], message: "No nearby places could be confirmed open at the meetup time." }
  test.each([
    { preferences: ['STUDY'], includedTypes: ['cafe'] },
    { preferences: ['STUDY', 'OUTDOORS'], includedTypes: ['park'] },
  ])('searches $includedTypes for stored preferences $preferences', async ({ preferences, includedTypes }) => {
    const fixture = await setup('places/search');
    await storePreferences(fixture.meetupId, preferences);
    const fetchMock = googleResponses(Response.json({}));
    const result = await fixture.call();
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ candidates: [], message: 'No nearby places could be confirmed open at the meetup time.' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).includedTypes).toEqual(includedTypes);
    expect((await MeetupModel.findById(fixture.meetupId).orFail()).status).toBe('SETUP');
    expect(await RecommendationModel.countDocuments({ meetupId: fixture.meetupId })).toBe(0);
  });
});

// Interface POST /api/meetups/:meetupId/places/search, POST /api/meetups/:meetupId/recommendations/from-places
describe.each(['places/search', 'recommendations/from-places'])('Mocked: POST /api/meetups/:meetupId/%s (missing API key)', endpoint => {
  // Mocked behavior: GOOGLE_PLACES_API_KEY is unset, any Google request would fail, and the server log is captured
  // Input: organizer previews or generates recommendations for a SETUP meetup
  // Expected status code: 500
  // Expected behavior: Google is not called; the cause is logged on the server only; meetup state and events are unchanged
  // Expected output: { error: "Internal Server Error" }
  test('reports a generic server error without calling Google', async () => {
    const fixture = await setup(endpoint);
    const fetchMock = googleResponses();
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    delete process.env.GOOGLE_PLACES_API_KEY;
    const result = await fixture.call();
    expect(result.status).toBe(500);
    expect(result.body).toEqual({ error: 'Internal Server Error' });
    expect(log).toHaveBeenCalledWith('Unhandled error:', 'Missing required env var GOOGLE_PLACES_API_KEY');
    expect(fetchMock).not.toHaveBeenCalled();
    await fixture.assertUnchanged();
  });
});

// Interface POST /api/meetups/:meetupId/recommendations/from-places
describe('Mocked: POST /api/meetups/:meetupId/recommendations/from-places (ranking)', () => {
  const equalRoutes = () => Response.json(places.map((_, destinationIndex) => (
    { condition: 'ROUTE_EXISTS', destinationIndex, duration: '600s' })));

  // Mocked behavior: Google Places lists the same three venues in different orders; Google Routes gives each a 10-minute trip
  // Input: organizer generates recommendations
  // Expected status code: 201
  // Expected behavior: equal scores are ordered by place ID, not by Google's order; that order is saved and voting starts
  // Expected output: open-venue-1, open-venue-2, open-venue-3, all with the same total score
  test.each([[[0, 1, 2]], [[2, 0, 1]]])('orders equally scored venues by place ID for provider order %j', async order => {
    const fixture = await setup('recommendations/from-places');
    googleResponses(Response.json({ places: order.map(index => places.at(index)) }), equalRoutes());
    const result = await fixture.call();
    expect(result.status).toBe(201);
    const expectedIds = ['open-venue-1', 'open-venue-2', 'open-venue-3'];
    expect(result.body.candidates.map((candidate: { placeId: string }) => candidate.placeId)).toEqual(expectedIds);
    expect(result.body.candidates.map((candidate: { scores: { total: number } }) => candidate.scores.total)).toEqual([15, 15, 15]);
    const saved = await RecommendationModel.findOne({ meetupId: fixture.meetupId }).orFail();
    expect(saved.candidates.map(candidate => candidate.placeId)).toEqual(expectedIds);
    expect((await MeetupModel.findById(fixture.meetupId).orFail()).status).toBe('VOTING');
  });

  // Mocked behavior: Google Places returns three open parks and Google Routes gives each a 10-minute trip
  // Input: organizer generates recommendations; their stored preference is the retired STUDY value
  // Expected status code: 201
  // Expected behavior: STUDY cannot match any place type, so it adds no preference penalty to the saved scores
  // Expected output: three candidates with preference score 0 and total score 15
  test('does not penalize places for a retired stored preference', async () => {
    const fixture = await setup('recommendations/from-places');
    await storePreferences(fixture.meetupId, ['STUDY']);
    googleResponses(Response.json({ places: places.map(place => ({ ...place, types: ['park'] })) }), equalRoutes());
    const result = await fixture.call();
    expect(result.status).toBe(201);
    const saved = await RecommendationModel.findOne({ meetupId: fixture.meetupId }).lean().orFail();
    expect(saved.candidates.map(candidate => candidate.scores?.preference)).toEqual([0, 0, 0]);
    expect(saved.candidates.map(candidate => candidate.scores?.total)).toEqual([15, 15, 15]);
  });
});

// Interface POST /api/meetups/:meetupId/recommendations/from-places
describe('Mocked: POST /api/meetups/:meetupId/recommendations/from-places (Google Routes data)', () => {
  // Mocked behavior: Google Places returns three confirmed-open venues; Google Routes returns two valid routes and only malformed or unreachable entries (bad indices, invalid durations) for the third
  // Input: organizer generates recommendations for a valid SETUP meetup
  // Expected status code: 400
  // Expected behavior: no recommendation, vote, status change or event is persisted
  // Expected output: { error: "Not enough nearby places found. At least 3 are needed to start voting." }
  test('rejects generation when matrix entries leave fewer than three reachable places', async () => {
    const fixture = await setup('recommendations/from-places');
    const fetchMock = googleResponses(Response.json({ places }), Response.json([
        { condition: 'ROUTE_EXISTS', duration: '360s' },
        { condition: 'ROUTE_EXISTS', destinationIndex: 1, duration: '300s' },
        null,
        { condition: 'ROUTE_NOT_FOUND', destinationIndex: 2, duration: '120s' },
        { condition: 'ROUTE_EXISTS', originIndex: -1, destinationIndex: 2, duration: '120s' },
        { condition: 'ROUTE_EXISTS', originIndex: 0.5, destinationIndex: 2, duration: '120s' },
        { condition: 'ROUTE_EXISTS', destinationIndex: 3, duration: '120s' },
        { condition: 'ROUTE_EXISTS', destinationIndex: 2, duration: 120 },
        { condition: 'ROUTE_EXISTS', destinationIndex: 2, duration: '120' },
        { condition: 'ROUTE_EXISTS', destinationIndex: 2, duration: 'NaNs' },
        { condition: 'ROUTE_EXISTS', destinationIndex: 2, duration: '-30s' },
        { condition: 'ROUTE_EXISTS', destinationIndex: 2, duration: 's' },
      ]));
    const result = await fixture.call();
    expect(result.status).toBe(400);
    expect(result.body).toEqual({ error: 'Not enough nearby places found. At least 3 are needed to start voting.' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await fixture.assertUnchanged();
  });

  // Mocked behavior: Google Places returns three confirmed-open venues; Google Routes returns a non-array body with HTTP 200
  // Input: organizer generates recommendations for a valid SETUP meetup
  // Expected status code: 502
  // Expected behavior: no state is persisted and no success event is published
  // Expected output: { error: "Unable to estimate travel times. Please try again later." }
  test('handles an unexpected Routes response shape', async () => {
    const fixture = await setup('recommendations/from-places');
    googleResponses(Response.json({ places }), Response.json({ message: secret }));
    const result = await fixture.call();
    expect(result.status).toBe(502);
    expect(result.body).toEqual({ error: 'Unable to estimate travel times. Please try again later.' });
    await fixture.assertUnchanged();
  });

  // Mocked behavior: Google Places returns ten venues; Google Routes answers each requested batch with a matrix that omits zero indices and uses fractional durations
  // Input: organizer generates recommendations for a meetup with eleven transit riders and one walker
  // Expected status code: 201
  // Expected behavior: three Routes batches are sent (TRANSIT 10x10, TRANSIT 1x10, WALK 1x10); the meetup moves to VOTING
  // Expected output: candidates venue-0, venue-1, venue-2, each with the correct mode and travel estimate for all 12 members
  test('keeps travel estimates aligned across matrix batches and travel modes', async () => {
    const fixture = await setup('recommendations/from-places');
    const memberIds = [fixture.organizerId];
    for (let i = 2; i <= 12; i++) {
      const user = await createUserN(i);
      await addMember(fixture.groupId, user.id);
      memberIds.push(user.id);
    }
    const startLat = (index: number) => 49 + index / 100;
    const modeAt = (index: number) => index === 1 ? 'WALK' : 'TRANSIT';
    await MeetupModel.updateOne({ _id: fixture.meetupId }, { $set: { participants: memberIds.map((userId, index) => ({
      ...PARTICIPATION, userId, travelMode: modeAt(index), startLocation: { ...PARTICIPATION.startLocation, lat: startLat(index) },
    })) } });
    const venues = Array.from({ length: 10 }, (_, index) => ({ ...places[0], id: `venue-${index}` }));
    const requests: { mode: string; origins: number; destinations: number }[] = [];
    interface Waypoint { waypoint: { location: { latLng: { latitude: number } } } }
    const secondsFor = (member: number, venue: number) => 120.5 + member + venue * 60;
    jest.spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
      const host = new URL(String(url)).hostname;
      if (host === 'places.googleapis.com') return Promise.resolve(Response.json({ places: venues }));
      if (host !== 'routes.googleapis.com') return Promise.reject(new Error('Unexpected Google request'));
      const matrix = JSON.parse(String(options?.body)) as { origins: Waypoint[]; destinations: Waypoint[]; travelMode: string };
      requests.push({ mode: matrix.travelMode, origins: matrix.origins.length, destinations: matrix.destinations.length });
      return Promise.resolve(Response.json(matrix.origins.flatMap((origin, i) => matrix.destinations.map((_, j) => ({
        condition: 'ROUTE_EXISTS', originIndex: i || undefined, destinationIndex: j || undefined,
        duration: `${secondsFor(Math.round((origin.waypoint.location.latLng.latitude - 49) * 100), j)}s`,
      })))));
    });
    const result = await fixture.call();
    expect(result.status).toBe(201);
    expect(requests).toHaveLength(3);
    expect(requests).toEqual(expect.arrayContaining([
      { mode: 'TRANSIT', origins: 10, destinations: 10 },
      { mode: 'TRANSIT', origins: 1, destinations: 10 },
      { mode: 'WALK', origins: 1, destinations: 10 },
    ]));
    const saved = await RecommendationModel.findOne({ meetupId: fixture.meetupId }).orFail();
    const expectedIds = ['venue-0', 'venue-1', 'venue-2'];
    expect(result.body.candidates.map((candidate: { placeId: string }) => candidate.placeId)).toEqual(expectedIds);
    expect(saved.candidates.map(candidate => candidate.placeId)).toEqual(expectedIds);
    saved.candidates.forEach((candidate, venue) => {
      expect(candidate.travel.map(row => ({ userId: String(row.userId), mode: row.mode, seconds: row.seconds })))
        .toEqual(memberIds.map((userId, member) => ({ userId, mode: modeAt(member), seconds: secondsFor(member, venue) })));
    });
    expect((await MeetupModel.findById(fixture.meetupId).orFail()).status).toBe('VOTING');
  });
});
