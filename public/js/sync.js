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
//   - Spotify counts a new song from the moment it *hears* about it. A car may never report
//     again during the song, so a song heard about late stays late. When one song follows
//     another, the time from the first one's end to Spotify hearing of the next is measured
//     and compared with what is usual for this player (the middle of the last few such
//     times). An ordinary change is taken as Spotify reports it. One that took clearly
//     longer than usual was heard late: the extra time is added to the lyrics.
//   - Because every ordinary change goes back to exactly what Spotify reports, an error
//     cannot build up song after song.
//   - A skip on the player's own controls has no end to measure from. If Spotify is ever
//     seen catching up (its timeline stepping forward early in a song), the size of that
//     step is remembered and used for such skips; otherwise they follow Spotify as reported.
//   - Everything the player reports reaches Spotify a little late, so Spotify's position
//     runs behind the sound by a steady amount. That amount can be measured (pause from
//     here and compare where the player really stopped with where Spotify thought it
//     was) and is then added whenever the timeline comes from the player's own reports.
//     After a command from this page (seek, skip, play) Spotify set the timeline itself,
//     so nothing is added until the player reports again.
//   - Each report from the player reaches Spotify with its own delay (a fraction of a
//     second to several seconds), and Spotify counts the position from when it heard. So
//     its position is never ahead of the sound, only behind by that report's delay.
//     nudge.js makes the player report on request, and times how long the answer took:
//     that is exactly how late that report is, and it is added to the lyrics
//     (applyAnswer). From then on the song's real position is known, and later reports
//     that put Spotify's position elsewhere only change how much is added.
//   - The same after a command from this page (a tapped line, play, the Sync button): the
//     page knows where the song was put and when, so the player's late confirmation of
//     it does not pull the lyrics back.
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
const CHANGES_KEPT = 7; // song-change times the usual one is taken from
const USUAL_CHANGE_MS = 1500; // assumed until a few song changes have been measured
const LATE_CHANGE_MS = 1500; // a change this much slower than usual was heard about late
const MIN_USUAL_MS = 300; // a usual delay smaller than this is treated as none
const OWN_MS = 15_000; // a change this soon after our own command is ours
const NUDGE_WINDOW_MS = 10_000; // a change this soon after a nudge is the player re-reporting
const MAX_HOLD_MS = 8000; // a re-report can be this much later than the last; more is a real rewind
const ANSWER_TOLERANCE_MS = 700; // how well a timed answer places the song
const COMMAND_MS = 400; // roughly how long a command from this page takes to act on the player

export class PlaybackSync {
  /**
   * `lateStarts`: reporting delays measured on earlier visits (see `onLateStart`), so the
   * first song change of a drive is already timed right. `onLateStart(list)` is called
   * when one is measured.
   */
  constructor({ now = () => performance.now(), lateStarts = [], onLateStart = null, changeTimes = [], onChangeTime = null, playerDelay = 0 } = {}) {
    this.now = now;
    this.clock = new PlaybackClock({ now }); // what the lyrics follow: Spotify's timeline + offset
    this.trackId = null;
    this.sp = { ms: 0, at: now(), playing: false }; // Spotify's timeline, as agreed by the buffer
    this.offset = 0; // ms the song really is ahead of Spotify's timeline (late start)
    this.playerDelay = Math.max(0, Number(playerDelay) || 0); // steady lateness of the player's reports, ms
    this.serverSet = false; // the timeline was set by a command from this page, not a player report
    this.exact = false; // the song's real position is known (a timed answer, or our own command)
    this.buffer = []; // recent samples of Spotify's timeline, as origins (position − time)
    this.fresh = false; // Spotify's timeline has caught up with the player on this song
    this.start = null; // how the current song's start was seen
    this.impreciseRun = 0;
    this.ignored = 0; // replies too slow to place the position (for the debug readout)
    this.steps = []; // this song's steps of Spotify's timeline (for the debug readout)
    this.pendingSeek = null;
    this.nudgedAt = null; // when the player was last asked to report again (nudge.js)
    this.ownChangeAt = null; // when this page last asked for another song
    this.touchedAt = null; // when this page last sent any command (seek, play, pause, skip)
    this.lateStarts = lateStarts.filter((v) => Number.isFinite(v) && v >= 0 && v < MAX_DELAY_MS).slice(-DELAYS_KEPT);
    this.onLateStart = onLateStart;
    // How long song changes took before (end of one song → Spotify hearing of the next).
    this.changeTimes = changeTimes.filter((v) => Number.isFinite(v) && v >= 0 && v < MAX_DELAY_MS).slice(-CHANGES_KEPT);
    this.onChangeTime = onChangeTime;
  }

  /** How long a song change usually takes on this player, ms. */
  get usualChangeTime() {
    // Until three have been measured, an assumed value is counted in with them.
    const known = this.changeTimes.length >= 3 ? this.changeTimes : [USUAL_CHANGE_MS, ...this.changeTimes];
    return median(known);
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

  /** The numbers behind the timing, for the Debug section in settings. */
  debug(at = this.now()) {
    const current = originOf(this.sp.ms, this.sp.at, this.sp.playing);
    return {
      spotifyMs: this.#spotifyAt(at),
      lyricsMs: this.clock.position(at),
      addedMs: this.#added(),
      playerDelayMs: this.playerDelay,
      setBy: this.exact ? 'timed answer' : this.serverSet ? 'this app' : 'player',
      residualsMs: this.buffer.map((o) => Math.round(o - current)),
      steps: this.steps,
      changeMs: this.start?.changeMs ?? null,
      startedByPlayer: Boolean(this.start?.byPlayer),
      holdingSeek: Boolean(this.pendingSeek),
      ignoredReplies: this.ignored,
      usualChangeMs: this.usualChangeTime,
      changeTimes: [...this.changeTimes],
      usualLateStartMs: this.usualLateStart,
      lateStarts: [...this.lateStarts],
    };
  }

  /** Spotify's own position at `at`, with nothing added (for measuring the player's delay). */
  spotifyPosition(at = this.now()) {
    return this.#spotifyAt(at);
  }

  /**
   * Set the measured lateness of the player's reports. Song-change times seen so far
   * were measured against the old value, so they start afresh.
   */
  setPlayerDelay(ms) {
    this.playerDelay = Math.max(0, Number(ms) || 0);
    this.changeTimes = [];
    this.onChangeTime?.([]);
    this.#apply();
  }

  /** This page is about to change the song itself: Spotify hears of that at once. */
  expectChange() {
    this.ownChangeAt = this.touchedAt = this.now();
  }

  /** The player has just been asked to report again (nudge.js). */
  noteNudge() {
    this.nudgedAt = this.now();
  }

  /**
   * The player answered a request to report (nudge.js), and the answer took `latencyMs`
   * to reach Spotify — which counts the position from when it heard. So the song is that
   * far ahead of what this reply says. `reply`: { progressMs, sampledAt }.
   */
  applyAnswer({ progressMs, sampledAt }, latencyMs) {
    if (this.pendingSeek || !this.sp.playing) return;
    const before = this.clock.position(sampledAt);
    this.buffer = [originOf(progressMs, sampledAt, true)];
    // Spotify's position is never ahead of the song, so the song is at least where
    // Spotify had it before this answer. If the answer puts Spotify further back than
    // its timed lateness explains, the timing is off (an answer to an earlier request,
    // say): the report was at least that late.
    const floor = this.#spotifyAt(sampledAt) - progressMs;
    let late = Math.min(MAX_HOLD_MS, Math.max(0, latencyMs, floor));
    // The song's position is already known and this answer agrees with it to within what
    // timing an answer can tell: leave the lyrics where they are rather than nudging them
    // a fraction of a second every time the player is asked.
    if (this.exact && Math.abs(progressMs + late - before) < ANSWER_TOLERANCE_MS) late = Math.max(0, before - progressMs);
    this.offset = late;
    this.exact = true;
    this.#follow(progressMs, sampledAt, true);
    this.steps.push({ deltaMs: Math.round(this.clock.position(sampledAt) - before), atMs: Math.round(this.clock.position(sampledAt)), lateMs: Math.round(this.offset) });
    if (this.steps.length > 5) this.steps.shift();
  }

  /**
   * This page put the song at `positionMs` with a command sent at `at` (the Sync button
   * resuming from an exact paused position): the lyrics run from there.
   */
  anchor(positionMs, at) {
    this.pendingSeek = null;
    this.touchedAt = this.nudgedAt = this.now();
    this.sp = { ms: positionMs, at: at + COMMAND_MS, playing: true };
    this.offset = 0;
    this.buffer = [];
    this.exact = true;
    this.serverSet = true;
    this.#apply();
  }

  /** The user tapped a line: show it now and hold it until Spotify confirms. */
  seek(ms) {
    const at = this.now();
    this.touchedAt = at;
    // Where Spotify's (not yet updated) timeline will keep pointing until the seek lands.
    const from = this.#spotifyAt(at);
    const wasPlaying = this.clock.playing;
    this.exact = false;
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
    // Carry on from where the lyrics are (with whatever was being added), as our own doing.
    const lyricsAt = this.#spotifyAt(at) + this.#added();
    this.sp = { ms: lyricsAt, at, playing };
    this.offset = 0;
    this.buffer = [];
    this.clock.setPlaying(playing);
    this.serverSet = true;
    this.exact = playing; // resumed from here: the player's late confirmation changes nothing
    this.nudgedAt = at;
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
    if (!precise) this.ignored++;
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
      this.exact = false;
      this.serverSet = this.#touchedRecently();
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
    if (this.#spotifyAt(at) + this.#added() >= duration && progressMs >= duration - JUMP_MS) return;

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
    if (Math.abs(middle - current) <= DEADBAND_MS) return;
    // After a nudge this is the player re-reporting: keep the more advanced position.
    if (this.#reReporting()) this.#keepBest(middle - current);
    this.#moveTo(middle, at);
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
    const settle = (landed = false) => {
      this.pendingSeek = null;
      this.offset = 0;
      this.fresh = true;
      this.serverSet = true;
      if (!isPlaying || precise) {
        this.buffer = precise ? [originOf(progressMs, at, isPlaying)] : [];
        // The page knows where it put the song and when. If this reply is already the
        // player's late confirmation, Spotify's position is behind that: make it up.
        if (landed && isPlaying) {
          this.offset = Math.min(MAX_HOLD_MS, Math.max(0, wanted - COMMAND_MS - progressMs));
          this.exact = true;
          this.nudgedAt = this.now();
        }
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

    if (progressMs >= ps.target - slack && progressMs <= wanted + slack) return settle(true); // the seek landed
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
    // When the previous song reached its end, going by the timeline the lyrics followed.
    const prevDuration = this.clock.durationMs;
    const endedAt =
      this.trackId !== null && this.sp.playing && Number.isFinite(prevDuration) ? this.sp.at + (prevDuration - this.sp.ms - this.#added()) : null;
    const own = this.ownChangeAt !== null && this.now() - this.ownChangeAt < OWN_MS;
    this.ownChangeAt = null;
    this.start = {
      at,
      precise,
      // Changed on the player itself (not from this page, and not the first song we see).
      byPlayer: this.trackId !== null && !own,
      endedAt,
    };
    this.trackId = trackId;
    this.pendingSeek = null;
    this.impreciseRun = 0;
    this.steps = [];
    this.serverSet = own;
    this.exact = false;
    if (own) this.nudgedAt = this.now(); // the player's confirmation of our skip comes late
    this.fresh = own; // our own command reaches Spotify's servers first
    this.buffer = precise ? [originOf(progressMs, at, isPlaying)] : [];
    this.clock.trackId = trackId;
    this.clock.durationMs = durationMs > 0 ? durationMs : Infinity;
    this.offset = this.#startOffset(progressMs, at, isPlaying, precise);
    this.#follow(progressMs, at, isPlaying);
  }

  /**
   * How much later than it really started Spotify counts this song from (0 if n/a).
   *
   * When the song followed the previous one's end: the change took `late` ms (end of that
   * song → the moment Spotify counts this one from). That always includes the player's
   * ordinary start-up and reporting time, which the listener doesn't notice; only what is
   * clearly beyond the usual is treated as lateness. Otherwise (a skip on the player) the
   * delay seen when Spotify last caught up, if any.
   */
  #startOffset(progressMs, at, isPlaying, precise) {
    const { byPlayer, endedAt } = this.start;
    // Only a song the player itself just started: one picked up part-way was not.
    if (!byPlayer || !isPlaying || progressMs >= MAX_DELAY_MS) return 0;
    if (endedAt !== null) {
      const sinceEnd = at - endedAt;
      const late = sinceEnd - progressMs;
      if (sinceEnd >= 0 && sinceEnd < MAX_DELAY_MS + 5000 && late > -JUMP_MS && late < MAX_DELAY_MS) {
        const extra = late - this.usualChangeTime;
        this.start.changeMs = Math.round(late); // for the timing log
        if (precise) this.#noteChange(Math.max(0, late));
        return extra >= LATE_CHANGE_MS ? extra : 0;
      }
    }
    return this.usualLateStart;
  }

  #noteChange(ms) {
    this.changeTimes.push(Math.round(ms));
    if (this.changeTimes.length > CHANGES_KEPT) this.changeTimes.shift();
    this.onChangeTime?.([...this.changeTimes]);
  }

  /** Was the player asked to report again a moment ago (and is this its timeline)? */
  #reReporting() {
    if (!this.sp.playing || this.pendingSeek) return false;
    // Once the song's real position is known, any later report only says how late it was.
    return this.exact || (this.nudgedAt !== null && this.now() - this.nudgedAt < NUDGE_WINDOW_MS);
  }

  /**
   * Spotify's timeline is about to move by `delta` because the player reported again.
   * Its position is only ever behind the sound, so the lyrics stay on the more advanced
   * of the two: a move back is made up for, a move forward uses up what was being added.
   */
  #keepBest(delta) {
    this.offset = Math.max(0, this.offset - delta);
  }

  /** Spotify's timeline stepped by `delta` ms to `origin`, as two samples agree. */
  #step(delta, origin, at) {
    if (this.#reReporting() && delta > -MAX_HOLD_MS && delta < MAX_DELAY_MS) {
      this.steps.push({ deltaMs: Math.round(delta), atMs: Math.round(this.clock.position(at)), kept: delta < 0 });
      if (this.steps.length > 5) this.steps.shift();
      this.#keepBest(delta);
      this.#moveTo(origin, at);
      return;
    }
    const caughtUp = delta > 0 && delta < MAX_DELAY_MS && this.sp.playing;
    if (caughtUp) {
      // The player reported again and Spotify's timeline is now where the song really is.
      // Early in a song the player started, the size of the step is its reporting delay.
      const s = this.start;
      if (s?.byPlayer && at - s.at < LEARN_WINDOW_MS && !this.#touchedRecently()) this.#learn(delta);
      this.fresh = true;
    } else {
      this.fresh = false; // a seek on the player: heard about late, like a new song
    }
    this.steps.push({ deltaMs: Math.round(delta), atMs: Math.round(this.clock.position(at)), droppedMs: Math.round(this.offset) });
    this.serverSet = this.#touchedRecently();
    this.exact = false;
    if (this.steps.length > 5) this.steps.shift();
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

  #touchedRecently() {
    return this.touchedAt !== null && this.now() - this.touchedAt < OWN_MS;
  }

  /** What the lyrics add to Spotify's timeline right now. A paused position is exact. */
  #added() {
    return this.offset + (this.sp.playing && !this.serverSet && !this.exact ? this.playerDelay : 0);
  }

  /** The lyrics follow Spotify's timeline plus what is known about its lateness. */
  #apply() {
    this.clock.baseMs = Math.max(0, this.sp.ms + this.#added());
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
