import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNudger } from '../public/js/nudge.js';
import { PlaybackSync } from '../public/js/sync.js';
import { createSpotify } from '../public/js/spotify.js';
import { fakeFetch, jsonResponse, memoryStorage } from './helpers.js';

const TRACK = { id: 't1', name: 'Song' };

// `modes` is what Spotify says when the nudge reads the playback state: by default the
// song at 2000 ms as of local time 1000 (so its timeline's origin is 1000).
function setup({ modes = { trackId: 't1', isPlaying: true, repeat: 'context', stateAt: 111, progressMs: 2000, sampledAt: 1000 }, storage = memoryStorage(), fail = null } = {}) {
  let t = 0;
  const sent = [];
  const noted = [];
  let run = null;
  const h = { modes };
  const player = {
    playbackModes: async () => {
      if (fail) throw fail;
      return h.modes;
    },
    setRepeat: async (m) => void sent.push(m),
  };
  h.nudger = createNudger({
    player,
    storage,
    now: () => t,
    wallClock: () => 1_700_000_000_000,
    schedule: (fn) => ((run = fn), 1),
    cancel: () => (run = null),
    onSent: () => noted.push(t),
  });
  Object.assign(h, {
    sent,
    noted,
    storage,
    fire: () => {
      const fn = run;
      run = null;
      return fn?.();
    },
    pending: () => Boolean(run),
  });
  Object.defineProperty(h, 't', { get: () => t, set: (v) => (t = v) });
  return h;
}
const reply = (over = {}) => ({ track: { id: 't1' }, isPlaying: true, progressMs: 3000, sampledAt: 2000, stateAt: 111, uncertaintyMs: 50, ...over });

test('after a song starts, the repeat mode is set to what it already is', async () => {
  const h = setup();
  h.nudger.trackStarted(TRACK);
  assert.deepEqual(h.sent, []); // not at once: the change is left to settle
  await h.fire();
  assert.deepEqual(h.sent, ['context']);
  assert.equal(h.noted.length, 1); // the timing is told a re-report is coming
});

test('nothing is sent when another song is playing by then, or playback is paused', async () => {
  const other = setup({ modes: { trackId: 'zzz', isPlaying: true, repeat: 'off', stateAt: 1, progressMs: 0, sampledAt: 0 } });
  other.nudger.trackStarted(TRACK);
  await other.fire();
  const paused = setup({ modes: { trackId: 't1', isPlaying: false, repeat: 'off', stateAt: 1, progressMs: 0, sampledAt: 0 } });
  paused.nudger.trackStarted(TRACK);
  await paused.fire();
  assert.deepEqual([other.sent, paused.sent], [[], []]);
});

test('three answers are collected per song, each logged with how far the position moved', async () => {
  const h = setup();
  h.nudger.trackStarted(TRACK);
  await h.fire();
  h.t = 2000;
  h.nudger.report(reply()); // same state: no answer yet
  h.t = 3000;
  h.nudger.report(reply({ progressMs: 3000, sampledAt: 3000, stateAt: 222 })); // 1 s further back
  assert.equal(h.pending(), true); // a second request is lined up
  h.modes = { ...h.modes, stateAt: 222, progressMs: 6000, sampledAt: 6000 }; // origin 0 now
  h.t = 6000;
  await h.fire();
  h.t = 7000;
  h.nudger.report(reply({ progressMs: 9500, sampledAt: 7000, stateAt: 333 })); // 2.5 s forward
  h.modes = { ...h.modes, stateAt: 333, progressMs: 12_500, sampledAt: 10_000 };
  h.t = 10_000;
  await h.fire();
  h.t = 11_000;
  h.nudger.report(reply({ progressMs: 13_400, sampledAt: 11_000, stateAt: 444 })); // 0.1 s back
  assert.equal(h.pending(), false); // three is enough
  const s = h.nudger.summary();
  assert.deepEqual(s.songs[0].shifts, [-1000, 2500, -100]);
  assert.deepEqual([s.sent, s.answered, s.forward, s.back], [1, 1, 1, 1]);
  assert.deepEqual(h.sent.length, 3);
  assert.equal(JSON.parse(h.storage.getItem('sync:nudges')).length, 1); // one entry per song
});

test('with no answer the player is asked again, up to five times in all', async () => {
  const h = setup();
  h.nudger.trackStarted(TRACK);
  await h.fire();
  h.t = 4000;
  h.nudger.report(reply({ stateAt: 222, uncertaintyMs: 2000 })); // too slow a reply to judge by
  for (let i = 1; i <= 4; i++) {
    h.t = i * 6000;
    h.nudger.report(reply()); // 5 s without an answer → ask again
    await h.fire();
  }
  assert.equal(h.sent.length, 5);
  h.t = 36_000;
  h.nudger.report(reply()); // still nothing: give up
  const [song] = h.nudger.summary().songs;
  assert.deepEqual([h.pending(), song.tries, song.answered, song.shifts], [false, 5, false, []]);
});

test('a failed request is retried, and the failure is logged', async () => {
  const broken = setup({ fail: new Error('Failed to fetch') });
  broken.nudger.trackStarted(TRACK);
  for (let i = 0; i < 6; i++) await broken.fire();
  const s = broken.nudger.summary();
  assert.deepEqual([s.sent, s.failed, s.lastError, s.songs[0].tries], [0, 1, 'Failed to fetch', 5]);
});

test('entries saved by an earlier version are still read', () => {
  const saved = memoryStorage({ 'sync:nudges': JSON.stringify([{ at: 1, track: 'Old', sent: true, answered: true, shiftMs: -1000 }, { at: 2, track: 'Older', sent: true, answered: false }]) });
  const s = setup({ storage: saved }).nudger.summary();
  assert.deepEqual([s.sent, s.answered, s.back, s.songs[1].shifts], [2, 1, 1, [-1000]]);
});

test('each song logs how it arrived: change time, what was added, and the timestamp gap', async () => {
  const h = setup();
  h.t = 5000; // local clock; the wall clock is fixed at 1_700_000_000_000
  // Spotify says: 2 s into the song, measured 1 s ago, state last changed 9.5 s before now.
  const pb = { track: { id: 't1' }, isPlaying: true, progressMs: 2000, sampledAt: 4000, stateAt: 1_700_000_000_000 - 9500 };
  h.nudger.trackStarted(TRACK, pb, { changeMs: 5200, addedMs: 3700 });
  const [song] = h.nudger.summary().songs;
  assert.deepEqual([song.track, song.changeMs, song.addedMs, song.sent], ['Song', 5200, 3700, false]);
  // By the position the song started 3 s ago; the timestamp says 9.5 s ago: 6.5 s apart.
  assert.equal(song.stampMs, 6500);
});

test('Spotify calls: playback modes are read and the repeat mode is set', async () => {
  const fetchFn = fakeFetch((url, init) =>
    init.method === 'PUT' ? jsonResponse(204) : jsonResponse(200, { is_playing: true, repeat_state: 'track', timestamp: 999, progress_ms: 4321, item: { id: 't1' } }),
  );
  const sp = createSpotify({ auth: { getAccessToken: async () => 'AT', refresh: async () => 'AT' }, fetchFn, now: () => 50 });
  const modes = await sp.playbackModes();
  assert.deepEqual(modes, { trackId: 't1', isPlaying: true, repeat: 'track', stateAt: 999, progressMs: 4321, sampledAt: 50 });
  await sp.setRepeat('track');
  assert.ok(fetchFn.calls[1].url.endsWith('/me/player/repeat?state=track'));
  assert.equal(fetchFn.calls[1].init.method, 'PUT');
});

// ---------- what the timing does with re-reports ----------

function playing(sync, clock, id, truthAt, lateBy) {
  sync.report({ trackId: id, progressMs: truthAt(clock.t) - lateBy, sampledAt: clock.t, isPlaying: true, durationMs: 300_000 });
}

test('the lyrics keep the best of several reports: a later one is ignored, a quicker one followed', () => {
  const clock = { t: 0 };
  const sync = new PlaybackSync({ now: () => clock.t });
  const truth = (t) => 20_000 + t;
  const lag = (ms) => Math.round(truth(clock.t) - sync.position()); // how far the lyrics are behind
  let lateBy = 2000; // the song's first report reached Spotify 2 s late
  const run = (from, to) => {
    for (clock.t = from; clock.t <= to; clock.t += 1000) playing(sync, clock, 'a', truth, lateBy);
    clock.t = to;
  };
  run(0, 3000);
  assert.equal(lag(), 2000);

  // First nudge: this report took 3 s, so Spotify's position falls back another second.
  sync.noteNudge();
  lateBy = 3000;
  run(4000, 7000);
  assert.equal(lag(), 2000); // kept where they were, not pulled back to 3 s late

  // Second nudge: a quick report, 0.3 s late. Spotify's position jumps forward.
  sync.noteNudge();
  lateBy = 300;
  run(8000, 11_000);
  assert.equal(lag(), 300);

  // Third: a middling one. The lyrics stay on the best so far.
  sync.noteNudge();
  lateBy = 1500;
  run(12_000, 15_000);
  assert.equal(lag(), 300);
  // ...and keep it for the rest of the song.
  run(30_000, 60_000);
  assert.equal(lag(), 300);
});

test('small moves after a nudge are treated the same way', () => {
  const clock = { t: 0 };
  const sync = new PlaybackSync({ now: () => clock.t });
  const truth = (t) => 20_000 + t;
  let lateBy = 500;
  for (clock.t = 0; clock.t <= 3000; clock.t += 1000) playing(sync, clock, 'a', truth, lateBy);
  sync.noteNudge();
  lateBy = 900; // 0.4 s further back: too small to be a "step"
  for (clock.t = 4000; clock.t <= 9000; clock.t += 1000) playing(sync, clock, 'a', truth, lateBy);
  clock.t = 9000;
  assert.ok(Math.abs(truth(clock.t) - sync.position() - 500) < 60, String(truth(clock.t) - sync.position()));
});

test('a real rewind is still followed: long after a nudge, or by more than a re-report could explain', () => {
  const clock = { t: 0 };
  const sync = new PlaybackSync({ now: () => clock.t });
  for (clock.t = 0; clock.t <= 3000; clock.t += 1000) sync.report({ trackId: 'a', progressMs: 60_000 + clock.t, sampledAt: clock.t, isPlaying: true, durationMs: 300_000 });
  sync.noteNudge();
  // Rewound by 30 s on the car, right after a nudge.
  for (clock.t = 4000; clock.t <= 6000; clock.t += 1000) sync.report({ trackId: 'a', progressMs: 30_000 + clock.t, sampledAt: clock.t, isPlaying: true, durationMs: 300_000 });
  clock.t = 6000;
  assert.equal(sync.position(), 36_000);
  // Rewound by 2 s, half a minute after the last nudge.
  for (clock.t = 40_000; clock.t <= 42_000; clock.t += 1000) sync.report({ trackId: 'a', progressMs: 28_000 + clock.t, sampledAt: clock.t, isPlaying: true, durationMs: 300_000 });
  clock.t = 42_000;
  assert.equal(sync.position(), 70_000);
});
