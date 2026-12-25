// Opens the real pages in headless Chrome and checks that they start. The unit tests only
// run single modules, so a mistake that stops the whole page (a variable used before it
// exists, a bad import) passes them. Runs before every deploy; locally:
//
//   npm run smoke          (needs Chrome; set CHROME=/path/to/chrome if it isn't found)
import { spawn } from 'node:child_process';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const PORT = Number(process.env.PORT) || 5185;
const ROOT = resolve(import.meta.dirname, '..');
const WAIT_MS = 15_000; // how long a page may take to get there
const CHROMES = [process.env.CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter(Boolean);

// Per page: what must become true. The expressions run in the page.
const shown = (id) => `!document.getElementById('${id}').hidden && !document.documentElement.classList.contains('booting')`;
const PAGES = [
  {
    path: '?demo',
    checks: {
      'demo: the player appears': shown('screen-player'),
      'demo: the song has a title': `document.getElementById('title').textContent.length > 3`,
      'demo: lyrics are listed': `document.querySelectorAll('#lyrics .line').length > 5`,
      'demo: a sung line is highlighted': `Boolean(document.querySelector('.line.active')?.textContent.trim())`,
      'demo: the clock runs': `/^0:0[2-9]|^0:[1-9]/.test(document.getElementById('t-pos').textContent)`,
      'demo: settings open': `(document.getElementById('btn-menu').click(), document.getElementById('menu').open)`,
    },
  },
  { path: '', checks: { 'first visit: the setup screen appears': shown('screen-setup'), 'first visit: it names the redirect address': `document.getElementById('redirect-uri').textContent.startsWith('http')` } },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(test, what, ms = WAIT_MS) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) {
    const value = await test();
    if (value) return value;
  }
  throw new Error(`Timed out: ${what}`);
}

/** One page of a headless Chrome, spoken to over its debugging port. */
async function openChrome(profile) {
  let path;
  for (const c of CHROMES) if (!path && (await access(c).then(() => true, () => false))) path = c;
  if (!path) throw new Error(`Chrome not found (looked at ${CHROMES.join(', ')}). Set CHROME to its path.`);
  const proc = spawn(path, ['--headless=new', '--no-sandbox', '--no-first-run', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--window-size=1254,700', 'about:blank'], { stdio: 'ignore' });
  const port = await until(async () => (await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0], 'Chrome to start');
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page'), 'a page in Chrome');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((ok, bad) => {
    ws.addEventListener('open', ok);
    ws.addEventListener('error', bad);
  });
  const waiting = new Map();
  const errors = [];
  let id = 0;
  ws.addEventListener('message', ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) waiting.get(m.id)?.(m.result);
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description?.split('\n')[0] || m.params.exceptionDetails.text);
  });
  const send = (method, params = {}) => new Promise((ok) => ws.send(JSON.stringify({ id: (waiting.set(++id, ok), id), method, params })));
  await send('Runtime.enable');
  await send('Page.enable');
  return {
    errors,
    goto: (url) => send('Page.navigate', { url }),
    evaluate: async (expression) => (await send('Runtime.evaluate', { expression, returnByValue: true }))?.result?.value,
    close: () => proc.kill(),
  };
}

const profile = await mkdtemp(join(tmpdir(), 'lyrics-smoke-'));
const server = spawn(process.execPath, [join(ROOT, 'scripts', 'serve.mjs')], { env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'inherit'] });
let chrome;
let failed = 0;
const say = (ok, text) => {
  if (!ok) failed++;
  console.log(`${ok ? '✔' : '✖'} ${text}`);
};
try {
  await new Promise((ready, stop) => {
    server.stdout.once('data', ready);
    server.once('exit', (code) => stop(new Error(`The local server stopped (code ${code}). Is port ${PORT} taken?`)));
  });
  chrome = await openChrome(profile);
  for (const page of PAGES) {
    await chrome.goto(`http://127.0.0.1:${PORT}/${page.path}`);
    for (const [what, expression] of Object.entries(page.checks)) say(await until(() => chrome.evaluate(expression), what).catch(() => false), what);
  }
  say(!chrome.errors.length, `no uncaught errors${chrome.errors.length ? `: ${[...new Set(chrome.errors)].join(' | ')}` : ''}`);
} finally {
  chrome?.close();
  server.kill();
  await sleep(300);
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
}
if (failed) {
  console.error(`\n${failed} check(s) failed: the page does not start properly.`);
  process.exit(1);
}
