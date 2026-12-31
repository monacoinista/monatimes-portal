import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildMiningStatus, syncMiningStatus } from './update_mining_status.mjs';

function makeResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return JSON.stringify(body);
    },
  };
}

function makeMockFetch({ meteo, poolPublic, userStatus }) {
  return async (url) => {
    const s = String(url);
    if (s.includes('api.open-meteo.com')) {
      return makeResponse(meteo);
    }
    if (s.includes('action=public')) {
      return makeResponse(poolPublic);
    }
    if (s.includes('action=getuserstatus')) {
      return makeResponse(userStatus);
    }
    throw new Error(`Unexpected URL: ${s}`);
  };
}

const SAMPLE_POOL = {
  pool_name: 'VIP Pool',
  hashrate: 13500000,
  workers: 41,
  network_hashrate: 39360000000,
  last_block: 4204550,
};

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-mining-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

test('buildMiningStatus reports worker online with positive hashrate', async () => {
  const fetchImpl = makeMockFetch({
    meteo: {
      current: { is_day: 1, shortwave_radiation: 533, weather_code: 0 },
      daily: { weather_code: [0], sunshine_duration: [28800] },
    },
    poolPublic: SAMPLE_POOL,
    userStatus: { getuserstatus: { data: { hashrate: 68600 } } },
  });

  const payload = await buildMiningStatus({
    now: new Date('2027-01-01T02:00:00Z'), // 11:00 JST
    apiKey: 'secret-test-key',
    fetchImpl,
  });

  assert.equal(payload.state, 'online');
  assert.equal(payload.mode, 'worker');
  assert.equal(payload.worker.active, true);
  assert.equal(payload.worker.hashrateMhs, 68.6);
  assert.equal(payload.weather.label, '快晴');
  assert.equal(payload.weather.radiationWm2, 533);
  assert.equal(payload.pool.name, 'VIP Pool');
  assert.equal(payload.updatedAt, '2027-01-01T11:00:00+09:00');
});

test('buildMiningStatus reports worker night when hashrate is 0 at night', async () => {
  const fetchImpl = makeMockFetch({
    meteo: {
      current: { is_day: 0, shortwave_radiation: 0, weather_code: 2 },
      daily: { weather_code: [2], sunshine_duration: [10800] },
    },
    poolPublic: SAMPLE_POOL,
    userStatus: { getuserstatus: { data: { hashrate: 0 } } },
  });

  const payload = await buildMiningStatus({
    now: new Date('2027-01-01T14:30:00Z'), // 23:30 JST
    apiKey: 'secret-test-key',
    fetchImpl,
  });

  assert.equal(payload.state, 'night');
  assert.equal(payload.mode, 'worker');
  assert.equal(payload.worker.active, false);
  assert.equal(payload.worker.hashrateMhs, 0);
  assert.equal(payload.weather.label, '薄曇り');
});

test('buildMiningStatus uses weather-fallback online during sunny daytime without apiKey', async () => {
  const fetchImpl = makeMockFetch({
    meteo: {
      current: { is_day: 1, shortwave_radiation: 520, weather_code: 0 },
      daily: { weather_code: [0], sunshine_duration: [25200] },
    },
    poolPublic: SAMPLE_POOL,
    userStatus: null,
  });

  const payload = await buildMiningStatus({
    now: new Date('2027-01-01T02:00:00Z'), // 11:00 JST
    apiKey: '',
    fetchImpl,
  });

  assert.equal(payload.state, 'online');
  assert.equal(payload.mode, 'weather-fallback');
  assert.equal(payload.worker.active, true);
  assert.equal(payload.worker.hashrateMhs, null);
});

test('syncMiningStatus writes file without leaking apiKey and detects unchanged runs', async () => {
  const secret = 'SUPER_SECRET_VIPPOOL_KEY_12345';
  const fetchImpl = makeMockFetch({
    meteo: {
      current: { is_day: 1, shortwave_radiation: 500, weather_code: 0 },
      daily: { weather_code: [0], sunshine_duration: [25200] },
    },
    poolPublic: SAMPLE_POOL,
    userStatus: { getuserstatus: { data: { hashrate: 51200 } } },
  });
  const fixedNow = new Date('2027-01-01T02:15:00Z');

  await withTempDir(async (dir) => {
    const r1 = await syncMiningStatus({ outDir: dir, apiKey: secret, fetchImpl, now: fixedNow });
    assert.equal(r1.ok, true);
    assert.equal(r1.changed, true);
    assert.equal(r1.file, 'mining-status.json');

    const written = fs.readFileSync(path.join(dir, 'mining-status.json'), 'utf8');
    assert.equal(written.includes(secret), false, 'apiKey must never appear in mining-status.json');
    const parsed = JSON.parse(written);
    assert.equal(parsed.worker.hashrateMhs, 51.2);

    const r2 = await syncMiningStatus({ outDir: dir, apiKey: secret, fetchImpl, now: fixedNow });
    assert.equal(r2.ok, true);
    assert.equal(r2.changed, false);
  });
});
