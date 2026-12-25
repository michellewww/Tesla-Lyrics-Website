// Does the app start? Every other test loads single modules; this one loads app.js itself
// with the ids of the real index.html, in demo mode, and waits for the first song. A syntax
// error, a missing export or a renamed id anywhere in the app fails here instead of leaving
// the live site blank.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const PUBLIC = new URL('../public/', import.meta.url);

/** A stand-in for a page element: keeps what is set on it, ignores the rest. */
function element(tag = 'div', attrs = {}) {
  const el = {
    tag, attrs, children: [], dataset: {}, hidden: 'hidden' in attrs, textContent: '', style: { setProperty() {}, removeProperty() {} },
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    append: (...c) => el.children.push(...c),
    replaceChildren: (...c) => (el.children = c.flatMap((x) => (x.tag === 'fragment' ? x.children : [x]))),
    setAttribute: (k, v) => (attrs[k] = v), getAttribute: (k) => attrs[k] ?? null, removeAttribute: (k) => delete attrs[k],
    addEventListener() {}, scrollTo() {}, closest: () => null, querySelector: () => element(), querySelectorAll: () => [],
  };
  return el;
}

test('the app starts: app.js loads, finds everything it needs in index.html and shows a song', async () => {
  const html = await readFile(new URL('index.html', PUBLIC), 'utf8');
  const page = new Map([...html.matchAll(/<(\w+)[^>]*\sid="([\w-]+)"[^>]*>/g)].map(([tag, name, id]) => [id, element(name, /\shidden[\s>]/.test(tag) ? { hidden: '' } : {})]));
  const root = element('html');
  const define = (key, value) => Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  define('document', { ...element(), documentElement: root, body: element('body'), hidden: false, getElementById: (id) => page.get(id) ?? null, createElement: element, createDocumentFragment: () => element('fragment') });
  define('window', { addEventListener() {} });
  define('location', new URL('https://example.github.io/app/?demo'));
  define('navigator', { userAgent: 'test', language: 'en', languages: ['en'] });
  define('matchMedia', () => ({ matches: true, addEventListener() {} }));
  define('getComputedStyle', () => ({ getPropertyValue: () => '' }));
  define('requestAnimationFrame', () => 0); // one frame is enough
  define('Image', class { set src(_) { queueMicrotask(() => this.onerror()); } });
  const wait = globalThis.setTimeout;
  define('setTimeout', (fn, ms) => wait(fn, ms).unref()); // the app polls for ever: don't let it keep the test running

  const script = /<script type="module" src="([^"]+)"/.exec(html)[1];
  await import(new URL(script, PUBLIC).href);
  for (let i = 0; i < 40 && !page.get('lyrics').children.length; i++) await new Promise((r) => wait(r, 50));

  assert.equal(page.get('login-error').textContent, '', 'boot() failed');
  assert.equal(page.get('screen-player').hidden, false);
  assert.equal(page.get('title').textContent, 'Autopilot Afternoon');
  assert.ok(page.get('lyrics').children.length > 10, 'the demo song\'s lyrics are on screen');
});
