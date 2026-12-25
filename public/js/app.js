import { CONFIG } from './config.js';
import { AuthError, createAuth, redirectUriFor } from './auth.js';
import { ApiError, AuthRequiredError, RateLimitError, createSpotify } from './spotify.js';
import { createAhead } from './ahead.js';
import { clearSavedLyrics, createLyricsProvider } from './lyrics.js';
import { createQQLyrics } from './qq.js';
import { createNeteaseLyrics } from './netease.js';
import { NUDGES_KEY, createNudger } from './nudge.js';
import { createEmptyGuard } from './empty.js';
import { EVENTS_KEY, createEventLog } from './events.js';
import { buildReport, reportId, sendReport } from './report.js';
import { PlaybackSync } from './sync.js';
import { findActiveIndex, withIntro } from './lrc.js';
import { guessLang, lineSegments, segmentProgress } from './karaoke.js';
import { analyzeCover, themeFromColor } from './color.js';
import { initTheme } from './theme.js';
import { isTeslaBrowser } from './sun.js';
import { applyI18n, resolveLang, setLang, t } from './i18n.js';
import { LIMITS, loadSettings, saveSettings } from './settings.js';
import { createDemo } from './demo.js';
import { isPersistent, storage } from './storage.js';

const $ = (id) => document.getElementById(id);
const root = document.documentElement;
const els = {
  setup: $('screen-setup'),
  login: $('screen-login'),
  player: $('screen-player'),
  cover: $('cover'),
  coverPlaceholder: $('cover-placeholder'),
  title: $('title'),
  artist: $('artist'),
  themeBtn: $('btn-theme'),
  seekbar: $('seekbar'),
  barFill: $('bar-fill'),
  barThumb: $('bar-thumb'),
  seekBubble: $('seek-bubble'),
  tPos: $('t-pos'),
  tDur: $('t-dur'),
  play: $('btn-play'),
  prev: $('btn-prev'),
  next: $('btn-next'),
  lyrics: $('lyrics'),
  status: $('status'),
  statusTitle: $('status-title'),
  statusText: $('status-text'),
  statusRetry: $('status-retry'),
  recenter: $('recenter'),
  conn: $('conn'),
  toast: $('toast'),
  menu: $('menu'),
  syncLabel: $('sync-label'),
  fontRange: $('font-range'),
  fontValue: $('font-value'),
  gapRange: $('gap-range'),
  gapValue: $('gap-value'),
  offsetValue: $('offset-value'),
  artA: $('art-a'),
  artB: $('art-b'),
};

const DEMO = new URLSearchParams(location.search).has('demo');
const KEY_CLIENT_ID = 'spotify:client_id';
const TOOLBAR_OFFSET_STEP = 250;

const settings = loadSettings(storage);
// Decides which of Spotify's (late, noisy) position reports to follow; see sync.js.
const HAS_CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const KEY_CHANGE_TIMES = 'sync:change_times';
const KEY_PLAYER_DELAYS = 'sync:player_delays';
const clock = new PlaybackSync({
  onUnsure: () => state.nudger?.ask(), // something was done on the player: ask it to report
  changeTimes: DEMO ? [] : readTimes(KEY_CHANGE_TIMES),
  onChangeTime: (list) => !DEMO && storage.setItem(KEY_CHANGE_TIMES, JSON.stringify(list)),
});

// What this player's timing has looked like before (see sync.js).
function readTimes(key) {
  try {
    const list = JSON.parse(storage.getItem(key));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}
// These are used by the first poll, which boot() starts while this module is still being
// evaluated, so they must be declared up here, above the call to boot().
const emptyGuard = createEmptyGuard();
// Notable happenings, saved so they can be read back later in the Debug section.
const events = createEventLog({ storage: DEMO ? null : storage });
const NUDGE_OFF_MS = 10 * 60_000; // how long requests to the player stay off after one seemed to do harm
// Left behind by earlier versions.
for (const key of ['sync:late_starts', 'sync:report_delays']) storage.removeItem(key);

// Counters for the Debug section in settings.
const stats = { polls: 0, failed: 0, limited: 0, lastWaitSec: 0, lastError: null, lastPb: null, lastControl: null, lastMeasure: null, empties: 0, blamed: 0 };
const state = {
  player: null,
  lyricsProvider: null,
  ahead: null, // fetches the next song's lyrics early (ahead.js)
  auth: null,
  active: false,
  type: null,
  isPlaying: false,
  track: null,
  lyrics: { status: 'idle', lines: [] }, // what is shown (possibly converted to Simplified)
  lyricsRaw: null, // what LRCLIB returned
  lines: [], // displayed lines (synced: with intro break)
  segs: [], // per line: karaoke segments
  segEls: [], // per line: segment <span>s
  lineEls: [],
  activeIndex: -2,
  activeEl: null,
  gapStep: -1,
  kLine: -1, // line whose karaoke state is currently painted
  kCursor: 0,
  kLastT: 0,
  followPausedUntil: 0,
  pollTimer: 0,
  pollSeq: 0,
  failures: 0,
  heard: false, // Spotify has answered at least once
  refused: false, // ...that this account may not use the Spotify app
  lyricsSeq: 0,
  lyricsTimer: 0, // the next automatic try after a failed lookup
  lyricsTries: 0,
  scrub: null, // the seek bar being dragged: { frac, cancel }
  lastSecond: -1,
  running: false,
  artFront: null,
  loginMessage: null,
  accountName: null, // the Spotify account this app is signed in to
};

let theme;
let t2s = null; // lazily loaded Traditional → Simplified converter (js/t2s.js)
let t2sLoading = null;
let t2sTimer = 0; // the next try after it failed to load
let t2sRetryMs = 3000;
// Full layout once the window is clearly wide (e.g. the car browser in full screen,
// ~16:10); anything narrower (the browser beside Tesla's driving view, phones) is compact.
// (Declared up here: boot() below runs before the rest of the module is evaluated.)
const WIDE_WINDOW = '(min-aspect-ratio: 29/20) and (min-width: 1000px)';
let wideWindow = null;
let toastTimer = 0;

// ---------- boot ----------
// boot() is called at the very end of this file, once everything above it is set up: it
// starts the first poll straight away, which touches variables declared all over the file.

async function boot() {
  theme = initTheme({ onChange: updateThemeChrome, storage });
  setLang(resolveLang(settings.lang, navigator.languages || [navigator.language]));
  applyI18n();
  applySettings();
  bindUi();

  if (DEMO) {
    // ?demo&lag=5 reports every change 5 s late (and behind), like a car's Spotify.
    const lagSec = Number(new URLSearchParams(location.search).get('lag'));
    const demo = createDemo({
      reportLagMs: Number.isFinite(lagSec) && lagSec > 0 ? lagSec * 1000 : 0,
      quiet: new URLSearchParams(location.search).has('quiet'),
      unreachable: new URLSearchParams(location.search).has('unreachable'),
      listed: new URLSearchParams(location.search).has('listed'),
    });
    state.player = demo.player;
    // ?nudge tries the re-report experiment against the demo's simulated car.
    if (new URLSearchParams(location.search).has('nudge')) {
      state.nudger = createNudger({
        player: state.player,
        storage: null,
        onSent: () => clock.noteNudge(),
        onAnswer: useAnswer,
        onDisturbed: () => clock.noteDisturbance(),
        onUnreachable: (why) => events.add(`can't reach the player (${why}): requests off 5 min`),
        onInactive: (summary) => events.add(`player inactive (${summary}): nothing sent`),
      });
    }
    state.lyricsProvider = demo.lyrics;
    document.body.classList.add('is-demo');
    $('menu-logout').hidden = true;
    $('menu-exit-demo').hidden = false;
    showScreen('player');
    renderAllText();
    startPolling();
    return;
  }

  const redirectUri = redirectUriFor(location);
  const clientId = (CONFIG.spotifyClientId || storage.getItem(KEY_CLIENT_ID) || '').trim();
  const clientIdEditable = !CONFIG.spotifyClientId;
  $('change-client').hidden = !clientIdEditable;
  $('menu-client').hidden = !clientIdEditable;

  if (!clientId) {
    $('redirect-uri').textContent = redirectUri;
    showScreen('setup');
    return;
  }

  state.auth = createAuth({ clientId, redirectUri, scopes: CONFIG.scopes, storage });
  try {
    if (await state.auth.handleRedirect(location.href)) history.replaceState(null, '', redirectUri);
  } catch (e) {
    history.replaceState(null, '', redirectUri);
    // An old address opened again (from the history, say) is no reason to log in again.
    if (!state.auth.isLoggedIn()) return showLogin(authMessage(e));
  }

  if (!state.auth.isLoggedIn()) {
    showLogin();
    return;
  }

  state.player = createSpotify({ auth: state.auth });
  state.nudger = createNudger({
    player: state.player,
    storage,
    onSent: () => clock.noteNudge(),
    onAnswer: useAnswer,
    onDisturbed: () => clock.noteDisturbance(),
    onUnreachable: (why) => events.add(`can't reach the player (${why}): requests off 5 min`),
    onInactive: (summary) => events.add(`player inactive (${summary}): nothing sent`),
  });
  clock.playerDelay = state.nudger.usualLateMs(); // as measured on earlier drives
  // Other lyric sources, in order: QQ Music (your own relay, if set), then NetEase.
  const others = [
    CONFIG.lyricsRelay && createQQLyrics({ relay: CONFIG.lyricsRelay }),
    CONFIG.neteaseApi && createNeteaseLyrics({ api: CONFIG.neteaseApi }),
  ].filter(Boolean);
  state.lyricsProvider = createLyricsProvider({
    base: CONFIG.lrclibBase,
    client: CONFIG.lrclibClient,
    storage,
    backup: others.length ? (track, opts) => firstTimed(others, track, opts) : null,
    backupFirst: CONFIG.chineseSourcesFirst ? 'cjk' : false,
    cacheTag: `${CONFIG.lyricsRelay ? 'q' : ''}${CONFIG.neteaseApi ? 'n' : ''}${CONFIG.chineseSourcesFirst ? '1' : ''}v6`,
  });
  state.ahead = createAhead({
    player: state.player,
    getLyrics: (track, opts) => state.lyricsProvider.get(track, { alternates: otherNames(track, { queued: true }), ...opts }),
  });
  showScreen('player');
  renderAllText();
  startPolling();
  if (!isPersistent) toast(t('storage.notSaved'));
  // Shown on the "Nothing playing" screen: in a Tesla, the car's Spotify may be signed in
  // to a different account than this app, and then nothing ever shows up here.
  state.player
    .profile()
    .then((name) => {
      state.accountName = name;
      renderAccount();
      renderStatus();
    })
    .catch(() => {});
}

/** The player answered a request to report: that times this song, and adds to what is usual. */
function useAnswer(pb, lateMs) {
  clock.applyAnswer(pb, lateMs);
  clock.playerDelay = state.nudger.usualLateMs();
}

function authMessage(e) {
  if (e instanceof AuthError) {
    if (e.code === 'access_denied') return t('err.loginCancelled');
    if (e.code === 'state_mismatch') return t('err.loginState');
    return t('err.loginFailed', { msg: e.code || e.message });
  }
  return t('err.generic', { msg: e.message });
}

function showScreen(name) {
  $('load-failed').hidden = true; // (see index.html)
  els.setup.hidden = name !== 'setup';
  els.login.hidden = name !== 'login';
  els.player.hidden = name !== 'player';
}

function showLogin(message) {
  stopPolling();
  if (els.menu.open) els.menu.close(); // it would lie on top of the login
  state.loginMessage = message || null;
  const err = $('login-error');
  err.hidden = !message;
  err.textContent = message || '';
  showScreen('login');
}

// ---------- settings ----------

function applyLayout() {
  if (!wideWindow && globalThis.matchMedia) {
    wideWindow = matchMedia(WIDE_WINDOW);
    wideWindow.addEventListener?.('change', applyLayout);
  }
  const layout = settings.layout === 'auto' ? (wideWindow?.matches ? 'full' : 'compact') : settings.layout;
  if (root.dataset.layout === layout) return;
  root.dataset.layout = layout;
  requestAnimationFrame(() => scrollToActive(false));
}

function applySettings() {
  // In Tesla's browser the car's own media card has play/skip, so Compact hides ours.
  if (isTeslaBrowser()) root.dataset.browser = 'tesla';
  applyLayout();
  root.style.setProperty('--font-scale', String(settings.fontScale));
  root.style.setProperty('--line-gap', String(settings.lineGap));
  root.dataset.align = settings.align;
  root.dataset.hl = settings.highlight;
  root.dataset.bg = settings.background;
  root.dataset.karaoke = settings.karaoke ? 'on' : 'off';
  root.dataset.translation = settings.translation ? 'on' : 'off';
  renderSyncLabel();
  syncPanel();
  // Size and alignment change line positions, so re-center the active line.
  requestAnimationFrame(() => scrollToActive(false));
}

function updateSetting(key, value) {
  settings[key] = value;
  saveSettings(settings, storage);
  if (key === 'simplified') refreshLyricsPresentation();
  if (key === 'lang') {
    setLang(resolveLang(value, navigator.languages || [navigator.language]));
    applyI18n();
    renderAllText();
  }
  applySettings();
}

function syncPanel() {
  els.fontRange.value = String(Math.round(settings.fontScale * 100));
  els.fontValue.textContent = `${Math.round(settings.fontScale * 100)}%`;
  if (els.gapRange) els.gapRange.value = String(Math.round(settings.lineGap * 100));
  if (els.gapValue) els.gapValue.textContent = `${Math.round(settings.lineGap * 100)}%`;
  els.offsetValue.textContent = formatOffset(settings.offsetMs, true);
  for (const group of document.querySelectorAll('[data-setting]')) {
    const key = group.dataset.setting;
    const current = key === 'theme' ? theme?.pref : settings[key];
    for (const b of group.querySelectorAll('[data-value]')) b.setAttribute('aria-pressed', String(b.dataset.value === current));
  }
  for (const input of document.querySelectorAll('[data-setting-bool]')) input.checked = Boolean(settings[input.dataset.settingBool]);
}

/** Toolbar shows a compact signed value; the tooltip spells it out. */
function renderSyncLabel() {
  const ms = settings.offsetMs;
  els.syncLabel.textContent = ms ? formatOffset(ms, true) : t('sync.inSync');
  $('sync-reset').title = ms ? `${formatOffset(ms)} · ${t('sync.resetTitle')}` : t('sync.resetTitle');
}

function formatOffset(ms, signed = false) {
  if (!ms) return signed ? '0.0s' : t('sync.inSync');
  const s = (Math.abs(ms) / 1000).toFixed(2).replace(/0$/, '');
  if (signed) return `${ms > 0 ? '+' : '−'}${s}s`;
  return ms > 0 ? t('sync.earlier', { s }) : t('sync.later', { s });
}

function changeFont(delta, { quiet = false } = {}) {
  const next = Math.round(Math.min(LIMITS.fontScale[1], Math.max(LIMITS.fontScale[0], settings.fontScale + delta)) * 100) / 100;
  updateSetting('fontScale', next);
  if (!quiet) toast(t('toast.textSize', { n: Math.round(next * 100) }));
}

function changeOffset(delta) {
  updateSetting('offsetMs', Math.max(LIMITS.offsetMs[0], Math.min(LIMITS.offsetMs[1], settings.offsetMs + delta)));
}

// ---------- polling ----------

function startPolling() {
  if (state.running) return;
  state.running = true;
  poll();
  requestAnimationFrame(frame);
}

function stopPolling() {
  state.running = false;
  state.pollSeq++;
  clearTimeout(state.pollTimer);
}

async function poll() {
  if (!state.running) return;
  clearTimeout(state.pollTimer);
  const seq = ++state.pollSeq;
  let delay;
  try {
    // While a song is being kept through empty replies, one request per poll is enough.
    const pb = await state.player.nowPlaying({ secondOpinion: !emptyGuard.holding() });
    if (seq !== state.pollSeq) return; // superseded by a newer poll
    stats.polls++;
    stats.lastPb = pb;
    state.failures = 0;
    setConnection(true);
    const first = !state.heard;
    state.heard = true; // Spotify has answered: "Nothing playing" can be believed
    state.refused = false;
    applyPlayback(pb);
    if (first) renderTrackText();
    delay = nextDelay();
  } catch (e) {
    if (seq !== state.pollSeq) return;
    // Spotify sometimes refuses a good login for a moment. Only ask for a new one when it is
    // really gone, or when this goes on.
    if (e instanceof AuthRequiredError && (!state.auth?.isLoggedIn() || state.failures >= 5)) {
      showLogin(t('err.sessionEnded'));
      return;
    }
    console.warn('Poll failed', e);
    if (e instanceof RateLimitError) {
      stats.limited++;
      stats.lastWaitSec = e.retryAfterSec;
      events.add(`Spotify turned the app away for ${e.retryAfterSec} s`);
    } else {
      stats.failed++;
      stats.lastError = String(e?.message || e).slice(0, 60);
      events.add(`poll failed: ${stats.lastError}`);
    }
    state.failures++;
    // The account isn't on the list of the Spotify app this site uses. Waiting won't help,
    // so say so; keep asking now and then, in case it gets added.
    state.refused = e instanceof ApiError && e.status === 403 && !state.track;
    setConnection(state.refused, { busy: e instanceof RateLimitError });
    if (state.refused) {
      renderStatus();
      renderTrackText();
    }
    // Back off, but not for long: while waiting the app can't see a song change.
    delay = e instanceof RateLimitError ? e.retryAfterSec * 1000 : state.refused ? 15_000 : Math.min(8000, 1000 * 2 ** (state.failures - 1));
  }
  state.pollTimer = setTimeout(poll, delay);
}

function nextDelay() {
  const { pollMs } = CONFIG;
  if (document.hidden) return pollMs.hidden;
  if (!state.track) return pollMs.idle;
  if (!state.isPlaying) return pollMs.paused;
  // Poll just after the song should end so the next song's lyrics show up promptly. (Once:
  // from then on at the usual pace, or Spotify turns the app away.)
  const left = clock.remaining();
  return left > 0 ? Math.max(500, Math.min(pollMs.playing, left + 400)) : pollMs.playing;
}

function pollSoon(ms = 500) {
  clearTimeout(state.pollTimer);
  state.pollTimer = setTimeout(poll, ms);
}

function setConnection(ok, { busy = false } = {}) {
  const text = busy ? 'conn.busy' : 'conn.reconnecting';
  els.conn.dataset.i18n = text; // (so it changes with the language)
  els.conn.textContent = t(text);
  // Only complain after a couple of failures; a single blip isn't worth a banner.
  els.conn.hidden = ok || (!busy && state.failures < 2);
}

function applyPlayback(pb) {
  // Spotify says nothing is playing, but a song is on screen: don't believe it while the
  // song could still be running (see empty.js). The song stays and the lyrics keep going
  // on our own clock. (An advert is a real change, not an empty reply.)
  if (!pb.track && state.track && pb.type !== 'ad') {
    const verdict = emptyGuard.empty({ remainingMs: clock.remaining(), sinceCommandMs: state.nudger?.sinceSent() ?? Infinity });
    if (verdict.first) {
      stats.empties++;
      events.add(`Spotify: nothing playing (${pb.active ? 'no item' : 'empty'}) - keeping song ${Math.round(Math.min(clock.remaining(), 720_000) / 1000) || 8} s`);
      // What does Spotify say about the devices at this moment? (For the report: it tells
      // whether the player dropped off Spotify by itself or after a request of ours.)
      state.player.playerReachable?.().then(
        (reach) => events.add(`devices: ${reach.summary}`),
        () => {},
      );
      // It began right after we asked the player to report: stop asking for a while.
      if (verdict.blamed) {
        stats.blamed++;
        // (If Spotify said why — it can't reach the player — they are off already.) Not for
        // long: it may be chance, and the song stays on the screen in any case.
        if (!state.nudger?.suspendedFor()) {
          state.nudger?.suspend(NUDGE_OFF_MS);
          events.add('...right after a request to the player: requests off 10 min');
        }
      }
    }
    if (verdict.hold) return;
    events.add('song over or still nothing: cleared');
  } else {
    if (emptyGuard.holding()) events.add('song is back');
    emptyGuard.ok();
  }
  if (pb.via) events.add('first endpoint empty, second had the song');
  const wasType = state.type;
  state.active = pb.active;
  state.type = pb.type;
  state.isPlaying = pb.isPlaying;

  const track = pb.track;
  const changed = (track?.id ?? null) !== (state.track?.id ?? null);
  if (changed) setTrack(track);
  else if (!track && pb.type !== wasType) renderTrackText(); // "Not playing" ↔ "Advertisement"

  if (track) {
    clock.report({
      trackId: track.id,
      progressMs: pb.progressMs,
      sampledAt: pb.sampledAt,
      uncertaintyMs: pb.uncertaintyMs,
      isPlaying: pb.isPlaying,
      durationMs: track.durationMs,
    });
    // Right after a tap on play or pause Spotify still describes the moment before; the
    // clock knows better.
    state.isPlaying = clock.playing;
    // Ask the player to report afresh after each song change, and time its answers (nudge.js).
    if (changed) state.nudger?.trackStarted(track, { changeMs: clock.start?.changeMs ?? null, addedMs: clock.offset, reply: pb });
    else state.nudger?.report(pb);
    if (state.isPlaying) state.ahead?.tick({ remainingMs: clock.remaining(), settled: !['loading', 'error'].includes(state.lyrics.status) && !state.lyricsTimer });
  } else {
    clock.stop();
  }
  renderPlayState();
  renderStatus();
}

// ---------- track, artwork, lyrics ----------

function setTrack(track) {
  const ready = state.ahead?.trackChanged(track?.id);
  events.add(track ? `song: ${track.name.slice(0, 26)}${ready ? ' (lyrics were ready)' : ''}` : 'no song');
  endScrub();
  state.track = track;
  state.lastSecond = -1;
  renderTrackText();
  els.tDur.textContent = formatTime(track?.durationMs ?? 0);
  // The animation loop only runs the bar while something plays, so reset it here.
  els.tPos.textContent = formatTime(0);
  els.barFill.style.transform = 'scaleX(0)';
  els.barThumb.style.transform = 'translateX(0%)';
  els.seekbar.setAttribute('aria-valuenow', '0');

  if (track?.image) {
    els.cover.src = track.image;
    els.cover.alt = track.album || '';
    els.cover.hidden = false;
    els.coverPlaceholder.hidden = true;
  } else {
    els.cover.removeAttribute('src');
    els.cover.hidden = true;
    els.coverPlaceholder.hidden = false;
  }
  updateArtwork(track);
  loadLyrics(track);
}

function renderTrackText() {
  const track = state.track;
  // (With the lyrics, once they are in: they tell a Japanese song with a kanji-only title.)
  const convert = track && wantsSimplified([...trackTexts(track), ...(state.lyricsRaw?.lines || []).map((l) => l.text)]);
  if (convert && !t2s) loadT2S().then((m) => m && state.track === track && renderTrackText());
  const show = (text) => (convert && t2s ? t2s.toSimplified(text) : text);
  const name = track ? show(track.name) : '';
  const artists = track ? track.artists.map(show) : [];

  // (Blank until Spotify has answered: it isn't known yet whether something is playing.)
  els.title.textContent = track ? name : state.type === 'ad' ? t('player.ad') : state.heard ? t('player.notPlaying') : '';
  els.artist.textContent = artists.join(', ');
  const lang = track ? guessLang([track.name, ...track.artists]) : '';
  for (const el of [els.title, els.artist]) {
    if (lang) el.lang = lang;
    else el.removeAttribute('lang');
  }
  document.title = track ? `${name} · ${artists[0] ?? ''}` : t('app.title');
}

// ---------- Traditional → Simplified Chinese ----------

function loadT2S() {
  t2sLoading ||= import('./t2s.js')
    .then((m) => (t2s = m))
    .catch((e) => {
      console.warn('Chinese converter failed to load', e);
      t2sLoading = null;
      // Weak signal, most likely. Try again in a while, less and less often, and convert
      // what is on the screen once it arrives.
      clearTimeout(t2sTimer);
      t2sTimer = setTimeout(() => loadT2S().then((m) => m && refreshLyricsPresentation()), t2sRetryMs);
      t2sRetryMs = Math.min(60_000, t2sRetryMs * 2);
      return null;
    });
  return t2sLoading;
}

function trackTexts(track) {
  return track ? [track.name, ...track.artists, track.album || ''] : [];
}

/**
 * Convert only Chinese: guessLang says 'zh-CN' for Han text without kana or hangul.
 * Japanese and Korean also use Han characters and must not be converted, so the
 * decision looks at the title, artists and lyrics together.
 */
function wantsSimplified(texts) {
  return settings.simplified && guessLang(texts) === 'zh-CN';
}

/** What to display for a lyrics result: converted to Simplified when that applies. */
async function presentLyrics(raw, track) {
  const lines = raw?.lines || [];
  const texts = lines.map((l) => `${l.text} ${l.translation || ''}`);
  if (!lines.length || !wantsSimplified([...trackTexts(track), ...texts])) return raw;
  const mod = await loadT2S();
  if (!mod) return raw;
  const converted = mod.simplifyLines(lines);
  const changed = converted.some((l, i) => l.text !== lines[i].text || l.translation !== lines[i].translation);
  return changed ? { ...raw, lines: converted } : raw;
}

/** Re-apply (or undo) the conversion after the setting changes. */
async function refreshLyricsPresentation() {
  renderTrackText();
  const track = state.track;
  const raw = state.lyricsRaw;
  if (!raw || !track) return;
  const shown = await presentLyrics(raw, track);
  if (state.track === track && state.lyricsRaw === raw) setLyrics(shown);
}

async function updateArtwork(track) {
  const style = root.style;
  const { rgb, backdrop } = await analyzeCover(track ? track.imageMedium || track.image : null);
  if (track !== state.track) return; // track changed while the image loaded
  setBackdropImage(backdrop);
  const vars = ['--cover-dark', '--cover-dark-deep', '--cover-light', '--cover-light-deep', '--cover-accent-dark', '--cover-accent-light'];
  if (!rgb) {
    for (const k of vars) style.removeProperty(k);
  } else {
    const c = themeFromColor(rgb);
    const values = [c.dark, c.darkDeep, c.light, c.lightDeep, c.accentDark, c.accentLight];
    vars.forEach((k, i) => (values[i] ? style.setProperty(k, values[i]) : style.removeProperty(k)));
  }
  updateThemeChrome();
}

/** Cross-fade the (pre-blurred) cover behind everything. */
function setBackdropImage(dataUrl) {
  const next = state.artFront === els.artA ? els.artB : els.artA;
  if (dataUrl) {
    next.style.backgroundImage = `url("${dataUrl}")`;
    next.classList.add('show');
  }
  state.artFront?.classList.remove('show');
  state.artFront = dataUrl ? next : null;
}

function updateThemeChrome() {
  // Match the browser UI colour to the page background.
  const bg = getComputedStyle(root).getPropertyValue('--bg').trim();
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', bg || '#121212');
  // The toggle shows the current mode; its label says what tapping it does.
  const dark = root.dataset.theme === 'dark';
  const label = t(dark ? 'aria.toLight' : 'aria.toDark');
  els.themeBtn?.querySelector('use')?.setAttribute('href', dark ? '#i-moon' : '#i-sun');
  els.themeBtn?.setAttribute('aria-label', label);
  if (els.themeBtn) els.themeBtn.title = label;
  syncPanel();
}

// When a lookup failed, or an error cut it short, it is repeated while the song plays, so
// nobody has to tap "Try again" at the wheel.
const LYRICS_RETRY_MS = [5000, 10_000, 20_000, 40_000]; // then every 40 s
const LYRICS_RANK = { none: 0, plain: 1, instrumental: 2, synced: 3 };
const lyricsRank = (result) => LYRICS_RANK[result?.status] ?? -1;

function lookAgainLater(track, maxTries) {
  if (state.lyricsTries >= maxTries) return;
  const wait = LYRICS_RETRY_MS[Math.min(state.lyricsTries, LYRICS_RETRY_MS.length - 1)];
  state.lyricsTries++;
  state.lyricsTimer = setTimeout(() => lookAgain(track), wait);
}

function noMoreTries() {
  clearTimeout(state.lyricsTimer);
  state.lyricsTimer = 0;
}

function lookAgain(track) {
  if (!track || state.track !== track) return;
  state.lyricsProvider.forget?.(track.id); // a cut-short result is otherwise kept for a while
  loadLyrics(track, { again: true });
}

/**
 * Spotify shows names in the browser's language. The lyric sources may file the song under
 * the other one, so its names are also asked for in English (when the artist is shown in
 * Chinese/Japanese/Korean) or in Chinese (when shown in Latin letters: "JJ Lin").
 */
function otherNames(track, opts) {
  if (!state.player.namesIn || track.isLocal) return undefined;
  return () => state.player.namesIn(track.id, HAS_CJK.test(track.artists?.[0] || track.name) ? 'en' : 'zh-TW', opts);
}

/** Look up a song's lyrics and show them. `again`: a repeat in the background. */
async function loadLyrics(track, { again = false } = {}) {
  noMoreTries();
  const seq = ++state.lyricsSeq;
  if (!again) {
    state.lyricsTries = 0;
    state.lyricsRaw = null;
    const idle = !track ? 'idle' : track.isEpisode ? 'episode' : null;
    setLyrics({ status: idle || 'loading', lines: [] });
    if (idle) return;
  }
  try {
    const result = await state.lyricsProvider.get(track, {
      alternates: otherNames(track),
      wanted: () => state.track?.id === track.id,
      onBetter: (better) => showBetter(better, track),
    });
    const shown = await presentLyrics(result, track);
    if (seq !== state.lyricsSeq) return;
    // An error on the way may have hidden better lyrics than these.
    if (result.incomplete && lyricsRank(result) < LYRICS_RANK.instrumental) lookAgainLater(track, 4);
    // A repeat only replaces what is on the screen with something better.
    if (again && lyricsRank(result) <= lyricsRank(state.lyricsRaw)) return renderStatus();
    state.lyricsRaw = result;
    setLyrics(shown);
    // Lyrics from a different-length version of the song: say so, since their timing is
    // baked in and no amount of syncing with Spotify can fix it.
    if (result.approximate) toast(t('toast.approxTiming'), 7000);
    // Lyrics can reveal a Japanese song with a kanji-only title; re-check the title.
    if (state.lyricsRaw.lines?.length) renderTrackText();
  } catch (e) {
    console.warn('Lyrics lookup failed', e);
    if (seq !== state.lyricsSeq) return;
    lookAgainLater(track, 10);
    if (again) renderStatus();
    else setLyrics({ status: 'error', lines: [] });
  }
}

/**
 * Better lyrics turned up while others are showing: a copy that times every word, or the
 * right words after all. Change over without losing the place — unless someone is reading
 * elsewhere in them, in which case they are only used from the next play on.
 */
async function showBetter(result, track) {
  const shown = await presentLyrics(result, track);
  if (state.track?.id !== track.id || state.followPausedUntil) return;
  noMoreTries();
  state.lyricsRaw = result;
  setLyrics(shown);
  renderTrackText();
}

function setLyrics(result) {
  state.lyrics = result;
  state.lines = result.status === 'synced' ? withIntro(result.lines) : result.lines;
  state.activeIndex = -2;
  state.activeEl = null;
  state.gapStep = -1;
  state.kLine = -1;
  state.followPausedUntil = 0;
  els.recenter.hidden = true;
  renderLyrics();
  renderStatus();
  els.lyrics.scrollTop = 0;
  // Straight to the current line, rather than scrolling there from the top.
  if (result.status === 'synced' && state.track) setActive(findActiveIndex(state.lines, clock.position() + settings.offsetMs), { smooth: false });
}

function renderLyrics() {
  const synced = state.lyrics.status === 'synced';
  const plain = state.lyrics.status === 'plain';
  els.lyrics.classList.toggle('is-synced', synced);
  els.lyrics.classList.toggle('is-plain', plain);
  const lang = guessLang(state.lines.map((l) => l.text));
  if (lang) els.lyrics.lang = lang;
  else els.lyrics.removeAttribute('lang');

  const frag = document.createDocumentFragment();
  state.segs = [];
  state.segEls = [];
  state.lineEls = state.lines.map((line, i) => {
    const div = document.createElement('div');
    div.className = 'line';
    if (line.text === '') {
      if (synced) {
        div.dataset.i = String(i);
        div.classList.add('gap');
        div.setAttribute('aria-label', t('status.instrumental'));
        div.innerHTML = '<span class="dots"><i></i><i></i><i></i></span>';
      } else {
        div.classList.add('spacer');
      }
    } else if (synced) {
      div.dataset.i = String(i);
      const segs = lineSegments(line, state.lines[i + 1]?.time);
      // The character fill is only shown where the lyrics really time each word. A line
      // with just a start time is highlighted as a whole instead of guessing.
      const wordTimed = (line.words?.length ?? 0) > 1;
      if (!wordTimed) div.classList.add('whole');
      const main = document.createElement('span');
      main.className = 'main';
      state.segEls[i] = segs.map((seg) => {
        const span = document.createElement('span');
        span.className = 'w';
        span.textContent = seg.text;
        main.append(span);
        return span;
      });
      state.segs[i] = wordTimed ? segs : null;
      div.append(main);
      if (line.translation) {
        const tr = document.createElement('span');
        tr.className = 'tr';
        tr.textContent = line.translation;
        const trLang = guessLang([line.translation]);
        tr.lang = trLang || 'en';
        div.append(tr);
      }
    } else {
      div.textContent = line.text;
    }
    frag.append(div);
    return div;
  });
  els.lyrics.replaceChildren(frag);
}

function renderStatus() {
  let title = '';
  let text = '';
  let retry = false;
  const s = state.lyrics.status;

  const connecting = !state.track && !state.heard && !state.refused;
  if (!state.track) {
    if (connecting) {
      title = t('status.connecting');
    } else if (state.refused) {
      title = t('status.refused');
      text = t('status.refusedText');
    } else if (state.type === 'ad') {
      title = t('player.ad');
      text = t('status.adText');
    } else {
      title = t('status.nothing');
      text = t('status.nothingText');
      if (state.accountName) text += ` ${t('status.nothingAccount', { name: state.accountName })}`;
    }
  } else if (s === 'episode') {
    title = t('status.podcast');
    text = t('status.podcastText');
  } else if (s === 'loading') {
    title = t('status.loading');
  } else if (s === 'none') {
    // Part of the search failed: it may still turn up, and is looked for again.
    title = t('status.none');
    text = t(state.lyricsTimer ? 'status.noneYet' : 'status.noneText');
    retry = Boolean(state.lyrics.incomplete);
  } else if (s === 'instrumental') {
    title = t('status.instrumental');
    text = t('status.instrumentalText');
  } else if (s === 'error') {
    title = t('status.error');
    text = t('status.errorText');
    retry = true;
  }

  els.status.hidden = !title;
  els.status.classList.toggle('loading', connecting || (s === 'loading' && Boolean(state.track)));
  els.statusTitle.textContent = title;
  els.statusText.textContent = text;
  els.statusText.hidden = !text;
  els.statusRetry.hidden = !retry;
}

function renderPlayState() {
  const playing = state.isPlaying;
  els.play.setAttribute('aria-label', t(playing ? 'aria.pause' : 'aria.play'));
  els.play.querySelector('use').setAttribute('href', playing ? '#i-pause' : '#i-play');
  document.body.classList.toggle('is-paused', !playing);
}

/** Re-render every piece of dynamic text (after a language change). */
function renderAllText() {
  renderTrackText();
  renderStatus();
  renderPlayState();
  renderSyncLabel();
  updateThemeChrome();
  if (state.loginMessage) $('login-error').textContent = state.loginMessage;
  for (const el of els.lyrics.querySelectorAll('.gap')) el.setAttribute('aria-label', t('status.instrumental'));
}

// ---------- animation loop ----------

function frame() {
  if (!state.running) return;
  requestAnimationFrame(frame);
  if (!state.track) return;

  const pos = clock.position();
  const dur = state.track.durationMs || 1;
  // The bar shows the song's position, or the finger's while it is being dragged.
  const barMs = state.scrub && !state.scrub.cancel ? state.scrub.frac * dur : pos;
  const frac = Math.min(1, barMs / dur);
  els.barFill.style.transform = `scaleX(${frac})`;
  els.barThumb.style.transform = `translateX(${frac * 100}%)`;
  const sec = Math.floor(barMs / 1000);
  if (sec !== state.lastSecond) {
    state.lastSecond = sec;
    els.tPos.textContent = formatTime(barMs);
    els.seekbar.setAttribute('aria-valuenow', String(Math.round(frac * 100)));
    els.seekbar.setAttribute('aria-valuetext', formatTime(barMs));
  }

  if (state.lyrics.status !== 'synced') return;
  // (While paused nothing moves on, so whoever is reading elsewhere is left in peace.)
  if (state.followPausedUntil && state.isPlaying && performance.now() >= state.followPausedUntil) resumeFollow();

  const tNow = pos + settings.offsetMs;
  const idx = findActiveIndex(state.lines, tNow);
  if (idx !== state.activeIndex) setActive(idx);
  if (idx < 0) return;

  const line = state.lines[idx];
  if (line.text === '') updateGap(idx, tNow, dur);
  else if (settings.karaoke) updateKaraoke(idx, tNow);
}

/** Paint the character-by-character fill of the active line. */
function updateKaraoke(idx, tNow) {
  const segs = state.segs[idx];
  const spans = state.segEls[idx];
  if (!segs || !spans) return;
  if (state.kLine !== idx || tNow < state.kLastT - 30) {
    // New line, or time went backwards (seek / clock correction): start over.
    for (const s of spans) {
      s.classList.remove('done');
      s.style.removeProperty('--p');
    }
    state.kLine = idx;
    state.kCursor = 0;
  }
  state.kLastT = tNow;
  while (state.kCursor < segs.length && tNow >= segs[state.kCursor].end) {
    const span = spans[state.kCursor];
    span.classList.add('done');
    span.style.removeProperty('--p');
    state.kCursor++;
  }
  const c = state.kCursor;
  if (c < segs.length && tNow > segs[c].start) {
    spans[c].style.setProperty('--p', segmentProgress(segs[c], tNow).toFixed(3));
  }
}

/** Fill the "• • •" dots during an instrumental break. */
function updateGap(idx, tNow, dur) {
  const line = state.lines[idx];
  const end = state.lines[idx + 1]?.time ?? dur;
  const step = Math.min(3, Math.floor(((tNow - line.time) / Math.max(1, end - line.time)) * 3) + 1);
  if (step !== state.gapStep && state.activeEl) {
    state.gapStep = step;
    state.activeEl.dataset.step = String(step);
  }
}

function setActive(idx, { smooth = true } = {}) {
  state.activeIndex = idx;
  state.gapStep = -1;
  state.lineEls.forEach((el, i) => {
    const d = Math.abs(i - idx);
    el.classList.toggle('active', i === idx);
    el.classList.toggle('past', i < idx);
    if (d >= 1 && d <= 3) el.dataset.d = String(d);
    else delete el.dataset.d;
    if (i !== idx) delete el.dataset.step;
  });
  state.activeEl = state.lineEls[idx] || null;
  if (!state.followPausedUntil) scrollToActive(smooth);
}

function scrollToActive(smooth) {
  if (state.lyrics.status !== 'synced' || state.followPausedUntil) return;
  const box = els.lyrics;
  const el = state.activeEl;
  const top = el ? el.offsetTop + el.offsetHeight / 2 - box.clientHeight * 0.42 : 0;
  box.scrollTo({ top: Math.max(0, top), behavior: smooth ? 'smooth' : 'auto' });
}

function pauseFollow() {
  if (state.lyrics.status !== 'synced') return;
  state.followPausedUntil = performance.now() + 6000;
  els.recenter.hidden = false;
}

function resumeFollow() {
  state.followPausedUntil = 0;
  els.recenter.hidden = true;
  scrollToActive(true);
}

/** The first source with timed lyrics; else any plain lyrics found. One failing doesn't stop the rest. */
async function firstTimed(sources, track, opts) {
  let plain = null;
  let failure = null;
  for (const source of sources) {
    try {
      const record = await source.find(track, opts);
      if (record?.syncedLyrics) return record;
      plain ||= record;
    } catch (e) {
      failure = e;
    }
  }
  if (!plain && failure) throw failure;
  return plain;
}

// ---------- controls ----------

/**
 * Send the player a command. `show` displays its effect at once, before Spotify confirms
 * it, and may return a function that takes that back: it is called when the command fails,
 * because then nothing changed on the player and the music goes on as before.
 */
async function control(action, show, confirmAfterMs = 600) {
  // A poll in flight, or about to start, would report the state from before this action
  // and briefly undo what is shown, so drop it. Polling goes on after the action.
  state.pollSeq++;
  clearTimeout(state.pollTimer);
  state.nudger?.expectReport();
  const takeBack = show?.();
  renderPlayState();
  try {
    await action();
    stats.lastControl = { at: Date.now(), ok: true };
  } catch (e) {
    takeBack?.();
    renderPlayState();
    stats.lastControl = { at: Date.now(), ok: false, msg: `${e?.status ?? ''} ${e?.message || e}`.trim().slice(0, 70) };
    events.add(`control failed: ${stats.lastControl.msg}`);
    reportControlError(e);
  } finally {
    state.nudger?.expectReport();
    pollSoon(confirmAfterMs);
  }
}

function reportControlError(e) {
  console.warn('Control failed', e);
  if (e instanceof AuthRequiredError && !state.auth?.isLoggedIn()) return showLogin(t('err.sessionEnded'));
  if (e instanceof RateLimitError) return toast(t('toast.busy'));
  if (e instanceof ApiError && e.status === 403) {
    // Usually something that can't be done just now (no previous song, already paused).
    return toast(t(/premium/i.test(`${e.reason} ${e.message}`) ? 'toast.premium' : 'toast.notAccepted'));
  }
  // "Not found": with a song on the screen the player is there, Spotify just can't reach it.
  if (e instanceof ApiError && e.status === 404) return toast(t(state.track ? 'toast.cantReach' : 'toast.noDevice'), 5000);
  toast(t('toast.unreachable'));
}

function togglePlay() {
  if (!state.player) return;
  const playing = !state.isPlaying;
  control(
    () => (playing ? state.player.play() : state.player.pause()),
    () => {
      state.isPlaying = playing;
      const undo = clock.setPlaying(playing);
      return () => {
        state.isPlaying = !playing;
        undo();
      };
    },
  );
}

function seekTo(ms) {
  if (!state.track) return;
  const target = Math.max(0, Math.min(ms, state.track.durationMs - 500));
  state.followPausedUntil = 0;
  els.recenter.hidden = true;
  // The tapped line is shown at once and held until Spotify confirms it (see sync.js).
  control(
    () => state.player.seek(target),
    () => {
      const pending = clock.seek(target);
      return () => clock.cancelSeek(pending); // only this seek: a newer tap keeps its own hold
    },
    900,
  );
}

// The part of the lyrics where lines are clear enough to be tapped (see the fade in styles.css).
const TAP_BAND = [0.08, 0.88];

// ---------- dragging the seek bar ----------

// Letting go this far above or below the bar cancels, so a mistaken touch needn't move the song.
const SCRUB_CANCEL_PX = 70;

function scrubTo(e) {
  const r = els.seekbar.getBoundingClientRect();
  const frac = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
  const cancel = e.clientY < r.top - SCRUB_CANCEL_PX || e.clientY > r.bottom + SCRUB_CANCEL_PX;
  state.scrub = { frac, cancel };
  els.seekbar.classList.toggle('dragging', !cancel);
  els.seekBubble.hidden = cancel;
  els.seekBubble.textContent = formatTime(frac * state.track.durationMs);
  // Keep the bubble inside the bar's ends.
  els.seekBubble.style.left = `clamp(34px, ${frac * 100}%, calc(100% - 34px))`;
}

function endScrub() {
  state.scrub = null;
  els.seekbar.classList.remove('dragging');
  els.seekBubble.hidden = true;
}

function skip(dir) {
  if (!state.player) return;
  // Spotify hears about a skip from this page at once, unlike one on the car's controls.
  // (The demo's fake player is the "car", so there it counts as a car skip.)
  if (!DEMO) clock.expectChange();
  control(() => (dir > 0 ? state.player.next() : state.player.previous()), null, 400);
}

function toast(message, durationMs = 2600) {
  // The settings sheet lies above everything else in the page, so with it open the message
  // has to be inside it to be seen.
  const home = els.menu.open ? els.menu : document.body;
  if (els.toast.parentNode !== home) home.append(els.toast);
  els.toast.textContent = message;
  els.toast.hidden = false;
  els.toast.classList.remove('show');
  void els.toast.offsetWidth; // restart the transition
  els.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.classList.remove('show');
    toastTimer = setTimeout(() => (els.toast.hidden = true), 300);
  }, durationMs);
}

function bindUi() {
  els.play.addEventListener('click', togglePlay);
  els.themeBtn?.addEventListener('click', () => theme.toggle());
  els.prev.addEventListener('click', () => skip(-1));
  els.next.addEventListener('click', () => skip(1));
  $('font-down').addEventListener('click', () => changeFont(-0.1));
  $('font-up').addEventListener('click', () => changeFont(0.1));
  $('sync-earlier').addEventListener('click', () => changeOffset(TOOLBAR_OFFSET_STEP));
  $('sync-later').addEventListener('click', () => changeOffset(-TOOLBAR_OFFSET_STEP));
  $('sync-reset').addEventListener('click', () => updateSetting('offsetMs', 0));
  els.statusRetry.addEventListener('click', () => {
    if (!state.track) return;
    state.lyricsProvider.forget?.(state.track.id);
    loadLyrics(state.track);
  });
  els.recenter.addEventListener('click', resumeFollow);

  // Tap a line to jump there.
  els.lyrics.addEventListener('click', (e) => {
    const el = e.target.closest('.line[data-i]');
    if (!el || state.lyrics.status !== 'synced') return;
    // Lines fade out towards the seek bar and the buttons. A finger that lands there was
    // meant for those, not for a line that can hardly be seen.
    const box = els.lyrics.getBoundingClientRect();
    const y = (e.clientY - box.top) / box.height;
    if (y < TAP_BAND[0] || y > TAP_BAND[1]) return;
    const line = state.lines[Number(el.dataset.i)];
    if (line) seekTo(line.time - settings.offsetMs + 10);
  });
  // Let the user scroll freely; auto-follow resumes after a few seconds.
  for (const type of ['wheel', 'touchmove']) els.lyrics.addEventListener(type, pauseFollow, { passive: true });

  // Seek bar: tap to jump there, or drag along it and let go.
  els.seekbar.addEventListener('pointerdown', (e) => {
    if (!state.track || e.button > 0) return;
    els.seekbar.setPointerCapture?.(e.pointerId);
    scrubTo(e);
  });
  els.seekbar.addEventListener('pointermove', (e) => state.scrub && scrubTo(e));
  els.seekbar.addEventListener('pointerup', () => {
    const scrub = state.scrub;
    if (!scrub) return;
    endScrub();
    if (!scrub.cancel) seekTo(scrub.frac * state.track.durationMs);
  });
  els.seekbar.addEventListener('pointercancel', endScrub);
  els.seekbar.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      e.stopPropagation();
      seekTo(clock.position() + (e.key === 'ArrowRight' ? 5000 : -5000));
    }
  });

  // Full screen (where the browser allows it), toggled from the settings sheet.
  const fs = $('fullscreen-toggle');
  if (document.fullscreenEnabled) {
    $('fullscreen-row').hidden = false;
    fs.addEventListener('change', () => {
      if (!fs.checked) document.exitFullscreen?.().catch(() => {});
      else root.requestFullscreen().catch(() => {
        fs.checked = false;
        toast(t('toast.noFullscreen'));
      });
    });
    document.addEventListener('fullscreenchange', () => (fs.checked = Boolean(document.fullscreenElement)));
  }

  // Settings sheet.
  $('btn-menu').addEventListener('click', () => {
    syncPanel();
    renderAccount();
    els.menu.showModal();
  });
  $('check-connection')?.addEventListener('click', checkConnection);
  const reportBtn = $('btn-report');
  if (reportBtn) {
    reportBtn.hidden = !CONFIG.reportTopic || DEMO;
    reportBtn.addEventListener('click', reportProblem);
  }
  $('measure-delay')?.addEventListener('click', () => {
    els.menu.close(); // so the lyrics can be seen falling into place
    syncNow();
  });
  // Debug readout: refreshed every second while it is open.
  let debugTimer = null;
  $('debug')?.addEventListener('toggle', (e) => {
    clearInterval(debugTimer);
    if (!e.target.open) return;
    renderDebug();
    e.target.scrollIntoView(); // so the whole readout is on screen for a photo
    debugTimer = setInterval(() => (els.menu.open ? renderDebug() : null), 1000);
  });
  els.menu.addEventListener('click', (e) => {
    if (e.target === els.menu) els.menu.close(); // tap outside the sheet
  });
  els.menu.addEventListener('close', () => document.body.append(els.toast));
  els.fontRange.addEventListener('input', () => updateSetting('fontScale', Number(els.fontRange.value) / 100));
  els.gapRange?.addEventListener('input', () => updateSetting('lineGap', Number(els.gapRange.value) / 100));
  for (const b of document.querySelectorAll('[data-gap-step]')) {
    b.addEventListener('click', () => {
      const next = Math.round((settings.lineGap + Number(b.dataset.gapStep)) * 100) / 100;
      updateSetting('lineGap', Math.min(LIMITS.lineGap[1], Math.max(LIMITS.lineGap[0], next)));
    });
  }
  for (const b of document.querySelectorAll('[data-font-step]')) {
    b.addEventListener('click', () => changeFont(Number(b.dataset.fontStep), { quiet: true }));
  }
  for (const b of document.querySelectorAll('[data-offset-step]')) {
    b.addEventListener('click', () => changeOffset(Number(b.dataset.offsetStep)));
  }
  $('offset-reset').addEventListener('click', () => updateSetting('offsetMs', 0));
  for (const group of document.querySelectorAll('[data-setting]')) {
    group.addEventListener('click', (e) => {
      const b = e.target.closest('[data-value]');
      if (!b) return;
      const key = group.dataset.setting;
      if (key === 'theme') {
        theme.set(b.dataset.value);
        syncPanel();
      } else {
        updateSetting(key, b.dataset.value);
      }
    });
  }
  for (const input of document.querySelectorAll('[data-setting-bool]')) {
    input.addEventListener('change', () => updateSetting(input.dataset.settingBool, input.checked));
  }
  // What was played stays behind in the logs and the saved lyrics: take it along, so the
  // next person's problem report doesn't mention it.
  const signOut = () => {
    state.running = false;
    state.auth?.logout();
    clearSavedLyrics(storage);
    for (const key of [EVENTS_KEY, NUDGES_KEY]) storage.removeItem(key);
  };
  $('menu-logout').addEventListener('click', () => {
    signOut();
    location.reload();
  });
  $('menu-exit-demo').addEventListener('click', () => location.assign(location.pathname));
  // The Client ID is 32 characters to type again, so a stray tap mustn't remove it.
  for (const id of ['menu-client', 'change-client']) {
    confirmTwice($(id), () => t('settings.changeClientSure'), () => {
      signOut();
      storage.removeItem(KEY_CLIENT_ID);
      location.assign(location.pathname);
    });
  }

  // Login + setup.
  $('login').addEventListener('click', () => state.auth?.login().catch((e) => showLogin(authMessage(e))));
  $('copy-redirect').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('redirect-uri').textContent);
      toast(t('toast.copied'));
    } catch {
      getSelection().selectAllChildren($('redirect-uri'));
    }
  });
  $('client-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const id = $('client-id').value.trim();
    const err = $('client-error');
    if (!/^[0-9a-f]{32}$/i.test(id)) {
      err.textContent = t('setup.invalid');
      err.hidden = false;
      return;
    }
    storage.setItem(KEY_CLIENT_ID, id);
    location.assign(location.pathname);
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.running) pollSoon(0);
  });
  // Back online: catch up at once instead of waiting for the next try.
  window.addEventListener('online', () => {
    if (!state.running) return;
    pollSoon(0);
    if (state.lyrics.status === 'error') lookAgain(state.track);
  });
  window.addEventListener('resize', () => scrollToActive(false));

  // Keyboard shortcuts (handy on a laptop).
  document.addEventListener('keydown', (e) => {
    if (els.player.hidden || els.menu.open || e.target.closest('input, textarea')) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return; // the browser's own: back, zoom…
    const onSlider = e.target.closest('[role="slider"]');
    if (e.key === ' ') {
      if (e.target.closest('button, [role="slider"]')) return; // the focused control handles Space
      e.preventDefault();
      togglePlay();
    } else if (e.key === 'ArrowRight' && !onSlider) e.repeat || skip(1);
    else if (e.key === 'ArrowLeft' && !onSlider) e.repeat || skip(-1);
    else if (e.key === '+' || e.key === '=') changeFont(0.1);
    else if (e.key === '-') changeFont(-0.1);
    else if (e.key === ']') changeOffset(100);
    else if (e.key === '[') changeOffset(-100);
  });
}

/** `action` runs on a second tap; the first one makes the button ask for it, for a few seconds. */
function confirmTwice(button, question, action) {
  let timer = 0;
  let label = '';
  button.addEventListener('click', () => {
    if (timer) return action();
    label = button.textContent;
    button.textContent = question();
    timer = setTimeout(() => {
      timer = 0;
      button.textContent = label;
    }, 4000);
  });
}

function renderAccount() {
  const el = $('account-name');
  if (el) el.textContent = state.accountName || '—';
}

/** Settings → "Check Spotify connection": show what Spotify itself reports for this account. */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Sync now: put the lyrics exactly on the song. Pause from here: the player stops and
 * reports the exact position it stopped at (a paused position can't be late). Resume, and
 * the lyrics run from that position from the moment the resume was sent. It also shows
 * how far behind Spotify's position was (the lateness of the player's last report).
 */
async function syncNow() {
  if (measuring) return;
  if (!state.player || !state.track || !state.isPlaying || DEMO) return toast(t('toast.measureNeedsPlaying'));
  measuring = true;
  const trackId = state.track.id;
  // No polls meanwhile: they would see the pause and move the timeline.
  state.pollSeq++;
  clearTimeout(state.pollTimer);
  let paused = false;
  try {
    const sent = performance.now();
    await state.player.pause();
    paused = true;
    const expected = clock.spotifyPosition((sent + performance.now()) / 2);
    let pb = null;
    for (let i = 0; i < 8; i++) {
      await sleep(350);
      pb = await state.player.nowPlaying();
      if (pb.track?.id !== trackId) throw new Error('the song changed');
      if (!pb.isPlaying) break;
    }
    if (!pb || pb.isPlaying) throw new Error('the player did not pause');
    const measured = Math.round(pb.progressMs - expected);
    const resumeSent = performance.now();
    await state.player.play();
    paused = false;
    clock.anchor(pb.progressMs, (resumeSent + performance.now()) / 2);
    state.nudger?.expectReport();
    state.isPlaying = true;
    const list = [...readTimes(KEY_PLAYER_DELAYS), measured].filter((v) => Number.isFinite(v)).slice(-5);
    storage.setItem(KEY_PLAYER_DELAYS, JSON.stringify(list));
    stats.lastMeasure = { at: Date.now(), measured };
    toast(t('toast.measured', { secs: (measured / 1000).toFixed(1) }), 5000);
  } catch (e) {
    if (e instanceof AuthRequiredError) return showLogin(t('err.sessionEnded'));
    stats.lastMeasure = { at: Date.now(), error: String(e?.message || e).slice(0, 60) };
    toast(t('toast.measureFailed', { msg: e?.message || String(e) }), 5000);
    if (paused) await state.player.play().catch(() => {});
  } finally {
    measuring = false;
    pollSoon(300);
    renderDebug();
  }
}
let measuring = false;

/** The numbers behind the lyric timing, as plain text to read out (English only). */
function renderDebug() {
  const box = $('debug-report');
  if (box) box.textContent = debugLines().join('\n');
}

/**
 * Report a problem: send the debug numbers, the saved events and the last songs to where
 * they are filed as an issue (see report.js). One tap, no typing.
 */
let reporting = false;
async function reportProblem() {
  if (reporting) return;
  reporting = true;
  const id = reportId();
  toast(t('toast.reportSending'));
  try {
    await sendReport({ topic: CONFIG.reportTopic, id, text: buildReport(debugLines({ songs: 8, eventCount: 14 }), { id }) });
    events.add(`report ${id} sent`);
    toast(t('toast.reportSent', { id }), 5000);
  } catch (e) {
    toast(t('toast.reportFailed', { msg: e?.name === 'AbortError' ? 'timed out' : e?.message || String(e) }), 6000);
  } finally {
    reporting = false;
  }
}

/** The debug readout as lines. `songs` / `eventCount`: how many of each to list. */
function debugLines({ songs = 3, eventCount = 6 } = {}) {
  const sec = (ms, sign = false) => {
    if (ms == null) return '–';
    const v = (ms / 1000).toFixed(1).replace(/^-0\.0$/, '0.0');
    return `${sign && Number(v) > 0 ? '+' : ''}${v}`;
  };
  const list = (arr, sign) => (arr.length ? arr.map((ms) => sec(ms, sign)).join(' ') : 'none');
  const clockTime = (ms) => `${Math.floor(ms / 60000)}:${((ms % 60000) / 1000).toFixed(1).padStart(4, '0')}`;
  const d = clock.debug();
  const pb = stats.lastPb;
  const n = state.nudger?.summary();
  const version = new URL(import.meta.url).searchParams.get('v') || 'local';
  const ly = state.lyricsRaw || state.lyrics;
  // Kept short enough to fit one screen in the car, so one photo shows everything.
  const lyricsFrom = `${ly?.source || ly?.status || '–'}${ly?.status === 'synced' ? (ly.wordSynced ? ' word' : ' line') : ly?.source ? ` ${ly.status}` : ''}`;
  const control = stats.lastControl ? (stats.lastControl.ok ? 'ok' : `FAILED ${stats.lastControl.msg}`) : 'none';
  const lines = [
    `v${version.slice(0, 7)} · ${isTeslaBrowser() ? 'Tesla' : 'other'}${DEMO ? ' · demo' : ''} · ${state.track ? state.track.name.slice(0, 24) : 'no song'} · ${state.isPlaying ? 'playing' : 'paused'} · ${lyricsFrom}`,
    `Lyrics ${clockTime(d.lyricsMs)} = Spotify ${clockTime(Math.max(0, d.spotifyMs))} ${sec(d.addedMs, true)} · set by ${d.setBy}${d.holdingSeek ? ' · holding tap' : ''}${settings.offsetMs ? ` · offset setting ${sec(settings.offsetMs, true)}` : ''}`,
    `Replies ${list(d.residualsMs, true)} · took ${pb?.uncertaintyMs != null ? Math.round(pb.uncertaintyMs * 2) : '–'} ms · slow ${d.ignoredReplies}`,
    `Song ${d.startedByPlayer ? 'started on player' : 'first seen/started here'} · change ${sec(d.changeMs)} · moves ${d.steps.length ? d.steps.map((x) => `${sec(x.deltaMs, true)}@${clockTime(x.atMs)}${x.kept ? '(kept)' : ''}${x.lateMs != null ? `(report ${sec(x.lateMs)} late)` : ''}`).join(' ') : 'none'}`,
    `Sync button found Spotify behind by [${list(readTimes(KEY_PLAYER_DELAYS))}]${stats.lastMeasure?.error ? ` failed: ${stats.lastMeasure.error}` : ''} · usual change ${sec(d.usualChangeMs)} [${list(d.changeTimes)}]`,
    `Polls ${stats.polls} ok / ${stats.failed} failed / ${stats.limited} limited${stats.lastError ? ` (${stats.lastError})` : ''} · empty ${stats.empties}${stats.blamed ? ` (${stats.blamed} right after a request)` : ''}${emptyGuard.holding() ? ' · KEEPING SONG' : ''} · control ${control}`,
    state.nudger?.suspendedFor() ? `Requests to the player are OFF for ${state.nudger.suspendedFor()} more min: one was refused, or playback vanished after one` : null,
    n ? `Nudge songs ${n.sent} · answered ${n.answered} · timed ${n.timed} · reports were late by [${list(n.lateMs)}]${n.failed ? ` · failed ${n.failed} (${n.lastError})` : ''}` : 'Nudge off',
    // Shown only when the car's browser isn't recognised, so the detection can be fixed.
    isTeslaBrowser() ? null : `UA ${navigator.userAgent.replace(/^Mozilla\/5\.0 /, '').slice(0, 110)} · touch ${navigator.maxTouchPoints ?? '?'} · window ${innerWidth}x${innerHeight} of ${screen.width}x${screen.height}`,
  ];
  if (n?.songs.length) {
    lines.push('Songs: change · added at start · answer: Spotify moved, report was late by');
    for (const e of n.songs.slice(0, songs)) {
      const answer = e.answered ? `${sec(e.shiftMs, true)}, ${e.lateMs == null ? 'not timed' : sec(e.lateMs)}` : e.error ? 'failed' : e.inactive ? 'player inactive' : !e.sent ? 'not sent' : e.answered === false ? 'no answer' : 'waiting';
      lines.push(`${e.track.slice(0, 16).padEnd(16)} ${sec(e.changeMs)} · ${sec(e.addedMs, true)} · ${answer}${e.tries > 1 ? ` (${e.tries} sent)` : ''}`);
    }
  }
  const recent = events.lines(eventCount);
  if (recent.length) lines.push('Events (newest first):', ...recent);
  return lines.filter((l) => l !== null);
}

async function checkConnection() {
  const box = $('connection-report');
  if (!box || !state.player?.connectionInfo) return;
  const para = (text, cls) => {
    const p = document.createElement('p');
    p.textContent = text; // names come from Spotify: always plain text, never HTML
    if (cls) p.className = cls;
    return p;
  };
  box.hidden = false;
  box.replaceChildren(para(t('conn.checking')));
  try {
    const info = await state.player.connectionInfo();
    if (info.account) {
      state.accountName = info.account;
      renderAccount();
    }
    const nodes = [];
    if (info.account) nodes.push(para(t('conn.account', { name: info.account })));
    nodes.push(
      para(
        info.nowPlaying
          ? `${t('conn.nowPlaying', { track: info.nowPlaying })}${info.playingOn ? ` ${t('conn.onDevice', { device: info.playingOn })}` : ''}`
          : t('conn.nothingPlaying'),
      ),
    );
    nodes.push(para(t('conn.devices')));
    const list = document.createElement('ul');
    const item = (text) => {
      const li = document.createElement('li');
      li.textContent = text;
      return li;
    };
    if (!info.devices.length) list.append(item(t('conn.noDevices')));
    for (const d of info.devices) {
      const tags = [d.type, d.active && t('conn.active'), d.restricted && t('conn.restricted'), d.privateSession && t('conn.private')];
      list.append(item(`${d.name} (${tags.filter(Boolean).join(' · ')})`));
    }
    nodes.push(list);
    if (info.error) nodes.push(para(t('conn.error', { msg: info.error.message })));
    nodes.push(para(t('conn.carHint'), 'note'));
    box.replaceChildren(...nodes);
  } catch (e) {
    if (e instanceof AuthRequiredError) return showLogin(t('err.sessionEnded'));
    box.replaceChildren(para(t('conn.error', { msg: e.message })));
  }
  box.scrollIntoView({ block: 'nearest' }); // the answer appears below the button, often off the screen
}

function formatTime(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

// ---------- start ----------
// Keep this the last statement of the file (see the note at "boot" above).
boot()
  .catch((e) => {
    console.error(e);
    showLogin(t('err.generic', { msg: e.message }));
  })
  .finally(() => root.classList.remove('booting'));
