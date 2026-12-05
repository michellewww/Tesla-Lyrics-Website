import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEmptyGuard } from '../public/js/empty.js';
import { createNudger } from '../public/js/nudge.js';
import { memoryStorage } from './helpers.js';

test('a brief run of empty replies does not clear the song', () => {
  let t = 0;
  const g = createEmptyGuard({ now: () => t });
  assert.deepEqual(g.empty({ remainingMs: 120_000 }), { hold: true, first: true, blamed: false });
  t = 3000;
  assert.deepEqual(g.empty({ remainingMs: 117_000 }), { hold: true, first: false, blamed: false });
  assert.equal(g.holding(), true);
  g.ok(); // a proper reply again
  assert.equal(g.holding(), false);
});

test('empty replies that go on are believed after eight seconds', () => {
  let t = 0;
  const g = createEmptyGuard({ now: () => t });
  g.empty({ remainingMs: 120_000 });
  t = 7900;
  assert.equal(g.empty({}).hold, true);
  t = 8100;
  assert.equal(g.empty({}).hold, false);
  // Each run is judged afresh.
  g.ok();
  t = 20_000;
  assert.equal(g.empty({}).first, true);
});

test('emptiness that begins right after a command of ours keeps the song until it would have ended', () => {
  let t = 0;
  const g = createEmptyGuard({ now: () => t });
  assert.deepEqual(g.empty({ remainingMs: 150_000, sinceCommandMs: 2500 }), { hold: true, first: true, blamed: true });
  t = 149_000;
  assert.equal(g.empty({}).hold, true);
  t = 151_000;
  assert.equal(g.empty({}).hold, false);
  // A command long before is not to blame.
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
