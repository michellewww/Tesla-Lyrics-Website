// Simulates a car's Spotify: the true playback timeline, and what Spotify's servers report
// about it — late, noisy, and counting a new song from when they heard about it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PlaybackSync } from '../public/js/sync.js';

// PROMPT: a player whose song changes normally reach Spotify at once.
const PROMPT = { changeTimes: [0, 0, 0] };
function harness(opts = {}) {
  let t = 0;
  const sync = new PlaybackSync({ now: () => t, ...opts });
  const jumpsBack = [];
  const report = (r) => {
    const before = sync.position(r.sampledAt ?? t);
    sync.report({ sampledAt: t, isPlaying: true, durationMs: 200_000, ...r });
    const after = sync.position(r.sampledAt ?? t);
    if (after < before - 300) jumpsBack.push({ t, before, after });
  };
  return {
    sync,
    report,
    jumpsBack,
    get t() {
      return t;
    },
    set t(v) {
      t = v;
    },
  };
}

// Deterministic "noise" in Spotify's position reports, within ±400 ms.
const noise = (i) => [0, 300, -350, 120, -400, 380, -200, 50, -90, 250][i % 10];

test('noisy reports never pull the lyrics backwards', () => {
  const h = harness();
  for (let i = 0; i < 60; i++) {
    h.t = i * 1000;
    h.report({ trackId: 'a', progressMs: 10_000 + h.t + noise(i) });
  }
  assert.deepEqual(h.jumpsBack, []);
  assert.ok(Math.abs(h.sync.position() - (10_000 + h.t)) < 600);
});

test('a rewind or seek in the car is followed as soon as a second reply agrees', () => {
  const h = harness();
  for (let i = 0; i <= 10; i++) {
    h.t = i * 1000;
    h.report({ trackId: 'a', progressMs: 60_000 + h.t });
  }
  h.t = 11_000;
  h.report({ trackId: 'a', progressMs: 40_000 }); // rewound 30 s: wait for a second opinion
  h.t = 12_000;
  h.report({ trackId: 'a', progressMs: 41_000 });
  assert.equal(h.sync.position(), 41_000);
  h.t = 13_000;
  h.report({ trackId: 'a', progressMs: 120_000 }); // jumped ahead
  h.t = 14_000;
  h.report({ trackId: 'a', progressMs: 121_000 });
  assert.equal(h.sync.position(), 121_000);
});

test('a tapped line is held until Spotify catches up, with no snapping back', () => {
  const h = harness();
  for (let i = 0; i <= 5; i++) {
    h.t = i * 1000;
    h.report({ trackId: 'a', progressMs: 20_000 + h.t });
  }
  h.sync.seek(90_000); // tap at t = 5 s
  // Spotify still reports the old position for 4 s...
  for (let i = 6; i <= 9; i++) {
    h.t = i * 1000;
    h.report({ trackId: 'a', progressMs: 20_000 + h.t });
    assert.equal(Math.round(h.sync.position()), 90_000 + (h.t - 5000));
  }
  // ...then reports the seek.
  h.t = 10_000;
  h.report({ trackId: 'a', progressMs: 95_100 });
  assert.ok(Math.abs(h.sync.position() - 95_000) < 300);
  assert.deepEqual(h.jumpsBack, []);
});

test('a tapped line Spotify never confirms gives way after 20 s', () => {
  const h = harness();
  h.report({ trackId: 'a', progressMs: 0 });
  h.sync.seek(100_000);
  h.t = 21_000;
  h.report({ trackId: 'a', progressMs: 21_000 });
  assert.equal(h.sync.position(), 21_000);
});

test('being behind is caught up once two reports agree', () => {
  const h = harness();
  h.report({ trackId: 'a', progressMs: 50_000 });
  h.t = 1000;
  h.report({ trackId: 'a', progressMs: 52_000 }); // one report 1 s ahead of us: wait
  assert.equal(h.sync.position(), 51_000);
  h.t = 2000;
  h.report({ trackId: 'a', progressMs: 53_000 }); // two agree → catch up
  assert.ok(Math.abs(h.sync.position() - 53_000) < 10);
});

test('pause and resume follow Spotify', () => {
  const h = harness();
  h.report({ trackId: 'a', progressMs: 10_000 });
  h.t = 2000;
  h.report({ trackId: 'a', progressMs: 12_000, isPlaying: false });
  h.t = 9000;
  assert.equal(h.sync.position(), 12_000);
  h.report({ trackId: 'a', progressMs: 12_000, isPlaying: true });
  h.t = 10_000;
  assert.equal(h.sync.position(), 13_000);
});

// Regression: while lyrics load slowly, the network or the browser stalls, and one reply
// from Spotify gets a timestamp that is seconds off. That must not be mistaken for a seek.
function followOn(h) {
  // Song A: 40 s long, really at t + 10 s, so it ends at t = 30 s. Spotify starts 2 s
  // behind and catches up at t = 4 s (so its timeline of A is known to be the truth).
  for (let i = 0; i <= 30; i++) {
    h.t = i * 1000;
    h.report({ trackId: 'a', progressMs: h.t + (i < 4 ? 8000 : 10_000), durationMs: 40_000 });
  }
  for (let i = 31; i <= 35; i++) {
    h.t = i * 1000;
    h.report({ trackId: 'a', progressMs: 40_000, durationMs: 40_000 }); // stuck at the end
  }
  // Spotify hears about song B 5 s late and counts it from then; truth = t − 30 s.
  h.t = 36_000;
  h.report({ trackId: 'b', progressMs: 1000 });
}

test('one badly timed reply during a slow lyrics load does not leave the song lagging', () => {
  const h = harness(PROMPT);
  followOn(h);
  for (let i = 37; i <= 90; i++) {
    h.t = i * 1000;
    // At t = 40 s the reply's timestamp is 2.5 s off (a 5 s stall, midpoint guess).
    const stalled = i === 40;
    h.report({ trackId: 'b', progressMs: h.t - 35_000, sampledAt: stalled ? h.t + 2500 : h.t, uncertaintyMs: stalled ? 2500 : 50 });
    if (i > 45) assert.ok(Math.abs(h.sync.position() - (h.t - 30_000)) < 600, `at ${h.t}: off by ${h.sync.position() - (h.t - 30_000)}`);
  }
});

test('a wrong position from a slow reply is not kept even when it claims to be precise', () => {
  const h = harness(PROMPT);
  followOn(h);
  for (let i = 37; i <= 90; i++) {
    h.t = i * 1000;
    h.report({ trackId: 'b', progressMs: h.t - 35_000, sampledAt: i === 40 ? h.t + 2500 : h.t });
    if (i > 45) assert.ok(Math.abs(h.sync.position() - (h.t - 30_000)) < 600, `at ${h.t}: off by ${h.sync.position() - (h.t - 30_000)}`);
  }
});

test('a new song first seen through a slow reply is re-timed by the next precise one', () => {
  const h = harness();
  h.report({ trackId: 'a', progressMs: 50_000 });
  h.t = 5000;
  // Skip to B: first reply is 3 s off, so its position can't be trusted.
  h.report({ trackId: 'b', progressMs: 2000, sampledAt: h.t - 3000, uncertaintyMs: 3000 });
  h.t = 6000;
  h.report({ trackId: 'b', progressMs: 3000, uncertaintyMs: 50 });
  assert.ok(Math.abs(h.sync.position() - 3000) < 100, String(h.sync.position()));
});

test('when every reply is slow, they are still used rather than ignored forever', () => {
  const h = harness();
  h.report({ trackId: 'a', progressMs: 0, uncertaintyMs: 50 });
  h.sync.clock.baseMs = -0; // start in sync
  for (let i = 1; i <= 20; i++) {
    h.t = i * 1000;
    h.report({ trackId: 'a', progressMs: h.t + 2000, uncertaintyMs: 900 }); // Spotify is 2 s ahead of us
  }
  assert.ok(Math.abs(h.sync.position() - (h.t + 2000)) < 300, String(h.sync.position()));
});

// ---- Review findings (network/sync audit of 7072f98) ----

test('a song that repeats after reaching its end is followed', () => {
  const h = harness();
  for (let i = 0; i <= 32; i++) {
    h.t = i * 1000;
    h.report({ trackId: 'a', progressMs: Math.min(h.t, 30_000), durationMs: 30_000 });
  }
  for (let i = 33; i <= 37; i++) {
    h.t = i * 1000;
    h.report({ trackId: 'a', progressMs: h.t - 32_000, durationMs: 30_000 }); // restarted at t = 32 s
  }
  assert.ok(Math.abs(h.sync.position() - 5000) < 300, String(h.sync.position()));
});

test('a seek Spotify confirms late is recognised, and the lyrics stay where the tap put them', () => {
  const h = harness();
  for (let i = 0; i <= 5; i++) {
    h.t = i * 1000;
    h.report({ trackId: 'a', progressMs: 20_000 + h.t });
  }
  h.sync.seek(90_000); // tap at t = 5 s; the car seeks at once but its report takes 3 s
  for (let i = 6; i <= 8; i++) {
    h.t = i * 1000;
    h.report({ trackId: 'a', progressMs: 20_000 + h.t });
  }
  h.t = 9000;
  h.report({ trackId: 'a', progressMs: 91_000 }); // Spotify counts from when it heard (t = 8 s)
  // The song is really at 90 s + 4 s since the tap, less the moment the command took.
  assert.ok(Math.abs(h.sync.position() - 93_600) < 300, String(h.sync.position()));
  assert.equal(h.sync.pendingSeek, null);
  // Spotify's position stays 3 s behind for the rest of the song: the lyrics don't drop back.
  for (let i = 10; i <= 40; i++) {
    h.t = i * 1000;
    h.report({ trackId: 'a', progressMs: 82_000 + h.t });
  }
  assert.ok(Math.abs(h.sync.position() - (84_600 + h.t)) < 300, String(h.sync.position()));
});

test('a seek on the car during a pending web seek is followed', () => {
  const h = harness();
  h.report({ trackId: 'a', progressMs: 20_000 });
  h.sync.seek(90_000);
  h.t = 2000;
  h.report({ trackId: 'a', progressMs: 30_000 }); // driver seeks to 30 s
  h.t = 3000;
  h.report({ trackId: 'a', progressMs: 31_000 });
  assert.ok(Math.abs(h.sync.position() - 31_000) < 300, String(h.sync.position()));
});

test('seek confirmation that arrives paused stops the clock', () => {
  const h = harness();
  h.report({ trackId: 'a', progressMs: 20_000 });
  h.sync.seek(90_000);
  h.t = 1000;
  h.report({ trackId: 'a', progressMs: 90_000, isPlaying: false });
  h.t = 5000;
  assert.ok(Math.abs(h.sync.position() - 90_000) < 300, String(h.sync.position()));
});

test('an older failed seek does not cancel a newer one', () => {
  const h = harness();
  h.report({ trackId: 'a', progressMs: 20_000 });
  const first = h.sync.seek(50_000);
  h.sync.seek(90_000);
  h.sync.cancelSeek(first);
  assert.equal(h.sync.pendingSeek.target, 90_000);
});

// A skip on the car's own controls: Spotify hears about it late and counts the new song
// from then, and nothing shows when it really happened. The delay measured at song ends
// is reused for it.
test('a skip sent from this page is not shifted: Spotify hears of it at once', () => {
  const h = harness(PROMPT);
  followOn(h);
  h.t = 50_000;
  h.sync.expectChange();
  h.t = 51_000;
  h.report({ trackId: 'c', progressMs: 800 });
  assert.equal(h.sync.position(), 800);
});

test('a player that reports on time gets no shift after a skip', () => {
  const h = harness();
  for (let i = 0; i <= 30; i++) {
    h.t = i * 1000;
    h.report({ trackId: 'a', progressMs: h.t, durationMs: 30_000 });
  }
  h.t = 31_000;
  h.report({ trackId: 'b', progressMs: 1000 }); // on time
  h.t = 40_000;
  h.report({ trackId: 'c', progressMs: 500 });
  assert.equal(h.sync.position(), 500);
});

test('delays remembered from an earlier visit are used and new ones handed back', () => {
  let t = 0;
  let saved = null;
  const sync = new PlaybackSync({ now: () => t, lateStarts: [3000, 3200, 'x', -5], onLateStart: (l) => (saved = l) });
  const rep = (r) => sync.report({ sampledAt: t, isPlaying: true, durationMs: 200_000, ...r });
  rep({ trackId: 'a', progressMs: 50_000 }); // the first song seen is never shifted
  assert.equal(sync.position(), 50_000);
  t = 9000;
  rep({ trackId: 'b', progressMs: 400 });
  assert.equal(sync.position(), 3500);
  // A song picked up part-way was not a plain skip.
  t = 12_000;
  rep({ trackId: 'c', progressMs: 90_000 });
  assert.equal(sync.position(), 90_000);
  assert.equal(saved, null);
});


// ---------- the buffer model: follow what a group of reports agrees on ----------

test('one reply with a timestamp seconds off never moves the lyrics', () => {
  const h = harness();
  for (let i = 0; i <= 20; i++) {
    h.t = i * 1000;
    const off = i === 8 ? 3000 : i === 14 ? -2500 : 0;
    h.report({ trackId: 'a', progressMs: 10_000 + h.t + off });
    assert.ok(Math.abs(h.sync.position() - (10_000 + h.t)) < 200, `at ${h.t}: ${h.sync.position()}`);
  }
});

test('lyrics that are ahead come back as soon as two reports agree on it', () => {
  const h = harness();
  h.report({ trackId: 'a', progressMs: 50_000 });
  h.t = 1000;
  h.report({ trackId: 'a', progressMs: 49_500 }); // one report says we are 1.5 s ahead: wait
  assert.equal(h.sync.position(), 51_000);
  h.t = 2000;
  h.report({ trackId: 'a', progressMs: 50_500 }); // a second agrees → move back
  assert.equal(h.sync.position(), 50_500);
  assert.equal(h.sync.usualLateStart, 0); // a step back is not a reporting delay
});

test('a small steady difference is followed through the middle of the buffer', () => {
  const h = harness();
  for (let i = 0; i <= 3; i++) {
    h.t = i * 1000;
    h.report({ trackId: 'a', progressMs: 20_000 + h.t });
  }
  for (let i = 4; i <= 10; i++) {
    h.t = i * 1000;
    h.report({ trackId: 'a', progressMs: 20_000 + h.t - 500 + noise(i) / 4 }); // now 0.5 s behind us
  }
  assert.ok(Math.abs(h.sync.position() - (20_000 + h.t - 500)) < 200, String(h.sync.position()));
});

test('a song heard about 5 s late on a normally prompt player is counted from when the last one ended', () => {
  const h = harness(PROMPT);
  followOn(h); // B really started at t = 30 s; Spotify heard 5 s late
  for (let i = 37; i <= 60; i++) {
    h.t = i * 1000;
    h.report({ trackId: 'b', progressMs: h.t - 35_000 + noise(i) });
    const truth = h.t - 30_000;
    assert.ok(Math.abs(h.sync.position() - truth) < 600, `at ${h.t}: ${h.sync.position()} vs ${truth}`);
  }
  // Later Spotify catches up with the truth: no jump.
  for (let i = 61; i <= 70; i++) {
    h.t = i * 1000;
    h.report({ trackId: 'b', progressMs: h.t - 30_000 });
  }
  assert.ok(Math.abs(h.sync.position() - (h.t - 30_000)) < 300);
  assert.deepEqual(h.jumpsBack.filter((j) => j.t > 36_000), []);
});

// The bug this model replaces: each song's start was timed from where the *lyrics* had the
// previous song ending, so a pause between songs (buffering) pushed the lyrics ahead, and
// the error grew song after song.
test('gaps between songs never build up: the lyrics are back on the truth once Spotify catches up', () => {
  const h = harness();
  const LEN = 20_000; // every song is 20 s long
  const GAP = 1500; // the car takes 1.5 s to start each next song
  const HEARD = 3000; // Spotify hears of a new song 3 s late...
  const CATCH_UP = 8000; // ...and catches up 8 s into it
  let start = 0; // when the current song really started
  let worstAhead = 0;
  for (let song = 0; song < 8; song++) {
    const id = `s${song}`;
    for (let t = start; t < start + LEN + GAP; t += 1000) {
      h.t = t;
      const real = t - start;
      if (real < HEARD && song > 0) {
        // Spotify still shows the previous song, stuck at its end.
        h.report({ trackId: `s${song - 1}`, progressMs: LEN, durationMs: LEN });
      } else {
        const lateBy = real < CATCH_UP && song > 0 ? HEARD : 0;
        h.report({ trackId: id, progressMs: Math.min(LEN, real - lateBy), durationMs: LEN });
        if (real < LEN) worstAhead = Math.max(worstAhead, h.sync.position() - real);
        // Two replies after Spotify catches up, the lyrics are on the truth.
        if (real >= CATCH_UP + 2000 && real < LEN) assert.ok(Math.abs(h.sync.position() - real) < 300, `song ${song} at ${real}: ${h.sync.position()}`);
      }
    }
    start += LEN + GAP;
  }
  // Never further ahead than one gap, however many songs have played.
  assert.ok(worstAhead <= GAP + 300, `ahead by ${worstAhead}`);
});

test('a car skip is timed with the usual delay, and corrected when Spotify catches up', () => {
  const h = harness({ ...PROMPT, lateStarts: [5000] }); // Spotify was seen catching up by 5 s before
  followOn(h);
  for (let i = 37; i <= 50; i++) {
    h.t = i * 1000;
    h.report({ trackId: 'b', progressMs: h.t - 35_000 });
  }
  // Skip to C at t = 50 s. This time Spotify hears after only 3 s (t = 53 s).
  for (let i = 51; i <= 53; i++) {
    h.t = i * 1000;
    h.report({ trackId: 'b', progressMs: h.t - 35_000 });
  }
  h.t = 54_000;
  h.report({ trackId: 'c', progressMs: 1000 });
  assert.equal(h.sync.position(), 6000); // usual 5 s added: 2 s ahead of the truth (4 s)
  for (let i = 55; i <= 58; i++) {
    h.t = i * 1000;
    h.report({ trackId: 'c', progressMs: h.t - 53_000 });
  }
  // Spotify catches up (its timeline is now the truth): the lyrics come back to it.
  for (let i = 59; i <= 62; i++) {
    h.t = i * 1000;
    h.report({ trackId: 'c', progressMs: h.t - 50_000 });
  }
  assert.ok(Math.abs(h.sync.position() - (h.t - 50_000)) < 100, String(h.sync.position()));
});

test('Spotify catching up early in a song teaches the delay for the next song change', () => {
  const h = harness();
  h.report({ trackId: 'a', progressMs: 50_000 });
  // Skip at 10 s, heard at 13 s: the lyrics are 3 s late until Spotify catches up at 20 s.
  for (let i = 14; i <= 19; i++) {
    h.t = i * 1000;
    h.report({ trackId: 'b', progressMs: h.t - 13_000 });
  }
  for (let i = 20; i <= 25; i++) {
    h.t = i * 1000;
    h.report({ trackId: 'b', progressMs: h.t - 10_000 });
  }
  assert.ok(Math.abs(h.sync.position() - 15_000) < 300);
  assert.equal(h.sync.usualLateStart, 3000);
  h.t = 44_000; // skip at 40 s, heard at 43 s
  h.report({ trackId: 'c', progressMs: 1000 });
  assert.equal(h.sync.position(), 4000);
});

test('without anything measured, a new song simply follows what Spotify reports', () => {
  const h = harness();
  h.report({ trackId: 'a', progressMs: 50_000 });
  h.t = 5000;
  h.report({ trackId: 'b', progressMs: 1000 });
  assert.equal(h.sync.position(), 1000);
});

test('pausing in the car drops the late-start offset', () => {
  const h = harness(PROMPT);
  followOn(h);
  h.t = 37_000;
  h.report({ trackId: 'b', progressMs: 2000 });
  assert.ok(Math.abs(h.sync.position() - 7000) < 100);
  h.t = 38_000;
  h.report({ trackId: 'b', progressMs: 7600, isPlaying: false });
  assert.equal(h.sync.position(), 7600);
  h.t = 45_000;
  assert.equal(h.sync.position(), 7600);
});

test('a failed tapped seek puts the lyrics back on Spotify\'s timeline', () => {
  const h = harness();
  h.report({ trackId: 'a', progressMs: 50_000 });
  h.t = 1000;
  const seek = h.sync.seek(120_000);
  assert.equal(h.sync.position(), 120_000);
  h.sync.cancelSeek(seek);
  assert.equal(h.sync.position(), 51_000);
});

// ---------- song changes, judged against what is usual for the player ----------

// Plays `songs` (each 20 s) one after another. `heardLate[i]` is how long after song i
// really started Spotify hears of it; Spotify never catches up within a song.
function playThrough(h, heardLate, each) {
  const LEN = 20_000;
  let start = 0;
  heardLate.forEach((late, song) => {
    for (let t = start; t < start + LEN; t += 1000) {
      h.t = t;
      const real = t - start;
      if (real < late) {
        // Spotify still shows the previous song, stuck at its end (nothing yet for the first).
        if (song > 0) h.report({ trackId: `s${song - 1}`, progressMs: LEN, durationMs: LEN });
      } else {
        h.report({ trackId: `s${song}`, progressMs: real - late, durationMs: LEN });
        each?.(song, real, h.sync.position());
      }
    }
    start += LEN;
  });
}

test('an occasional song change heard 5 s late is made up for, with no catching up needed', () => {
  const h = harness();
  // The player normally takes 1 s to get a new song to Spotify; song 5 takes 6 s.
  const late = [0, 1000, 1000, 1000, 1000, 6000, 1000, 1000];
  playThrough(h, late, (song, real, shown) => {
    if (song === 0 || real < late[song] + 1000) return;
    // Every song ends up the same, ordinary second behind — including the late one.
    assert.ok(Math.abs(shown - (real - 1000)) < 300, `song ${song} at ${real}: ${shown}`);
  });
});

test('ordinary song changes are taken as reported, so the lyrics never creep ahead', () => {
  const h = harness();
  const late = [0, 1200, 800, 1500, 900, 1300, 1100, 1400, 1000, 1200];
  playThrough(h, late, (song, real, shown) => {
    assert.ok(shown <= real + 50, `song ${song} at ${real}: ${shown} is ahead`);
    assert.ok(shown >= real - 1600, `song ${song} at ${real}: ${shown}`);
  });
});

test('a player that is always slow to report is not treated as late every time', () => {
  const h = harness();
  const shifts = [];
  playThrough(h, [0, 3000, 3000, 3000, 3000, 3000, 3000], (song, real, shown) => {
    if (real === 10_000) shifts.push(shown - (real - 3000));
  });
  // The first changes look late against the assumed 1.5 s; once 3 s is known to be this
  // player's usual, songs are taken as reported.
  assert.deepEqual(shifts.slice(-3), [0, 0, 0]);
});

test('song-change times are remembered between visits', () => {
  let saved = null;
  const h = harness({ changeTimes: [1000, 1000, 'x', 1000], onChangeTime: (l) => (saved = l) });
  assert.equal(h.sync.usualChangeTime, 1000);
  playThrough(h, [0, 1000]);
  assert.deepEqual(saved, [1000, 1000, 1000, 1000]);
});

// ---------- a measured, steady lateness of the player's reports ----------

test('the measured player delay is added to timelines the player reported', () => {
  const h = harness({ playerDelay: 1500 });
  h.report({ trackId: 'a', progressMs: 50_000 }); // first seen: reported by the player
  assert.equal(h.sync.position(), 51_500);
  h.t = 5000;
  h.report({ trackId: 'b', progressMs: 1000 }); // a skip on the player
  assert.equal(h.sync.position(), 2500);
  // Paused: the reported position is exact.
  h.t = 6000;
  h.report({ trackId: 'b', progressMs: 3600, isPlaying: false });
  assert.equal(h.sync.position(), 3600);
  // Resumed on the player: its report is late again.
  h.t = 9000;
  h.report({ trackId: 'b', progressMs: 3700 });
  assert.equal(h.sync.position(), 5200);
});

test('nothing is added after this page set the position itself', () => {
  const h = harness({ playerDelay: 1500 });
  h.report({ trackId: 'a', progressMs: 50_000 });
  h.t = 1000;
  h.sync.seek(120_000); // tapped line
  h.t = 2000;
  h.report({ trackId: 'a', progressMs: 121_000 }); // Spotify confirms the seek
  assert.equal(h.sync.position(), 121_000);
  h.t = 6000;
  h.report({ trackId: 'a', progressMs: 125_000 });
  assert.equal(h.sync.position(), 125_000);
  // A skip sent from this page: Spotify started the song itself.
  h.sync.expectChange();
  h.t = 7000;
  h.report({ trackId: 'b', progressMs: 500 });
  assert.equal(h.sync.position(), 500);
  // The next song starts on the player by itself: late again.
  h.t = 30_000;
  h.report({ trackId: 'c', progressMs: 200, durationMs: 200_000 });
  assert.ok(Math.abs(h.sync.position() - 1700) < 50, String(h.sync.position()));
});

test('song changes are judged the same with a player delay in place', () => {
  const h = harness({ playerDelay: 1500 });
  const late = [1500, 1500, 1500, 1500, 1500, 6000, 1500];
  // Every report is 1.5 s late; song 5 is 6 s late. Lyrics should be on the truth throughout.
  playThrough(h, late, (song, real, shown) => {
    if (real < late[song] + 1000) return;
    assert.ok(Math.abs(shown - real) < 400, `song ${song} at ${real}: ${shown}`);
  });
});

test('setting a new player delay applies at once and restarts the song-change history', () => {
  let saved = 'untouched';
  const h = harness({ changeTimes: [1000, 1000, 1000], onChangeTime: (l) => (saved = l) });
  h.report({ trackId: 'a', progressMs: 50_000 });
  h.sync.setPlayerDelay(2000);
  assert.equal(h.sync.position(), 52_000);
  assert.deepEqual(saved, []);
  assert.equal(h.sync.spotifyPosition(), 50_000);
});
