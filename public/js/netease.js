// Timed lyrics from NetEase Cloud Music (网易云音乐), which covers Chinese songs far better
// than LRCLIB. NetEase doesn't let web pages read its replies, so this goes through a
// public relay run by a third party (GD Studio's music API, set in config.js). It may be
// slow, limited or gone one day; every failure here just means "nothing found".
import { cleanTitle, isLive, mainTitle, normalize, sameArtist, sameTitle } from './match.js';
import { withDeadline } from './net.js';
import { BACKING, NO_LYRICS, cleanServiceLrc, lastStampSec } from './qq.js';

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
// The search results carry no song length, so the lyrics' last timestamp stands in for it:
// it can't be past the end of Spotify's track, nor end far short of it.
const END_SLACK_SEC = 5;
const MIN_COVERAGE = 0.5;
// When the artist can't be compared and the album doesn't confirm the song, the lyrics
// have to end this close to the track's end.
const TIGHT_TAIL_SEC = 45;

// Covers and re-recordings keep the song's title and words but not its timing.
const COVER = /原唱|翻唱|cover|女声|男声|童声|钢琴|吉他|口琴|DJ|remix|版[)）\]]/i;

// The relay turns a browser away for some seconds after about five quick requests, and a
// song takes two or more: skipping through a few songs would do it. So wait when needed.
const WINDOW_MS = 11_000;
const PER_WINDOW = 5;
const REFUSED_MS = 11_000; // turned away all the same: ask once more after this long
const QUICK_MS = 1500; // a page only sees "failed to fetch" for a refusal, but it comes fast

const unique = (list) => [...new Set(list.filter(Boolean))];
const defaultWait = (ms) => new Promise((r) => setTimeout(r, ms));

export function createNeteaseLyrics({
  api,
  fetchFn = (...a) => globalThis.fetch(...a),
  timeoutMs = 6000,
  now = () => performance.now(),
  wait = defaultWait,
} = {}) {
  const sent = []; // when the latest requests went out
  let refusedUntil = -Infinity;

  /** Wait until another request may be sent. Throws once the song is no longer wanted. */
  async function turn(wanted) {
    for (;;) {
      if (!wanted()) throw new Error('The song was skipped');
      const t = now();
      while (sent.length && t - sent[0] >= WINDOW_MS) sent.shift();
      const ms = Math.max(refusedUntil - t, sent.length >= PER_WINDOW ? sent[0] + WINDOW_MS - t : 0);
      if (ms <= 0) return void sent.push(t);
      await wait(ms);
    }
  }

  async function getJson(params, wanted) {
    const url = `${api}?${new URLSearchParams(params)}`;
    for (let again = false; ; again = true) {
      await turn(wanted);
      const started = now();
      try {
        return await withDeadline(timeoutMs, async (signal) => {
          const res = await fetchFn(url, { signal });
          if (!res.ok) throw Object.assign(new Error(`NetEase relay error ${res.status}`), { status: res.status });
          return res.json();
        });
      } catch (e) {
        const refused = e.status === 429 || (e instanceof TypeError && now() - started < QUICK_MS);
        if (!refused || again) throw e;
        refusedUntil = now() + REFUSED_MS;
      }
    }
  }

  async function search(q, wanted) {
    const list = await getJson({ types: 'search', source: 'netease', name: q, count: 8 }, wanted);
    if (!Array.isArray(list)) return [];
    return list
      .filter((s) => s?.lyric_id || s?.id)
      .map((s) => ({
        id: String(s.lyric_id || s.id),
        trackName: s.name || '',
        artistName: [].concat(s.artist || []).join(' / '),
        albumName: s.album || '',
      }));
  }

  return {
    /**
     * @param {{name:string, artists:string[], album:string, durationMs:number}} track
     * @param {{en?: {name:string, artists:string[], album:string}|null, fold?: (s:string)=>string,
     *          sameNames?: boolean, wanted?: () => boolean}} [opts]
     *   en: the track's names in the other language, when known; sameNames: it has no others
     *   wanted: false once the song has been skipped
     * @returns LRCLIB-style record ({ syncedLyrics, source, unsure?, approximate? }) or null.
     *   Timed lyrics only. unsure: it may be another recording; approximate: it surely is.
     */
    async find(track, { en = null, fold, sameNames = false, wanted = () => true } = {}) {
      if (!api || !track?.name || !track.durationMs) return null;
      const durationSec = track.durationMs / 1000;
      const versions = [track, en].filter((v) => v?.name);
      const titles = unique(versions.map((v) => cleanTitle(v.name) || v.name));
      const artists = unique(versions.flatMap((v) => v.artists || []));
      const albums = unique(versions.map((v) => v.album));
      // A live recording runs differently from the studio one, so its own lyrics are looked for.
      const live = versions.some((v) => isLive(v.name, v.album));
      const queries = unique(versions.map((v) => `${mainTitle(v.name) || v.name} ${v.artists?.[0] || ''}${live ? ' Live' : ''}`.trim())).slice(0, 2);
      const fullTitle = (t) => normalize(fold ? fold(cleanTitle(t)) : cleanTitle(t));
      const fullTitles = titles.map(fullTitle);

      const artistMatches = (r) => artists.some((a) => sameArtist(r.artistName, a, fold));
      // "Can't be compared" only means Spotify shows a Latin name ("JJ Lin") for an artist
      // NetEase writes in Chinese (林俊杰). A Latin-named artist there for a Chinese-named
      // one on Spotify is simply someone else — usually a cover.
      const comparable = (r) => artists.some((a) => CJK.test(a)) || !CJK.test(r.artistName);
      const albumMatches = (r) => albums.some((a) => sameTitle(r.albumName, a, fold));
      const titleMatches = (r) =>
        titles.some((t) => sameTitle(r.trackName, t, fold)) &&
        !(BACKING.test(r.trackName) && !BACKING.test(track.name)) &&
        !(COVER.test(r.trackName) && !COVER.test(track.name)) &&
        (live || !isLive(r.trackName));
      const isSame = (r) => isLive(r.trackName, r.albumName) === live;

      const tried = new Set();
      for (const q of queries) {
        const results = await search(q, wanted);
        // How sure the names make us: 2 = artist (or album, when the artist is written in
        // another language) matches; 1 = only the title does, and it is the search's top hit.
        const rated = results
          .map((r, i) => {
            if (!titleMatches(r)) return null;
            if (artistMatches(r)) return { r, sure: 2, album: albumMatches(r) };
            if (comparable(r)) return null; // a different artist
            if (albumMatches(r)) return { r, sure: 2, album: true };
            // Spotify knows the artist under this Latin name only, so a singer with a Chinese
            // name and a song of the same English title is somebody else.
            if (sameNames && !CJK.test(r.trackName)) return null;
            return i === 0 ? { r, sure: 1, album: false } : null;
          })
          .filter(Boolean)
          // Best first: live for live and studio for studio, then the surest names, the same
          // album, and the same subtitle ("Pt. 2").
          .map((c) => ({ ...c, points: 8 * Number(isSame(c.r)) + 2 * c.sure + 2 * Number(c.album) + Number(fullTitles.includes(fullTitle(c.r.trackName))) }))
          .sort((a, b) => b.points - a.points);

        for (const { r, sure } of rated.slice(0, 3)) {
          if (tried.has(r.id)) continue;
          tried.add(r.id);
          const data = await getJson({ types: 'lyric', source: 'netease', id: r.id }, wanted);
          const original = String(data?.lyric || '');
          if (!original.trim() || NO_LYRICS.test(original)) continue;
          const timed = cleanServiceLrc(original);
          const end = lastStampSec(timed);
          if (!timed || end > durationSec + END_SLACK_SEC || end < durationSec * MIN_COVERAGE) continue;
          if (sure < 2 && end < durationSec - TIGHT_TAIL_SEC) continue;
          // A translation shares the original's timestamps; the LRC parser pairs lines by time.
          const translated = cleanServiceLrc(data?.tlyric);
          const record = { syncedLyrics: translated ? `${timed}\n${translated}` : timed, source: 'netease' };
          if (sure < 2) record.unsure = true; // matched on the title alone: maybe someone else's recording
          if (live && !isSame(r)) record.unsure = record.approximate = true; // the studio version of a live song
          return record;
        }
      }
      return null;
    },
  };
}
