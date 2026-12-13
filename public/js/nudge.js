// Finding out how late the player's reports are, by asking it to report and timing the answer.
//
// Spotify's servers only know what the playing device last reported. Each report reaches
// them with its own delay — a fraction of a second, or several seconds — and Spotify
// counts the position from when it *heard*, so its position runs behind the sound by that
// report's delay. There is no way to ask Spotify to ask the device, but every command goes
// Spotify → device, and the device then reports again. So shortly after each song starts
// this sends a command that changes nothing ("set repeat mode" to what it already is) and
// watches for Spotify's state to be refreshed. The command reaches the player at once,
// the player reports where it is, and that report takes a while: the time from sending the
// command to the refreshed state appearing is how late that report is. sync.js adds it to
// the lyrics (applyAnswer).
//
// It keeps asking every so often while the song plays. That keeps the timing fresh, and
// it matters for another reason: a report can get lost altogether — the car moves on to
// the next song and Spotify never hears — and the next answer then brings the news.
//
// Every song's outcome is kept in a small log, shown in the Debug section of the settings.
const KEY = 'sync:nudges';
const KEEP = 20;
const IMPRECISE_MS = 600;
const MAX_SENDS = 3; // per song: the player doesn't always answer
const RETRY_AFTER_ERROR_MS = 2000;
const COMMAND_MS = 250; // roughly how long the command takes to reach the player
const MAX_GAP_MS = 1500; // the answer must be pinned down between two replies this close together
const MAX_LATENCY_MS = 9000;
const KEY_OFF = 'sync:nudge_off'; // until when requests are suspended (see suspend)
// Spotify refused a request because it can't reach the player (it answers "not found").
// That was seen to make Spotify drop the playback state altogether, so stop for a while.
// It should be rare: whether the player is reachable is checked before each request.
const UNREACHABLE_OFF_MS = 5 * 60_000;

export function createNudger({
  player,
  storage,
  now = () => performance.now(),
  wallClock = () => Date.now(),
  delayMs = 700, // after the song appears; lets the song change settle first
  // How long to wait for an answer before asking again. Long, because an answer that
  // turned up after the next request would be timed against the wrong one.
  watchMs = 9000,
  repeatMs = 25_000, // how long after an answer (or giving up) to ask again during a song
  schedule = (fn, ms) => setTimeout(fn, ms),
  cancel = (id) => clearTimeout(id),
  onSent = () => {}, // a request went out
  // An answer was timed: (reply, latencyMs). The song is latencyMs ahead of the reply.
  onAnswer = () => {},
  // Spotify couldn't reach the player; requests are now off for a while: (why).
  onUnreachable = () => {},
  // The player isn't active on Spotify right now, so nothing was sent: (summary).
  onInactive = () => {},
} = {}) {
  let log = [];
  try {
    const saved = JSON.parse(storage?.getItem(KEY));
    if (Array.isArray(saved)) log = saved.slice(-KEEP);
  } catch {
    /* nothing saved */
  }
  let timer = null;
  let watching = null;
  let lastSentAt = null;
  let offUntil = 0; // wall-clock time until which no requests are sent
  try {
    offUntil = Number(storage?.getItem(KEY_OFF)) || 0;
  } catch {
    /* storage unavailable */
  }
  const suspended = () => wallClock() < offUntil;
  // How far Spotify's clock is from this device's (its timestamps minus ours), narrowed
  // down a little by every answer. Spotify stamps the moment it hears a report, so with
  // this the arrival is known exactly instead of "some time between two replies".
  let skew = null; // { lo, hi } in ms
  const wallAt = (t) => wallClock() - (now() - t);

  function save() {
    try {
      storage?.setItem(KEY, JSON.stringify(log));
    } catch {
      /* storage full or unavailable: the log is only a diagnostic */
    }
  }

  /** One log entry per song; later findings about that song are added to it. */
  function open(entry) {
    log.push(entry);
    if (log.length > KEEP) log.shift();
    save();
    return entry;
  }
  const note = (entry, more) => {
    Object.assign(entry, more);
    save();
  };
  // Entries written by earlier versions had one `shiftMs`, or a list of `shifts`.
  const shiftOf = (e) => (Number.isFinite(e.shiftMs) ? e.shiftMs : e.shifts?.length ? e.shifts[e.shifts.length - 1] : null);

  async function nudge(track, entry) {
    if (suspended()) return;
    const tries = (entry.tries || 0) + 1;
    try {
      const modes = await player.playbackModes();
      if (!modes?.isPlaying || modes.trackId !== track.id) return;
      // A device Spotify can't send commands to: don't try.
      if (modes.controllable === false) {
        note(entry, { tries, error: 'player not controllable' });
        return unreachable('the player is not controllable');
      }
      // Ask first whether Spotify can reach the player at all. If not, send nothing (a
      // refused request does harm) and look again later: this mends itself as soon as
      // the player is active again.
      const reach = await player.playerReachable?.();
      if (reach && !reach.ok) {
        note(entry, { tries: 0, inactive: (entry.inactive || 0) + 1 });
        if (entry.inactive === 1) onInactive(reach.summary);
        timer = schedule(() => nudge(track, entry), repeatMs);
        return;
      }
      const sent = now();
      lastSentAt = sent; // counted from the attempt: a refused request has effects too
      await player.setRepeat(modes.repeat);
      const done = now();
      onSent();
      note(entry, { sent: true, tries, error: undefined });
      watching = {
        entry,
        track,
        trackId: track.id,
        commandAt: (sent + done) / 2 + COMMAND_MS, // when the player got it and reported
        unchangedAt: done, // the latest moment the state was known not to have changed yet
        stateAt: modes.stateAt,
        origin: modes.progressMs - modes.sampledAt,
      };
    } catch (e) {
      note(entry, { tries, error: String(e?.message || e).slice(0, 80) });
      // Spotify refused because it can't find or control the player: stop asking.
      if (e?.status === 404 || e?.status === 403) return unreachable(`Spotify answered ${e.status}`);
      // A dropped connection is common in a car: try again shortly.
      if (tries < MAX_SENDS) timer = schedule(() => nudge(track, entry), RETRY_AFTER_ERROR_MS);
    }
  }

  function suspend(ms) {
    offUntil = Math.max(offUntil, wallClock() + ms);
    cancel(timer);
    watching = null;
    try {
      storage?.setItem(KEY_OFF, String(offUntil));
    } catch {
      /* not remembered across reloads, then */
    }
  }

  function unreachable(why) {
    suspend(UNREACHABLE_OFF_MS);
    onUnreachable(why);
  }

  return {
    /**
     * A new song is playing: note how it arrived, and nudge the player shortly.
     * `info.changeMs`: how long the change from the previous song took (null for a
     * skip); `info.addedMs`: what the lyrics added for it at the start.
     */
    trackStarted(track, info = {}) {
      if (!player?.playbackModes || !player.setRepeat || !track) return;
      cancel(timer);
      watching = null;
      if (suspended()) return;
      const entry = open({
        at: wallClock(),
        track: track.name,
        changeMs: info.changeMs ?? null,
        addedMs: Math.round(info.addedMs ?? 0),
        sent: false,
      });
      timer = schedule(() => nudge(track, entry), delayMs);
    },

    /** How long ago the last request was attempted, ms (Infinity if none). */
    sinceSent: () => (lastSentAt === null ? Infinity : now() - lastSentAt),

    /**
     * Stop sending requests for `ms`: playback vanished from Spotify's replies right
     * after one, so they may be doing harm. Remembered across reloads.
     */
    suspend,

    /** Minutes left of a suspension (0 if none). */
    suspendedFor: () => Math.max(0, Math.ceil((offUntil - wallClock()) / 60_000)),

    /** True while an answer is awaited. */
    waiting: () => Boolean(watching),

    /** Every reply from Spotify: has the player answered? */
    report(pb) {
      const w = watching;
      if (!w) return;
      if (pb.track?.id !== w.trackId) {
        watching = null; // the song changed before an answer came
        return;
      }
      if (!pb.isPlaying || (pb.uncertaintyMs ?? 0) > IMPRECISE_MS) return;
      const e = w.entry;
      if (pb.stateAt != null && pb.stateAt !== w.stateAt) {
        watching = null;
        // The report reached Spotify somewhere between the last reply that still showed
        // the old state and this one. Spotify's timestamp says when exactly, once the
        // difference between its clock and ours is known — which this very bracket
        // narrows down: (timestamp − our time at the later reply) ≤ skew < (timestamp −
        // our time at the earlier one).
        const from = Math.max(w.unchangedAt, w.commandAt);
        const to = Math.max(pb.sampledAt, w.commandAt);
        const pinned = pb.sampledAt - w.unchangedAt <= MAX_GAP_MS;
        let heardAt = (from + to) / 2;
        if (pinned) {
          const lo = pb.stateAt - wallAt(to);
          const hi = pb.stateAt - wallAt(from);
          const both = skew ? { lo: Math.max(skew.lo, lo), hi: Math.min(skew.hi, hi) } : { lo, hi };
          skew = both.lo <= both.hi ? both : { lo, hi }; // clocks drifted apart: start again
          const byStamp = pb.stateAt - (skew.lo + skew.hi) / 2; // our wall-clock time of the arrival
          heardAt = Math.min(to, Math.max(from, to - (wallAt(to) - byStamp)));
        }
        const lateMs = Math.round(Math.max(0, heardAt - w.commandAt));
        const usable = pinned && lateMs <= MAX_LATENCY_MS;
        note(e, {
          answered: true,
          shiftMs: Math.round(pb.progressMs - pb.sampledAt - w.origin), // how far Spotify's position moved
          lateMs: usable ? lateMs : null, // how late this report was (null: couldn't be timed)
          answers: (e.answers || 0) + 1,
          tries: 0,
        });
        if (usable) onAnswer(pb, lateMs);
        timer = schedule(() => nudge(w.track, e), repeatMs);
      } else if (pb.sampledAt - w.commandAt > watchMs) {
        // No answer. The player sometimes ignores one: ask again, a few times at most.
        watching = null;
        if (e.tries < MAX_SENDS) timer = schedule(() => nudge(w.track, e), 0);
        else {
          if (!e.answers) note(e, { answered: false });
          note(e, { tries: 0, unanswered: (e.unanswered || 0) + 1 });
          timer = schedule(() => nudge(w.track, e), repeatMs);
        }
      } else {
        w.unchangedAt = pb.sampledAt;
      }
    },

    /** Totals and the latest songs, for the Debug section. */
    summary() {
      const sent = log.filter((e) => e.sent);
      const answered = sent.filter((e) => e.answered);
      const timed = answered.map((e) => e.lateMs).filter((ms) => Number.isFinite(ms));
      return {
        sent: sent.length,
        answered: answered.length,
        timed: timed.length,
        // How late the timed reports were, newest last.
        lateMs: timed.slice(-6),
        failed: log.filter((e) => e.error).length,
        lastError: [...log].reverse().find((e) => e.error)?.error ?? null,
        songs: log.slice(-8).reverse().map((e) => ({ ...e, shiftMs: shiftOf(e) })),
      };
    },
  };
}
