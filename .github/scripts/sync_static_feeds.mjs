import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_GAS_API_URL =
  'https://script.google.com/macros/s/AKfycbz3mA7vy5xVjY6789870DnpZhR0-IfaOujjy19RN7fzN3JYSYLB_65zSuY9Gy68P-iHOg/exec';

export const FEED_ENDPOINTS = Object.freeze([
  { name: 'feed', file: 'feed.json', query: '' },
  { name: 'onchain', file: 'onchain.json', query: '?action=onchain' },
  { name: 'monadom', file: 'monadom.json', query: '?action=monadom' },
  { name: 'monacard', file: 'monacard.json', query: '?action=monacard' },
]);

export function validatePayload(name, data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { valid: false, maintenance: false, reason: `${name}: response is not a JSON object` };
  }

  if (data.maintenance === true) {
    return {
      valid: true,
      maintenance: true,
      normalized: {
        ok: false,
        maintenance: true,
        message: String(data.message || ''),
      },
    };
  }

  if (name === 'feed') {
    if (!Array.isArray(data.items) || typeof data.updatedAt !== 'string') {
      return { valid: false, maintenance: false, reason: 'feed: missing items array or updatedAt string' };
    }
  } else if (name === 'onchain') {
    if (!Array.isArray(data.items)) {
      return { valid: false, maintenance: false, reason: 'onchain: missing items array' };
    }
  } else if (name === 'monadom') {
    if (!Array.isArray(data.duels) || !Array.isArray(data.cards)) {
      return { valid: false, maintenance: false, reason: 'monadom: missing duels or cards array' };
    }
  } else if (name === 'monacard') {
    if (!Array.isArray(data.items)) {
      return { valid: false, maintenance: false, reason: 'monacard: missing items array' };
    }
  } else {
    return { valid: false, maintenance: false, reason: `unknown feed name: ${name}` };
  }

  return { valid: true, maintenance: false, normalized: data };
}

export function stripVolatileMeta(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  const clone = { ...data };
  delete clone.syncedAt;
  return clone;
}

function buildUrl(gasUrl, query) {
  const base = String(gasUrl || '').trim();
  if (!query) return base;
  const sep = base.includes('?') ? '&' : '?';
  return base + query.replace(/^\?/, sep);
}

function sleep(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

async function fetchJsonWithRetry(url, { fetchImpl = fetch, timeoutMs = 25000, maxRetries = 2, retryDelayMs = 1500 } = {}) {
  let lastError = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        redirect: 'follow',
        headers: {
          Accept: 'application/json',
        },
        signal: ctrl.signal,
      });
      const text = await res.text();
      if (res.status >= 500 && attempt < maxRetries) {
        lastError = new Error(`HTTP ${res.status} from ${url}`);
        await sleep(retryDelayMs * (attempt + 1));
        continue;
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} from ${url}`);
      }
      const trimmed = text.trim();
      if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) {
        const preview = trimmed.slice(0, 80).replace(/\s+/g, ' ');
        throw new Error(`Expected JSON response from ${url}, got non-JSON body: ${preview}`);
      }
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch (err) {
        throw new Error(`Invalid JSON from ${url}: ${err.message}`);
      }
      return parsed;
    } catch (err) {
      lastError = err;
      const isNonRetryable =
        /Expected JSON response|Invalid JSON|HTTP 4\d\d/.test(String(err?.message || ''));
      if (isNonRetryable || attempt >= maxRetries) {
        break;
      }
      await sleep(retryDelayMs * (attempt + 1));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError || new Error(`Failed to fetch ${url}`);
}

function readExistingValidJson(filePath, name) {
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const check = validatePayload(name, parsed);
    return check.valid ? raw : null;
  } catch {
    return null;
  }
}

export async function syncStaticFeeds({
  outDir,
  gasUrl = process.env.GAS_API_URL || DEFAULT_GAS_API_URL,
  fetchImpl = fetch,
  timeoutMs = 25000,
  maxRetries = 2,
  retryDelayMs = 1500,
  nowIso = new Date().toISOString(),
} = {}) {
  if (!outDir) {
    throw new Error('outDir is required');
  }
  const effectiveGasUrl = String(gasUrl || '').trim() || DEFAULT_GAS_API_URL;
  fs.mkdirSync(outDir, { recursive: true });

  const warnings = [];
  const updatedFiles = [];
  const filesSummary = {};
  let changed = false;
  let maintenance = false;

  const fetchOpts = { fetchImpl, timeoutMs, maxRetries, retryDelayMs };

  const writeIfChanged = (name, file, data) => {
    const filePath = path.join(outDir, file);
    const nextText = JSON.stringify(data, null, 2) + '\n';
    let prevText = null;
    if (fs.existsSync(filePath)) {
      prevText = fs.readFileSync(filePath, 'utf8');
    }

    let same = false;
    if (prevText !== null) {
      if (prevText === nextText) {
        same = true;
      } else {
        try {
          const prevClean = JSON.stringify(stripVolatileMeta(JSON.parse(prevText)));
          const nextClean = JSON.stringify(stripVolatileMeta(data));
          same = prevClean === nextClean;
        } catch {
          same = false;
        }
      }
    }

    if (!same) {
      fs.writeFileSync(filePath, nextText, 'utf8');
      updatedFiles.push(file);
      changed = true;
    }

    filesSummary[name] = {
      file,
      updatedAt: data.updatedAt || null,
      maintenance: data.maintenance === true,
      changed: !same,
    };
  };

  // 1. Fetch primary feed first
  const feedEp = FEED_ENDPOINTS[0];
  const feedRaw = await fetchJsonWithRetry(buildUrl(effectiveGasUrl, feedEp.query), fetchOpts);
  const feedCheck = validatePayload(feedEp.name, feedRaw);
  if (!feedCheck.valid) {
    throw new Error(`Primary feed validation failed: ${feedCheck.reason}`);
  }

  writeIfChanged(feedEp.name, feedEp.file, feedCheck.normalized);

  if (feedCheck.maintenance) {
    maintenance = true;
    for (const ep of FEED_ENDPOINTS.slice(1)) {
      const existingPath = path.join(outDir, ep.file);
      filesSummary[ep.name] = {
        file: ep.file,
        preserved: fs.existsSync(existingPath),
        skippedForMaintenance: true,
        changed: false,
      };
    }
  } else {
    // 2. Fetch secondary feeds with fallback to existing valid files on transient failures
    for (const ep of FEED_ENDPOINTS.slice(1)) {
      const targetPath = path.join(outDir, ep.file);
      try {
        const raw = await fetchJsonWithRetry(buildUrl(effectiveGasUrl, ep.query), fetchOpts);
        const check = validatePayload(ep.name, raw);
        if (!check.valid) {
          throw new Error(check.reason);
        }
        writeIfChanged(ep.name, ep.file, check.normalized);
      } catch (err) {
        const existingValid = readExistingValidJson(targetPath, ep.name);
        if (existingValid !== null) {
          const msg = `${ep.name}: fetch failed (${err.message}); preserved existing ${ep.file}`;
          warnings.push(msg);
          filesSummary[ep.name] = {
            file: ep.file,
            preserved: true,
            warning: msg,
            changed: false,
          };
        } else {
          throw new Error(`Secondary feed ${ep.name} failed with no existing fallback: ${err.message}`);
        }
      }
    }
  }

  const metaPath = path.join(outDir, 'meta.json');
  const shouldWriteMeta = changed || !fs.existsSync(metaPath);
  if (shouldWriteMeta) {
    const meta = {
      syncedAt: nowIso,
      source: 'github-actions',
      maintenance,
      files: filesSummary,
    };
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n', 'utf8');
  }

  return {
    ok: true,
    changed,
    maintenance,
    updatedFiles,
    warnings,
    syncedAt: nowIso,
  };
}

function parseCliArgs(argv) {
  const args = { outDir: '', resultJson: '', gasUrl: '' };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--out-dir') {
      args.outDir = argv[++i] || '';
    } else if (token === '--result-json') {
      args.resultJson = argv[++i] || '';
    } else if (token === '--gas-url') {
      args.gasUrl = argv[++i] || '';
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
      'Usage: node sync_static_feeds.mjs --out-dir <dir> [--result-json <file>] [--gas-url <url>]'
    );
    return;
  }
  if (!args.outDir) {
    throw new Error('--out-dir is required');
  }

  try {
    const result = await syncStaticFeeds({
      outDir: path.resolve(args.outDir),
      gasUrl: args.gasUrl || process.env.GAS_API_URL || DEFAULT_GAS_API_URL,
    });
    if (args.resultJson) {
      fs.mkdirSync(path.dirname(path.resolve(args.resultJson)), { recursive: true });
      fs.writeFileSync(path.resolve(args.resultJson), JSON.stringify(result, null, 2) + '\n', 'utf8');
    }
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    const fail = {
      ok: false,
      error: String(err?.message || err),
      syncedAt: new Date().toISOString(),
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
