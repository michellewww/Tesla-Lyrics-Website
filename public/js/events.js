// A short, saved list of notable things that happened (a song change, an empty reply
// from Spotify, a failed request…), each with the time. Problems that are hard to catch
// in the act can be read back afterwards from the Debug section of the settings.
export const EVENTS_KEY = 'debug:events';

export function createEventLog({ storage, now = () => Date.now(), keep = 14 } = {}) {
  let list = [];
  try {
    const saved = JSON.parse(storage?.getItem(EVENTS_KEY));
    if (Array.isArray(saved)) list = saved.filter((e) => e && Number.isFinite(e.at) && typeof e.text === 'string').slice(-keep);
  } catch {
    /* nothing saved */
  }
  const save = () => {
    try {
      storage?.setItem(EVENTS_KEY, JSON.stringify(list));
    } catch {
      /* only a diagnostic */
    }
  };

  return {
    /** Note that something happened. The same thing repeating within a minute is counted, not listed again. */
    add(text) {
      const at = now();
      const last = list[list.length - 1];
      if (last && last.text === text && at - last.at < 60_000) {
        last.count = (last.count || 1) + 1;
        last.at = at;
      } else {
        list.push({ at, text: String(text).slice(0, 90) });
        if (list.length > keep) list.shift();
      }
      save();
    },

    /** The latest events, newest first, as "HH:MM:SS what (×n)". */
    lines(max = 6) {
      const two = (n) => String(n).padStart(2, '0');
      return list
        .slice(-max)
        .reverse()
        .map((e) => {
          const d = new Date(e.at);
          return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())} ${e.text}${e.count > 1 ? ` (x${e.count})` : ''}`;
        });
    },
  };
}
