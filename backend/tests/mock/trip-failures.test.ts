import request, { type Test } from 'supertest';
import { createApp } from '../../src/app';
import { TripModel } from '../../src/live-location/models';
import { MeetupModel, UserModel } from '../../src/users-groups/models';
import { SettlementModel } from '../../src/voting-fairness/models';
import { setTransport } from '../../src/realtime/publisher';
import { bearer } from '../helpers/auth';
import { clearDb, startDb, stopDb } from '../helpers/db';
import { addMember, createFinalizedMeetup, createGroup, createUserN } from '../helpers/factories';

const app = createApp();
beforeAll(startDb);
afterEach(async () => { jest.restoreAllMocks(); setTransport(null); await clearDb(); });
afterAll(stopDb);
async function setup() {
  const organizer = await createUserN(1);
  const viewer = await createUserN(2);
  const group = await createGroup(organizer.id);
  await addMember(group.id, viewer.id);
  const meetup = await createFinalizedMeetup(group.id, organizer.id, [organizer.id]);
  await MeetupModel.updateOne({ _id: meetup.id }, { $set: { scheduledAt: new Date(Date.now() - 60_000) } });
  const events: unknown[] = [];
  setTransport((_room, event, payload) => events.push({ event, payload }));
  return { organizer, viewer, group, meetup, events,
    start: (): Test => request(app).post(`/api/meetups/${meetup.id}/trip/start`).set('Authorization', bearer(organizer.id)),
  };
}

// Interface POST /api/meetups/:meetupId/trip/start
// Mocked behavior: none of the trip logic; a settlement snapshot is created directly in the database
// Input: a participant starts a trip after Fair Credit settlement has frozen the meetup's trip inputs
// Expected status code: 409
// Expected behavior: no trip is created, the snapshot keeps its 600 s estimate, and no event is published
// Expected output: { error: "Fair Credit settlement has started" }
test('a frozen settlement prevents a new trip while preserving existing inputs', async () => {
  const fixture = await setup();
  const snapshot = await SettlementModel.create({ meetupId: fixture.meetup.id, groupId: fixture.group.id,
    trips: [{ userId: fixture.organizer.id, mode: 'TRANSIT', actualSeconds: 600, source: 'ESTIMATED' }] });
  const result = await fixture.start();
  expect(result.status).toBe(409);
  expect(result.body).toEqual({ error: 'Fair Credit settlement has started' });
  expect(await TripModel.countDocuments()).toBe(0);
  expect((await SettlementModel.findById(snapshot.id).orFail()).trips[0]?.actualSeconds).toBe(600);
  expect(fixture.events).toEqual([]);
});

// Interface POST /api/meetups/:meetupId/trip/start
// Mocked behavior: none of the trip logic; the meetup's winner is removed with a raw update to simulate legacy data
// Input: a participant starts a trip for a FINALIZED meetup without a winner
// Expected status code: 409
// Expected behavior: no trip is created
// Expected output: { error: "The meetup must have a finalized destination" }
test('a finalized legacy meetup without a destination cannot start sharing', async () => {
  const fixture = await setup();
  await MeetupModel.updateOne({ _id: fixture.meetup.id }, { $unset: { winner: 1 } });
  const result = await fixture.start();
  expect(result.status).toBe(409);
  expect(result.body).toEqual({ error: 'The meetup must have a finalized destination' });
  expect(await TripModel.countDocuments()).toBe(0);
});

// Interface POST /api/meetups/:meetupId/trip/start
describe('Mocked: POST /api/meetups/:meetupId/trip/start', () => {
  // Mocked behavior: TripModel.updateOne rejects once with an Error, null, a string, {} or { code: 123 }
  // Input: a participant starts a trip for a FINALIZED meetup
  // Expected status code: 500
  // Expected behavior: no trip is stored and no event is published
  // Expected output: { error: "Internal Server Error" }
  test.each([new Error('storage down'), null, 'network failure', {}, { code: 123 }])('a non-duplicate start write failure never creates or announces a trip: %p', async failure => {
    const fixture = await setup();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(TripModel, 'updateOne').mockRejectedValueOnce(failure);
    const result = await fixture.start();
    expect(result.status).toBe(500);
    expect(result.body).toEqual({ error: 'Internal Server Error' });
    expect(await TripModel.countDocuments()).toBe(0);
    expect(fixture.events).toEqual([]);
  });

  // Mocked behavior: TripModel.updateOne really writes the trip, then throws a duplicate-key (11000) error
  // Input: a participant starts a trip, then starts it again
  // Expected status code: 200 both times
  // Expected behavior: the committed trip is returned instead of an error; only one trip is stored
  // Expected output: the same trip { id, startedAt, status: "ACTIVE", sharing: true } both times
  test('a committed start followed by a duplicate-key response returns the same active trip', async () => {
    const fixture = await setup();
    const original = TripModel.updateOne.bind(TripModel);
    jest.spyOn(TripModel, 'updateOne').mockImplementationOnce((...args: Parameters<typeof original>) => {
      const query = original(...args);
      const execute = query.exec.bind(query);
      jest.spyOn(query, 'exec').mockImplementationOnce(async () => {
        await execute(); throw Object.assign(new Error('duplicate active trip'), { code: 11000 });
      });
      return query;
    });
    const first = await fixture.start();
    const retry = await fixture.start();
    expect(first.status).toBe(200);
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ id: first.body.id, startedAt: first.body.startedAt, status: 'ACTIVE', sharing: true });
    expect(await TripModel.countDocuments()).toBe(1);
  });
});

// Interface GET /api/meetups/:meetupId/trips
// Mocked behavior: none of the trip logic; the traveller's user document is deleted directly
// Input: another group member lists trips after the traveller's profile is gone
// Expected status code: 200
// Expected behavior: the authorized trip is still listed with a generic label
// Expected output: one trip { userId, name: "Member", photoUrl: null, status: "ACTIVE" }
test('a missing user profile uses a safe member label without hiding an authorized trip', async () => {
  const fixture = await setup();
  expect((await fixture.start()).status).toBe(200);
  await UserModel.deleteOne({ _id: fixture.organizer.id });
  const result = await request(app).get(`/api/meetups/${fixture.meetup.id}/trips`).set('Authorization', bearer(fixture.viewer.id));
  expect(result.status).toBe(200);
  expect(result.body).toHaveLength(1);
  expect(result.body[0]).toMatchObject({ userId: fixture.organizer.id, name: 'Member', photoUrl: null, status: 'ACTIVE' });
});

const writeFailures = [
  { route: 'PUT /api/meetups/:meetupId/trip/location', action: 'location' },
  { route: 'POST /api/meetups/:meetupId/trip/stop', action: 'stop' },
  { route: 'POST /api/meetups/:meetupId/trip/arrive', action: 'arrive' },
] as const;

// Interface PUT /api/meetups/:meetupId/trip/location, POST /api/meetups/:meetupId/trip/stop, POST /api/meetups/:meetupId/trip/arrive
describe.each(writeFailures)('Mocked: $route', ({ action }) => {
  // Mocked behavior: TripModel.findOneAndUpdate (location) or TripModel.updateOne (stop, arrive) rejects once with a private storage error
  // Input: a participant with an active trip and a saved point sends a location update, stop or arrive
  // Expected status code: 500
  // Expected behavior: the stored trip is unchanged and no realtime success event is published
  // Expected output: { error: "Internal Server Error" }
  test('preserves the active trip if its update cannot be saved', async () => {
    const fixture = await setup();
    const path = `/api/meetups/${fixture.meetup.id}/trip`;
    const token = bearer(fixture.organizer.id);
    const position = (lat: number): Test => request(app).put(`${path}/location`).set('Authorization', token)
      .send({ lat, lng: -123, accuracyM: 8 });
    expect((await fixture.start()).status).toBe(200);
    expect((await position(49)).status).toBe(200);
    const before = await TripModel.findOne({ meetupId: fixture.meetup.id }).lean().orFail();
    const eventCount = fixture.events.length;
    const failure = new Error('private storage error');
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const write = action === 'location'
      ? jest.spyOn(TripModel, 'findOneAndUpdate').mockRejectedValueOnce(failure)
      : jest.spyOn(TripModel, 'updateOne').mockRejectedValueOnce(failure);
    const response = action === 'location'
      ? await position(49.1)
      : await request(app).post(`${path}/${action}`).set('Authorization', token);
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: 'Internal Server Error' });
    expect(write).toHaveBeenCalledTimes(1);
    expect(await TripModel.findById(before._id).lean()).toEqual(before);
    expect(fixture.events).toHaveLength(eventCount);
  });
});

// Interface GET /api/meetups/:meetupId/trips
describe('Mocked: GET /api/meetups/:meetupId/trips', () => {
  // Mocked behavior: TripModel.find rejects once with a private storage error
  // Input: an authorized group member lists trips twice while a trip is shared
  // Expected status code: 500, then 200
  // Expected behavior: the failure does not expose coordinates; the retry succeeds with the original point
  // Expected output: { error: "Internal Server Error" }, then the trip with its latest location
  test('returns a generic error on read failure and preserves the shared trip', async () => {
    const fixture = await setup();
    const path = `/api/meetups/${fixture.meetup.id}`;
    const point = { lat: 49.1, lng: -123, accuracyM: 8 };
    expect((await fixture.start()).status).toBe(200);
    expect((await request(app).put(`${path}/trip/location`).set('Authorization', bearer(fixture.organizer.id)).send(point)).status).toBe(200);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(TripModel, 'find').mockRejectedValueOnce(new Error('private storage error'));
    const list = (): Test => request(app).get(`${path}/trips`).set('Authorization', bearer(fixture.viewer.id));
    const failure = await list();
    expect(failure.status).toBe(500);
    expect(failure.body).toEqual({ error: 'Internal Server Error' });
    const retry = await list();
    expect(retry.status).toBe(200);
    expect(retry.body).toEqual([expect.objectContaining({ userId: fixture.organizer.id, location: expect.objectContaining(point) })]);
  });
});
