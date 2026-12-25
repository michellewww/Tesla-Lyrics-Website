// What to do when Spotify suddenly says nothing is playing while a song is on screen.
//
// Spotify's reply sometimes comes back empty while the music carries on: for a moment
// between songs, on a hiccup at their end, or — seen in a real car — for a whole drive,
// when Spotify hears from the player as each song starts and then loses track of it within
// seconds. Clearing the screen made the lyrics vanish. So while a song is playing, an
// empty reply is not believed: the song stays and the lyrics keep running on the app's own
// clock until the song would have ended, and a little longer, because Spotify often hears
// of the next song a few seconds after it began. If the music really was stopped, the
// lyrics run on to the end of that one song, which is the lesser evil.
//
// A paused song has no end to wait for, so it only gets a short grace period.
//
// `blamed` tells the caller that the emptiness began right after this app sent the player
// a command of its own (the "report again" request of nudge.js), which Spotify can answer
// by dropping what it knew. The caller then stops sending those for a while.
const GRACE_MS = 8000;
const AFTER_COMMAND_MS = 4000; // "right after" a command of ours
const MAX_HOLD_MS = 12 * 60_000;

export function createEmptyGuard({ now = () => performance.now() } = {}) {
  let since = null; // when the current run of empty replies began
  let until = 0;
  let blamed = false;

  return {
    /**
     * An empty reply arrived while a song is showing. Returns { hold, first, blamed }:
     * hold: keep the song; first: this is the start of a run of empty replies;
     * blamed: the run began right after a command of ours.
     * `remainingMs`: how long the song has left (Infinity when paused);
     * `sinceCommandMs`: time since our last command to the player.
     */
    empty({ remainingMs = 0, sinceCommandMs = Infinity } = {}) {
      const t = now();
      const first = since === null;
      if (first) {
        since = t;
        blamed = sinceCommandMs <= AFTER_COMMAND_MS;
        const rest = Number.isFinite(remainingMs) ? Math.max(0, remainingMs) : 0;
        until = t + Math.min(MAX_HOLD_MS, rest + GRACE_MS);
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
