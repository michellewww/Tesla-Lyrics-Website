import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAhead } from '../public/js/ahead.js';

function setup({ queue = { a: { id: 'b' }, b: { id: 'c' } }, get = async () => ({}) } = {}) {
  const h = { t: 0, queue, asked: [], got: [], wanted: {}, get };
  h.ahead = createAhead({
    now: () => h.t,
    player: { upNext: async (id) => (h.asked.push(id), typeof h.queue === 'function' ? h.queue(id) : h.queue[id] ?? null) },
    getLyrics: (track, { wanted }) => (h.got.push(track.id), (h.wanted[track.id] = wanted), h.get(track)),
  });
  h.ahead.trackChanged('a');
  return h;
}

test('the next song is fetched once, after a few seconds, and is ready at the change', async () => {
  const h = setup();
  await h.ahead.tick();
  assert.deepEqual(h.asked, []); // may only be skipped through
  h.t = 6000;
  await h.ahead.tick({ settled: false });
  assert.deepEqual(h.asked, []); // the current song's own lyrics come first
  await h.ahead.tick();
  await h.ahead.tick();
  assert.deepEqual([h.asked, h.got], [['a'], ['b']]);
  assert.equal(h.ahead.trackChanged('b'), true);
  assert.equal(h.ahead.trackChanged('z'), false);
});

test('the queue is looked at again near the end, in case it changed', async () => {
  const h = setup();
  h.t = 6000;
  await h.ahead.tick({ remainingMs: 100_000 });
  h.queue = { a: { id: 'x' } };
  for (let i = 0; i < 3; i++) await h.ahead.tick({ remainingMs: 20_000 });
  assert.deepEqual([h.asked, h.got], [['a', 'a'], ['b', 'x']]);
  assert.equal(h.wanted.b(), false);
  assert.equal(h.wanted.x(), true);
});

test('a lookup under way stays wanted when its song starts, not when another one does', async () => {
  const h = setup({ get: () => new Promise(() => {}) });
  h.t = 6000;
  h.ahead.tick();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(h.ahead.trackChanged('b'), false); // not ready yet
  assert.equal(h.wanted.b(), true);
  h.ahead.trackChanged('q');
  assert.equal(h.wanted.b(), false);
});

test('repeat, podcasts and an empty queue fetch nothing; a failed lookup is repeated near the end', async () => {
  for (const next of [{ id: 'a' }, { id: 'e', isEpisode: true }, null]) {
    const h = setup({ queue: { a: next } });
    h.t = 6000;
    await h.ahead.tick();
    assert.deepEqual(h.got, []);
  }
  const h = setup({ get: async () => { throw new Error('offline'); } });
  h.t = 6000;
  await h.ahead.tick();
  h.get = async () => ({});
  await h.ahead.tick({ remainingMs: 20_000 });
  assert.deepEqual(h.got, ['b', 'b']);
  assert.equal(h.ahead.trackChanged('b'), true);
});

test('after a refusal Spotify is left alone for ten minutes', async () => {
  const h = setup({ queue: () => { throw new Error('429'); } });
  h.t = 6000;
  await h.ahead.tick();
  h.ahead.trackChanged('b');
  h.t = 60_000;
  await h.ahead.tick();
  assert.equal(h.asked.length, 1);
  h.t = 11 * 60_000;
  await h.ahead.tick();
  assert.equal(h.asked.length, 2);
});
