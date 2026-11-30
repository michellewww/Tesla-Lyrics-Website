// Getting a better fix on where the song is, by making the player report more than once.
//
// Spotify's servers only know what the playing device last reported, and each report
// reaches them with its own delay: Spotify counts the position from when it *heard*, so
// its position runs behind the sound by that report's delay — a fraction of a second, or
// several seconds on a bad one. There is no way to ask Spotify to ask the device, but
// every command goes Spotify → device, and the device then reports again. So a few times
// at the start of each song this sends a command that changes nothing ("set repeat mode"
// to what it already is). Each answer is another sample with another delay; sync.js keeps
// the most advanced position among them (see noteNudge there), so a lucky quick report
// fixes a song that started with a slow one, and a slow answer does no harm.
//
// Every song's outcome is kept in a small log, shown in the Debug section of the settings.
const KEY = 'sync:nudges';
const KEEP = 20;
const REAL_SHIFT_MS = 700; // a move this large is a real change, not noise
const IMPRECISE_MS = 600;
const ROUNDS = 3; // answers wanted per song
const MAX_SENDS = 5; // ...within this many requests (the player doesn't always answer)
const RETRY_AFTER_ERROR_MS = 2000;

export function createNudger({
  player,
  storage,
  now = () => performance.now(),
  wallClock = () => Date.now(),
  delayMs = 700, // after the song appears; lets the song change settle first
  gapMs = 2500, // between one answer and the next request
  watchMs = 5000, // how long to wait for an answer before asking again
  schedule = (fn, ms) => setTimeout(fn, ms),
  cancel = (id) => clearTimeout(id),
  onSent = () => {}, // a request went out: the next change of position is a re-report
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
  // Entries written by earlier versions had one `shiftMs` instead of a list.
  const shiftsOf = (e) => e.shifts || (e.answered && Number.isFinite(e.shiftMs) ? [e.shiftMs] : []);

  /**
   * How far Spotify's timestamp ("when the playback state last changed") is from the
   * song's start going by the reported position. Kept for the log only: it turned out to
   * be where Spotify counts from, not the moment the player really started.
   */
  function stampGap(pb) {
    if (pb?.stateAt == null || !pb.isPlaying) return null;
    const sampledWall = wallClock() - (now() - pb.sampledAt);
    return Math.round(sampledWall - pb.progressMs - pb.stateAt);
  }

  async function nudge(track, entry) {
    const tries = (entry.tries || 0) + 1;
    try {
      const modes = await player.playbackModes();
      if (!modes?.isPlaying || modes.trackId !== track.id) return;
      await player.setRepeat(modes.repeat);
      onSent();
      note(entry, { sent: true, tries, error: undefined });
      watching = {
        entry,
        track,
        trackId: track.id,
        sentAt: now(),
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
     * `pb`: the reply that showed it. `info.changeMs`: how long the change from the
     * previous song took (null for a skip); `info.addedMs`: what the lyrics added for it.
     */
    trackStarted(track, pb = null, info = {}) {
      if (!player?.playbackModes || !player.setRepeat || !track) return;
      cancel(timer);
      watching = null;
      const entry = open({
        at: wallClock(),
        track: track.name,
        changeMs: info.changeMs ?? null,
        addedMs: Math.round(info.addedMs ?? 0),
        stampMs: stampGap(pb),
        sent: false,
        shifts: [],
      });
      timer = schedule(() => nudge(track, entry), delayMs);
    },

    /** Every reply from Spotify: did the nudge get an answer? */
    report(pb) {
      const w = watching;
      if (!w) return;
      if (pb.track?.id !== w.trackId) {
        watching = null; // the song changed before an answer came
        return;
      }
      if (!pb.isPlaying || (pb.uncertaintyMs ?? 0) > IMPRECISE_MS) return;
      const answered = pb.stateAt != null && pb.stateAt !== w.stateAt;
      const e = w.entry;
      if (answered) {
        watching = null;
        const shifts = [...shiftsOf(e), Math.round(pb.progressMs - pb.sampledAt - w.origin)];
        note(e, { answered: true, shifts, afterMs: Math.round(now() - w.sentAt), stampAfterMs: stampGap(pb) });
        // Another sample, until there are enough.
        if (shifts.length < ROUNDS && e.tries < MAX_SENDS) timer = schedule(() => nudge(w.track, e), gapMs);
      } else if (now() - w.sentAt > watchMs) {
        // No answer. The player sometimes ignores one: ask again, a few times at most.
        watching = null;
        if (e.tries < MAX_SENDS) timer = schedule(() => nudge(w.track, e), 0);
        else if (!e.answered) note(e, { answered: false });
      }
    },

    stampGap,

    /** Totals and the latest songs, for the Debug section. */
    summary() {
      const sent = log.filter((e) => e.sent);
      const answered = sent.filter((e) => shiftsOf(e).length);
      const all = answered.flatMap(shiftsOf);
      return {
        sent: sent.length,
        answered: answered.length,
        // Answers that moved Spotify's position forward (a better report) or back (a later one).
        forward: all.filter((ms) => ms >= REAL_SHIFT_MS).length,
        back: all.filter((ms) => ms <= -REAL_SHIFT_MS).length,
        failed: log.filter((e) => e.error).length,
        lastError: [...log].reverse().find((e) => e.error)?.error ?? null,
        songs: log.slice(-8).reverse().map((e) => ({ ...e, shifts: shiftsOf(e) })),
      };
    },
  };
}
