import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { syncStaticFeeds, validatePayload, stripVolatileMeta } from './sync_static_feeds.mjs';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-sync-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

function createMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}/exec`,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function makePayloads(updatedAt = '2026-12-27T02:00:00.000Z') {
  return {
    feed: { ok: true, updatedAt, count: 1, items: [{ title: 'hello', url: 'https://example.com/1' }] },
    onchain: { ok: true, updatedAt, count: 1, items: [{ title: 'tx1', url: 'https://example.com/tx1' }] },
    monadom: { ok: true, updatedAt, duels: [{ title: 'duel1' }], cards: [{ title: 'card1' }] },
    monacard: { ok: true, updatedAt, count: 1, items: [{ title: 'mc1' }] },
  };
}

test('validatePayload and stripVolatileMeta handle valid, maintenance, and invalid objects', () => {
  assert.equal(validatePayload('feed', makePayloads().feed).valid, true);
  assert.equal(validatePayload('onchain', makePayloads().onchain).valid, true);
  assert.equal(validatePayload('monadom', makePayloads().monadom).valid, true);
  assert.equal(validatePayload('monacard', makePayloads().monacard).valid, true);

  const maint = validatePayload('feed', { ok: false, maintenance: true, message: '点検中' });
  assert.equal(maint.valid, true);
  assert.equal(maint.maintenance, true);
  assert.deepEqual(maint.normalized, { ok: false, maintenance: true, message: '点検中' });

  assert.equal(validatePayload('feed', null).valid, false);
  assert.equal(validatePayload('feed', { items: [] }).valid, false);
  assert.equal(validatePayload('monadom', { duels: [] }).valid, false);
  assert.deepEqual(stripVolatileMeta({ a: 1, syncedAt: '2026-12-27' }), { a: 1 });
});

test('syncStaticFeeds follows 302 redirect, writes 4 JSONs + meta.json, and skips rewrite when unchanged', async () => {
  const payloads = makePayloads();
  const server = await createMockServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/exec') {
      const action = u.searchParams.get('action') || 'feed';
      res.writeHead(302, { Location: `/data/${action}` });
      res.end();
      return;
    }
    const key = u.pathname.replace('/data/', '');
    if (payloads[key]) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payloads[key]));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  try {
    await withTempDir(async (dir) => {
      const r1 = await syncStaticFeeds({
        outDir: dir,
        gasUrl: server.url,
        retryDelayMs: 1,
        nowIso: '2026-12-27T02:00:01.000Z',
      });
      assert.equal(r1.ok, true);
      assert.equal(r1.changed, true);
      assert.equal(r1.maintenance, false);
      assert.deepEqual(r1.updatedFiles.sort(), [
        'feed.json',
        'monacard.json',
        'monadom.json',
        'onchain.json',
      ]);
      assert.ok(fs.existsSync(path.join(dir, 'meta.json')));
      const meta1 = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
      assert.equal(meta1.syncedAt, '2026-12-27T02:00:01.000Z');

      const r2 = await syncStaticFeeds({
        outDir: dir,
        gasUrl: server.url,
        retryDelayMs: 1,
        nowIso: '2026-12-27T02:30:01.000Z',
      });
      assert.equal(r2.ok, true);
      assert.equal(r2.changed, false);
      assert.equal(r2.updatedFiles.length, 0);
      const meta2 = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
      // meta.json must NOT be rewritten on no-op run
      assert.equal(meta2.syncedAt, '2026-12-27T02:00:01.000Z');
    });
  } finally {
    await server.close();
  }
});

test('syncStaticFeeds writes maintenance feed.json and preserves secondary JSONs', async () => {
  const initial = makePayloads();
  let mode = 'normal';
  const server = await createMockServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const action = u.searchParams.get('action') || 'feed';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (mode === 'maintenance' && action === 'feed') {
      res.end(JSON.stringify({ ok: false, maintenance: true, message: 'メンテ中です' }));
      return;
    }
    res.end(JSON.stringify(initial[action]));
  });

  try {
    await withTempDir(async (dir) => {
      await syncStaticFeeds({ outDir: dir, gasUrl: server.url, retryDelayMs: 1 });
      const beforeOnchain = fs.readFileSync(path.join(dir, 'onchain.json'), 'utf8');

      mode = 'maintenance';
      const r2 = await syncStaticFeeds({ outDir: dir, gasUrl: server.url, retryDelayMs: 1 });
      assert.equal(r2.ok, true);
      assert.equal(r2.maintenance, true);
      assert.equal(r2.changed, true);

      const feedAfter = JSON.parse(fs.readFileSync(path.join(dir, 'feed.json'), 'utf8'));
      assert.deepEqual(feedAfter, { ok: false, maintenance: true, message: 'メンテ中です' });
      assert.equal(fs.readFileSync(path.join(dir, 'onchain.json'), 'utf8'), beforeOnchain);
    });
  } finally {
    await server.close();
  }
});

test('syncStaticFeeds preserves existing secondary JSON with warning when endpoint returns 500', async () => {
  const initial = makePayloads();
  let failOnchain = false;
  const server = await createMockServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const action = u.searchParams.get('action') || 'feed';
    if (failOnchain && action === 'onchain') {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('server error');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(initial[action]));
  });

  try {
    await withTempDir(async (dir) => {
      await syncStaticFeeds({ outDir: dir, gasUrl: server.url, retryDelayMs: 1 });
      const prevOnchain = fs.readFileSync(path.join(dir, 'onchain.json'), 'utf8');

      failOnchain = true;
      const r2 = await syncStaticFeeds({ outDir: dir, gasUrl: server.url, retryDelayMs: 1, maxRetries: 1 });
      assert.equal(r2.ok, true);
      assert.equal(r2.warnings.length, 1);
      assert.match(r2.warnings[0], /onchain/);
      assert.equal(fs.readFileSync(path.join(dir, 'onchain.json'), 'utf8'), prevOnchain);
    });
  } finally {
    await server.close();
  }
});

test('syncStaticFeeds fails cleanly on HTML non-JSON primary feed response', async () => {
  const server = await createMockServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!DOCTYPE html><html><body>Login required</body></html>');
  });

  try {
    await withTempDir(async (dir) => {
      await assert.rejects(
        () => syncStaticFeeds({ outDir: dir, gasUrl: server.url, retryDelayMs: 1, maxRetries: 0 }),
        /non-JSON body/
      );
    });
  } finally {
    await server.close();
  }
});
