import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const root = new URL('../apps/extension/', import.meta.url);
const html = readFileSync(new URL('popup.html', root), 'utf8');
const cssSource = readFileSync(new URL('popup.css', root), 'utf8');
const jsSource = readFileSync(new URL('popup.js', root), 'utf8');
const contentSource = readFileSync(new URL('content.js', root), 'utf8');

test('popup uses an external stylesheet and a responsive, accessible shell', () => {
  assert.match(html, /<meta name="viewport"/);
  assert.match(html, /<link rel="stylesheet" href="popup\.css"\s*\/>/);
  assert.match(html, /<body class="loading">/);
  assert.match(html, /aria-live="polite"/);
  assert.match(html, /class="brandline"/);
  assert.match(html, /id="basicStats"[^>]*aria-label="Page statistics"/);
  assert.match(html, /class="control-section"/);
  assert.match(html, /class="[^"]*\bquick-actions\b[^"]*"/);
  assert.match(cssSource, /--bg: #0f1115/);
  assert.match(cssSource, /--accent: #2dd4bf/);
  assert.match(cssSource, /#sticky \{[\s\S]*background: #151920/);
  assert.match(cssSource, /#extraTools:has\(#siteYouTube:not\(\[hidden\]\)\)/);
  assert.equal(html.includes('<style>'), false, 'no inline style block');
  assert.match(cssSource, /body\.loading main \{ visibility: hidden; \}/);
  assert.match(cssSource, /body\.need-reload \.iconButton \{ visibility: visible; \}/);
  assert.match(cssSource, /prefers-reduced-motion/);
});

test('advanced sections are collapsible and diagnostics show current hook fields', () => {
  assert.match(html, /<details id="ytPanel" hidden>/);
  assert.match(html, /<details id="firewall">/);
  assert.match(html, /id="ytAggressive"/);
  for (const field of ['responses', 'adFields', 'outbound', 'mpd', 'hooks']) {
    assert.ok(jsSource.includes(field), `${field} is rendered`);
  }
  assert.equal(jsSource.includes('stitched'), false, 'stale SSAP field removed');
  assert.equal(jsSource.includes('adUi'), false, 'stale skip field removed');
  assert.equal(jsSource.includes('Tanılama'), false, 'diagnostics are English');
  assert.match(contentSource, /type: 'youtube-aggressive'/);
});

function fakeElement(id) {
  const classes = new Set();
  return {
    id,
    dataset: {},
    attrs: {},
    listeners: {},
    textContent: '',
    hidden: false,
    disabled: false,
    value: '',
    classList: {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
      toggle: (name, force) => {
        if (force === undefined ? classes.has(name) : !force) classes.delete(name);
        else classes.add(name);
      },
      _classes: classes,
    },
    setAttribute(key, value) { this.attrs[key] = value; },
    getAttribute(key) { return this.attrs[key]; },
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    click() { (this.listeners.click || []).forEach((fn) => fn()); },
    appendChild() {},
    replaceChildren() {},
  };
}

async function loadPopup(store) {
  const ids = [
    'hostSub', 'hostDomain', 'stateLine', 'power', 'reloadTab', 'pageBlocked',
    'pagePct', 'pageHidden', 'siteCookies', 'siteScripts', 'siteCosmetic',
    'siteYouTube', 'picker', 'openLog', 'openOptions', 'toggle', 'ytPanel',
    'scriptletStatus', 'scriptletDiag', 'ytAggressive', 'fwHost', 'fwTarget',
    'fwType', 'fwRules',
  ];
  const elements = new Map(ids.map((id) => [id, fakeElement(id)]));
  const body = fakeElement('body');
  body.classList.add('loading');
  const fwSet = ['allow', 'block', 'noop'].map((action) => {
    const el = fakeElement(`fw-${action}`);
    el.dataset.action = action;
    return el;
  });
  const document = {
    body,
    getElementById: (id) => elements.get(id) || null,
    querySelectorAll: () => fwSet,
    createElement: (tag) => fakeElement(tag),
  };
  const chrome = {
    tabs: {
      query: async () => [{ id: 7, url: 'https://www.youtube.com/watch?v=abc' }],
      create() {},
      reload() {},
    },
    runtime: {
      sendMessage: async () => ({ count: 5, seen: 10, hidden: 2 }),
      getURL: (path) => `chrome-extension://test/${path}`,
    },
    storage: {
      onChanged: { addListener() {} },
      local: {
        get: async (keys) => {
          const result = {};
          for (const key of (Array.isArray(keys) ? keys : [keys])) {
            if (key in store) result[key] = store[key];
          }
          return result;
        },
        set: async (values) => Object.assign(store, values),
      },
    },
  };
  const context = { document, chrome, URL, window: { close() {} }, setImmediate };
  vm.runInNewContext(jsSource, context);
  await new Promise((resolve) => setImmediate(resolve));
  return { elements, body, store };
}

test('popup renders YouTube diagnostics from the new adapter fields', async () => {
  const { elements, body } = await loadPopup({
    enabled: true,
    siteSettings: { 'www.youtube.com': { youtubeAdBlocking: true } },
    youtubeScriptletActive: true,
    youtubeDiag: { responses: 3, adFields: 2, outbound: 1, mpd: 4, hooks: 'xhr,fetch' },
    youtubeAggressive: false,
    siteStats: {},
    siteHiddenStats: {},
  });
  assert.equal(body.classList.contains('loading'), false, 'loading state is cleared');
  assert.equal(elements.get('stateLine').textContent, 'Protection active on this site');
  assert.equal(elements.get('pageBlocked').textContent, '5');
  assert.equal(elements.get('ytPanel').hidden, false);
  assert.equal(elements.get('scriptletStatus').textContent, 'Player scriptlet: active');
  assert.match(elements.get('scriptletDiag').textContent, /Outbound edits: 1/);
  assert.match(elements.get('scriptletDiag').textContent, /MPD periods: 4/);
  assert.match(elements.get('scriptletDiag').textContent, /Hooks: xhr,fetch/);
  assert.equal(elements.get('ytAggressive').getAttribute('aria-checked'), 'false');
});

test('aggressive switch persists the opt-in and marks the panel dirty', async () => {
  const { elements, body, store } = await loadPopup({
    enabled: true,
    siteSettings: { 'www.youtube.com': {} },
    youtubeScriptletActive: true,
    youtubeAggressive: false,
    siteStats: {},
    siteHiddenStats: {},
  });
  elements.get('ytAggressive').click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(store.youtubeAggressive, true);
  assert.equal(elements.get('ytAggressive').getAttribute('aria-checked'), 'true');
  assert.equal(body.classList.contains('need-reload'), true);
});
