import assert from 'node:assert/strict';
import test from 'node:test';

import { compareVersions, createUpdateService, normalizeVersion } from '../server/update.js';

test('update: version normalization and comparison are stable', () => {
  assert.equal(normalizeVersion('v1.2.3'), '1.2.3');
  assert.equal(normalizeVersion('1.2.3-beta.1'), '1.2.3-beta.1');
  assert.equal(normalizeVersion('not-a-version'), null);

  assert.equal(compareVersions('1.2.3', '1.2.3'), 0);
  assert.equal(compareVersions('1.3.0', '1.2.9'), 1);
  assert.equal(compareVersions('1.2.3-beta.1', '1.2.3'), -1);
  assert.equal(compareVersions('2.0.0', '10.0.0'), -1);
});

test('update: service stays disabled when no source is configured', async () => {
  const service = createUpdateService({
    currentVersion: '0.1.0'
  });

  const result = await service.checkLatest();
  assert.equal(result.enabled, false);
  assert.equal(result.updateAvailable, false);
  assert.equal(result.latestVersion, '0.1.0');
  assert.equal(result.error, 'updates_not_configured');
});

test('update: github source is cached and can be forced', async () => {
  let fetchCalls = 0;

  const service = createUpdateService({
    currentVersion: '0.1.0',
    githubRepo: 'owner/repo',
    ttlMs: 60_000,
    fetchImpl: async (url) => {
      fetchCalls += 1;
      assert.match(String(url), /api\.github\.com\/repos\/owner\/repo\/releases\/latest/);

      return {
        ok: true,
        status: 200,
        async json() {
          return {
            tag_name: 'v0.2.0',
            html_url: 'https://github.com/owner/repo/releases/tag/v0.2.0',
            published_at: '2026-02-12T10:00:00.000Z',
            body: 'Release notes'
          };
        }
      };
    }
  });

  const first = await service.checkLatest();
  assert.equal(first.updateAvailable, true);
  assert.equal(first.latestVersion, '0.2.0');
  assert.equal(first.tag, 'v0.2.0');
  assert.equal(fetchCalls, 1);

  const second = await service.checkLatest();
  assert.equal(second.latestVersion, '0.2.0');
  assert.equal(fetchCalls, 1);

  await service.checkLatest({ force: true });
  assert.equal(fetchCalls, 2);
});
