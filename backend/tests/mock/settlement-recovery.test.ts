import request, { type Test } from 'supertest';
import { createApp } from '../../src/app';
import { TripModel } from '../../src/live-location/models';
import { RecommendationModel } from '../../src/recommendation/models';
import { setTransport } from '../../src/realtime/publisher';
import { meetupService } from '../../src/users-groups/meetup.service';
import { MeetupModel } from '../../src/users-groups/models';
import { FairCreditEntryModel, FairCreditModel, SettlementModel } from '../../src/voting-fairness/models';
import { fairCreditService } from '../../src/voting-fairness/fair-credit.service';
import { bearer } from '../helpers/auth';
import { clearDb, startDb, stopDb } from '../helpers/db';
import { addMember, CANDIDATES, createFinalizedMeetup, createGroup, createUserN } from '../helpers/factories';

const app = createApp();
beforeAll(startDb);
beforeEach(() => { jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected external HTTP request')); });
afterEach(async () => { jest.restoreAllMocks(); setTransport(null); await clearDb(); });
afterAll(stopDb);

async function setup() {
  const organizer = await createUserN(1);
  const member = await createUserN(2);
  const group = await createGroup(organizer.id);
  await addMember(group.id, member.id);
  const meetup = await createFinalizedMeetup(group.id, organizer.id, [organizer.id, member.id]);
  await MeetupModel.updateOne({ _id: meetup.id }, { $set: { scheduledAt: new Date(Date.now() - 60_000) } });
  const trips = [organizer, member].map((user, i) => ({ userId: user.id, mode: 'TRANSIT' as const,
    actualSeconds: i === 0 ? 1800 : 600, source: 'ESTIMATED' as const }));
  await RecommendationModel.create({ meetupId: meetup.id, candidates: [{ ...CANDIDATES[0], travel: trips.map(trip => ({
    userId: trip.userId, mode: trip.mode, seconds: trip.actualSeconds, normalizedSeconds: trip.actualSeconds,
  })) }] });
  const events: unknown[] = [];
  setTransport((room, event, payload) => events.push({ room, event, payload }));
  return { organizer, member, group, meetup, trips, events,
    settle: (): Test => request(app).post(`/api/meetups/${meetup.id}/settle`).set('Authorization', bearer(organizer.id)),
    assertNoCredits: async () => {
      expect(await FairCreditModel.countDocuments()).toBe(0);
      expect(await FairCreditEntryModel.countDocuments()).toBe(0);
      expect((await MeetupModel.findById(meetup.id).orFail()).status).toBe('FINALIZED');
      expect(events).toEqual([]);
    },
  };
}

// Interface POST /api/meetups/:meetupId/settle
describe('Settlement preconditions and legacy data', () => {
  // Mocked behavior: global fetch rejects any external request; the stored meetup is corrupted with a raw write (no winner, no participants, or a missing or partial destination) and its recommendation is deleted
  // Input: organizer settles a FINALIZED meetup with that legacy or corrupted data
  // Expected status code: 409 for a missing winner, otherwise 400
  // Expected behavior: Google is not called; no settlement snapshot, Fair Credit or event is written and the meetup stays FINALIZED
  // Expected output: { error: "The meetup must have a finalized destination" }, { error: "There are no participants to settle" } or { error: "The destination has no valid location" }
  test.each([
    ['missing winner', { $unset: { winner: 1 } }, 409, 'The meetup must have a finalized destination'],
    ['no participants', { $set: { participants: [] } }, 400, 'There are no participants to settle'],
    ['missing destination', { $unset: { 'winner.location': 1 } }, 400, 'The destination has no valid location'],
    ['null destination', { $set: { 'winner.location': null } }, 400, 'The destination has no valid location'],
    ['missing latitude', { $unset: { 'winner.location.lat': 1 } }, 400, 'The destination has no valid location'],
    ['missing longitude', { $unset: { 'winner.location.lng': 1 } }, 400, 'The destination has no valid location'],
  ] as const)('rejects %s without freezing inputs or applying balances', async (_label, update, status, message) => {
    const fixture = await setup();
    // Raw records represent legacy/corrupted data, not a mocked result from the credit algorithm.
    await MeetupModel.collection.updateOne({ _id: fixture.meetup._id }, update);
    await RecommendationModel.deleteMany({ meetupId: fixture.meetup.id });
    const result = await fixture.settle();
    expect({ status: result.status, body: result.body }).toEqual({ status, body: { error: message } });
    expect(await SettlementModel.countDocuments()).toBe(0);
    await fixture.assertNoCredits();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  // Mocked behavior: meetupService.getForMember returns a participant whose startLocation is absent
  //                  (Mongoose always hydrates the stored nested path, so this cannot come from the DB)
  // Input: settlement needs a Routes estimate, but a participant has no start location
  // Expected status code: 400
  // Expected behavior: rejects before calling Google, writing a snapshot or applying balances
  // Expected output: { error: "A participant has no starting location" }
  test('rejects a participant without a start location before requesting an estimate', async () => {
    const fixture = await setup();
    await RecommendationModel.deleteMany({ meetupId: fixture.meetup.id });
    const normal = meetupService.getForMember.bind(meetupService);
    jest.spyOn(meetupService, 'getForMember').mockImplementationOnce(async (id, userId) => {
      const meetup = await normal(id, userId);
      meetup.participants.forEach(participant => Object.defineProperty(participant, 'startLocation', { value: undefined }));
      return meetup;
    });
    const result = await fixture.settle();
    expect({ status: result.status, body: result.body }).toEqual({ status: 400, body: { error: 'A participant has no starting location' } });
    expect(await SettlementModel.countDocuments()).toBe(0);
    await fixture.assertNoCredits();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  // Mocked behavior: global fetch rejects any external request; the saved Routes estimate is overwritten with -1 or Infinity seconds
  // Input: organizer settles a FINALIZED meetup with no tracked trips
  // Expected status code: 400
  // Expected behavior: no settlement snapshot, Fair Credit or event is written and the meetup stays FINALIZED
  // Expected output: { error: "A commute duration is invalid or exceeds one day" }
  test.each([-1, Infinity])('rejects a corrupted saved estimate (%s) before writing a snapshot', async seconds => {
    const fixture = await setup();
    await RecommendationModel.collection.updateOne({ meetupId: fixture.meetup._id }, { $set: { 'candidates.0.travel.0.seconds': seconds } });
    const result = await fixture.settle();
    expect(result.status).toBe(400);
    expect(result.body).toEqual({ error: 'A commute duration is invalid or exceeds one day' });
    expect(await SettlementModel.countDocuments()).toBe(0);
    await fixture.assertNoCredits();
  });
});

// Interface POST /api/meetups/:meetupId/settle
describe('Mocked: POST /api/meetups/:meetupId/settle (missing API key)', () => {
  const originalKey = process.env.GOOGLE_PLACES_API_KEY;
  afterEach(() => {
    if (originalKey === undefined) delete process.env.GOOGLE_PLACES_API_KEY;
    else process.env.GOOGLE_PLACES_API_KEY = originalKey;
  });

  // Mocked behavior: GOOGLE_PLACES_API_KEY is unset at first; once it is set, Google Routes returns a 30-minute trip for
  //                  the organizer and a 10-minute trip for the member. The server log is captured
  // Input: organizer settles a meetup that has no tracked trips or saved travel estimates, then retries with the key set
  // Expected status code: 500; then 200
  // Expected behavior: the failed attempt does not call Google and saves no snapshot or credits; the retry requests the
  //                    estimates once, settles the meetup and gives each member their share of the burden
  // Expected output: { error: "Internal Server Error" }; then the SETTLED meetup
  test('saves nothing without a Google key and settles on a retry once it is configured', async () => {
    const fixture = await setup();
    await RecommendationModel.deleteMany({ meetupId: fixture.meetup.id });
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    delete process.env.GOOGLE_PLACES_API_KEY;
    const failed = await fixture.settle();
    expect(failed.status).toBe(500);
    expect(failed.body).toEqual({ error: 'Internal Server Error' });
    expect(log).toHaveBeenCalledWith('Unhandled error:', 'Missing required env var GOOGLE_PLACES_API_KEY');
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(await SettlementModel.countDocuments()).toBe(0);
    await fixture.assertNoCredits();

    process.env.GOOGLE_PLACES_API_KEY = 'settlement-test-key';
    jest.mocked(globalThis.fetch).mockResolvedValueOnce(Response.json([
      { condition: 'ROUTE_EXISTS', duration: '1800s' },
      { condition: 'ROUTE_EXISTS', originIndex: 1, duration: '600s' },
    ]));
    const retry = await fixture.settle();
    expect(retry.status).toBe(200);
    expect(retry.body.status).toBe('SETTLED');
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(await fairCreditService.getBalance(fixture.organizer.id, fixture.group.id)).toBe(600);
    expect(await fairCreditService.getBalance(fixture.member.id, fixture.group.id)).toBe(-600);
  });
});

// Interface POST /api/meetups/:meetupId/settle
describe('Settlement snapshot failure and recovery', () => {
  // Mocked behavior: SettlementModel.findOneAndUpdate rejects once with an Error, null, a string, {} or { code: 123 }
  // Input: organizer settles a FINALIZED meetup with saved travel estimates
  // Expected status code: 500
  // Expected behavior: no snapshot, Fair Credit or event is written and the meetup stays FINALIZED
  // Expected output: { error: "Internal Server Error" }
  test.each([new Error('storage unavailable'), null, 'connection lost', {}, { code: 123 }])('propagates a non-duplicate snapshot failure safely: %p', async failure => {
    const fixture = await setup();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(SettlementModel, 'findOneAndUpdate').mockRejectedValueOnce(failure);
    const result = await fixture.settle();
    expect(result.status).toBe(500);
    expect(result.body).toEqual({ error: 'Internal Server Error' });
    expect(await SettlementModel.countDocuments()).toBe(0);
    await fixture.assertNoCredits();
  });

  // Mocked behavior: SettlementModel.findOneAndUpdate really writes the snapshot, then throws a duplicate-key (11000) error
  // Input: organizer settles a FINALIZED meetup, then settles it again
  // Expected status code: 200 both times
  // Expected behavior: the committed snapshot is read back; one snapshot and 2 ledger rows exist and balances are applied once
  // Expected output: the SETTLED meetup; balances +600 (organizer) and -600 (member)
  test('recovers a duplicate snapshot from the database and applies each credit exactly once', async () => {
    const fixture = await setup();
    const original = SettlementModel.findOneAndUpdate.bind(SettlementModel);
    jest.spyOn(SettlementModel, 'findOneAndUpdate').mockImplementationOnce((...args: Parameters<typeof original>) => {
      const query = original(...args);
      const execute = query.exec.bind(query);
      jest.spyOn(query, 'exec').mockImplementationOnce(async () => {
        await execute(); // Another writer's committed snapshot is now visible.
        throw Object.assign(new Error('duplicate snapshot'), { code: 11000 });
      });
      return query;
    });
    expect((await fixture.settle()).status).toBe(200);
    expect(await SettlementModel.countDocuments()).toBe(1);
    expect(await FairCreditEntryModel.countDocuments()).toBe(2);
    expect(await fairCreditService.getBalance(fixture.organizer.id, fixture.group.id)).toBe(600);
    expect(await fairCreditService.getBalance(fixture.member.id, fixture.group.id)).toBe(-600);
    expect((await fixture.settle()).status).toBe(200);
    expect(await FairCreditEntryModel.countDocuments()).toBe(2);
    expect(await fairCreditService.getBalance(fixture.organizer.id, fixture.group.id)).toBe(600);
  });

  // Mocked behavior: SettlementModel.findOneAndUpdate rejects once with a duplicate-key (11000) error although no snapshot is stored
  // Input: organizer settles a FINALIZED meetup, then retries
  // Expected status code: 409, then 200
  // Expected behavior: the first attempt changes no balance or status; the retry settles and writes 2 ledger rows
  // Expected output: { error: "Please retry settlement" }, then the SETTLED meetup
  test('asks for retry if a competing snapshot is no longer visible, without changing balances', async () => {
    const fixture = await setup();
    jest.spyOn(SettlementModel, 'findOneAndUpdate').mockRejectedValueOnce(Object.assign(new Error('duplicate then deleted'), { code: 11000 }));
    const result = await fixture.settle();
    expect(result.status).toBe(409);
    expect(result.body).toEqual({ error: 'Please retry settlement' });
    expect(await SettlementModel.countDocuments()).toBe(0);
    await fixture.assertNoCredits();
    expect((await fixture.settle()).status).toBe(200);
    expect(await FairCreditEntryModel.countDocuments()).toBe(2);
  });

  // Mocked behavior: none of the settlement logic; an ACTIVE trip and a settlement snapshot are created directly in the database
  // Input: organizer settles while the member's trip is active; the member leaves the group; organizer settles again
  // Expected status code: 409, then 204 for leave, then 200
  // Expected behavior: the first attempt applies no credit and keeps the trip ACTIVE; the retry settles from the original snapshot (1800 s and 600 s)
  // Expected output: { error: "Wait for all started trips to arrive before settling Fair Credit" }, then the SETTLED meetup
  test('an active trip in an existing snapshot cannot be settled; leaving permits a safe retry', async () => {
    const fixture = await setup();
    const trip = await TripModel.create({ meetupId: fixture.meetup.id, userId: fixture.member.id,
      travelMode: 'TRANSIT', status: 'ACTIVE', startedAt: new Date(), sharing: false });
    const snapshot = await SettlementModel.create({ meetupId: fixture.meetup.id, groupId: fixture.group.id, trips: fixture.trips });
    const result = await fixture.settle();
    expect(result.status).toBe(409);
    expect(result.body).toEqual({ error: 'Wait for all started trips to arrive before settling Fair Credit' });
    await fixture.assertNoCredits();
    expect((await TripModel.findById(trip.id).orFail()).status).toBe('ACTIVE');
    expect((await request(app).post(`/api/groups/${fixture.group.id}/leave`).set('Authorization', bearer(fixture.member.id))).status).toBe(204);
    expect((await fixture.settle()).status).toBe(200);
    expect((await SettlementModel.findById(snapshot.id).orFail()).trips.map(row => row.actualSeconds)).toEqual([1800, 600]);
    expect(await FairCreditEntryModel.countDocuments()).toBe(2);
  });

  // Mocked behavior: MeetupModel.findOneAndUpdate first marks the meetup SETTLED (a competing request), then runs the original update
  // Input: organizer settles a FINALIZED meetup
  // Expected status code: 200
  // Expected behavior: the stored settled meetup is returned; 2 ledger rows exist and no credit is applied twice
  // Expected output: the meetup with status SETTLED; organizer balance +600
  test('a concurrent completed status transition returns the stored settled meetup without duplicate accounting', async () => {
    const fixture = await setup();
    const original = MeetupModel.findOneAndUpdate.bind(MeetupModel);
    jest.spyOn(MeetupModel, 'findOneAndUpdate').mockImplementationOnce((...args: Parameters<typeof original>) =>
      (async () => {
        await MeetupModel.updateOne({ _id: fixture.meetup.id }, { $set: { status: 'SETTLED' } });
        return original(...args);
      })() as ReturnType<typeof original>);
    const result = await fixture.settle();
    expect(result.status).toBe(200);
    expect(result.body.status).toBe('SETTLED');
    expect(await FairCreditEntryModel.countDocuments()).toBe(2);
    expect(await fairCreditService.getBalance(fixture.organizer.id, fixture.group.id)).toBe(600);
  });
});
