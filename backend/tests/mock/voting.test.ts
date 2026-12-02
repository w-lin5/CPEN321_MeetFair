import request, { type Agent, type Test } from 'supertest';

import { createApp } from '../../src/app';
import { NotFound } from '../../src/common/errors';
import { setTransport } from '../../src/realtime/publisher';
import { recommendationService } from '../../src/recommendation/recommendation.service';
import { MeetupModel } from '../../src/users-groups/models';
import { fairCreditService } from '../../src/voting-fairness/fair-credit.service';
import { VoteModel } from '../../src/voting-fairness/models';
import { bearer } from '../helpers/auth';
import { clearDb, startDb, stopDb } from '../helpers/db';
import { PLACE_1, PLACE_2, addMember, createGroup, createUserN, createVotingMeetup } from '../helpers/factories';

beforeAll(startDb);
afterEach(async () => {
  jest.restoreAllMocks();
  setTransport(null);
  await clearDb();
});
afterAll(stopDb);

// Silences the error handler's logging for tests that expect a 500
function quietConsole() {
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
}

async function setup() {
  const organizer = await createUserN(1);
  const ada = await createUserN(2);
  const group = await createGroup(organizer.id);
  await addMember(group.id, ada.id);
  const meetup = await createVotingMeetup(group.id, organizer.id, [organizer.id, ada.id]);
  return { organizer, ada, meetup };
}

const app = (): Agent => request(createApp());

// Interface PUT /api/meetups/:meetupId/vote
describe('Mocked: PUT /api/meetups/:meetupId/vote', () => {
  // Mocked behavior: recommendationService.getByMeetupId is spied on (runs for real) to count calls
  // Input: a participant votes for PLACE_1 in a VOTING meetup
  // Expected status code: 200
  // Expected behavior: the candidates are loaded once and reused for validation and the broadcast tally
  // Expected output: the caller's vote
  test('loads candidates only once for validation and the broadcast tally', async () => {
    const { ada, meetup } = await setup();
    const candidates = jest.spyOn(recommendationService, 'getByMeetupId');
    const response = await app().put(`/api/meetups/${meetup.id}/vote`)
      .set('Authorization', bearer(ada.id)).send({ placeId: PLACE_1 });
    expect(response.status).toBe(200);
    expect(candidates).toHaveBeenCalledTimes(1);
  });
  // Mocked behavior: VoteModel.findOneAndUpdate throws
  // Input: valid vote from a participant
  // Expected status code: 500
  // Expected behavior: no vote is stored and no stack or internal message is leaked
  // Expected output: { error: "Internal Server Error" }
  test('Database failure while saving the vote', async () => {
    quietConsole();
    const { ada, meetup } = await setup();
    jest.spyOn(VoteModel, 'findOneAndUpdate').mockImplementation(() => {
      throw new Error('db down');
    });

    const res = await app().put(`/api/meetups/${meetup.id}/vote`).set('Authorization', bearer(ada.id)).send({ placeId: PLACE_1 });

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Internal Server Error' });
    expect(await VoteModel.countDocuments({ meetupId: meetup.id, userId: ada.id })).toBe(0);
  });
});

// Interface POST /api/meetups/:meetupId/vote/lock
describe('Mocked: POST /api/meetups/:meetupId/vote/lock', () => {
  // Mocked behavior: fairCreditService.getVoteWeight resolves 2.5
  // Input: participant with an unlocked vote
  // Expected status code: 200
  // Expected behavior: the weight is snapshotted from Fair Credit in the meetup's group
  // Expected output: the caller's vote with weight 2.5
  test('Stores the Fair Credit weight', async () => {
    const { ada, meetup } = await setup();
    const credit = jest.spyOn(fairCreditService, 'getVoteWeight').mockResolvedValue(2.5);
    await app().put(`/api/meetups/${meetup.id}/vote`).set('Authorization', bearer(ada.id)).send({ placeId: PLACE_2 });

    const res = await app().post(`/api/meetups/${meetup.id}/vote/lock`).set('Authorization', bearer(ada.id));

    expect(res.status).toBe(200);
    expect(res.body.weight).toBe(2.5);
    expect(credit).toHaveBeenCalledWith(ada.id, String(meetup.groupId));
    expect(await VoteModel.findOne({ meetupId: meetup.id, userId: ada.id }).lean()).toMatchObject({
      placeId: PLACE_2, locked: true, weight: 2.5,
    });
  });
});

// Interface GET /api/meetups/:meetupId/votes
describe('Mocked: GET /api/meetups/:meetupId/votes', () => {
  // Mocked behavior: VoteModel.find throws while the tally is built
  // Input: member of a meetup in VOTING
  // Expected status code: 500
  // Expected behavior: the failure is handled and no stack or internal message is leaked
  // Expected output: { error: "Internal Server Error" } (no internals leaked)
  test('Database failure while loading the tally', async () => {
    quietConsole();
    const { ada, meetup } = await setup();
    jest.spyOn(VoteModel, 'find').mockImplementation(() => {
      throw new Error('db down');
    });

    const res = await app().get(`/api/meetups/${meetup.id}/votes`).set('Authorization', bearer(ada.id));

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Internal Server Error' });
  });

  // Mocked behavior: recommendationService.getByMeetupId rejects with NotFound (candidates missing)
  // Input: member of a meetup in VOTING
  // Expected status code: 404
  // Expected behavior: the NotFound from the recommendation component is passed through unchanged
  // Expected output: { error: "No recommendations for this meetup yet" }
  test('Candidates cannot be loaded', async () => {
    const { ada, meetup } = await setup();
    jest.spyOn(recommendationService, 'getByMeetupId')
      .mockRejectedValue(new NotFound('No recommendations for this meetup yet'));

    const res = await app().get(`/api/meetups/${meetup.id}/votes`).set('Authorization', bearer(ada.id));

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'No recommendations for this meetup yet' });
  });
});

// Interface POST /api/meetups/:meetupId/finalize
describe('Mocked: POST /api/meetups/:meetupId/finalize', () => {
  async function withLockedVote() {
    const ctx = await setup();
    await VoteModel.create({ meetupId: ctx.meetup.id, userId: ctx.ada.id, placeId: PLACE_1, locked: true, weight: 1 });
    return ctx;
  }

  // Mocked behavior: the first request's MeetupModel.findOneAndUpdate pauses until a competing finalize for PLACE_2 has committed
  // Input: two organizer finalize requests resolve the same tie with different candidates (PLACE_1 and PLACE_2)
  // Expected status code: 200 for the competing request, 409 for the paused one
  // Expected behavior: the losing request keeps the winner's saved data and publishes no extra event; one "meetup:status" event is published
  // Expected output: the FINALIZED meetup with winner PLACE_2; { error: "Only a meetup in VOTING can be finalized" } for the 409
  test('Concurrent finalize', async () => {
    const { organizer, meetup } = await withLockedVote();
    await VoteModel.create({ meetupId: meetup.id, userId: organizer.id, placeId: PLACE_2, locked: true, weight: 1 });
    const finalize = (placeId: string): Test => app().post(`/api/meetups/${meetup.id}/finalize`)
      .set('Authorization', bearer(organizer.id)).send({ placeId });
    const events: { room: string; event: string; payload: unknown }[] = [];
    setTransport((room, event, payload) => events.push({ room, event, payload }));
    const original = MeetupModel.findOneAndUpdate.bind(MeetupModel);
    const runCompetingFinalize = jest.fn(async () => {
      const competing = await finalize(PLACE_2);
      expect(competing.status).toBe(200);
      expect(competing.body).toMatchObject({ status: 'FINALIZED', winner: { placeId: PLACE_2 } });
      return MeetupModel.findById(meetup.id).lean().orFail();
    });
    jest.spyOn(MeetupModel, 'findOneAndUpdate').mockImplementationOnce((...args: Parameters<typeof original>) => {
      const query = original(...args);
      const execute = query.exec.bind(query);
      jest.spyOn(query, 'exec').mockImplementationOnce(async () => {
        await runCompetingFinalize();
        return execute();
      });
      return query;
    });

    const rejected = await finalize(PLACE_1);

    expect(rejected.status).toBe(409);
    expect(rejected.body).toEqual({ error: 'Only a meetup in VOTING can be finalized' });
    expect(runCompetingFinalize).toHaveBeenCalledTimes(1);
    expect(await MeetupModel.findById(meetup.id).lean()).toEqual(await runCompetingFinalize.mock.results[0]?.value);
    expect(events).toEqual([{
      room: `meetup:${meetup.id}`,
      event: 'meetup:status',
      payload: { meetupId: meetup.id, status: 'FINALIZED', winner: expect.objectContaining({ placeId: PLACE_2 }) },
    }]);
  });

  // Mocked behavior: MeetupModel.findOneAndUpdate rejects
  // Input: organizer finalizes with a clear winner
  // Expected status code: 500
  // Expected behavior: the meetup stays in VOTING without a winner
  // Expected output: { error: "Internal Server Error" }
  test('Database failure while finalizing', async () => {
    quietConsole();
    const { organizer, meetup } = await withLockedVote();
    jest.spyOn(MeetupModel, 'findOneAndUpdate').mockRejectedValue(new Error('db down') as never);

    const res = await app().post(`/api/meetups/${meetup.id}/finalize`).set('Authorization', bearer(organizer.id));

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Internal Server Error' });
    jest.restoreAllMocks();
    const saved = await MeetupModel.findById(meetup.id).orFail();
    expect(saved.status).toBe('VOTING');
    expect(saved.winner).toBeUndefined();
  });

  // Mocked behavior: recommendationService.getByMeetupId resolves a candidate without a location
  // Input: organizer finalizes with a clear winner
  // Expected status code: 404
  // Expected behavior: the meetup is not finalized without a usable destination
  // Expected output: { error: "Winning candidate not found" }; the meetup stays in VOTING
  test('Winning candidate has no location', async () => {
    const { organizer, meetup } = await withLockedVote();
    jest.spyOn(recommendationService, 'getByMeetupId').mockResolvedValue({
      candidates: [{ placeId: PLACE_1, name: 'Koerner Library', address: '' }],
    } as never);

    const res = await app().post(`/api/meetups/${meetup.id}/finalize`).set('Authorization', bearer(organizer.id));

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Winning candidate not found' });
    const saved = await MeetupModel.findById(meetup.id).orFail();
    expect(saved.status).toBe('VOTING');
    expect(saved.winner).toBeUndefined();
  });
});

