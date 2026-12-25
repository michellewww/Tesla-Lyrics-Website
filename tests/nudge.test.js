import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNudger, createStampClock } from '../public/js/nudge.js';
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
  const disturbed = []; // when Spotify heard from the player though nobody asked
  let run = null;
  let delay = null; // how long from now the next request is planned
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
    schedule: (fn, ms) => ((run = fn), (delay = ms), 1),
    cancel: () => (run = null),
    onSent: () => noted.push(t),
    onAnswer: (pb, lateMs) => {
      answers.push({ lateMs, progressMs: pb.progressMs });
      h.onAnswer?.();
    },
    onDisturbed: () => disturbed.push(t),
  });
  Object.assign(h, {
    sent,
    noted,
    answers,
    disturbed,
    storage,
    delay: () => (run ? delay : null),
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

test('a failed request is retried soon, three times, then at the regular pace, and the failure is logged', async () => {
  const broken = setup({ fail: new Error('Failed to fetch') });
  broken.nudger.trackStarted(TRACK);
  const waits = [];
  for (let i = 0; i < 6; i++) {
    await broken.fire();
    waits.push(broken.delay());
  }
  assert.deepEqual(waits, [2000, 2000, 25_000, 2000, 2000, 25_000]);
  const s = broken.nudger.summary();
  assert.deepEqual([s.sent, s.failed, s.lastError], [0, 1, 'Failed to fetch']);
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

// ---------- when Spotify heard a report ----------

test("Spotify's stamps tell when it heard a report, once two clocks have been compared closely enough", () => {
  let t = 0;
  const SKEW = -2600; // Spotify's clock is 2.6 s behind this device's
  const stamps = createStampClock({ now: () => t, wallClock: () => WALL + t });
  const say = (at, heard) => {
    t = at;
    return stamps.see({ stateAt: WALL + heard + SKEW, sampledAt: at, uncertaintyMs: 50 });
  };
  assert.equal(stamps.stamp, null);
  assert.equal(say(1000, 200), false); // the first reply: nothing to compare with
  assert.equal(stamps.heardAt(WALL + 200 + SKEW), null); // no idea yet
  assert.equal(say(2000, 200), false);
  assert.equal(say(6000, 2500), true); // heard somewhere in the last 4 s: too vague
  assert.equal(stamps.heardAt(WALL + 2500 + SKEW), null);
  assert.equal(say(7000, 2500), false);
  assert.equal(say(8000, 7900), true); // heard within this last second
  assert.ok(Math.abs(stamps.heardAt(WALL + 7900 + SKEW) - 7900) <= 550);
  say(9000, 7900);
  assert.equal(say(10_000, 9100), true); // and early in this one: now it is known closely
  assert.ok(Math.abs(stamps.heardAt(WALL + 9100 + SKEW) - 9100) <= 150, String(stamps.heardAt(WALL + 9100 + SKEW)));
});

test('when a clock is set, the comparison starts afresh', () => {
  let t = 0;
  let wall = WALL;
  const stamps = createStampClock({ now: () => t, wallClock: () => wall + t });
  const say = (at, stamp) => {
    t = at;
    return stamps.see({ stateAt: stamp, sampledAt: at });
  };
  say(1000, WALL);
  say(2000, WALL + 1500);
  assert.ok(Math.abs(stamps.heardAt(WALL + 1500) - 1500) <= 500);
  wall += 3_600_000; // the car's clock jumps an hour ahead
  say(3000, WALL + 2600);
  assert.ok(Math.abs(stamps.heardAt(WALL + 2600) - 2600) <= 500, String(stamps.heardAt(WALL + 2600)));
});

// ---------- asking again ----------

// A song that was asked about at t = 1000 and answered at once, seen at t = 2000.
async function answered(h) {
  h.nudger.trackStarted(TRACK);
  h.t = 1000;
  await h.fire();
  h.t = 1400;
  h.nudger.report(reply({ sampledAt: 1400 }));
  h.t = 2000;
  h.modes = { ...h.modes, stateAt: 222 };
  h.nudger.report(reply({ sampledAt: 2000, stateAt: 222 }));
}

test("a new song's first answer is checked with another request a few seconds later, then at the regular pace", async () => {
  const h = setup();
  await answered(h);
  assert.equal(h.answers.length, 1);
  assert.equal(h.delay(), 5000);
  h.t = 7000;
  await h.fire();
  h.t = 7400;
  h.nudger.report(reply({ sampledAt: 7400, stateAt: 222 }));
  h.t = 8000;
  h.nudger.report(reply({ sampledAt: 8000, stateAt: 333 }));
  assert.equal(h.answers.length, 2);
  assert.equal(h.delay(), 25_000);
});

test('Spotify hearing from the player though nobody asked: the player is asked right away', async () => {
  const h = setup();
  await answered(h);
  h.t = 20_000;
  h.nudger.report(reply({ sampledAt: 20_000, stateAt: 222 })); // nothing new
  assert.deepEqual([h.disturbed, h.delay()], [[], 5000]);
  h.t = 21_000;
  h.nudger.report(reply({ sampledAt: 21_000, stateAt: 444 }));
  assert.deepEqual([h.disturbed, h.delay()], [[21_000], 300]);
});

test('extra requests keep their distance, and stop after three in a row', async () => {
  const h = setup();
  await answered(h);
  const waits = [];
  for (let i = 0; i < 5; i++) {
    h.t = 2500 + i * 100;
    h.nudger.ask();
    waits.push(h.delay());
  }
  // Never sooner than 4 s after the last one (sent at t = 1000); the fourth is not granted.
  assert.deepEqual(waits, [2500, 2400, 2300, 2300, 2300]);
  assert.equal(h.sent.length, 1);
});

test('a request is never sent while the answer to another is awaited: it is noted for afterwards', async () => {
  const h = setup();
  h.nudger.trackStarted(TRACK);
  h.t = 1000;
  await h.fire();
  h.nudger.ask();
  assert.equal(h.pending(), false);
  h.t = 1400;
  h.nudger.report(reply({ sampledAt: 1400 }));
  h.t = 2000;
  h.nudger.report(reply({ sampledAt: 2000, stateAt: 222 }));
  assert.equal(h.delay(), 3000); // 4 s after the first one
});

test('an answer that raises a doubt is followed by another request', async () => {
  const h = setup();
  h.onAnswer = () => h.nudger.ask(); // what the timing does when an answer contradicts it
  await answered(h);
  assert.equal(h.answers.length, 1);
  assert.equal(h.delay(), 3000);
});

test('a song that is paused when the answer comes has not answered', async () => {
  const h = setup();
  h.nudger.trackStarted(TRACK);
  h.t = 1000;
  await h.fire();
  h.t = 1400;
  h.nudger.report(reply({ sampledAt: 1400 }));
  h.t = 2000;
  h.nudger.report(reply({ sampledAt: 2000, stateAt: 222, isPlaying: false })); // the driver paused it
  assert.equal(h.nudger.waiting(), false);
  h.t = 30_000;
  h.nudger.report(reply({ sampledAt: 30_000, stateAt: 333 })); // and resumed much later
  assert.deepEqual(h.answers, []);
});

test("this page's own command is not taken for an answer, nor for something done on the player", async () => {
  const h = setup();
  h.nudger.trackStarted(TRACK);
  h.t = 1000;
  await h.fire();
  h.t = 1200;
  h.nudger.expectReport(); // a line was tapped
  assert.equal(h.nudger.waiting(), false);
  h.t = 2000;
  h.nudger.report(reply({ sampledAt: 2000, stateAt: 222 })); // the player confirms one or the other
  assert.deepEqual([h.answers, h.disturbed], [[], []]);
  assert.equal(h.delay(), 6000); // the position is checked once things have settled
});

test('a request that crosses one of this page\'s own commands is not timed', async () => {
  const h = setup();
  h.nudger.trackStarted(TRACK);
  h.t = 1000;
  const modes = h.modes;
  const reading = h.fire();
  h.nudger.expectReport(); // tapped while the request was being prepared
  await reading;
  assert.equal(modes.repeat, 'context');
  assert.deepEqual([h.sent, h.nudger.waiting(), h.delay()], [[], false, 6000]);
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
  // Another answer, 0.5 s late this time: Spotify's position moves, the lyrics don't.
  sync.noteNudge();
  lateBy = 500;
  clock.t = 61_000;
  sync.applyAnswer({ progressMs: truth(clock.t) - lateBy, sampledAt: clock.t }, 500);
  run(62_000, 90_000);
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

test('an answer counts even when it puts the song further back than Spotify had it', () => {
  // A car can announce a song before it has finished loading: Spotify then counts too early.
  let t = 0;
  const sync = new PlaybackSync({ now: () => t });
  for (t = 0; t <= 3000; t += 1000) sync.report({ trackId: 'a', progressMs: 2000 + t, sampledAt: t, isPlaying: true, durationMs: 300_000 });
  t = 5000; // Spotify says 7.0 s, but the player was at 4.4 s, 0.6 s ago
  sync.applyAnswer({ progressMs: 4400, sampledAt: 5000 }, 600);
  assert.equal(sync.position(), 5000);
});

test('an answer that contradicts a known position is followed, and checked with another request', () => {
  let t = 0;
  let unsure = 0;
  const sync = new PlaybackSync({ now: () => t, onUnsure: () => unsure++ });
  sync.report({ trackId: 'a', progressMs: 20_000, sampledAt: 0, isPlaying: true, durationMs: 300_000 });
  t = 5000;
  sync.applyAnswer({ progressMs: 24_000, sampledAt: 5000 }, 1000); // 25.0 s
  assert.equal(unsure, 0); // nothing was known before
  t = 30_000;
  sync.applyAnswer({ progressMs: 49_500, sampledAt: 30_000 }, 600); // 50.1 s: agrees
  assert.equal(unsure, 0);
  t = 55_000;
  sync.applyAnswer({ progressMs: 71_500, sampledAt: 55_000 }, 500); // 72.0 s where 75.0 was expected
  assert.equal(sync.position(), 72_000);
  assert.equal(unsure, 1);
});

test('news of a big move is never taken for a late answer', () => {
  let t = 0;
  let unsure = 0;
  const sync = new PlaybackSync({ now: () => t, onUnsure: () => unsure++ });
  for (t = 0; t <= 3000; t += 1000) sync.report({ trackId: 'a', progressMs: 100_000 + t, sampledAt: t, isPlaying: true, durationMs: 300_000 });
  sync.noteNudge();
  t = 6000;
  // The driver went back half a minute just as the player was asked. How late this news is
  // isn't known, so nothing is added, and the player is asked again.
  sync.applyAnswer({ progressMs: 74_000, sampledAt: 6000 }, 2500);
  assert.equal(sync.position(), 74_000);
  assert.equal(unsure, 1);
});

// ---------- something done on the player itself ----------

test('a small rewind on the car is followed when nobody asked for a report, and the player is asked', () => {
  let t = 0;
  let unsure = 0;
  const sync = new PlaybackSync({ now: () => t, onUnsure: () => unsure++ });
  const play = (from, to, origin) => {
    for (t = from; t <= to; t += 1000) sync.report({ trackId: 'a', progressMs: origin + t, sampledAt: t, isPlaying: true, durationMs: 300_000 });
    t = to;
  };
  play(0, 4000, 60_000);
  sync.noteNudge();
  t = 5000;
  sync.applyAnswer({ progressMs: 64_600, sampledAt: 5000 }, 400);
  play(6000, 20_000, 59_600);
  assert.equal(sync.position(), 80_000);
  play(21_000, 23_000, 54_600); // back 5 s, on the car
  assert.equal(sync.position(), 77_600);
  assert.equal(unsure, 1);
});

test('a report nobody asked for is not taken for a late confirmation, even right after a request', () => {
  let t = 0;
  const sync = new PlaybackSync({ now: () => t });
  const play = (from, to, origin) => {
    for (t = from; t <= to; t += 1000) sync.report({ trackId: 'a', progressMs: origin + t, sampledAt: t, isPlaying: true, durationMs: 300_000 });
    t = to;
  };
  play(0, 4000, 60_000);
  sync.noteNudge();
  sync.noteDisturbance(); // Spotify heard from the player before the request can have reached it
  play(5000, 7000, 56_000); // back 4 s
  assert.equal(sync.position(), 63_000); // followed, instead of being made up for
});

test('resuming on the car asks the player where it is; pausing does not', () => {
  let t = 0;
  let unsure = 0;
  const sync = new PlaybackSync({ now: () => t, onUnsure: () => unsure++ });
  const say = (progressMs, isPlaying) => sync.report({ trackId: 'a', progressMs, sampledAt: t, isPlaying, durationMs: 300_000 });
  say(10_000, true);
  t = 1000;
  say(11_000, false);
  assert.equal(unsure, 0);
  t = 9000;
  say(11_400, true);
  assert.equal(unsure, 1);
});

// ---------- our own play and pause ----------

test('a pause pressed here is kept while Spotify still says playing, then placed where the player stopped', () => {
  let t = 0;
  const sync = new PlaybackSync({ now: () => t });
  const say = (progressMs, isPlaying) => sync.report({ trackId: 'a', progressMs, sampledAt: t, isPlaying, durationMs: 300_000 });
  for (t = 0; t <= 3000; t += 1000) say(30_000 + t, true);
  t = 3500;
  sync.setPlaying(false);
  assert.equal(sync.position(), 33_500);
  t = 4500;
  say(34_500, true); // from before the pause
  assert.equal(sync.playing, false);
  assert.equal(sync.position(), 33_500);
  t = 5500;
  say(34_100, false); // confirmed, with the exact place
  assert.equal(sync.position(), 34_100);
  t = 9000;
  assert.equal(sync.position(), 34_100);
});

test('a pause that never happens is given up after a few seconds', () => {
  let t = 0;
  const sync = new PlaybackSync({ now: () => t });
  const say = (progressMs, isPlaying) => sync.report({ trackId: 'a', progressMs, sampledAt: t, isPlaying, durationMs: 300_000 });
  for (t = 0; t <= 3000; t += 1000) say(30_000 + t, true);
  t = 3500;
  sync.setPlaying(false);
  for (t = 4500; t <= 10_500; t += 1000) say(30_000 + t, true);
  t = 10_500;
  assert.equal(sync.playing, true);
  assert.equal(sync.position(), 40_500);
});

test('a pause Spotify refuses is taken back: the lyrics carry on as if it had not been pressed', () => {
  let t = 0;
  const sync = new PlaybackSync({ now: () => t });
  for (t = 0; t <= 3000; t += 1000) sync.report({ trackId: 'a', progressMs: 30_000 + t, sampledAt: t, isPlaying: true, durationMs: 300_000 });
  t = 3000;
  sync.applyAnswer({ progressMs: 33_000, sampledAt: 3000 }, 800); // 0.8 s is being added
  t = 4000;
  const takeBack = sync.setPlaying(false);
  t = 5200;
  assert.equal(sync.position(), 34_800); // paused at once
  takeBack();
  assert.equal(sync.playing, true);
  assert.equal(sync.position(), 36_000); // where the music is
  t = 6000;
  takeBack(); // harmless a second time
  assert.equal(sync.position(), 36_800);
});

test('taking back a pause does nothing once something else has moved the timeline', () => {
  let t = 0;
  const sync = new PlaybackSync({ now: () => t });
  sync.report({ trackId: 'a', progressMs: 30_000, sampledAt: 0, isPlaying: true, durationMs: 300_000 });
  t = 1000;
  const takeBack = sync.setPlaying(false);
  t = 2000;
  sync.report({ trackId: 'b', progressMs: 500, sampledAt: 2000, isPlaying: true, durationMs: 200_000 });
  takeBack();
  assert.equal(sync.trackId, 'b');
  assert.equal(sync.position(), 500);
});

test('the usual lateness is the middle of the measured ones, once a few are known', () => {
  const storage = (late) => memoryStorage({ 'sync:nudges': JSON.stringify(late.map((lateMs) => ({ track: 'x', sent: true, answered: true, lateMs }))) });
  const usual = (late) => createNudger({ player: {}, storage: storage(late) }).usualLateMs();
  assert.equal(usual([900, 700]), 0);
  assert.equal(usual([900, 700, 3900]), 900);
  assert.equal(usual([900, null, 700, 3900, 800]), 800);
});
