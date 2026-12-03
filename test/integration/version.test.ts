/**
 * `GET /version` (spec-04, §8): SHA задеплоєного коміта.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config/env.js';

describe('GET /version', () => {
  it('віддає SHA з конфігу й не вимагає X-User-Id', async () => {
    const app = buildApp({ logger: false, config: { dbDriver: 'memory', gitSha: '2f9a1c7' } });

    try {
      const response = await app.inject({ method: 'GET', url: '/version' });

      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json(), { sha: '2f9a1c7' });
    } finally {
      await app.close();
    }
  });

  it('віддає "dev", якщо SHA не задано (драйвер sqlite)', async () => {
    const app = buildApp({
      logger: false,
      config: { dbDriver: 'sqlite', dbPath: ':memory:', gitSha: 'dev' },
    });

    try {
      const response = await app.inject({ method: 'GET', url: '/version' });

      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json(), { sha: 'dev' });
    } finally {
      await app.close();
    }
  });
});

describe('loadConfig: джерело SHA для /version', () => {
  it('фолбек "dev", якщо змінної немає або вона порожня', () => {
    assert.equal(loadConfig({}).gitSha, 'dev');
    assert.equal(loadConfig({ GIT_SHA: '   ' }).gitSha, 'dev');
    assert.equal(loadConfig({ RENDER_GIT_COMMIT: '' }).gitSha, 'dev');
  });

  it('GIT_SHA має приоритет над RENDER_GIT_COMMIT', () => {
    assert.equal(loadConfig({ GIT_SHA: 'aaa111', RENDER_GIT_COMMIT: 'bbb222' }).gitSha, 'aaa111');
    assert.equal(loadConfig({ RENDER_GIT_COMMIT: 'bbb222' }).gitSha, 'bbb222');
  });
});
