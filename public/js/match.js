// Helpers for matching a Spotify track to an LRCLIB record.

/** Lowercase, strip accents and punctuation, collapse spaces. */
export function normalize(s) {
  return String(s || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const VERSION_WORDS =
  'remaster(?:ed)?|version|live|edit|mix|remix|mono|stereo|demo|acoustic|radio|single|deluxe|bonus|recorded|anniversary|session|take';

/**
 * Remove decorations Spotify adds to titles that LRCLIB usually doesn't have:
 * "Song - Remastered 2011", "Song (feat. X)", "Song [Live]".
 */
export function cleanTitle(title) {
  return String(title || '')
    .replace(/\s*[([](?:feat\.?|ft\.?|featuring|with)\s[^)\]]*[)\]]/gi, '')
    .replace(new RegExp(`\\s+-\\s+[^-]*\\b(?:${VERSION_WORDS})\\b.*$`, 'i'), '')
    .replace(new RegExp(`\\s*[([][^)\\]]*\\b(?:${VERSION_WORDS})\\b[^)\\]]*[)\\]]`, 'gi'), '')
    .replace(/\s+/g, ' ')
    .trim();
}

function looselyEqual(a, b, fold) {
  const x = normalize(fold ? fold(String(a || '')) : a);
  const y = normalize(fold ? fold(String(b || '')) : b);
  return Boolean(x && y && (x.includes(y) || y.includes(x)));
}

/**
 * The core of a title: cleanTitle() plus no " - subtitle" and no bracketed parts, so
 * "对等关系 - Equivalence Relation (feat. aMEI)" and "對等關係 (伴奏)" both reduce to the song name.
 */
export function mainTitle(title) {
  const clean = cleanTitle(title);
  const core = clean
    .replace(/\s+[-–—]\s+.*$/, '')
    .replace(/\s*[([（【［][^)\]）】］]*[)\]）】］]/g, '')
    .trim();
  return core || clean;
}

/** Same song name (not just one containing the other): "Home" ≠ "Coming Home". */
export function sameTitle(a, b, fold) {
  const key = (s) => normalize(fold ? fold(mainTitle(String(s || ''))) : mainTitle(s));
  const x = key(a);
  return Boolean(x) && x === key(b);
}

// A live recording runs differently from the studio one, so it needs lyrics of its own.
const LIVE = /\blive\b|现场|現場|演唱[会會]|音[乐樂][会會]/i;

/** Whether a title or album says it is a live recording ("Song - Live", "…演唱會"; not "Live Forever"). */
export function isLive(title, album = '') {
  const name = String(title || '');
  const core = mainTitle(name);
  const at = name.indexOf(core);
  const note = at < 0 ? '' : name.slice(0, at) + name.slice(at + core.length); // what decorates the name
  return LIVE.test(note) || /现场|現場|演唱[会會]|音[乐樂][会會]|[([（][^)\]）]*\blive\b|\blive\s*(?:$|[)\]）]|at\b|in\b|from\b|tour\b|album\b|版)/i.test(String(album || ''));
}

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}ー]+/gu;
// Separators between credited artists ("A & B", "A feat. B", "A、B", "A / B", "A x B"), and
// around another spelling of the name ("JJ Lin (林俊傑)").
const ARTIST_SPLIT = /\s*(?:[&＆、，；;/／+×()（）【】[\]]|\bfeat\.?|\bft\.?|\bfeaturing\b|\bwith\b|\bx\b|\band\b)\s*/i;
// A credit like "Someone (Cover 林俊傑)" names the original artist too: never take it apart.
const COVER_CREDIT = /\bcover|翻唱|原唱|翻自|tribute|karaoke|in the style of|originally/i;

/** One artist name as a comparable key: word order and "The" don't matter; CJK ignores spaces. */
function artistKey(name, fold) {
  const n = normalize(fold ? fold(name) : name);
  if (!n) return '';
  if (CJK_RE.test(n)) return n.replace(/\s+/g, '');
  return n
    .split(' ')
    .filter((w) => w !== 'the')
    .sort()
    .join(' ');
}

/**
 * Credited names in one part of a credit. "Li, Ronghao" (one word each side of a single
 * comma) is one person written surname-first, so it stays whole; otherwise commas
 * separate artists ("Adele, Sam Smith").
 */
function commaNames(part) {
  const pieces = part.split(',').map((p) => p.trim()).filter(Boolean);
  // Only Latin-script names are written surname-first with a comma; CJK names have no
  // inner spaces, so "李荣浩, 张惠妹" is two artists.
  const oneWord = (p) => !/\s/.test(p) && !CJK_RE.test(p);
  if (pieces.length === 2 && pieces.every(oneWord)) return [part];
  return pieces.length > 1 ? pieces : [part];
}

/**
 * A name written in two scripts at once ("G.E.M.邓紫棋", "林俊傑 JJ Lin") as its two spellings.
 * Only when both are real names: "DJ阿福" is not 阿福, nor "HF薛之谦" 薛之谦.
 */
function spellings(name) {
  const cjk = name.match(CJK_RUN) || [];
  if (cjk.length !== 1) return [];
  const latin = name.replace(CJK_RUN, ' ').trim();
  return cjk[0].length >= 2 && latin.replace(/[^\p{L}\p{N}]/gu, '').length >= 3 ? [cjk[0], latin] : [];
}

/** Keys for a credit string: the whole string and each credited artist, in each spelling. */
function artistKeys(credit, fold) {
  const raw = String(credit || '');
  if (COVER_CREDIT.test(raw)) return new Set([artistKey(raw, fold)].filter(Boolean));
  const parts = raw.split(ARTIST_SPLIT).flatMap(commaNames).filter((n) => n.replace(/[^\p{L}\p{N}]/gu, '').length > 1);
  const names = [raw, ...parts];
  return new Set([...names, ...names.flatMap(spellings)].map((n) => artistKey(n, fold)).filter(Boolean));
}

/**
 * Same artist, allowing extra credits, word order and "Last, First": "Ronghao Li" matches
 * "Li, Ronghao & A-Mei" and "Ronghao Li, A-Mei Chang", but "Band" doesn't match
 * "Different Band", "Li" doesn't match "Lily", and "Li, Ronghao" doesn't match
 * "Li, Yuchun" just because they share a surname. A credit in two scripts matches either:
 * "G.E.M.邓紫棋" is both "G.E.M." and "鄧紫棋".
 */
export function sameArtist(a, b, fold) {
  const keys = artistKeys(a, fold);
  for (const k of artistKeys(b, fold)) if (keys.has(k)) return true;
  return false;
}

/**
 * Choose the best LRCLIB search result.
 * Prefers synced lyrics with a duration close to Spotify's; falls back to plain lyrics.
 * @param {object[]} results LRCLIB records
 * @param {{durationSec?:number, artist?:string|string[], title?:string, name?:string,
 *          album?:string|string[], fold?:(s:string)=>string, maxDiff?:number, exact?:boolean}} want
 *   artist/album: any of the given spellings may match
 *   name: the full title as Spotify shows it, to prefer the record that has the same one
 *   fold: applied to both sides before comparing names (e.g. Traditional → Simplified)
 *   maxDiff: tighter duration tolerance in seconds (default 8 for synced, 15 otherwise)
 *   exact: title and album must be the same name, not merely contain each other
 */
export function pickBest(results, { durationSec, artist, title, name = '', album, fold, maxDiff, exact = false } = {}) {
  if (!Array.isArray(results)) return null;
  const diff = (r) => (durationSec && r.duration ? Math.abs(r.duration - durationSec) : 0);
  const plausible = results.filter(
    (r) =>
      r &&
      (r.syncedLyrics || r.plainLyrics || r.instrumental) &&
      (!artist || [].concat(artist).some((a) => sameArtist(r.artistName, a, fold))) &&
      (!title || (exact ? sameTitle(r.trackName, title, fold) : looselyEqual(cleanTitle(r.trackName), cleanTitle(title), fold))) &&
      (!album || [].concat(album).some((a) => (exact ? sameTitle(r.albumName, a, fold) : looselyEqual(r.albumName, a, fold)))),
  );
  // Closest duration wins; word-synced records get a small head start, and records with
  // another subtitle ("Song - Pt. 1" for "Song - Pt. 2") or a live one for a studio one come later.
  const full = (t) => normalize(fold ? fold(cleanTitle(t)) : cleanTitle(t));
  const other = (r) => (name && full(r.trackName) !== full(name) ? 1 : 0) + (name && isLive(r.trackName) !== isLive(name) ? 1 : 0);
  const score = (r) => diff(r) - (r.hasWordSync ? 1.5 : 0) + other(r);
  const byDiff = (a, b) => score(a) - score(b);

  const synced = plausible.filter((r) => r.syncedLyrics && diff(r) <= (maxDiff ?? 8)).sort(byDiff);
  if (synced.length) return synced[0];
  // No timed lyrics: words without times, before "this is an instrumental".
  const rest = plausible.filter((r) => diff(r) <= (maxDiff ?? 15)).sort(byDiff);
  return rest.find((r) => r.plainLyrics && !r.instrumental) || rest[0] || null;
}
