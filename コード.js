const MT_SHEETS = {
  sources: 'sources',
  items: 'items',
  logs: 'logs'
};

const MT_PRIORITY_KEYWORDS = ['モナ茶屋', 'もなとーく', 'モナトーク', 'monachaya', 'monatalk'];

function doGet(e) {
  const params = (e && e.parameter) || {};
  const action = String(params.action || 'feed');

  // 1. 単一アドレスの入出金・送金履歴（シートには保存しない）
  if (action === 'wallet_tx') {
    const address = String(params.address || '').trim();
    if (!address) {
      return mtJsonResponse({ ok: false, error: 'address is required' });
    }
    if (!mtIsValidMonacoinAddress(address)) {
      return mtJsonResponse({ ok: false, error: 'invalid monacoin address' });
    }
    return mtJsonResponse(mtFetchWalletTransactionsCached(address));
  }

  // 2. オンチェーン速報（直近のMonaparty発行・ディスペンサーをキャッシュ返却）
  if (action === 'onchain') {
    return mtJsonResponse(mtFetchOnchainFeedCached());
  }

  // 3. AIソース操作案の作成（GETでは管理キーを受け取らず簡易案のみ返却）
  if (action === 'source_plan') {
    const instruction = String(params.instruction || '').trim();
    const plan = mtBuildFallbackPlan(instruction);
    return mtJsonResponse({ ok: true, usedAI: false, plan });
  }

  // 4. 公開紙面フィード
  const items = mtReadItemsSheet();
  return mtJsonResponse({
    updatedAt: new Date().toISOString(),
    count: items.length,
    items
  });
}

function doPost(e) {
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const adminKey = PropertiesService.getScriptProperties().getProperty('ADMIN_KEY') || '';
    const isAuthorized = Boolean(adminKey && body.key === adminKey);

    // AIソース操作案の作成（管理キーはURLクエリではなくPOSTボディで受信）
    if (body.action === 'source_plan') {
      const instruction = String(body.instruction || '').trim();
      if (!instruction) {
        return mtJsonResponse({ ok: false, error: 'instruction is required' });
      }
      const sources = isAuthorized ? mtReadSourcesSheet() : [];
      const plan = isAuthorized
        ? mtPlanSourceChangeWithAI(instruction, sources)
        : mtBuildFallbackPlan(instruction);
      return mtJsonResponse({ ok: true, usedAI: isAuthorized, plan });
    }

    if (!isAuthorized) {
      return mtJsonResponse({ ok: false, error: 'unauthorized' });
    }

    if (body.action === 'apply_source' && body.plan) {
      const result = mtApplySourcePlanToSheet(body.plan);
      mtAppendLog('apply_source', JSON.stringify(body.plan));
      return mtJsonResponse({ ok: true, result });
    }

    return mtJsonResponse({ ok: false, error: 'unknown action' });
  } catch (err) {
    mtAppendLog('doPost_error', String(err.message || err));
    return mtJsonResponse({ ok: false, error: String(err.message || err) });
  }
}

// 12時間トリガーから呼ぶメイン関数
function runCrawlAndSummarize() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sourcesSheet = ss.getSheetByName(MT_SHEETS.sources);
  const itemsSheet = ss.getSheetByName(MT_SHEETS.items);
  if (!sourcesSheet || !itemsSheet) {
    throw new Error('sources または items シートが見つかりません');
  }

  const sources = mtReadSourcesSheet().filter(s => mtIsEnabled(s.enabled));
  const sortedSources = sources.sort((a, b) => mtPriorityScore(b) - mtPriorityScore(a));
  const existingUrls = new Set(
    mtReadItemsSheet()
      .map(i => String(i.url || '').trim())
      .filter(Boolean)
  );

  const newEntries = [];

  // 1. モナ茶屋・もなとーく優先でトップページ差分・RSSを巡回
  for (const src of sortedSources) {
    const url = String(src.url || '').trim();
    if (!url) continue;

    try {
      const mode = String(src.mode || 'html').toLowerCase();
      const type = String(src.type || 'site').toLowerCase();
      const name = String(src.name || url);

      const candidates = mode === 'rss'
        ? mtFetchRssCandidates(url, name, type)
        : mtFetchTopPageLinkCandidates(url, name, type);

      const limit = mtPriorityScore(src) > 0 ? 8 : 5;
      for (const cand of candidates.slice(0, limit)) {
        if (!cand.url || existingUrls.has(cand.url)) continue;
        existingUrls.add(cand.url);
        const summary = mtSummarizeWithGemini(cand.title, cand.url, name);
        newEntries.push({
          type: cand.type || type || 'site',
          source: name,
          title: cand.title,
          url: cand.url,
          summary,
          publishedAt: cand.publishedAt || new Date().toISOString()
        });
      }
    } catch (err) {
      mtAppendLog('crawl_error', `${src.name || src.url}: ${err.message || err}`);
    }
  }

  // 2. 新着モナカードを追加（モナダムタグ付きは自動で monadom 分類）
  try {
    const cards = mtFetchRecentMonacards(10);
    for (const card of cards) {
      const keyUrl = card.url || `https://card.mona.jp/#${encodeURIComponent(card.title)}`;
      if (existingUrls.has(keyUrl)) continue;
      existingUrls.add(keyUrl);
      newEntries.push(card);
    }
  } catch (err) {
    mtAppendLog('monacard_error', String(err.message || err));
  }

  // 3. 新着モナダムカードを追加
  try {
    const monadomCards = mtFetchRecentMonadomCards(8);
    for (const card of monadomCards) {
      if (!card.url || existingUrls.has(card.url)) continue;
      existingUrls.add(card.url);
      newEntries.push(card);
    }
  } catch (err) {
    mtAppendLog('monadom_error', String(err.message || err));
  }

  // 4. オンチェーン新着イベント（Monaparty 新規アセット発行・ディスペンサー）を追加
  try {
    const onchainItems = mtFetchOnchainEvents(6);
    for (const ev of onchainItems) {
      if (!ev.url || existingUrls.has(ev.url)) continue;
      existingUrls.add(ev.url);
      newEntries.push(ev);
    }
  } catch (err) {
    mtAppendLog('onchain_error', String(err.message || err));
  }

  // 5. items シートへ追記（headers: type, source, title, url, summary, publishedAt）
  if (newEntries.length > 0) {
    const headers = itemsSheet.getRange(1, 1, 1, Math.max(6, itemsSheet.getLastColumn())).getValues()[0];
    const rows = newEntries.map(entry => {
      const safeRow = headers[0] === 'type'
        ? [entry.type, entry.source, entry.title, entry.url, entry.summary, entry.publishedAt]
        : [entry.publishedAt, entry.type, entry.source, entry.title, entry.url, entry.summary];
      return safeRow.map(mtSanitizeCell);
    });
    itemsSheet.getRange(itemsSheet.getLastRow() + 1, 1, rows.length, rows[0].length).setValues(rows);
  }

  mtAppendLog('runCrawlAndSummarize', `added=${newEntries.length}`);
}

function mtIsEnabled(val) {
  if (val === false || val === 0 || String(val).toLowerCase() === 'false') return false;
  return true;
}

function mtPriorityScore(src) {
  const prio = String(src.priority || '').toLowerCase();
  const hay = `${src.name || ''} ${src.url || ''}`.toLowerCase();
  let score = (prio === 'high' || prio === 'top') ? 50 : 0;
  if (MT_PRIORITY_KEYWORDS.some(k => hay.includes(k.toLowerCase()))) score += 100;
  return score;
}

function mtFetchTopPageLinkCandidates(pageUrl, sourceName, type) {
  const res = UrlFetchApp.fetch(pageUrl, {
    muteHttpExceptions: true,
    followRedirects: true,
    headers: { 'User-Agent': 'MonaTimesBot/1.0 (+https://portal.n-ista.org/)' }
  });
  if (res.getResponseCode() < 200 || res.getResponseCode() >= 300) return [];

  const html = res.getContentText() || '';
  const regex = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  const seen = new Set();
  const results = [];
  let match;

  while ((match = regex.exec(html)) !== null) {
    const rawHref = (match[1] || '').trim();
    if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:') || rawHref.startsWith('mailto:')) {
      continue;
    }
    const absUrl = mtResolveUrl(pageUrl, rawHref);
    if (!absUrl || absUrl === pageUrl || seen.has(absUrl)) continue;

    const text = mtStripTags(match[2] || '').replace(/\s+/g, ' ').trim();
    if (text.length < 4 || text.length > 140) continue;

    seen.add(absUrl);
    results.push({
      type,
      source: sourceName,
      title: text,
      url: absUrl,
      publishedAt: new Date().toISOString()
    });
    if (results.length >= 25) break;
  }
  return results;
}

function mtFetchRssCandidates(feedUrl, sourceName, type) {
  const res = UrlFetchApp.fetch(feedUrl, { muteHttpExceptions: true, followRedirects: true });
  if (res.getResponseCode() < 200 || res.getResponseCode() >= 300) return [];

  const xml = XmlService.parse(res.getContentText());
  const root = xml.getRootElement();
  const ns = root.getNamespace();
  const channel = root.getChild('channel', ns) || root.getChild('channel');
  const items = channel
    ? (channel.getChildren('item', ns).length ? channel.getChildren('item', ns) : channel.getChildren('item'))
    : (root.getChildren('entry', ns).length ? root.getChildren('entry', ns) : root.getChildren('entry'));

  return items.slice(0, 20).map(item => {
    const itemNs = item.getNamespace();
    const title = mtChildText(item, 'title', itemNs) || '無題';
    const linkEl = item.getChild('link', itemNs) || item.getChild('link');
    const url = (linkEl && (linkEl.getAttribute('href') ? linkEl.getAttribute('href').getValue() : linkEl.getText())) || feedUrl;
    const pub = mtChildText(item, 'pubDate', itemNs) || mtChildText(item, 'updated', itemNs) || mtChildText(item, 'published', itemNs);
    const parsedDate = pub ? new Date(pub) : new Date();
    const publishedAt = isNaN(parsedDate.getTime()) ? new Date().toISOString() : parsedDate.toISOString();
    return {
      type,
      source: sourceName,
      title: mtStripTags(title).trim(),
      url: mtResolveUrl(feedUrl, url.trim()),
      publishedAt
    };
  });
}

function mtFetchRecentMonacards(limit) {
  const maxItems = limit || 10;
  const res = UrlFetchApp.fetch('https://card.mona.jp/api/cid_list', { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) return [];
  const data = JSON.parse(res.getContentText() || '[]');
  const list = Array.isArray(data) ? data : (data.data || []);
  const sliced = list.slice(0, maxItems);

  // 詳細情報（カード名・オーナー・タグ）をまとめて補完
  const assetNames = sliced.map(e => String(e.asset || '').trim()).filter(Boolean);
  const detailMap = mtFetchMonacardDetailsByAssets(assetNames);

  return sliced.map(entry => {
    const assetKey = String(entry.asset || '').trim();
    const detail = assetKey ? detailMap[assetKey] : null;
    const assetName = String((detail && (detail.card_name || detail.asset_common_name)) || entry.asset || entry.name || entry.cid || '').trim();
    const title = assetName || '新着モナカード';
    const tagText = String((detail && detail.tag) || '');
    const isMonadom = /モナダム|monadom/i.test(`${title} ${tagText}`);
    const url = assetKey
      ? 'https://card.mona.jp/explorer/card_detail?asset=' + encodeURIComponent(assetKey)
      : 'https://card.mona.jp/#' + encodeURIComponent(title);
    const summaryParts = [];
    if (detail && detail.owner_name) summaryParts.push(`作者: ${detail.owner_name}`);
    if (tagText) summaryParts.push(`タグ: ${tagText}`);
    if (detail && detail.add_description) summaryParts.push(String(detail.add_description).slice(0, 60));
    if (!summaryParts.length) {
      summaryParts.push(entry.cid ? `IPFS CID: ${entry.cid}` : '新着登録カード');
    }
    const upd = (detail && detail.update_time) || entry.update_time;
    return {
      type: isMonadom ? 'monadom' : 'monacard',
      source: isMonadom ? 'Knights of Monadom' : 'Monacard',
      title,
      url,
      summary: summaryParts.join(' ／ '),
      publishedAt: upd ? new Date(Number(upd) * 1000).toISOString() : new Date().toISOString()
    };
  });
}

function mtFetchRecentMonadomCards(limit) {
  const maxItems = limit || 8;
  const tags = ['モナダム', 'monadom'];
  const byAsset = {};

  for (const tag of tags) {
    try {
      const url = 'https://card.mona.jp/api/card_detail?tag=' + encodeURIComponent(tag);
      const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
      if (res.getResponseCode() !== 200) continue;
      const json = JSON.parse(res.getContentText() || '{}');
      const cards = Array.isArray(json) ? json : (json.details || json.data || []);
      for (const c of cards) {
        const asset = String(c.asset || c.asset_common_name || '').trim();
        if (!asset || byAsset[asset]) continue;
        byAsset[asset] = c;
      }
    } catch (_) {
      // 片方のタグ取得失敗時は続行
    }
  }

  return Object.keys(byAsset)
    .map(k => byAsset[k])
    .sort((a, b) => Number(b.update_time || 0) - Number(a.update_time || 0))
    .slice(0, maxItems)
    .map(c => {
      const asset = String(c.asset || '').trim();
      const title = String(c.card_name || c.asset_common_name || asset || 'モナダムカード').trim();
      const url = asset
        ? 'https://card.mona.jp/explorer/card_detail?asset=' + encodeURIComponent(asset)
        : 'https://card.mona.jp/#' + encodeURIComponent(title);
      const summaryParts = [];
      if (c.owner_name) summaryParts.push(`作者: ${c.owner_name}`);
      if (c.asset_common_name) summaryParts.push(`アセット: ${c.asset_common_name}`);
      if (c.add_description) summaryParts.push(String(c.add_description).slice(0, 60));
      return {
        type: 'monadom',
        source: 'Knights of Monadom',
        title,
        url,
        summary: summaryParts.join(' ／ ') || 'モナダム関連モナカード',
        publishedAt: c.update_time ? new Date(Number(c.update_time) * 1000).toISOString() : new Date().toISOString()
      };
    });
}

function mtFetchMonacardDetailsByAssets(assetNames) {
  const map = {};
  const unique = Array.from(new Set((assetNames || []).filter(Boolean))).slice(0, 20);
  if (!unique.length) return map;

  try {
    const res = UrlFetchApp.fetch('https://card.mona.jp/api/card_detail', {
      method: 'post',
      payload: { assets: unique.join(',') },
      muteHttpExceptions: true
    });
    if (res.getResponseCode() !== 200) return map;
    const json = JSON.parse(res.getContentText() || '{}');
    const details = Array.isArray(json) ? json : (json.details || json.data || []);
    for (const d of details) {
      if (d && d.asset) map[String(d.asset)] = d;
      if (d && d.asset_common_name) map[String(d.asset_common_name)] = d;
    }
  } catch (_) {
    // カード詳細取得失敗時は空マップのまま続行
  }
  return map;
}

function mtFetchOnchainEvents(limitPerKind) {
  const perKind = limitPerKind || 6;
  const results = [];

  // 1. Monaparty 新規アセット発行（issuances）
  const issuanceList = mtFetchMpchainList([
    'https://mpchain.info/api/issuances/1/' + perKind,
    'https://mpchain.info/api/issuances'
  ]);
  for (const item of issuanceList.slice(0, perKind)) {
    const txHash = String(item.tx_hash || item.txid || '').trim();
    const assetName = String(item.asset_longname || item.asset || '').trim();
    if (!assetName) continue;
    const url = txHash
      ? 'https://mpchain.info/tx/' + encodeURIComponent(txHash)
      : 'https://mpchain.info/asset/' + encodeURIComponent(item.asset || assetName);
    const ts = item.timestamp !== undefined ? Number(item.timestamp) : (item.block_time !== undefined ? Number(item.block_time) : null);
    const publishedAt = ts && !isNaN(ts) ? new Date(ts < 1e12 ? ts * 1000 : ts).toISOString() : new Date().toISOString();
    const parts = [];
    if (item.quantity !== undefined && item.quantity !== '') parts.push(`発行量: ${item.quantity}`);
    if (item.locked === true || item.locked === 1) parts.push('ロック済');
    if (item.description) parts.push(String(item.description).slice(0, 60));
    results.push({
      type: 'onchain',
      source: 'Monaparty 発行',
      title: `アセット発行: ${assetName}`,
      url,
      summary: parts.join(' ／ ') || 'ブロックチェーン上でアセットが発行・更新されました。',
      publishedAt
    });
  }

  // 2. Monaparty ディスペンサー（dispensers）
  const dispenserList = mtFetchMpchainList([
    'https://mpchain.info/api/dispensers/1/' + perKind,
    'https://mpchain.info/api/dispensers'
  ]);
  for (const d of dispenserList.slice(0, perKind)) {
    const txHash = String(d.tx_hash || d.txid || '').trim();
    const assetName = String(d.asset_longname || d.asset || '').trim();
    if (!assetName) continue;
    const url = txHash
      ? 'https://mpchain.info/tx/' + encodeURIComponent(txHash)
      : 'https://mpchain.info/asset/' + encodeURIComponent(d.asset || assetName);
    const ts = d.timestamp !== undefined ? Number(d.timestamp) : (d.block_time !== undefined ? Number(d.block_time) : null);
    const publishedAt = ts && !isNaN(ts) ? new Date(ts < 1e12 ? ts * 1000 : ts).toISOString() : new Date().toISOString();
    const priceMona = d.satoshis_per_unit !== undefined && !isNaN(Number(d.satoshis_per_unit))
      ? (Number(d.satoshis_per_unit) / 1e8).toFixed(4).replace(/\.?0+$/, '') + ' MONA'
      : (d.mainchainrate ? `${d.mainchainrate} MONA` : '');
    const statusLabel = Number(d.status) === 0 ? '受付中' : (Number(d.status) === 10 ? '終了' : '');
    const parts = [];
    if (statusLabel) parts.push(statusLabel);
    if (priceMona) parts.push(`価格: ${priceMona}`);
    if (d.give_quantity !== undefined && d.give_quantity !== '') parts.push(`1回配布: ${d.give_quantity}`);
    if (d.give_remaining !== undefined && d.give_remaining !== '') parts.push(`残数: ${d.give_remaining}`);
    results.push({
      type: 'onchain',
      source: 'Monaparty 販売',
      title: `ディスペンサー: ${assetName}`,
      url,
      summary: parts.join(' ／ ') || 'ブロックチェーン上でディスペンサーが公開されました。',
      publishedAt
    });
  }

  return results.sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());
}

function mtFetchOnchainFeedCached() {
  const cache = CacheService.getScriptCache();
  const cacheKey = 'onchain_feed_v1';
  const cached = cache.get(cacheKey);
  if (cached) {
    try {
      return JSON.parse(cached);
    } catch (_) {}
  }

  const items = mtFetchOnchainEvents(8);
  const payload = {
    ok: true,
    updatedAt: new Date().toISOString(),
    count: items.length,
    items
  };
  try {
    const serialized = JSON.stringify(payload);
    if (serialized.length < 95000) cache.put(cacheKey, serialized, 120);
  } catch (_) {}
  return payload;
}

function mtFetchMpchainList(urls) {
  for (const url of urls) {
    try {
      const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
      if (res.getResponseCode() >= 200 && res.getResponseCode() < 300) {
        const json = JSON.parse(res.getContentText() || '{}');
        const list = Array.isArray(json) ? json : (json.data || json.transactions || []);
        if (list.length > 0) return list;
      }
    } catch (_) {
      // 次の候補URLを試行
    }
  }
  return [];
}

function mtFetchWalletTransactionsCached(address) {
  const cache = CacheService.getScriptCache();
  const cacheKey = 'wallet_tx_v2_' + address;
  const cached = cache.get(cacheKey);
  if (cached) {
    try {
      return JSON.parse(cached);
    } catch (_) {
      // キャッシュ破損時は再取得
    }
  }

  const encoded = encodeURIComponent(address);
  const addrRes = UrlFetchApp.fetch('https://mpchain.info/api/address/' + encoded, { muteHttpExceptions: true });
  const addrCode = addrRes.getResponseCode();
  if (addrCode < 200 || addrCode >= 300) {
    return { ok: false, error: 'mpchain status ' + addrCode, address, balances: [], txs: [] };
  }

  let raw = {};
  try {
    raw = JSON.parse(addrRes.getContentText() || '{}');
  } catch (err) {
    return { ok: false, error: 'invalid mpchain response', address, balances: [], txs: [] };
  }

  // 1. 保有アセット / トークン残高一覧（/api/balances/{address}）
  const rawBalances = mtFetchMpchainList([
    'https://mpchain.info/api/balances/' + encoded + '/1/30',
    'https://mpchain.info/api/balances/' + encoded
  ]);
  const balanceAssetNames = rawBalances.map(b => String(b.asset || '').trim()).filter(Boolean);
  const cardDetailMap = mtFetchMonacardDetailsByAssets(balanceAssetNames);

  const balances = rawBalances.slice(0, 30).map(b => {
    const asset = String(b.asset || '').trim();
    const longname = String(b.asset_longname || '').trim();
    const card = cardDetailMap[asset] || (longname ? cardDetailMap[longname] : null);
    const isMonacard = Boolean(card);
    return {
      asset,
      displayName: (card && card.card_name) || longname || asset,
      assetLongname: longname,
      quantity: b.quantity !== undefined ? String(b.quantity) : '',
      description: String((card && card.add_description) || b.description || '').slice(0, 80),
      isMonacard,
      ownerName: (card && card.owner_name) ? String(card.owner_name) : '',
      tag: (card && card.tag) ? String(card.tag) : '',
      url: isMonacard
        ? 'https://card.mona.jp/explorer/card_detail?asset=' + encodeURIComponent(asset)
        : 'https://mpchain.info/asset/' + encodeURIComponent(asset)
    };
  });

  // 2. 入出金・送金履歴（address内transactions → history → sends の順で取得）
  let rawTxs = Array.isArray(raw.transactions) ? raw.transactions : [];
  if (!rawTxs.length) {
    rawTxs = mtFetchMpchainList([
      'https://mpchain.info/api/history/' + encoded + '/1/20',
      'https://mpchain.info/api/sends/' + encoded + '/1/20'
    ]);
  }

  const txs = rawTxs.slice(0, 20).map(tx => {
    const rawTs = tx.timestamp !== undefined ? Number(tx.timestamp) : (tx.block_time !== undefined ? Number(tx.block_time) : null);
    const timestamp = rawTs && !isNaN(rawTs) ? (rawTs < 1e12 ? rawTs * 1000 : rawTs) : null;
    const direction = tx.direction || (tx.source === address ? 'out' : (tx.destination === address ? 'in' : ''));
    const amountVal = tx.quantity !== undefined ? tx.quantity : (tx.amount !== undefined ? tx.amount : '');
    return {
      txid: tx.tx_hash || tx.txid || tx.hash || '',
      timestamp,
      type: tx.type || 'send',
      direction,
      asset: tx.asset_longname || tx.asset || '',
      amount: amountVal !== '' ? String(amountVal) : '',
      counterparty: direction === 'out' ? (tx.destination || '') : (tx.source || ''),
      memo: tx.memo ? String(tx.memo).slice(0, 80) : ''
    };
  });

  const assetsField = raw.assets || raw.balances || [];
  const assetsCount = balances.length > 0
    ? balances.length
    : (typeof raw.assets === 'object' && raw.assets !== null
      ? (raw.assets.held !== undefined ? Number(raw.assets.held) : (Array.isArray(assetsField) ? assetsField.length : Object.keys(assetsField).length))
      : (Array.isArray(assetsField) ? assetsField.length : 0));

  const payload = {
    ok: true,
    address,
    monaBalance: raw.mona_balance || raw.estimated_balance || (raw.estimated_value && raw.estimated_value.mona) || null,
    xmpBalance: raw.xmp_balance || (raw.estimated_value && raw.estimated_value.xmp) || null,
    estimatedBalance: raw.mona_balance || raw.estimated_balance || (raw.estimated_value && raw.estimated_value.mona) || null,
    assetsCount,
    balances,
    txs
  };

  try {
    const serialized = JSON.stringify(payload);
    if (serialized.length < 95000) {
      cache.put(cacheKey, serialized, 120);
    }
  } catch (_) {
    // キャッシュ書き込み失敗は無視
  }
  return payload;
}

function mtSummarizeWithGemini(title, url, sourceName) {
  const apiKey = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!apiKey) return `${sourceName}の新着項目です。`;

  const endpoint = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=' + encodeURIComponent(apiKey);
  const prompt = `モナコイン系ニュース紙「モナタイムズ」向けに、次の項目を日本語で1〜2文（80文字以内）で簡潔に要約してください。\n掲載元: ${sourceName}\n見出し: ${title}\nURL: ${url}`;

  const res = UrlFetchApp.fetch(endpoint, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }]
    }),
    muteHttpExceptions: true
  });

  if (res.getResponseCode() !== 200) return `${sourceName}の新着項目です。`;
  const json = JSON.parse(res.getContentText() || '{}');
  const text = json.candidates && json.candidates[0] && json.candidates[0].content && json.candidates[0].content.parts && json.candidates[0].content.parts[0].text;
  return (text || `${sourceName}の新着項目です。`).trim();
}

function mtPlanSourceChangeWithAI(instruction, currentSources) {
  const apiKey = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!apiKey) return mtBuildFallbackPlan(instruction);

  const endpoint = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=' + encodeURIComponent(apiKey);
  const prompt = [
    'あなたはモナタイムズの監視ソース管理アシスタントです。JSONのみを返してください。',
    '形式: {"op":"add|enable|disable","name":"","url":"","type":"site|monacard|monadom","mode":"rss|html","priority":"high|normal","enabled":true}',
    '既存sources: ' + JSON.stringify(currentSources.slice(0, 30)),
    '指示: ' + instruction
  ].join('\n');

  const res = UrlFetchApp.fetch(endpoint, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json' }
    }),
    muteHttpExceptions: true
  });

  if (res.getResponseCode() !== 200) return mtBuildFallbackPlan(instruction);
  const json = JSON.parse(res.getContentText() || '{}');
  const text = json.candidates && json.candidates[0] && json.candidates[0].content && json.candidates[0].content.parts && json.candidates[0].content.parts[0].text;
  try {
    return JSON.parse(text);
  } catch (_) {
    return mtBuildFallbackPlan(instruction);
  }
}

function mtApplySourcePlanToSheet(plan) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MT_SHEETS.sources);
  if (!sheet) throw new Error('sources sheet not found');

  const values = sheet.getDataRange().getValues();
  const headers = values[0] || ['name', 'url', 'type', 'mode', 'priority', 'enabled'];
  const nameCol = Math.max(0, headers.indexOf('name'));
  const urlCol = Math.max(0, headers.indexOf('url'));
  const enabledCol = headers.indexOf('enabled') >= 0 ? headers.indexOf('enabled') : 5;

  if (plan.op === 'enable' || plan.op === 'disable') {
    const targetEnabled = plan.op === 'enable';
    let updated = 0;
    for (let r = 1; r < values.length; r++) {
      const rowName = String(values[r][nameCol] || '');
      const rowUrl = String(values[r][urlCol] || '');
      if ((plan.name && rowName.indexOf(plan.name) >= 0) || (plan.url && rowUrl === plan.url)) {
        sheet.getRange(r + 1, enabledCol + 1).setValue(targetEnabled);
        updated++;
      }
    }
    return { op: plan.op, updated };
  }

  const rawUrl = String(plan.url || '').trim();
  if (rawUrl && !mtIsSafeHttpUrl(rawUrl)) {
    throw new Error('invalid url scheme (only http/https allowed)');
  }

  const newRecord = {
    name: mtSanitizeCell(plan.name || '新規ソース'),
    url: mtSanitizeCell(rawUrl),
    type: mtSanitizeCell(plan.type || 'site'),
    mode: mtSanitizeCell(plan.mode || 'html'),
    priority: mtSanitizeCell(plan.priority || 'high'),
    enabled: plan.enabled !== false
  };

  // 同一URLが既にあれば重複追加せず更新
  if (rawUrl) {
    for (let r = 1; r < values.length; r++) {
      if (String(values[r][urlCol] || '').trim() === rawUrl) {
        const updatedRow = headers.map((h, i) => (h in newRecord ? newRecord[h] : values[r][i]));
        sheet.getRange(r + 1, 1, 1, updatedRow.length).setValues([updatedRow]);
        return { op: 'update', name: newRecord.name, url: rawUrl };
      }
    }
  }

  const rowToAppend = headers.map(h => (h in newRecord ? newRecord[h] : ''));
  sheet.appendRow(rowToAppend);
  return { op: 'add', name: newRecord.name, url: rawUrl };
}

function mtBuildFallbackPlan(instruction) {
  const urlMatch = String(instruction).match(/https?:\/\/[^\s]+/i);
  const disable = /停止|無効|外す|off/i.test(instruction);
  return {
    op: disable ? 'disable' : 'add',
    name: /モナ茶屋/i.test(instruction) ? 'モナ茶屋' : (/もなとーく|モナトーク/i.test(instruction) ? 'もなとーく' : '新規ソース'),
    url: urlMatch ? urlMatch[0] : '',
    type: /モナカード/i.test(instruction) ? 'monacard' : 'site',
    mode: 'html',
    priority: /最優先|優先|高/i.test(instruction) ? 'high' : 'normal',
    enabled: !disable
  };
}

function mtReadSourcesSheet() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MT_SHEETS.sources);
  if (!sheet) return [];
  const rows = sheet.getDataRange().getValues();
  if (rows.length <= 1) return [];
  const headers = rows[0];
  return rows.slice(1).map(r => {
    const obj = {};
    headers.forEach((h, i) => obj[h] = r[i]);
    return obj;
  });
}

function mtReadItemsSheet() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MT_SHEETS.items);
  if (!sheet) return [];
  const rows = sheet.getDataRange().getValues();
  if (rows.length <= 1) return [];
  const headers = rows[0];
  return rows.slice(1).map(r => {
    const obj = {};
    headers.forEach((h, i) => obj[h] = r[i]);
    return obj;
  }).reverse();
}

function mtAppendLog(kind, detail) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MT_SHEETS.logs);
  if (!sheet) return;
  sheet.appendRow([new Date().toISOString(), mtSanitizeCell(kind), mtSanitizeCell(detail)]);
}

function mtIsValidMonacoinAddress(address) {
  const s = String(address || '').trim();
  if (!s || s.length > 90) return false;
  return /^[MP3][a-km-zA-HJ-NP-Z1-9]{25,34}$/.test(s) || /^mona1[ac-hj-np-z02-9]{11,71}$/i.test(s);
}

function mtIsSafeHttpUrl(url) {
  return /^https?:\/\/[^\s"'<>]+$/i.test(String(url || '').trim());
}

function mtSanitizeCell(value) {
  if (typeof value !== 'string') return value;
  return /^[\s]*[=+\-@]/.test(value) ? "'" + value : value;
}

function mtResolveUrl(base, href) {
  try {
    if (/^https?:\/\//i.test(href)) return href;
    const originMatch = String(base).match(/^(https?:\/\/[^/]+)/i);
    if (!originMatch) return href;
    const origin = originMatch[1];
    if (href.startsWith('/')) return origin + href;
    const dir = String(base).replace(/[^/]*$/, '');
    return dir + href;
  } catch (_) {
    return href;
  }
}

function mtStripTags(html) {
  return String(html).replace(/<[^>]*>/g, ' ');
}

function mtChildText(el, tagName, ns) {
  const child = (ns ? el.getChild(tagName, ns) : null) || el.getChild(tagName);
  return child ? child.getText() : '';
}

function mtJsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}