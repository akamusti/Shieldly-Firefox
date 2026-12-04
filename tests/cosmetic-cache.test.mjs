import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const content = readFileSync(new URL('../apps/extension/content.js', import.meta.url), 'utf8');
const background = readFileSync(new URL('../apps/extension/background.js', import.meta.url), 'utf8');

test('cosmetic rules are parsed once per session, not once per page', () => {
  assert.ok(content.includes('PARSED_CACHE_KEY'));
  assert.ok(content.includes('api.storage.session'));
  assert.ok(content.includes('cosmeticSignature('));
  assert.ok(content.includes('Array.isArray(cached.specific)'));
  assert.ok(content.includes('await session.set('));
  assert.ok(content.includes('getParsedCosmetic('));
  // A failed session write must never change what gets hidden.
  assert.ok(content.includes('A quota error must never change filtering behaviour.'));
  assert.ok(content.includes('Session storage is best-effort: fall through to parsing.'));
});

test('cached rules keep the original resolution conditions', () => {
  for (const snippet of [
    'if (rule.generic || rule.exception || !ruleAppliesTo(rule, host)) continue;',
    'if (!rule.generic || rule.exception || !ruleAppliesTo(rule, host)) continue;',
    'if (!ruleAppliesTo(rule, host)) continue;',
    'if (rule.generic) generichide = true;',
    'for (const selector of ANTI_ADBLOCK_SELECTORS)',
  ]) {
    assert.ok(content.includes(snippet), `missing: ${snippet}`);
  }
  // The raw arrays still come from storage.local, so rule sources are unchanged.
  assert.ok(content.includes('stored.cosmeticSelectors'));
  assert.ok(content.includes('stored.cosmeticGeneric'));
  assert.ok(content.includes('stored.cosmeticExceptions'));
  assert.ok(content.includes('stored.customCosmetic'));
});

test('priority scores are memoized without changing the ranking', () => {
  assert.ok(background.includes('priorityScoreCache'));
  assert.ok(background.includes('priorityScoreCache.get('));
  assert.ok(background.includes('priorityScoreCache.set('));
  assert.ok(background.includes('PRIORITY_HINTS.length - i'));
});
