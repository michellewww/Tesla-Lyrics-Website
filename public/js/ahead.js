// Fetches the lyrics of the next song in Spotify's queue while the current one plays, so
// they are there the moment Spotify reports the song. It only fills the lyrics cache: which
// song is shown, and from when, is still decided by Spotify's reports alone.
//
// The queue is looked at twice per song: once the current song has its lyrics, and again
// shortly before the end, because the queue may have been changed since.
const SETTLE_MS = 5000; // not for songs that are only skipped through
const LAST_LOOK_MS = 25_000; // before the end; a slow lookup still fits in
const OFF_MS = 10 * 60_000; // after Spotify refused: it is an extra, so don't insist

/**
 * @param {{ player: {upNext: (id:string)=>Promise<object|null>},
 *   getLyrics: (track:object, opts:{wanted:()=>boolean}) => Promise<object>, now?: ()=>number }} deps
 */
export function createAhead({ player, getLyrics, now = () => performance.now() }) {
  let current = null; // id of the song that is playing
  let since = 0;
  let looks = 0;
  let asking = false;
  let offUntil = -Infinity;
  let next = null; // { id, ready }

  async function look(id) {
    asking = true;
    let track;
    try {
      track = await player.upNext(id);
    } catch {
      offUntil = now() + OFF_MS;
      return;
    } finally {
      asking = false;
    }
    if (current !== id) return; // skipped meanwhile
    // (On repeat, the next song is this one.)
    if (!track || track.isEpisode || track.id === id) {
      next = null;
      return;
    }
    if (next?.id === track.id && next.ready) return;
    const mine = (next = { id: track.id, ready: false });
    try {
      // Still wanted when it has become the current song: that shares this lookup.
      await getLyrics(track, { wanted: () => current === mine.id || next === mine });
      mine.ready = true;
    } catch {
      /* the last look, or the song itself, tries again */
    }
  }

  return {
    /** Call when the song changes, before its lyrics are asked for. Returns whether they are here. */
    trackChanged(id) {
      const ready = Boolean(id && next?.id === id && next.ready);
      current = id ?? null;
      since = now();
      looks = 0;
      next = null;
      return ready;
    },
    /** Call regularly while a song plays. `settled`: its own lyrics search is over. */
    tick({ remainingMs = Infinity, settled = true } = {}) {
      if (!current || asking || !settled || now() < offUntil || now() - since < SETTLE_MS) return undefined;
      const last = remainingMs < LAST_LOOK_MS;
      if (looks >= (last ? 2 : 1)) return undefined;
      looks = last ? 2 : 1;
      return look(current);
    },
  };
}
