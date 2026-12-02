import { TripUpdates } from '../../src/live-location/trip-updates';
import { tuning } from '../../src/config';

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

// Interface TripUpdates.position (realtime trip:updated throttling)
// Mocked behavior: Jest fake timers
// Input: 20 position updates for meetup-1, one for meetup-2, then time advances by one and two update intervals
// Expected status code: N/A (class method, no HTTP request)
// Expected behavior: each meetup gets one immediate (leading) invalidation; a burst adds one trailing invalidation; idle time emits nothing and leaves no timers
// Expected output: emit calls meetup-1, meetup-2, meetup-1 (3 in total) and 0 pending timers
test('a burst across sharing devices emits one leading and one trailing invalidation per meetup', () => {
  const emit = jest.fn();
  const updates = new TripUpdates(emit);
  for (let i = 0; i < 20; i++) updates.position('meetup-1');
  expect(emit.mock.calls).toEqual([['meetup-1']]);
  updates.position('meetup-2');
  expect(emit).toHaveBeenCalledTimes(2);
  jest.advanceTimersByTime(tuning.tripUpdateIntervalMs);
  expect(emit.mock.calls).toEqual([['meetup-1'], ['meetup-2'], ['meetup-1']]);
  jest.advanceTimersByTime(tuning.tripUpdateIntervalMs * 2);
  expect(emit).toHaveBeenCalledTimes(3); // No idle broadcasts or permanently retained timers.
  expect(jest.getTimerCount()).toBe(0);
});

// Interface TripUpdates.position / TripUpdates.state
// Mocked behavior: Jest fake timers
// Input: two position updates, then a state change (pause or arrival), then time advances, then another position
// Expected status code: N/A (class method, no HTTP request)
// Expected behavior: the state change is emitted at once and cancels the pending trailing position notification; a resumed trip reports its first point immediately
// Expected output: 2 emits after the state change and time advance, 3 after the next position
test('pause/arrival invalidates immediately and cancels a pending movement notification', () => {
  const emit = jest.fn();
  const updates = new TripUpdates(emit);
  updates.position('meetup');
  updates.position('meetup');
  updates.state('meetup');
  expect(emit).toHaveBeenCalledTimes(2);
  jest.advanceTimersByTime(tuning.tripUpdateIntervalMs);
  expect(emit).toHaveBeenCalledTimes(2);
  updates.position('meetup'); // A resumed trip can report its first point immediately.
  expect(emit).toHaveBeenCalledTimes(3);
});
