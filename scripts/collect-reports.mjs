// Files the problem reports sent from the app (public/js/report.js) as GitHub issues.
// Run hourly by .github/workflows/reports.yml; reports wait on ntfy.sh for up to 12 hours.
//
//   GITHUB_TOKEN=… GITHUB_REPOSITORY=owner/name node scripts/collect-reports.mjs
//
// The channel is public, so anything on it is treated as untrusted text: it goes into a
// code block, and at most MAX_PER_RUN issues are opened per run.
import { CONFIG } from '../public/js/config.js';

const MAX_PER_RUN = 10;
const LABEL = 'report';
const MARK = 'ntfy-id:';

/** ntfy answers with one JSON object per line. */
export function parseMessages(ndjson) {
  return String(ndjson || '')
    .split('\n')
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter((m) => m && m.event === 'message' && m.id && typeof m.message === 'string');
}

/** The issue for one report. Backticks can't close the code block; nobody gets notified. */
export function issueFor(message) {
  const text = message.message.replace(/`{3,}/g, "'''").slice(0, 6000);
  const when = new Date(message.time * 1000).toISOString().replace('T', ' ').slice(0, 16);
  const id = /^Report ([A-Z0-9]{4})\b/.exec(text)?.[1] || message.id.slice(0, 4);
  // The second line of a report names the song; keep titles short and plain.
  const song = (text.split('\n')[1] || '').split(' · ')[2] || '';
  const plain = song.replace(/[^\p{L}\p{N} '&().,!?-]/gu, '').slice(0, 40).trim();
  return {
    title: `Report ${id} · ${when} UTC${plain ? ` · ${plain}` : ''}`,
    body: `Posted on the public report channel, normally by the app's Report button (anyone can post there).\n\n\`\`\`text\n${text}\n\`\`\`\n\n${MARK} ${message.id}`,
    labels: [LABEL],
  };
}

/** Whether a message looks like one of the app's reports. The channel is open to anyone. */
export const isReport = (message) => /^Report [A-Z0-9]{4} ·/.test(message.message);

/** Messages not yet filed, given the bodies of the existing report issues. */
export function unfiled(messages, existingBodies) {
  const seen = new Set(existingBodies.flatMap((b) => [...String(b || '').matchAll(new RegExp(`${MARK} (\\S+)`, 'g'))].map((m) => m[1])));
  return messages.filter((m) => !seen.has(m.id));
}

async function main() {
  const topic = CONFIG.reportTopic;
  const repo = process.env.GITHUB_REPOSITORY;
  const token = process.env.GITHUB_TOKEN;
  if (!topic) return console.log('No report topic configured: nothing to do.');
  if (!repo || !token) throw new Error('GITHUB_REPOSITORY and GITHUB_TOKEN are required');

  // Anything but a proper answer stops the job with an error: reports wait for 12 hours, so
  // the next runs still get them, and nothing is lost or filed twice unnoticed.
  const channel = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}/json?poll=1&since=12h`);
  if (!channel.ok) throw new Error(`ntfy.sh answered ${channel.status}`);
  const waiting = parseMessages(await channel.text()).filter(isReport);
  if (!waiting.length) return console.log('No reports waiting.');

  const api = (path, init = {}) =>
    fetch(`https://api.github.com/repos/${repo}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', ...init.headers },
    });
  // The latest issues of any kind: the list filtered by label lags behind new issues.
  const listed = await api('/issues?state=all&per_page=100&sort=created&direction=desc');
  if (!listed.ok) throw new Error(`Could not read the existing issues: ${listed.status}`);
  const fresh = unfiled(waiting, (await listed.json()).map((i) => i.body)).slice(0, MAX_PER_RUN);
  console.log(`${waiting.length} waiting, ${fresh.length} to file.`);
  if (!fresh.length) return;

  // Make sure the label exists (a 422 just means it already does).
  await api('/labels', { method: 'POST', body: JSON.stringify({ name: LABEL, color: 'c5def5', description: "Sent from the app's Report button" }) });
  for (const message of fresh) {
    const res = await api('/issues', { method: 'POST', body: JSON.stringify(issueFor(message)) });
    if (!res.ok) throw new Error(`Could not open an issue: ${res.status} ${await res.text()}`);
    console.log(`Filed ${(await res.json()).html_url}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
