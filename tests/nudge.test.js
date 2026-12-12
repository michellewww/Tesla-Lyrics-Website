import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNudger } from '../public/js/nudge.js';
import { PlaybackSync } from '../public/js/sync.js';
import { createSpotify } from '../public/js/spotify.js';
import { fakeFetch, jsonResponse, memoryStorage } from './helpers.js';

const TRACK = { id: 't1', name: 'Song' };
const WALL = 1_700_000_000_000;

// `modes` is what Spotify says when the nudge reads the playback state: by default the
// song at 2000 ms as of local time 1000 (so its timeline's origin is 1000).
function setup({ modes = { trackId: 't1', isPlaying: true, repeat: 'context', stateAt: 111, progressMs: 2000, sampledAt: 1000 }, storage = memoryStorage(), fail = null } = {}) {
  let t = 0;
  const sent = [];
  const noted = [];
  const answers = [];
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
    wallClock: () => WALL + t, // this device's clock
    schedule: (fn) => ((run = fn), 1),
    cancel: () => (run = null),
    onSent: () => noted.push(t),
    onAnswer: (pb, lateMs) => answers.push({ lateMs, progressMs: pb.progressMs }),
  });
  Object.assign(h, {
    sent,
    noted,
    answers,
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

test('an answer is timed from the request to the refreshed state, and reported with how late it was', async () => {
  const h = setup();
  h.nudger.trackStarted(TRACK, { changeMs: 900, addedMs: 0 });
  h.t = 1000;
  await h.fire(); // request sent at t = 1000; the player has it by 1250
  assert.equal(h.nudger.waiting(), true);
  for (const t of [1400, 1800, 2200, 2600, 3000, 3400, 3800, 4200]) {
    h.t = t;
    h.nudger.report(reply({ progressMs: 2000 + t - 1000, sampledAt: t })); // no change yet
  }
  h.t = 4600;
  // The refreshed state: Spotify's position is now 1 s further back than before.
  h.nudger.report(reply({ progressMs: 2000 + 3600 - 1000, sampledAt: 4600, stateAt: 222 }));
  assert.equal(h.nudger.waiting(), false);
  const [song] = h.nudger.summary().songs;
  // Heard between 4200 and 4600 (so ~4400), asked at 1250: the report was ~3.15 s late.
  assert.deepEqual([song.answered, song.shiftMs, song.lateMs, song.changeMs], [true, -1000, 3150, 900]);
  assert.deepEqual(h.answers, [{ lateMs: 3150, progressMs: 4600 }]);
  const s = h.nudger.summary();
  assert.deepEqual([s.sent, s.answered, s.timed, s.lateMs], [1, 1, 1, [3150]]);
  assert.equal(JSON.parse(h.storage.getItem('sync:nudges')).length, 1); // one entry per song
});

test('an answer that cannot be pinned down between two close replies is logged but not used', async () => {
  const h = setup();
  h.nudger.trackStarted(TRACK);
  h.t = 1000;
  await h.fire();
  h.t = 1400;
  h.nudger.report(reply({ sampledAt: 1400 }));
  h.t = 5000; // replies stalled for 3.6 s: the answer came some time in between
  h.nudger.report(reply({ progressMs: 6000, sampledAt: 5000, stateAt: 222 }));
  const [song] = h.nudger.summary().songs;
  assert.deepEqual([song.answered, song.lateMs], [true, null]);
  assert.deepEqual(h.answers, []);
});

test('with no answer in nine seconds the player is asked again, three times at most', async () => {
  const h = setup();
  h.nudger.trackStarted(TRACK);
  await h.fire();
  h.t = 4000;
  h.nudger.report(reply({ sampledAt: 4000, stateAt: 222, uncertaintyMs: 2000 })); // too slow a reply to judge by
  for (let i = 1; i <= 2; i++) {
    h.t = i * 10_000;
    h.nudger.report(reply({ sampledAt: h.t }));
    await h.fire();
  }
  assert.equal(h.sent.length, 3);
  h.t = 31_000;
  h.nudger.report(reply({ sampledAt: h.t })); // still nothing: give up for now
  const [song] = h.nudger.summary().songs;
  assert.deepEqual([song.answered, song.unanswered, h.nudger.waiting()], [false, 1, false]);
  // ...and try again later in the song.
  assert.equal(h.pending(), true);
  h.t = 56_000;
  await h.fire();
  assert.equal(h.sent.length, 4);
});

test('the player is asked again every so often, which also brings news of a song change Spotify missed', async () => {
  const h = setup();
  h.nudger.trackStarted(TRACK);
  h.t = 1000;
  await h.fire();
  h.t = 1500;
  h.nudger.report(reply({ sampledAt: 1500 }));
  h.t = 2500;
  h.nudger.report(reply({ sampledAt: 2500, stateAt: 222 }));
  assert.equal(h.pending(), true); // the next request is lined up for later
  assert.equal(h.sent.length, 1);
  h.modes = { ...h.modes, stateAt: 222, progressMs: 28_000, sampledAt: 27_000 };
  h.t = 27_500;
  await h.fire();
  assert.equal(h.sent.length, 2);
  // The player answers: it has been on another song all along. Watching ends quietly.
  h.t = 28_500;
  h.nudger.report(reply({ track: { id: 'other' }, sampledAt: 28_500, stateAt: 333 }));
  assert.equal(h.nudger.waiting(), false);
  assert.equal(h.nudger.summary().songs[0].answers, 1);
});

test("Spotify's own timestamp pins the arrival down once its clock is known from earlier answers", async () => {
  const h = setup();
  const SKEW = 4321; // Spotify's clock is 4.321 s ahead of this device's
  const stamp = (arrivedAt) => WALL + arrivedAt + SKEW;
  const round = async (sendAt, arriveAt, pollPhase) => {
    h.modes = { ...h.modes, stateAt: h.lastStamp ?? 111, progressMs: 2000 + sendAt, sampledAt: sendAt };
    h.t = sendAt;
    await h.fire(); // the player has it at sendAt + 250
    let seen = null;
    for (let t = sendAt + pollPhase; seen === null; t += 1000) {
      h.t = t;
      const arrived = t >= arriveAt;
      h.nudger.report(reply({ sampledAt: t, stateAt: arrived ? stamp(arriveAt) : h.modes.stateAt }));
      if (arrived) seen = t;
    }
    h.lastStamp = stamp(arriveAt);
    return h.answers[h.answers.length - 1].lateMs;
  };
  h.nudger.trackStarted(TRACK);
  // First answer: arrives 3.25 s after the player got the request, seen by a poll 0.9 s later.
  const first = await round(1000, 1000 + 250 + 3250, 400);
  assert.ok(Math.abs(first - 3250) <= 500, String(first)); // only bracketed by two polls 1 s apart
  // Two more. The second arrives just before a poll (the first arrived just after one),
  // so together they pin the clock difference down to a fraction of the poll interval.
  await round(30_000, 30_000 + 250 + 1600, 900);
  const third = await round(60_000, 60_000 + 250 + 2000, 200);
  assert.ok(Math.abs(third - 2000) <= 120, String(third));
});

test('an answer the lyrics already agree with does not move them', () => {
  let t = 0;
  const sync = new PlaybackSync({ now: () => t });
  sync.report({ trackId: 'a', progressMs: 20_000, sampledAt: 0, isPlaying: true, durationMs: 300_000 });
  t = 5000;
  sync.applyAnswer({ progressMs: 22_000, sampledAt: 5000 }, 3000); // the song is at 25.0 s
  assert.equal(sync.position(), 25_000);
  t = 30_000;
  sync.applyAnswer({ progressMs: 49_700, sampledAt: 30_000 }, 600); // says 50.3 s: same thing, within timing error
  assert.equal(sync.position(), 50_000);
  t = 55_000;
  sync.applyAnswer({ progressMs: 76_500, sampledAt: 55_000 }, 500); // says 77.0 s, not 75: really elsewhere
  assert.equal(sync.position(), 77_000);
});

test('a failed request is retried, and the failure is logged', async () => {
  const broken = setup({ fail: new Error('Failed to fetch') });
  broken.nudger.trackStarted(TRACK);
  for (let i = 0; i < 5; i++) await broken.fire();
  const s = broken.nudger.summary();
  assert.deepEqual([s.sent, s.failed, s.lastError, s.songs[0].tries], [0, 1, 'Failed to fetch', 3]);
});

test('entries saved by earlier versions are still read', () => {
  const saved = memoryStorage({
    'sync:nudges': JSON.stringify([
      { at: 1, track: 'Old', sent: true, answered: true, shiftMs: -1000 },
      { at: 2, track: 'Newer', sent: true, answered: true, shifts: [200, 3300] },
      { at: 3, track: 'None', sent: true, answered: false },
    ]),
  });
  const s = setup({ storage: saved }).nudger.summary();
  assert.deepEqual([s.sent, s.answered, s.timed], [3, 2, 0]);
  assert.deepEqual(s.songs.map((e) => e.shiftMs), [null, 3300, -1000]);
});

test('Spotify calls: playback modes are read and the repeat mode is set', async () => {
  const fetchFn = fakeFetch((url, init) =>
    init.method === 'PUT' ? jsonResponse(204) : jsonResponse(200, { is_playing: true, repeat_state: 'track', timestamp: 999, progress_ms: 4321, item: { id: 't1' } }),
  );
  const sp = createSpotify({ auth: { getAccessToken: async () => 'AT', refresh: async () => 'AT' }, fetchFn, now: () => 50 });
  const modes = await sp.playbackModes();
  assert.deepEqual(modes, { trackId: 't1', isPlaying: true, repeat: 'track', controllable: true, stateAt: 999, progressMs: 4321, sampledAt: 50 });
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

test('a timed answer puts the lyrics on the song: Spotify\'s position plus how late the report was', () => {
  const clock = { t: 0 };
  const sync = new PlaybackSync({ now: () => clock.t });
  const truth = (t) => 20_000 + t;
  const behind = () => Math.round(truth(clock.t) - sync.position());
  let lateBy = 2000; // the song's first report reached Spotify 2 s late
  const run = (from, to) => {
    for (clock.t = from; clock.t <= to; clock.t += 1000) playing(sync, clock, 'a', truth, lateBy);
    clock.t = to;
  };
  run(0, 3000);
  assert.equal(behind(), 2000);
  // The nudge's answer took 3.2 s: Spotify's position is now 3.2 s behind the song.
  sync.noteNudge();
  lateBy = 3200;
  clock.t = 7000;
  sync.applyAnswer({ progressMs: truth(clock.t) - lateBy, sampledAt: clock.t }, 3200);
  assert.equal(behind(), 0);
  run(8000, 60_000);
  assert.equal(behind(), 0); // and they stay there while Spotify keeps reporting 3.2 s behind
  // A later report from the player (say 0.5 s late) changes Spotify's position, not the lyrics.
  lateBy = 500;
  run(61_000, 70_000);
  assert.equal(behind(), 0);
  assert.equal(sync.debug().setBy, 'timed answer');
});

test('the Sync button anchors the lyrics on the exact paused position, whatever Spotify says after', () => {
  const clock = { t: 0 };
  const sync = new PlaybackSync({ now: () => clock.t });
  for (clock.t = 0; clock.t <= 3000; clock.t += 1000) sync.report({ trackId: 'a', progressMs: 40_000 + clock.t, sampledAt: clock.t, isPlaying: true, durationMs: 300_000 });
  // Paused from the page: the player stopped at 46.9 s. Resume sent at t = 5000.
  clock.t = 5000;
  sync.anchor(46_900, 5000);
  clock.t = 6000;
  assert.equal(sync.position(), 46_900 + 600); // running from the resume, less the command's moment
  // The player's confirmation reaches Spotify 3 s late: its position falls 3 s behind.
  for (clock.t = 7000; clock.t <= 30_000; clock.t += 1000) sync.report({ trackId: 'a', progressMs: 46_900 + (clock.t - 5000) - 3000, sampledAt: clock.t, isPlaying: true, durationMs: 300_000 });
  clock.t = 30_000;
  assert.ok(Math.abs(sync.position() - (46_900 + 25_000 - 400)) < 100, String(sync.position()));
});

test('an answer that puts Spotify further back than its timing explains cannot pull the lyrics back', () => {
  let t = 0;
  const sync = new PlaybackSync({ now: () => t });
  for (t = 0; t <= 3000; t += 1000) sync.report({ trackId: 'a', progressMs: 20_000 + t, sampledAt: t, isPlaying: true, durationMs: 300_000 });
  t = 5000;
  // Spotify's position falls back 3 s, but the answer was (mis)timed as only 0.6 s late.
  sync.applyAnswer({ progressMs: 22_000, sampledAt: 5000 }, 600);
  assert.equal(sync.position(), 25_000); // at least where Spotify had it before
});
