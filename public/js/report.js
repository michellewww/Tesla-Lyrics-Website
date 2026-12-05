// "Report a problem": one tap sends what the Debug section shows (timing numbers, recent
// events, the last songs) to a message channel, from where an hourly job in the repo files
// it as a GitHub issue (scripts/collect-reports.mjs). No account or setup on the device.
//
// The channel is a topic on ntfy.sh, a free publish/subscribe service that accepts posts
// from web pages. Its name is in config.js, so it is public: anyone could read what is
// sent or post to it. A report holds song titles, timings and the browser type — nothing
// that identifies the Spotify account.
const MAX_BYTES = 3800; // ntfy.sh takes messages up to 4096 bytes

/** A short id to tell reports apart ("K7Q2"). */
export function reportId(random = Math.random) {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from({ length: 4 }, () => letters[Math.floor(random() * letters.length)]).join('');
}

/** The report text, cut to what one message can carry (whole lines, counted in bytes). */
export function buildReport(lines, { id, at = new Date() } = {}) {
  const head = `Report ${id} · ${at.toISOString()}`;
  const out = [head];
  let bytes = byteLength(head);
  for (const line of lines) {
    const size = byteLength(line) + 1;
    if (bytes + size > MAX_BYTES) {
      out.push('…(cut)');
      break;
    }
    out.push(line);
    bytes += size;
  }
  return out.join('\n');
}

function byteLength(text) {
  return new TextEncoder().encode(text).length;
}

/** Send a report. Throws if it could not be delivered. */
export async function sendReport({ topic, text, id, fetchFn = (...a) => globalThis.fetch(...a), timeoutMs = 10_000 }) {
  if (!topic) throw new Error('reports are not set up');
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = setTimeout(() => ctrl?.abort(), timeoutMs);
  try {
    const res = await fetchFn(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
      method: 'POST',
      headers: { Title: `Tesla Lyrics report ${id}` },
      body: text,
      signal: ctrl?.signal,
    });
    if (!res.ok) throw new Error(`the report service answered ${res.status}`);
  } finally {
    clearTimeout(timer);
  }
}
