// Finding out how late the player's reports are, by asking it to report and timing the answer.
//
// Spotify's servers only know what the playing device last reported. Each report reaches
// them with its own delay — a fraction of a second, or several seconds — and Spotify
// counts the position from when it *heard*, so its position runs behind the sound by that
// report's delay. There is no way to ask Spotify to ask the device, but every command goes
// Spotify → device, and the device then reports again. So shortly after each song starts
// this sends a command that changes nothing ("set repeat mode" to what it already is) and
// watches for Spotify's state to be refreshed. The command reaches the player at once,
// the player reports where it is, and that report takes a while: the time from sending the
// command to the refreshed state appearing is how late that report is. sync.js adds it to
// the lyrics (applyAnswer).
//
// It keeps asking every so often while the song plays. That keeps the timing fresh, and
// it matters for another reason: a report can get lost altogether — the car moves on to
// the next song and Spotify never hears — and the next answer then brings the news.
//
// Spotify stamps every report it hears. A new stamp that nobody asked for means that
// something was done on the player itself (a seek, a resume), or that an older report
// arrived late and the last answer was timed against the wrong request. Either way the
// position is open again, so it asks once more, right away. Requests never overlap.
//
// Every song's outcome is kept in a small log, shown in the Debug section of the settings.
export const NUDGES_KEY = 'sync:nudges';
const KEEP = 20;
const USUAL_OF = 15; // the usual lateness is the middle of the last this many...
const USUAL_MIN = 3; // ...once at least this many are known
const IMPRECISE_MS = 600;
const MAX_SENDS = 3; // per song: the player doesn't always answer
const RETRY_AFTER_ERROR_MS = 2000;
const COMMAND_MS = 250; // roughly how long the command takes to reach the player
const MAX_DOUBT_MS = 2500; // an answer is of use when its arrival is known to within half of this
const MAX_LATENCY_MS = 9000;
const ASK_MS = 300; // how soon to ask after something was done on the player...
const SPACING_MS = 4000; // ...but never sooner than this after the last request
const ASKS_IN_A_ROW = 3; // ...and no more than this many times before going back to the regular pace
const SECOND_MS = 5000; // a new song's first answer is checked with another one this much later
const OWN_REPORT_MS = 6000; // the player's report of a command of ours is expected within this
const KEY_OFF = 'sync:nudge_off'; // until when requests are suspended (see suspend)
// Spotify refused a request because it can't reach the player (it answers "not found").
// That was seen to make Spotify drop the playback state altogether, so stop for a while.
// It should be rare: whether the player is reachable is checked before each request.
const UNREACHABLE_OFF_MS = 5 * 60_000;

/**
 * When did Spotify hear a report? Its replies carry a stamp of that moment, but by its own
 * clock. Every time the stamp changes between two replies, the report arrived in between,
 * which tells how far the two clocks can be apart: the more changes, the more exactly.
 */
export function createStampClock({ now = () => performance.now(), wallClock = () => Date.now() } = {}) {
  let skew = null; // Spotify's clock minus ours: { lo, hi } in ms
  let last = null; // the previous reply: { stamp, at } (at: it still showed that stamp then)
  const wallAt = (t) => wallClock() - (now() - t);

  return {
    /** Look at a reply. Returns true when it carries a stamp not seen before. */
    see({ stateAt, sampledAt, uncertaintyMs = 0 }) {
      if (stateAt == null) return false;
      const before = last;
      if (before?.stamp === stateAt) {
        before.at = Math.max(before.at, sampledAt - uncertaintyMs);
        return false;
      }
      last = { stamp: stateAt, at: sampledAt - uncertaintyMs };
      if (!before) return false;
      // Heard after the last reply with the old stamp and before this one was sent off.
      const lo = stateAt - wallAt(sampledAt + uncertaintyMs);
      const hi = stateAt - wallAt(before.at);
      const both = skew ? { lo: Math.max(skew.lo, lo), hi: Math.min(skew.hi, hi) } : { lo, hi };
      skew = both.lo <= both.hi ? both : { lo, hi }; // a clock was set: start again
      return true;
    },
    /** The last stamp seen (null before the first reply). */
    get stamp() {
      return last?.stamp ?? null;
    },
    /** Our time of the moment Spotify stamped, or null while that isn't known closely enough. */
    heardAt(stamp) {
      if (!skew || skew.hi - skew.lo > MAX_DOUBT_MS) return null;
      return now() - (wallClock() - (stamp - (skew.lo + skew.hi) / 2));
    },
  };
}

export function createNudger({
  player,
  storage,
  now = () => performance.now(),
  wallClock = () => Date.now(),
  delayMs = 700, // after the song appears; lets the song change settle first
  // How long to wait for an answer before asking again. Long, because an answer that
  // turned up after the next request would be timed against the wrong one.
  watchMs = 9000,
  repeatMs = 25_000, // how long after an answer (or giving up) to ask again during a song
  schedule = (fn, ms) => setTimeout(fn, ms),
  cancel = (id) => clearTimeout(id),
  onSent = () => {}, // a request went out
  // An answer was timed: (reply, latencyMs). The song is latencyMs ahead of the reply.
  onAnswer = () => {},
  // Spotify couldn't reach the player; requests are now off for a while: (why).
  onUnreachable = () => {},
  // The player isn't active on Spotify right now, so nothing was sent: (summary).
  onInactive = () => {},
  // Spotify heard from the player though nobody asked: its position may have changed.
  onDisturbed = () => {},
} = {}) {
  let log = [];
  try {
    const saved = JSON.parse(storage?.getItem(NUDGES_KEY));
    if (Array.isArray(saved)) log = saved.slice(-KEEP);
  } catch {
    /* nothing saved */
  }
  let timer = null;
  let sending = false; // a request is on its way
  let watching = null; // ...and has gone out: waiting for the player's answer
  let current = null; // the song being played: { track, entry }
  let askAgain = false; // ask once more as soon as this request is dealt with
  let asks = 0; // extra requests in a row, outside the regular pace
  let commands = 0; // commands this page has sent the player (see expectReport)
  let ownReportUntil = 0; // until when a new stamp is the player confirming our own command
  let lastSentAt = null;
  let offUntil = 0; // wall-clock time until which no requests are sent
  try {
    offUntil = Number(storage?.getItem(KEY_OFF)) || 0;
  } catch {
    /* storage unavailable */
  }
  const suspended = () => wallClock() < offUntil;
  const stamps = createStampClock({ now, wallClock });

  function save() {
    try {
      storage?.setItem(NUDGES_KEY, JSON.stringify(log));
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
  // Entries written by earlier versions had one `shiftMs`, or a list of `shifts`.
  const shiftOf = (e) => (Number.isFinite(e.shiftMs) ? e.shiftMs : e.shifts?.length ? e.shifts[e.shifts.length - 1] : null);

  /** Line up the next request for the current song, instead of any other. */
  function plan(ms, extra = false) {
    cancel(timer);
    const song = current;
    timer = schedule(() => {
      if (current !== song) return undefined;
      if (!extra) asks = 0; // back at the regular pace
      return nudge(song);
    }, ms);
  }

  /** Ask as soon as decent: something was done on the player, so its position is open. */
  function ask() {
    if (!current || suspended()) return;
    if (sending || watching) {
      askAgain = true;
    } else if (asks < ASKS_IN_A_ROW) {
      asks++;
      plan(Math.max(ASK_MS, lastSentAt === null ? 0 : lastSentAt + SPACING_MS - now()), true);
    }
  }

  async function nudge(song) {
    if (suspended()) return;
    if (sending) return plan(ASK_MS); // one for the previous song is still on its way
    const { track, entry } = song;
    const tries = (entry.tries || 0) + 1;
    const commandsBefore = commands;
    sending = true;
    try {
      // Ask first whether Spotify can reach the player at all. If not, send nothing (a
      // refused request does harm) and look again later: this mends itself as soon as
      // the player is active again.
      const reach = await player.playerReachable?.();
      if (current !== song) return; // another song started meanwhile
      // The repeat mode is read last, right before it is written back: the driver may
      // have changed it a moment ago.
      const modes = await player.playbackModes();
      if (current !== song) return;
      if (!modes?.isPlaying || modes.trackId !== track.id) return plan(repeatMs); // paused, say: look again later
      // A device Spotify can't send commands to: don't try.
      if (modes.controllable === false) {
        note(entry, { tries, error: 'player not controllable' });
        return unreachable('the player is not controllable');
      }
      if (commands !== commandsBefore) return plan(OWN_REPORT_MS); // the page has just sent a command: later
      if (reach && !reach.ok) {
        note(entry, { tries: 0, inactive: (entry.inactive || 0) + 1 });
        if (entry.inactive === 1) onInactive(reach.summary);
        return plan(repeatMs);
      }
      const sent = now();
      lastSentAt = sent; // counted from the attempt: a refused request has effects too
      await player.setRepeat(modes.repeat);
      const done = now();
      if (current !== song) return;
      note(entry, { sent: true, tries, error: undefined });
      if (commands !== commandsBefore) return plan(OWN_REPORT_MS); // two reports are coming: can't tell them apart
      onSent();
      // A report nobody asked for came in just before: the song may have been moved.
      if (modes.stateAt != null && stamps.stamp !== null && modes.stateAt !== stamps.stamp && now() > ownReportUntil) onDisturbed();
      watching = {
        entry,
        commandAt: (sent + done) / 2 + COMMAND_MS, // when the player got it and reported
        stamp: modes.stateAt, // still the report before
        origin: modes.progressMs - modes.sampledAt,
      };
    } catch (e) {
      const last = tries >= MAX_SENDS;
      note(entry, { tries: last ? 0 : tries, error: String(e?.message || e).slice(0, 80) });
      // Spotify refused because it can't find or control the player: stop asking.
      if (e?.status === 404 || e?.status === 403) return unreachable(`Spotify answered ${e.status}`);
      // A dropped connection is common in a car: try again shortly, a few times at most.
      if (current === song) plan(last ? repeatMs : RETRY_AFTER_ERROR_MS);
    } finally {
      sending = false;
    }
  }

  function suspend(ms) {
    offUntil = Math.max(offUntil, wallClock() + ms);
    cancel(timer);
    watching = null;
    try {
      storage?.setItem(KEY_OFF, String(offUntil));
    } catch {
      /* not remembered across reloads, then */
    }
  }

  function unreachable(why) {
    suspend(UNREACHABLE_OFF_MS);
    onUnreachable(why);
  }

  return {
    /**
     * A new song is on: note how it arrived, and nudge the player shortly.
     * `info.changeMs`: how long the change from the previous song took (null for a
     * skip); `info.addedMs`: what the lyrics added for it at the start; `info.reply`: the
     * reply that brought it.
     */
    trackStarted(track, info = {}) {
      if (!player?.playbackModes || !player.setRepeat || !track) return;
      cancel(timer);
      watching = null;
      current = null;
      askAgain = false;
      asks = 0;
      if (info.reply) stamps.see(info.reply);
      if (suspended()) return;
      const entry = open({
        at: wallClock(),
        track: track.name,
        changeMs: info.changeMs ?? null,
        addedMs: Math.round(info.addedMs ?? 0),
        sent: false,
      });
      current = { track, entry };
      plan(delayMs);
    },

    /** The song's position is in doubt: ask now instead of at the next regular time. */
    ask,

    /**
     * This page is sending the player a command (or has just done so): the report of it that
     * follows is no surprise, and must not be taken for the answer to a request of ours.
     * Once things have settled, the position is checked with a request.
     */
    expectReport() {
      commands++;
      ownReportUntil = now() + OWN_REPORT_MS;
      watching = null;
      askAgain = false;
      if (current && !suspended()) plan(OWN_REPORT_MS);
    },

    /** How long ago the last request was attempted, ms (Infinity if none). */
    sinceSent: () => (lastSentAt === null ? Infinity : now() - lastSentAt),

    /**
     * Stop sending requests for `ms`: playback vanished from Spotify's replies right
     * after one, so they may be doing harm. Remembered across reloads.
     */
    suspend,

    /** Minutes left of a suspension (0 if none). */
    suspendedFor: () => Math.max(0, Math.ceil((offUntil - wallClock()) / 60_000)),

    /** True while an answer is awaited. */
    waiting: () => Boolean(watching),

    /** Every further reply from Spotify about the current song: has the player answered? */
    report(pb) {
      const news = stamps.see(pb);
      if (!current) return;
      if (pb.track?.id !== current.track.id) {
        watching = null; // the song changed before an answer came
        askAgain = false;
        return;
      }
      const w = watching;
      if (!w) {
        // Nobody asked, and Spotify heard from the player.
        if (news && pb.isPlaying && now() > ownReportUntil) {
          onDisturbed();
          ask();
        }
        return;
      }
      if (!pb.isPlaying) {
        // Paused meanwhile: whatever is reported next is about that. Resuming asks afresh.
        watching = null;
        askAgain = false;
        plan(repeatMs);
        return;
      }
      // A reply that took seconds can't place the song: wait for the next one.
      if ((pb.uncertaintyMs ?? 0) > IMPRECISE_MS) return;
      const e = w.entry;
      if (pb.stateAt != null && pb.stateAt !== w.stamp) {
        const heardAt = stamps.heardAt(pb.stateAt);
        const lateMs = heardAt === null ? Infinity : Math.round(Math.max(0, heardAt - w.commandAt));
        const usable = lateMs <= MAX_LATENCY_MS;
        const first = !e.answers;
        note(e, {
          answered: true,
          shiftMs: Math.round(pb.progressMs - pb.sampledAt - w.origin), // how far Spotify's position moved
          lateMs: usable ? lateMs : null, // how late this report was (null: couldn't be timed)
          answers: (e.answers || 0) + 1,
          tries: 0,
        });
        if (usable) onAnswer(pb, lateMs); // (may call ask(): it is noted, not lost)
        watching = null;
        // An answer that couldn't be timed is no use: ask again. So is one in doubt.
        const again = askAgain || !usable;
        askAgain = false;
        plan(first ? SECOND_MS : repeatMs);
        if (again) ask();
      } else if (pb.sampledAt - w.commandAt > watchMs) {
        // No answer. The player sometimes ignores one: ask again, a few times at most.
        watching = null;
        if (e.tries < MAX_SENDS) plan(0);
        else {
          if (!e.answers) note(e, { answered: false });
          note(e, { tries: 0, unanswered: (e.unanswered || 0) + 1 });
          plan(repeatMs);
        }
      }
    },

    /** How late this player's reports usually are, ms (0 until a few have been timed). */
    usualLateMs() {
      const timed = log.map((e) => e.lateMs).filter((ms) => Number.isFinite(ms)).slice(-USUAL_OF).sort((a, b) => a - b);
      return timed.length < USUAL_MIN ? 0 : timed[(timed.length - 1) >> 1];
    },

    /** Totals and the latest songs, for the Debug section. */
    summary() {
      const sent = log.filter((e) => e.sent);
      const answered = sent.filter((e) => e.answered);
      const timed = answered.map((e) => e.lateMs).filter((ms) => Number.isFinite(ms));
      return {
        sent: sent.length,
        answered: answered.length,
        timed: timed.length,
        // How late the timed reports were, newest last.
        lateMs: timed.slice(-6),
        failed: log.filter((e) => e.error).length,
        lastError: [...log].reverse().find((e) => e.error)?.error ?? null,
        songs: log.slice(-8).reverse().map((e) => ({ ...e, shiftMs: shiftOf(e) })),
      };
    },
  };
}
