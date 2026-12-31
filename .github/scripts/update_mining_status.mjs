/**
 * にすた史料編纂局 / The Monacoinic Times
 * 太陽光採掘室テレメトリ取得スクリプト（GitHub Actions -> data/mining-status.json）
 *
 * 使い方:
 *   node .github/scripts/update_mining_status.mjs --out-dir data-branch [--result-json /tmp/mining_result.json]
 *
 * 任意の環境変数:
 *   VIPPOOL_API_KEY - 設定時のみ VIP Pool の getuserstatus から実測ハッシュレートを取得
 *                     (APIキー自体は絶対にJSONやログへ出力しません)
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const OPEN_METEO_URL =
  'https://api.open-meteo.com/v1/forecast?latitude=35.4437&longitude=139.6380&current=is_day,shortwave_radiation,weather_code&daily=weather_code,sunshine_duration&forecast_days=1&timezone=Asia%2FTokyo';
export const VIPPOOL_PUBLIC_URL = 'https://vippool.net/index.php?page=api&action=public';

export function weatherLabelFromCode(code) {
  const c = Number(code);
  if (c === 0) return '快晴';
  if (c === 1) return '晴れ';
  if (c === 2) return '薄曇り';
  if (c === 3) return '曇り';
  if (c === 45 || c === 48) return '霧';
  if ((c >= 51 && c <= 67) || (c >= 80 && c <= 82)) return '雨';
  if ((c >= 71 && c <= 77) || (c >= 85 && c <= 86)) return '雪';
  if (c >= 95 && c <= 99) return '雷雨';
  return '晴れ';
}

export function getJstParts(date) {
  const jst = new Date(date.getTime() + 9 * 3600 * 1000);
  const yyyy = jst.getUTCFullYear();
  const mm = String(jst.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(jst.getUTCDate()).padStart(2, '0');
  const hh = String(jst.getUTCHours()).padStart(2, '0');
  const mi = String(jst.getUTCMinutes()).padStart(2, '0');
  const ss = String(jst.getUTCSeconds()).padStart(2, '0');
  return {
    iso: `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}+09:00`,
    minutes: jst.getUTCHours() * 60 + jst.getUTCMinutes(),
  };
}

async function fetchJson(url, { fetchImpl = fetch, timeoutMs = 12000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const text = await res.text();
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

export async function buildMiningStatus({
  now = new Date(),
  apiKey = '',
  fetchImpl = fetch,
  timeoutMs = 12000,
} = {}) {
  const jst = getJstParts(now);
  const cleanKey = String(apiKey || '').trim();
  const fetchOpts = { fetchImpl, timeoutMs };

  const tasks = [
    fetchJson(OPEN_METEO_URL, fetchOpts).catch((err) => {
      console.warn(`Open-Meteo fetch failed: ${err.message}`);
      return null;
    }),
    fetchJson(VIPPOOL_PUBLIC_URL, fetchOpts).catch((err) => {
      console.warn(`VIP Pool public fetch failed: ${err.message}`);
      return null;
    }),
  ];

  if (cleanKey) {
    const userUrl = `https://vippool.net/index.php?page=api&action=getuserstatus&api_key=${encodeURIComponent(cleanKey)}`;
    tasks.push(
      fetchJson(userUrl, fetchOpts).catch(() => {
        // Avoid logging URL or anything that could expose credentials
        console.warn('VIP Pool user status fetch failed.');
        return null;
      })
    );
  }

  const [meteo, poolPublic, userStatus] = await Promise.all(tasks);

  let weather = {
    label: '取得中',
    radiationWm2: null,
    isDay: jst.minutes >= 360 && jst.minutes <= 1050,
  };
  let dailyCode = 0;
  let sunshineHours = 0;
  let currentCode = 0;

  if (meteo && meteo.current) {
    currentCode = Number(meteo.current.weather_code ?? 0);
    const rad = Number(meteo.current.shortwave_radiation ?? 0);
    const isDay = Number(meteo.current.is_day ?? 0) === 1;
    dailyCode = Number(meteo.daily?.weather_code?.[0] ?? currentCode);
    const sunSec = Number(meteo.daily?.sunshine_duration?.[0] ?? 0);
    sunshineHours = sunSec / 3600;
    weather = {
      label: weatherLabelFromCode(currentCode),
      radiationWm2: Number.isFinite(rad) ? Math.round(rad) : null,
      isDay,
    };
  }

  const pool = poolPublic
    ? {
        name: String(poolPublic.pool_name || 'VIP Pool'),
        hashrateGhs: Number.isFinite(Number(poolPublic.hashrate))
          ? Math.round((Number(poolPublic.hashrate) / 1e6) * 100) / 100
          : null,
        workers: Number.isFinite(Number(poolPublic.workers)) ? Number(poolPublic.workers) : null,
        networkHashrateGhs: Number.isFinite(Number(poolPublic.network_hashrate))
          ? Math.round((Number(poolPublic.network_hashrate) / 1e9) * 100) / 100
          : null,
        lastBlock: Number.isFinite(Number(poolPublic.last_block)) ? Number(poolPublic.last_block) : null,
      }
    : null;

  const userData =
    userStatus && userStatus.getuserstatus ? userStatus.getuserstatus.data : userStatus?.data;
  const rawHashrateKh =
    userData && userData.hashrate !== undefined ? Number(userData.hashrate) : NaN;

  let mode = 'weather-fallback';
  let state = 'standby';
  let active = false;
  let hashrateMhs = null;

  const inSolarWindow = jst.minutes >= 360 && jst.minutes <= 930; // 06:00 - 15:30 JST

  if (Number.isFinite(rawHashrateKh) && rawHashrateKh >= 0) {
    mode = 'worker';
    hashrateMhs = Math.round((rawHashrateKh / 1000) * 10) / 10;
    if (hashrateMhs > 0) {
      state = 'online';
      active = true;
    } else if (!inSolarWindow || !weather.isDay) {
      state = 'night';
      active = false;
    } else {
      state = 'standby';
      active = false;
    }
  } else {
    const rad = Number(weather.radiationWm2 ?? 0);
    if (!inSolarWindow) {
      state = 'night';
      active = false;
    } else if (jst.minutes < 540) {
      // 06:00 - 08:59 JST: sunny forecast check
      const isSunnyMorning = meteo && dailyCode <= 2 && sunshineHours >= 5.0 && currentCode <= 2;
      state = isSunnyMorning ? 'online' : 'standby';
      active = isSunnyMorning;
    } else {
      // 09:00 - 15:30 JST: live radiation check
      const clearEnough = currentCode <= 2 || rad >= 350;
      const isSolarOnline = meteo && weather.isDay && clearEnough && rad >= 200;
      state = isSolarOnline ? 'online' : 'standby';
      active = isSolarOnline;
    }
  }

  return {
    updatedAt: jst.iso,
    state,
    mode,
    worker: {
      active,
      hashrateMhs,
    },
    weather,
    pool,
  };
}

export async function syncMiningStatus({
  outDir,
  apiKey = process.env.VIPPOOL_API_KEY || '',
  fetchImpl = fetch,
  now = new Date(),
  timeoutMs = 12000,
} = {}) {
  if (!outDir) {
    throw new Error('outDir is required');
  }
  const absOut = path.resolve(outDir);
  fs.mkdirSync(absOut, { recursive: true });
  const filePath = path.join(absOut, 'mining-status.json');

  const payload = await buildMiningStatus({ now, apiKey, fetchImpl, timeoutMs });
  const nextText = JSON.stringify(payload, null, 2) + '\n';
  const prevText = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : null;
  const changed = prevText !== nextText;

  if (changed) {
    fs.writeFileSync(filePath, nextText, 'utf8');
  }

  return {
    ok: true,
    changed,
    file: 'mining-status.json',
    state: payload.state,
    mode: payload.mode,
    updatedAt: payload.updatedAt,
  };
}

function parseCliArgs(argv) {
  const args = { outDir: '', resultJson: '' };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--out-dir') {
      args.outDir = argv[++i] || '';
    } else if (token === '--result-json') {
      args.resultJson = argv[++i] || '';
    } else if (token === '--help' || token === '-h') {
      args.help = true;
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }
  return args;
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      'Usage: node update_mining_status.mjs --out-dir <dir> [--result-json <file>]'
    );
    return;
  }
  if (!args.outDir) {
    throw new Error('--out-dir is required');
  }

  try {
    const result = await syncMiningStatus({
      outDir: args.outDir,
      apiKey: process.env.VIPPOOL_API_KEY || '',
    });
    if (args.resultJson) {
      fs.mkdirSync(path.dirname(path.resolve(args.resultJson)), { recursive: true });
      fs.writeFileSync(path.resolve(args.resultJson), JSON.stringify(result, null, 2) + '\n', 'utf8');
    }
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    const fail = {
      ok: false,
      changed: false,
      error: String(err?.message || err),
    };
    if (args.resultJson) {
      fs.mkdirSync(path.dirname(path.resolve(args.resultJson)), { recursive: true });
      fs.writeFileSync(path.resolve(args.resultJson), JSON.stringify(fail, null, 2) + '\n', 'utf8');
    }
    console.error(JSON.stringify(fail, null, 2));
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
