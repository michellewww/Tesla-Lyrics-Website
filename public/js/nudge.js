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

  function record(entry) {
    log.push({ at: wallClock(), ...entry });
    if (log.length > KEEP) log.shift();
    try {
      storage?.setItem(KEY, JSON.stringify(log));
    } catch {
      /* storage full or unavailable: the log is only a diagnostic */
    }
  }

  /** Has a nudge ever been followed by the position really moving? Then answers can be trusted. */
  const proven = () => log.some((e) => e.answered && Math.abs(e.shiftMs) >= REAL_SHIFT_MS);

  async function nudge(track) {
    try {
      const modes = await player.playbackModes();
      if (!modes?.isPlaying || modes.trackId !== track.id) return;
      await player.setRepeat(modes.repeat);
      watching = {
        trackId: track.id,
        name: track.name,
        sentAt: now(),
        stateAt: modes.stateAt,
        origin: modes.progressMs - modes.sampledAt,
      };
    } catch (e) {
      record({ track: track.name, sent: false, error: String(e?.message || e).slice(0, 80) });
    }
  }

  return {
    /** A new song is playing: nudge the player shortly. */
    trackStarted(track) {
      if (!player?.playbackModes || !player.setRepeat || !track) return;
      cancel(timer);
      watching = null;
      timer = schedule(() => nudge(track), delayMs);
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
        record({ track: w.name, sent: true, answered: true, shiftMs, afterMs: Math.round(now() - w.sentAt) });
        // Only once a nudge has been seen to really correct the position is an answer
        // taken as "Spotify now knows where the song is".
        if (proven()) onFresh();
      } else if (now() - w.sentAt > watchMs) {
        watching = null;
        record({ track: w.name, sent: true, answered: false });
      }
    },

    proven,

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
        failed: log.length - sent.length,
        lastError: [...log].reverse().find((e) => e.error)?.error ?? null,
      };
    },
  };
}
