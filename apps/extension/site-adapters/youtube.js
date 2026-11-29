/*
 * Shieldly — YouTube player adapter (YTROADMAP Faz 2 + Faz 5).
 *
 * MAIN world, document_start, YouTube hosts only. Inert field lists are
 * mirrored from @privacy-shield/shared; no executable code lives in core.
 *
 * Faz 5 stabilization (replaces the old broken build):
 *  - no global Array.prototype.push patch (it broke unrelated page code),
 *  - no base.js regex rewrite (fragile, broke the player),
 *  - no player.seekTo(duration) fallback (it ended videos on false positives),
 *  - no copying of the main-world fetch wrapper into about:blank iframes
 *    (cross-realm illegal invocation); each realm gets its own wrapper,
 *  - outbound Innertube bodies are edited so the server returns an ad-free
 *    player response (uBO's trusted-edit-inbound-object technique),
 *  - DASH/MPD ad periods are neutralized instead of tampering with ssapConfig
 *    (uBO's mpegdash-prune technique),
 *  - array responses (e.g. /youtubei/v1/get_watch), relative URLs, blank
 *    iframes, Response.prototype.json, and JSON.parse are all covered,
 *  - slipped-through SSAP video ads are muted and fast-forwarded only when
 *    both #movie_player.ad-showing and a visible ad overlay are present.
 *
 * The isolated content script posts { source: 'shieldly',
 * type: 'youtube-toggle', enabled } so the per-site switch can pause it.
 */
(function (root) {
  'use strict';

  var AD_FIELDS = [
    'adPlacements',
    'playerAds',
    'adSlots',
    'adBreak',
    'adBreaks',
    'adBreakHeartbeatParams',
    'adBreakParams',
  ];
  var EMPTY_ARRAYS = ['adPlacements', 'playerAds', 'adSlots'];
  var SKIP_SUBTREES = ['streamingData', 'playabilityStatus', 'videoDetails', 'playerConfig'];
  var UA_MARKERS = /(?:adunit|channel|inline|yahi|oaeb|eafg|yaf4)/i;
  var AD_PERIOD_RE = /:advertising-|urn:google:ad|dclk_video_ads/i;
  var XSSI_PREFIX_RE = /^\)\]\}'\s*\n/;

  function isYouTubeHost(host) {
    var value = String(host || '').trim().toLowerCase().replace(/\.$/, '');
    return value === 'youtube.com' || value.endsWith('.youtube.com') || value === 'youtu.be';
  }

  function resolveUrl(url) {
    var value = String(url || '').trim();
    if (!value) return '';
    if (value.charAt(0) === '/' && value.charAt(1) !== '/') {
      return 'https://www.youtube.com' + value;
    }
    return value;
  }

  function hostOf(url) {
    var resolved = resolveUrl(url);
    try { return new URL(resolved).hostname.toLowerCase(); } catch (e) { /* fallback below */ }
    var match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i.exec(resolved);
    return match ? match[1].replace(/:\d+$/, '').split('@').pop().toLowerCase() : '';
  }

  function isYouTubeUrl(url) {
    var host = hostOf(url);
    return isYouTubeHost(host) || host === 'googlevideo.com' || host.endsWith('.googlevideo.com');
  }

  // Player JSON endpoints. The bare /youtubei/v1/player endpoint is included:
  // its response is sanitized, never blocked (blocking it breaks playback).
  function isPlayerEndpoint(url) {
    var value = resolveUrl(url);
    if (!isYouTubeUrl(value)) return false;
    return /\/youtubei\/v\d+\/(player|get_watch|resolve_url|reel_watch_sequence|next|browse)(?:[?/#]|$)/i.test(value) ||
      /\/watch(?:[?/#]|$)/i.test(value) ||
      /\/playlist(?:[?/#]|$)/i.test(value);
  }

  function isInnertubeEndpoint(url) {
    var value = resolveUrl(url);
    return isYouTubeUrl(value) && /\/youtubei\/v\d+\//i.test(value);
  }

  function isMpdUrl(url) {
    var value = resolveUrl(url);
    return isYouTubeUrl(value) && /\.mpd(?:[?/#]|$)/i.test(value);
  }

  function isPlayerScript(url) {
    var value = resolveUrl(url);
    return /(^|\.)youtube\.com/i.test(value) && /\/s\/player\/[^/]+\/base\.js(?:[?]|$)/i.test(value);
  }

  // Kept as an API for older callers, but intentionally a no-op: rewriting
  // YouTube's player runtime caused "Bir hata oluştu" on several clients.
  function sanitizeScriptText(text) {
    return text;
  }

  // Never touch streamingData / playabilityStatus / videoDetails / playerConfig.
  // Those trees carry the media URL, error state and SSAP configuration.
  function pruneFields(value) {
    if (!value || typeof value !== 'object') return 0;
    var removed = 0;
    if (Array.isArray(value)) {
      for (var a = 0; a < value.length; a += 1) {
        removed += pruneFields(value[a]);
      }
      return removed;
    }
    for (var i = 0; i < AD_FIELDS.length; i += 1) {
      var field = AD_FIELDS[i];
      if (!(field in value)) continue;
      if (EMPTY_ARRAYS.indexOf(field) !== -1 && Array.isArray(value[field])) {
        if (value[field].length > 0) removed += 1;
        value[field] = [];
      } else {
        delete value[field];
        removed += 1;
      }
    }
    if (value.playerResponse && typeof value.playerResponse === 'object') {
      removed += pruneFields(value.playerResponse);
    }
    if (value.response && typeof value.response === 'object') {
      removed += pruneFields(value.response);
    }
    return removed;
  }

  function countAdFields(value) {
    var found = 0;
    if (!value || typeof value !== 'object') return 0;
    if (Array.isArray(value)) {
      for (var a = 0; a < value.length; a += 1) found += countAdFields(value[a]);
      return found;
    }
    for (var i = 0; i < AD_FIELDS.length; i += 1) if (AD_FIELDS[i] in value) found += 1;
    if (value.playerResponse && typeof value.playerResponse === 'object') {
      found += countAdFields(value.playerResponse);
    }
    if (value.response && typeof value.response === 'object') {
      found += countAdFields(value.response);
    }
    return found;
  }

  /** Returns a copy with ad scheduling fields removed. Never mutates input. */
  function sanitizePlayerResponse(response) {
    if (!response || typeof response !== 'object') return response;
    var copy;
    try {
      copy = JSON.parse(JSON.stringify(response));
    } catch (e) {
      return response;
    }
    diagnostics.responses += 1;
    diagnostics.adFields += countAdFields(copy);
    pruneFields(copy);
    return copy;
  }

  function sanitizeJsonText(text) {
    if (!active || typeof text !== 'string') return text;
    var prefix = '';
    var body = text;
    var match = XSSI_PREFIX_RE.exec(text);
    if (match) {
      prefix = match[0];
      body = text.slice(prefix.length);
    }
    try {
      var parsed = JSON.parse(body);
      var clean = prefix + JSON.stringify(sanitizePlayerResponse(parsed));
      return clean === text ? text : clean;
    } catch (e) {
      return text;
    }
  }

  /**
   * Neutralizes ad periods in a DASH MPD. A period is only touched when it
   * carries a standard advertising marker; regular media periods are left
   * untouched so the player timeline stays intact.
   */
  function sanitizeMpdText(text, url, win) {
    if (!active || typeof text !== 'string' || !isMpdUrl(url)) return text;
    if (!/^\s*</.test(text)) return text;

    var doc = null;
    try {
      var Parser = win && win.DOMParser;
      if (Parser) doc = new Parser().parseFromString(text, 'text/xml');
    } catch (e) { doc = null; }

    if (doc && typeof doc.querySelectorAll === 'function') {
      var periods = doc.querySelectorAll('Period');
      var changed = 0;
      for (var p = 0; p < periods.length; p += 1) {
        var period = periods[p];
        var content = (typeof period.textContent === 'string' ? period.textContent : '') +
          (typeof period.innerHTML === 'string' ? period.innerHTML : '');
        if (!AD_PERIOD_RE.test(content)) continue;
        period.setAttribute('duration', 'PT0S');
        changed += 1;
      }
      if (changed === 0) return text;
      diagnostics.mpd += changed;
      try {
        return new win.XMLSerializer().serializeToString(doc);
      } catch (e) {
        return text;
      }
    }

    // Node/tests and restricted realms: equivalent, narrowly scoped rewrite.
    var out = text.replace(/<Period\b([^>]*)>([\s\S]*?)<\/Period>/g, function (all, attrs, body) {
      if (!AD_PERIOD_RE.test(body) && !AD_PERIOD_RE.test(attrs)) return all;
      var duration = /(duration\s*=\s*")[^"]*(")/;
      if (duration.test(attrs)) {
        return '<Period' + attrs.replace(duration, '$1PT0S$2') + '>' + body + '</Period>';
      }
      return '<Period' + attrs + ' duration="PT0S">' + body + '</Period>';
    });
    if (out !== text) diagnostics.mpd += 1;
    return out;
  }

  /**
   * Edits the JSON body of an Innertube request. The safe subset sets
   * `isInlinePlaybackNoAd` on player/get_watch calls and cleans UA/referer
   * markers; identity-changing fields (clientScreen, params) require the
   * explicit aggressive flag.
   */
  function sanitizeOutbound(body, url, aggressiveMode) {
    if (!active || !isInnertubeEndpoint(url) || !body || typeof body !== 'object') return body;
    var copy;
    try {
      copy = JSON.parse(JSON.stringify(body));
    } catch (e) {
      return body;
    }
    var changed = false;
    var context = copy.context && typeof copy.context === 'object' ? copy.context : null;
    var client = context && context.client && typeof context.client === 'object' ? context.client : null;
    var playback = copy.playbackContext && typeof copy.playbackContext === 'object'
      ? copy.playbackContext : null;
    var ua = client && typeof client.userAgent === 'string' ? client.userAgent : '';
    var isPlayerCall = /\/youtubei\/v\d+\/(player|get_watch)(?:[?/#]|$)/i.test(resolveUrl(url));

    if (isPlayerCall || UA_MARKERS.test(ua)) {
      if (!playback) {
        playback = {};
        copy.playbackContext = playback;
      }
      if (!playback.contentPlaybackContext || typeof playback.contentPlaybackContext !== 'object') {
        playback.contentPlaybackContext = {};
      }
      if (playback.contentPlaybackContext.isInlinePlaybackNoAd !== true) {
        playback.contentPlaybackContext.isInlinePlaybackNoAd = true;
        changed = true;
      }
    }
    if (client && typeof client.userAgent === 'string') {
      var stripped = client.userAgent.replace(/;\s*(?:adunit|channel|inline|yahi|oaeb|eafg|yaf4)\b/gi, '');
      if (stripped !== client.userAgent) {
        client.userAgent = stripped;
        changed = true;
      }
      if (typeof client.referer === 'string' && !/#reloadxhr$/.test(client.referer)) {
        client.referer = client.referer.replace(/(?:#reloadxhr)?$/, '#reloadxhr');
        changed = true;
      }
    }
    if (aggressiveMode === true && client) {
      if (/(?:channel|yahi)/i.test(ua)) {
        client.clientScreen = 'CHANNEL';
        copy.params = /(?:yahi)/i.test(ua) ? 'YAHI' : copy.params;
        changed = true;
      }
    }
    if (!changed) return body;
    diagnostics.outbound += 1;
    return copy;
  }

  function sanitizeTextForUrl(text, url, win) {
    if (isMpdUrl(url)) return sanitizeMpdText(text, url, win);
    // base.js is deliberately left alone (Faz 5 stability decision).
    if (isPlayerEndpoint(url)) return sanitizeJsonText(text);
    return text;
  }

  function installJsonParseHook(win) {
    if (!win || !win.JSON || typeof win.JSON.parse !== 'function' || win.JSON.parse.__shieldly) {
      return false;
    }
    var originalParse = win.JSON.parse;
    try {
      var wrappedParse = function (text, reviver) {
        var parsed = originalParse.apply(this, arguments);
        if (active && typeof text === 'string' && parsed && typeof parsed === 'object') {
          if (
            text.indexOf('"adPlacements"') !== -1 ||
            text.indexOf('"playerAds"') !== -1 ||
            text.indexOf('"adSlots"') !== -1 ||
            text.indexOf('"adBreak') !== -1
          ) {
            var removed = pruneFields(parsed);
            if (removed > 0) {
              diagnostics.responses += 1;
              diagnostics.adFields += removed;
            }
          }
        }
        return parsed;
      };
      wrappedParse.__shieldly = true;
      win.JSON.parse = wrappedParse;
      diagnostics.hooks.json = true;
      return true;
    } catch (e) {
      return false;
    }
  }

  function installResponseJsonHook(win) {
    var proto = win && win.Response && win.Response.prototype;
    if (!proto || typeof proto.json !== 'function' || proto.json.__shieldly) return false;
    var originalJson = proto.json;
    try {
      var wrappedJson = function () {
        var self = this;
        var resUrl = (self && typeof self.url === 'string') ? self.url : '';
        var promise = originalJson.apply(self, arguments);
        if (!promise || typeof promise.then !== 'function') return promise;
        return promise.then(function (data) {
          if (!active || !data || typeof data !== 'object') return data;
          if (resUrl && !isPlayerEndpoint(resUrl)) return data;
          if (!resUrl && !countAdFields(data)) return data;
          return sanitizePlayerResponse(data);
        });
      };
      wrappedJson.__shieldly = true;
      proto.json = wrappedJson;
      diagnostics.hooks.responseJson = true;
      return true;
    } catch (e) {
      return false;
    }
  }

  function installXhrHook(win) {
    var proto = win && win.XMLHttpRequest && win.XMLHttpRequest.prototype;
    if (!proto || typeof proto.open !== 'function' || proto.open.__shieldly) return false;
    var open = proto.open;
    var send = proto.send;
    var urls = typeof WeakMap === 'function' ? new WeakMap() : null;
    var textDesc = Object.getOwnPropertyDescriptor(proto, 'responseText');
    var responseDesc = Object.getOwnPropertyDescriptor(proto, 'response');
    try {
      var wrappedOpen = function () {
        try { if (urls) urls.set(this, arguments[1]); } catch (e) { /* opaque */ }
        return open.apply(this, arguments);
      };
      wrappedOpen.__shieldly = true;
      proto.open = wrappedOpen;
      if (typeof send === 'function') {
        proto.send = function (body) {
          if (body && typeof body === 'string' && urls) {
            var edited;
            try {
              edited = sanitizeOutbound(JSON.parse(body), urls.get(this) || '', aggressive);
            } catch (e) { edited = null; }
            if (edited) {
              try { body = JSON.stringify(edited); } catch (e) { /* keep original */ }
            }
          }
          return send.call(this, body);
        };
      }
      if (textDesc && textDesc.get) {
        Object.defineProperty(proto, 'responseText', {
          configurable: true,
          enumerable: textDesc.enumerable,
          get: function () {
            var value = textDesc.get.call(this);
            return sanitizeTextForUrl(value, urls && urls.get(this) || '', win);
          },
        });
      }
      if (responseDesc && responseDesc.get) {
        Object.defineProperty(proto, 'response', {
          configurable: true,
          enumerable: responseDesc.enumerable,
          get: function () {
            var value = responseDesc.get.call(this);
            var url = urls && urls.get(this) || '';
            if (!isPlayerEndpoint(url) || !active || !value || typeof value !== 'object') return value;
            try { return sanitizePlayerResponse(value); } catch (e) { return value; }
          },
        });
      }
      diagnostics.hooks.xhr = true;
      return true;
    } catch (e) {
      return false;
    }
  }

  function makeFetchWrapper(win) {
    if (!win || typeof win.fetch !== 'function') return null;
    var original = win.fetch;
    function wrapper(input, init) {
      var url = typeof input === 'string' ? input :
        ((input && input.url) || (input && input.href) || '');
      var args = [input, init];
      if (init && typeof init.body === 'string' && isInnertubeEndpoint(url)) {
        var edited = null;
        try {
          edited = sanitizeOutbound(JSON.parse(init.body), url, aggressive);
        } catch (e) { /* not JSON */ }
        if (edited) {
          var nextInit = {};
          for (var key in init) {
            if (Object.prototype.hasOwnProperty.call(init, key)) nextInit[key] = init[key];
          }
          nextInit.body = JSON.stringify(edited);
          args[1] = nextInit;
        }
      }
      var result = original.apply(this, args);
      if (!result || typeof result.then !== 'function') return result;
      return result.then(function (response) {
        if (!response || typeof response.clone !== 'function' || typeof response.text !== 'function') {
          return response;
        }
        var targetUrl = (response.url && typeof response.url === 'string') ? response.url : url;
        if (!isPlayerEndpoint(targetUrl) && !isMpdUrl(targetUrl)) return response;
        return response.clone().text().then(function (text) {
          var clean = sanitizeTextForUrl(text, targetUrl, win);
          if (clean === text) return response;
          var headers = response.headers;
          if (win.Headers && headers) {
            try {
              headers = new win.Headers(headers);
              headers.delete('content-length');
              headers.delete('content-encoding');
            } catch (e) { /* keep original headers */ }
          }
          var fresh;
          try {
            fresh = new win.Response(clean, {
              status: response.status,
              statusText: response.statusText,
              headers: headers,
            });
            Object.defineProperty(fresh, 'url', { value: response.url || targetUrl });
          } catch (e) {
            return response;
          }
          return fresh;
        }).catch(function () { return response; });
      });
    }
    wrapper.__shieldly = true;
    return wrapper;
  }

  function installFetchHook(win) {
    if (!win || typeof win.fetch !== 'function' || win.fetch.__shieldly) return false;
    var wrapper = makeFetchWrapper(win);
    if (!wrapper) return false;
    try {
      win.fetch = wrapper;
      diagnostics.hooks.fetch = true;
      return true;
    } catch (e) {
      return false;
    }
  }

  function hookBlankIframe(node) {
    try {
      if (!node || node.tagName !== 'IFRAME') return;
      var src = String(node.src || '').trim();
      if (src !== '' && src !== 'about:blank' && src.indexOf('about:blank') === -1) return;
      var cw = node.contentWindow;
      if (!cw) return;
      if (typeof cw.fetch === 'function' && !cw.fetch.__shieldly) {
        var wrapper = makeFetchWrapper(cw);
        if (wrapper) cw.fetch = wrapper;
      }
      installXhrHook(cw);
      installResponseJsonHook(cw);
    } catch (e) { /* cross-origin or detached iframe */ }
  }

  /**
   * YouTube obtains untouched native fetch/XHR from a blank or about:blank
   * iframe. Install realm-local wrappers built from the IFRAME's own
   * Response/Headers instead of copying the main-world wrapper.
   */
  function installIframeBridge(win) {
    var proto = win && win.Node && win.Node.prototype;
    if (!proto || typeof proto.appendChild !== 'function') return false;
    var originalAppend = proto.appendChild;
    var originalInsert = typeof proto.insertBefore === 'function' ? proto.insertBefore : null;
    try {
      proto.appendChild = function () {
        var node = originalAppend.apply(this, arguments);
        hookBlankIframe(node);
        return node;
      };
      if (originalInsert) {
        proto.insertBefore = function () {
          var node = originalInsert.apply(this, arguments);
          hookBlankIframe(node);
          return node;
        };
      }
      diagnostics.hooks.iframe = true;
      return true;
    } catch (e) {
      return false;
    }
  }

  var nativeSetInterval = typeof window !== 'undefined' && typeof window.setInterval === 'function'
    ? window.setInterval : null;

  var diagnostics = {
    responses: 0,
    adFields: 0,
    outbound: 0,
    mpd: 0,
    skipped: 0,
    hooks: {},
    debug: '',
  };

  function snapshotDiagnostics() {
    return {
      responses: diagnostics.responses,
      adFields: diagnostics.adFields,
      outbound: diagnostics.outbound,
      mpd: diagnostics.mpd,
      skipped: diagnostics.skipped,
      hooks: Object.keys(diagnostics.hooks).join(','),
      debug: String(diagnostics.debug || '').slice(0, 60),
    };
  }

  var active = true;
  var aggressive = false;
  var installed = false;
  var originalDescriptor = null;
  var storedValue;

  function installPlayerHook(target) {
    if (installed) return false;
    var owner = target || root;
    if (!owner) return false;
    try {
      originalDescriptor = Object.getOwnPropertyDescriptor(owner, 'ytInitialPlayerResponse') || null;
      storedValue = originalDescriptor && 'value' in originalDescriptor
        ? originalDescriptor.value : undefined;
      Object.defineProperty(owner, 'ytInitialPlayerResponse', {
        configurable: true,
        enumerable: originalDescriptor ? originalDescriptor.enumerable : true,
        get: function () { return storedValue; },
        set: function (next) { storedValue = active ? sanitizePlayerResponse(next) : next; },
      });
      installed = true;
      diagnostics.hooks.player = true;
      if (storedValue !== undefined) owner.ytInitialPlayerResponse = sanitizePlayerResponse(storedValue);
      return true;
    } catch (e) {
      return false;
    }
  }

  function uninstallPlayerHook(target) {
    if (!installed) return;
    var owner = target || root;
    try {
      if (originalDescriptor) Object.defineProperty(owner, 'ytInitialPlayerResponse', originalDescriptor);
      else delete owner.ytInitialPlayerResponse;
    } finally {
      installed = false;
      originalDescriptor = null;
    }
  }

  var AD_HIDE_SELECTORS = [
    '.ytp-ad-overlay-container',
    '.ytp-ad-text-overlay',
    '.ytp-ad-image-overlay',
    'ytd-ad-slot-renderer',
    'ytd-promoted-sparkles-web-renderer',
    'ytd-inline-survey-renderer',
    'ytd-banner-promo-renderer',
    'ytd-in-feed-ad-layout-renderer',
    'ytd-player-legacy-desktop-watch-ads-renderer',
    '#player-ads',
  ];

  function installAdCss(doc) {
    if (!doc || !doc.documentElement || doc.getElementById('shieldly-youtube-ads')) return false;
    try {
      var style = doc.createElement('style');
      style.id = 'shieldly-youtube-ads';
      style.textContent = AD_HIDE_SELECTORS.map(function (s) {
        return s + ' { display: none !important; }';
      }).join('\n');
      (doc.head || doc.documentElement).appendChild(style);
      return true;
    } catch (e) {
      return false;
    }
  }

  function isVisible(node) {
    return !!node && (typeof node.offsetParent === 'undefined' || node.offsetParent !== null);
  }

  // Only click a real YouTube skip control. Avoids generic overlay buttons
  // ("Why this ad?") and unrelated UI controls.
  function findSkipButton(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return null;
    var selectors = [
      '.ytp-skip-ad-button',
      '.ytp-ad-skip-button',
      '.ytp-ad-skip-button-modern',
      '.ytp-ad-skip-button-container button',
    ];
    for (var s = 0; s < selectors.length; s += 1) {
      var nodes = doc.querySelectorAll(selectors[s]);
      for (var i = 0; i < nodes.length; i += 1) {
        if (isVisible(nodes[i])) return nodes[i];
      }
    }
    return null;
  }

  var AD_OVERLAY_SELECTORS = [
    '.ytp-ad-player-overlay',
    '.ytp-ad-player-overlay-layout',
    '.ytp-ad-preview-container',
    '.ytp-ad-simple-ad-badge',
    '.ytp-ad-duration-remaining',
    '.ytp-skip-ad-button',
    '.ytp-ad-skip-button',
    '.ytp-ad-skip-button-modern',
  ].join(',');

  var adMuteActive = false;
  var savedVideoMuted = false;

  // Last-resort handler for SSAP/slipped-through video ads: only engages when
  // BOTH #movie_player.ad-showing AND a visible ad overlay element exist, and
  // only fast-forwards short ad streams (< 180s), restoring audio/speed right
  // after the ad finishes.
  function handleShowingAd(doc) {
    if (!doc || typeof doc.querySelector !== 'function') return false;
    var player = doc.querySelector('#movie_player');
    var isAdShowing = !!(player && player.classList && typeof player.classList.contains === 'function' &&
      player.classList.contains('ad-showing'));
    var video = player && typeof player.querySelector === 'function'
      ? (player.querySelector('video.html5-main-video') || player.querySelector('video'))
      : null;

    if (!isAdShowing) {
      if (adMuteActive && video) {
        try {
          video.muted = savedVideoMuted;
          if (video.playbackRate > 4) video.playbackRate = 1;
        } catch (e) { /* detached */ }
        adMuteActive = false;
      }
      return false;
    }

    var overlay = typeof player.querySelector === 'function'
      ? player.querySelector(AD_OVERLAY_SELECTORS)
      : null;
    if (!overlay || !isVisible(overlay) || !video) return false;

    try {
      if (!adMuteActive) {
        savedVideoMuted = !!video.muted;
        adMuteActive = true;
      }
      video.muted = true;
      if (typeof video.duration === 'number' && isFinite(video.duration) &&
          video.duration > 0 && video.duration < 180) {
        if (video.playbackRate < 16) video.playbackRate = 16;
        if (typeof video.currentTime === 'number' && video.currentTime < video.duration - 0.1) {
          video.currentTime = video.duration;
        }
      }
      diagnostics.skipped += 1;
      return true;
    } catch (e) {
      return false;
    }
  }

  function installAdSkipper(win) {
    var doc = win && win.document;
    var interval = nativeSetInterval || (win && win.setInterval);
    if (!doc || typeof interval !== 'function') return false;
    interval(function () {
      if (!active) return;
      var skip = findSkipButton(doc);
      if (skip && typeof skip.click === 'function') {
        try { skip.click(); diagnostics.skipped += 1; } catch (e) { /* detached control */ }
      }
      handleShowingAd(doc);
    }, 250);
    diagnostics.hooks.skipper = true;
    return true;
  }

  // Faz 5: deliberately removed. Patching Array.prototype.push globally broke
  // unrelated page code and the "end === duration" condition never matched
  // mid-rolls. MPD period pruning replaces it.
  function installSsapTracker() { return false; }
  function skipSsapEntity() { return false; }

  function setAggressive(value) {
    aggressive = value === true;
  }

  function setActive(value) {
    active = value !== false;
    if (typeof document !== 'undefined') {
      var style = document.getElementById('shieldly-youtube-ads');
      if (active && !style) installAdCss(document);
      if (!active && style && typeof style.remove === 'function') style.remove();
    }
  }

  function onMessage(event) {
    var data = event && event.data;
    if (!data || data.source !== 'shieldly') return;
    if (data.type === 'youtube-toggle') setActive(data.enabled);
    if (data.type === 'youtube-aggressive') setAggressive(data.enabled);
  }

  var api = {
    isYouTubeHost: isYouTubeHost,
    isPlayerEndpoint: isPlayerEndpoint,
    isInnertubeEndpoint: isInnertubeEndpoint,
    isMpdUrl: isMpdUrl,
    isPlayerScript: isPlayerScript,
    sanitizePlayerResponse: sanitizePlayerResponse,
    sanitizeJsonText: sanitizeJsonText,
    sanitizeScriptText: sanitizeScriptText,
    sanitizeTextForUrl: sanitizeTextForUrl,
    sanitizeMpdText: sanitizeMpdText,
    sanitizeOutbound: sanitizeOutbound,
    installJsonParseHook: installJsonParseHook,
    installResponseJsonHook: installResponseJsonHook,
    installXhrHook: installXhrHook,
    installFetchHook: installFetchHook,
    installIframeBridge: installIframeBridge,
    installAdCss: installAdCss,
    installAdSkipper: installAdSkipper,
    handleShowingAd: handleShowingAd,
    installSsapTracker: installSsapTracker,
    skipSsapEntity: skipSsapEntity,
    diagnostics: snapshotDiagnostics,
    installPlayerHook: installPlayerHook,
    uninstallPlayerHook: uninstallPlayerHook,
    setActive: setActive,
    setAggressive: setAggressive,
    get active() { return active; },
    get aggressive() { return aggressive; },
  };

  if (typeof globalThis !== 'undefined') globalThis.ShieldlyYouTube = api;

  if (typeof window !== 'undefined' && isYouTubeHost(window.location && window.location.hostname)) {
    installPlayerHook(window);
    installJsonParseHook(window);
    installResponseJsonHook(window);
    installXhrHook(window);
    installFetchHook(window);
    installIframeBridge(window);
    installAdCss(typeof document !== 'undefined' ? document : null);
    installAdSkipper(window);

    function reportReady() {
      try {
        var hooks = Object.keys(diagnostics.hooks).length;
        if (typeof document !== 'undefined' && document.documentElement) {
          document.documentElement.setAttribute('data-shieldly-youtube', hooks ? 'active' : 'inactive');
        }
        if (window.postMessage) {
          window.postMessage({ source: 'shieldly', type: 'youtube-ready', hooks: hooks }, '*');
          window.postMessage({
            source: 'shieldly', type: 'youtube-diag', data: snapshotDiagnostics(),
          }, '*');
        }
      } catch (e) { /* diagnostic only */ }
    }
    reportReady();
    if (window.addEventListener) {
      window.addEventListener('DOMContentLoaded', reportReady, true);
      window.addEventListener('message', onMessage, true);
    }
    var diagTimer = nativeSetInterval || window.setInterval;
    if (typeof diagTimer === 'function') {
      var reports = 0;
      var diag = diagTimer(function () {
        reportReady();
        reports += 1;
        if (reports >= 3 && window.clearInterval) window.clearInterval(diag);
      }, 1000);
    }
  }
})(typeof window !== 'undefined' ? window : globalThis);
