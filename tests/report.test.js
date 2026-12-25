import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildReport, reportId, sendReport } from '../public/js/report.js';
import { isReport, issueFor, parseMessages, unfiled } from '../scripts/collect-reports.mjs';
import { CONFIG } from '../public/js/config.js';
import { fakeFetch, jsonResponse } from './helpers.js';

test('a report is the debug lines under a heading, cut to what one message can carry', () => {
  const at = new Date('2026-12-04T05:00:00Z');
  assert.equal(buildReport(['v1 · other · Song', 'Lyrics 0:10'], { id: 'K7Q2', at }), 'Report K7Q2 · 2026-12-04T05:00:00.000Z\nv1 · other · Song\nLyrics 0:10');
  const long = buildReport(Array.from({ length: 400 }, (_, i) => `line ${i} 城市夜行城市夜行城市夜行`), { id: 'AAAA', at });
  assert.ok(new TextEncoder().encode(long).length <= 3900);
  assert.ok(long.endsWith('…(cut)'));
  assert.match(reportId(), /^[A-Z2-9]{4}$/);
});

test('sending posts the text to the configured channel and fails loudly otherwise', async () => {
  const fetchFn = fakeFetch(() => jsonResponse(200, {}));
  await sendReport({ topic: 'my-topic', id: 'K7Q2', text: 'hello', fetchFn });
  assert.equal(fetchFn.calls[0].url, 'https://ntfy.sh/my-topic');
  assert.deepEqual([fetchFn.calls[0].init.method, fetchFn.calls[0].init.body, fetchFn.calls[0].init.headers.Title], ['POST', 'hello', 'Tesla Lyrics report K7Q2']);
  await assert.rejects(sendReport({ topic: 'my-topic', id: 'X', text: 'x', fetchFn: fakeFetch(() => jsonResponse(429, {})) }), /429/);
  await assert.rejects(sendReport({ topic: '', id: 'X', text: 'x', fetchFn }), /not set up/);
});

test('the report channel is configured with a long random name', () => {
  assert.match(CONFIG.reportTopic, /^$|^[\w-]{24,64}$/); // (empty: no Report button)
});

const NDJSON = [
  '{"id":"open1","time":1796443000,"event":"open","topic":"t"}',
  JSON.stringify({ id: 'abc123', time: 1796443334, event: 'message', topic: 't', message: 'Report K7Q2 · 2026-12-04T05:00:00.000Z\nv43c1d8c · other · Maps · playing · lrclib line\nLyrics 0:10' }),
  JSON.stringify({ id: 'def456', time: 1796443400, event: 'message', topic: 't', message: 'spam ``` @someone\n# heading' }),
  'not json',
].join('\n');

test('waiting reports are read, and ones already filed are skipped', () => {
  const messages = parseMessages(NDJSON);
  assert.deepEqual(messages.map((m) => m.id), ['abc123', 'def456']);
  assert.deepEqual(messages.map(isReport), [true, false]); // anyone can post on the channel
  assert.deepEqual(unfiled(messages, ['text\n\nntfy-id: abc123', null]).map((m) => m.id), ['def456']);
});

test('a report becomes an issue with the text in a code block that it cannot break out of', () => {
  const [report, spam] = parseMessages(NDJSON).map(issueFor);
  assert.equal(report.title, 'Report K7Q2 · 2026-12-05 04:02 UTC · Maps'); // when the service received it
  assert.deepEqual(report.labels, ['report']);
  assert.ok(report.body.includes('```text\nReport K7Q2'));
  assert.ok(report.body.endsWith('ntfy-id: abc123'));
  // Text from the public channel can't close the code block (so no mentions or headings take effect).
  assert.equal((spam.body.match(/```/g) || []).length, 2);
});
