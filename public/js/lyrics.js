// Lyrics lookup via LRCLIB (https://lrclib.net) — free, no API key, CORS-enabled.
// Prefers word-level timing (Lyricsfile) > line-synced LRC > plain text.
import { parseLrc, parseLyricsfile, parsePlain } from './lrc.js';
import { mainTitle, normalize, pickBest } from './match.js';
import { withDeadline } from './net.js';

const CACHE_ROOT = 'lyrics:';
// Bumped whenever matching changes in a way that makes saved results untrustworthy.
const CACHE_VERSION = `${CACHE_ROOT}v4:`;
const CACHE_MAX = 300; // songs; a few KB each, and browsers give a site about 5 MB
const MISS_TTL_MS = 24 * 60 * 60 * 1000; // anything short of timed lyrics is re-checked after a day
const INCOMPLETE_TTL_MS = 10 * 60 * 1000; // a search cut short by an error is retried after 10 min
// Synced lyrics are only trusted as-is when the record is this close in length to Spotify's
// track (LRCLIB's own exact match uses ±2 s). A version a few seconds longer or shorter
// usually has a different intro, so every line is off by about that much for the whole song.
const SAME_LENGTH_SEC = 2;
// Two copies whose lines start this close together (the median line) are timed alike. Real
// copies of a song differ by up to about half a second; badly timed ones by a second or more.
const SAME_TIMING_MS = 600;
// How long the preferred source is waited for once the other one has timed lyrics.
const PREFERRED_WAIT_MS = 1500;
// ...and how long a doubtful match waits for something better before it is shown.
const UNSURE_WAIT_MS = 4000;
const MAX_FAILURES = 2; // failed requests before the rest of a search is given up
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const HAN = /\p{Script=Han}/u;
const KANA_HANGUL = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** Traditional → Simplified, for comparing Chinese names. Loaded only when needed. */
async function loadFold() {
  try {
    return (await import('./t2s.js')).toSimplified;
  } catch {
    return undefined;
  }
}

/** Simplified → Traditional converters, for searching. ~1 MB, so loaded only after a miss. */
async function loadTraditional() {
  try {
    return (await import('./s2t.js')).traditionalConverters;
  } catch {
    return [];
  }
}

class RateLimited extends Error {}
const LATE = Symbol('no answer yet');
const unique = (list) => [...new Set(list.filter(Boolean))];

/** Of two records, the one whose length is closer to `durationSec`. */
function closer(a, b, durationSec) {
  if (!a || !b) return a || b || null;
  return Math.abs(b.duration - durationSec) < Math.abs(a.duration - durationSec) ? b : a;
}

/** Text as comparable characters: one script, no spaces or punctuation. */
const comparable = (text, fold) => normalize(fold ? fold(text) : text).replace(/\s+/g, '');

/** The words of a record, or of a result made from one, as one run of comparable characters. */
function lyricText(x, fold) {
  const text = x?.lines
    ? x.lines.map((l) => l.text).join('\n')
    : String(x?.plainLyrics || x?.syncedLyrics || '').replace(/[[<]\d+:\d+(?:[.:]\d+)?[\]>]/g, '');
  return comparable(text, fold);
}

const GRAM = 5;
function grams(text) {
  const set = new Set();
  for (let i = 0; i + GRAM <= text.length; i++) set.add(text.slice(i, i + GRAM));
  return set;
}

/**
 * Whether two records hold the words of the same song: at least half of the shorter one's
 * 5-character runs appear in the other. Line breaks, punctuation and added translations
 * don't matter, so differently laid-out copies of the same lyrics still match.
 */
export function sameLyrics(a, b, fold) {
  const x = grams(lyricText(a, fold));
  const y = grams(lyricText(b, fold));
  if (!x.size || !y.size) return false;
  const [small, large] = x.size <= y.size ? [x, y] : [y, x];
  let shared = 0;
  for (const g of small) if (large.has(g)) shared++;
  return shared / small.size >= 0.5;
}

/**
 * Pairs up the lines of two copies of the same lyrics, in order: [[line of a, line of b], …].
 * Lines count as the same when they begin alike (copies break lines in different places).
 */
function pairLines(a, b, fold, chars = 5) {
  const keyed = (x) =>
    (x.lines || toResult(x).lines)
      .filter((l) => l.text && l.time !== null)
      .map((line) => ({ line, key: comparable(line.text, fold).slice(0, chars) }))
      .filter((l) => l.key.length >= Math.min(chars, 4));
  const theirs = keyed(b);
  const pairs = [];
  let from = 0;
  for (const mine of keyed(a)) {
    const at = theirs.findIndex((l, i) => i >= from && i < from + 12 && l.key === mine.key);
    if (at < 0) continue;
    pairs.push([mine.line, theirs[at].line]);
    from = at + 1;
  }
  return pairs;
}

/**
 * Whether two copies of the same lyrics start their lines at about the same times.
 * null when too few of their lines can be paired to tell.
 */
export function sameTiming(a, b, fold) {
  const gaps = pairLines(a, b, fold).map(([x, y]) => Math.abs(x.time - y.time)).sort((x, y) => x - y);
  if (!gaps.length) return null;
  return gaps[gaps.length >> 1] <= SAME_TIMING_MS;
}

/** The lines of `result`, with the translations another copy of the same lyrics has for them. */
function addTranslations(result, from, fold) {
  if (result.lines.some((l) => l.translation)) return;
  for (const [line, other] of pairLines(result, from, fold, 200)) if (other.translation) line.translation = other.translation;
}

/**
 * pickBest(), except that a copy whose timing most other copies of that length contradict is
 * passed over: some records have every line a second early or late. `only` limits what may
 * be picked; every copy still has its say.
 */
export function pickTrusted(results, want, only = () => true) {
  if (!Array.isArray(results)) return null;
  const sameLength = (r) => !want.durationSec || !r.duration || Math.abs(r.duration - want.durationSec) <= SAME_LENGTH_SEC;
  let pool = results.filter((r) => r && only(r));
  const first = pickBest(pool, want);
  if (!first?.syncedLyrics || !sameLength(first)) return first;
  const near = results.filter((r) => r?.syncedLyrics && sameLength(r) && pickBest([r], want)).slice(0, 8);
  for (let best = first; best?.syncedLyrics && sameLength(best); best = pickBest(pool, want)) {
    const votes = near.filter((r) => r !== best).map((r) => sameTiming(best, r, want.fold)).filter((v) => v !== null);
    const against = votes.filter((agrees) => !agrees).length;
    if (votes.length < 2 || against * 2 <= votes.length) return best;
    pool = pool.filter((r) => r !== best);
  }
  return first;
}
const withLength = (results) => (Array.isArray(results) ? results.filter((r) => r?.duration) : []);

/**
 * Turn an LRCLIB record (or null) into what the UI renders:
 * { status: 'synced'|'plain'|'instrumental'|'none', lines, wordSynced?, lang? }
 */
export function toResult(record) {
  if (!record) return { status: 'none', lines: [] };
  if (record.instrumental) return { status: 'instrumental', lines: [] };

  if (record.hasWordSync && record.lyricsfile) {
    try {
      const lines = parseLyricsfile(record.lyricsfile);
      if (lines.some((l) => l.text)) {
        return {
          status: 'synced',
          lines,
          // Only call it word-synced if lines really are split into several words.
          wordSynced: lines.some((l) => (l.words?.length ?? 0) > 1),
        };
      }
    } catch (e) {
      console.warn('Lyricsfile parse failed; falling back to LRC', e);
    }
  }
  if (record.syncedLyrics) {
    const lines = parseLrc(record.syncedLyrics);
    if (lines.some((l) => l.text)) {
      return { status: 'synced', lines, wordSynced: lines.some((l) => (l.words?.length ?? 0) > 1) };
    }
  }
  if (record.plainLyrics) return { status: 'plain', lines: parsePlain(record.plainLyrics) };
  return { status: 'none', lines: [] };
}

/** Every key in `storage`, or [] when it can't list them. */
function keysOf(storage) {
  try {
    if (typeof storage?.key === 'function') return Array.from({ length: storage.length }, (_, i) => storage.key(i));
    return storage?.keys?.() ?? [];
  } catch {
    return [];
  }
}

/** Remove saved lyrics: all of them, or all but those whose key starts with `keep`. */
export function clearSavedLyrics(storage, keep = null) {
  for (const key of keysOf(storage)) {
    if (key?.startsWith(CACHE_ROOT) && !(keep && key.startsWith(keep))) storage.removeItem(key);
  }
}

export function createLyricsProvider({
  base = 'https://lrclib.net',
  client = '',
  fetchFn = (...a) => globalThis.fetch(...a),
  storage = globalThis.localStorage,
  now = () => Date.now(),
  wait = (ms) => new Promise((r) => setTimeout(r, ms)),
  timeoutMs = 10_000,
  // Optional second source (NetEase or QQ Music, see netease.js and qq.js):
  // async (track, { en, fold, sameNames, wanted }) → record | null.
  // Asked only when LRCLIB has no timed lyrics for the song.
  backup = null,
  // true: ask `backup` first and use LRCLIB only when it has no timed lyrics.
  // 'cjk': do that only for songs with Chinese/Japanese/Korean names.
  backupFirst = false,
  // Names the set of sources in use, so results saved under another set are looked up again.
  cacheTag = backup ? 'b' : '',
} = {}) {
  // Results saved without the backup source are not reused once there is one (and the
  // other way round), so songs that only had plain lyrics get looked up again.
  const CACHE_PREFIX = cacheTag ? `${CACHE_VERSION}${cacheTag}:` : CACHE_VERSION;
  const CACHE_INDEX = `${CACHE_PREFIX}index`;
  const memory = new Map();
  // Results saved by older versions (some were the wrong song) would otherwise stay forever.
  clearSavedLyrics(storage, CACHE_PREFIX);
  const inflight = new Map(); // track id → lookup in progress (shared by repeat callers)
  const listeners = new Map(); // track id → who to tell when better lyrics turn up
  const generation = new Map(); // track id → bumped by forget(), so older lookups don't save
  let pausedUntil = 0; // after a 429, LRCLIB asks clients to wait (Retry-After)

  async function request(path, params) {
    if (now() < pausedUntil) throw new RateLimited('LRCLIB rate limit: waiting before retrying');
    const url = new URL(path, base);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
    // The deadline covers the response and its body.
    return withDeadline(timeoutMs, async (signal) => {
      const res = await fetchFn(url.toString(), { headers: client ? { 'Lrclib-Client': client } : {}, signal });
      if (res.status === 404) return null;
      if (res.status === 429) {
        const retryAfter = Number(res.headers?.get?.('Retry-After'));
        pausedUntil = now() + (Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 30) * 1000;
        throw new RateLimited('LRCLIB rate limit');
      }
      if (!res.ok) throw new Error(`LRCLIB error ${res.status}`);
      return res.json();
    });
  }

  const hasTimes = (r) => Boolean(r?.syncedLyrics);
  const isWordTimed = (r) => Boolean(r) && toResult(r).wordSynced === true;

  /**
   * One lookup. Returns { record, incomplete, translations?, swap }:
   *   incomplete: an error cut the search short, so better lyrics may still exist and the
   *     result shouldn't be kept for long
   *   translations: another copy of the same lyrics, to take the translated lines from
   *   swap: whether the record is worth replacing what `show` was given earlier
   * `show(record)` is called once as soon as there are timed lyrics worth showing while the
   * search for better ones goes on.
   */
  async function lookup(track, { alternates, wanted, show }) {
    const durationSec = track.durationMs ? Math.round(track.durationMs / 1000) : undefined;
    const sameLength = (r) => Boolean(r?.duration && durationSec && Math.abs(r.duration - durationSec) <= SAME_LENGTH_SEC);
    const namesOf = (v) => [v.name, ...(v.artists || []), v.album || ''].join(' ');

    // A failed request (network, server, rate limit) doesn't end the search at once — the
    // next one may work — but it doesn't go on for ever either. What was found is kept;
    // only if nothing was found is the error reported. Nothing more is asked once the
    // song has been skipped. Each question is asked once, however often it comes up.
    let failure = null;
    let failures = 0;
    let skipped = false; // the song was skipped at some point (it may be back by now)
    const gone = () => skipped || (skipped = !wanted());
    const answers = new Map();
    const req = (path, params) => {
      const key = `${path}?${JSON.stringify(params)}`;
      if (answers.has(key)) return answers.get(key);
      if (failures >= MAX_FAILURES || gone()) return Promise.resolve(null);
      const answer = request(path, params).catch((e) => {
        failure = e;
        failures += e instanceof RateLimited ? MAX_FAILURES : 1;
        return null;
      });
      answers.set(key, answer);
      return answer;
    };
    const exactly = ({ name, artists, album }) => req('/api/get', { track_name: name, artist_name: artists?.[0] || '', album_name: album, duration: durationSec });
    const freely = ({ name, artists }) => req('/api/search', { q: `${mainTitle(name) || name} ${artists?.[0] || ''}`.trim() });

    // Asked under the names as given while the other ones are fetched: it is needed anyway.
    exactly(track);

    // Spotify shows names in the browser's language: 李荣浩 or "Ronghao Li", 林俊傑 or
    // "JJ Lin". `alternates` gives the same track's names in the other language (English
    // for Chinese names, Chinese for Latin ones), so every source can be searched and
    // checked under either. `en` holds them once known.
    let en = null;
    let sameNames = false; // Spotify has no other names for this track
    const askAlternates = async (limitMs) => {
      const other = await withDeadline(limitMs, () => Promise.resolve().then(alternates)).catch(() => null);
      if (!other?.name) return; // no answer: not known (see `cutShort`)
      if (other.name !== track.name || other.artists?.[0] !== track.artists?.[0]) en = other;
      else sameNames = true;
    };
    // Asked up front: names all in Latin letters may still be a Chinese song (an
    // English-language browser), which decides the source that goes first, and every
    // source checks the artist against both spellings. Briefly — it must not hold the
    // lookup up; if it is slow it is asked again later, where it only helps.
    if (alternates) await askAlternates(Math.min(timeoutMs, 2000));
    const names = `${namesOf(track)} ${en ? namesOf(en) : ''}`;
    // Chinese/Japanese/Korean names are where LRCLIB's spelling most often differs from
    // Spotify's: Simplified vs Traditional, or English artist names.
    const localized = CJK.test(names);
    const chinese = HAN.test(names) && !KANA_HANGUL.test(names);
    const fold = localized ? await loadFold() : undefined;

    let backupFailed = false;
    /** Something didn't answer (or wasn't asked any more), so this may not be the last word. */
    const cutShort = () => Boolean(failure) || backupFailed || gone() || Boolean(alternates && !en && !sameNames) || (localized && !fold);
    const hit = (record, more) => ({ record, incomplete: false, ...more });

    // The other source, asked once per set of names. Its errors never fail the lookup.
    let asked = null;
    let askedWithEn = false;
    const askBackup = () => {
      if (asked) return asked;
      askedWithEn = Boolean(en);
      asked = !backup
        ? Promise.resolve(null)
        : Promise.resolve()
            .then(() => backup(track, { en, fold, sameNames, wanted }))
            .catch((e) => {
              console.warn('Backup lyrics lookup failed', e);
              backupFailed = true;
              return null;
            });
      return asked;
    };

    let enough = false; // timed lyrics are in hand: LRCLIB's search can stop

    /**
     * Steps 1–3 for one set of names. Returns { found } for a timed record of the same
     * length, otherwise what else turned up: `far`, a timed record of a different-length
     * version (timing likely off), `words`, a match without times, and `instrumental`.
     */
    async function searchByNames(v) {
      const want = { durationSec, artist: v.artists?.[0] || '', title: mainTitle(v.name) || v.name, name: v.name, fold, exact: true };
      let far = null;
      let words = null;
      let instrumental = null;
      const take = (record) => {
        if (!record) return;
        if (hasTimes(record)) far = closer(far, record, durationSec);
        else if (record.plainLyrics) words ||= record;
        else if (record.instrumental) instrumental ||= record;
      };

      // 1) Exact signature match — the fastest and most accurate path.
      const exact = await exactly(v);
      if (hasTimes(exact) || exact?.instrumental) return { found: exact };
      take(exact); // without times; keep looking for a timed one

      // 2) Structured search with the bare title: Spotify adds notes to titles ("- 電影《…》
      //    主題曲", "- From …") that LRCLIB doesn't have. 3) Free-text search.
      // LRCLIB's search is fuzzy, so every result is checked here: same song name and same
      // artist. A near miss is not shown — another source can still have the song.
      for (const search of [() => req('/api/search', { track_name: want.title, artist_name: want.artist }), () => freely(v)]) {
        if (enough) break;
        const best = pickTrusted(await search(), want);
        if (hasTimes(best) && (!durationSec || !best.duration || sameLength(best))) return { found: best };
        take(best);
      }
      return { far, words, instrumental };
    }

    const viaLrclib = async () => {
      const first = await searchByNames(track);
      if (first.found) return hit(first.found);
      let { far, words, instrumental } = first;

      // 4) The same search under the track's names in the other language; LRCLIB often
      //    files Chinese artists under their English names, or the other way round.
      if (localized && !enough) {
        // Optional extra: never let it hold up the remaining searches.
        if (!en && !sameNames && alternates && wanted()) await askAlternates(Math.min(timeoutMs, 5000));
        if (en) {
          const second = await searchByNames(en);
          if (second.found) return hit(second.found);
          far = closer(far, second.far, durationSec);
          words ||= second.words;
          instrumental ||= second.instrumental;
          // It was asked before the other names were known and found nothing: ask again.
          if (asked && !askedWithEn && !backupFailed && !(await asked)) asked = null;
        }
      }

      // The last searches are looser, so they need the song's length to confirm a match.
      if (durationSec && !enough && failures < MAX_FAILURES) {
        // Spellings to try: as given, and for Chinese also in Simplified and Traditional
        // (Taiwan and Hong Kong forms), since LRCLIB's search treats them as different text.
        // Each "speller" rewrites a string into one script, so related strings stay consistent.
        const spellers = [(x) => x, fold, ...(chinese ? await loadTraditional() : [])].filter(Boolean);
        const spellings = (text) => spellers.map((f) => f(text));
        const artist = unique([track.artists?.[0], en?.artists?.[0]].flatMap((a) => (a ? spellings(a) : [])));

        // 5) Title only, in each spelling — for songs whose artist LRCLIB writes in another
        //    language than the one searched with. Still strict: the song name must be the same
        //    (not merely contained: "Home" ≠ "Coming Home"), the artist must match one of the
        //    known spellings, and the length must be within 2 s. Instrumental records are left
        //    out: here they are more likely a backing track of the song than the song itself.
        const titles = unique([track.name, en?.name].filter(Boolean).flatMap((t) => spellings(mainTitle(t) || t))).slice(0, 4);
        for (const title of titles) {
          if (enough) break;
          const results = withLength(await req('/api/search', { q: title })).filter((r) => !r.instrumental);
          const best = pickTrusted(results, { durationSec, title, artist, fold, maxDiff: SAME_LENGTH_SEC, exact: true });
          if (hasTimes(best)) return hit(best);
          words ||= best;
        }
      }
      if (enough) return { record: null, incomplete: false };

      // Timed lyrics from the other source; then a different-length version's timed lyrics,
      // which beat words without times. A doubtful match doesn't replace LRCLIB's own words.
      const other = await askBackup();
      if (hasTimes(other) && !(other.unsure && (far || words))) return hit(other);
      const record = far || words || other || instrumental;
      if (!record && failure) throw failure;
      return { record, incomplete: cutShort() };
    };

    // Shown while the search goes on (at most one record).
    let shown = null;
    const showNow = (record) => {
      if (shown || !record) return;
      shown = record;
      show(record);
    };
    const done = (result) => {
      const { record } = result;
      if (!shown || !record || record === shown) return { ...result, swap: false };
      // Worth changing what is on the screen only if it says something else, runs
      // differently, or can do more. Two copies of the same thing are not.
      const swap = !sameLyrics(shown, record, fold) || sameTiming(shown, record, fold) === false || (isWordTimed(record) && !isWordTimed(shown));
      return { ...result, swap };
    };

    /**
     * A word-by-word copy of timed lyrics already found, if LRCLIB has one: the same words, of
     * the same length, with its lines at the same times (some start every line a second early).
     */
    const matches = (record, copy) => sameLength(copy) && isWordTimed(copy) && sameLyrics(record, copy, fold) && sameTiming(record, copy, fold) === true;
    const wordTimedCopy = async (record) => {
      for (const v of durationSec ? [track, en].filter(Boolean) : []) {
        const want = { durationSec, artist: unique([track.artists?.[0], en?.artists?.[0]]), title: mainTitle(v.name) || v.name, name: v.name, fold, maxDiff: SAME_LENGTH_SEC, exact: true };
        const best = pickTrusted(await freely(v), want, (r) => r.hasWordSync);
        if (best && matches(record, best)) return best;
      }
      return null;
    };

    if (backup && backupFirst && (backupFirst !== 'cjk' || localized)) {
      // The other source is the one trusted to be the right song, so its timed lyrics win.
      // LRCLIB is searched at the same time: it may be quicker, and it may have a copy that
      // times every word.
      const fromBackup = askBackup();
      const viaRest = viaLrclib();
      viaRest.catch(() => {}); // only reported if it ends up being the answer
      const rest = viaRest.catch(() => null);

      const quicker = await Promise.race([fromBackup.then(() => null), rest]);
      if (hasTimes(quicker?.record) && sameLength(quicker.record)) {
        await Promise.race([fromBackup, wait(PREFERRED_WAIT_MS)]);
        // Still no answer: show LRCLIB's lyrics rather than keep the driver waiting.
        const other = await Promise.race([fromBackup, Promise.resolve(LATE)]);
        if (other === LATE) showNow(quicker.record);
      }
      const other = await fromBackup;
      if (!hasTimes(other)) {
        const result = await viaRest;
        // Without the trusted source's word, ask it again next time.
        return done({ ...result, incomplete: result.incomplete || backupFailed || gone() });
      }
      if (other.unsure) {
        // Matched on the title alone, or another recording of the song: timed lyrics from
        // LRCLIB for a track of this exact length are the safer choice when it has them.
        if ((await Promise.race([rest, wait(UNSURE_WAIT_MS).then(() => LATE)])) === LATE) showNow(other);
        const found = await rest;
        if (found?.record !== other && hasTimes(found?.record) && sameLength(found.record)) return done(found);
        return done(hit(other, { incomplete: Boolean(failure) || gone() }));
      }
      // Its lyrics are in: they can be read while a word-by-word copy is looked for.
      enough = true;
      const found = quicker ?? (await Promise.race([rest, Promise.resolve(null)]));
      if (found?.record && matches(other, found.record)) return done(hit(found.record, { translations: other }));
      showNow(other);
      const copy = await wordTimedCopy(other);
      return done(hit(copy || other, copy ? { translations: other } : { incomplete: Boolean(failure) || gone() }));
    }

    const result = await viaLrclib();
    const { record } = result;
    // Timed by line: show it, and see whether LRCLIB has a copy that times every word.
    if (hasTimes(record) && !record.unsure && !isWordTimed(record) && (sameLength(record) || !record.duration)) {
      showNow(record);
      const copy = await wordTimedCopy(record);
      if (copy) return done(hit(copy, { translations: record }));
      // Not found, or not really answered: then look again another time.
      return done({ ...result, incomplete: result.incomplete || Boolean(failure) || gone() });
    }
    return done(result);
  }

  /** Timed lyrics for this very version are kept; anything less is looked up again some day. */
  function expired(entry) {
    const final = entry.status === 'synced' && !entry.approximate;
    const ttl = entry.incomplete ? INCOMPLETE_TTL_MS : final ? Infinity : MISS_TTL_MS;
    return Number.isFinite(ttl) && !(now() - (entry.checkedAt || 0) < ttl);
  }

  function readCache(id) {
    try {
      const raw = storage?.getItem(CACHE_PREFIX + id);
      return raw ? JSON.parse(raw) : undefined;
    } catch {
      return undefined;
    }
  }

  function writeCache(id, result) {
    if (!storage) return;
    let index;
    try {
      index = JSON.parse(storage.getItem(CACHE_INDEX) || '[]').filter((k) => k !== id);
    } catch {
      index = [];
    }
    index.push(id);
    const value = JSON.stringify(result);
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        while (index.length > CACHE_MAX) storage.removeItem(CACHE_PREFIX + index.shift());
        storage.setItem(CACHE_PREFIX + id, value);
        storage.setItem(CACHE_INDEX, JSON.stringify(index));
        return;
      } catch {
        // Storage full: drop the oldest half and retry.
        const drop = index.splice(0, Math.max(1, Math.floor((index.length - 1) / 2)));
        for (const k of drop) storage.removeItem(CACHE_PREFIX + k);
      }
    }
  }

  return {
    /**
     * The song's lyrics: as soon as there are any worth showing.
     * @param {{id:string,name:string,artists:string[],album:string,durationMs:number}} track
     * @param {{alternates?: () => Promise<{name:string,artists:string[],album:string}|null>,
     *          onBetter?: (result:object) => void, wanted?: () => boolean}} [opts]
     *   alternates: the same track's names in the other language (English for Chinese names,
     *     Chinese for Latin ones)
     *   onBetter: called at most once, later, when clearly better lyrics were found after all
     *     (word by word, or the right words or times)
     *   wanted: false once the song has been skipped, so nothing more is asked for it
     */
    async get(track, { alternates, onBetter, wanted } = {}) {
      if (onBetter) listeners.set(track.id, onBetter);
      const known = memory.get(track.id) ?? readCache(track.id);
      if (known?.status && !expired(known)) {
        memory.set(track.id, known);
        return known;
      }
      // One lookup per track at a time: switching away and back shares it, so an older
      // lookup can't finish later and overwrite a newer result.
      if (!inflight.has(track.id)) {
        const running = this.search(track, { alternates, wanted }).finally(() => {
          if (inflight.get(track.id) === running) inflight.delete(track.id);
        });
        inflight.set(track.id, running);
      }
      return inflight.get(track.id);
    },

    /** The uncached lookup behind get(). Better lyrics that turn up later go to get()'s `onBetter`. */
    search(track, { alternates, wanted = () => true } = {}) {
      const startedAs = generation.get(track.id) || 0;
      const durationSec = track.durationMs ? Math.round(track.durationMs / 1000) : 0;
      const entryFor = async ({ record, incomplete, translations }) => {
        const result = toResult(record);
        if (record) result.source = record.source || 'lrclib'; // shown in the Debug section
        // Lyrics of a version of a different length, or of another recording: timing is probably off.
        const otherLength = durationSec && record?.duration && Math.abs(record.duration - durationSec) > SAME_LENGTH_SEC;
        if (result.status === 'synced' && (otherLength || record.approximate)) result.approximate = true;
        if (translations) addTranslations(result, toResult(translations), await loadFold());
        const final = result.status === 'synced' && !result.approximate && !incomplete;
        return final ? result : { ...result, checkedAt: now(), ...(incomplete ? { incomplete: true } : {}) };
      };
      // forget() (the Retry button) during the lookup makes its results out of date.
      const current = () => (generation.get(track.id) || 0) === startedAs;
      const save = (entry) => {
        if (!current()) return;
        memory.set(track.id, entry);
        writeCache(track.id, entry);
      };
      return new Promise((resolve, reject) => {
        let early = null;
        // Shown for now; saved as incomplete until the search is over.
        const show = (record) => {
          early = entryFor({ record, incomplete: true }).then((entry) => {
            save(entry);
            resolve(entry);
          });
        };
        lookup(track, { alternates, wanted, show })
          .then(async (found) => {
            const entry = await entryFor(found);
            await early;
            // Of a song skipped half-way only what is certain is kept.
            if (wanted() || !entry.incomplete) save(entry);
            if (!early) resolve(entry);
            else if (found.swap && current()) listeners.get(track.id)?.(entry);
          })
          .catch((e) => {
            if (early) console.warn('The search for better lyrics failed', e);
            reject(e); // (no effect once something has been shown)
          });
      });
    },

    forget(trackId) {
      memory.delete(trackId);
      inflight.delete(trackId);
      generation.set(trackId, (generation.get(trackId) || 0) + 1);
      try {
        storage?.removeItem(CACHE_PREFIX + trackId);
      } catch {
        /* ignore */
      }
    },
  };
}
