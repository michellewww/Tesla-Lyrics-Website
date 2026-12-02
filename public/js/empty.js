// What to do when Spotify suddenly says nothing is playing while a song is on screen.
//
// Spotify's reply sometimes comes back empty for a moment (between songs, or on a hiccup
// at their end) while the music carries on. Clearing the screen at once made the lyrics
// vanish and reload. So an empty reply is not believed straight away: the song stays, and
// the lyrics keep running on the app's own clock, for a short grace period.
//
// One case gets longer: the emptiness begins right after this app sent the player a
// command of its own (the "report again" request of nudge.js). Then the app may well have
// caused it, the music is almost certainly still playing, and the song is kept until it
// would have ended. The caller also stops sending those requests for a while.
const GRACE_MS = 8000; // an ordinary blip
const AFTER_COMMAND_MS = 12_000; // "right after" a command of ours
const MAX_HOLD_MS = 10 * 60_000;

export function createEmptyGuard({ now = () => performance.now() } = {}) {
  let since = null; // when the current run of empty replies began
  let until = 0;
  let blamed = false;

  return {
    /**
     * An empty reply arrived while a song is showing. Returns { hold, first, blamed }:
     * hold: keep the song; first: this is the start of a run of empty replies;
     * blamed: the run began right after a command of ours.
     * `remainingMs`: how long the song has left; `sinceCommandMs`: time since our last command.
     */
    empty({ remainingMs = 0, sinceCommandMs = Infinity } = {}) {
      const t = now();
      const first = since === null;
      if (first) {
        since = t;
        blamed = sinceCommandMs <= AFTER_COMMAND_MS;
        const rest = Number.isFinite(remainingMs) ? Math.max(0, remainingMs) : 0;
        until = t + (blamed ? Math.min(MAX_HOLD_MS, Math.max(GRACE_MS, rest)) : GRACE_MS);
      }
      return { hold: t < until, first, blamed };
    },

    /** A proper reply arrived: the run of empty ones is over. */
    ok() {
      since = null;
      blamed = false;
    },

    /** Is a song currently being kept through empty replies? */
    holding: () => since !== null && now() < until,
  };
}
