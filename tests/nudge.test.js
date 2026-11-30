import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNudger } from '../public/js/nudge.js';
import { PlaybackSync } from '../public/js/sync.js';
import { createSpotify } from '../public/js/spotify.js';
import { fakeFetch, jsonResponse, memoryStorage } from './helpers.js';

const TRACK = { id: 't1', name: 'Song' };

function setup({ modes = { trackId: 't1', isPlaying: true, repeat: 'context', stateAt: 111, progressMs: 2000, sampledAt: 1000 }, storage = memoryStorage(), fail = null } = {}) {
  let t = 0;
  const sent = [];
  const fresh = [];
  let run = null;
  const player = {
    playbackModes: async () => {
      if (fail) throw fail;
      return modes;
    },
    setRepeat: async (m) => void sent.push(m),
  };
  const nudger = createNudger({
    player,
    storage,
    now: () => t,
    wallClock: () => 1_700_000_000_000,
    schedule: (fn) => ((run = fn), 1),
    cancel: () => (run = null),
    onFresh: () => fresh.push(t),
  });
  return { nudger, sent, fresh, storage, fire: () => run?.(), set t(v) { t = v; }, get t() { return t; } };
}
const reply = (over = {}) => ({ track: { id: 't1' }, isPlaying: true, progressMs: 3000, sampledAt: 2000, stateAt: 111, uncertaintyMs: 50, ...over });

test('after a song starts, the repeat mode is set to what it already is', async () => {
  const h = setup();
  h.nudger.trackStarted(TRACK);
  assert.deepEqual(h.sent, []); // not at once: the change is left to settle
  await h.fire();
  assert.deepEqual(h.sent, ['context']);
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

test('an answer that moves the position is logged as a correction and proves the method', async () => {
  const h = setup();
  h.nudger.trackStarted(TRACK);
  await h.fire(); // Spotify had the song at 2000 at t = 1000
  h.t = 2000;
  h.nudger.report(reply()); // same state, same timeline: no answer yet
  assert.equal(h.nudger.summary().answered, 0);
  h.t = 3000;
  h.nudger.report(reply({ progressMs: 8000, sampledAt: 3000, stateAt: 222 })); // refreshed: 4 s further on
  const s = h.nudger.summary();
  assert.deepEqual([s.sent, s.answered, s.corrected, s.shiftsMs], [1, 1, 1, [4000]]);
  assert.equal(h.nudger.proven(), true);
  assert.deepEqual(h.fresh, [3000]);
  assert.equal(JSON.parse(h.storage.getItem('sync:nudges')).length, 1);
});

test('a refreshed state with no change of position is not trusted until the method is proven', async () => {
  const h = setup();
  h.nudger.trackStarted(TRACK);
  await h.fire();
  h.t = 2000;
  h.nudger.report(reply({ stateAt: 222 })); // refreshed, position where it was
  assert.deepEqual([h.nudger.summary().answered, h.nudger.summary().corrected], [1, 0]);
  assert.deepEqual(h.fresh, []);

  // On a player where a nudge has corrected the position before, it is trusted.
  const saved = memoryStorage({ 'sync:nudges': JSON.stringify([{ at: 1, sent: true, answered: true, shiftMs: 3200 }]) });
  const p = setup({ storage: saved });
  p.nudger.trackStarted(TRACK);
  await p.fire();
  p.t = 2000;
  p.nudger.report(reply({ stateAt: 222 }));
  assert.deepEqual(p.fresh, [2000]);
});

test('no answer within the watch time, slow replies and failures are all recorded sensibly', async () => {
  const h = setup();
  h.nudger.trackStarted(TRACK);
  await h.fire();
  h.t = 4000;
  h.nudger.report(reply({ stateAt: 222, uncertaintyMs: 2000 })); // too slow a reply to judge by
  h.t = 9000;
  h.nudger.report(reply());
  assert.deepEqual([h.nudger.summary().sent, h.nudger.summary().answered], [1, 0]);

  const broken = setup({ fail: new Error('403 Premium required') });
  broken.nudger.trackStarted(TRACK);
  await broken.fire();
  const s = broken.nudger.summary();
  assert.deepEqual([s.sent, s.failed, s.lastError], [0, 1, '403 Premium required']);
});

test('a confirmed fresh report drops whatever the lyrics had added to Spotify\'s position', () => {
  let t = 0;
  const sync = new PlaybackSync({ now: () => t, lateStarts: [4000] });
  sync.report({ trackId: 'a', progressMs: 50_000, sampledAt: 0, isPlaying: true, durationMs: 200_000 });
  t = 5000;
  sync.report({ trackId: 'b', progressMs: 1000, sampledAt: t, isPlaying: true, durationMs: 200_000 });
  assert.equal(sync.position(), 5000); // 4 s added for a skip on the player
  sync.trustSpotify();
  assert.equal(sync.position(), 1000);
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
  await h.fire();
  assert.equal(h.nudger.summary().songs[0].sent, true); // same entry, updated
  assert.equal(h.nudger.summary().songs.length, 1);
});
