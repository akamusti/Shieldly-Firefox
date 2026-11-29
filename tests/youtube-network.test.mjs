import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const background = readFileSync(new URL('../apps/extension/background.js', import.meta.url), 'utf8');
const manifest = JSON.parse(
  readFileSync(new URL('../apps/extension/manifest.json', import.meta.url), 'utf8'));

test('Firefox enforces YouTube ad endpoints through webRequest', () => {
  for (const marker of [
    'youtubei/v1/player/ad_break',
    'youtubei/v1/log_event',
    'youtube.com/api/stats/ads',
    'initplayback?source=youtube',
    'ads.youtube.com',
  ]) {
    assert.ok(background.includes(marker), `${marker} is present`);
  }
  assert.match(background, /isYouTubeAdRequest\(details\.url\)/);
  assert.match(background, /return \{ cancel: true \}/);
  assert.match(background, /youtube-ads/);
});

test('the player endpoint itself is never blocked', () => {
  assert.equal(background.includes("'||youtube.com/youtubei/v1/player'"), false);
  assert.ok(background.includes('breaks playback'));
});

test('the per-site switch and MAIN world scriptlets remain registered', () => {
  assert.match(background, /youtubeAdBlocking === false/);
  const entry = manifest.content_scripts.find((c) => c.js?.includes('site-adapters/youtube.js'));
  assert.ok(entry);
  assert.equal(entry.world, 'MAIN');
  assert.equal(entry.run_at, 'document_start');
});
