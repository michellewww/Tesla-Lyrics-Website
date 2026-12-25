import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEmptyGuard } from '../public/js/empty.js';
import { createNudger } from '../public/js/nudge.js';
import { memoryStorage } from './helpers.js';

test('while a song is playing, empty replies do not clear it until a little after the song would have ended', () => {
  let t = 0;
  const g = createEmptyGuard({ now: () => t });
  assert.deepEqual(g.empty({ remainingMs: 120_000 }), { hold: true, first: true, blamed: false });
  t = 60_000;
  assert.deepEqual(g.empty({ remainingMs: 60_000 }), { hold: true, first: false, blamed: false });
  assert.equal(g.holding(), true);
  t = 125_000; // it has ended, but Spotify often hears of the next one a few seconds late
  assert.equal(g.empty({}).hold, true);
  t = 128_500;
  assert.equal(g.empty({}).hold, false);
  // A proper reply ends the run; the next one is judged afresh.
  g.ok();
  assert.equal(g.holding(), false);
  assert.equal(g.empty({ remainingMs: 30_000 }).first, true);
});

test('a paused song, or one about to end, still gets a few seconds of grace', () => {
  let t = 0;
  const paused = createEmptyGuard({ now: () => t });
  paused.empty({ remainingMs: Infinity });
  t = 7900;
  assert.equal(paused.empty({}).hold, true);
  t = 8100;
  assert.equal(paused.empty({}).hold, false);
  t = 0;
  const ending = createEmptyGuard({ now: () => t });
  ending.empty({ remainingMs: 1000 });
  t = 5000;
  assert.equal(ending.empty({}).hold, true);
});

test('emptiness that begins right after a command of ours is flagged, so the commands can be stopped', () => {
  let t = 0;
  const g = createEmptyGuard({ now: () => t });
  assert.deepEqual(g.empty({ remainingMs: 150_000, sinceCommandMs: 2500 }), { hold: true, first: true, blamed: true });
  const h = createEmptyGuard({ now: () => t });
  assert.equal(h.empty({ remainingMs: 150_000, sinceCommandMs: 60_000 }).blamed, false);
});

test('suspended requests are not sent, and the suspension survives a reload', async () => {
  let wall = 1_000_000;
  let run = null;
  const sent = [];
  const storage = memoryStorage();
  const make = () =>
    createNudger({
      player: { playbackModes: async () => ({ trackId: 't1', isPlaying: true, repeat: 'off', stateAt: 1, progressMs: 0, sampledAt: 0 }), setRepeat: async (m) => void sent.push(m) },
      storage,
      now: () => 0,
      wallClock: () => wall,
      schedule: (fn) => ((run = fn), 1),
      cancel: () => (run = null),
    });
  const a = make();
  a.trackStarted({ id: 't1', name: 'Song' });
  await run();
  assert.equal(sent.length, 1);
  assert.equal(a.sinceSent(), 0);
  a.suspend(60 * 60_000);
  assert.equal(a.suspendedFor(), 60);
  run = null;
  a.trackStarted({ id: 't1', name: 'Song' });
  assert.equal(run, null); // nothing lined up

  const b = make(); // the page reloaded
  b.trackStarted({ id: 't1', name: 'Song' });
  assert.equal(run, null);
  wall += 61 * 60_000; // an hour later it tries again
  b.trackStarted({ id: 't1', name: 'Song' });
  await run();
  assert.equal(sent.length, 2);
});

// ---------- the saved event log ----------
import { createEventLog } from '../public/js/events.js';

test('events are kept with their time, repeats are counted, and they survive a reload', () => {
  let t = new Date(2026, 11, 4, 21, 14, 5).getTime();
  const storage = memoryStorage();
  const log = createEventLog({ storage, now: () => t, keep: 3 });
  log.add('song: Maps');
  t += 2000;
  log.add('poll failed: 503');
  t += 1000;
  log.add('poll failed: 503');
  assert.deepEqual(log.lines(), ['21:14:08 poll failed: 503 (x2)', '21:14:05 song: Maps']);
  t += 5000;
  log.add('song: Grenade');
  log.add('no song');
  const again = createEventLog({ storage, now: () => t, keep: 3 }); // the page reloaded
  assert.deepEqual(again.lines(2), ['21:14:13 no song', '21:14:13 song: Grenade']);
  assert.equal(again.lines().length, 3); // only the latest three are kept
});

// What two reports from the car showed: the request to the player is refused with
// "Not found.", and two seconds later Spotify says nothing is playing.
test('a request Spotify refuses because it cannot reach the player stops further requests for five minutes', async () => {
  let wall = 1_000_000;
  let run = null;
  let puts = 0;
  const why = [];
  const refused = Object.assign(new Error('Not found.'), { status: 404 });
  const nudger = createNudger({
    player: {
      playbackModes: async () => ({ trackId: 't1', isPlaying: true, repeat: 'off', stateAt: 1, progressMs: 0, sampledAt: 0, controllable: true }),
      setRepeat: async () => {
        puts++;
        throw refused;
      },
    },
    storage: memoryStorage(),
    now: () => 500,
    wallClock: () => wall,
    schedule: (fn) => ((run = fn), 1),
    cancel: () => (run = null),
    onUnreachable: (w) => why.push(w),
  });
  nudger.trackStarted({ id: 't1', name: '3 Nights' });
  await run();
  assert.equal(puts, 1);
  assert.equal(run, null); // no retry lined up
  assert.deepEqual(why, ['Spotify answered 404']);
  assert.equal(nudger.suspendedFor(), 5);
  assert.equal(nudger.sinceSent(), 0); // the attempt counts as a command
  nudger.trackStarted({ id: 't2', name: 'Next' }); // the next song is left alone
  assert.equal(run, null);
  wall += 6 * 60_000;
  nudger.trackStarted({ id: 't1', name: '3 Nights' });
  assert.notEqual(run, null);
});

test('a player Spotify marks as not controllable is not sent a request at all', async () => {
  let run = null;
  let puts = 0;
  const why = [];
  const nudger = createNudger({
    player: {
      playbackModes: async () => ({ trackId: 't1', isPlaying: true, repeat: 'off', stateAt: 1, progressMs: 0, sampledAt: 0, controllable: false }),
      setRepeat: async () => void puts++,
    },
    storage: memoryStorage(),
    now: () => 0,
    wallClock: () => 1_000_000,
    schedule: (fn) => ((run = fn), 1),
    cancel: () => (run = null),
    onUnreachable: (w) => why.push(w),
  });
  nudger.trackStarted({ id: 't1', name: 'Song' });
  await run();
  assert.deepEqual([puts, why.length, nudger.suspendedFor()], [0, 1, 5]);
});

test('before a request, Spotify is asked whether the player is active; if not, nothing is sent and it looks again later', async () => {
  let run = null;
  let puts = 0;
  let active = false;
  const told = [];
  const refusals = [];
  const nudger = createNudger({
    player: {
      playbackModes: async () => ({ trackId: 't1', isPlaying: true, repeat: 'off', stateAt: 1, progressMs: 0, sampledAt: 0, controllable: true }),
      playerReachable: async () => (active ? { ok: true, summary: '1 listed: Automobile*' } : { ok: false, summary: '1 listed: Automobile - none active' }),
      setRepeat: async () => void puts++,
    },
    storage: memoryStorage(),
    now: () => 0,
    wallClock: () => 1_000_000,
    schedule: (fn) => ((run = fn), 1),
    cancel: () => (run = null),
    onInactive: (s) => told.push(s),
    onUnreachable: (w) => refusals.push(w),
  });
  nudger.trackStarted({ id: 't1', name: 'Song' });
  let step = run;
  run = null;
  await step();
  assert.deepEqual([puts, told, refusals, nudger.suspendedFor()], [0, ['1 listed: Automobile - none active'], [], 0]);
  assert.equal(nudger.sinceSent(), Infinity); // nothing was attempted
  // It looks again later; still inactive: still nothing sent, and not announced twice.
  step = run;
  run = null;
  await step();
  assert.deepEqual([puts, told.length], [0, 1]);
  // The player is active again: the request goes out.
  active = true;
  step = run;
  run = null;
  await step();
  assert.equal(puts, 1);
  assert.equal(nudger.summary().songs[0].sent, true);
});
