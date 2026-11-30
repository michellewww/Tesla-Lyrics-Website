// An experiment: get the player to tell Spotify where it really is.
//
// Spotify's servers only know what the playing device last reported, and a car may report
// a new song late and then not again until something changes. There is no way to ask
// Spotify to ask the device — but every command goes Spotify → device, and the device
// then reports back. So shortly after each song starts, this sends a command that changes
// nothing ("set repeat mode" to what it already is) and watches whether Spotify's state
// is refreshed and whether its position moves. The outcome is kept in a small log (shown
// by "Check Spotify connection"), so it can be seen whether a given player answers.
const KEY = 'sync:nudges';
const KEEP = 20;
const REAL_SHIFT_MS = 700; // a move this large is a correction, not noise
const IMPRECISE_MS = 600;

export function createNudger({
  player,
  storage,
  now = () => performance.now(),
  wallClock = () => Date.now(),
  delayMs = 700, // after the song appears; lets the song change settle first
  watchMs = 8000, // how long to wait for the player's answer
  schedule = (fn, ms) => setTimeout(fn, ms),
  cancel = (id) => clearTimeout(id),
  onFresh = () => {}, // the player answered: Spotify's position is fresh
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

  /**
   * Spotify's reply carries a timestamp, documented as "when the playback state last
   * changed". If that is when the song really started on the player, the position Spotify
   * reports should be (now − timestamp). `stampMs` is how far the two disagree: the song's
   * start going by the position, minus the timestamp. It includes any difference between
   * this device's clock and Spotify's, so it is the *change* from song to song that tells:
   * the same every time → the timestamp is just where Spotify counts from; larger on the
   * songs that arrived late → the timestamp is the real start, and shows the delay.
   */
  function stampGap(pb) {
    if (pb?.stateAt == null || !pb.isPlaying) return null;
    const sampledWall = wallClock() - (now() - pb.sampledAt);
    return Math.round(sampledWall - pb.progressMs - pb.stateAt);
  }

  /** Has a nudge ever been followed by the position really moving? Then answers can be trusted. */
  const proven = () => log.some((e) => e.answered && Math.abs(e.shiftMs) >= REAL_SHIFT_MS);

  async function nudge(track, entry) {
    try {
      const modes = await player.playbackModes();
      if (!modes?.isPlaying || modes.trackId !== track.id) return;
      await player.setRepeat(modes.repeat);
      note(entry, { sent: true });
      watching = {
        entry,
        trackId: track.id,
        sentAt: now(),
        stateAt: modes.stateAt,
        origin: modes.progressMs - modes.sampledAt,
      };
    } catch (e) {
      note(entry, { error: String(e?.message || e).slice(0, 80) });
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
      if (answered) {
        watching = null;
        const shiftMs = Math.round(pb.progressMs - pb.sampledAt - w.origin);
        note(w.entry, { answered: true, shiftMs, afterMs: Math.round(now() - w.sentAt), stampAfterMs: stampGap(pb) });
        // Only once a nudge has been seen to really correct the position is an answer
        // taken as "Spotify now knows where the song is".
        if (proven()) onFresh();
      } else if (now() - w.sentAt > watchMs) {
        watching = null;
        note(w.entry, { answered: false });
      }
    },

    proven,
    stampGap,

    /** Totals for the connection check. */
    summary() {
      const sent = log.filter((e) => e.sent);
      const answered = sent.filter((e) => e.answered);
      const corrected = answered.filter((e) => Math.abs(e.shiftMs) >= REAL_SHIFT_MS);
      return {
        sent: sent.length,
        answered: answered.length,
        corrected: corrected.length,
        shiftsMs: corrected.map((e) => e.shiftMs),
        failed: log.filter((e) => e.error).length,
        lastError: [...log].reverse().find((e) => e.error)?.error ?? null,
        // The latest songs, newest first, for reading out.
        songs: log.slice(-8).reverse(),
      };
    },
  };
}
