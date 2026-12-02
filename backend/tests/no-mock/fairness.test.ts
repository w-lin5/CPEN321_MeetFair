import request, { type Test } from 'supertest';

import { createApp } from '../../src/app';
import { MeetupModel } from '../../src/users-groups/models';
import { fairCreditService } from '../../src/voting-fairness/fair-credit.service';
import { FairCreditEntryModel, FairCreditModel } from '../../src/voting-fairness/models';
import { bearer } from '../helpers/auth';
import { expectApiError } from '../helpers/http';
import { clearDb, startDb, stopDb } from '../helpers/db';
import { MISSING_ID, addMember, createGroup, createMeetup, createUserN } from '../helpers/factories';

beforeAll(startDb);
afterEach(clearDb);
afterAll(stopDb);

const MINUTE = 60;

// Ada and Grace share group A; only Ada is in group B. Two meetups in A, one in B
async function setup() {
  const ada = await createUserN(1);
  const grace = await createUserN(2);
  const groupA = await createGroup(ada.id, { name: 'Study Crew', inviteCode: 'AAA234' });
  const groupB = await createGroup(ada.id, { name: 'Climbing', inviteCode: 'BBB234' });
  await addMember(groupA.id, grace.id);
  const meetupA = await createMeetup(groupA.id, ada.id);
  const meetupA2 = await createMeetup(groupA.id, ada.id, { title: 'Second session' });
  const meetupB = await createMeetup(groupB.id, ada.id);
  return { ada, grace, groupA, groupB, meetupA, meetupA2, meetupB };
}

function trip(userId: string, minutes: number, source: 'TRACKED' | 'ESTIMATED' = 'TRACKED') {
  return { userId, mode: 'TRANSIT' as const, actualSeconds: minutes * MINUTE, source };
}

function getFairness(groupId: string, userId: string): Test {
  return request(createApp()).get(`/api/groups/${groupId}/fairness`).set('Authorization', bearer(userId));
}

// Interface GET /api/groups/:groupId/fairness
describe('Unmocked: GET /api/groups/:groupId/fairness', () => {
  // Input: two settled meetups in group A (and one in group B), requested by a member
  // Expected status code: 200
  // Expected behavior: only group A's balances and ledger are returned; group B's settlement is not mixed in
  // Expected output: every member's balance with display name, and group A's ledger newest first
  test('Returns balances and the ledger for one group', async () => {
    const { ada, grace, groupA, groupB, meetupA, meetupA2, meetupB } = await setup();
    await fairCreditService.settleMeetup(groupA.id, meetupA.id, [trip(ada.id, 40), trip(grace.id, 10)]);
    await fairCreditService.settleMeetup(groupA.id, meetupA2.id, [trip(ada.id, 15, 'ESTIMATED'), trip(grace.id, 25)]);
    await fairCreditService.settleMeetup(groupB.id, meetupB.id, [trip(ada.id, 90), trip(grace.id, 10)]);
    await MeetupModel.updateOne({ _id: meetupA2.id }, { $set: {
      winner: { placeId: 'library', name: 'Library', address: '123 Main St', location: { lat: 49, lng: -123 } },
    } });

    const res = await getFairness(groupA.id, grace.id);

    expect(res.status).toBe(200);
    expect(res.body.groupId).toBe(groupA.id);
    expect(res.body.members).toEqual([
      { userId: ada.id, name: 'User 1', balance: 900 - 300 },
      { userId: grace.id, name: 'User 2', balance: -900 + 300 },
    ]);
    expect(res.body.ledger).toHaveLength(4);
    expect(res.body.ledger[0]).toMatchObject({ meetupId: meetupA2.id });
    expect(res.body.ledger).toContainEqual(expect.objectContaining({
      userId: ada.id,
      meetupId: meetupA2.id,
      meetupTitle: 'Second session',
      placeName: 'Library',
      actualSeconds: 900,
      normalizedBurden: 900,
      expectedBurden: 1200,
      delta: -300,
      source: 'ESTIMATED',
    }));
  });

  // Input: group with nothing settled
  // Expected status code: 200
  // Expected behavior: members without a Fair Credit record are shown at the initial credit
  // Expected output: every member at the initial balance (0) and an empty ledger
  test('Nothing settled yet', async () => {
    const { ada, grace, groupA } = await setup();

    const res = await getFairness(groupA.id, grace.id);

    expect(res.body).toEqual({
      groupId: groupA.id,
      members: [
        { userId: ada.id, name: 'User 1', balance: 0 },
        { userId: grace.id, name: 'User 2', balance: 0 },
      ],
      ledger: [],
    });
  });

  // Input: group the caller is not in / missing group / malformed id
  // Expected status code: 403 / 404 / 400
  // Expected behavior: no fairness data is returned for any of the three requests
  // Expected output: { error: "Not a member of this group" }, { error: "Group not found" }, { error: "Invalid request", details: ["groupId must be a 24-hex ObjectId"] }
  test('Non-member, missing and malformed group', async () => {
    const { grace, groupB } = await setup();

    expectApiError(await getFairness(groupB.id, grace.id), 403, 'Not a member of this group');
    expectApiError(await getFairness(MISSING_ID, grace.id), 404, 'Group not found');
    expectApiError(await getFairness('nope', grace.id), 400, 'Invalid request', ['groupId must be a 24-hex ObjectId']);
  });
});

// Interface fairCreditService.settleMeetup / getBalance / getVoteWeight (used by commute tracking and voting)
describe('Unmocked: fairCreditService settlement', () => {
  // Input: one meetup settled for two members
  // Expected status code: N/A (direct service call, no HTTP request)
  // Expected behavior: ledger rows written, balances created from the deltas; deltas sum to zero
  // Expected output: ledger entries with deltas [600, -600]; balances 600 and -600
  test('Settles a meetup into balances', async () => {
    const { ada, grace, groupA, meetupA } = await setup();

    const entries = await fairCreditService.settleMeetup(groupA.id, meetupA.id, [trip(ada.id, 50), trip(grace.id, 30)]);

    expect(entries.map((e) => e.delta)).toEqual([600, -600]);
    expect(await fairCreditService.getBalance(ada.id, groupA.id)).toBe(600);
    expect(await fairCreditService.getBalance(grace.id, groupA.id)).toBe(-600);
    expect(await FairCreditModel.countDocuments()).toBe(2);
  });

  // Input: one member walked, one drove, one took transit (all multipliers currently 1.0)
  // Expected status code: N/A (direct service call, no HTTP request)
  // Expected behavior: every travel mode is normalized and settled against the group average
  // Expected output: [normalizedBurden, delta] pairs [2400, 600], [1200, -600], [1800, 0]
  test('Settles every travel mode', async () => {
    const { ada, grace, groupA, meetupA } = await setup();
    const alan = await createUserN(3);

    const entries = await fairCreditService.settleMeetup(groupA.id, meetupA.id, [
      { ...trip(ada.id, 40), mode: 'WALK' },
      { ...trip(grace.id, 20), mode: 'DRIVE' },
      trip(alan.id, 30),
    ]);

    expect(entries.map((e) => [e.normalizedBurden, e.delta])).toEqual([[2400, 600], [1200, -600], [1800, 0]]);
    expect(await fairCreditService.getBalance(grace.id, groupA.id)).toBe(-600);
  });

  // Input: settlement with no trips
  // Expected status code: N/A (direct service call, no HTTP request)
  // Expected behavior: nothing is written and no balance changes
  // Expected output: [] (no ledger entries); balance stays 0
  test('Settling with no trips changes nothing', async () => {
    const { ada, groupA, meetupA } = await setup();

    expect(await fairCreditService.settleMeetup(groupA.id, meetupA.id, [])).toEqual([]);
    expect(await FairCreditEntryModel.countDocuments()).toBe(0);
    expect(await fairCreditService.getBalance(ada.id, groupA.id)).toBe(0);
  });

  // Input: the same meetup settled twice
  // Expected status code: N/A (direct service call; the Conflict maps to 409)
  // Expected behavior: 409 the second time; balances are not double counted
  // Expected output: the second call rejects with { status: 409 }; balance stays 600
  test('A meetup can only be settled once', async () => {
    const { ada, grace, groupA, meetupA } = await setup();
    await fairCreditService.settleMeetup(groupA.id, meetupA.id, [trip(ada.id, 50), trip(grace.id, 30)]);

    await expect(fairCreditService.settleMeetup(groupA.id, meetupA.id, [trip(ada.id, 90), trip(grace.id, 10)]))
      .rejects.toMatchObject({ status: 409 });
    expect(await fairCreditService.getBalance(ada.id, groupA.id)).toBe(600);
    expect(await FairCreditEntryModel.countDocuments()).toBe(2);
  });

  // Input: negative, non-finite or longer-than-a-day durations
  // Expected status code: N/A (direct service call; the BadRequest maps to 400)
  // Expected behavior: rejected with 400; nothing stored
  // Expected output: rejects with { status: 400 }
  test.each([-1, Number.NaN, Number.POSITIVE_INFINITY, 24 * 60 * 60 + 1])('Rejects a %p second trip', async (seconds) => {
    const { ada, grace, groupA, meetupA } = await setup();

    await expect(fairCreditService.settleMeetup(groupA.id, meetupA.id, [
      { ...trip(ada.id, 10), actualSeconds: seconds },
      trip(grace.id, 10),
    ])).rejects.toMatchObject({ status: 400 });
    expect(await FairCreditEntryModel.countDocuments()).toBe(0);
  });

  // Input: member with no settled meetups, then one with 2 h of credit
  // Expected status code: N/A (direct service call, no HTTP request)
  // Expected behavior: the weight is 1 + 0.1 per hour of credit, never below 1
  // Expected output: initial credit 0 and weight 1; then weight 1.4
  test('Vote weight follows the balance', async () => {
    const { ada, grace, groupA, meetupA } = await setup();
    expect(await fairCreditService.getBalance(ada.id, groupA.id)).toBe(0);
    expect(await fairCreditService.getVoteWeight(ada.id, groupA.id)).toBe(1);

    await fairCreditService.settleMeetup(groupA.id, meetupA.id, [trip(ada.id, 240), trip(grace.id, 0)]);

    expect(await fairCreditService.getVoteWeight(ada.id, groupA.id)).toBeCloseTo(1.4);
    expect(await fairCreditService.getVoteWeight(grace.id, groupA.id)).toBe(1);
  });
});

