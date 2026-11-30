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
// Every song's outcome is kept in a small log, shown in the Debug section of the settings.
const KEY = 'sync:nudges';
const KEEP = 20;
const IMPRECISE_MS = 600;
const MAX_SENDS = 3; // per song: the player doesn't always answer
const RETRY_AFTER_ERROR_MS = 2000;
const COMMAND_MS = 250; // roughly how long the command takes to reach the player
const MAX_GAP_MS = 1500; // the answer must be pinned down between two replies this close together
const MAX_LATENCY_MS = 9000;

export function createNudger({
  player,
  storage,
  now = () => performance.now(),
  wallClock = () => Date.now(),
  delayMs = 700, // after the song appears; lets the song change settle first
  // How long to wait for an answer before asking again. Long, because an answer that
  // turned up after the next request would be timed against the wrong one.
  watchMs = 9000,
  schedule = (fn, ms) => setTimeout(fn, ms),
  cancel = (id) => clearTimeout(id),
  onSent = () => {}, // a request went out
  // An answer was timed: (reply, latencyMs). The song is latencyMs ahead of the reply.
  onAnswer = () => {},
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
    const tries = (entry.tries || 0) + 1;
    try {
      const modes = await player.playbackModes();
      if (!modes?.isPlaying || modes.trackId !== track.id) return;
      const sent = now();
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
      // A dropped connection is common in a car: try again shortly.
      if (tries < MAX_SENDS) timer = schedule(() => nudge(track, entry), RETRY_AFTER_ERROR_MS);
    }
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
      const entry = open({
        at: wallClock(),
        track: track.name,
        changeMs: info.changeMs ?? null,
        addedMs: Math.round(info.addedMs ?? 0),
        sent: false,
      });
      timer = schedule(() => nudge(track, entry), delayMs);
    },

    /** True while an answer is awaited: the app polls faster then, to time it well. */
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
        // the old state and this one.
        const heardAt = (Math.max(w.unchangedAt, w.commandAt) + Math.max(pb.sampledAt, w.commandAt)) / 2;
        const lateMs = Math.round(Math.max(0, heardAt - w.commandAt));
        const pinned = pb.sampledAt - w.unchangedAt <= MAX_GAP_MS && lateMs <= MAX_LATENCY_MS;
        note(e, {
          answered: true,
          shiftMs: Math.round(pb.progressMs - pb.sampledAt - w.origin), // how far Spotify's position moved
          lateMs: pinned ? lateMs : null, // how late this report was (null: couldn't be timed)
        });
        if (pinned) onAnswer(pb, lateMs);
      } else if (pb.sampledAt - w.commandAt > watchMs) {
        // No answer. The player sometimes ignores one: ask again, a few times at most.
        watching = null;
        if (e.tries < MAX_SENDS) timer = schedule(() => nudge(w.track, e), 0);
        else note(e, { answered: false });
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
