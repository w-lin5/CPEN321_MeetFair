import request, { type Test } from 'supertest';

import { createApp } from '../../src/app';
import { MeetupModel } from '../../src/users-groups/models';
import { bearer } from '../helpers/auth';
import { clearDb, startDb, stopDb } from '../helpers/db';
import {
  MISSING_ID,
  PARTICIPATION,
  addMember,
  createGroup,
  createMeetup,
  createUserN,
  futureScheduledAt,
} from '../helpers/factories';

beforeAll(startDb);
afterEach(clearDb);
afterAll(stopDb);

// Creates an organizer, a second group member and a group containing both
async function setupGroup() {
  const organizer = await createUserN(1);
  const member = await createUserN(2);
  const group = await createGroup(organizer.id);
  await addMember(group.id, member.id);
  return { organizer, member, group };
}

// Interface POST /api/groups/:groupId/meetups
describe('Unmocked: POST /api/groups/:groupId/meetups', () => {
  // Input: scheduledAt 60 s in the past, exactly now, and 60 s in the future (clock fixed)
  // Expected status code: 400; 400; 201
  // Expected behavior: a meetup is stored only for the future time
  // Expected output: { error: "Meeting time must be in the future." } for the rejected times
  test.each([-60_000, 0, 60_000])('requires a future time, offset from now: %i ms', async offset => {
    const { member, group } = await setupGroup();
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const res = await request(createApp()).post(`/api/groups/${group.id}/meetups`)
        .set('Authorization', bearer(member.id))
        .send({ title: 'Time validation', scheduledAt: new Date(now + offset).toISOString() });
      expect(res.status).toBe(offset > 0 ? 201 : 400);
      expect(await MeetupModel.countDocuments()).toBe(offset > 0 ? 1 : 0);
      if (offset <= 0) expect(res.body.error).toBe('Meeting time must be in the future.');
    } finally {
      clock.mockRestore();
    }
  });
  // Input: { title, scheduledAt } from a group member (not the group organizer)
  // Expected status code: 201
  // Expected behavior: meetup stored in SETUP with no participants; the caller is its organizer
  // Expected output: meetup with id, groupId, organizerId, title, scheduledAt (ISO), status SETUP, participants []
  test('Creates a meetup in SETUP', async () => {
    const { member, group } = await setupGroup();
    const scheduledAt = futureScheduledAt();

    const res = await request(createApp())
      .post(`/api/groups/${group.id}/meetups`)
      .set('Authorization', bearer(member.id))
      .send({ title: '  Library session ', scheduledAt });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      groupId: group.id,
      organizerId: member.id,
      title: 'Library session',
      scheduledAt,
      status: 'SETUP',
      participants: [],
    });
    expect(await MeetupModel.countDocuments()).toBe(1);
  });

  // Input: title missing / blank / over the length limit, or scheduledAt missing / not an ISO date
  // Expected status code: 400
  // Expected behavior: nothing is stored
  // Expected output: { error: "Invalid request", details: [<the matching title or scheduledAt message>] }
  test.each([
    [{ scheduledAt: futureScheduledAt() }, 'title must be a non-empty string of at most 100 characters'],
    [{ title: '   ', scheduledAt: futureScheduledAt() }, 'title must be a non-empty string of at most 100 characters'],
    [{ title: 'x'.repeat(101), scheduledAt: futureScheduledAt() }, 'title must be a non-empty string of at most 100 characters'],
    [{ title: 'Library' }, 'scheduledAt must be an ISO-8601 date time'],
    [{ title: 'Library', scheduledAt: 'tomorrow' }, 'scheduledAt must be an ISO-8601 date time'],
    [{ title: 'Library', scheduledAt: '2026-13-45T99:99' }, 'scheduledAt must be an ISO-8601 date time'],
  ])('Invalid body %j', async (body, detail) => {
    const { organizer, group } = await setupGroup();

    const res = await request(createApp())
      .post(`/api/groups/${group.id}/meetups`)
      .set('Authorization', bearer(organizer.id))
      .send(body);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Invalid request', details: [detail] });
    expect(await MeetupModel.countDocuments()).toBe(0);
  });

  // Input: caller is not in the group
  // Expected status code: 403
  // Expected behavior: nothing is stored
  // Expected output: { error: "Not a member of this group" }
  test('Non-member', async () => {
    const { group } = await setupGroup();
    const outsider = await createUserN(3);

    const res = await request(createApp())
      .post(`/api/groups/${group.id}/meetups`)
      .set('Authorization', bearer(outsider.id))
      .send({ title: 'Library', scheduledAt: futureScheduledAt() });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'Not a member of this group' });
    expect(await MeetupModel.countDocuments()).toBe(0);
  });

  // Input: group id that does not exist / is malformed
  // Expected status code: 404 / 400
  // Expected behavior: nothing is stored
  // Expected output: { error: "Group not found" } or a validation error for the malformed id
  test.each([[MISSING_ID, 404], ['abc', 400]])('Group id %s', async (groupId, status) => {
    const user = await createUserN(1);

    const res = await request(createApp())
      .post(`/api/groups/${groupId}/meetups`)
      .set('Authorization', bearer(user.id))
      .send({ title: 'Library', scheduledAt: futureScheduledAt() });

    expect(res.status).toBe(status);
  });

  // Input: no Authorization header
  // Expected status code: 401
  // Expected behavior: the request is rejected before the route runs; nothing is stored
  // Expected output: { error: "Missing bearer token" }
  test('No token', async () => {
    const res = await request(createApp())
      .post(`/api/groups/${MISSING_ID}/meetups`)
      .send({ title: 'Library', scheduledAt: futureScheduledAt() });

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'Missing bearer token' });
  });
});

// Interface GET /api/groups/:groupId/meetups
describe('Unmocked: GET /api/groups/:groupId/meetups', () => {
  // Input: a group with two meetups and another group with one
  // Expected status code: 200
  // Expected behavior: meetups of other groups are not included
  // Expected output: only this group's meetups, latest scheduledAt first
  test('Lists the group\'s meetups, latest first', async () => {
    const { organizer, group } = await setupGroup();
    const otherGroup = await createGroup(organizer.id, { name: 'Other', inviteCode: 'ZZZ999' });
    const early = await createMeetup(group.id, organizer.id, { scheduledAt: new Date('2026-11-01T10:00:00Z') });
    const late = await createMeetup(group.id, organizer.id, { scheduledAt: new Date('2026-12-01T10:00:00Z') });
    await createMeetup(otherGroup.id, organizer.id);

    const res = await request(createApp())
      .get(`/api/groups/${group.id}/meetups`)
      .set('Authorization', bearer(organizer.id));

    expect(res.status).toBe(200);
    expect(res.body.map((m: { id: string }) => m.id)).toEqual([late.id, early.id]);
  });

  // Input: group without meetups
  // Expected status code: 200
  // Expected behavior: a group without meetups is not an error
  // Expected output: []
  test('Empty list', async () => {
    const { organizer, group } = await setupGroup();

    const res = await request(createApp())
      .get(`/api/groups/${group.id}/meetups`)
      .set('Authorization', bearer(organizer.id));

    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });

  // Input: caller is not in the group / group does not exist
  // Expected status code: 403 / 404
  // Expected behavior: no meetups are returned
  // Expected output: { error: "Not a member of this group" } and { error: "Group not found" }
  test('Non-member and unknown group', async () => {
    const { group } = await setupGroup();
    const outsider = await createUserN(3);
    const app = createApp();

    const forbidden = await request(app).get(`/api/groups/${group.id}/meetups`).set('Authorization', bearer(outsider.id));
    const missing = await request(app).get(`/api/groups/${MISSING_ID}/meetups`).set('Authorization', bearer(outsider.id));

    expect(forbidden.status).toBe(403);
    expect(forbidden.body).toEqual({ error: 'Not a member of this group' });
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ error: 'Group not found' });
  });
});

// Interface GET /api/meetups/:meetupId
describe('Unmocked: GET /api/meetups/:meetupId', () => {
  // Input: id of a meetup in the caller's group
  // Expected status code: 200
  // Expected behavior: a member who is not the organizer can read the meetup
  // Expected output: the meetup
  test('Returns the meetup to any group member', async () => {
    const { organizer, member, group } = await setupGroup();
    const meetup = await createMeetup(group.id, organizer.id);

    const res = await request(createApp()).get(`/api/meetups/${meetup.id}`).set('Authorization', bearer(member.id));

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: meetup.id, groupId: group.id, title: 'Library session', status: 'SETUP' });
  });

  // Input: caller belongs to a different group
  // Expected status code: 403
  // Expected behavior: membership in some other group does not grant access
  // Expected output: { error: "Not a member of this group" }
  test('Member of another group', async () => {
    const { organizer, group } = await setupGroup();
    const meetup = await createMeetup(group.id, organizer.id);
    const outsider = await createUserN(3);
    await createGroup(outsider.id, { name: 'Elsewhere', inviteCode: 'ZZZ999' });

    const res = await request(createApp()).get(`/api/meetups/${meetup.id}`).set('Authorization', bearer(outsider.id));

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'Not a member of this group' });
  });

  // Input: meetup id that does not exist / is malformed
  // Expected status code: 404 / 400
  // Expected behavior: no meetup data is returned
  // Expected output: { error: "Meetup not found" } or a validation error for the malformed id
  test.each([[MISSING_ID, 404], ['abc', 400]])('Meetup id %s', async (meetupId, status) => {
    const user = await createUserN(1);

    const res = await request(createApp()).get(`/api/meetups/${meetupId}`).set('Authorization', bearer(user.id));

    expect(res.status).toBe(status);
  });

  // Input: no Authorization header
  // Expected status code: 401
  // Expected behavior: the request is rejected before the route runs
  // Expected output: { error: "Missing bearer token" }
  test('No token', async () => {
    const res = await request(createApp()).get(`/api/meetups/${MISSING_ID}`);

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'Missing bearer token' });
  });
});

// Interface PUT /api/meetups/:meetupId/participation
describe('Unmocked: PUT /api/meetups/:meetupId/participation', () => {
  // Input: a valid participation body from a group member
  // Expected status code: 200
  // Expected behavior: the caller's entry is added
  // Expected output: meetup whose participants contain the entry
  test('Adds the caller\'s entry', async () => {
    const { member, group } = await setupGroup();
    const meetup = await createMeetup(group.id, member.id);

    const res = await request(createApp())
      .put(`/api/meetups/${meetup.id}/participation`)
      .set('Authorization', bearer(member.id))
      .send(PARTICIPATION);

    expect(res.status).toBe(200);
    expect(res.body.participants).toHaveLength(1);
    expect(res.body.participants[0]).toMatchObject({
      userId: member.id,
      startLocation: { lat: 49.2606, lng: -123.246, label: 'UBC' },
      travelMode: 'TRANSIT',
      preferences: ['FOOD', 'COFFEE'],
    });
  });

  // Input: the same member submits twice with different data
  // Expected status code: 200 both times
  // Expected behavior: the second submission replaces the first; no duplicate entry
  // Expected output: meetup with one participant entry: startLocation { lat: 49.28, lng: -123.12, label: "" }, travelMode WALK, preferences []
  test('Resubmitting replaces the entry', async () => {
    const { member, group } = await setupGroup();
    const meetup = await createMeetup(group.id, member.id);
    const app = createApp();
    await request(app).put(`/api/meetups/${meetup.id}/participation`).set('Authorization', bearer(member.id)).send(PARTICIPATION);

    const res = await request(app)
      .put(`/api/meetups/${meetup.id}/participation`)
      .set('Authorization', bearer(member.id))
      .send({ startLocation: { lat: 49.28, lng: -123.12 }, travelMode: 'WALK', preferences: [] });

    expect(res.status).toBe(200);
    expect(res.body.participants).toHaveLength(1);
    expect(res.body.participants[0]).toMatchObject({
      startLocation: { lat: 49.28, lng: -123.12, label: '' },
      travelMode: 'WALK',
      preferences: [],
    });
  });

  // Input: the same member submits identical data twice
  // Expected status code: 200 both times
  // Expected behavior: an unchanged entry is still treated as a replace, not as a conflict
  // Expected output: meetup with one participant entry
  test('Identical resubmission is accepted', async () => {
    const { member, group } = await setupGroup();
    const meetup = await createMeetup(group.id, member.id);
    const app = createApp();
    const submit = (): Test =>
      request(app).put(`/api/meetups/${meetup.id}/participation`).set('Authorization', bearer(member.id)).send(PARTICIPATION);

    const first = await submit();
    const second = await submit();

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.participants).toHaveLength(1);
  });

  // Input: two members submit entries
  // Expected status code: 200 both times
  // Expected behavior: each keeps their own entry
  // Expected output: meetup whose participants are the organizer and the member, in that order
  test('Entries are per member', async () => {
    const { organizer, member, group } = await setupGroup();
    const meetup = await createMeetup(group.id, organizer.id);
    const app = createApp();
    await request(app).put(`/api/meetups/${meetup.id}/participation`).set('Authorization', bearer(organizer.id)).send(PARTICIPATION);

    const res = await request(app)
      .put(`/api/meetups/${meetup.id}/participation`)
      .set('Authorization', bearer(member.id))
      .send({ ...PARTICIPATION, travelMode: 'DRIVE' });

    expect(res.status).toBe(200);
    expect(res.body.participants.map((p: { userId: string }) => p.userId)).toEqual([organizer.id, member.id]);
  });

  // Input: invalid bodies (latitude / longitude out of range, bad travel mode, bad preference, too many
  //        preferences, over-long label, missing or non-object startLocation, missing travelMode)
  // Expected status code: 400
  // Expected behavior: nothing is stored
  // Expected output: { error: "Invalid request", details: [<the matching field message>] }
  test.each([
    [{ ...PARTICIPATION, startLocation: { lat: 91, lng: 0 } }, 'lat must be a number between -90 and 90'],
    [{ ...PARTICIPATION, startLocation: { lat: 0, lng: -181 } }, 'lng must be a number between -180 and 180'],
    [{ ...PARTICIPATION, startLocation: { lat: '49', lng: 0 } }, 'lat must be a number between -90 and 90'],
    [{ ...PARTICIPATION, startLocation: { lat: 0, lng: 0, label: 'x'.repeat(121) } }, 'label must be a string of at most 120 characters'],
    [{ ...PARTICIPATION, startLocation: 'UBC' }, 'startLocation must be an object'],
    [{ travelMode: 'WALK', preferences: [] }, 'startLocation must be an object'],
    [{ ...PARTICIPATION, travelMode: 'TELEPORT' }, 'travelMode must be one of WALK, TRANSIT, DRIVE'],
    [{ startLocation: PARTICIPATION.startLocation, preferences: [] }, 'travelMode must be one of WALK, TRANSIT, DRIVE'],
    [{ ...PARTICIPATION, preferences: ['KARAOKE'] }, 'preferences has an invalid item'],
    [{ ...PARTICIPATION, preferences: ['FOOD', 'FOOD', 'FOOD', 'FOOD', 'FOOD', 'FOOD'] }, 'preferences must be array of at most 4 items'],
    [{ ...PARTICIPATION, preferences: 'FOOD' }, 'preferences must be array of at most 4 items'],
  ])('Invalid body %j', async (body, detail) => {
    const { member, group } = await setupGroup();
    const meetup = await createMeetup(group.id, member.id);

    const res = await request(createApp())
      .put(`/api/meetups/${meetup.id}/participation`)
      .set('Authorization', bearer(member.id))
      .send(body);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Invalid request', details: [detail] });
    expect((await MeetupModel.findById(meetup.id).orFail()).participants).toHaveLength(0);
  });

  // Input: meetup already in VOTING, from a member without / with an existing entry
  // Expected status code: 409
  // Expected behavior: entries are frozen once SETUP ends; the stored entry is unchanged
  // Expected output: { error: "Meetup is no longer accepting participation" }
  test('Not in SETUP', async () => {
    const { organizer, member, group } = await setupGroup();
    const meetup = await createMeetup(group.id, organizer.id);
    const app = createApp();
    await request(app).put(`/api/meetups/${meetup.id}/participation`).set('Authorization', bearer(member.id)).send(PARTICIPATION);
    await MeetupModel.updateOne({ _id: meetup.id }, { status: 'VOTING' });

    const newEntry = await request(app)
      .put(`/api/meetups/${meetup.id}/participation`)
      .set('Authorization', bearer(organizer.id))
      .send(PARTICIPATION);
    const replace = await request(app)
      .put(`/api/meetups/${meetup.id}/participation`)
      .set('Authorization', bearer(member.id))
      .send({ ...PARTICIPATION, travelMode: 'DRIVE' });

    expect(newEntry.status).toBe(409);
    expect(newEntry.body).toEqual({ error: 'Meetup is no longer accepting participation' });
    expect(replace.status).toBe(409);
    expect(replace.body).toEqual({ error: 'Meetup is no longer accepting participation' });
    const stored = await MeetupModel.findById(meetup.id).orFail();
    expect(stored.participants).toHaveLength(1);
    expect(stored.participants[0]?.travelMode).toBe('TRANSIT');
  });

  // Input: caller is not in the meetup's group
  // Expected status code: 403
  // Expected behavior: no entry is stored
  // Expected output: { error: "Not a member of this group" }
  test('Non-member', async () => {
    const { organizer, group } = await setupGroup();
    const meetup = await createMeetup(group.id, organizer.id);
    const outsider = await createUserN(3);

    const res = await request(createApp())
      .put(`/api/meetups/${meetup.id}/participation`)
      .set('Authorization', bearer(outsider.id))
      .send(PARTICIPATION);

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'Not a member of this group' });
  });

  // Input: meetup id that does not exist
  // Expected status code: 404
  // Expected behavior: nothing is stored
  // Expected output: { error: "Meetup not found" }
  test('Unknown meetup', async () => {
    const user = await createUserN(1);

    const res = await request(createApp())
      .put(`/api/meetups/${MISSING_ID}/participation`)
      .set('Authorization', bearer(user.id))
      .send(PARTICIPATION);

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Meetup not found' });
  });

  // Input: no Authorization header
  // Expected status code: 401
  // Expected behavior: the request is rejected before the route runs
  // Expected output: { error: "Missing bearer token" }
  test('No token', async () => {
    const res = await request(createApp()).put(`/api/meetups/${MISSING_ID}/participation`).send(PARTICIPATION);

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'Missing bearer token' });
  });
});
