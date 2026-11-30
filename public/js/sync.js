// Keeps the lyrics in step with what Spotify reports, judged on groups of reports.
//
// Spotify's servers only know what a car's Spotify tells them, and Tesla's reports arrive
// late and a little noisy. Each reply from Spotify is one sample of "where the song is".
// This layer keeps a short buffer of the latest samples and follows what they agree on:
//
//   - Spotify's timeline is the middle (median) of the buffered samples. One reply with a
//     bad timestamp never moves the lyrics, and small noise averages out.
//   - When the two newest samples agree with each other but not with the timeline — a
//     seek, a rewind, or Spotify catching up — the timeline steps there, forwards or
//     backwards, and the older samples are dropped. So the lyrics correct themselves in
//     either direction within about two replies.
//   - Spotify counts a new song from the moment it *hears* about it, which from a car is a
//     few seconds after it really started. Later the car reports again and Spotify's
//     timeline steps forward to the truth. The size of that step is the car's reporting
//     delay, measured from Spotify's own numbers. The usual delay is added at the start of
//     the next songs, and dropped the moment Spotify catches up (its timeline is then the
//     truth, whether we had added too much or too little).
//   - Nothing is carried from this layer's own guesses into the next song: delays are only
//     measured between Spotify's timelines, so an error cannot build up song after song.
//   - Replies that took seconds to arrive say what is playing but not precisely where, so
//     they are not buffered (unless every reply is like that).
//   - A tapped line is held until Spotify's timeline moves there.
import { PlaybackClock } from './clock.js';

const BUFFER = 5; // samples kept (about 5 s at one poll a second)
const AGREE_MS = 600; // two samples this close describe the same timeline
const STEP_MS = 700; // the newest pair differs from the timeline by more than this → step
const DEADBAND_MS = 150; // smaller differences than this are not worth moving for
const JUMP_MS = 1500; // slack around a tapped seek, and around a song's end
const IMPRECISE_MS = 600; // a reply whose timing is less certain than this can't place the position
const IMPRECISE_RUN = 5; // ...unless this many in a row are like that
const MAX_DELAY_MS = 10_000; // a forward step up to this size is Spotify catching up
const LEARN_WINDOW_MS = 30_000; // ...and teaches the delay if it comes this early in a song
const SEEK_HOLD_MS = 20_000; // how long a tapped line waits for Spotify to confirm it
const DELAYS_KEPT = 5; // measured delays the usual one is taken from
const MIN_USUAL_MS = 300; // a usual delay smaller than this is treated as none
const OWN_MS = 15_000; // a change this soon after our own command is ours

export class PlaybackSync {
  /**
   * `lateStarts`: reporting delays measured on earlier visits (see `onLateStart`), so the
   * first song change of a drive is already timed right. `onLateStart(list)` is called
   * when one is measured.
   */
  constructor({ now = () => performance.now(), lateStarts = [], onLateStart = null } = {}) {
    this.now = now;
    this.clock = new PlaybackClock({ now }); // what the lyrics follow: Spotify's timeline + offset
    this.trackId = null;
    this.sp = { ms: 0, at: now(), playing: false }; // Spotify's timeline, as agreed by the buffer
    this.offset = 0; // ms the song really is ahead of Spotify's timeline (late start)
    this.buffer = []; // recent samples of Spotify's timeline, as origins (position − time)
    this.fresh = false; // Spotify's timeline has caught up with the player on this song
    this.start = null; // how the current song's start was seen
    this.impreciseRun = 0;
    this.pendingSeek = null;
    this.ownChangeAt = null; // when this page last asked for another song
    this.touchedAt = null; // when this page last sent any command (seek, play, pause, skip)
    this.lateStarts = lateStarts.filter((v) => Number.isFinite(v) && v >= 0 && v < MAX_DELAY_MS).slice(-DELAYS_KEPT);
    this.onLateStart = onLateStart;
  }

  position(at) {
    return this.clock.position(at);
  }

  remaining() {
    return this.clock.remaining();
  }

  get playing() {
    return this.clock.playing;
  }

  /** How late Spotify usually hears about a new song from this player (0 if not late). */
  get usualLateStart() {
    if (!this.lateStarts.length) return 0;
    const usual = median(this.lateStarts);
    return usual >= MIN_USUAL_MS ? usual : 0;
  }

  /** This page is about to change the song itself: Spotify hears of that at once. */
  expectChange() {
    this.ownChangeAt = this.touchedAt = this.now();
  }

  /** The user tapped a line: show it now and hold it until Spotify confirms. */
  seek(ms) {
    const at = this.now();
    this.touchedAt = at;
    // Where Spotify's (not yet updated) timeline will keep pointing until the seek lands.
    const from = this.#spotifyAt(at);
    const wasPlaying = this.clock.playing;
    this.clock.seek(ms);
    this.pendingSeek = { target: Math.max(0, ms), at, from, wasPlaying, other: null };
    return this.pendingSeek;
  }

  /** The seek command failed: trust Spotify again (unless a newer seek replaced it). */
  cancelSeek(seek) {
    if (seek && this.pendingSeek !== seek) return;
    this.pendingSeek = null;
    this.#apply(); // back onto Spotify's timeline
  }

  /** The user pressed play or pause here: show it at once. */
  setPlaying(playing) {
    const at = this.now();
    this.touchedAt = at;
    this.sp = { ms: this.#spotifyAt(at), at, playing };
    this.buffer = [];
    this.clock.setPlaying(playing);
  }

  /** Spotify has nothing playing. */
  stop() {
    if (this.clock.playing) this.setPlaying(false);
  }

  /**
   * Apply one report from Spotify. `uncertaintyMs` is how far off `sampledAt` may be
   * (half the request's round trip): a reply that took seconds can't place the position.
   */
  report({ trackId, progressMs, sampledAt: at, isPlaying, durationMs, uncertaintyMs = 0 }) {
    let precise = uncertaintyMs <= IMPRECISE_MS;
    if (trackId !== this.trackId) {
      this.#startTrack(trackId, progressMs, at, isPlaying, durationMs, precise);
      return;
    }
    this.clock.durationMs = durationMs > 0 ? durationMs : Infinity;

    // On a connection where every reply is slow, slow replies are all there is: use them.
    this.impreciseRun = precise ? 0 : this.impreciseRun + 1;
    if (this.impreciseRun >= IMPRECISE_RUN) precise = true;

    if (this.pendingSeek) {
      this.#reportDuringSeek(progressMs, at, isPlaying, precise, uncertaintyMs);
      return;
    }

    // Paused or resumed. Spotify's position at such a change comes straight from the
    // player, so a late-start offset no longer applies. A paused position is exact
    // however slow the reply was.
    if (isPlaying !== this.clock.playing) {
      this.offset = 0;
      this.fresh = false;
      this.buffer = [];
      if (!isPlaying || precise) this.#follow(progressMs, at, isPlaying);
      else this.#follow(this.#spotifyAt(at), at, true); // resumed, place unknown: carry on from here
      return;
    }

    // A slow reply says what is playing, but not precisely where: don't buffer it.
    if (!precise) return;

    // The song was first seen through a slow reply: time it properly now.
    if (this.start && !this.start.precise) {
      this.start.precise = true;
      this.offset = this.#startOffset(progressMs, at, isPlaying, true);
      this.buffer = [originOf(progressMs, at, isPlaying)];
      this.#follow(progressMs, at, isPlaying);
      return;
    }

    // The lyrics reached the song's end and Spotify is still near it: waiting for what's next.
    const duration = this.clock.durationMs;
    if (this.#spotifyAt(at) + this.offset >= duration && progressMs >= duration - JUMP_MS) return;

    this.buffer.push(originOf(progressMs, at, isPlaying));
    if (this.buffer.length > BUFFER) this.buffer.shift();
    const n = this.buffer.length;
    const current = originOf(this.sp.ms, this.sp.at, this.sp.playing);

    // The two newest samples agree with each other but not with the timeline: it moved
    // (a seek, a rewind, a repeat, or Spotify catching up). Step there and start afresh.
    if (n >= 2 && Math.abs(this.buffer[n - 1] - this.buffer[n - 2]) <= AGREE_MS) {
      const pair = (this.buffer[n - 1] + this.buffer[n - 2]) / 2;
      if (Math.abs(pair - current) > STEP_MS) {
        this.buffer = this.buffer.slice(-2);
        this.#step(pair - current, pair, at);
        return;
      }
    }

    // Otherwise follow the middle of the buffer, as long as other samples back it up.
    // Two samples that disagree have no middle worth following: wait for a third.
    if (n < 2) return;
    const sorted = [...this.buffer].sort((x, y) => x - y);
    const low = sorted[(n - 1) >> 1];
    const high = sorted[n >> 1];
    if (high - low > AGREE_MS) return;
    const middle = (low + high) / 2;
    if (Math.abs(middle - current) > DEADBAND_MS) this.#moveTo(middle, at);
  }

  /**
   * A tapped line. The car applies the seek some time after the tap, so accept any
   * position the target could have reached since then. Until that shows up, keep the
   * tapped line while Spotify still reports the old timeline.
   */
  #reportDuringSeek(progressMs, at, isPlaying, precise, uncertaintyMs) {
    const ps = this.pendingSeek;
    const elapsed = at - ps.at;
    const slack = JUMP_MS + uncertaintyMs;
    const wanted = ps.target + (isPlaying ? elapsed : 0);
    // Spotify's timeline is where the player is now: settle on it.
    const settle = () => {
      this.pendingSeek = null;
      this.offset = 0;
      this.fresh = true;
      if (!isPlaying || precise) {
        this.buffer = precise ? [originOf(progressMs, at, isPlaying)] : [];
        this.#follow(progressMs, at, isPlaying);
      } else {
        // An imprecise reply can't place the position: keep the tapped line running.
        this.buffer = [];
        if (isPlaying !== this.clock.playing) this.clock.setPlaying(isPlaying);
        this.sp = { ms: this.clock.baseMs, at: this.clock.baseAt, playing: this.clock.playing };
      }
    };
    const followPlayState = () => {
      if (isPlaying !== this.clock.playing) this.clock.setPlaying(isPlaying);
    };

    if (progressMs >= ps.target - slack && progressMs <= wanted + slack) return settle(); // the seek landed (maybe late)
    if (this.now() - ps.at < SEEK_HOLD_MS) {
      const stale = Math.abs(progressMs - (ps.from + (ps.wasPlaying ? elapsed : 0))) < slack;
      if (stale || !precise) return followPlayState();
      // Neither the old timeline nor our seek: something else happened (a seek on the
      // car's own controls). Follow it once two replies agree.
      const origin = originOf(progressMs, at, isPlaying);
      const seen = ps.other;
      ps.other = origin;
      if (seen === null || Math.abs(seen - origin) > AGREE_MS) return followPlayState();
    }
    return settle();
  }

  #startTrack(trackId, progressMs, at, isPlaying, durationMs, precise) {
    // When Spotify's timeline of the previous song reaches its end. If that timeline had
    // caught up with the player, this is when the song really ended and the new one began.
    const prevDuration = this.clock.durationMs;
    const endedAt = this.trackId !== null && this.sp.playing && Number.isFinite(prevDuration) ? this.sp.at + (prevDuration - this.sp.ms) : null;
    const own = this.ownChangeAt !== null && this.now() - this.ownChangeAt < OWN_MS;
    this.ownChangeAt = null;
    this.start = {
      at,
      precise,
      // Changed on the player itself (not from this page, and not the first song we see).
      byPlayer: this.trackId !== null && !own,
      endedAt: this.fresh ? endedAt : null,
    };
    this.trackId = trackId;
    this.pendingSeek = null;
    this.impreciseRun = 0;
    this.fresh = own; // our own command reaches Spotify's servers first
    this.buffer = precise ? [originOf(progressMs, at, isPlaying)] : [];
    this.clock.trackId = trackId;
    this.clock.durationMs = durationMs > 0 ? durationMs : Infinity;
    this.offset = this.#startOffset(progressMs, at, isPlaying, precise);
    this.#follow(progressMs, at, isPlaying);
  }

  /**
   * How much later than it really started Spotify counts this song from (0 if n/a).
   * Measured when the song followed the previous one's end on a caught-up timeline;
   * otherwise the usual delay measured before.
   */
  #startOffset(progressMs, at, isPlaying, precise) {
    const { byPlayer, endedAt } = this.start;
    // Only a song the player itself just started: one picked up part-way was not.
    if (!byPlayer || !isPlaying || progressMs >= MAX_DELAY_MS) return 0;
    if (endedAt !== null) {
      const sinceEnd = at - endedAt;
      const late = sinceEnd - progressMs;
      if (sinceEnd >= 0 && sinceEnd < MAX_DELAY_MS + 5000 && late > -JUMP_MS && late < MAX_DELAY_MS) {
        const measured = Math.max(0, late);
        if (precise) this.#learn(measured);
        return measured;
      }
    }
    return this.usualLateStart;
  }

  /** Spotify's timeline stepped by `delta` ms to `origin`, as two samples agree. */
  #step(delta, origin, at) {
    const caughtUp = delta > 0 && delta < MAX_DELAY_MS && this.sp.playing;
    if (caughtUp) {
      // The player reported again and Spotify's timeline is now where the song really is.
      // Early in a song the player started, the size of the step is its reporting delay.
      const s = this.start;
      const touched = this.touchedAt !== null && this.now() - this.touchedAt < OWN_MS;
      if (s?.byPlayer && at - s.at < LEARN_WINDOW_MS && !touched) this.#learn(delta);
      this.fresh = true;
    } else {
      this.fresh = false; // a seek on the player: heard about late, like a new song
    }
    this.offset = 0;
    this.#moveTo(origin, at);
  }

  #learn(delayMs) {
    this.lateStarts.push(Math.round(delayMs));
    if (this.lateStarts.length > DELAYS_KEPT) this.lateStarts.shift();
    this.onLateStart?.([...this.lateStarts]);
  }

  /** Spotify's timeline at `at`, not capped at the song's length. */
  #spotifyAt(at) {
    return this.sp.ms + (this.sp.playing ? at - this.sp.at : 0);
  }

  /** Take one report as Spotify's timeline. */
  #follow(progressMs, at, playing) {
    this.sp = { ms: progressMs, at, playing };
    this.#apply();
  }

  /** Move Spotify's timeline to `origin` (anchored at `at`), keeping its play state. */
  #moveTo(origin, at) {
    this.sp = { ms: this.sp.playing ? origin + at : origin, at, playing: this.sp.playing };
    this.#apply();
  }

  /** The lyrics follow Spotify's timeline plus the late-start offset. */
  #apply() {
    this.clock.baseMs = Math.max(0, this.sp.ms + this.offset);
    this.clock.baseAt = this.sp.at;
    this.clock.playing = this.sp.playing;
  }
}

/** A sample as a timeline: where position 0 falls on the local clock (the position itself when paused). */
function originOf(progressMs, at, playing) {
  return playing ? progressMs - at : progressMs;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
