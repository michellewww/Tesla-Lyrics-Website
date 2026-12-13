// Demo mode (?demo): a fake Spotify player and lyrics source so the UI can be tried
// and tested without a Spotify account. The songs and lyrics are original placeholders.
import { toResult } from './lyrics.js';

// Build "enhanced LRC" (word timestamps) so the demo shows exact word-by-word sync.
function fmt(ms) {
  const m = Math.floor(ms / 60000);
  const s = ((ms % 60000) / 1000).toFixed(2).padStart(5, '0');
  return `${String(m).padStart(2, '0')}:${s}`;
}

function enhancedLrc(spec) {
  return spec
    .map(([start, text, dur]) => {
      if (!text) return `[${fmt(start)}]`;
      const words = text.split(' ');
      const weights = words.map((w) => w.length + 2);
      const total = weights.reduce((a, b) => a + b, 0);
      let t = start;
      const body = words
        .map((w, i) => {
          const tag = `<${fmt(Math.round(t))}>${w}${i < words.length - 1 ? ' ' : ''}`;
          t += (dur * weights[i]) / total;
          return tag;
        })
        .join('');
      return `[${fmt(start)}]${body}<${fmt(start + dur)}>`;
    })
    .join('\n');
}

const DEMO_TRACKS = [
  {
    id: 'demo-1',
    name: 'Autopilot Afternoon',
    artists: ['The Placeholders'],
    album: 'Demo Drive',
    durationMs: 72_000,
    image: 'assets/demo-1.svg',
    record: {
      syncedLyrics: enhancedLrc([
        [4000, 'Windows down on an empty road', 3200],
        [8000, 'Battery full and the sky turned gold', 3400],
        [12000, 'Humming along to a borrowed tune', 3200],
        [16000, 'Chasing the shade of a late-noon moon', 3600],
        [20500, ''],
        [25000, 'Oh, the miles roll by like a slow parade', 3500],
        [29000, 'Every sign is a song we made', 3200],
        [33000, 'Hands on the wheel and my heart in line', 3500],
        [37000, 'Singing the words one beat behind', 3300],
        [41000, ''],
        [47000, 'Charge it up at the edge of town', 3200],
        [51000, 'Coffee is warm as the sun goes down', 3400],
        [55000, 'Every word on the glowing screen', 3300],
        [59000, 'Lights the way like a mile-marker dream', 4200],
        [64000, 'Lights the way like a mile-marker dream', 4400],
        [69000, ''],
      ]),
    },
  },
  {
    id: 'demo-2',
    name: '城市夜行',
    artists: ['占位乐队'],
    album: '演示专辑',
    durationMs: 40_000,
    image: 'assets/demo-2.svg',
    record: {
      // Chinese, line-synced only (character timing is estimated), with English
      // translation lines sharing each timestamp — the common bilingual LRC layout.
      syncedLyrics: [
        '[00:03.00]夜色铺满了高速公路',
        '[00:03.00]Night spreads across the highway',
        '[00:07.50]车灯像星星一样流动',
        '[00:07.50]Headlights drift like moving stars',
        '[00:12.00]电量还够我们走很远',
        '[00:12.00]There is charge enough to take us far',
        '[00:16.50]把心事都交给晚风',
        '[00:16.50]Hand every worry to the evening wind',
        '[00:21.00]',
        '[00:24.00]唱吧 唱到下一个路口',
        '[00:24.00]Sing, sing until the next crossing',
        '[00:28.50]每一个字都在屏幕上发光',
        '[00:28.50]Every word is glowing on the screen',
        '[00:34.00]',
      ].join('\n'),
    },
  },
  {
    id: 'demo-tw',
    name: '雨後的公路',
    artists: ['佔位樂隊'],
    album: '示範專輯',
    durationMs: 28_000,
    image: 'assets/demo-4.svg',
    record: {
      // Traditional Chinese with word timing — shown converted to Simplified by default.
      syncedLyrics: enhancedLrc([
        [3000, '雨後的公路 閃著光', 3800],
        [8000, '車窗外是 熟悉的街道', 3800],
        [13000, '讓這首歌 陪我回家', 3600],
        [18000, '聽見風在 輕輕說話', 3600],
        [23000, ''],
      ]),
    },
  },
  {
    id: 'demo-3',
    name: 'Supercharger Serenade',
    artists: ['The Placeholders'],
    album: 'Demo Drive',
    durationMs: 30_000,
    image: 'assets/demo-3.svg',
    record: {
      // Only unsynced lyrics are known for this one, to show the plain-lyrics view.
      plainLyrics: [
        'Plug me in and let me rest',
        'Twenty minutes, then I am at my best',
        '',
        'Neon hums a lullaby',
        'Stalls lined up beneath the sky',
      ].join('\n'),
    },
  },
  {
    id: 'demo-4',
    name: 'Regen Braking',
    artists: ['The Placeholders'],
    album: 'Demo Drive',
    durationMs: 20_000,
    image: 'assets/demo-4.svg',
    record: { instrumental: true },
  },
  {
    id: 'demo-5',
    name: 'Unreleased Rough Cut',
    artists: ['The Placeholders'],
    album: 'Demo Drive',
    durationMs: 20_000,
    image: 'assets/demo-1.svg',
    record: null, // no lyrics anywhere, to show the empty state
  },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function meta(t) {
  const { record, ...rest } = t;
  return { ...rest, imageSmall: t.image, imageMedium: t.image };
}

export function createDemo({ now = () => performance.now(), latencyMs = 40, reportLagMs = 0, quiet = false, unreachable = false, listed = false } = {}) {
  // ?demo&unreachable&nudge reproduces what two reports from a real car showed: Spotify
  // hears from the player when a song starts, but cannot send it anything. A command is
  // refused with 404 "Not found.", and Spotify then says nothing is playing until the
  // player announces its next song.
  let lost = false;
  let index = 0;
  let baseMs = 0;
  let baseAt = now();
  let playing = true;

  const pos = () => baseMs + (playing ? now() - baseAt : 0);
  const reset = (ms = 0) => {
    baseMs = ms;
    baseAt = now();
  };

  // reportLagMs (?demo&lag=5) mimics a car's Spotify: Spotify's servers hear about each
  // change that much later, and then count the position from when they heard, so the
  // reported position runs behind too. Until then they keep reporting the old state.
  // A few seconds later the player reports again and Spotify catches up with the truth.
  const snapshot = () => ({ index, baseMs, baseAt, playing });
  let reported = snapshot();
  let version = 0;
  function changed() {
    lost = false; // the player announces the new state
    const snap = snapshot();
    const v = ++version;
    if (!reportLagMs) reported = snap;
    else {
      setTimeout(() => stamp((reported = { ...snap, baseAt: now() })), reportLagMs);
      // ?demo&lag=3&quiet: the "car" never reports again by itself, only when nudged.
      if (!quiet) setTimeout(() => v === version && stamp((reported = snap)), reportLagMs + 6000);
    }
  }
  // Spotify's "state last changed" timestamp, as in the real API.
  const ANSWER_DELAYS = [1.3, 0.1, 0.6]; // of the lag: a slower report, a quick one, a middling one
  let answers = 0;
  let stateAt = Date.now();
  const stamp = () => (stateAt = Date.now());

  function advanceIfEnded() {
    let moved = false;
    while (pos() >= DEMO_TRACKS[index].durationMs) {
      const over = pos() - DEMO_TRACKS[index].durationMs;
      index = (index + 1) % DEMO_TRACKS.length;
      reset(over);
      moved = true;
    }
    if (moved) changed();
  }

  const player = {
    async nowPlaying() {
      await sleep(latencyMs);
      advanceIfEnded();
      if (lost) return { active: false, isPlaying: false, type: null, track: null, progressMs: 0, sampledAt: now() };
      const r = reportLagMs ? reported : snapshot();
      const t = DEMO_TRACKS[r.index];
      const at = Math.min(t.durationMs, r.baseMs + (r.playing ? now() - r.baseAt : 0));
      return {
        active: true,
        isPlaying: r.playing,
        type: 'track',
        track: meta(t),
        progressMs: Math.round(at),
        sampledAt: now(),
        stateAt,
      };
    },
    // For the nudge experiment: a command makes the "car" report where it really is.
    async playbackModes() {
      const r = reportLagMs ? reported : snapshot();
      const t = DEMO_TRACKS[r.index];
      return {
        trackId: t.id,
        isPlaying: r.playing,
        repeat: 'off',
        stateAt,
        progressMs: Math.min(t.durationMs, r.baseMs + (r.playing ? now() - r.baseAt : 0)),
        sampledAt: now(),
      };
    },
    // The "car" reports again, and that report takes its own time to reach Spotify, which
    // then counts the position from when it heard: sometimes later than the report before
    // (Spotify's position falls further back), sometimes sooner (it catches up).
    // ?demo&unreachable&nudge&listed: as above, but Spotify's device list still shows the
    // player as active, so the app's check passes and its request is refused (the fallback).
    // Without &listed the list shows no active player, and the app sends nothing.
    async playerReachable() {
      if (unreachable && !listed) return { ok: false, summary: '1 listed: Automobile - none active' };
      return { ok: true, summary: '1 listed: Automobile*' };
    },
    async setRepeat() {
      if (unreachable) {
        lost = true;
        throw Object.assign(new Error('Not found.'), { status: 404 });
      }
      if (!reportLagMs) return;
      const delay = reportLagMs * ANSWER_DELAYS[answers++ % ANSWER_DELAYS.length];
      const snap = snapshot();
      const v = version;
      setTimeout(() => {
        if (v !== version) return;
        reported = { ...snap, baseAt: snap.baseAt + delay }; // the truth, counted `delay` late
        stamp();
      }, delay);
    },
    async play() {
      if (!playing) {
        reset(pos());
        playing = true;
        changed();
      }
    },
    async pause() {
      reset(pos());
      playing = false;
      changed();
    },
    async next() {
      index = (index + 1) % DEMO_TRACKS.length;
      reset(0);
      changed();
    },
    async previous() {
      if (pos() < 3000) index = (index - 1 + DEMO_TRACKS.length) % DEMO_TRACKS.length;
      reset(0);
      changed();
    },
    async seek(ms) {
      reset(Math.max(0, Math.min(ms, DEMO_TRACKS[index].durationMs - 1)));
      changed();
    },
  };

  const lyrics = {
    async get(track) {
      await sleep(250);
      const t = DEMO_TRACKS.find((d) => d.id === track.id);
      return toResult(t?.record ?? null);
    },
    forget() {},
  };

  return { player, lyrics };
}
