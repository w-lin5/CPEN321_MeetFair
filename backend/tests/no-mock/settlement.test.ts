import request, { type Test } from 'supertest';
import { createApp } from '../../src/app';
import { TripModel } from '../../src/live-location/models';
import { RecommendationModel } from '../../src/recommendation/models';
import { GroupModel, MeetupModel } from '../../src/users-groups/models';
import { FairCreditEntryModel, FairCreditModel, SettlementModel } from '../../src/voting-fairness/models';
import { fairCreditService } from '../../src/voting-fairness/fair-credit.service';
import * as routes from '../../src/integrations/routes.client';
import { bearer } from '../helpers/auth';
import { expectApiError } from '../helpers/http';
import { clearDb, startDb, stopDb } from '../helpers/db';
import { addMember, CANDIDATES, createFinalizedMeetup, createGroup, createUserN } from '../helpers/factories';

const app = createApp();
beforeAll(startDb);
afterEach(clearDb);
afterAll(stopDb);

async function setup() {
  const organizer = await createUserN(1);
  const member = await createUserN(2);
  const outsider = await createUserN(3);
  const group = await createGroup(organizer.id);
  await addMember(group.id, member.id);
  const meetup = await createFinalizedMeetup(group.id, organizer.id, [organizer.id, member.id]);
  await MeetupModel.updateOne({ _id: meetup.id }, { $set: { scheduledAt: new Date(Date.now() - 60000) } });
  await RecommendationModel.create({ meetupId: meetup.id, candidates: [{ ...CANDIDATES[0], travel: [
    { userId: organizer.id, mode: 'TRANSIT', seconds: 1800, normalizedSeconds: 1800 },
    { userId: member.id, mode: 'TRANSIT', seconds: 600, normalizedSeconds: 600 },
  ] }] });
  const settle = (id = organizer.id): Test => request(app).post(`/api/meetups/${meetup.id}/settle`).set('Authorization', bearer(id));
  return { organizer, member, outsider, group, meetup, settle };
}

// Interface POST /api/meetups/:meetupId/settle
// Input: organizer settles a past FINALIZED meetup where the organizer has a tracked 7800 s trip and the member only a 600 s saved estimate; then settles again and the member tries to start a trip
// Expected status code: 200, 200, then 409 for the trip start
// Expected behavior: tracked and estimated commutes are recorded with their source; balances move by +/-3600 s; the organizer's next vote weight becomes 1.2; a repeat settle changes nothing
// Expected output: the meetup with status SETTLED; { error: "The meetup must have a finalized destination" } for the trip start
test('settles tracked and estimated commutes, updates history and next vote weights, and marks SETTLED', async () => {
  const { organizer, member, group, meetup, settle } = await setup();
  await TripModel.create({ meetupId: meetup.id, userId: organizer.id, travelMode: 'TRANSIT',
    startedAt: new Date(Date.now() - 7800000), arrivedAt: new Date(), status: 'ARRIVED', actualSeconds: 7800 });
  const result = await settle();
  expect(result.status).toBe(200);
  expect(result.body.status).toBe('SETTLED');
  expect(await fairCreditService.getBalance(organizer.id, group.id)).toBe(3600);
  expect(await fairCreditService.getBalance(member.id, group.id)).toBe(-3600);
  expect(await fairCreditService.getVoteWeight(organizer.id, group.id)).toBeCloseTo(1.2);
  const entries = await FairCreditEntryModel.find({ meetupId: meetup.id }).lean();
  expect(entries).toEqual(expect.arrayContaining([
    expect.objectContaining({ source: 'TRACKED', actualSeconds: 7800, delta: 3600 }),
    expect.objectContaining({ source: 'ESTIMATED', actualSeconds: 600, delta: -3600 }),
  ]));
  expect((await settle()).status).toBe(200);
  expect(await FairCreditEntryModel.countDocuments({ meetupId: meetup.id })).toBe(2);
  expect(await fairCreditService.getBalance(organizer.id, group.id)).toBe(3600);
  expectApiError(await request(app).post(`/api/meetups/${meetup.id}/trip/start`).set('Authorization', bearer(member.id)), 409, 'The meetup must have a finalized destination');
});

// Interface POST /api/meetups/:meetupId/settle
// Input: settle with no token, by a non-organizer member, and by an outsider
// Expected status code: 401, 403, 403
// Expected behavior: the meetup is unchanged and no snapshot, ledger row or balance is written
// Expected output: { error: "Missing bearer token" }, { error: "Only the meetup organizer can settle Fair Credit" }, { error: "Not a member of this group" }
test('requires authentication, group membership and organizer role', async () => {
  const { meetup, member, outsider, settle } = await setup();
  const before = await MeetupModel.findById(meetup.id).lean().orFail();
  expectApiError(await request(app).post(`/api/meetups/${meetup.id}/settle`), 401, 'Missing bearer token');
  expectApiError(await settle(member.id), 403, 'Only the meetup organizer can settle Fair Credit');
  expectApiError(await settle(outsider.id), 403, 'Not a member of this group');
  expect(await MeetupModel.findById(meetup.id).lean()).toEqual(before);
  expect(await SettlementModel.countDocuments({ meetupId: meetup.id })).toBe(0);
  expect(await FairCreditEntryModel.countDocuments({ meetupId: meetup.id })).toBe(0);
  expect(await FairCreditModel.countDocuments()).toBe(0);
});

// Interface POST /api/meetups/:meetupId/settle
// Input: organizer settles a meetup scheduled in the future, then one in VOTING, then a FINALIZED one with a paused active trip
// Expected status code: 409 each time
// Expected behavior: no snapshot or balance is written
// Expected output: { error: "Fair Credit can be settled after the meetup time arrives" }, { error: "The meetup must have a finalized destination" }, { error: "Wait for all started trips to arrive before settling Fair Credit" }
test('rejects future and unfinalized meetups, and active trips including paused sharing', async () => {
  const { meetup, member, settle } = await setup();
  await MeetupModel.updateOne({ _id: meetup.id }, { $set: { scheduledAt: new Date(Date.now() + 60000) } });
  expectApiError(await settle(), 409, 'Fair Credit can be settled after the meetup time arrives');
  await MeetupModel.updateOne({ _id: meetup.id }, { $set: { status: 'VOTING', scheduledAt: new Date(Date.now() - 60000) } });
  expectApiError(await settle(), 409, 'The meetup must have a finalized destination');
  await MeetupModel.updateOne({ _id: meetup.id }, { $set: { status: 'FINALIZED' } });
  await TripModel.create({ meetupId: meetup.id, userId: member.id, travelMode: 'TRANSIT',
    startedAt: new Date(), status: 'ACTIVE', sharing: false });
  expectApiError(await settle(), 409, 'Wait for all started trips to arrive before settling Fair Credit');
  expect(await SettlementModel.countDocuments()).toBe(0);
  expect(await FairCreditModel.countDocuments()).toBe(0);
});

// Interface POST /api/meetups/:meetupId/settle
// Input: three settle requests from the organizer sent at the same time
// Expected status code: 200 for all three
// Expected behavior: only 2 ledger rows are written and the organizer's balance moves once
// Expected output: the SETTLED meetup; organizer balance 600
test('concurrent settlement requests apply each balance change once', async () => {
  const { organizer, group, settle } = await setup();
  const results = await Promise.all([settle(), settle(), settle()]);
  expect(results.map(result => Number(result.status))).toEqual([200, 200, 200]);
  expect(await FairCreditEntryModel.countDocuments()).toBe(2);
  expect(await fairCreditService.getBalance(organizer.id, group.id)).toBe(600);
});

// Interface POST /api/meetups/:meetupId/settle, POST /api/groups/:groupId/leave
// Input: the organizer has arrived; the member has an active trip (sharing or paused), so settle is blocked; the member leaves the group, tries to arrive, and the organizer settles twice
// Expected status code: 409, 204 for leave, 403 for arrive, then 200 and 200
// Expected behavior: leaving cancels the member's trip without inventing an arrival; settlement uses the member's 600 s estimate and the organizer's tracked 1800 s; the repeat settles nothing new
// Expected output: { error: "Wait for all started trips to arrive before settling Fair Credit" }; then ledger rows ESTIMATED 600 s (member) and TRACKED 1800 s (organizer)
test.each([true, false])('leaving with an active trip (sharing=%s) permits settlement using an estimate, not a false arrival', async sharing => {
  const { organizer, member, group, meetup, settle } = await setup();
  const arrivedAt = new Date();
  await TripModel.create({ meetupId: meetup.id, userId: organizer.id, travelMode: 'TRANSIT',
    startedAt: new Date(Date.now() - 1800000), arrivedAt, status: 'ARRIVED', sharing: false, actualSeconds: 1800 });
  const unfinished = await TripModel.create({ meetupId: meetup.id, userId: member.id, travelMode: 'TRANSIT',
    startedAt: new Date(Date.now() - 300000), status: 'ACTIVE', sharing,
    location: sharing ? { lat: 49.26, lng: -123.25, accuracyM: 8, updatedAt: new Date() } : null });
  const blocked = await settle();
  expect(blocked.status).toBe(409);
  expect(blocked.body.error).toBe('Wait for all started trips to arrive before settling Fair Credit');
  expect((await request(app).post(`/api/groups/${group.id}/leave`).set('Authorization', bearer(member.id))).status).toBe(204);
  const cancelled = await TripModel.findById(unfinished.id).orFail();
  expect(cancelled.toObject()).toMatchObject({ status: 'CANCELLED', sharing: false, location: null,
    arrivedAt: null, actualSeconds: null, startedAt: unfinished.startedAt });
  expect(cancelled.cancelledAt).toBeInstanceOf(Date);
  expect(await TripModel.findOne({ meetupId: meetup.id, userId: organizer.id }).lean())
    .toMatchObject({ status: 'ARRIVED', arrivedAt, actualSeconds: 1800 });
  expectApiError(await request(app).post(`/api/meetups/${meetup.id}/trip/arrive`).set('Authorization', bearer(member.id)), 403, 'Not a member of this group');
  expect((await settle()).status).toBe(200);
  expect(await FairCreditEntryModel.findOne({ meetupId: meetup.id, userId: member.id }).lean())
    .toMatchObject({ source: 'ESTIMATED', actualSeconds: 600 });
  expect(await FairCreditEntryModel.findOne({ meetupId: meetup.id, userId: organizer.id }).lean())
    .toMatchObject({ source: 'TRACKED', actualSeconds: 1800 });
  expect((await settle()).status).toBe(200);
  expect(await FairCreditEntryModel.countDocuments({ meetupId: meetup.id })).toBe(2);
});

// Interface POST /api/meetups/:meetupId/settle
// Input: a departed member still has a legacy ACTIVE trip and the organizer has an ACTIVE trip; organizer settles, arrives, and settles again
// Expected status code: 409, 200 for arrive, then 200
// Expected behavior: the departed member's trip is cancelled, but settlement still waits for the current member's trip
// Expected output: { error: "Wait for all started trips to arrive before settling Fair Credit" }; then the SETTLED meetup
test('settlement repairs legacy active trips of departed members but still waits for current members', async () => {
  const { organizer, member, group, meetup, settle } = await setup();
  await TripModel.create({ meetupId: meetup.id, userId: member.id, travelMode: 'TRANSIT',
    startedAt: new Date(), status: 'ACTIVE', sharing: false });
  // Simulate the old leave behavior: membership gone, paused ACTIVE trip retained.
  await GroupModel.updateOne({ _id: group.id }, { $pull: { members: { userId: member.id } } });
  await TripModel.create({ meetupId: meetup.id, userId: organizer.id, travelMode: 'TRANSIT',
    startedAt: new Date(), status: 'ACTIVE', sharing: false });
  expectApiError(await settle(), 409, 'Wait for all started trips to arrive before settling Fair Credit');
  expect(await TripModel.findOne({ meetupId: meetup.id, userId: member.id }).lean())
    .toMatchObject({ status: 'CANCELLED', sharing: false, location: null, actualSeconds: null });
  expect(await SettlementModel.countDocuments()).toBe(0);
  expect((await request(app).post(`/api/meetups/${meetup.id}/trip/arrive`).set('Authorization', bearer(organizer.id))).status).toBe(200);
  expect((await settle()).status).toBe(200);
});

// Interface POST /api/meetups/:meetupId/settle
// Input: organizer settles a meetup with an arrived trip of 86401 s
// Expected status code: 400
// Expected behavior: no snapshot or balance is written, so the meetup is not frozen
// Expected output: { error: "A commute duration is invalid or exceeds one day" }
test('rejects invalid commute durations without freezing the meetup', async () => {
  const { organizer, meetup, settle } = await setup();
  await TripModel.create({ meetupId: meetup.id, userId: organizer.id, travelMode: 'TRANSIT',
    startedAt: new Date(), status: 'ARRIVED', actualSeconds: 86401 });
  expectApiError(await settle(), 400, 'A commute duration is invalid or exceeds one day');
  expect(await SettlementModel.countDocuments()).toBe(0);
  expect(await FairCreditModel.countDocuments()).toBe(0);
});

// Interface POST /api/meetups/:meetupId/settle
// Mocked behavior: MeetupModel.findOneAndUpdate rejects once with a temporary database failure
// Input: organizer settles, then retries
// Expected status code: 500, then 200
// Expected behavior: credits are applied once by the first attempt; the retry finishes the status change without applying them again
// Expected output: { error: "Internal Server Error" }; then the SETTLED meetup with organizer balance still 600 and 2 ledger rows
test('retries after a failed final state update without applying credits again', async () => {
  const { organizer, group, settle } = await setup();
  const update = jest.spyOn(MeetupModel, 'findOneAndUpdate').mockRejectedValueOnce(new Error('temporary database failure'));
  try {
    expectApiError(await settle(), 500, 'Internal Server Error');
  } finally {
    update.mockRestore();
  }
  expect(await fairCreditService.getBalance(organizer.id, group.id)).toBe(600);
  expect((await settle()).status).toBe(200);
  expect(await fairCreditService.getBalance(organizer.id, group.id)).toBe(600);
  expect(await FairCreditEntryModel.countDocuments()).toBe(2);
});

// Interface POST /api/meetups/:meetupId/settle
// Mocked behavior: the third FairCreditModel.updateOne call throws, after the first member's balance is written
// Input: organizer settles, then retries
// Expected status code: 500, then 200
// Expected behavior: the retry applies only the missing second balance
// Expected output: { error: "Internal Server Error" }; then balances 600 (organizer) and -600 (member)
test('resumes a partial balance update without double counting the first member', async () => {
  const { organizer, member, group, settle } = await setup();
  const original = FairCreditModel.updateOne.bind(FairCreditModel);
  let calls = 0;
  const update = jest.spyOn(FairCreditModel, 'updateOne').mockImplementation((...args: Parameters<typeof original>) => {
    calls += 1;
    if (calls === 3) throw new Error('temporary failure before second member');
    return original(...args);
  });
  try {
    expectApiError(await settle(), 500, 'Internal Server Error');
  } finally {
    update.mockRestore();
  }
  expect(await fairCreditService.getBalance(organizer.id, group.id)).toBe(600);
  expect(await fairCreditService.getBalance(member.id, group.id)).toBe(0);
  expect((await settle()).status).toBe(200);
  expect(await fairCreditService.getBalance(organizer.id, group.id)).toBe(600);
  expect(await fairCreditService.getBalance(member.id, group.id)).toBe(-600);
});

// Interface POST /api/meetups/:meetupId/settle
// Mocked behavior: routesClient.travelSeconds resolves once with 2400 s and 1200 s
// Input: organizer settles a meetup whose recommendation (with saved estimates) was removed and nobody tracked a trip
// Expected status code: 200
// Expected behavior: the estimates are requested once and both ledger rows are marked ESTIMATED
// Expected output: the SETTLED meetup; organizer balance 600
test('older recommendations fetch missing estimates and mark them as estimated', async () => {
  const { organizer, meetup, group, settle } = await setup();
  await RecommendationModel.deleteMany({ meetupId: meetup.id });
  const estimate = jest.spyOn(routes, 'travelSeconds').mockResolvedValueOnce([[2400], [1200]]);
  try {
    expect((await settle()).status).toBe(200);
    expect(estimate).toHaveBeenCalledTimes(1);
    expect(await fairCreditService.getBalance(organizer.id, group.id)).toBe(600);
    expect(await FairCreditEntryModel.countDocuments({ source: 'ESTIMATED' })).toBe(2);
  } finally {
    estimate.mockRestore();
  }
});

// Interface POST /api/meetups/:meetupId/settle
// Mocked behavior: routesClient.travelSeconds resolves once with no route (null) for the organizer
// Input: organizer settles a meetup without saved estimates or tracked trips
// Expected status code: 409
// Expected behavior: the meetup stays FINALIZED and no snapshot or balance is written
// Expected output: { error: "A participant has no usable travel estimate; ask them to complete a tracked trip" }
test('unreachable fallback leaves the meetup finalized with no credit changes', async () => {
  const { meetup, settle } = await setup();
  await RecommendationModel.deleteMany({ meetupId: meetup.id });
  const estimate = jest.spyOn(routes, 'travelSeconds').mockResolvedValueOnce([[null], [1200]]);
  try {
    expectApiError(await settle(), 409, 'A participant has no usable travel estimate; ask them to complete a tracked trip');
    expect((await MeetupModel.findById(meetup.id))?.status).toBe('FINALIZED');
    expect(await FairCreditModel.countDocuments()).toBe(0);
    expect(await SettlementModel.countDocuments()).toBe(0);
  } finally {
    estimate.mockRestore();
  }
});
