import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const playerSource = readFileSync(
  new URL('../apps/extension/site-adapters/youtube.js', import.meta.url), 'utf8');
const defuserSource = readFileSync(
  new URL('../apps/extension/site-adapters/youtube-defuser.js', import.meta.url), 'utf8');
const manifest = JSON.parse(
  readFileSync(new URL('../apps/extension/manifest.json', import.meta.url), 'utf8'));

function loadPlayer(host, extra) {
  const listeners = [];
  const win = Object.assign({
    location: { hostname: host },
    addEventListener: (type, fn) => listeners.push(fn),
    dispatch: (data) => listeners.forEach((fn) => fn({ data })),
    postMessage() {},
  }, extra || {});
  const context = { window: win };
  vm.runInNewContext(playerSource, context);
  return { api: context.ShieldlyYouTube, win };
}

function loadDefuser() {
  let style = null;
  const doc = {
    documentElement: { appendChild() {} },
    head: { appendChild: (node) => { style = node; } },
    getElementById: (id) => (style && style.id === id ? style : null),
    createElement: () => ({ id: '', textContent: '' }),
  };
  const context = {
    window: { location: { hostname: 'www.youtube.com' }, addEventListener() {} },
    document: doc,
  };
  vm.runInNewContext(defuserSource, context);
  return { api: context.ShieldlyYouTubeDefuser, getStyle: () => style };
}

test('player adapter strips ad fields without touching playback-critical data', () => {
  const { api } = loadPlayer('www.youtube.com');
  const response = {
    videoDetails: { title: 'video' },
    adPlacements: [{ ad: 1 }],
    playerAds: [{ ad: 2 }],
    adBreak: { ad: 3 },
    streamingData: { formats: ['ok'] },
    playabilityStatus: { status: 'OK' },
    playerConfig: { ssapConfig: { ssapPrerollEnabled: true } },
  };
  const clean = api.sanitizePlayerResponse(response);
  assert.equal(clean.adPlacements.length, 0);
  assert.equal(clean.playerAds.length, 0);
  assert.equal('adBreak' in clean, false);
  assert.equal(clean.streamingData.formats[0], 'ok');
  assert.equal(clean.playabilityStatus.status, 'OK');
  assert.equal(clean.playerConfig.ssapConfig.ssapPrerollEnabled, true, 'SSAP config untouched');
  assert.equal(response.adPlacements.length, 1, 'input is unchanged');
});

test('nested playerResponse is sanitized', () => {
  const { api } = loadPlayer('www.youtube.com');
  const clean = api.sanitizePlayerResponse({
    playerResponse: { adSlots: [{ a: 1 }], videoDetails: { title: 'x' } },
  });
  assert.equal(clean.playerResponse.adSlots.length, 0);
  assert.equal(clean.playerResponse.videoDetails.title, 'x');
});

test('player hook sanitizes assignments and follows the per-site toggle', () => {
  const { api, win } = loadPlayer('www.youtube.com');
  assert.equal(api.installPlayerHook(win), false, 'hook is installed on load');

  const response = { adPlacements: [{ ad: 1 }], videoDetails: { title: 'video' } };
  win.ytInitialPlayerResponse = response;
  assert.equal(win.ytInitialPlayerResponse.adPlacements.length, 0);

  win.dispatch({ source: 'shieldly', type: 'youtube-toggle', enabled: false });
  assert.equal(api.active, false);
  win.ytInitialPlayerResponse = response;
  assert.equal(win.ytInitialPlayerResponse.adPlacements.length, 1);

  win.dispatch({ source: 'shieldly', type: 'youtube-toggle', enabled: true });
  win.ytInitialPlayerResponse = response;
  assert.equal(win.ytInitialPlayerResponse.adPlacements.length, 0);
});

const PLAYER_JSON = JSON.stringify({
  videoDetails: { title: 'video' },
  adPlacements: [{ ad: 1 }],
  playerAds: [{ ad: 2 }],
  streamingData: { formats: ['ok'] },
});

test('XHR responses from the player endpoint are sanitized', () => {
  function FakeXHR() {}
  Object.defineProperty(FakeXHR.prototype, 'responseText', {
    configurable: true,
    get() { return this._text; },
  });
  FakeXHR.prototype.open = function (method, url) { this._url = url; };
  FakeXHR.prototype.send = function () { this._text = PLAYER_JSON; };

  const { win } = loadPlayer('www.youtube.com', { XMLHttpRequest: FakeXHR });
  const player = new win.XMLHttpRequest();
  player.open('GET', 'https://www.youtube.com/youtubei/v1/player?key=x');
  player.send();
  assert.equal(JSON.parse(player.responseText).adPlacements.length, 0);

  const other = new win.XMLHttpRequest();
  other.open('GET', 'https://www.youtube.com/feed/you');
  other.send();
  assert.equal(JSON.parse(other.responseText).adPlacements.length, 1);
});

test('outbound Innertube XHR bodies request an ad-free player response', () => {
  function FakeXHR() {}
  FakeXHR.prototype.open = function (method, url) { this._url = url; };
  FakeXHR.prototype.send = function (body) { this._sent = body; };
  const { win } = loadPlayer('www.youtube.com', { XMLHttpRequest: FakeXHR });
  const xhr = new win.XMLHttpRequest();
  xhr.open('POST', 'https://www.youtube.com/youtubei/v1/player?key=x');
  xhr.send(JSON.stringify({
    context: { client: { clientName: 'WEB', userAgent: 'Mozilla; inline' } },
    videoId: 'abc',
  }));
  const sent = JSON.parse(xhr._sent);
  assert.equal(sent.playbackContext.contentPlaybackContext.isInlinePlaybackNoAd, true);
  assert.equal(sent.context.client.userAgent, 'Mozilla');
  assert.equal(sent.videoId, 'abc');
});

test('fetch responses are sanitized and outbound bodies edited', async () => {
  let lastInit = null;
  function FakeResponse(body, init) {
    this._body = body;
    this.status = init.status;
    this.statusText = init.statusText;
    this.headers = init.headers;
  }
  FakeResponse.prototype.text = function () { return Promise.resolve(this._body); };
  FakeResponse.prototype.clone = function () { return new FakeResponse(this._body, this); };
  const fetchImpl = (url, init) => {
    lastInit = init;
    const response = new FakeResponse(PLAYER_JSON, { status: 200, statusText: 'OK', headers: {} });
    Object.defineProperty(response, 'url', { value: String(url) });
    return Promise.resolve(response);
  };
  const { win, api } = loadPlayer('www.youtube.com', {
    fetch: fetchImpl,
    Response: FakeResponse,
  });
  const response = await win.fetch('https://www.youtube.com/youtubei/v1/player?key=x');
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(await response.text()).adPlacements.length, 0);

  await win.fetch('https://www.youtube.com/youtubei/v1/player?key=x', {
    method: 'POST',
    body: JSON.stringify({ context: { client: { userAgent: 'Mozilla; inline' } } }),
  });
  assert.equal(JSON.parse(lastInit.body).playbackContext.contentPlaybackContext.isInlinePlaybackNoAd, true);

  const other = await win.fetch('https://www.youtube.com/feed/you');
  assert.equal(JSON.parse(await other.text()).adPlacements.length, 1);

  api.setActive(false);
  const paused = await win.fetch('https://www.youtube.com/youtubei/v1/player?key=x');
  assert.equal(JSON.parse(await paused.text()).adPlacements.length, 1);
});

test('aggressive Innertube identity fields are opt-in', () => {
  const { api } = loadPlayer('www.youtube.com');
  const body = { context: { client: { userAgent: 'Mozilla; channel' } } };
  const url = 'https://www.youtube.com/youtubei/v1/player';
  const safe = api.sanitizeOutbound(body, url, false);
  assert.equal('clientScreen' in safe.context.client, false);
  api.setAggressive(true);
  const aggressiveBody = api.sanitizeOutbound(body, url, true);
  assert.equal(aggressiveBody.context.client.clientScreen, 'CHANNEL');
  api.setAggressive(false);
});

test('DASH MPD ad periods are neutralized, media periods are preserved', () => {
  const { api, win } = loadPlayer('www.youtube.com');
  const mpd = [
    '<MPD>',
    '<Period id="ad1" duration="PT15S"><EventStream schemeIdUri="urn:google:advertising-id"/></Period>',
    '<Period id="main" duration="PT600S"><BaseURL>video.mp4</BaseURL></Period>',
    '</MPD>',
  ].join('');
  const out = api.sanitizeMpdText(mpd, 'https://www.youtube.com/stream/manifest.mpd', win);
  assert.match(out, /id="ad1" duration="PT0S"/);
  assert.match(out, /id="main" duration="PT600S"/);
  assert.equal(api.isMpdUrl('https://www.youtube.com/watch?v=abc'), false);
});

test('player runtime and SSAP entity patching are no longer used', () => {
  const { api, win } = loadPlayer('www.youtube.com');
  const script = 'if(!U||!U.adPlacements&&!U.adSlots){breaks();}';
  assert.equal(api.sanitizeScriptText(script), script);
  const arr = win.Array ? new win.Array() : [];
  const push = Array.prototype.push;
  assert.equal(api.installSsapTracker(win), false);
  assert.equal(api.skipSsapEntity(null), false);
  arr.push(1);
  assert.equal(arr[0], 1);
  assert.equal(push, Array.prototype.push, 'global push is untouched');
});

test('sandboxed iframes get a realm-local fetch wrapper, not the main-world one', () => {
  const fetchImpl = () => Promise.resolve({});
  const { api, win } = loadPlayer('www.youtube.com', {
    fetch: fetchImpl,
    Request: class FakeRequest {},
    Node: { prototype: { appendChild(node) { return node; } } },
  });
  assert.equal(api.installIframeBridge(win), true);
  const iframeFetch = () => Promise.resolve({});
  const iframe = {
    tagName: 'IFRAME', src: 'about:blank',
    contentWindow: { fetch: iframeFetch },
  };
  win.Node.prototype.appendChild.call({}, iframe);
  assert.notEqual(iframe.contentWindow.fetch, win.fetch);
  assert.equal(iframe.contentWindow.fetch.__shieldly, true);
});

test('skipper clicks only real YouTube skip controls and never seeks to the end', () => {
  const timers = [];
  let clicks = 0;
  const skipButton = { offsetParent: {}, click: () => { clicks += 1; } };
  const doc = {
    documentElement: { setAttribute() {} },
    getElementById: () => null,
    querySelectorAll: (selector) => (selector.includes('skip') ? [skipButton] : []),
  };
  loadPlayer('www.youtube.com', {
    document: doc,
    setInterval: (fn) => { timers.push(fn); return timers.length; },
    clearInterval() {},
  });
  timers.forEach((fn) => fn());
  assert.equal(clicks, 1);
});

test('player endpoints and hosts are classified conservatively', () => {
  const { api } = loadPlayer('www.youtube.com');
  assert.equal(api.isPlayerEndpoint('https://www.youtube.com/youtubei/v1/get_watch?key=x'), true);
  assert.equal(api.isPlayerEndpoint('https://www.youtube.com/watch?v=abc'), true);
  assert.equal(api.isPlayerEndpoint('https://www.youtube.com/feed/you'), false);
  assert.equal(api.isInnertubeEndpoint('https://www.youtube.com/youtubei/v1/log_event'), true);
  assert.equal(api.isYouTubeHost('youtube.com'), true);
  assert.equal(api.isYouTubeHost('m.youtube.com'), true);
  assert.equal(api.isYouTubeHost('youtube.com.evil.test'), false);
});

test('defuser removes only ad-block enforcement screens', () => {
  const { api } = loadDefuser();
  const blocked = {
    playabilityStatus: {
      status: 'ERROR',
      errorScreen: { playerErrorMessageRenderer: { reasonText: { runs: [{ text: 'Ad blockers violate the Terms' }] } } },
    },
  };
  const clean = api.sanitizeEnforcementResponse(blocked);
  assert.equal(clean.playabilityStatus.status, 'OK');
  assert.equal('errorScreen' in clean.playabilityStatus, false);

  const genuine = {
    playabilityStatus: {
      status: 'ERROR',
      errorScreen: { playerErrorMessageRenderer: { reasonText: { runs: [{ text: 'Video unavailable' }] } } },
    },
  };
  assert.ok('errorScreen' in api.sanitizeEnforcementResponse(genuine).playabilityStatus);
  assert.equal(api.isEnforcementText('reklam engelleyici algılandı'), true);
});

test('defuser injects local CSS and can be paused', () => {
  const { api, getStyle } = loadDefuser();
  assert.ok(getStyle(), 'style element injected');
  assert.ok(getStyle().textContent.includes('ytd-enforcement-message-view-model'));
  api.setDefuserActive(false);
  assert.equal(api.active, false);
  api.setDefuserActive(true);
  assert.equal(api.active, true);
});

test('manifest registers both YouTube scriptlets in the MAIN world', () => {
  const entry = manifest.content_scripts.find((c) =>
    c.js && c.js.includes('site-adapters/youtube.js'));
  assert.ok(entry, 'player adapter is registered');
  assert.ok(entry.js.includes('site-adapters/youtube-defuser.js'), 'defuser is registered');
  assert.equal(entry.world, 'MAIN');
  assert.equal(entry.run_at, 'document_start');
  assert.ok(entry.matches.includes('https://www.youtube.com/*'));
  assert.ok(manifest.host_permissions.includes('<all_urls>'));
});

test('array get_watch responses and relative Innertube URLs are sanitized', () => {
  const { api } = loadPlayer('www.youtube.com');
  assert.equal(api.isPlayerEndpoint('/youtubei/v1/get_watch?prettyPrint=false'), true);
  assert.equal(api.isInnertubeEndpoint('/youtubei/v1/player?key=x'), true);
  assert.equal(api.isInnertubeEndpoint('https://evil.test/youtubei/v1/player'), false);

  const getWatchPayload = [
    { playerResponse: { adPlacements: [{ ad: 1 }], adSlots: [{ ad: 2 }], videoDetails: { title: 'ok' } } },
    { response: { adBreakHeartbeatParams: 'secret' } },
  ];
  const clean = api.sanitizePlayerResponse(getWatchPayload);
  assert.equal(Array.isArray(clean), true);
  assert.equal(clean[0].playerResponse.adPlacements.length, 0);
  assert.equal(clean[0].playerResponse.adSlots.length, 0);
  assert.equal(clean[0].playerResponse.videoDetails.title, 'ok');
  assert.equal('adBreakHeartbeatParams' in clean[1].response, false);
  assert.equal(getWatchPayload[0].playerResponse.adPlacements.length, 1, 'input array is unchanged');

  const normalUaBody = {
    context: { client: { clientName: 'WEB', userAgent: 'Mozilla/5.0 Chrome/130.0.0.0' } },
    videoId: 'abc',
  };
  const edited = api.sanitizeOutbound(normalUaBody, '/youtubei/v1/player?prettyPrint=false', false);
  assert.equal(edited.playbackContext.contentPlaybackContext.isInlinePlaybackNoAd, true);
});

test('blank iframes (empty src) and JSON.parse fast-path strip ad fields', () => {
  const { api, win } = loadPlayer('www.youtube.com', {
    JSON: { parse: JSON.parse },
    Node: { prototype: { appendChild(node) { return node; }, insertBefore(node) { return node; } } },
  });
  const parsed = win.JSON.parse('{"adPlacements":[{"a":1}],"videoDetails":{"title":"t"}}');
  assert.equal(parsed.adPlacements.length, 0);
  assert.equal(parsed.videoDetails.title, 't');

  const iframe = {
    tagName: 'IFRAME',
    src: '',
    contentWindow: { fetch: () => Promise.resolve({}) },
  };
  win.Node.prototype.insertBefore.call({}, iframe);
  assert.equal(iframe.contentWindow.fetch.__shieldly, true);
  assert.equal(typeof api.handleShowingAd, 'function');
});

test('handleShowingAd fast-forwards only confirmed short ads and restores audio after', () => {
  const { api } = loadPlayer('www.youtube.com');
  let adShowing = true;
  const video = { muted: false, playbackRate: 1, duration: 15, currentTime: 2 };
  const overlay = { offsetParent: {} };
  const player = {
    classList: { contains: (cls) => cls === 'ad-showing' && adShowing },
    querySelector: (sel) => (sel.includes('video') ? video : overlay),
  };
  const doc = { querySelector: () => player };

  assert.equal(api.handleShowingAd(doc), true);
  assert.equal(video.muted, true);
  assert.equal(video.playbackRate, 16);
  assert.equal(video.currentTime, 15);

  adShowing = false;
  assert.equal(api.handleShowingAd(doc), false);
  assert.equal(video.muted, false);
  assert.equal(video.playbackRate, 1);
});
