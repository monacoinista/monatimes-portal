const MT_SHEETS = {
  sources: 'sources',
  items: 'items',
  logs: 'logs',
  snapshot: 'snapshot',
  backnumbers: 'backnumbers',
  reader_stats: 'reader_stats',
  monameshi_lore: 'monameshi_lore',
  monameshi_stories: 'monameshi_stories',
  admin_summary: 'admin_summary',
  events: 'events',
  event_ng_words: 'event_ng_words',
  event_interests: 'event_interests',
  article_tips: 'article_tips'
};

const MT_TIP_RECEIVE_ADDRESS = 'MCSRdPZ8ts73rBqB6HcoNiB2DrCT4TmiX7';

const MT_PRIORITY_KEYWORDS = ['モナ茶屋', 'もなとーく', 'モナトーク', 'monachaya', 'monatalk'];
const MT_EXCLUDED_KEYWORDS = [];
const MT_MIN_PUBLISHED_MS = new Date('2026-01-01T00:00:00+09:00').getTime();

function mtIsExcludedSource(obj) {
  const hay = `${(obj && obj.source) || ''} ${(obj && obj.name) || ''} ${(obj && obj.url) || ''}`.toLowerCase();
  return MT_EXCLUDED_KEYWORDS.some(k => hay.includes(k.toLowerCase()));
}

function mtIsFrom2026(isoOrDate) {
  if (!isoOrDate) return true;
  const t = new Date(isoOrDate).getTime();
  if (isNaN(t)) return true;
  return t >= MT_MIN_PUBLISHED_MS;
}

function doGet(e) {
  const params = (e && e.parameter) || {};
  const action = String(params.action || 'feed');

  // 手動メンテナンスモード（スクリプトプロパティ MAINTENANCE_MODE=true で即時切替可能）
  const maintFlag = String(PropertiesService.getScriptProperties().getProperty('MAINTENANCE_MODE') || '').toLowerCase();
  if (maintFlag === 'true' || maintFlag === '1') {
    const maintMsg = PropertiesService.getScriptProperties().getProperty('MAINTENANCE_MESSAGE')
      || 'ただいま紙面・システムのメンテナンス中です。しばらくしてから再読み込みしてください。';
    return mtJsonResponse({ ok: false, maintenance: true, message: maintMsg });
  }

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

  // 1c. 記事別投げ銭集計（n-ista.org 記事ごとの応援件数・受取額）
  if (action === 'article_tips') {
    const articleId = String(params.articleId || '').trim();
    return mtJsonResponse(mtGetArticleTipsSummary(articleId));
  }

  // 2. オンチェーン速報（snapshot シートから事前取得済みを返却）
  if (action === 'onchain') {
    return mtJsonResponse(mtGetSnapshotOrRefresh('onchain_feed'));
  }

  // 2b. モナダム速報（snapshot シートから事前取得済みを返却）
  if (action === 'monadom') {
    return mtJsonResponse(mtGetSnapshotOrRefresh('monadom_feed'));
  }

  // 2c. 新着モナカード速報（snapshot シートから事前取得済みを返却＋配布イベントはライブキャッシュで補完）
  if (action === 'monacard') {
    const snap = mtGetSnapshotOrRefresh('monacard_feed') || {};
    const liveDrops = mtGetLiveMonacardDropsCached(Array.isArray(snap.drops) ? snap.drops : []);
    return mtJsonResponse(Object.assign({}, snap, { drops: liveDrops }));
  }

  // 2h. 太陽光採掘室テレメトリ（オンデマンド・CacheService 3分キャッシュ）
  if (action === 'mining') {
    return mtJsonResponse(mtFetchMiningStatusCached());
  }

  // 2d. 読者チェックイン（ウォレット連携済み読者の匿名ユニーク集計＋勢いヒートマップ＋番組表資格状態返却）
  if (action === 'reader_checkin') {
    const address = String(params.address || '').trim();
    if (!address || !mtIsValidMonacoinAddress(address)) {
      return mtJsonResponse({ ok: false, error: 'invalid monacoin address' });
    }
    const anonId = mtRecordReaderVisit(address);
    let eventStatus = { loginDays: 0, eventEligible: false, heldAssets: null, eligibleReason: 'ineligible' };
    try {
      eventStatus = mtGetViewerEventStatus(anonId, { checkAssets: false });
    } catch (err) {
      mtAppendLog('event_status_error', String(err.message || err));
    }
    return mtJsonResponse({
      ok: true,
      heatmap: mtBuildReaderHeatmap(84, anonId),
      anonId,
      loginDays: eventStatus.loginDays,
      eventEligible: eventStatus.eventEligible,
      eventTrusted: eventStatus.eventEligible,
      eligibleReason: eventStatus.eligibleReason
    });
  }

  // 2g. モナ番組表（ライブ配信・モナダム・イベント予定）
  if (action === 'events') {
    const address = String(params.address || '').trim();
    const resObj = {
      ok: true,
      events: mtGetLiveEventsCached(),
      fetchedAt: new Date().toISOString()
    };
    if (address && mtIsValidMonacoinAddress(address)) {
      const anonId = mtHashReaderAddress(address);
      const evStatus = mtGetViewerEventStatus(anonId, { address, checkAssets: true });
      resObj.anonId = anonId;
      resObj.loginDays = evStatus.loginDays;
      resObj.heldAssets = evStatus.heldAssets;
      resObj.eventEligible = evStatus.eventEligible;
      resObj.eventTrusted = evStatus.eventEligible;
      resObj.eligibleReason = evStatus.eligibleReason;
    }
    return mtJsonResponse(resObj);
  }

  // 2e. 朝刊バックナンバー（過去ログ倉庫：ウォレット連携必須）
  if (action === 'backnumbers') {
    const address = String(params.address || '').trim();
    if (!address || !mtIsValidMonacoinAddress(address)) {
      return mtJsonResponse({
        ok: false,
        loginRequired: true,
        error: '過去ログ倉庫の閲覧にはウォレット連携（Mpurse / Monakeys）が必要です。'
      });
    }
    const anonId = mtRecordReaderVisit(address);
    return mtJsonResponse({
      ok: true,
      items: mtReadBacknumbers(30),
      heatmap: mtBuildReaderHeatmap(84, anonId)
    });
  }

  // 2f. もなめし年代記・最新話（ログイン特典：ウォレット連携必須・publishDate 予約公開対応）
  if (action === 'monameshi_story') {
    const address = String(params.address || '').trim();
    const frontSnap = mtReadSnapshotFromSheet('front_extras') || {};
    const monatalkList = Array.isArray(frontSnap.featuredMonatalk) ? frontSnap.featuredMonatalk : [];
    const nistaList = (Array.isArray(frontSnap.featuredNistaBlog) && frontSnap.featuredNistaBlog.length)
      ? frontSnap.featuredNistaBlog
      : mtFetchNistaBlogArticles(50, { includeAllYears: true });
    const jstDate = mtGetJstDateString(new Date());
    const bundle = mtBuildMonameshiStoryBundle(monatalkList, jstDate, nistaList);
    if (!address || !mtIsValidMonacoinAddress(address)) {
      return mtJsonResponse({
        ok: false,
        loginRequired: true,
        error: 'もなめし年代記（最新話）の閲覧にはウォレット連携（Mpurse / Monakeys）が必要です。',
        teaser: bundle.teaser,
        publicStories: bundle.publicStories,
        nextSchedule: bundle.nextSchedule,
        archiveIndexUrl: bundle.archiveIndexUrl,
        archiveList: bundle.archiveList
      });
    }
    const anonId = mtRecordReaderVisit(address);
    mtIncrementDailyMetric('storyViews');
    return mtJsonResponse({
      ok: true,
      loginRequired: false,
      latest: bundle.latest,
      story: bundle.latest,
      publishedStories: bundle.publishedStories,
      publicStories: bundle.publicStories,
      stories: bundle.publishedStories,
      nextSchedule: bundle.nextSchedule,
      archiveIndexUrl: bundle.archiveIndexUrl,
      archiveList: bundle.archiveList,
      heatmap: mtBuildReaderHeatmap(84, anonId)
    });
  }

  // 3. 公開紙面フィード（事前保存済みの総合面スナップショット＆日替わり朝刊コーナーを同梱・閲覧時は外部通信ゼロ）
  mtIncrementDailyMetric('feedPv');
  const items = mtReadItemsSheet();
  const frontExtras = mtGetSnapshotOrRefresh('front_extras') || {};
  const dailyEdition = mtReadSnapshotFromSheet('daily_edition') || frontExtras.dailyEdition || null;
  if (dailyEdition && dailyEdition.date && dailyEdition.history) {
    const latestHist = mtPickMonacoinHistoryForDate(dailyEdition.date);
    if (latestHist && latestHist.url && dailyEdition.history.url !== latestHist.url) {
      dailyEdition.history = Object.assign({}, dailyEdition.history, {
        era: latestHist.era,
        title: latestHist.title,
        url: latestHist.url,
        sourceLabel: latestHist.sourceLabel
      });
    }
  }
  const backnumberDates = mtListBacknumberSummaries(30);
  const readerHeatmap = mtGetReaderHeatmapCached(84);
  const liveChaya = mtGetLiveMonachayaThreadsCached(frontExtras);
  const liveDrops = mtGetLiveMonacardDropsCached(Array.isArray(frontExtras.featuredDrops) ? frontExtras.featuredDrops : []);
  const todayJst = mtGetJstDateString(new Date());
  const latestMonameshiStory = mtGetLatestMonameshiTeaserCached(todayJst, frontExtras);
  return mtJsonResponse({
    updatedAt: frontExtras.updatedAt || new Date().toISOString(),
    monachayaUpdatedAt: liveChaya.fetchedAt || frontExtras.updatedAt || new Date().toISOString(),
    count: items.length,
    onchainDigest: frontExtras.onchainDigest || null,
    monadomSpotlight: frontExtras.monadomSpotlight || null,
    featuredMonacards: frontExtras.featuredMonacards || [],
    featuredDrops: liveDrops.slice(0, 3),
    featuredMonacotto: frontExtras.featuredMonacotto || [],
    featuredMonacharat: frontExtras.featuredMonacharat || [],
    featuredOnchain: frontExtras.featuredOnchain || [],
    featuredMonachaya: liveChaya.items,
    featuredMonatalk: frontExtras.featuredMonatalk || [],
    featuredNistaBlog: frontExtras.featuredNistaBlog || [],
    featuredMonaledge: frontExtras.featuredMonaledge || [],
    featuredMonadomWiki: frontExtras.featuredMonadomWiki || [],
    featuredNoteJungjung: frontExtras.featuredNoteJungjung || [],
    featuredYoutube: frontExtras.featuredYoutube || [],
    featuredMonaTools: frontExtras.featuredMonaTools || [],
    featuredChronicle: frontExtras.featuredChronicle || [],
    featuredUpdates: frontExtras.featuredUpdates || [],
    featuredEvents: mtGetLiveEventsCached(),
    topicClusters: frontExtras.topicClusters || [],
    latestMonameshiStory,
    dailyEdition,
    backnumberDates,
    readerHeatmap,
    items
  });
}

function doPost(e) {
  const maintFlag = String(PropertiesService.getScriptProperties().getProperty('MAINTENANCE_MODE') || '').toLowerCase();
  if (maintFlag === 'true' || maintFlag === '1') {
    const maintMsg = PropertiesService.getScriptProperties().getProperty('MAINTENANCE_MESSAGE')
      || 'ただいま紙面・システムのメンテナンス中です。しばらくしてから再読み込みしてください。';
    return mtJsonResponse({ ok: false, maintenance: true, error: maintMsg });
  }

  let body = null;
  try {
    const raw = e && e.postData && e.postData.contents;
    if (raw) body = JSON.parse(raw);
  } catch (_) {
    return mtJsonResponse({ ok: false, error: 'invalid json payload' });
  }

  const action = String((body && body.action) || '');
  if (action === 'register_event') {
    return mtJsonResponse(mtRegisterEvent(body));
  }
  if (action === 'cancel_event') {
    return mtJsonResponse(mtCancelEvent(body));
  }
  if (action === 'toggle_event_interest') {
    return mtJsonResponse(mtToggleEventInterest(body));
  }
  if (action === 'record_tip') {
    return mtJsonResponse(mtRecordArticleTip(body));
  }

  // 上記以外の公開Webフォーム経由のソース編集機能は廃止（管理はシート／ローカル環境から実施）
  return mtJsonResponse({ ok: false, error: 'method not allowed' });
}

// クロール・修復・スナップショットの実行時間バジェット＆AI呼び出し上限（GAS 6分上限対策）
const MT_CRAWL_BUDGET_MS = 240000;               // ソフト上限 240秒（6分ハード上限まで120秒余白）
const MT_CRAWL_REPAIR_BUDGET_MS = 60000;         // 修復フェーズは開始60秒以内のみ実行
const MT_CRAWL_SNAPSHOT_MIN_REMAIN_MS = 60000;   // runCrawlAndSummarize末尾でスナップショットを回す最低残りバジェット（60秒＝ハード上限まで180秒余白）
const MT_CRAWL_MAX_AI_SUMMARIES = 5;             // 1回の runCrawlAndSummarize あたりの記事AI要約上限
const MT_REPAIR_SUMMARY_MAX_TARGETS = 3;         // 1回あたりの定型文サマリー修復上限（旧8→3）
const MT_REPAIR_SUMMARY_MAX_FETCHES = 3;         // 1回あたりの定型文修復用HTML取得上限
const MT_SLOW_FETCH_LOG_MS = 3000;               // 3秒以上かかった UrlFetchApp を slow_fetch として記録
const MT_GEMINI_CIRCUIT_BREAKER_LIMIT = 2;       // 同一実行内でGemini非404エラーが2回続いたら残りをフォールバックへ切替

function mtMaskUrlForLog(url) {
  return String(url || '').replace(/[?#].*$/, '').slice(0, 140);
}

function mtCreateRunBudget(maxMs, label, options) {
  const opts = options || {};
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : () => Date.now();
  const startMs = nowFn();
  const limitMs = typeof maxMs === 'number' && maxMs > 0 ? maxMs : MT_CRAWL_BUDGET_MS;
  const maxAiCalls = typeof opts.maxAiCalls === 'number' && opts.maxAiCalls >= 0
    ? opts.maxAiCalls
    : MT_CRAWL_MAX_AI_SUMMARIES;
  const ctx = {
    label: String(label || 'job'),
    startMs,
    maxMs: limitMs,
    nowFn,
    aiCalls: 0,
    aiSkipped: 0,
    maxAiCalls,
    geminiFailures: 0,
    geminiDisabled: false,
    timings: [],
    slowFetches: [],
    elapsedMs() { return Math.max(0, nowFn() - startMs); },
    remainingMs() { return Math.max(0, limitMs - Math.max(0, nowFn() - startMs)); },
    isExpired(reserveMs) {
      const r = typeof reserveMs === 'number' && reserveMs > 0 ? reserveMs : 0;
      return (nowFn() - startMs) + r >= limitMs;
    },
    mark(step, ms) {
      ctx.timings.push({ step: String(step), ms: Math.max(0, Math.round(ms)) });
    },
    formatTimings() {
      return ctx.timings.map(t => `${t.step}:${t.ms}ms`).join(',');
    },
    recordSlowFetch(tag, url, ms, status) {
      const entry = {
        tag: String(tag || 'fetch'),
        url: mtMaskUrlForLog(url),
        ms: Math.max(0, Math.round(ms)),
        status: status === undefined ? 'err' : status
      };
      ctx.slowFetches.push(entry);
      if (ctx.slowFetches.length <= 10) {
        mtAppendLog('slow_fetch', `tag=${entry.tag} ms=${entry.ms} status=${entry.status} url=${entry.url}`);
      }
    }
  };
  return ctx;
}

function mtTimedFetch(tag, url, fetchOptions, budgetCtx) {
  const nowFn = (budgetCtx && typeof budgetCtx.nowFn === 'function') ? budgetCtx.nowFn : () => Date.now();
  const t0 = nowFn();
  try {
    const res = UrlFetchApp.fetch(url, fetchOptions || { muteHttpExceptions: true });
    const elapsed = nowFn() - t0;
    const code = res && typeof res.getResponseCode === 'function' ? res.getResponseCode() : 0;
    if (elapsed >= MT_SLOW_FETCH_LOG_MS) {
      if (budgetCtx && typeof budgetCtx.recordSlowFetch === 'function') {
        budgetCtx.recordSlowFetch(tag, url, elapsed, code);
      } else {
        mtAppendLog('slow_fetch', `tag=${tag} ms=${Math.round(elapsed)} status=${code} url=${mtMaskUrlForLog(url)}`);
      }
    }
    return res;
  } catch (err) {
    const elapsed = nowFn() - t0;
    if (budgetCtx && typeof budgetCtx.recordSlowFetch === 'function') {
      budgetCtx.recordSlowFetch(tag, url, elapsed, 'err');
    } else {
      mtAppendLog('slow_fetch', `tag=${tag} ms=${Math.round(elapsed)} status=err url=${mtMaskUrlForLog(url)}`);
    }
    throw err;
  }
}

// 別トリガー推奨①：巡回のみ実行（修復・スナップショットは別トリガーへ分離）
function runCrawlOnly() {
  return runCrawlAndSummarize({ runRepair: false, runSnapshot: false });
}

// 別トリガー推奨②：修復処理のみ単独実行（1日1回・深夜推奨）
function runMaintenanceRepairs() {
  const budget = mtCreateRunBudget(180000, 'runMaintenanceRepairs', { maxAiCalls: 5 });
  const t0 = budget.nowFn();
  let untitled = 0;
  let summaries = 0;
  let legacyRemoved = 0;
  try {
    untitled = mtRepairUntitledSheetRows({ maxTargets: 5, maxHtmlFetches: 2, budgetCtx: budget });
  } catch (err) {
    mtAppendLog('repair_untitled_error', String(err.message || err));
  }
  budget.mark('untitled', budget.nowFn() - t0);

  if (!budget.isExpired(45000)) {
    const t1 = budget.nowFn();
    try {
      summaries = mtRepairBoilerplateSummaries({ maxTargets: 5, maxHtmlFetches: 5, budgetCtx: budget });
    } catch (err) {
      mtAppendLog('repair_summary_error', String(err.message || err));
    }
    budget.mark('summary', budget.nowFn() - t1);
  }

  const t2 = budget.nowFn();
  try {
    legacyRemoved = mtRemoveLegacyMonachayaSheetRows();
  } catch (err) {
    mtAppendLog('monachaya_cleanup_error', String(err.message || err));
  }
  budget.mark('legacy_cleanup', budget.nowFn() - t2);

  mtAppendLog('runMaintenanceRepairs', `untitled=${untitled} summaries=${summaries} legacy=${legacyRemoved} totalMs=${budget.elapsedMs()} ai=${budget.aiCalls}/${budget.maxAiCalls} steps=[${budget.formatTimings()}]`);
  return { untitled, summaries, legacyRemoved, totalMs: budget.elapsedMs(), timings: budget.timings, slowFetches: budget.slowFetches };
}

// 12時間トリガーから呼ぶメイン関数（単独実行でも経過時間バジェット＋AI上限＋段階スキップで6分上限を回避）
function runCrawlAndSummarize(options) {
  const opts = options || {};
  const runRepair = opts.runRepair !== false;
  const runSnapshot = opts.runSnapshot !== false;
  const budgetMs = typeof opts.budgetMs === 'number' && opts.budgetMs > 0 ? opts.budgetMs : MT_CRAWL_BUDGET_MS;
  const maxAiSummaries = typeof opts.maxAiSummaries === 'number' && opts.maxAiSummaries >= 0
    ? opts.maxAiSummaries
    : MT_CRAWL_MAX_AI_SUMMARIES;
  const budget = mtCreateRunBudget(budgetMs, 'runCrawlAndSummarize', { maxAiCalls: maxAiSummaries, nowFn: opts.nowFn });
  const deferred = [];

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sourcesSheet = ss.getSheetByName(MT_SHEETS.sources);
  const itemsSheet = ss.getSheetByName(MT_SHEETS.items);
  if (!sourcesSheet || !itemsSheet) {
    throw new Error('sources または items シートが見つかりません');
  }

  // 0. 既存の「無題」行に後から正式タイトルが付いていれば自動修復
  if (runRepair && budget.elapsedMs() < MT_CRAWL_REPAIR_BUDGET_MS && !budget.isExpired(60000)) {
    const tStep = budget.nowFn();
    try {
      mtRepairUntitledSheetRows({ budgetCtx: budget });
    } catch (err) {
      mtAppendLog('repair_untitled_error', String(err.message || err));
    }
    budget.mark('repair_untitled', budget.nowFn() - tStep);
  } else if (runRepair) {
    deferred.push('repair_untitled');
  }

  // 0b. 既存の「〜の新着項目です。」固定文サマリーを RSS 抜粋または AI 要約で自動修復（件数上限＋バジェット付き）
  if (runRepair && budget.elapsedMs() < MT_CRAWL_REPAIR_BUDGET_MS && !budget.isExpired(60000)) {
    const tStep = budget.nowFn();
    try {
      mtRepairBoilerplateSummaries({
        maxTargets: MT_REPAIR_SUMMARY_MAX_TARGETS,
        maxHtmlFetches: MT_REPAIR_SUMMARY_MAX_FETCHES,
        budgetCtx: budget
      });
    } catch (err) {
      mtAppendLog('repair_summary_error', String(err.message || err));
    }
    budget.mark('repair_summary', budget.nowFn() - tStep);
  } else if (runRepair) {
    deferred.push('repair_summary');
  }

  const sources = mtReadSourcesSheet().filter(s => mtIsEnabled(s.enabled) && !mtIsExcludedSource(s));
  const sortedSources = sources.sort((a, b) => mtPriorityScore(b) - mtPriorityScore(a));
  const existingUrls = new Set(
    mtReadItemsSheet()
      .map(i => String(i.url || '').trim())
      .filter(Boolean)
  );

  const newEntries = [];

  // 1. 専用API/RSS以外の登録サイトを巡回（専用取得済みサイトへの汎用HTMLスクレイプによるメニュー誤取得・偽日付混入を防止）
  const tCrawl = budget.nowFn();
  for (const src of sortedSources) {
    if (budget.isExpired(45000)) {
      deferred.push('crawl_sources');
      break;
    }
    const url = String(src.url || '').trim();
    if (!url || mtIsDedicatedCrawlerHost(url)) continue;

    try {
      const mode = String(src.mode || 'html').toLowerCase();
      const type = String(src.type || 'site').toLowerCase();
      const name = String(src.name || url);

      const candidates = mode === 'rss'
        ? mtFetchRssCandidates(url, name, type, budget)
        : mtFetchTopPageLinkCandidates(url, name, type, budget);

      const limit = mtPriorityScore(src) > 0 ? 8 : 5;
      for (const cand of candidates.slice(0, limit)) {
        if (budget.isExpired(30000)) {
          deferred.push('crawl_items');
          break;
        }
        if (!cand.url || existingUrls.has(cand.url)) continue;
        if (!mtIsFrom2026(cand.publishedAt)) continue;
        existingUrls.add(cand.url);
        const summary = mtSummarizeWithGemini(cand.title, cand.url, name, cand.summary || '', { budgetCtx: budget });
        newEntries.push({
          type: cand.type || type || 'site',
          source: name,
          title: cand.title,
          url: cand.url,
          image: cand.image || '',
          summary,
          publishedAt: cand.publishedAt || new Date().toISOString()
        });
      }
    } catch (err) {
      mtAppendLog('crawl_error', `${src.name || src.url}: ${err.message || err}`);
    }
  }
  budget.mark('crawl', budget.nowFn() - tCrawl);

  // 1b. モナ茶屋は公式RSSスナップショット(front_extras.featuredMonachaya)で常に最新状態へ同期する。
  // 非表示・削除投稿が items シートへ残留するのを防ぐため、シート上の旧モナ茶屋行を自動整理する
  const tCleanup = budget.nowFn();
  try {
    mtRemoveLegacyMonachayaSheetRows(itemsSheet);
  } catch (err) {
    mtAppendLog('monachaya_cleanup_error', String(err.message || err));
  }
  budget.mark('cleanup', budget.nowFn() - tCleanup);

  // 1c. もなとーくの個別記事を公式RSS＋トップ画像から取得して追記
  if (!budget.isExpired(30000)) {
    const tStep = budget.nowFn();
    try {
      const talkArticles = mtFetchMonatalkArticles(6);
      for (const art of talkArticles) {
        if (!art.url || existingUrls.has(art.url)) continue;
        existingUrls.add(art.url);
        newEntries.push(art);
      }
    } catch (err) {
      mtAppendLog('monatalk_error', String(err.message || err));
    }
    budget.mark('monatalk', budget.nowFn() - tStep);
  } else {
    deferred.push('monatalk');
  }

  // 1d. Monacard chronicle の直近お知らせ（30日以内）を取得して追記
  if (!budget.isExpired(30000)) {
    const tStep = budget.nowFn();
    try {
      const chronicleNews = mtFetchChronicleNews(30);
      for (const n of chronicleNews) {
        if (!n.url || existingUrls.has(n.url)) continue;
        existingUrls.add(n.url);
        newEntries.push(n);
      }
    } catch (err) {
      mtAppendLog('chronicle_error', String(err.message || err));
    }
    budget.mark('chronicle', budget.nowFn() - tStep);
  } else {
    deferred.push('chronicle');
  }

  // 2. 新着モナカードを追加（モナダムタグ付きは自動で monadom 分類）
  if (!budget.isExpired(30000)) {
    const tStep = budget.nowFn();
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
    budget.mark('monacard', budget.nowFn() - tStep);
  } else {
    deferred.push('monacard');
  }

  // 3. 新着モナダム注目1試合＆公式カード3枚を追加（全試合はモナダム面でリアルタイム表示）
  if (!budget.isExpired(30000)) {
    const tStep = budget.nowFn();
    try {
      const duels = mtFetchMonadomDuels(1);
      for (const d of duels) {
        if (!d.url || existingUrls.has(d.url)) continue;
        existingUrls.add(d.url);
        newEntries.push(d);
      }
      const monadomCards = mtFetchMonadomOfficialCards(3);
      for (const card of monadomCards) {
        if (!card.url || existingUrls.has(card.url)) continue;
        existingUrls.add(card.url);
        newEntries.push(card);
      }
    } catch (err) {
      mtAppendLog('monadom_error', String(err.message || err));
    }
    budget.mark('monadom', budget.nowFn() - tStep);
  } else {
    deferred.push('monadom');
  }

  // 4. オンチェーン新着イベント（Monapablock 優先：新規発行・ディスペンサー・購入・配当・告知）を追加
  if (!budget.isExpired(30000)) {
    const tStep = budget.nowFn();
    try {
      const mbItems = mtFetchMonapablockOnchainEvents(6);
      const onchainItems = mbItems.length ? mbItems : mtFetchOnchainEvents(6);
      for (const ev of onchainItems) {
        if (!ev.url || existingUrls.has(ev.url)) continue;
        existingUrls.add(ev.url);
        newEntries.push(ev);
      }
    } catch (err) {
      mtAppendLog('onchain_error', String(err.message || err));
    }
    budget.mark('onchain', budget.nowFn() - tStep);
  } else {
    deferred.push('onchain');
  }

  // 5. items シートへ追記（実シートのヘッダー列順に合わせて動的マッピング、image列がなければ自動追加）
  if (newEntries.length > 0) {
    let lastCol = Math.max(6, itemsSheet.getLastColumn());
    let headers = itemsSheet.getRange(1, 1, 1, lastCol).getValues()[0].map(h => String(h || '').trim());
    if (headers.indexOf('image') < 0 && headers.indexOf('image_url') < 0) {
      itemsSheet.getRange(1, lastCol + 1).setValue('image');
      headers.push('image');
    }
    const nowIso = new Date().toISOString();
    const rows = newEntries.map(entry => {
      const safeImg = mtIsSafeHttpUrl(entry.image) ? String(entry.image).trim() : '';
      const record = {
        id: Utilities.getUuid().replace(/-/g, '').slice(0, 16),
        type: entry.type || 'site',
        source: entry.source || '',
        title: entry.title || '',
        url: entry.url || '',
        image: safeImg,
        image_url: safeImg,
        summary: entry.summary || '',
        publishedAt: entry.publishedAt || nowIso,
        published_at: entry.publishedAt || nowIso,
        fetched_at: nowIso
      };
      return headers.map(h => mtSanitizeCell(h in record ? record[h] : ''));
    });
    itemsSheet.getRange(itemsSheet.getLastRow() + 1, 1, rows.length, rows[0].length).setValues(rows);
  }

  // 巡回後にスナップショット（残りバジェットが十分あるときだけ実行し、修復処理の二重実行も防止）
  if (runSnapshot) {
    if (budget.remainingMs() >= MT_CRAWL_SNAPSHOT_MIN_REMAIN_MS) {
      const tStep = budget.nowFn();
      try {
        refreshPortalSnapshot({ skipRepairs: true, budgetCtx: budget });
      } catch (err) {
        mtAppendLog('snapshot_error', String(err.message || err));
      }
      budget.mark('snapshot', budget.nowFn() - tStep);
    } else {
      deferred.push('snapshot');
      mtAppendLog('crawl_deferred', `skipped=snapshot elapsedMs=${budget.elapsedMs()} remainingMs=${budget.remainingMs()}`);
    }
  }

  const totalMs = budget.elapsedMs();
  mtAppendLog('runCrawlAndSummarize', `added=${newEntries.length} totalMs=${totalMs} ai=${budget.aiCalls}/${budget.maxAiCalls} aiSkipped=${budget.aiSkipped} slowFetches=${budget.slowFetches.length} deferred=${deferred.join(',') || 'none'} steps=[${budget.formatTimings()}]`);
  return {
    added: newEntries.length,
    totalMs,
    aiCalls: budget.aiCalls,
    aiSkipped: budget.aiSkipped,
    deferred,
    timings: budget.timings,
    slowFetches: budget.slowFetches
  };
}

const MT_SNAPSHOT_VERSION = 25;
const MT_MONACARD_DROP_FEED_URL = 'https://drop.n-ista.org/feed.json';
const MT_MONACARD_DROP_API_URL = 'https://script.google.com/macros/s/AKfycbzqIRPXqrJr8EwJ4YxshU0raypJWvk6dJD9ji9a4A8AowgXhHCW3q65gGslR-PytEJp/exec';

// 既存の items シートに「無題」で保存された最新サイト記事があり、元サイト/RSSで後から正式タイトルが付いた場合に自動修復する（最大5件・高速実行）
function mtRepairUntitledSheetRows(options) {
  const opts = options || {};
  const maxTargets = typeof opts.maxTargets === 'number' && opts.maxTargets > 0 ? opts.maxTargets : 5;
  const maxHtmlFetches = typeof opts.maxHtmlFetches === 'number' && opts.maxHtmlFetches >= 0 ? opts.maxHtmlFetches : 2;
  const budgetCtx = opts.budgetCtx || null;

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) return 0;
  const itemsSheet = ss.getSheetByName(MT_SHEETS.items);
  if (!itemsSheet) return 0;
  const values = itemsSheet.getDataRange().getValues();
  if (values.length < 2) return 0;

  const headers = values[0].map(h => String(h || '').trim());
  const titleIdx = headers.indexOf('title');
  const urlIdx = headers.indexOf('url');
  const typeIdx = headers.indexOf('type');
  const pubIdx = headers.indexOf('publishedAt') >= 0 ? headers.indexOf('publishedAt') : headers.indexOf('published_at');
  if (titleIdx < 0 || urlIdx < 0) return 0;

  // 新しい行から最大 maxTargets 件のみ対象（site記事かつ2026年以降・専用APIホスト以外）
  const targets = [];
  for (let r = values.length - 1; r >= 1 && targets.length < maxTargets; r--) {
    const rawTitle = String(values[r][titleIdx] || '').trim();
    const rawUrl = String(values[r][urlIdx] || '').trim();
    const rawType = typeIdx >= 0 ? String(values[r][typeIdx] || '').trim().toLowerCase() : 'site';
    const rawPub = pubIdx >= 0 ? values[r][pubIdx] : '';
    if (!rawUrl || !mtIsSafeHttpUrl(rawUrl)) continue;
    if (rawType && rawType !== 'site') continue;
    if (mtIsDedicatedCrawlerHost(rawUrl)) continue;
    if (rawPub && !mtIsFrom2026(rawPub)) continue;
    if (!rawTitle || rawTitle === '無題') {
      targets.push({ rowNum: r + 1, url: rawUrl });
    }
  }
  if (!targets.length) return 0;

  // 登録済みRSSソースから同一ホストの最新タイトル候補を収集
  const titleByUrl = {};
  const checkedRssHosts = new Set();
  try {
    const targetHosts = new Set(targets.map(t => {
      const m = t.url.match(/^https?:\/\/([^\/]+)/i);
      return m ? m[1].toLowerCase() : '';
    }).filter(Boolean));
    const sources = mtReadSourcesSheet().filter(s => mtIsEnabled(s.enabled) && String(s.mode || '').toLowerCase() === 'rss');
    for (const src of sources) {
      if (budgetCtx && budgetCtx.isExpired(30000)) break;
      const srcUrl = String(src.url || '').trim();
      const m = srcUrl.match(/^https?:\/\/([^\/]+)/i);
      const host = m ? m[1].toLowerCase() : '';
      if (!host || !targetHosts.has(host)) continue;
      checkedRssHosts.add(host);
      try {
        const cands = mtFetchRssCandidates(srcUrl, String(src.name || srcUrl), String(src.type || 'site'), budgetCtx);
        for (const c of cands) {
          const u = String((c && c.url) || '').trim();
          const t = String((c && c.title) || '').trim();
          if (u && t && t !== '無題') {
            titleByUrl[u] = t;
            titleByUrl[u.replace(/^https?:\/\//i, '')] = t;
          }
        }
      } catch (_) {}
    }
  } catch (_) {}

  let repaired = 0;
  let htmlFetched = 0;
  for (const item of targets) {
    if (budgetCtx && budgetCtx.isExpired(30000)) break;
    let fixedTitle = titleByUrl[item.url] || titleByUrl[item.url.replace(/^https?:\/\//i, '')] || '';
    // RSS未登録ホストのみ最大 maxHtmlFetches 件まで記事HTMLの og:title / <title> から補完を試みる
    const hostMatch = item.url.match(/^https?:\/\/([^\/]+)/i);
    const itemHost = hostMatch ? hostMatch[1].toLowerCase() : '';
    if (!fixedTitle && !checkedRssHosts.has(itemHost) && htmlFetched < maxHtmlFetches) {
      htmlFetched++;
      try {
        const res = mtTimedFetch('repair_untitled_html', item.url, { muteHttpExceptions: true, followRedirects: true }, budgetCtx);
        if (res.getResponseCode() >= 200 && res.getResponseCode() < 300) {
          const html = res.getContentText('UTF-8') || '';
          const og = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)
            || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i);
          const tt = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
          const candTitle = mtStripTags((og && og[1]) || (tt && tt[1]) || '').trim();
          if (candTitle && candTitle !== '無題') fixedTitle = candTitle;
        }
      } catch (_) {}
    }
    if (fixedTitle && fixedTitle !== '無題') {
      itemsSheet.getRange(item.rowNum, titleIdx + 1).setValue(mtSanitizeCell(fixedTitle));
      repaired++;
      mtAppendLog('repaired_untitled', `row=${item.rowNum} title=${fixedTitle}`);
    }
  }
  return repaired;
}

function mtResolveGeminiCandidates(apiKey, budgetCtx) {
  const cache = CacheService.getScriptCache();
  const workingKey = 'gemini_working_model_v2';
  const working = cache.get(workingKey);
  if (working) return [working];

  const listKey = 'gemini_model_candidates_v2';
  const cachedList = cache.get(listKey);
  if (cachedList) {
    try {
      const arr = JSON.parse(cachedList);
      if (Array.isArray(arr) && arr.length) return arr;
    } catch (_) {}
  }

  let candidates = ['gemini-flash-latest', 'gemini-3-flash-preview', 'gemini-2.5-flash-lite', 'gemini-2.0-flash'];
  try {
    const res = mtTimedFetch(
      'gemini_models',
      'https://generativelanguage.googleapis.com/v1beta/models?key=' + encodeURIComponent(apiKey),
      { muteHttpExceptions: true },
      budgetCtx
    );
    if (res.getResponseCode() === 200) {
      const json = JSON.parse(res.getContentText() || '{}');
      const models = Array.isArray(json.models) ? json.models : [];
      const usable = models
        .filter(m => {
          const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
          if (methods.indexOf('generateContent') < 0) return false;
          const n = String(m.name || '').replace(/^models\//, '');
          if (!/^gemini-/i.test(n)) return false;
          if (/embedding|imagen|veo|tts|audio|live|robotics|computer-use|image-generation/i.test(n)) return false;
          return true;
        })
        .map(m => String(m.name || '').replace(/^models\//, ''));

      // 新世代の Flash 系および latest エイリアスを最優先（旧 gemini-2.5-flash は後ろへ回す）
      const preferred = [
        'gemini-flash-latest',
        'gemini-3.5-flash',
        'gemini-3.0-flash',
        'gemini-3-flash',
        'gemini-3-flash-preview',
        'gemini-2.5-flash-lite',
        'gemini-flash-lite-latest',
        'gemini-2.0-flash',
        'gemini-2.0-flash-lite',
        'gemini-pro-latest',
        'gemini-2.5-pro'
      ];
      const ordered = [];
      const seen = {};
      const addIfUsable = (name) => {
        if (usable.indexOf(name) >= 0 && !seen[name]) {
          seen[name] = true;
          ordered.push(name);
        }
      };
      preferred.forEach(addIfUsable);
      // 残りの flash 系を新しいバージョン優先で追加
      usable
        .filter(n => /flash/i.test(n) && !seen[n] && n !== 'gemini-2.5-flash')
        .sort()
        .reverse()
        .forEach(n => {
          seen[n] = true;
          ordered.push(n);
        });
      // それ以外の gemini モデルも念のため後ろに控える
      usable
        .filter(n => !seen[n] && n !== 'gemini-2.5-flash')
        .slice(0, 3)
        .forEach(n => {
          seen[n] = true;
          ordered.push(n);
        });

      if (ordered.length) {
        candidates = ordered.slice(0, 8);
        mtAppendLog('gemini_candidates_loaded', candidates.join(', '));
      }
    }
  } catch (err) {
    mtAppendLog('gemini_models_list_error', String(err.message || err).slice(0, 120));
  }

  try {
    cache.put(listKey, JSON.stringify(candidates), 21600);
  } catch (_) {}
  return candidates;
}

function mtCallGeminiText(prompt, options) {
  const opts = options || {};
  const budgetCtx = opts.budgetCtx || null;
  if (budgetCtx && (budgetCtx.geminiDisabled || budgetCtx.isExpired(15000))) {
    return null;
  }
  const apiKey = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!apiKey) return null;

  const bodyObj = {
    contents: [{ parts: [{ text: String(prompt || '') }] }]
  };
  if (opts.jsonMode) {
    bodyObj.generationConfig = { responseMimeType: 'application/json' };
  }
  const payload = JSON.stringify(bodyObj);
  const cache = CacheService.getScriptCache();
  const workingKey = 'gemini_working_model_v2';
  const candidates = mtResolveGeminiCandidates(apiKey, budgetCtx);

  for (let i = 0; i < candidates.length; i++) {
    if (budgetCtx && (budgetCtx.geminiDisabled || budgetCtx.isExpired(15000))) {
      return null;
    }
    const model = candidates[i];
    const endpoint = 'https://generativelanguage.googleapis.com/v1beta/models/'
      + encodeURIComponent(model)
      + ':generateContent?key=' + encodeURIComponent(apiKey);
    let res;
    try {
      res = mtTimedFetch('gemini:' + model, endpoint, {
        method: 'post',
        contentType: 'application/json',
        payload,
        muteHttpExceptions: true
      }, budgetCtx);
    } catch (err) {
      if (budgetCtx) {
        budgetCtx.geminiFailures++;
        if (budgetCtx.geminiFailures >= MT_GEMINI_CIRCUIT_BREAKER_LIMIT && !budgetCtx.geminiDisabled) {
          budgetCtx.geminiDisabled = true;
          mtAppendLog('gemini_circuit_open', `failures=${budgetCtx.geminiFailures} last=${String(err.message || err).slice(0, 80)}`);
        }
      }
      if (opts.logTag) {
        mtAppendLog(opts.logTag, `fetch_err model=${model} ${String(err.message || err).slice(0, 120)}`);
      }
      return null;
    }
    const code = res.getResponseCode();
    if (code === 200) {
      if (budgetCtx) budgetCtx.geminiFailures = 0;
      try {
        if (cache.get(workingKey) !== model) {
          cache.put(workingKey, model, 21600);
          mtAppendLog('gemini_working_model', `model=${model}`);
        }
      } catch (_) {}
      const json = JSON.parse(res.getContentText() || '{}');
      const text = json.candidates && json.candidates[0] && json.candidates[0].content && json.candidates[0].content.parts && json.candidates[0].content.parts[0].text;
      return text ? String(text).trim() : null;
    }
    if (code === 404) {
      // 404（利用不可モデル）なら次の候補へ自動切替
      try {
        if (cache.get(workingKey) === model) cache.remove(workingKey);
      } catch (_) {}
      continue;
    }
    if (budgetCtx) {
      budgetCtx.geminiFailures++;
      if (budgetCtx.geminiFailures >= MT_GEMINI_CIRCUIT_BREAKER_LIMIT && !budgetCtx.geminiDisabled) {
        budgetCtx.geminiDisabled = true;
        mtAppendLog('gemini_circuit_open', `failures=${budgetCtx.geminiFailures} status=${code} model=${model}`);
      }
    }
    if (opts.logTag) {
      const detail = String(res.getContentText() || '').replace(/\s+/g, ' ').slice(0, 140);
      mtAppendLog(opts.logTag, `status=${code} model=${model} ${detail}`);
    }
    return null;
  }
  if (opts.logTag) {
    mtAppendLog(opts.logTag, `all_candidates_404 (${candidates.join(', ')})`);
  }
  return null;
}

function mtGetJstDateString(dateObj) {
  const d = dateObj || new Date();
  return Utilities.formatDate(d, 'Asia/Tokyo', 'yyyy-MM-dd');
}

const MT_MONACOIN_HISTORY = [
  { md: '01-01', era: '2014年1月1日', title: 'モナコイン正式リリース＆採掘開始', fact: '2014年元日、モナコインが正式リリースされ採掘が開始。開発者わたなべ氏の「プレマイン＝開発者のチートはNG」という言葉とともに公平なスタートを切った。', url: 'https://n-ista.org/blog/2018/06/201411.html', sourceLabel: 'モナコイン史（にすた史料編纂局）' },
  { md: '01-03', era: '2014年1月3日', title: 'Monacoin の夜明け（有志が立ち上がった日）', fact: '初日のトラブルと混乱で漂った「もう終わりかも」という空気を跳ね返し、モナコインを盛り上げようと初期の有志たちが動き出した記念日。', url: 'https://n-ista.org/blog/2018/06/monacoin201413.html', sourceLabel: 'モナコイン史（にすた史料編纂局）' },
  { md: '01-06', era: '2014年1月6日', title: 'MONA JUNK Parts shop オープン', fact: 'モナコイン誕生からわずか5日後、取引所すらない中、電気代レートをもとにモナコインで買い物ができる初のショップが開店し、実利用の第一歩となった。', url: 'https://n-ista.org/blog/2018/12/blog-post_21.html', sourceLabel: 'モナコイン史（にすた史料編纂局）' },
  { md: '01-08', era: '2014年1月8日', title: '国内取引所「もなとれ」オープン', fact: '初期のモナコイン取引を支えた取引所「もなとれ」がオープン（2018年6月末に閉鎖）。誕生直後から関連サービスが次々と立ち上がった。', url: 'https://cc.minkabu.jp/column/1597', sourceLabel: 'みんかぶ暗号資産' },
  { md: '01-09', era: '2014年1月9日', title: '黎明期スレ「脇山珠美ちゃんカワイイ！」', fact: '誕生から1週間余り、黎明期のスレッドに独特の遊び心とコミュニティ文化が芽生え、のちのモナキャラ文化へ繋がる勢いが生まれた日。', url: 'https://n-ista.org/blog/2018/06/201419.html', sourceLabel: 'モナコイン史（にすた史料編纂局）' },
  { md: '01-12', era: '2014年1月12日', title: '「よう、わたなべ」――Mr.Watanabe 誕生の瞬間', fact: '開発者（2chpool ◆bzJIFpVqts）が「Mr.Watanabe」を名乗った瞬間として語り継がれる、モナコイン黎明期の名場面。', url: 'https://n-ista.org/blog/2018/06/blog-post.html', sourceLabel: 'モナコイン史（にすた史料編纂局）' },
  { md: '01-17', era: '2014年1月17日', title: '初のウェブウォレット「もな(´∀｀)ばんく」開設', fact: 'モナコイン初のウェブウォレットサービス「もな(´∀｀)ばんく」が開設され、誰でも気軽にモナコインを扱える環境づくりが始まった。', url: 'https://dhpkww12.hatenablog.com/entry/2017/04/20/003432', sourceLabel: 'モナコイン歴史年表' },
  { md: '01-29', era: '2014年1月29日', title: '企業初のモナコイン決済対応（iLabFactory）', fact: 'iLabFactory が iPhone ケース販売でモナコイン決済を導入し、企業として初のモナコイン対応ショップとなった。', url: 'https://dhpkww12.hatenablog.com/entry/2017/04/20/003432', sourceLabel: 'モナコイン歴史年表' },
  { md: '02-07', era: '2020年2月7日', title: 'DMM Bitcoin モナコイン取り扱い発表', fact: '国内取引所 DMM Bitcoin がモナコインのレバレッジ取引開始を発表した日。', url: 'https://cc.minkabu.jp/column/1597', sourceLabel: 'みんかぶ暗号資産' },
  { md: '02-08', era: '2014年2月8日', title: '投げ銭文化の原点「tipmona」オープン', fact: 'チップ感覚で気軽にモナコインを贈り合える「tipmona」が誕生。日本独自の温かい投げ銭コミュニティ文化の礎となった。', url: 'https://cc.minkabu.jp/column/1597', sourceLabel: 'みんかぶ暗号資産' },
  { md: '02-10', era: '2014年2月10日', title: '第1回モナキャラコンペ優勝「モナコインちゃん」誕生', fact: '脇山P氏主催の第1回モナキャラコンペで、われせんコースター氏の「モナコインちゃん」が優勝。今も界隈で愛され続ける看板キャラが誕生した日。', url: 'https://n-ista.org/blog/2018/07/blog-post_92.html', sourceLabel: 'モナコイン史（にすた史料編纂局）' },
  { md: '02-12', era: '2018年2月12日', title: '純プラチナモナコイン（9995・1オンス）お披露目', fact: 'Stafy 師製作によるメッキではない本物の純プラチナ（9995・31.1g）製モナコインメダルがお披露目され、界隈を驚かせた日。', url: 'https://spotlight.soy/detail?article_id=d09np0ogm', sourceLabel: 'フィジカルコイン名鑑（Spotlight）' },
  { md: '02-19', era: '2014年・2020年2月19日', title: 'ガジェット通信紹介＆DMM Bitcoin 取引開始', fact: '2014年にはガジェット通信でモナコインが紹介され、6年後の2020年同日には DMM Bitcoin でレバレッジ取引が開始された。', url: 'https://dhpkww12.hatenablog.com/entry/2017/04/20/003432', sourceLabel: 'モナコイン歴史年表' },
  { md: '02-23', era: '2014年2月23日', title: '第2回モナキャラコンペ開催（優勝：もなこ氏）', fact: '第1回に続き第2回モナキャラコンペが開催され、もなこ氏の作品が優勝。モナキャラ創作の熱気が一気に広がった。', url: 'https://n-ista.org/blog/2018/07/blog-post_92.html', sourceLabel: 'モナコイン史（にすた史料編纂局）' },
  { md: '03-04', era: '2015年3月4日', title: 'etwings が「Zaif」へリニューアル', fact: 'モナコインを取り扱っていた etwings が買収され、国内取引所 Zaif としてリニューアルオープンした日。', url: 'https://cc.minkabu.jp/column/1597', sourceLabel: 'みんかぶ暗号資産' },
  { md: '03-08', era: '2017年3月8日', title: '世界で初めて SegWit の実装を完了', fact: 'ビットコインやライトコインに先駆け、モナコインが世界で初めて SegWit（セグウィット）の実装を完了した記念日。', url: 'https://cc.minkabu.jp/column/1597', sourceLabel: 'みんかぶ暗号資産' },
  { md: '03-15', era: '2014年3月15日', title: '初のモナコインオフ会（東京＆大阪）開催', fact: '東京・大阪で初オフ会が開催され、採掘者や洋菓子店（kahon のシフォンケーキのモナ払い等）まで多彩な参加者が集まり交流が生まれた。', url: 'https://n-ista.org/blog/2019/05/kahon.html', sourceLabel: 'モナコイン史（にすた史料編纂局）' },
  { md: '03-21', era: '2014年3月21日', title: '「モナオク！」に土地が出品される', fact: 'モナコイン建てオークションサイト「モナオク！」に実際の土地が出品され、国内外から大きな注目を集めた。', url: 'https://cc.minkabu.jp/column/1597', sourceLabel: 'みんかぶ暗号資産' },
  { md: '03-29', era: '2014年3月29日', title: '投げ銭掲示板「Ask Mona」オープン', fact: 'モナコインを投げ合いながら語り合える名物掲示板「Ask Mona」が開設。現在のモナ茶屋などへ連なる掲示板文化が花開いた。', url: 'https://n-ista.org/blog/2018/07/askmona.html', sourceLabel: 'モナコイン史（にすた史料編纂局）' },
  { md: '04-04', era: '2014年・2018年4月4日', title: 'Monacoin麻雀大会＆Exvo.io 上場', fact: '2014年には有志による Monacoin 麻雀大会が開催され、2018年同日には Exvo.io 上場（同月にツイキャス対応も開始）と話題が続いた。', url: 'https://dhpkww12.hatenablog.com/entry/2017/04/20/003432', sourceLabel: 'モナコイン歴史年表' },
  { md: '04-06', era: '2014年4月6日', title: '第3回モナキャラコンペ優勝「CPU miner さん」', fact: '第3回モナキャラコンペで「CPU miner さん」が優勝し、黎明期のマイニング文化を象徴するキャラクターが誕生した。', url: 'https://n-ista.org/blog/2018/07/blog-post_92.html', sourceLabel: 'モナコイン史（にすた史料編纂局）' },
  { md: '04-11', era: '2014年4月11日', title: '取引所「もなっくす」オープン', fact: 'MONA/JPY の円建て取引ができる取引所「もなっくす」が開設され、価格形成と取引が一気に活発化した。', url: 'https://cc.minkabu.jp/column/1597', sourceLabel: 'みんかぶ暗号資産' },
  { md: '04-16', era: '2017年4月16日', title: '世界初の SegWit 承認を達成', fact: '3月の実装に続き、世界で初めて SegWit の承認（ロックイン）を達成。コミュニティとマイナーの結束を示した。', url: 'https://cc.minkabu.jp/column/1597', sourceLabel: 'みんかぶ暗号資産' },
  { md: '04-19', era: '2014年4月19日', title: '海外大手取引所 Bittrex に上場', fact: '誕生からわずか3ヶ月半で海外取引所 Bittrex へ上場し、日本発コインとして世界へ知られるきっかけになった。', url: 'https://monaledge.com/article/169', sourceLabel: 'モナレッジ年表' },
  { md: '04-21', era: '2014年4月21日', title: '伝説の「土地 3万2001 MONA 落札」＆日経掲載', fact: 'モナオク！に出品されていた土地が 3万2001 MONA で落札され、日本経済新聞にも紹介される大きな話題となった。', url: 'https://cc.minkabu.jp/column/1597', sourceLabel: 'みんかぶ暗号資産' },
  { md: '04-26', era: '2014年4月26日', title: '初代リアルモナコイン「ごーるどもにゃコイン」誕生', fact: 'ごーるどもにゃー さっくす氏製作の初代物理モナコインが到着。夏コミ合同誌「モナコミ創刊号」へ200枚が寄贈され、豊かな物理コイン文化の幕が開いた。', url: 'https://spotlight.soy/detail?article_id=d09np0ogm', sourceLabel: 'フィジカルコイン名鑑（Spotlight）' },
  { md: '04-27', era: '2017年4月27日', title: '世界初の SegWit アクティベート完了', fact: 'モナコインのメインネットで世界初の SegWit アクティベートが完了。歴史に残る技術的マイルストーンとなった。', url: 'https://cc.minkabu.jp/column/1597', sourceLabel: 'みんかぶ暗号資産' },
  { md: '04-30', era: '2014年4月30日', title: '「Monappy」オープン', fact: 'モナコインのショッピング・イラスト・チップ文化を一堂に集め、独特の生態系を育んだ伝説のポータル「Monappy」が誕生した日。', url: 'https://n-ista.org/blog/2020/02/monappy.html', sourceLabel: 'モナコイン史（にすた史料編纂局）' },
  { md: '05-12', era: '2014年5月12日', title: 'モナコインちゃん CM 動画公開', fact: 'Ask Mona での声優募集を経て、有志（声：ちゃこ氏・作：rinrin氏）によるモナコインちゃんの CM 動画が完成・公開された日。', url: 'https://dhpkww12.hatenablog.com/entry/2017/04/20/003432', sourceLabel: 'モナコイン歴史年表' },
  { md: '05-17', era: '2018年5月17日', title: 'ブロックチェーン攻撃（Withholding Attack）の試練', fact: 'モナコインのブロックチェーンが攻撃を受けた日。開発者とコミュニティの迅速な対応と検証により、セキュリティ意識がさらに深まった。', url: 'https://n-ista.org/blog/2019/02/monacoinwithholding-attacklivecoin.html', sourceLabel: 'モナコイン史（にすた史料編纂局）' },
  { md: '05-20', era: '2014年5月20日', title: 'etwings がモナコイン取り扱い開始', fact: 'のちの Zaif となる etwings がモナコインの取り扱いを開始した日。', url: 'https://cc.minkabu.jp/column/1597', sourceLabel: 'みんかぶ暗号資産' },
  { md: '05-27', era: '2014年5月27日', title: '週刊 SPA!・朝日新聞で相次ぎ紹介', fact: '週刊 SPA! でモナコイン特集が掲載され、翌28日には朝日新聞でも紹介されるなど、黎明期のメディア露出が一気に増えた。', url: 'https://dhpkww12.hatenablog.com/entry/2017/04/20/003432', sourceLabel: 'モナコイン歴史年表' },
  { md: '06-04', era: '2019年6月4日', title: 'コインチェックがモナコイン取り扱いを発表', fact: '国内大手取引所コインチェックがモナコインの上場・取り扱い開始を発表し、界隈が大きく沸いた日。', url: 'https://cc.minkabu.jp/column/1597', sourceLabel: 'みんかぶ暗号資産' },
  { md: '06-08', era: '2014年6月8日', title: 'モナコイン合同誌「モナコミ」企画発足', fact: '夏コミ出展を目指した有志合同誌「モナコミ」の企画が Ask Mona で発足。多数の絵師と寄付が集まる名物プロジェクトとなった。', url: 'https://n-ista.org/blog/2018/12/blog-post.html', sourceLabel: 'モナコイン史（にすた史料編纂局）' },
  { md: '06-14', era: '2014年6月14日', title: '「モナコイン神社」の祠を設置＆WATANABEAT 発足', fact: 'モナオクで落札された長野の土地を有志が開拓して「モナコイン神社」の祠を設置。同日コンピアルバム「WATANABEAT」企画も始動した。', url: 'https://dhpkww12.hatenablog.com/entry/2017/04/20/003432', sourceLabel: 'モナコイン歴史年表' },
  { md: '06-26', era: '2014年6月26日', title: '大手同人サイト DiGiket.com がモナコイン対応', fact: '大手同人ダウンロード販売サイト DiGiket.com がモナコイン決済に対応し、創作経済圏との親和性を示した。', url: 'https://dhpkww12.hatenablog.com/entry/2017/04/20/003432', sourceLabel: 'モナコイン歴史年表' },
  { md: '06-27', era: '2017年6月27日', title: 'bitbank がモナコイン取り扱い開始を発表', fact: '国内取引所 bitbank でのモナコイン取り扱い開始が発表された日（同月には秋葉原のパソコンショップアークも決済対応）。', url: 'https://cc.minkabu.jp/column/1597', sourceLabel: 'みんかぶ暗号資産' },
  { md: '07-07', era: '2014年7月7日', title: 'ワールドビジネスサテライト（WBS）で紹介', fact: 'テレビ東京の経済番組「ワールドビジネスサテライト」でモナコインが取り上げられ、一般層にもその名が広まった。', url: 'https://cc.minkabu.jp/column/1597', sourceLabel: 'みんかぶ暗号資産' },
  { md: '07-09', era: '2014年7月9日', title: '堀江貴文氏のモナコイン保有が話題に', fact: '堀江貴文氏がモナコインを保有したことがニュースとなり、2014年夏の盛り上がりへつながった。', url: 'https://cc.minkabu.jp/column/1597', sourceLabel: 'みんかぶ暗号資産' },
  { md: '07-16', era: '2017年7月16日', title: 'モナコイン第 1 回半減期', fact: '105万1200ブロック到達により、モナコインが初めての半減期を迎えた記念日。', url: 'https://cc.minkabu.jp/column/1597', sourceLabel: 'みんかぶ暗号資産' },
  { md: '07-21', era: '2017年7月21日', title: 'bitbank でモナコイン取引開始', fact: 'bitbank にてモナコインの取引が正式にスタートした日。', url: 'https://cc.minkabu.jp/column/1597', sourceLabel: 'みんかぶ暗号資産' },
  { md: '07-23', era: '2014年・2018年7月23日', title: '世界初の純金モナコイン（9999・1オンス）お披露目', fact: '2018年7月23日、Stafy 師製作による世界初の純金（9999・31.1g）モナメダルがお披露目。2014年同日には初代リアルモナコイン200枚がモナコミへ届いた記念日でもある。', url: 'https://spotlight.soy/detail?article_id=d09np0ogm', sourceLabel: 'フィジカルコイン名鑑（Spotlight）' },
  { md: '07-31', era: '2014年7月31日', title: 'もなっくすで初めて 100 円を突破', fact: '誕生当初 2.5 円前後だったモナコインが、もなっくすで初めて 100 円の大台を突破（翌8月1日には110円を記録）。', url: 'https://cc.minkabu.jp/column/1597', sourceLabel: 'みんかぶ暗号資産' },
  { md: '08-04', era: '2018年8月4日', title: 'K18 純金モナネックレス販売開始（SAKAMOTO）', fact: '株式会社 SAKAMOTO から国内生産の18金製「K18モナネックレス」が発売され、モナコインの貴金属クラフト文化が広がった。', url: 'https://spotlight.soy/detail?article_id=d09np0ogm', sourceLabel: 'フィジカルコイン名鑑（Spotlight）' },
  { md: '08-05', era: '2018年8月5日', title: '造幣局＆田中貴金属刻印入り「純金モナメダル」完成', fact: 'cocoそばちょく師による1オンス（31.1g）純金モナメダルが4枚限定で完成。ウィーン金貨と同サイズで造幣局・田中貴金属の純金証明刻印入り。', url: 'https://spotlight.soy/detail?article_id=d09np0ogm', sourceLabel: 'フィジカルコイン名鑑（Spotlight）' },
  { md: '08-06', era: '2017年8月6日', title: '秋葉原「モナ・クマ祭り」物理メダル無料配布', fact: 'cocoそばちょく師の企画で秋葉原にてリアルモナコインとクマコインの無料配布イベントが開催され、多くのモナコイナーが行列を作った。', url: 'https://spotlight.soy/detail?article_id=d09np0ogm', sourceLabel: 'フィジカルコイン名鑑（Spotlight）' },
  { md: '08-08', era: '2018年8月8日', title: '東京マイスター彫刻「SAKAMOTO 純銀モナコイン」', fact: '東京マイスターの金型職人によるレリーフ彫刻と磨き仕上げが施された純銀製（SILVER1000）モナコインが登場した日。', url: 'https://spotlight.soy/detail?article_id=d09np0ogm', sourceLabel: 'フィジカルコイン名鑑（Spotlight）' },
  { md: '08-17', era: '2014年8月17日', title: '夏コミ（C86）で合同誌「モナコミ」創刊号を出展', fact: '絵師17名・寄付46名の協力で作られた合同誌「モナコミ」が夏コミで300部無料配布（＋30 MONA＆リアルモナコイン付）された伝説の日。', url: 'https://n-ista.org/blog/2018/12/blog-post.html', sourceLabel: 'モナコイン史（にすた史料編纂局）' },
  { md: '08-19', era: '2014年8月19日', title: 'コンピアルバム「WATANABEAT」販売開始', fact: '開発者わたなべ氏にちなんだ有志コンピレーションアルバム「WATANABEAT」が自由価格方式（1 MONA〜）で販売開始された。', url: 'https://dhpkww12.hatenablog.com/entry/2017/04/20/003432', sourceLabel: 'モナコイン歴史年表' },
  { md: '09-01', era: '2018年9月1日', title: 'Monappy ギフトコードハッキング事件', fact: 'Monappy がハッキング被害（約9万3078 MONA 流出）を受けた日。セルフカストディやセキュリティの大切さを界隈全体で再認識する教訓となった。', url: 'https://n-ista.org/blog/2018/09/monappy.html', sourceLabel: 'モナコイン史（にすた史料編纂局）' },
  { md: '09-20', era: '2018年9月20日', title: 'Zaif 仮想通貨盗取事件の公表', fact: 'テックビューロ社が取引所 Zaif からの仮想通貨（モナコイン含む）盗取被害を公表。取引所リスクとセルフカストディの教訓を深く刻んだ日。', url: 'https://n-ista.org/blog/2018/09/zaif.html', sourceLabel: 'モナコイン史（にすた史料編纂局）' },
  { md: '09-30', era: '2019年9月30日', title: '「Monappy サービス再開のお知らせ」発表', fact: 'ハッキング事件から約1年越しに Monappy 復活のアナウンスが行われ、当時の界隈が大きく反応した日。', url: 'https://n-ista.org/blog/2019/10/monappy.html', sourceLabel: 'モナコイン史（にすた史料編纂局）' },
  { md: '10-02', era: '2017年10月2日', title: 'bitFlyer にモナコイン上場', fact: '国内最大手取引所 bitFlyer にモナコインが上場し、2017年秋の大相場とコミュニティ拡大の起爆剤となった。', url: 'https://cc.minkabu.jp/column/1597', sourceLabel: 'みんかぶ暗号資産' },
  { md: '10-11', era: '2017年10月11日', title: 'モナコインが再び 100 円を突破', fact: 'bitFlyer 上場後の勢いに乗り、モナコインが 2014 年以来となる 100 円台を再び突破した日。', url: 'https://cc.minkabu.jp/column/1597', sourceLabel: 'みんかぶ暗号資産' },
  { md: '10-25', era: '2017年10月25日', title: '秋葉原 UDX「モナコイン広告ジャック」開始', fact: '2017年10月25日〜31日、コミュニティ有志の熱量によって秋葉原 UDX にモナコインの広告が登場し大きな話題を呼んだ。', url: 'https://monaledge.com/article/169', sourceLabel: 'モナレッジ年表' },
  { md: '11-01', era: '2014年11月1日', title: '取引所「もなとれ」が法人化', fact: '初期のモナコイン取引所「もなとれ」が法人化（合同会社ジャノムへ移行）し、国内サービスとして一歩前進した日。', url: 'https://dhpkww12.hatenablog.com/entry/2017/04/20/003432', sourceLabel: 'モナコイン歴史年表' },
  { md: '11-11', era: '2018年11月11日', title: 'プルーフ仕上げ「SAKAMOTO 純金モナコイン」お披露目', fact: '熟練マイスターの手仕事と造幣局の純金証明印・製造番号が入ったプルーフ仕上げの純金モナコイン（約22.5g）がお披露目された日。', url: 'https://spotlight.soy/detail?article_id=d09np0ogm', sourceLabel: 'フィジカルコイン名鑑（Spotlight）' },
  { md: '11-21', era: '2026年11月21日', title: 'Monacoin Core v0.20.6 リリース', fact: '誕生から12年以上を経ても、セキュリティ修正のバックポートなどコア開発が静かに、そして着実に続けられている。', url: 'https://github.com/monacoinproject/monacoin/releases', sourceLabel: 'Monacoin GitHub' },
  { md: '11-25', era: '2017年11月25日', title: 'アルトさん作「真鍮無垢・賽銭用リアルモナコイン」誕生', fact: 'メッキではなく真鍮無垢で気兼ねなく投げられる「リアル投げ用」モナコインが誕生し、オフ会や布教の定番アイテムとなった。', url: 'https://spotlight.soy/detail?article_id=d09np0ogm', sourceLabel: 'フィジカルコイン名鑑（Spotlight）' },
  { md: '12-05', era: '2017年12月5日', title: 'モナコインが 1000 円を突破', fact: '2017年末の暗号資産ブームの中、モナコインが 1000 円の大台を突破した伝説の一日。', url: 'https://cc.minkabu.jp/column/1597', sourceLabel: 'みんかぶ暗号資産' },
  { md: '12-13', era: '2014年・2017年12月13日', title: 'MonacoinMiner 公開＆UPbit 上場', fact: '2014年には「MonacoinMiner」がリリースされ、3年後の2017年同日には韓国の大手取引所 UPbit へ上場した記念日。', url: 'https://cc.minkabu.jp/column/1597', sourceLabel: 'みんかぶ暗号資産' },
  { md: '12-23', era: '2013年12月23日', title: 'Monacoin 誕生前夜（β版リリース）', fact: '2ch にて開発者わたなべ氏が Monacoin プロジェクトと β 版を公開。元日の正式誕生へ向けたカウントダウンが始まった伝説の夜。', url: 'https://n-ista.org/blog/2018/06/monacoin20131223.html', sourceLabel: 'モナコイン史（にすた史料編纂局）' },
  { md: '12-28', era: '2019年12月28日', title: '「純銀モナコインゴールド（24金仕上げ）」受注開始', fact: '株式会社 SAKAMOTO から純銀製・24金仕上げ・造幣局刻印入りの限定受注モデル「純銀モナコインゴールド」の受付が始まった日。', url: 'https://spotlight.soy/detail?article_id=d09np0ogm', sourceLabel: 'フィジカルコイン名鑑（Spotlight）' },
  { md: '12-30', era: '2013年12月30日', title: '新 Monacoin の公式アナウンス', fact: '正式リリース 2 日前、新生 Monacoin の公式アナウンスが行われ、年明けの採掘開始を前に掲示板が期待で沸いた日。', url: 'https://n-ista.org/blog/2018/06/monacoin20131223.html', sourceLabel: 'モナコイン史（にすた史料編纂局）' }
];

function mtPickMonacoinHistoryForDate(jstDate) {
  // 記念日（MM-DD一致）がある日だけ表示するレアコンテンツ扱い。同日に複数ある場合はにすた史料編纂局のモナコイン史を最優先
  const md = String(jstDate || '').slice(5, 10);
  const matches = MT_MONACOIN_HISTORY.filter(h => h.md === md);
  if (!matches.length) return null;
  return matches.find(h => /(?:blog\.)?n-ista\.org/i.test(String(h.url || ''))) || matches[0];
}

const MT_MONAMESHI_ARCHIVE_INDEX_URL = 'https://n-ista.org/monameshi/';
const MT_MONAMESHI_LORE_URL = 'https://n-ista.org/monameshi/';

const MT_MONAMESHI_CARD_META = {
  'MONAMESHI.COFFEE': {
    cardName: 'もなめし（コーヒー）',
    image: 'https://i.imgur.com/svwQ63i.png',
    cardUrl: 'https://card.mona.jp/explorer/card_detail?asset=MONAMESHI.COFFEE'
  },
  'MONAMESHI.ZARUSOBA': {
    cardName: 'もなめし（ざるそば）',
    image: 'https://i.imgur.com/zaeHrZy.jpg',
    cardUrl: 'https://card.mona.jp/explorer/card_detail?asset=MONAMESHI.ZARUSOBA'
  },
  'MONAMESHI.BEER': {
    cardName: 'もなめし（ビール）',
    image: 'https://mcspare.nachatdayo.com/image_server/img/bafkrmigbcwkmac6pnt2tdod3wkl7yerl4bbaaia3oq5ltpacabnoex3lc4',
    cardUrl: 'https://card.mona.jp/explorer/card_detail?asset=MONAMESHI.BEER'
  },
  'MONAMESHI.COOKIE': {
    cardName: 'もなめし（クッキー）',
    image: 'https://i.imgur.com/GfoTJZW.png',
    cardUrl: 'https://card.mona.jp/explorer/card_detail?asset=MONAMESHI.COOKIE'
  },
  'MONAMESHI.BURGER': {
    cardName: 'もなめし（ハンバーガー）',
    image: 'https://i.imgur.com/SpaQe8O.jpg',
    cardUrl: 'https://card.mona.jp/explorer/card_detail?asset=MONAMESHI.BURGER'
  },
  'MONAMESHI.MONAKA': {
    cardName: 'もなめし（アイスモナカ）',
    image: 'https://mcspare.nachatdayo.com/image_server/img/bafybmiejnnqx2c6p2j6y3bq2tx7f5q43iezpkdefpy74vlbjeoqs7ao2h4',
    cardUrl: 'https://card.mona.jp/explorer/card_detail?asset=MONAMESHI.MONAKA'
  },
  'MONAMESHI.UNAGI': {
    cardName: 'もなめし（うな重）',
    image: 'https://i.imgur.com/5ilfvpj.jpg',
    cardUrl: 'https://card.mona.jp/explorer/card_detail?asset=MONAMESHI.UNAGI'
  },
  'MONAMESHI.PIE': {
    cardName: 'もなめし（パイ）',
    image: 'https://i.imgur.com/3wR69ft.jpg',
    cardUrl: 'https://card.mona.jp/explorer/card_detail?asset=MONAMESHI.PIE'
  },
  'MONAMESHI.NAZONIKU': {
    cardName: 'もなめし（謎肉）',
    image: 'https://i.imgur.com/IAYclnR.jpg',
    cardUrl: 'https://card.mona.jp/explorer/card_detail?asset=MONAMESHI.NAZONIKU'
  },
  'MONAMESHI.TUNACAN': {
    cardName: 'もなめし（ツナ缶）',
    image: 'https://i.imgur.com/I11WUUr.png',
    cardUrl: 'https://card.mona.jp/explorer/card_detail?asset=MONAMESHI.TUNACAN'
  }
};

const MT_MONAMESHI_DEFAULT_LORE = [
  {
    id: 'mn-01',
    category: '街角',
    era: '戦後約30年・常夏群島',
    company: 'Mona Beer Brewing',
    asset: 'MONAMESHI.BEER',
    title: '工場帰りの列が絶えぬ「Mona Beer」併設ビアホール',
    body: '「By モナー、For モナー、To モナー」の看板を掲げる新興クラフトビール工房が連日満員だ。自由モナーも強制労働モナーも肩を並べてジョッキを傾ける光景に、常連の一人は「染みこんできやがる…体に…」と呟いた。労働法の整備より先に、まず冷えた一杯がこの街を回している。'
  },
  {
    id: 'mn-02',
    category: '経済',
    era: '戦後約30年・常夏群島',
    company: 'モナコイニック・コーヒーカンパニー',
    asset: 'MONAMESHI.COFFEE',
    title: '新環境基準法が可決、中小焙煎所3社がモナコイニック傘下へ',
    body: '群島議会は昨日、焙煎工場の排煙規制を強化する新環境条例を可決した。高額な浄化設備を導入できない地元中小3社は事業継続を断念し、モナコイニック・コーヒーカンパニーが吸収合併を発表。「常夏の自然を守るため」との声明に対し、旧サトウキビ農園時代からの政界人脈を指摘する声もある。'
  },
  {
    id: 'mn-03',
    category: '社会',
    era: '戦後約30年・常夏群島',
    company: 'モナコイニック・ヌードルファクトリー',
    asset: 'MONAMESHI.ZARUSOBA',
    title: '第42期「蕎麦マエストロ」認定式、終身職人寮に新鋭3名が入寮',
    body: '群島の麺市場99%を握るモナコイニック・ヌードルファクトリーで、20年の厳格な修行を終えた3名が新たに麺打ちを許された。入寮後は離職も転居も禁じられるが、工場街の煤煙の下で働く日系強制労働モナーからは「あのコシだけは代替が利かない」と変わらぬ支持が寄せられている。'
  },
  {
    id: 'mn-04',
    category: '暮らし',
    era: '戦後約30年・市民社会',
    company: '八頭身製粉',
    asset: 'MONAMESHI.COOKIE',
    title: '戦後のおやつの王様——八頭身製粉のバタークッキー、変わらぬレシピ',
    body: '長期大戦中の深刻なバター・小麦粉不足を二度と繰り返すまいと創業者が焼き上げたバタークッキーが、戦後30年を迎えても不動の定番となっている。「1枚で10km走れる」と噂されたこともあるが、同社広報は「さすがに誇張です。ただ100年先まで愛される味を目指しています」と笑う。'
  },
  {
    id: 'mn-05',
    category: '文化',
    era: '戦後約30年・常夏群島',
    company: "Mona's Burger",
    asset: 'MONAMESHI.BURGER',
    title: 'テリヤキバーガー誕生の記憶——日系強制労働モナーたちの誇り',
    body: '先の大戦中、強制収容所から志願兵として戦場へ向かい、友軍救出任務で忠誠を示した日系強制労働モナーたちが戦後に開いた「Mona\'s Burger」。母国のバーガーと祖国の味を調和させたテリヤキバーガーは、今も団結と忍耐のソウルフードとして愛され続けている。'
  },
  {
    id: 'mn-06',
    category: '歴史',
    era: '常夏群島・亡国から約150年',
    company: 'ロイヤル食品',
    asset: 'MONAMESHI.MONAKA',
    title: 'モナカウア王の名を知る者は少なくなれど——常夏のアイスモナカ',
    body: 'かつて大海の休息地として栄えた群島国家を統治したモナカウア王。外来疫病と異民族の侵略で王国は滅び、移民の子孫にとって王は歴史に埋もれた名となった。だが少数民族が伝統を守るため興したロイヤル食品のアイスモナカの中で、王の名は今も常夏の国に生き続けている。'
  },
  {
    id: 'mn-07',
    category: '企業',
    era: '戦後約30年・国際',
    company: 'にすた商會',
    asset: 'MONAMESHI.UNAGI',
    title: '絶版モナカードから手榴弾まで即日配送——老舗・にすた商會の矜持',
    body: 'モナコイン決済を貫く老舗商社「にすた商會」は、戦前から変わらぬ「どんな地域へも即日お届け」を掲げる。配送成功率99.99%超を誇る同社だが、先の大戦の塹壕戦における「特上うな重 M.I.A 事件」だけは、今も社史の1ページ目に刻まれているという。'
  },
  {
    id: 'mn-08',
    category: '海外・西大陸',
    era: 'リンゴ革命から150年',
    company: 'リンゴ革命記念社',
    asset: 'MONAMESHI.PIE',
    title: 'リンゴ革命から150年、真相究明と旧君主家の名誉回復',
    body: '領主の吸血鬼疑惑と少女失踪の噂から集団ヒステリーが起き、君主制が倒れた「リンゴ革命」から150年。有力な証拠は今なお見つからず、歴史教科書では群衆心理の教訓として扱われるようになった。名誉を回復した旧君主の子孫は、市中で静かにアップルパイ店を営んでいる。'
  },
  {
    id: 'mn-09',
    category: '極秘メモ',
    era: '戦後約30年・国際',
    company: 'モナー事変追悼探究委員会（マルも）',
    asset: 'MONAMESHI.NAZONIKU',
    title: '「マルも（もなめし）」、本年度の情報収集予算をまたも非公開',
    body: '先の大戦の引き金「モナー事変」を検証するはずのモナー事変追悼探究委員会（通称：マルも／もなめし）が、関係有無の判定を理由に全方位の情報収集を続けている。議会も軍部も頭が上がらぬ同委員会だが、なぜか投げ銭SNS「モナッピー」のログだけは手厚く保護しているとの噂がある。'
  },
  {
    id: 'mn-10',
    category: '広告',
    era: '戦後約30年・常夏群島',
    company: 'モナコイニック・コーヒーカンパニー',
    asset: 'MONAMESHI.COFFEE',
    title: '朝の一杯を、誇り高きクリーンな農園から——モナコイニック特選豆',
    body: '選ばれし高地で収穫された香り高き高級豆。モナコイニック・コーヒーカンパニーは、時代の要請に応える近代的農園経営をお約束します。（※旧プランテーション時代の労務記録は法定保存期間満了につき閲覧を終了いたしました）'
  },
  {
    id: 'mn-11',
    category: '産業',
    era: '戦後約30年・常夏群島',
    company: 'モナコイニック・ヌードルファクトリー',
    asset: 'MONAMESHI.ZARUSOBA',
    title: '小麦輸送網の改修完了、素麺マエストロ新部門も稼働',
    body: '群島内の小麦と物流を一手に掌握するモナコイニック・グループが港湾サイロを増設。傘下のヌードルファクトリーでは、中華麺・うどん・蕎麦に続き「素麺マエストロ」による夏期生産ラインが24時間体制で稼働に入った。'
  },
  {
    id: 'mn-12',
    category: '社告',
    era: '戦後約30年・常夏群島',
    company: 'Mona Beer Brewing',
    asset: 'MONAMESHI.BEER',
    title: '勤労で疲れた心と体に——Mona Beer 今月の醸造便り',
    body: '工場のサイレンが鳴り終わったら、工房併設のビアホールへ。職人が仕込んだ出来たてのエールを1杯からご提供します。（※「ビール1本のために強盗だってやりかねない」との人気漫画の台詞はあくまでフィクションです。お支払いはモナコインまたは現金にて）'
  },
  {
    id: 'mn-13',
    category: '広告',
    era: '戦後約30年・市民社会',
    company: '八頭身製粉',
    asset: 'MONAMESHI.COOKIE',
    title: 'ポケットに1枚の安心を——八頭身製粉バタークッキー',
    body: '2歳の頃から食べているという常連様も、不安な夜にそっと口に咥えるという方も。戦後のあの日から変わらぬたっぷりのバターと小麦粉で焼き上げた懐かしの味を、今日も全国の食卓とポケットにお届けします。'
  },
  {
    id: 'mn-14',
    category: '小話',
    era: '戦後約30年・常夏群島',
    company: "Mona's Burger",
    asset: 'MONAMESHI.BURGER',
    title: "Mona's Burger の看板少女、実は創業者の娘（日系三世）",
    body: '街角の赤い看板でおなじみのロゴの少女は、戦後間もなく店を立ち上げた創業者（日系二世）の娘がモデルだ。激動の時代を越え、いまや群島の誰もが知る笑顔となったが、店舗の片隅には戦時中の収容所と戦友を悼む小さな額縁が静かに飾られている。'
  },
  {
    id: 'mn-15',
    category: '広告',
    era: '戦後約30年・常夏群島',
    company: 'ロイヤル食品',
    asset: 'MONAMESHI.MONAKA',
    title: '常夏の午後に、王の愛した涼味を——ロイヤル食品のアイスモナカ',
    body: '遠い昔、大海を旅する者たちを癒やした伝統の味を現代へ。工場街の暑気払いにも、浜辺の夕涼みにも、変わらぬ香ばしい皮と冷たい甘さをお届けします。'
  },
  {
    id: 'mn-16',
    category: '回顧録',
    era: '先の大戦前期・塹壕戦線',
    company: 'にすた商會',
    asset: 'MONAMESHI.UNAGI',
    title: 'コードネーム「ブロックチェーンエクスプローラ」——消えた特上うな重',
    body: '先の大戦前期、激しい塹壕戦の土用の丑の日に司令官が発注した特上うな重。電報から20分で特殊部隊モナベレー隊へ託されたが、「ホカホカのブロックチェーンエクスプローラが冷めつつあり非常に危険」の無線を最後に M.I.A（作戦行動中行方不明）となった。'
  },
  {
    id: 'mn-17',
    category: '海外・暮らし',
    era: 'リンゴ革命150周年',
    company: 'リンゴ革命記念社',
    asset: 'MONAMESHI.PIE',
    title: 'リンゴ革命記念社の記念パイ、今年も行列',
    body: '革命150周年を機に発売されたリンゴ革命記念社のアップルパイが評判だ。かつて居城を取り囲んだ農民の子孫と、市中で店を構える旧君主の子孫が、いまでは同じ通りの向かい側で甘い焼きリンゴの香りを競い合っている。'
  },
  {
    id: 'mn-18',
    category: '外伝・コラボ',
    era: '静岡県・コラボ特別枠',
    company: 'ながいずみ製缶',
    asset: 'MONAMESHI.TUNACAN',
    title: '「ツナ缶とは宇宙である」——静岡県・ながいずみ製缶の哲学',
    body: 'ツナ缶シェア99%超を誇る静岡の地で2013年に誕生した「ながいずみ製缶」。著書『ツナ缶の本 the Unlimited』(2017) によれば、マグロの種類・形状・液汁・熟成時間の組み合わせで区別されるツナ缶の奥深さは「さながらNFT」だという。（※コラボ特別枠）'
  },
  {
    id: 'mn-19',
    category: '公害・気象',
    era: '戦後約30年・常夏群島',
    company: 'モナコイニック・コーヒーカンパニー',
    asset: 'MONAMESHI.COFFEE',
    title: '港湾工業地帯に濃煙注意報、洗濯物と気管支への注意呼びかけ',
    body: '群島気象局は今朝、西港の工業地帯一帯に濃煙注意報を発令した。一方、モナコイニック・コーヒーカンパニーは山間部の高級農園について「海風に守られた清浄な環境」と強調し、輸出向け特選豆の増産を発表。高地と港湾の空気の差が市民の間で話題となっている。'
  },
  {
    id: 'mn-20',
    category: '労使・社会',
    era: '戦後約30年・常夏群島',
    company: 'モナコイニック・ヌードルファクトリー',
    asset: 'MONAMESHI.ZARUSOBA',
    title: '職人寮の門限改定、「麺打ち一筋」の伝統さらに厳格化',
    body: 'モナコイニック・ヌードルファクトリーは終身職人寮の就業規則を改定し、見習い期間の外出許可を年二回から年一回へ短縮した。労働環境の厳しさを懸念する投書も紙面に寄せられたが、同社は「20年修行の誇りを守るため」と回答。群島の食卓を支える99%シェアの現場は今日も静かだ。'
  },
  {
    id: 'mn-21',
    category: '街角・人情',
    era: '戦後約30年・常夏群島',
    company: 'Mona Beer Brewing',
    asset: 'MONAMESHI.BEER',
    title: '金曜夜のビアホールに新定番「交代勤務明け割」が登場',
    body: '工場街の路地裏に店を構える Mona Beer Brewing が、夜勤明けの午前七時台に限りクラフトエールを割り引く試みを始めた。作業着の強制労働モナーも、新聞を抱えた自由モナーも、朝の光を浴びながら無言でジョッキを傾ける姿が新しい名物となっている。'
  },
  {
    id: 'mn-22',
    category: '暮らし・記憶',
    era: '戦後約30年・市民社会',
    company: '八頭身製粉',
    asset: 'MONAMESHI.COOKIE',
    title: '小学校の防災備蓄に八頭身製粉バタークッキー採用',
    body: '群島内の公立小学校が非常食の見直しを行い、八頭身製粉のバタークッキー缶を正式採用した。「戦中の飢えを二度と子どもたちに味わわせない」という創業者の理念に共感する声が集まった形だ。校長は「1枚で10km走れるかはともかく、泣き止む効き目は確か」と語る。'
  },
  {
    id: 'mn-23',
    category: '文化・街角',
    era: '戦後約30年・常夏群島',
    company: "Mona's Burger",
    asset: 'MONAMESHI.BURGER',
    title: "Mona's Burger 第1号店、創業当時からのテリヤキ鍋を展示",
    body: '戦後間もなく日系強制労働モナーたちが立ち上げた Mona\'s Burger 第1号店の店内に、創業以来タレを継ぎ足してきた大鍋の初代モデルが展示された。強制収容所と戦場を越えた仲間たちの写真の前で、学生たちがテリヤキバーガーを頬張る姿が印象的だ。'
  },
  {
    id: 'mn-24',
    category: '歴史・民俗',
    era: '常夏群島・亡国から約150年',
    company: 'ロイヤル食品',
    asset: 'MONAMESHI.MONAKA',
    title: '古い群島語の歌を収録——ロイヤル食品、文化保存レコードを寄贈',
    body: '亡国となった群島国家の記憶を伝えるため、ロイヤル食品が少数民族の古老たちから聞き取った古謡レコードを公立図書館へ寄贈した。モナカウア王を讃える一節はもはや理解できる住民も少ないが、同社は「アイスモナカの甘さとともに言葉も残したい」としている。'
  },
  {
    id: 'mn-25',
    category: '企業・物流',
    era: '戦後約30年・国際',
    company: 'にすた商會',
    asset: 'MONAMESHI.UNAGI',
    title: 'にすた商會、絶版モナカード1枚の離島即日配達に成功',
    body: '悪天候で定期船が欠航した昨日、にすた商會がチャーター艇を仕立てて離島へ絶版モナカード1枚を即日配達した。担当者は「手榴弾だろうとカード1枚だろうと約束は約束。うな重の二の舞は二度と踏まない」と胸を張った。決済はもちろんモナコインである。'
  },
  {
    id: 'mn-26',
    category: '海外・文化',
    era: 'リンゴ革命150周年',
    company: 'リンゴ革命記念社',
    asset: 'MONAMESHI.PIE',
    title: '西の旧大陸・歴史博物館で「リンゴ革命150年展」が開幕',
    body: '吸血鬼領主の噂と少女失踪事件から君主制が倒れた「リンゴ革命」を検証する企画展が開幕した。会場には当時の農民が使ったプラカードや噂を記した瓦版が並び、出口の売店ではリンゴ革命記念社のパイと旧君主子孫の店のパイが隣り合わせで販売されている。'
  },
  {
    id: 'mn-27',
    category: '極秘メモ',
    era: '戦後約30年・国際',
    company: 'モナー事変追悼探究委員会（マルも）',
    asset: 'MONAMESHI.NAZONIKU',
    title: '【一部黒塗り】第■■回モナー事変検証報告書、今年も結論は「継続調査」',
    body: '議会へ提出された「マルも（もなめし）」の年次報告書は、全400頁のうち380頁が黒塗りだった。関係筋によれば、某国独裁者の私生活から群島議員の献金記録、さらにはモナッピーの深夜の投げ銭傾向まで「事変との関連を精査中」として無期限に保管されているという。'
  },
  {
    id: 'mn-28',
    category: '経済・食卓',
    era: '戦後約30年・常夏群島',
    company: 'モナコイニック・ヌードルファクトリー',
    asset: 'MONAMESHI.ZARUSOBA',
    title: '中華麺マエストロ対うどんマエストロ、社内試食会が白熱',
    body: '競合不在の地域シェア99%を誇るモナコイニック・ヌードルファクトリーだが、社内の製品開発競争は異様なほど激しい。昨日の非公開試食会では中華麺とうどんの両マエストロが加水率1%をめぐり3時間にわたり激論を交わした。なお両名とも寮から一歩も出ていない。'
  },
  {
    id: 'mn-29',
    category: '広告・尋ね品',
    era: '戦後約30年・国際',
    company: 'にすた商會',
    asset: 'MONAMESHI.UNAGI',
    title: '戦中・土用の丑の日の特上うな重をご存じの方へ',
    body: '老舗・にすた商會社史編纂室よりお知らせ。先の大戦前期の塹壕戦において作戦行動中行方不明（M.I.A）となった「特上うな重（暗号名：ブロックチェーンエクスプローラ）」に関する目撃談・無線記録を広く募集しております。謝礼はモナコインにて即日お届け。'
  },
  {
    id: 'mn-30',
    category: '街角・文化',
    era: '戦後約30年・常夏群島',
    company: 'Mona Beer Brewing',
    asset: 'MONAMESHI.BEER',
    title: '人気漫画の「強盗だって…」回、ビアホール店頭で切り抜き展示',
    body: '「本当にやりかねない…ビール一本のために…強盗だって…」の名台詞で話題を呼んだ漫画誌の掲載号が、Mona Beer Brewing 併設ビアホールの壁に額装された。店主は「うちはBy モナー、For モナー、To モナー。強盗する前にまずツケの相談をしてくれ」と笑う。'
  },
  {
    id: 'mn-31',
    category: '社会・労働',
    era: '戦後約30年・常夏群島',
    company: 'モナコイニック・コーヒーカンパニー',
    asset: 'MONAMESHI.COFFEE',
    title: '旧サトウキビ農園跡地に記念碑案、議会で異例の即日廃案',
    body: 'かつて東の海の向こうから集められた多数の強制労働モナーが働いた旧サトウキビ・プランテーション跡地に慰霊碑を建てる議案が提出されたが、採決を待たず即日廃案となった。跡地にはモナコイニック・グループの新しい環境配慮型コーヒー焙煎センターが建設される予定だという。'
  },
  {
    id: 'mn-32',
    category: '暮らし・小話',
    era: '戦後約30年・市民社会',
    company: '八頭身製粉',
    asset: 'MONAMESHI.COOKIE',
    title: '「ポケットのクッキーが割れない入れ方」読者投稿が反響',
    body: '先週掲載した「不安なときに口へ運ぶ八頭身製粉のバタークッキーがポケットで砕けてしまう」という投稿に、全国から120通を超える知恵が寄せられた。最も多かったのは「ブリキの煙草ケースに2枚だけ入れる」という案で、工場勤務のモナーたちから熱い支持を集めた。'
  },
  {
    id: 'mn-33',
    category: '食文化・街角',
    era: '戦後約30年・常夏群島',
    company: "Mona's Burger",
    asset: 'MONAMESHI.BURGER',
    title: 'テリヤキソースの秘密——祖国の醤油と母国の肉汁の出会い',
    body: 'Mona\'s Burger の看板商品テリヤキバーガーが、なぜこれほど群島の住民に根付いたのか。食文化研究家は「父母の祖国の味と生まれ育った母国の味を一つに挟んだこと自体が、強制収容所を生き抜いた日系強制労働モナーたちの和解と誇りの証だ」と分析する。'
  },
  {
    id: 'mn-34',
    category: '季節・街角',
    era: '戦後約30年・常夏群島',
    company: 'ロイヤル食品',
    asset: 'MONAMESHI.MONAKA',
    title: '酷暑の港湾でアイスモナカ移動販売が盛況、モナカウア王の紋章に視線',
    body: '連日の蒸し暑さと工場の排熱が重なる港湾地区で、ロイヤル食品のアイスモナカ移動販売車が人気だ。包み紙の隅に小さく刷られた王冠の紋章を見て「これ何のマーク？」と尋ねる子どもに、荷役作業の老モナーが「昔、この島々を守った王様だよ」と目を細めた。'
  },
  {
    id: 'mn-35',
    category: '海外・社会',
    era: 'リンゴ革命150周年',
    company: 'リンゴ革命記念社',
    asset: 'MONAMESHI.PIE',
    title: '西の旧大陸の学校教科書、「リンゴ革命」を情報リテラシー教材に採用',
    body: '根拠のない吸血鬼の噂が瞬く間に国を揺るがした「リンゴ革命」から150年。西の旧大陸の複数の共和国で、噂話と集団ヒステリーの怖さを学ぶ教材として同革命が正式採用された。授業の帰りに旧君主子孫のアップルパイ店で議論を続ける生徒たちの姿が見られる。'
  },
  {
    id: 'mn-36',
    category: '外伝・コラボ',
    era: '静岡県・コラボ特別枠',
    company: 'ながいずみ製缶',
    asset: 'MONAMESHI.TUNACAN',
    title: '熟成ツナ缶の「飲み比べ」同好会、港の倉庫で密かに開催',
    body: '「ツナ缶とは宇宙である」と掲げる静岡県・ながいずみ製缶の逸品を持ち寄る愛好家らが、昨夜こっそり試食会を開いた。『ツナ缶の本 the Unlimited』(2017) を片手に、マグロの種類・形状・液汁・熟成時間の違いを語り合う姿は、さながらレアNFTの鑑定会だったという。（※コラボ特別枠）'
  },
  {
    id: 'mn-37',
    category: '経済・疑惑',
    era: '戦後約30年・常夏群島',
    company: 'モナコインサイダー株式会社',
    asset: '',
    title: 'モナコインサイダー社、王冠の「あたり川柳」でまたも事情聴取',
    body: '瓶サイダーの王冠裏に印字された川柳が「モナコイニックの次期買収先を言い当てた」として、議会がモナコインサイダー社へ事情聴取を行った。同社は「ただの偶然の五七五です」と一貫して否定。店頭ではインサイダー狙いの大人たちが箱買いする珍現象が続いている。'
  },
  {
    id: 'mn-38',
    category: '社会・街角',
    era: '戦後約30年・常夏群島',
    company: 'モナコインサイダー株式会社',
    asset: '',
    title: '工場街の子どもたちで「おはじき通貨」が流通、マルもも視察か',
    body: 'モナコインサイダー社がビー玉の端材ガラスで作るおはじきが、群島の子どもたちの間で事実上の通貨として流通している。気泡がモナーの顔に見える希少品は八頭身製粉のクッキー3枚と交換されるほどの人気で、最近は駄菓子屋の隅に見慣れぬ背広姿（マルも関係者か）が張り込んでいるという。'
  },
  {
    id: 'mn-39',
    category: '企業・歴史',
    era: '戦後約30年・常夏群島',
    company: 'ギコ木工製作所',
    asset: '',
    title: '「ギコ木工製作所」の名は鋸の音にあらず——戦中の極秘コード「偽工」と釘ゼロ戦車',
    body: '鋸をギコギコ引く音から名付けられたと思われがちな老舗「ギコ木工製作所」。実は先の大戦末期、鉄不足の軍部から木製ハリボテ戦車の量産を命じられた際の極秘コード「偽装工作（略称：偽工）」が由来だという（下町では初代の男気から「義工」が訛ったとの諸説もあり）。戦後は偽りのない本物の釘ゼロ組木で、高級重箱や街の食卓を支えている。'
  },
  {
    id: 'mn-40',
    category: '工芸・食卓',
    era: '戦後約30年・常夏群島',
    company: 'ギコ木工製作所',
    asset: '',
    title: '戦車の端材から生まれた名品「六角箸」——麺マエストロも密かに愛用',
    body: '木製ハリボテ戦車の製造で余った堅木と精緻なカンナ削り技術から生まれた、ギコ木工製作所の「六角箸」が評判だ。正六角形で転がらず、極細の箸先はヌードルファクトリーのざる蕎麦も一筋残らず掴めるという。終身寮のマエストロたちの間でも「あの箸で食う麺が別格」と密かな愛用者が絶えない。'
  },
  {
    id: 'mn-41',
    category: '街角・小話',
    era: '戦後約30年・常夏群島',
    company: 'ギコ木工製作所',
    asset: '',
    title: '工場裏の「木製戦車1号」、職人たちの昼寝処として現役稼働',
    body: 'ギコ木工製作所の工場裏には、戦時中に試作された原寸大の木製ハリボテ戦車1号が今も鎮座している。砲塔をそっと開けると中は畳敷きになっており、昼休みには六角箸を削り終えた職人たちが茶を啜る名物休憩室だ。近所の子どもたちからは「おはじき10枚で見学させて」とせがまれている。'
  },
  {
    id: 'mn-42',
    category: '食卓・産業',
    era: '戦後約30年・常夏群島',
    company: '赤道スパイス工場',
    asset: '',
    title: '赤道スパイス工場の『港湾カレー』、工場街で年間百万食を突破',
    body: '先の大戦中に軍用携帯食を納品していた赤道スパイス工場が、戦後の余剰香辛料から生み出した固形ルゥ『港湾カレー』が大ヒットを続けている。濃厚で刺激的な辛さは「公害の煤煙の味もかき消す労働者の燃料」と呼ばれ、交代勤務の胃袋を支える定番となった。'
  },
  {
    id: 'mn-43',
    category: '歴史・物流',
    era: '戦後約30年・常夏群島',
    company: '赤道スパイス工場',
    asset: '',
    title: '戦中の缶詰カレーとにすた商會——赤道スパイス工場の古い送り状',
    body: '赤道スパイス工場の倉庫整理で、先の大戦中ににすた商會と交わした大量の送り状が見つかった。手榴弾や絶版カードと同じ木箱に軍用缶詰カレーが詰められ、前線へ即日発送されていた記録に、同社は「戦場でも腹が減っては戦ができぬという先代の意地だ」と振り返る。'
  },
  {
    id: 'mn-44',
    category: '街角・グルメ',
    era: '戦後約30年・常夏群島',
    company: '第七港湾食堂',
    asset: '',
    title: '24時間営業「第七港湾食堂」、六角箸で啜る深夜の中華そばと無口な給仕',
    body: 'ヌードルファクトリーの麺、赤道スパイスのカレー、ギコ木工製作所の長テーブルと特注六角箸が揃う「第七港湾食堂」は夜勤明けのオアシスだ。ただ常連の間では「カウンター奥の無口な給仕だけは、客の愚痴を一言も聞き漏らさない」と密かに囁かれている。'
  },
  {
    id: 'mn-45',
    category: '都市伝説',
    era: '戦後約30年・常夏群島',
    company: '第七港湾食堂',
    asset: '',
    title: '第七港湾食堂の会計伝票、裏にうっすら「マルも」の透かし？',
    body: '労働争議の気配が漂うたびに、なぜか第七港湾食堂の厚切りコロッケが半額になるという噂が工場街で広まっている。腹を満たされた労働者たちが議論を忘れて帰ってしまうため、「実はマルも（もなめし）が裏で出資しているのではないか」と勘ぐる声も絶えない。'
  },
  {
    id: 'mn-46',
    category: '暮らし・裏レシピ',
    era: '戦後約30年・常夏群島',
    company: '赤道スパイス工場',
    asset: '',
    title: '工場宿直室の秘伝「空き缶めし」——カレー空き缶で作る夜食と蒸しパン',
    body: '先の大戦の塹壕で飯盒を失った兵士が、赤道スパイス工場のカレー空き缶で米を炊いた知恵が今も工場街に生きている。夜勤の合間、ボイラーの蒸気パイプに洗った空き缶を乗せ、八頭身製粉の小麦粉を溶いて作る「空き缶蒸しパン」は、ほのかにカレーの香りが残る絶品の裏夜食だ。'
  },
  {
    id: 'mn-47',
    category: '外伝・裏レシピ',
    era: '静岡県・コラボ特別枠',
    company: 'ながいずみ製缶',
    asset: 'MONAMESHI.TUNACAN',
    title: '食べ終えた缶すら「もう一つの宇宙」——熟成ツナ缶の空き缶オイル焼き',
    body: 'ながいずみ製缶のツナ缶を食べ終えたあと、底に残った極上の熟成オイルを捨てずにニンニクや卵を落として弱火にかける「空き缶オイル焼き」が港の船乗りたちの間で密かに流行している。愛好家は「缶を空にしてからが第二幕。これもまたツナ缶の宇宙だ」と目を輝かせる。（※コラボ特別枠）'
  }
];

function mtReadMonameshiLoreSheet() {
  const custom = [];
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    if (!ss) return custom;
    let sheet = ss.getSheetByName(MT_SHEETS.monameshi_lore);
    if (!sheet) {
      try {
        sheet = ss.insertSheet(MT_SHEETS.monameshi_lore);
        sheet.appendRow(['id', 'category', 'era', 'company', 'asset', 'title', 'body', 'url', 'image', 'date', 'enabled']);
      } catch (_) {
        sheet = ss.getSheetByName(MT_SHEETS.monameshi_lore);
      }
      return custom;
    }
    const values = sheet.getDataRange().getValues();
    if (!values || values.length < 2) return custom;
    const headers = values[0].map(h => String(h || '').trim().toLowerCase());
    const col = name => headers.indexOf(name);
    const idxId = col('id');
    const idxCat = col('category');
    const idxEra = col('era');
    const idxComp = col('company');
    const idxAsset = col('asset');
    const idxTitle = col('title');
    const idxBody = col('body');
    const idxUrl = col('url');
    const idxImg = col('image');
    const idxDate = col('date');
    const idxEnabled = col('enabled');

    for (let r = 1; r < values.length; r++) {
      const row = values[r];
      const enabledRaw = idxEnabled >= 0 ? String(row[idxEnabled] === undefined ? '' : row[idxEnabled]).trim().toLowerCase() : 'true';
      if (enabledRaw === 'false' || enabledRaw === '0' || enabledRaw === 'off' || enabledRaw === 'no') continue;
      const title = idxTitle >= 0 ? String(row[idxTitle] || '').trim() : '';
      const body = idxBody >= 0 ? String(row[idxBody] || '').trim() : '';
      if (!title || !body) continue;
      const asset = idxAsset >= 0 ? String(row[idxAsset] || '').trim().toUpperCase() : '';
      const rawDate = idxDate >= 0 ? row[idxDate] : '';
      const dateStr = rawDate instanceof Date && !isNaN(rawDate.getTime())
        ? Utilities.formatDate(rawDate, 'Asia/Tokyo', 'yyyy-MM-dd')
        : String(rawDate || '').trim();
      custom.push({
        id: (idxId >= 0 ? String(row[idxId] || '').trim() : '') || `sheet-${r}`,
        category: (idxCat >= 0 ? String(row[idxCat] || '').trim() : '') || '特集',
        era: idxEra >= 0 ? String(row[idxEra] || '').trim() : '戦後約30年',
        company: idxComp >= 0 ? String(row[idxComp] || '').trim() : 'もなめし架空企業',
        asset,
        title,
        body,
        url: idxUrl >= 0 ? String(row[idxUrl] || '').trim() : '',
        image: idxImg >= 0 ? String(row[idxImg] || '').trim() : '',
        date: dateStr
      });
    }
  } catch (err) {
    mtAppendLog('monameshi_sheet_error', String(err.message || err));
  }
  return custom;
}

const MT_MONAMESHI_DEFAULT_STORIES = [
  {
    id: 'ep01',
    ep: '第1編・第1話',
    title: '灰色のサイレンと、路地裏の木扉',
    company: 'Mona Beer Brewing',
    asset: 'MONAMESHI.BEER',
    excerpt: '午後七時のサイレンが鳴り終わるころ、港の西側から流れてくる灰色の煙が、通りの街灯をぼんやりと曇らせた。',
    body: [
      '午後七時のサイレンが鳴り終わるころ、港の西側から流れてくる灰色の煙が、通りの街灯をぼんやりと曇らせた。',
      'モナコイニックの港湾サイロと化学工場が吐き出す煤煙は、常夏の島だというのに夕暮れの空をいつも鈍い鉛色に染める。先の大戦が終わってから、もう三十年近くになるらしい。街は急速に膨れ上がり、港には鉄骨と煙突が林立したが、俺のような強制労働モナーに、きれいな空気や労働時間の上限を語る権利はまだない。',
      '「サトウキビ農園の時代よりゃマシだろ」と親方は笑う。確かに鞭で打たれることは減った。だが十二時間の交代勤務を終えたあと、指の節に染み込んだ機械油と煤は、安い石鹸でいくら擦っても落ちやしない。昼休みに工場の食堂で啜ったヌードルファクトリーの麺の味も、夕方になるころには煙の苦味に塗りつぶされていた。',
      'それでも、工場街の路地裏にその小さな木扉が見えてくると、自然と足が早くなる。煤でくすんだ板看板には、白いペンキでこう書かれていた。',
      '『Mona Beer Brewing ― By モナー、For モナー、To モナー』',
      '扉を押し開けると、湿った麦芽の香りと、低く陽気な笑い声が頬を打った。醸造タンクのすぐ隣に設えられた細長いビアホールは、今夜も満員だった。ギコ木工製作所が釘を一本も使わずに組んだという頑丈な一枚板のカウンターでは、パリッとした襟のシャツを着た自由モナーが新聞を広げ、そのすぐ隣で、俺と同じ油まみれの作業着の男がジョッキを傾けている。ここでは誰も身分証を訊かないし、どこの寮の出身かも気にしない。',
      '空いていた丸椅子に腰を下ろし、親指でカウンターを軽く叩く。',
      '「……一杯、頼む」',
      'ポケットの奥で温まっていたわずかなモナコインを差し出すと、やがて霧のように水滴を纏った琥珀色のジョッキが目の前に置かれた。工房の奥で仕込まれたばかりの、新興ブルワリー自慢のクラフトエールだ。',
      '両手で持ち上げ、一気に喉へ流し込む。冷たい苦味と柑橘のような香りが、一日中肺の奥に溜まっていた煙も、親方の怒鳴り声も、すべて泡と一緒に押し流していく。',
      '「……染みこんできやがる、体に……」',
      '思わず口をついた独り言に、隣の席の男がニヤリと笑った。新聞の端を畳みながら、カウンターの隅に置いてあった古い漫画雑誌を指差す。',
      '「あんたもか。この前の漫画で、『本当にやりかねない、ビール一本のために強盗だって』って台詞があったろう。あれ、大げさじゃねえよな」',
      '「強盗は勘弁だがな。明日もサイレンで起きなきゃならん」',
      'そう言って苦笑すると、男は「全くだ」とジョッキを掲げた。よく見れば、男の手首にも俺と同じ機械油の跡が薄く残っていた。ただ、作業着の袖口からわずかに覗く革の伝票挟みは、港湾工場の連中が持つものではない。',
      '「あんた、西港の第三工場か」',
      '「ああ。……よく分かったな」',
      '「においで分かるさ。あそこのボイラーの煙は、妙に鉄臭いからな」',
      '男はそれだけ言うと、ポケットから古いブリキの煙草ケースを取り出し、中から紙ではなく小さな丸いビスケット――八頭身製粉のバタークッキーを一つ摘んで口に放り込んだ。そして飲み干したジョッキの脇に、王冠を一つ残して席を立った。',
      '「忘れ物だぞ」と声をかけたが、男は振り返らずに手を振った。',
      '「そいつは景品だ。裏を見てみな、たまに嫌な予言が書いてある」',
      '木扉が閉まり、再び工場の排気音が低く響いた。俺は残されたモナコインサイダーの王冠をそっと裏返した。そこには安っぽい青いインクで、五七五の川柳が刷られていた。',
      '『けむり止め　ちいさな窯は　あきのかぜ』',
      'なんだ、ただの駄洒落か。そう思ってポケットにねじ込んだとき、壁に貼られた新聞の切り抜き――『群島議会、新環境基準法を審議入り』の見出しが、ふと視界の端を掠めた。'
    ].join('\n\n'),
    nextPreview: '次回予告：第1編・第2話「強盗だってやりかねない」',
    publishDate: '2026-12-20',
    archiveUrl: '',
    isLatest: false
  },
  {
    id: 'ep02',
    ep: '第1編・第2話',
    title: '強盗だってやりかねない',
    company: 'Mona Beer Brewing',
    asset: 'MONAMESHI.BEER',
    excerpt: '翌週、第三工場の給料日はいつもよりさらに静かだった。封筒を開けたタケが小さく舌打ちをする。',
    body: [
      '翌週、第三工場の給料日はいつもよりさらに静かだった。',
      '封筒を開けた瞬間、隣にいた若い強制労働モナーのタケが小さく舌打ちをした。予定より二割近く少ない。親方は事務所の窓から顔だけ出し、「機械の整備費と寮の炭代だ、文句があるならサトウキビ畑に戻るか」と言い捨てて硝子戸を閉めた。',
      '「……ふざけんなよ」',
      'タケは作業帽を床に叩きつけた。宿直室の隅では、ボイラーの蒸気パイプの上に赤道スパイス工場のカレーの空き缶が二つ並んでいる。昼に食い終わった缶を洗い、八頭身製粉の小麦粉と安い黒糖を溶いて蒸しているのだ。ほのかにカレーの匂いが混じった甘い湯気が立ち上るたび、俺たちの腹が情けなく鳴った。',
      '「兄貴、俺、本当にやりかねないっすよ。……ビール一本のために、強盗だって」',
      'タケが力なく笑って、流行りの漫画の台詞を真似た。俺は熱い空き缶をボロ布で掴み、蒸し上がったばかりの不格好なパンを二つに割って渡した。',
      '「馬鹿言うな。強盗したら、明日から旨いエールが飲めなくなるぞ」',
      '「でもよ、今日の封筒じゃ一杯も飲めねえ……」',
      '俺は自分のポケットを探り、わずかなモナコインをタケの手のひらに押し込んだ。',
      '「今夜は俺のおごりだ。来週、第七港湾食堂のコロッケでも返せ」',
      '午後八時過ぎ、二人で路地裏の木扉を開けると、カウンターの奥で恰幅のいい店主が麦芽の袋を担いでいた。壁の額縁には、例の「強盗だって…」の漫画の切り抜きが堂々と飾られている。',
      '「おや、今夜は連れがいるのかい」',
      '店主が太い腕でジョッキを二つ並べる。タケは最初、自由モナーたちの視線を気にして肩をすぼめていたが、冷えた泡を一口飲み込んだ瞬間、目が丸くなった。',
      '「……うめえ。なんだこれ、煙の味が消える」',
      '「だろ？」と店主が豪快に笑った。「漫画じゃ強盗するだの物騒なこと書かれてるがな、うちは『By モナー、For モナー、To モナー』だ。強盗する前に、まずツケの相談をしてくれ」',
      'タケが照れくさそうに頭を掻くと、店主はカウンターの端を布巾で拭きながら、少しだけ声を落とした。',
      '「先の大戦が終わった直後、俺も収容所帰りのダチと港の焼け跡で泥水みたいな安酒を啜ってたんだ。そのとき約束したんだよ。いつか、身分も出自も関係なく、一日生き延びたモナー全員が胸を張って飲める一杯を造ろうってな」',
      '店内の片隅で、昨日見かけた手首に油の跡がある男が、静かにジョッキを傾けていた。俺と目が合うと、男は軽く顎をしゃくった。',
      '「よう。あの王冠の川柳、読んだか」',
      '「……『けむり止め、ちいさな窯は、あきのかぜ』だろ。どういう意味だ？」',
      '男は小さな声で呟いた。',
      '「近いうち、この島で『自然環境保護』って名の条例が通る。大手のモナコイニックは平気だがな、浄化設備を買えない小さな焙煎所や醸造所は、軒並み潰れるって話だ」',
      'カウンターの奥で、店主の手が一瞬だけ止まったのを、俺は見逃さなかった。'
    ].join('\n\n'),
    nextPreview: '次回予告：第1編・第3話「夜勤明けの午前七時」',
    publishDate: '2026-12-27',
    archiveUrl: '',
    isLatest: false
  },
  {
    id: 'ep03',
    ep: '第1編・第3話',
    title: '夜勤明けの午前七時',
    company: 'Mona Beer Brewing',
    asset: 'MONAMESHI.BEER',
    excerpt: 'その朝、西港には今年三度目の濃煙注意報が出ていた。夜勤明けの午前七時、路地裏の黒板に「交代勤務明け割」の文字が揺れる。',
    body: [
      'その朝、西港には今年三度目の濃煙注意報が出ていた。',
      '夜勤明けの午前七時、海からの湿った風に混じって工場の白煙が低く這い、通りの洗濯物を灰色に染めていく。咳き込みながら路地裏へ曲がると、Mona Beer Brewing の扉の前に小さな黒板が出ていた。',
      '『交代勤務明け割 ― 午前七時台、エール一杯半額』',
      '扉を開けると、朝の光が曇り硝子越しに差し込み、夜とは別の静けさが満ちていた。まだ開いたばかりのカウンターに腰を下ろすと、すでに三、四人の男たちが無言でジョッキを傾けている。',
      'そこへ、仕立てのいい上着を着た自由モナーの男が一人、濡れた傘を畳みながら入ってきた。港湾事務所の役人風だった。彼は席に着くなり、隣に座っていた夜勤明けのタケの作業着をちらりと見て、あからさまに眉をひそめた。',
      '「……おい、少し詰めてくれないか。油が服につく」',
      'タケの肩がピクリと跳ねた。十二時間、ボイラーの前で汗と煤にまみれてきたばかりだ。',
      '「あんたこそ、朝っぱらから工場街の店に来といて油がどうのってか」',
      '「何だと。強制労働モナーの分際で口を利くのか」',
      '空気が一気に凍りついた。タケが丸椅子を蹴って立ち上がろうとした瞬間、二人の間へすっと細長い手が伸びた。',
      '「まあまあ、朝のビールがぬるくなるぜ」',
      '割って入ったのは、あの手首に油の跡がある男だった。彼は革の伝票挟みをカウンターに置いた。背表紙には小さく『にすた商會』と刻印されている。絶版モナカードから手榴弾まで即日配送するという、あの老舗商社の配達員だったのだ。',
      '「あんた、港湾局の環境課だろ？」とにすた商會の男は穏やかに笑った。「昨日、おたくの局宛てにモナコイニックからの『浄化設備仕様書』を即日配達したのは俺だよ。ずいぶん立派な数字が並んでいたな。中小の工房じゃ十年稼いでも買えない値段だったぜ」',
      '役人風の自由モナーは、一瞬で顔色を変えた。',
      '「……配達員が中身を知るはずがない」',
      '「梱包の隙間から見えたのさ。なに、他言はしない。それよりほら、口直しにどうだ」',
      '男は例のブリキの煙草ケースをパチンと開け、八頭身製粉のバタークッキーを二人の前に一枚ずつ置いた。',
      '「戦時中、バターも小麦もなかったころは、自由も強制労働もなくみんな腹を空かせてたんだ。……店主、こいつらの分も俺のツケにしといてくれ」',
      '店主は何も言わず、ギコ木工製作所製のカウンターの隅に刻まれた、古い小さな傷を指でなぞった。',
      '「この傷はな、最初の仕込みの日に、自由モナーの溶接工と日系強制労働モナーの配管工が、二人でタンクを担ぎ込んだときについたんだ。どっちが欠けても、この店の一杯はできてねえ」',
      '役人風の男はしばらく黙ってクッキーを見つめていたが、やがて小さな溜息をつき、ポケットから硬貨を置いた。',
      '「……すまなかった。上からの通達で、来週にもこの通りへ査察が入る。……それだけ伝えておく」',
      '男が逃げるように店を出たあと、朝の静けさの中で、タケがぽつりと呟いた。',
      '「兄貴……この店、本当に潰れちまうのか？」'
    ].join('\n\n'),
    nextPreview: '次回予告：第1編・第4話「環境条例と、消えゆく路地裏」',
    publishDate: '2027-01-03',
    archiveUrl: '',
    isLatest: false
  },
  {
    id: 'ep04',
    ep: '第1編・第4話',
    title: '環境条例と、消えゆく路地裏',
    company: 'Mona Beer Brewing',
    asset: 'MONAMESHI.BEER',
    excerpt: '「新環境基準法、賛成多数で可決」。夕刊の一面が出た翌日、Mona Beer Brewing の扉にも赤い査察通知書が貼られた。',
    body: [
      '「新環境基準法、賛成多数で可決」',
      '夕刊の一面にその見出しが躍った翌日、路地裏の小さな焙煎所が二軒、相次いで看板を下ろした。どちらもモナコイニック・コーヒーカンパニーが「環境保全のための事業承継」と称して格安で買い取ったという。',
      'そして金曜日の夕方、Mona Beer Brewing の扉にも、港湾局の赤い査察通知書が貼られた。',
      '「……排気ダクトと排水槽の全面改修。期限は来月末、費用はモナコイン建てで……とても払える額じゃねえな」',
      '店を閉めたあとの暗いビアホールで、店主は通知書を畳みながら苦笑した。醸造タンクが静かに冷えていく音が、やけに大きく響く。',
      '「仕方ねえよ。俺みたいなちっぽけな工房が、大手のルールに逆らえるわけがねえ。……今まで通ってくれてありがとうな」',
      '俺はカウンターに置いたままの、モナコインサイダーの王冠を見つめた。',
      '『けむり止め　ちいさな窯は　あきのかぜ』',
      '王冠の予言どおりに、この街の小さな灯りがまた一つ消えようとしている。公害を出しているのは西港の巨大な化学工場のほうなのに、真っ先に罰せられるのは、労働者の喉を潤してきた路地裏の小さな窯だ。',
      '「……納得いかねえよ」',
      'ぽつりと呟いたのは、いつも無口なタケだった。タケは立ち上がり、木扉を勢いよく開けた。',
      '「兄貴、ちょっと待っててくれ！」',
      '二時間後、閉めたはずの扉をノックする音が響いた。開けてみると、そこにはタケだけでなく、第三工場の夜勤組、第七港湾食堂の無口な給仕、さらには朝に言い争ったはずの自由モナーの溶接工や、近所の子どもたちまでが小さな輪を作っていた。',
      '「俺たち、金はねえけどよ」とタケが息を弾ませて言った。「第七港湾食堂のオヤジが、店の裏で募金箱を置いてくれたんだ。それに……ほら」',
      '工場街の小学生が、恥ずかしそうに小さな布袋を差し出した。中からジャラリと出てきたのは、モナコインサイダーの端材ガラスで作られた色とりどりのおはじきだった。',
      '「おっちゃん、これ、気泡がモナーの顔に見えるレアなやつ！ お菓子三つ分になるから、店の煙突なおす足しにして！」',
      '店主の目が、みるみるうちに赤くなった。そこへ人混みをかき分けて、角材とカンナを抱えた年配の職人たちが歩み寄ってきた。胸には『ギコ木工製作所』の半纏。',
      '「排水槽の枠組みとダクトの防音箱なら、うちの端材でタダで組んでやるよ」と棟梁が笑った。「釘一本使わずに、戦車だって組んだ連中だ。役人の検査くらい、一晩で通してみせるさ」',
      'さらに最後尾から、にすた商會の配達員が小さな紙袋を差し出した。',
      '「浄化フィルターの特注部品だ。……差出人は『モナッピー有志一同』だとさ。代金はすでにモナコインで全額決済済み。にすた商會、即日お届け完了だ」',
      '俺は思わず息を呑んだ。街のあちこちで名もなきモナーたちが投げ合った小さなチップが、いつしか大きな川になって、この路地裏へ流れ込んでいたのだ。'
    ].join('\n\n'),
    nextPreview: '次回予告：第1編・第5話（最終話）「泡の向こうの朝」',
    publishDate: '2027-01-10',
    archiveUrl: '',
    isLatest: false
  },
  {
    id: 'ep05',
    ep: '第1編・第5話',
    title: '泡の向こうの朝',
    company: 'Mona Beer Brewing',
    asset: 'MONAMESHI.BEER',
    excerpt: '査察当日の朝、西港の空には珍しくわずかな青空が覗いていた。ギコ木工製作所の防音箱とモナッピー有志の装置が奇跡を起こす。',
    body: [
      '査察当日の朝、西港の空には珍しくわずかな青空が覗いていた。',
      '役人たちが測った排水と排気の数値は、新環境基準をぴたりと下回っていた。ギコ木工製作所が組んだ木製の防音フィルター箱と、モナッピー有志の投げ銭で届いた特注浄化装置が、見事に機能したのだ。査察団の後ろに控えていた、あの朝の港湾局の男は、書類に合格印を捺したあと、誰にも見えないように小さく親指を立てて去っていった。',
      '……もっとも、その日の深夜、地下の暗い部屋で『モナー事変追悼探究委員会（通称：マルも）』の無口な職員が、港湾局の査察報告書とモナッピーの投げ銭ログを並べ、「事変との関連なし・監視継続」と赤いスタンプを押しながら謎肉を齧っていたことなど、路地裏の俺たちは知る由もなかった。',
      'その夜、Mona Beer Brewing は再開の看板を掲げた。',
      '扉を開けると、満員のカウンターからわっと歓声が上がった。壁の棚の一番目立つ場所には、あの日子どもがくれた「モナー顔のおはじき」と、予言の王冠が仲良く並べて飾られている。',
      '「……一杯、頼む」',
      '俺がいつもの丸椅子に座ると、店主は満面の笑みで、これまでで一番泡立ちのいい琥珀色のジョッキを差し出した。',
      '「今夜は特別仕込みだ。……お前さんたち全員のおかげだぜ」',
      '隣ではタケが、自由モナーの溶接工と肩を組んで笑いながらジョッキを鳴らしている。その向こうでにすた商會の男が、いつものようにブリキの煙草ケースから八頭身製粉のクッキーを取り出し、俺にも一枚放ってよこした。',
      '両手でジョッキを持ち上げ、一気に喉へ流し込む。',
      '「……染みこんできやがる、体に……」',
      '店の外では、相変わらず西港の化学工場が低い唸りを上げている。公害が明日すぐ消えるわけでも、俺たちの労働時間が急に短くなるわけでもない。',
      'それでも、路地裏の木扉が灯り続けている限り、この島はまだ捨てたもんじゃない。',
      'ジョッキを空けて店を出ると、夜の通りの向こうを、モナコイニック・ヌードルファクトリーの大きな小麦輸送トラックが通り過ぎていった。荷台の陰の小さな窓の奥、終身職人寮の方角に、ぽつりと一つだけ遅くまで点いている明かりが見えた。',
      'あそこにも、明日を生きる名もなきモナーがいるのだろう。',
      '俺はポケットの中で残りのモナコインをチャリと鳴らし、少しだけ背筋を伸ばして、夜の工場街へ歩き出した。'
    ].join('\n\n'),
    nextPreview: '第1編・完 ―― 次回シリーズ：第2編「渇いた川と、二十年目の包丁（モナコイニック・ヌードルファクトリー編）」',
    publishDate: '2027-01-17',
    archiveUrl: '',
    isLatest: false
  },
  {
    id: 'ep06',
    ep: '第2編・第1話',
    title: '二十年目の水と、鉄の匂い',
    company: 'モナコイニック・ヌードルファクトリー',
    asset: 'MONAMESHI.ZARUSOBA',
    excerpt: '午前四時。終身職人寮の廊下に拍子木が響く。二十年目の審査を前に、シュンは導水路から引いた水の異変に気づく。',
    body: [
      '午前四時。終身職人寮の廊下に、乾いた拍子木の音が二度響く。',
      '俺がモナコイニック・ヌードルファクトリーの重い鉄門をくぐってから、今年でちょうど十九年になる。一度この寮に住み込めば、離職も転居も許されない。年二回あった見習いの外出許可も、先月の就業規則改定でついに年一回へ減らされた。格子のはまった小さな窓から見えるのは、山から港へ真っ直ぐに伸びる巨大なコンクリートのモナコイニック導水路と、その果てに立ち昇る西港の灰色の煙だけだ。',
      '「ぼさっとするな、シュン。二十年目の審査まであとひと月だぞ」',
      '製麺場の入口で、古参の中華麺職人が白い前掛けの紐を締めながら声をかけてきた。この島の麺の九割九分を握る工場だ。競合などどこにもないのに、製麺場の空気は戦場のように張り詰めている。一人で麺を打つまでに二十年の修行。蕎麦、中華麺、うどん、そして夏場に新設された素麺の各「マエストロ」に認められて初めて、俺は自分の包丁を持つことを許される。',
      '昨日も非公開の試食会で、中華麺マエストロとうどんマエストロが加水率一パーセントをめぐって三時間も怒鳴り合っていた。もっとも、二人とも三十年以上、この寮から一歩も外へ出たことがないのだが。',
      '「はい。……すぐ水を張ります」',
      '麺打ちの命は、小麦と水だ。この工場が島の胃袋を独占できたのは、モナコイニックがサトウキビ農園の時代から山の清流の水利権を丸ごと握り、冷たく澄んだ山の水を専用の水路で直接この製麺場へ引いているからだと言われていた。',
      '俺は木桶を蛇口の下へ置き、真鍮の栓をひねった。勢いよく迸る水に手のひらを浸し、冷たさと滑らかさを確かめる。',
      'その瞬間、指先がぴたりと止まった。',
      '「……なんだ、これ」',
      '鼻を近づけると、いつもの山の水特有の甘い清涼感の奥に、ほんのかすかだが、錆びた鉄管と薬品を煮詰めたような鉄臭い匂いが混じっていた。しかも、ほんのわずかに生ぬるい。',
      '「……あの、先輩。今朝の水、少し匂いが違いませんか」',
      '隣でこね鉢を回していた兄弟子に小声で尋ねた途端、兄弟子の手が止まり、きつく俺の袖を引っ張った。',
      '「馬鹿野郎、大きな声を出すな」',
      '兄弟子は製麺場の奥――微動だにせず蕎麦を延ばしている白髪の「蕎麦マエストロ」の背中をちらりと窺い、さらに声を潜めた。',
      '「……お前も気づいたか。西港の第三化学工場が、先週からパルプと農薬の新ラインを回し始めたらしい。あそこの冷却水に山の水を大量に取られて、導水路の圧が落ちてるんだ。古い鉄管の底の澱まで吸い上げてるんだろうよ」',
      '「化学工場が……？ でも、サトウキビ農園はとっくに廃れたのに、どうして今もあんなに川の水を全部吸い上げているんです」',
      '兄弟子は苦々しく口元を歪めた。',
      '「水利権を手放さないためだよ。一度でも『水が余ってる』と認めれば、下流の連中に川を返せって言われるからな。……いいか、余計なことを嗅ぎ回るな。俺たちは寮から出られねえんだ。引かれた水で、黙って最高の麺を打つしかねえ。あとひと月で二十年だろ、棒に振る気か」',
      '兄弟子はそう言い捨てて、再び無言で粉をこね始めた。',
      'だが、俺の鼻先からは、あの生ぬるい鉄の匂いがどうしても離れなかった。',
      'その夜、消灯の鐘が鳴ったあと。俺は布団の中でじっと天井を見つめ、やがてゆっくりと起き上がった。十九年間、一度も逆らったことのない終身寮の掟。けれど、自分の打つ蕎麦を育てる水がどこから来て、どこへ奪われていくのかすら知らずに「マエストロ」と呼ばれることだけは、どうしても許せなかった。',
      '小さな風呂敷に、いつか裏門の行商からこっそり買ったギコ木工製作所の六角箸だけを一膳包み、俺はそっと、月明かりに白く光る導水路沿いの闇へと滑り降りた。'
    ].join('\n\n'),
    nextPreview: '次回予告：第2編・第2話「導水路の果て、枯れた川床」',
    publishDate: '2027-01-24',
    archiveUrl: '',
    isLatest: false
  },
  {
    id: 'ep07',
    ep: '第2編・第2話',
    title: '導水路の果て、枯れた川床',
    company: 'モナコイニック・ヌードルファクトリー',
    asset: 'MONAMESHI.ZARUSOBA',
    excerpt: '導水路沿いの下り坂を三十分。錆びついた放水門の先に広がっていたのは、白くひび割れた枯れた川床だった。',
    body: [
      '十九年ぶりに踏む寮の外の土は、思いのほか湿っていて、潮と煤の混じった風が頬を撫でた。',
      '月明かりの下、コンクリートの導水路は巨大な白い蛇のように山腹から港へと真っ直ぐ伸びている。内側からゴーッと地鳴りのような水音が響いていた。これだけの水量が、島の中央をバイパスして西港へ吸い込まれていくのだ。',
      '導水路に沿って下り坂を三十分ほど歩いたところで、錆びついた巨大な鉄の放水門に突き当たった。本来なら山の清流を本流の川へ戻すための水門だ。その脇から、かつて川だったはずの谷筋が斜めに海側へ分かれている。',
      '俺は柵越しに下を覗き込み、息を呑んだ。',
      'そこには、川がなかった。',
      'あるのは乾ききって白くひび割れた川床と、点々と残るわずかな水たまりだけだった。放水門の鉄扉が固く閉ざされ、山の水の九割方をそのまま西港の導水路へ流し込んでいる。',
      '「……昔はな、あそこを川魚が銀色に光って泳いでたもんだよ」',
      '暗がりからしわがれた声が響き、俺はびくりと肩を跳ねさせた。川床の脇の石段に、古びた作業着を着た老人が腰を下ろしていた。傍らには『ロイヤル食品』と薄く印字された木箱が置いてある。',
      '「す、すみません、見回りのかたですか……？」',
      '「いや、ただのアイスモナカ屋の年寄りさ。あんた、その白い作務衣……ヌードルファクトリーの寮から抜け出してきたな」',
      '老人は責めるでもなく、木箱から紙に包んだアイスモナカを一つ取り出して俺へ放った。',
      '「食いな。もう溶けかけだ。……モナカウア王が生きていたころ、この川は霊峰の雪解け水を集めて海へ注いでいた。異国の帆船が運んだ氷と島の蜜で王が愛したモナカを作っていたころは、下流の田畑もみんな緑だったんだ」',
      '「……それが、サトウキビ農園の導水路で？」',
      '「ああ。だがな、若いの。あんたも知ってるだろう。モナコイニックの金と小麦とこの水路がなければ、ちっぽけなこの島はとっくに大陸の軍事独裁国に飲み込まれていた。だから議会も、この水門だけは開けられねえんだ」',
      '老人はひび割れた川床へ目を落とした。甘く冷たいアイスモナカが喉を通るのに、胸の奥がひどく乾く気がした。',
      '「水路の先を見てみたいなら、もう少し西へ行きな。煙の一番濃いところが、この水の墓場だよ。……そうだ、ついでにこいつも持っていきな」',
      '老人は木箱の隅から、モナコインサイダーの空き瓶を一本取り出して俺へ差し出した。中には、導水路に奪われる前の霊峰の麓で汲んだという、透き通った湧き水が満たされている。「喉が渇いたら飲みな。山の本来の水ってのは、こういう味がするもんだ」',
      '老人に礼を言って瓶をポケットへ収め、導水路沿いの下り坂をさらに三十分ほど西へ歩くと、夜空を真っ白に染める巨大な煙突群が目の前に迫ってきた。モナコイニック・ケミカル第三工場。導水路の終点から太い鉄管が工場の腹へ吸い込まれ、反対側の排水口からは、異様な鉄の臭気と熱気を帯びた茶色い水が港の海へと吐き出されていた。',
      '俺が柵の陰で立ち尽くしていると、背後から低い声が飛んだ。',
      '「おい。そんなところでボイラーの煙を吸ってたら、肺が腐るぞ」',
      '振り返ると、油にまみれた作業着の男が二人、夜勤の休憩か缶の蒸しパンを齧りながら立っていた。',
      '「……あんた、もしかして昼にうちの食堂へ蕎麦を届けてるヌードルファクトリーの職人か？」',
      '背の高い方の男が目を細めた。それが、のちに俺の人生を変えることになる第三工場の強制労働モナーとの出会いだった。'
    ].join('\n\n'),
    nextPreview: '次回予告：第2編・第3話「パルプと農薬と、六角箸のざる蕎麦」',
    publishDate: '2027-01-31',
    archiveUrl: '',
    isLatest: false
  },
  {
    id: 'ep08',
    ep: '第2編・第3話',
    title: 'パルプと農薬と、六角箸のざる蕎麦',
    company: 'モナコイニック・ヌードルファクトリー',
    asset: 'MONAMESHI.ZARUSOBA',
    excerpt: '午前二時過ぎ、第七港湾食堂。第三工場の闇を知ったシュンは、門外不出の禁忌と十九年の人生を賭けて厨房の戸を閉ざす。',
    body: [
      '「……なるほどな。うちの冷却水のせいで、あんたの寮の麺打ち水まで鉄臭くなったってわけか」',
      '午前二時過ぎ、西港の工場街にある二十四時間営業の第七港湾食堂。ギコ木工製作所製の頑丈な長テーブルの向かいで、第三工場の男――みんなに「兄貴」と呼ばれている強制労働モナーは、湯気の立つ中華そばの丼を置いた。隣では若い相棒のタケが、赤道スパイス工場の港湾カレーを猛烈な勢いでかき込んでいる。',
      '「サトウキビが廃れたあと、この第三工場は先の大戦の軍需ボイラーをそのまま居抜きで使ってな、パルプと化学繊維、それに高地の高級コーヒー農園へ撒く強力な農薬を作ってるんだ」',
      '兄貴は箸を置き、声を少し落とした。カウンターの奥では、無口な給仕が背を向けて皿を洗っている。',
      '「高地の農園だけは『自然豊かなクリーンな環境』を保つために、汚い薬品製造と廃液は全部この西港へ押し付けてる。しかもな、あいつらが必要以上に山の水をジャブジャブ流し続けてるのは、水利権の契約に『常時稼働実績』が要るからさ。水を止めたら、下流に川を返さなきゃならなくなる」',
      '俺は握りしめた拳が震えるのを止められなかった。',
      '「……俺たち、十九年間、寮から一歩も出ずに、その水で蕎麦を打ってきたんです。みんなが旨いと言ってくれる麺が、下流の川を枯らして、西港の海を濁らせた水でできてたなんて……」',
      '「待てよ、シュン」とタケがカレーのスプーンを止めて言った。「俺たちは昼休みに工場の食堂で食うお前さんの蕎麦が、一日で一番の楽しみなんだぜ。あいつらの導水路は腹が立つけどよ、お前さんの打つ麺に罪はねえだろ」',
      'そのとき、食堂の引き戸がガラリと開き、革の伝票挟みを抱えた男が入ってきた。背表紙に『にすた商會』の文字。男は俺の白い作務衣を見てニヤリと笑い、ブリキの煙草ケースから八頭身製粉のバタークッキーを一枚取り出して齧った。',
      '「おや、終身寮の鳥かごから珍しいお客さんだな。……おい、お前さん、さっきから懐にいいものを持ってるじゃないか」',
      '男が指差したのは、俺が風呂敷から覗かせていたギコ木工製作所の六角箸だった。',
      '「……あ、これは。いつかマエストロになったら、この箸で自分の打ったざる蕎麦を食べてみたくて」',
      'すると兄貴が、ふっと口角を上げた。',
      '「おい、オヤジ。厨房の隅、ちょっとだけこいつに貸してやれねえか。……シュン、俺たちに食わせてくれよ。寮の外の空気の中で、お前さんが本気で打った蕎麦をさ」',
      '俺は即座に首を振った。背筋に冷たい汗が走る。',
      '「……無理です。絶対にできません」',
      '「なんだよ、ケチくせえな」とタケが口を尖らせる。俺は震える声を押さえ込み、カウンターの奥で無言のまま皿を拭いている給仕の背中をちらりと見た。',
      '「モナコイニックの製法は門外不出なんです。寮の外で麺を打つどころか、手元を他人に見せただけで最大の禁忌になる。……それに俺はまだ十九年目だ。マエストロに認められるまで、一人で麺を打つことすら許されていない。もしバレれば、十九年の修行が全部水の泡になるだけじゃ済まない」',
      '食堂の空気がすっと重くなった。にすた商會の男が小さく口笛を吹き、「なるほどな、あそこは島で一番固い秘密結社だ。悪かったな、無茶を言った」と兄貴の肩を叩く。',
      'だが、タケがぽつりと丼の縁を見つめて呟いた。',
      '「……そうだよな。悪かったよ、シュン。でもよ、俺たち毎日ボイラーの前で煙を吸って、昼の蕎麦一杯だけで明日も生きてるんだ。その水を汚してるのが俺たちの工場だなんて、なんだかなあ……」',
      'その一言が、胸の奥を鋭く突き刺した。',
      'このまま黙って寮へ戻れば、俺は来月、何事もなく二十年目の職人になれる。だが、鉄臭い水を飲み込みながら働くこの連中の前で、十九年間磨いてきた己の腕を一度も試さず背を向けて、それで本当にマエストロと呼べるのか。',
      '俺は風呂敷の上から六角箸を強く握りしめ、ゆっくりと立ち上がった。',
      '「……一つだけ条件があります」',
      '兄貴が驚いたように目を見開いた。',
      '「厨房の戸を完全に閉めてください。誰も中を覗かないこと。カウンターの奥のあんたもだ」と俺は無口な給仕の方へまっすぐ視線を向けた。「モナコイニックの門外不出の配合も、水回しの手順も、一滴たりとも外へは出しません。この食堂にある安い粉と井戸水だけで、俺自身の責任で一玉だけ打ちます。……もし寮に知られたら、そのときは俺が一人で腹を切る」',
      '兄貴の目が、静かに熱を帯びた。「……分かった。戸の前は俺とにすた商會の旦那で張っとく。誰にも覗かせねえ」',
      '閉じられた狭い厨房の中、俺は初めて、誰の監視もない場所で一人で粉と向き合った。財閥の秘伝は封印する。けれど十九年間、指先と肩に染み込んだ麦と水の対話だけは誰にも奪えない。硬めの井戸水に合わせ、呼吸を殺して延ばし、畳み、包丁を下ろした。',
      'やがて戸を開け、冷水で締めた一玉のざる蕎麦を差し出すと、兄貴が俺の六角箸で静かに摘み上げた。角の立った細い箸先が、つるりとした蕎麦をぴたりと捉える。',
      '一口啜った瞬間、兄貴とタケが同時に目を閉じた。',
      '「……命がけの味がするな、おい」',
      '兄貴が掠れた声で言った。',
      '「いいか、シュン。お前さんの覚悟、確かに受け取った。この島の歪みを一晩でひっくり返すのは無理だ。財閥が倒れりゃ、明日から島じゅうの飯が止まる。……だがな、お前さんが寮に戻ってマエストロになれば、いつか誰かが水門の鍵に手をかける日、お前さんの言葉は重みを持つ。逃げずに、自分の包丁で勝負してみな」',
      '食堂の壁時計が午前三時半を差したとき、にすた商會の男が立ち上がって鍵を鳴らした。',
      '「ほら、早朝便のトラックが出るぞ。寮の裏門の手前まで乗せてってやるよ。四時の拍子木には間に合うさ」',
      '俺は兄貴とタケに深く頭を下げ、トラックの荷台へ飛び乗った。潮風が頬を切る荷台の上で、もう一度、終身寮の重い鉄門へ戻る決意を固めた。'
    ].join('\n\n'),
    nextPreview: '次回予告：第2編・第4話「マエストロの沈黙、終身寮の檻」',
    publishDate: '2027-02-07',
    archiveUrl: '',
    isLatest: false
  },
  {
    id: 'ep09',
    ep: '第2編・第4話',
    title: 'マエストロの沈黙、終身寮の檻',
    company: 'モナコイニック・ヌードルファクトリー',
    asset: 'MONAMESHI.ZARUSOBA',
    excerpt: '午前四時直前、寮へ戻ったシュンを待っていたのは「第七港湾食堂で麺を打った」という戦慄の密告だった。',
    body: [
      '午前四時の拍子木が鳴るほんの数分前、にすた商會のトラックから飛び降りた俺が終身寮の裏門をくぐると、そこにはすでに寮長と二人の兄弟子が待ち構えていた。',
      '「……シュン。無断外出は就業規則の重大違反だ。それだけじゃない――西港の第七港湾食堂の厨房で、勝手に麺を打ったそうだな」',
      '心臓が氷に掴まれたように止まった。ほんの数十分前の出来事が、もう寮へ届いている。脳裏に浮かんだのは、あの食堂のカウンター奥で無言のまま皿を拭いていた給仕の背中だった。街の噂は本当だったのだ。この島に、誰にも見られない場所など存在しない。',
      '「馬鹿野郎、門外不出の禁忌を破ったんだぞ……！」と兄弟子が顔を真っ青にして叫ぶ。「二十年目の審査どころか、除名だ。今すぐ土下座して謝れ！」',
      '「……逃げも隠れもしません」',
      '俺は背筋を伸ばし、寮長を真っ直ぐに見据えた。',
      '「ですが、モナコイニックの秘伝の配合も手順も一切使っていません。誰にも手元は見せていない。……それでも掟を破ったのは事実です。どんな処分でも受けます。ただ、今朝の水の匂いの理由だけは、この目で確かめなければならなかったんです」',
      'その瞬間、製麺場の奥からゆっくりと足音が近づいてきた。',
      '白髪を後ろで束ねた、蕎麦マエストロだった。',
      '寮長が慌てて頭を下げる。マエストロは黙って俺の前に立ち、泥のついた草履と、俺の懐から覗く小さな風呂敷、そしてほんのかすかに蕎麦粉の残る俺の指先を見下ろした。',
      '「……見てきたか。導水路の先の、あの枯れた川床を。それに――門外不出の掟を破るほどの覚悟で、外で一玉打ってきたというわけか」',
      '俺は息を呑んだ。',
      '「マエストロ……ご存じだったんですか？」',
      '「当たり前だ」とマエストロは低く言った。「三十年以上前、俺がこの寮に入る前までは、あの川の下流で毎夏、足首まで浸かって遊んでいたんだからな。それに、お前の指の匂いを嗅げば分かる。うちの粉も水も使っちゃいねえ。だが、十九年目で初めて『自分の包丁』を握った指の匂いがする」',
      '製麺場が水を打ったように静まり返った。寡黙なマエストロが自分の過去を口にしたのを、誰も聞いたことがなかったのだ。',
      '「寮長、こいつの処罰は俺が預かる。除名はさせん。審査は予定通り行え。――ただし、門外不出の掟を破った代償は、審査の場で実力をもって償わせる。シュン、ついて来い」',
      '案内されたのは、製麺場の奥にあるマエストロ専用の小さな控室だった。簡素な畳の隅に、古びた一枚の包み紙が額に入れて飾られている。ロイヤル食品のアイスモナカの包み紙――小さな王冠の紋章が刷られた、モナカウア王の記憶だった。',
      '「……俺の親父はな、下流の川が枯れて畑を失った少数民族だ。食うためにモナコイニックの門を叩き、俺をこの寮へ入れた。ここに入れば二度と外へは出られねえが、飢えることだけはなかった」',
      'マエストロは節くれだった自分の手のひらを見つめた。',
      '「化学工場が水を汚し始めたことも、俺は最初から気づいていた。だがな、この島は財閥の小麦と水で辛うじて立っている。俺がここで包丁を投げ出しても、川は戻らねえし、明日から工場街の強制労働モナーたちが昼に食う安い蕎麦が消えるだけだ」',
      '「……だから、黙ってあの鉄臭い水で打ち続けるんですか？」',
      '俺の言葉に、マエストロは鋭い目で俺を射抜いた。',
      '「馬鹿を言うな。職人が材料のせいにしたら終わりだ。……お前、来月の審査まであとひと月だな。西港の煙と鉄の匂いが染みついた今の水で、どうやって客に『旨い』と言わせるか。それとも、お前なりの別の答えを見つけてくるか。――包丁で証明してみせろ」',
      '控室を出た俺のポケットの中で、昨夜、枯れた川床の老人が別れ際に手渡してくれたモナコインサイダーの空き瓶が、コトリと音を立てた。',
      'それは老人が霊峰の麓から汲んできた、導水路に奪われる前の、一瓶きりの透き通った湧き水だった。一玉の蕎麦を打つには、これで十分に足りる。'
    ].join('\n\n'),
    nextPreview: '次回予告：第2編・第5話（最終話）「一筋の水、それぞれの夜明け」',
    publishDate: '2027-02-14',
    archiveUrl: '',
    isLatest: false
  },
  {
    id: 'ep10',
    ep: '第2編・第5話',
    title: '一筋の水、それぞれの夜明け',
    company: 'モナコイニック・ヌードルファクトリー',
    asset: 'MONAMESHI.ZARUSOBA',
    excerpt: '審査の朝。技術側代表の四人のマエストロと経営側代表の代表取締役の前へ、シュンは二つのざるを差し出す。',
    body: [
      '審査の朝、製麺場の空気は張り詰めていた。',
      '正面の席には、技術側の代表である蕎麦・中華麺・うどん・素麺の四人のマエストロ。そしてその隣に、経営側の代表としてモナコイニック・ヌードルファクトリー代表取締役が静かに座っていた。財閥傘下の一社でありながら、地域の主食と九割九分の評判を背負い続ける男だ。派手さはないが、仕立ての良い背広の袖口に微かに小麦粉の白さが残るほど、現場へ足を運ぶ経営者だった。',
      '俺の前に置かれたのは、二つのざるだった。',
      '「……シュン。なぜ二玉ある？」と代表取締役が静かに尋ねる。責める声ではなく、職人の意図を測る目だった。',
      '「一つ目は、今朝この製麺場の導水路から引いた水で打ちました」',
      '俺は深く頭を下げた。',
      '「西港の化学工場の影響で、わずかに鉄の匂いとぬるさが残る水です。ですが、加水率を二パーセント抑え、低温で寝かせて雑味を閉じ込めました。今この島で毎日働く仲間たちへ届ける、現実の一玉です」',
      '四人のマエストロと代表取締役が順に手繰り、黙って頷く。代表取締役の眉間がわずかに動いた。',
      '「……そして、二つ目がこちらです」',
      '俺は懐から、ギコ木工製作所の六角箸を取り出し、蕎麦マエストロと代表取締役の前へそっと置いた。',
      '「これは、導水路に奪われる前の霊峰の湧き水で打った一玉です。……どうか、この箸でお召し上がりください」',
      '白髪の蕎麦マエストロが、まず六角箸を手に取った。正六角形の木肌が指に馴染み、細い箸先が透き通るような蕎麦を数本だけ掬い上げる。続いて代表取締役も一口啜り――そのまま、二人同時に目を閉じた。',
      '長い沈黙が流れた。製麺場の外で、導水路の轟音が低く響いている。',
      'やがて代表取締役は静かに六角箸を置き、信じられないものを見るように俺を見つめた。',
      '「……驚いたな。お前、誰にも聞いていないはずだろう」',
      '俺が戸惑っていると、蕎麦マエストロが微かに口元を緩めた。',
      '「社長にはな、先月から導水路の水がおかしいと俺から上げていたんだ。社長もすぐに親会社のモナコイニック本社へ鉄管と排水の改修を掛け合ってくれた。……だが、ケミカル部門の増産が最優先だ、客も現場も文句を言っていないのに莫大な予算は出せん、と突っぱねられていたところだったんだよ」',
      '代表取締役は深く息を吐き、俺の差し出した二つのざるを交互に見下ろした。',
      '「財閥の傘下とはいえ、うちは独占に胡坐をかいて麺を打っているわけじゃない。九割九分のシェアは、二十年修行した職人たちの誇りと評判で守ってきたものだ。……親会社を黙らせる決定的な証が欲しかった矢先に、まさか十九年目の見習いが自発的に水の異変に気づき、しかも『今の水で耐え抜いた一玉』と『本来の水の一玉』を並べてみせるとはな」',
      '代表取締役はまっすぐ立ち上がり、四人のマエストロの方へ向き直った。',
      '「マエストロ。……合格で異存はないな？」',
      '「もちろんだ」と蕎麦マエストロが頷く。「門外不出の掟を破った危うさはあるが、秘伝は漏らさず、自分の包丁で答えを持ってきた。シュン、今日からお前も一人前の麺打ち職人だ」',
      '中華麺も、うどんも、素麺のマエストロも、一斉に深く頷いた。',
      '「よし」と代表取締役が力強く背広の襟を正した。「明日、俺は親会社の役員会へ、この二玉の記録と俺たち全員の意見書をそのまま叩きつけてくる。『導水路の鉄管と化学工場の排水を直さぬなら、ヌードルファクトリーは来月から看板の保証を降ろす』とな。――技術側の連名、もらえるか」',
      '「当然だ」と蕎麦マエストロが静かに応えた。「それが経営者の矜持なら、俺たち四人も喜んで判を押そう」',
      '離職も転居も禁じられた終身寮の職人たちと、財閥傘下にありながら誇りを捨てなかった経営者が、初めて一つの刃となって親会社へ向き合った瞬間だった。',
      'その日の夕方。',
      '俺は寮の小さな格子窓から、西港の煙を眺めていた。俺はこれからも、この終身寮で残りの人生を麺打ちに生きる。窓の格子が明日すぐ外れるわけでもない。',
      'けれど、窓の下の通りを走る小麦トラックの荷台には、俺が打ったざる蕎麦が積まれ、その行き先の工場街では、兄貴やタケが笑いながら麺を啜っている。',
      'そしてその夜、枯れた川床の石段では、ロイヤル食品の老職人が、空を見上げながらぽつりと呟いていた。',
      '「……そろそろ思い出すころかねえ。この島にまだ、透き通った川と、海から届いた氷の甘い匂いがあったころの話を」',
      '物語は静かに、百五十年前の群島王国へと遡っていく――。'
    ].join('\n\n'),
    nextPreview: '第2編・完 ―― 次回シリーズ：第3編「氷船と、王の愛した海（モナカウア王＆ロイヤル食品 編）」',
    publishDate: '2027-02-21',
    archiveUrl: '',
    isLatest: false
  },
  {
    id: 'ep11',
    ep: '第3編・第1話',
    title: '王冠の包み紙と、代々の「モナカ王」',
    company: 'ロイヤル食品',
    asset: 'MONAMESHI.MONAKA',
    excerpt: '酷暑の西港に響く手鐘。麦わら帽子の老職人は代々「モナカ王」と呼ばれてきたが、包み紙の王冠から少年が本当の由来を知る。',
    body: [
      '西港の午後二時は、空から降る常夏の日差しと、化学工場のボイラーが吐き出す熱気が混ざり合って、アスファルトが陽炎のように揺らぐ。',
      'そんな酷暑の港湾通りに、ちりん、ちりんと涼やかな手鐘の音が響くと、倉庫の陰で汗を拭っていた荷役モナーたちも、路地裏で遊んでいた子どもたちも、一斉に顔を上げた。',
      '「あっ、モナカ王が来たぞ！」',
      '子どもたちが歓声を上げて駆け寄る先で、白い手押し式の保冷車をゆっくりと押してくるのは、古びた麦わら帽子を深くかぶり、白い髭をたくわえた背の丸い老職人だった。色褪せた作業着の胸には『ロイヤル食品』の小さな刺繍がある。戦後すぐ、いまの子どもたちの親がまだ小さかったころからずっとこの通りでアイスモナカを売り歩いてきたため、いつしか子どもたちのあいだで「モナカ王」というあだ名がつき、代々そのまま呼び継がれてきたのだ。年はもう六十五になる。',
      '保冷箱の蓋を開けると、ひやりとした白い冷気が立ち上り、通りのむせ返るような煤煙の匂いを一瞬だけ押し返した。',
      '「モナカ王、アイスモナカ二つ！ 今日はこれで足りる？」',
      '先頭の男の子が、小さな手のひらに握りしめていた小銭と、色とりどりのガラス玉――モナコインサイダー社がビー玉の端材で作るおはじきを数枚、誇らしげに差し出した。',
      'ふつうの商店なら、子ども同士で回っているおはじきなどただのガラス玉として断られる。だが、この移動販売車だけは違った。ロイヤル食品は、戦後の創業以来、モナコインサイダー社から毎日大量の製氷を仕入れている。端材ガラスのおはじきを一定数まとめてサイダー社へ戻せば、再溶融のガラス資源や子ども向け販促の回収枠として、氷代の端数と相殺してくれる約束を、サイダー社の社長と交わしていたのだ。気泡がモナーの顔に見える希少玉なら、なおさら高値で引き取ってくれる。',
      '「おう、きれいな玉を集めたな。小銭とおはじき三枚でちょうどだ。はいよ、落とすなよ」',
      '老職人が渡したアイスモナカは、薄く香ばしい焼き皮のあいだに、真っ白で冷たい甘さがぎっしり詰まっている。男の子が勢いよく紙を破りかけたとき、ふと包み紙の隅に刷られた小さな紋章を見つけて首を傾げた。',
      '「ねえモナカ王、この端っこの王冠マーク……じいちゃんのマークなの？」',
      'てっきり、アイスモナカを売っているから「モナカ王」なのだと思い込んでいた少年の素朴な問いに、老職人の手が優しく止まった。包み紙の隅に青いインクで刷られた、波と星を抱いた小さな王冠の紋章。今の子どもたちのほとんどは、それが何を意味するのか知らない。',
      '傍らでモナカを齧っていた年配の荷役モナーが、目を細めて笑った。',
      '「ちがうんだよ、坊主。本当は逆さ。昔、この島々を守った本物の王様がいてな……『モナカ王』と呼ばれた、モナカウア王っていう王様の印なんだよ」',
      '「えっ……！ じゃあ『モナカ王』って、じいちゃんのあだ名じゃなくて、本当にこの島にいた王様のことだったの！？」',
      '男の子が目を丸くして包み紙の王冠をまじまじと見つめ、それから麦わら帽子の下の老職人の顔を見上げた。',
      '「へえ、すごいな！ うちの島にも昔は本物の王様がいたんだ！」',
      'そう叫ぶと、男の子は大切そうに包み紙をポケットへしまい、アイスモナカを頬張りながら仲間たちと駆けていった。',
      '老職人は少し照れくさそうに麦わら帽子のつばを押し上げ、ポケットの奥で冷えた古びた木彫りの印章――もう角が丸くなるほど握りしめてきた高祖父の形見――をそっと撫でた。',
      '先の大戦からおよそ三十年。さらにその百二十年ほど前、いまから数えればおよそ百五十年前のことだ。移民の子孫が増え、工場の煙突が森のように立ち並んだこの島で、かつての群島王国の記憶は、もう包み紙の隅の小さな紋章と、わずかな古老の歌の中にしか残っていない。',
      '「……お前さんたちが大きくなっても、この甘さだけは覚えていてくれよ」',
      '老職人は保冷車の蓋を閉め、西港の煙の向こうに霞む霊峰の頂きを見上げた。',
      'かつて、あの山の雪解け水は、コンクリートの導水路に奪われることもなく、透き通った大河となって海へ注いでいた。',
      'いまから百五十年ほど昔――すでに病と異国の影が島を蝕み始めていた黄昏の時代に、それでも島の誇りを呼び戻そうと笑い続けた、ある陽気な王の記憶が、潮風の向こうから静かに蘇ってくる。'
    ].join('\n\n'),
    nextPreview: '次回予告：第3編・第2話「黄昏の王国と、白帆の氷船」',
    publishDate: '2027-02-28',
    archiveUrl: '',
    isLatest: false
  },
  {
    id: 'ep12',
    ep: '第3編・第2話',
    title: '黄昏の王国と、白帆の氷船',
    company: 'モナカウア王（群島王国）',
    asset: 'MONAMESHI.MONAKA',
    excerpt: 'およそ百五十年前。初代大王の時代から続く外来疫病と文化的侵攻のさなか、即位した陽気なモナカウア王は禁じられた焼き皮と北の天然氷を掛け合わせる。',
    body: [
      '――およそ百五十年前。まだこの常夏群島に鉄の煙突も、巨大なコンクリートの導水路もなかったころ。',
      'けれど、その王国は決して無傷の楽園ではなかった。',
      'さらに数世代前、群島を一つにまとめた初代大王の時代から、大海を旅する異国の白帆船が次々と港へ寄港するようになっていた。外の世界との交易は島に鉄器や織物をもたらしたが、同時に、免疫を持たぬ島の民へ見知らぬ外来疫病を運び込んだ。麻疹や熱病が幾度も村々を襲い、初代大王のころには数十万を数えたという民の数は、すでに往時の何分の一かにまで減っていたのだ。',
      'さらに異国から渡ってきた宣教師と商人たちは、島の古い言葉や古謡、踊りを「野蛮な迷信」と呼んで学校や広場から禁じた。そして何より恐ろしかったのは、大砲よりも静かな「法律」という刃だった。もともと島の民にとって、土地も川の水も誰か一人の持ち物ではなく、山から海まで皆で分かち合う共有の恵みだった。そこへ異国の商人たちが「土地所有権」と「登記」という見知らぬ制度を持ち込んだ結果、手続きを知らぬ民の土地は、形式的にはまったく合法的なまま、わずかな金や未納の税のかたにあっという間によそ者の名義へ書き換えられてしまったのだ。',
      '土地を失って貧困層へ押し込められた民は、生きるための借金を返せぬまま何代にもわたって農園へ縛り付けられ、さらに激減した人手を補うため東の海の向こうから渡航費の前借りで集められた労働者たちとともに、のちの「強制労働モナー」という階級の原型となっていった。',
      '――そんな、静かな文化的侵攻と亡国の気配がじわじわと島を覆っていた時代に即位したのが、陽気な王――モナカウア王だった。',
      '「おい、焼き皮の火加減を落とすなよ！ 王様が港から北の『氷船』の船長を連れて戻られるぞ！」',
      '王宮の台所で、まだ若かった老職人の高祖父が、土釜の熱気に顔を赤らめながら叫んだ。島に古くから伝わる薄く香ばしい焼き皮も、宣教師たちから「古い儀礼の名残」と疎まれ、町からは姿を消しつつあった。だがモナカウア王は即位するとすぐ、禁じられていた古謡や踊りを堂々と王宮へ呼び戻し、土釜の火を再び焚き上げたのだ。',
      'その日、港の入り江には遠い北の海からやって来た大型の帆船が錨を下ろしていた。船倉いっぱいに、おがくずと藁で幾重にも包んだ巨大な天然氷の塊を積んだ「氷船」だった。',
      '「ようこそ、果ての海から！」',
      '海辺の広場で開かれた歓迎の宴で、陽に焼けた笑顔と大きな体躯を持つモナカウア王は、異国の船長や居並ぶ外国商人の前で、高らかに盃を掲げた。',
      '王は、外の世界を恐れて扉を閉ざす道を選ばなかった。むしろ海を渡って世界を学び、最新の知識や技術を取り入れながら、対等な独立王国として列強と渡り合おうとしていたのだ。',
      '「料理番。霊峰の頂きから運んだ雪と、船長が分けてくれた北の氷を細かく削り、島の甘い果実の蜜と混ぜてみろ。――そいつを、禁じられかけていた俺たちの熱い焼き皮で挟んでみるんだ」',
      '高祖父は息を呑み、すぐさま土釜から焼き立ての皮を取り出した。冷たい雪氷と蜜を素早く挟み、王と異国の船長の前へ差し出す。',
      'パリリ、と軽やかな音が響いた。香ばしい皮の温もりの奥から、常夏の夜風を吹き飛ばすような清冽な冷たさと、果実の蜜の優しい甘さが舌の上で溶け合う。',
      '「……素晴らしい！ こんな菓子は世界のどこの港にもない！」',
      '異国の船長が感嘆の声を上げ、広場を囲んだ島の民から久方ぶりの大歓声が沸き起こった。モナカウア王は満面の笑みで、久々に解禁された古謡の太鼓を自ら叩きながら叫んだ。',
      '「聴け、島の民よ！ 俺たちの焼き皮と歌を捨てろと説く奴らがいる。だがな、島の魂と異国の知恵が出会えば、こんなにも旨いものが作れるんだ！ 俺たちは誰の言いなりにもならん、大海に開かれた誇り高き王国の民だ！」',
      'やがてその菓子は王の名にちなんで「アイスモナカ」と呼ばれ、文化復興の象徴として島じゅうに広まった。',
      'けれど、宴の輪の外側――暗がりの石塀の陰では、サトウキビ農園を広げる異国の資本家たちが、王の民衆人気と「山の川の水を農園へ引かせるな」という王命に、冷たく唇を噛んでいたのだった。'
    ].join('\n\n'),
    nextPreview: '次回予告：第3編・第3話「銃剣の規約と、消えゆく王冠」',
    publishDate: '2027-03-07',
    archiveUrl: '',
    isLatest: false
  },
  {
    id: 'ep13',
    ep: '第3編・第3話',
    title: '銃剣の規約と、消えゆく王冠',
    company: 'モナカウア王（群島王国）',
    asset: 'MONAMESHI.MONAKA',
    excerpt: '導水路と利権を狙う武装した異国農園主たちが王宮を包囲。不平等な規約で王権を奪われた王は、最期の夜に木彫りの王冠を託す。',
    body: [
      'モナカウア王が呼び戻した古謡の歌声と、アイスモナカの甘い香りは、異国の農園主たちにとっては「支配を脅かす危険な火種」そのものだった。',
      '初代大王の時代から続く外来疫病の波はなおも止まらず、島の民の人口が減り続ける一方で、異国から来たサトウキビ資本家や宣教師の子孫たちは、港の貿易と銀行と土地の大部分をすでに握っていた。',
      'そして、氷船の宴から数年後の夏――ついに牙が剥かれた。',
      '広大なサトウキビ畑へ山の清流を引く「導水路」の利権と、貿易の主導権をめぐり、武装した異国系農園主の義勇団が王宮を取り囲んだのだ。沖合の入り江には、黒い煙を吐く異国の軍艦が砲口を向けて停泊していた。',
      '彼らは自分たちなりの「文明と正義の旗印」を掲げ、銃剣を突きつけて、王から実権と島の民の参政権を奪う不平等な規約へ署名を迫った。',
      '血を流せば、わずかに生き残った民が軍艦の砲撃で皆殺しにされる。モナカウア王は震える拳を握りしめたまま、民の命を守るため、無念の署名を呑むしかなかった。',
      'その日を境に、王国は名前だけの抜け殻へと変わっていった。再び学校では島の言葉が禁じられ、王宮の土釜も予算を絶たれて火が落ちた。山の麓では、異国の測量技師たちが、透き通った大河をサトウキビ農園へ丸ごと奪い取る導水路の杭を打ち込み始めていた。',
      '――それから間もなく。',
      '失意と過労のなかで病に倒れたモナカウア王は、最期の夜、枕元へ忍び込んだ高祖父へかすれた声で微笑みかけた。高祖父が懐から差し出したのは、隠しておいた小さな鉄板で焼いた、氷も蜜もない一枚の素朴な焼き皮だった。',
      '「……すまぬな、料理番。初代大王のころから続いてきた病と侵攻の波を、俺の代で食い止めることができなかった」',
      '王は小さな皮を一口だけ噛みしめ、震える指で、首にかけていた木彫りの小さな王冠の印章を外して高祖父の手のひらへ強く握らせた。',
      '「聞いてくれ。俺が死ねば、遠からずあの連中は最後の王冠すら奪い、この王国を地図から消すだろう。俺の名も、いずれ新しく渡ってくる移民の子孫たちの記憶から忘れ去られる。……だがな、悔やむな。国が奪われても、川の水と古謡、そして誰かを想って焼く甘い記憶が民の舌に残る限り、この島の魂までは殺せない」',
      '王の瞳に、かつて氷船を見上げて太鼓を叩いたときと同じ、陽気で強い海の光が宿った。',
      '「いつか、違う土地から来た者同士が、奪い合う敵じゃなく隣人として笑い合える日が来たら……もう一度、あの冷たい菓子を焼いてやってくれ。王宮のものじゃなく、島の誰もが頬張れるおやつとしてな」',
      'その夜明け前、モナカウア王は静かに息を引き取った。',
      '王の危惧どおり、王の死後まもなく、残された王政は異国の軍艦と武装農園主たちのクーデターによって完全に転覆し、群島王国は滅亡した。およそ百五十年前のことである。',
      '高祖父は木彫りの印章を土の奥へ埋め、やがて子へ、孫へ、そして曾孫へと、禁じられた古謡の一節と焼き皮の火加減だけを、小さな声で語り継いでいった。'
    ].join('\n\n'),
    nextPreview: '次回予告：第3編・第4話「焼け跡の製氷所と、モナカの復活」',
    publishDate: '2027-03-14',
    archiveUrl: '',
    isLatest: false
  },
  {
    id: 'ep14',
    ep: '第3編・第4話',
    title: '焼け跡の製氷所と、モナカの復活',
    company: 'ロイヤル食品 × モナコインサイダー社',
    asset: 'MONAMESHI.MONAKA',
    excerpt: '戦後八年目の焼け跡。川を失い、終身寮へ去った弟分を見送った若き職人は、老舗製氷所の若旦那とともに王の菓子を復活させる。',
    body: [
      '王国の滅亡から一世紀以上の歳月が流れ、島は異国資本――やがて巨大なモナコイニック財閥へと姿を変えた企業群のサトウキビ農園と、コンクリートの導水路に覆われた。そして十数年に及ぶ「先の大戦」は、大戦末期の海上封鎖と港湾の大火によって、群島の街と港を荒廃させて終わった。',
      '戦後八年目の夏。まだ港のあちこちに焼け跡が残るころ、当時四十を過ぎたばかりの若き日の老職人は、乾ききった下流の川床に立ち尽くしていた。',
      '少年のころまでは、導水路の隙間を抜けてまだ細々と流れていた下流の川も、大戦末期の軍需工場増産と戦後の水門完全閉鎖によって、ついに一滴も流れなくなった。先祖代々の畑はことごとく枯れ、集落の者たちは生きるために街へ散った。',
      '「……兄貴、俺、明日からモナコイニックの終身寮に入るよ」',
      '数年前、まだ十七だった集落の弟分が、荷物を背負って頭を下げた日の背中を、老職人は今でも忘れられない。一度入れば二度と外へ出られない製麺所の終身寮。それでも、飢えた家族に金を送るため、弟分は自分の自由と引き換えに麺打ちの道を選んだのだ。',
      '「このままじゃ、畑も、古謡も、モナカウア王の記憶も、全部煙に消えちまう……」',
      '老職人が懐から高祖父の木彫りの王冠を取り出し、途方に暮れていたときだった。焼け残った港の倉庫の隅から、ガタン、ゴトンと古い機械の唸る音が聞こえてきた。',
      '覗き込むと、汗だくの若い男が、巨大な角氷を鋸で挽いている。のちに瓶サイダーとおはじきで島じゅうの人気者となる老舗製氷所（モナコインサイダー株式会社の母体）の若旦那だった。',
      '「おや、あんた、その手に持ってるの……昔のモナカの焼き型かい？」',
      '若旦那が目を輝かせた。老職人が高祖父から伝わる「氷船と陽気な王様の菓子」の話を語ると、若旦那はパンと膝を叩いた。',
      '「そいつは最高だ！ 昔の王様と異国の船乗りしか食えなかった涼味を、うちの製氷機の氷とあんたの焼き皮で復活させようぜ！ 自由モナーも、強制労働モナーも、工場街のガキんちょも、小銭一枚で頬張れる常夏のおやつにするんだ！」',
      'その日から、二人の試行錯誤が始まった。戦後の物資難のなか、島のサトウキビから採れる精製白糖はほとんどが外貨稼ぎの輸出へ回され、地元に残るのは粗い黒糖くらいだった。ましてや新鮮な乳や良質な粉などめったに手に入らない。それでもかつて下流の集落で暮らしていた昔なじみの仲間たちと知恵を出し合い、黒糖のほのかな香りを活かしながら、湿気の多い常夏でも香ばしさが損なわれない薄皮を焼き上げ、製氷所の冷たい氷で練り上げたアイスを挟んだ。のちにサイダー社が端材ガラスでおはじきを作り始めたとき、「工場街の子どもがおはじきを持ってきたら受け取ってやってくれ、氷代の端数で相殺するさ」と笑いながら約束してくれたのも、この若旦那だった。',
      '包み紙の隅には、あの木彫りの印章から写し取った小さな王冠の紋章をそっと刷り込んだ。',
      'こうして誕生したのが、ロイヤル食品のアイスモナカだった。',
      '初めて完璧に仕上がった一個を紙に包んだ日、老職人は港の角で一人の配達員を呼び止めた。革の伝票挟みを抱えた、老舗・にすた商會の男だ。この島にも形ばかりの公営郵便局はあるが、常に人手と予算が足りず、工場街や離島への配達は平気で何日も遅れる。ましてや溶けるアイスモナカなど、公営の便に預ければ届く前にただの水になってしまう。だからこそ島の住民は、いざというときの大切な荷だけは、モナコイン決済で「どんな地域へも即日お届け」を貫くにすた商會を頼っていた。',
      '老職人は稼いだばかりのわずかなモナコインを差し出し、小さく頭を下げた。',
      '「すまないが、これをモナコイニック・ヌードルファクトリーの終身寮へ届けてくれないか。昔、下流の川で一緒に足首まで浸かって遊んだ、俺の弟分がそこにいるんだ。面会はできねえが……包み紙だけでも見てくれたら、きっとわかってくれる」',
      'にすた商會の配達員はにやりと笑い、「お安い御用だ。溶ける前に即日お届けするぜ」と請け負った。',
      'その一枚の包み紙が、やがて終身寮の奥――白髪の「蕎麦マエストロ」となった弟分の控室の畳の隅で、何十年も大切に額装され続けることになるとは、当時の老職人もまだ知らなかった。'
    ].join('\n\n'),
    nextPreview: '次回予告：第3編・第5話（最終話）「古謡のレコードと、一筋の銀色」',
    publishDate: '2027-03-21',
    archiveUrl: '',
    isLatest: false
  },
  {
    id: 'ep15',
    ep: '第3編・第5話',
    title: '古謡のレコードと、一筋の銀色',
    company: 'ロイヤル食品',
    asset: 'MONAMESHI.MONAKA',
    excerpt: '古い群島語の古謡レコードを公立図書館へ寄贈した夕方。枯れた川床の石段で、何十年も閉ざされていた放水門が静かに軋む。',
    body: [
      'そして、現在――先の大戦からおよそ三十年目の夕方。',
      '「モナカ王」こと老職人はその日、いつもの白い移動販売車を公立図書館の石段の下に停め、一枚の黒い円盤を寄贈してきた帰り道だった。',
      'ロイヤル食品が数年かけて古い島の言葉を覚えている古老たちから聞き取り、ようやく吹き込みを終えた古い群島語の古謡レコードを、今日、正式に図書館へ納めてきたのだ。初代大王の時代から禁じられかけ、モナカウア王が一度は必死に蘇らせ、亡国後にまた闇へ追いやられた古謡。モナカウア王を讃える一節は、もう意味を正確に理解できる住民すら数えるほどしかいない。それでも、アイスモナカの甘さとともに、この島の言葉だけは未来へ残しておきたかった。',
      '帰り道、老職人はいつものように、導水路の脇の枯れた川床の石段へ腰を下ろした。',
      '数週間前、この石段で出会った終身寮の若い見習い職人――シュンという名だったか――に渡した、モナコインサイダーの空き瓶の湧き水は、果たして役に立っただろうか。',
      'この島は歪だ。モナコイニック財閥の資金と小麦と導水路がなければ、ちっぽけな常夏群島はとっくに大陸の軍事独裁国家に飲み込まれていた。だから議会も水門を開けられないし、老職人自身も、ただ財閥を憎むだけでは済まないことを知っている。',
      'けれど――と老職人は思う。',
      '生き延びるために頭を下げても、舌の記憶と、誰かを想う誇りまで売り渡す必要はない。',
      'そのときだった。',
      '――ゴゴゴゴ、と腹の底に響くような、錆びついた鉄の軋む音が谷筋に響き渡った。',
      '老職人が驚いて顔を上げると、何十年も固く閉ざされていた巨大な放水門の鉄扉が、ほんの数寸だけ、ゆっくりと持ち上がっていたのだ。',
      '「……まさか、水門が……？」',
      '製麺場の奥で、あの弟分――白髪の蕎麦マエストロと、見習いのシュン、そして誇りを捨てなかったヌードルファクトリーの社長が親会社へ突きつけた意見書が、ついに導水路の鉄管洗浄と試験的な放流を引き出したことを、老職人はまだ知らない。',
      'だが、目の前の光景がすべてを語っていた。',
      '白くひび割れた川床の溝を伝って、ほんの一筋の、透き通った銀色の水が、まるで百五十年前の記憶をなぞるように、さらさらと海へ向かって走り出したのだ。',
      '川はまだ戻らない。数時間もすれば、また水門は閉じられるかもしれない。',
      'それでも、乾ききった土が水を吸い、涼やかなせせらぎの音が西港の煙の下に響いた瞬間、老職人の目尻から熱いものが一筋こぼれ落ちた。',
      '「……見たか、モナカウア王。見たか、お前……」',
      '老職人は保冷箱から自分の分のアイスモナカを一つ取り出し、パキリと綺麗に二つに割った。',
      '片方を霊峰の頂きと夕空へ向けて掲げ、もう片方を、遠くに見える終身寮の小さな格子窓の方角へそっと差し出す。口に運んだ焼き皮は変わらず香ばしく、冷たい甘さが喉の奥へ優しく染みていった。',
      '港の方角で、夕方の汽笛が長く鳴った。',
      '石段を立ち上がって工場街へ戻る途中、通りの向こうの赤い看板――Mona\'s Burger の店先から、甘辛い醤油と香ばしい肉汁の匂いが、夕風に乗って流れてきた。店の軒先では、日系強制労働モナーの若者たちが笑いながらテリヤキバーガーを頬張っている。',
      '「……そうだ。次は、強制収容所と戦場を越えて、この島に自分たちの味を根付かせたあいつらの話を思い出す番かね」',
      '老職人は古びた麦わら帽子をかぶり直し、手押し車の取っ手を握ると、ちりん、と一度だけ涼やかな鐘を鳴らして、夕暮れの街へと歩き出した。'
    ].join('\n\n'),
    nextPreview: '第3編・完 ―― 次回シリーズ：第4編「収容所の空と、テリヤキの鍋（Mona\'s Burger 編）」',
    publishDate: '2027-03-28',
    archiveUrl: '',
    isLatest: false
  },
  {
    id: 'ep16',
    ep: '第4編・第1話',
    title: '赤い看板の少女と、古びた大鍋',
    company: "Mona's Burger",
    asset: 'MONAMESHI.BURGER',
    excerpt: '赤い看板の笑顔の少女は、いま二十七歳になったハナ自身だ。創業記念日を前に、父ケンジが初代大鍋と古い集合写真の記憶を語り始める。',
    body: [
      '港湾通りから一本入った角に、煤煙の街ではひときわ目を引く赤い看板が掲げられている。',
      '『Mona\'s Burger ― 第1号店』',
      '看板の中で、大きなハンバーガーを両手で抱えてにっこりと笑う小さな少女の絵。港の誰もが知るその看板のモデルが、いま鉄板の前でパティをひっくり返している二十七歳の私――ハナだということは、常連のあいだではちょっとした笑い話になっている。',
      '「ハナちゃん、看板のころよりだいぶ迫力が出たな！」',
      'カウンター越しに軽口を叩いたのは、夜勤明けの工場モナーだった。香ばしく焼けたビーフパティに、大鍋から掬った艶やかな甘辛いタレをじゅわっと絡め、八頭身製粉の小麦粉で焼いたふっくらしたバンズに挟む。途端に、醤油と生姜と肉汁の匂いが店いっぱいに広がり、並んでいた学生や労働者たちの喉がごくりと鳴った。',
      '「はい、テリヤキバーガーお待たせ！ 看板のときはまだ六つだったんだから、同じ顔してたら怖いでしょ」',
      '軽口を返しながらも、私の視線はふと、厨房の奥に鎮座する黒光りした初代の大鍋へと向いた。',
      '戦後すぐ、父のケンジたちが店を開いた日から、ずっとタレを継ぎ足し続けてきた鉄鍋だ。底のほうはもう何度も打ち直され、取っ手も歪んでいる。先週ついに、新しいステンレス鍋へ引き継ぐ話がまとまり、来月にはこの初代大鍋を店内の展示台へ移すことになった。ギコ木工製作所の職人に頼んで、釘を一本も使わない頑丈な組木の台座をこしらえてもらっているところだ。',
      '閉店後、シャッターを下ろした暗い店内で、私は帳簿をつけながら父へ声をかけた。',
      '「ねえ父さん。来月の創業記念日、初代大鍋の展示スペースだけどさ……奥の壁にある、あの古い集合写真の額縁も一緒に表へ出しちゃうの？」',
      'カウンターの隅で、油の染みた前掛けを畳んでいた父の手がぴたりと止まった。今年で五十二になる父の額には、戦場の破片が掠めたという薄い傷跡が今も残っている。',
      '「……ああ。あの鍋とあの写真は、切り離せないものだからな」',
      '「でも、お客さんは楽しい気持ちでバーガーを食べに来るんだよ？ 収容所とか戦場とか、暗い昔話をわざわざ見せなくても、味だけで十分人気があるのに」',
      '思わず口を突いて出た言葉に、父は怒るでもなく、ただ静かに奥の壁を見つめた。',
      'そこには、ギコ木工製作所の古い額縁に入れられた一枚のセピア色の写真が飾られている。鉄条網の柵を背に、ぶかぶかの軍服を着て肩を組む、まだ二十歳そこそこの若い日系モナーたち。その半数近くは、もうこの島へ帰ってこなかった。',
      '「ハナ。お前が生まれたのは、戦争が終わって三年目のことだ。……この店のテリヤキがどうして甘い醤油の味なのか、お前にはまだちゃんと話していなかったな」',
      '店の外を、西港の工場から帰るトラックのヘッドライトがゆっくりと横切った。父は初代の大鍋の縁をそっと指で撫で、二十数年前の、鉄条網と煙の向こうの記憶を静かに語り始めた。'
    ].join('\n\n'),
    nextPreview: '次回予告：第4編・第2話「鉄条網の向こうの、二つの祖国」',
    publishDate: '2027-04-04',
    archiveUrl: '',
    isLatest: false
  },
  {
    id: 'ep17',
    ep: '第4編・第2話',
    title: '鉄条網の向こうの、二つの祖国',
    company: "Mona's Burger",
    asset: 'MONAMESHI.BURGER',
    excerpt: '日の昇る東の群島から渡ってきた一世の子として生まれた父。戦時強制収容所から志願兵として霧深い西の旧大陸の戦線へ向かった記憶。',
    body: [
      '「……俺たちの親父やお袋はな、日の昇る東の群島――日出島から、サトウキビ農園の渡航費を前借りして海を渡ってきた契約労働者だった」',
      '父の声は、いつも鉄板の前で響く威勢のいい声とはまるで違って、低く穏やかだった。',
      '日出島にルーツを持つことから、島の役場や新聞ではひと括りに「日系」と呼ばれた。父――ケンジがこの常夏群島で生まれたのは、先の大戦が終わる二十二年前。親世代はモナコイニックの前身企業の農園で、どれだけ働いても売店のツケと利子が膨らみ続ける借金を背負わされ、「強制労働モナー」という階級に縛り付けられていた。',
      'それでも、この島で生まれ、島の公教育を受け、島の言葉で育った二世の父にとって、ここが紛れもない「母国」だった。',
      '「ところがな、先の大戦が泥沼になったころ、よりによって父母の祖国と、俺たちが生まれ育ったこの母国が、敵味方に分かれて戦うことになったんだ」',
      'ある朝突然、農園の社宅へ銃を持った兵隊たちがやって来た。平時の労働寮とはまったく別の、島の内陸に急造された戦時強制収容所。そこへ日系の家族が、老人も赤ん坊もひとまとめに押し込められたのだ。',
      '「理由はたった一つ。『敵国人の血を引いているから、裏切るかもしれない』――それだけさ。家も、わずかな貯金も、農園で育てていた菜園も全部取り上げられてな。鉄条網の内側で、お袋は毎日泣きながら、配給の薄いスープを啜っていた」',
      '私は思わず帳簿を閉じた。学校の歴史の授業では「戦時中のやむを得ない隔離措置」と三行で済まされていた出来事が、父の指の震えとともに生々しく迫ってくる。',
      '「俺たちは悔しくてな。農園じゃ借金まみれの強制労働モナー扱い、戦争になれば敵国のスパイ扱いだ。このまま鉄条網の中で腐って終わったら、俺たちにも、これから生まれる子どもにも、この島に居場所なんて一生できねえと思った」',
      '収容所のバラックで、当時十九だった父と幼馴染の仲間たちは、一晩じゅう語り合ったという。そして翌朝、軍の募集官の前へ進み出て、自ら志願兵の列に並んだ。',
      '「お袋は『どうして自分を閉じ込めた国のために命を捨てるんだ』って、俺の腕を掴んで離さなかったよ。……でもな、ハナ。俺たちは誰かに言われて行ったんじゃない。この島を、お前たちが胸を張って歩ける母国にするために、行くしかなかったんだ」',
      '父母の祖国とは反対側にある、霧深い西の旧大陸の戦線へ送られた日系志願兵の部隊は、いつも一番危険な最前線へ回された。砲弾が雨のように降る深い森の中で、敵に包囲された友軍の大隊を救い出すため、父たちは泥を這い、何人もの戦友を失いながら突破口を切り開いた。',
      'その壮絶な働きが新聞で報じられたとき、ようやく母国の人々も、日系モナーたちの忠誠と誇りを認めざるを得なくなったのだ。',
      '「……だがな。一番忘れられないのは、戦場で生き残った夜、真っ暗な塹壕の中で仲間と交わした約束なんだ」',
      '父は少しだけ目を細め、黒光りする初代の大鍋を見やった。'
    ].join('\n\n'),
    nextPreview: '次回予告：第4編・第3話「頼母子講と、焼け跡の醤油」',
    publishDate: '2027-04-11',
    archiveUrl: '',
    isLatest: false
  },
  {
    id: 'ep18',
    ep: '第4編・第3話',
    title: '頼母子講と、焼け跡の醤油',
    company: "Mona's Burger",
    asset: 'MONAMESHI.BURGER',
    excerpt: '戦時功労で債務の鎖を断ち切った復員兵たち。銀行に門前払いされながらも、仲間たちの頼母子講と醤油のタレが第1号店を生み出した。',
    body: [
      '「……終戦の日、港の焼け跡に立っていたのは、生き残った俺たち数人だけだった」',
      '戦場での功績により、帰還した日系志願兵たちは、戦時功労の特例として親世代から引き継いでいた農園の債務契約の免除と、わずかな復員手当を勝ち取った。借金の鎖をようやく断ち切り、初めて「自分の足で歩ける自由」を手にしたのだ。',
      'けれど、現実は甘くなかった。',
      '「『よし、俺たちの手で店を出そう』って決めたのはいいがな、自由モナーの銀行へ金を借りに行っても、どこも門前払いさ。モナコイニック系の小麦問屋も、うちみたいな名もなき復員兵には高値しかつけねえ」',
      '港の焼け跡で途方に暮れ、泥水みたいな安酒を啜っていた夜、隣で一緒に肩を落としていた友人の一人が、のちに工場街の路地裏で Mona Beer Brewing を開くことになる、あの恰幅のいい店主だったという。',
      '「あいつと約束したんだよ。『あんたは、身分も出自も関係なく誰でも飲めるビールを造れ。俺は、どんなに苦しい日でも腹の底から元気が湧く飯を焼く』ってな」',
      '銀行が貸してくれないなら、自分たちで助け合うしかない。',
      'そこで立ち上がったのが、収容所から戻った日系や、同じ東の海向こうにルーツを持つ労働者たちだった。わずかな復員手当や日雇いの賃金から、毎月少しずつ金を出し合って順番に元手を融通し合う、親世代から伝わる互助の仕組み――頼母子講（たのもしこう）だ。',
      '「お袋たちがな、大事に隠していた小銭まで全部テーブルへ並べてくれたんだ。『お前たちが鉄条網の向こうで守ってきた誇りだ、これで一番うまい店を作りなさい』ってな」',
      'そうして手に入れた小さな角地のバラック小屋。そこで父たちが考えた看板メニューが、テリヤキバーガーだった。',
      '「戦場へ行く前、俺たちはいつも引き裂かれていた。父母の祖国の味を誇れば『よそ者』と睨まれ、母国の流儀に合わせようとすれば『親を忘れたのか』と苦しんだ。……だから、両方まとめて一つのパンに挟んでやろうと思ったんだ」',
      '父母の祖国から受け継いだ醤油と黒糖と生姜を、大きな鉄鍋でじっくり煮詰めた甘辛いタレ。そこへ、生まれ育った母国の名物である香ばしいビーフパティをくぐらせ、八頭身製粉の焼き立てバンズで挟む。',
      '「初めてあの初代の大鍋でタレが煮立った日、店の外まで甘辛い匂いが流れてな。匂いに釣られて入ってきた自由モナーの荷役夫と、油まみれの強制労働モナーが、同じカウンターで『うめえ！』って笑いながら頬張ったんだよ。あの瞬間、俺は初めて思ったんだ。――ああ、俺たちの戦争は、今日ようやく終わったんだなって」',
      '私の目尻から、気づかないうちに熱い涙がこぼれ落ちていた。'
    ].join('\n\n'),
    nextPreview: '次回予告：第4編・第4話「大手の買収話と、看板の笑顔」',
    publishDate: '2027-04-18',
    archiveUrl: '',
    isLatest: false
  },
  {
    id: 'ep19',
    ep: '第4編・第4話',
    title: '大手の買収話と、看板の笑顔',
    company: "Mona's Burger",
    asset: 'MONAMESHI.BURGER',
    excerpt: 'モナコイニック系開発会社が破格の買収案を提示。「古い写真や古鍋は撤去する」という言葉に、ハナが一歩前へ踏み出す。',
    body: [
      '父の話を聞いた数日後の午後、一人の男がパリッとした背広姿で第1号店の扉を開けた。',
      '名刺には、モナコイニック・グループの関連開発会社の社名。男は店内の古いカウンターと、壁のセピア色の額縁をちらりと一瞥すると、滑らかな口調で言った。',
      '「社長、いや、オーナー。実はこの港湾通りの再開発計画が決まりましてね。おたくの『Mona\'s Burger』のブランドとレシピ、破格の条件でうちのグループへ引き取らせていただけませんか」',
      '私は思わず布巾を握りしめた。モナコイニックは昨年も環境基準を楯に路地裏の小さな焙煎所を次々と買い取っている。今度は私たちの店の番か。',
      '「うちの小麦と肉と資金網を使えば、島じゅうに五十店舗は広げられますよ。もちろん、今の古臭い内装や、奥の……その、少し暗い戦時中の写真や古鍋は撤去して、明るく近代的なチェーン店に刷新します。オーナーも、もう毎日油にまみれて鉄板の前に立つ必要はありません」',
      '言いながら、男は契約書の束をカウンターへ滑らせた。数字は、私たちが十年働いても見られないような金額だった。',
      '父は契約書を一目も見ず、静かに顔を上げた。',
      '「……お断りします」',
      '「ほう。ですがね、オーナー。この島はうちの財閥の小麦と物流で持っているんですよ？ 来月から個人店向けの卸値が見直されるかもしれません。娘さんの代まで、小さなバラックで苦労させるつもりですか」',
      '男の目が冷たく細まった。その瞬間、父が口を開くよりも先に、私の足が一歩前に出ていた。',
      '「――お引き取りください」',
      '自分の声が、思った以上にまっすぐ響いたのに私自身が驚いた。',
      '「たしかに、この島が大きな会社に支えられているのは知っています。でも、うちのテリヤキバーガーは、ただのパンと肉じゃないんです。借金も、鉄条網も、戦場も越えて、大勢の仲間が頼母子講で出し合った小銭と誇りで守ってきた味なんです」',
      '私はカウンターの奥の、黒光りする初代の大鍋と、壁の赤い看板の控えを指差した。',
      '「あの看板の笑顔は、戦争を知らない私が、何も怖がらずに笑えるようにって父さんたちが命がけで残してくれた笑顔です。古い写真も、この鍋も外してまで大きくなるくらいなら、私たちはこの小さな角地のまま、毎日自分でタレを継ぎ足して生きていきます」',
      '男は鼻で小さく笑い、契約書を鞄へしまうと、「まあ、せいぜい頑張ることだな」と言い残して店を出ていった。',
      '扉が閉まったあと、しばらくの沈黙が流れ――やがて、店の奥からくすくすと笑い声が響いた。',
      '見ると、父が前掛けで目元を拭いながら、照れくさそうに笑っていた。',
      '「……参ったな。もう俺が鉄板の前に立つ必要は、本当になさそうだな」',
      '「ばか、まだまだタレの火加減は父さんが一番なんだから、あと二十年は働いてもらうよ！」',
      'そう言いながら、私の胸の奥には、これまで感じたことのない静かで強い熱が灯っていた。'
    ].join('\n\n'),
    nextPreview: '次回予告：第4編・第5話（最終話）「継ぎ足しの味、三世の朝」',
    publishDate: '2027-04-25',
    archiveUrl: '',
    isLatest: false
  },
  {
    id: 'ep20',
    ep: '第4編・第5話',
    title: '継ぎ足しの味、三世の朝',
    company: "Mona's Burger",
    asset: 'MONAMESHI.BURGER',
    excerpt: '創業記念日の朝。ギコ木工製作所の台座に据えられた初代大鍋と仲間の祝福。嵐の港へ旅立つにすた商會の配達員を見送る。',
    body: [
      '創業記念日の朝。',
      '港湾通りの第1号店の前には、開店前から長い列ができていた。ギコ木工製作所の棟梁が釘を一本も使わず組んでくれた見事な木製台座の上に、磨き上げられた初代テリヤキ大鍋が堂々と据えられ、そのすぐ隣に、収容所と戦友たちのセピア色の額縁が静かに飾られている。',
      '「おお、こいつは立派なもんだ！」',
      '真っ先に祝い酒の樽を抱えてやって来たのは、Mona Beer Brewing の恰幅のいい店主だった。父と固く握手を交わし、「お前さんの娘さん、すっかり看板より頼もしくなったな！」と豪快に笑う。',
      'その後ろからは、古びた麦わら帽子をかぶったロイヤル食品の老職人――子どもたちに「モナカ王」と呼ばれているあのじいちゃんが、保冷車からアイスモナカを差し入れに持ってきてくれた。さらに工場街の学生たちや、夜勤明けの作業着のモナーたちが、次々と店先へ集まってくる。',
      '「よし、開けるぞ、ハナ！」',
      '「はいっ！」',
      'シャッターが上がると同時に、新しい大鍋へ受け継がれた二十数年来の継ぎ足しタレが、香ばしい湯気を立ち上らせた。',
      '学生たちが、展示された初代大鍋と戦友たちの写真の前で少しだけ足を止め、それから美味しそうにテリヤキバーガーを頬張る。父母の祖国の醤油と、生まれ育った母国の肉汁が、一つのバンズの中で当たり前のように溶け合っている。',
      '昼過ぎ、行列が少し落ち着いたころ。',
      '店の引き戸がカランと鳴り、革の伝票挟みを抱えた常連の男が入ってきた。背表紙には『にすた商會』の文字。男はカウンターへモナコインをチャリと置き、テリヤキバーガーを一つ頼んだあと、ポケットから古びたブリキの煙草ケースを取り出して、八頭身製粉のバタークッキーを一枚だけ口に放り込んだ。',
      '「おや、にすた商會の旦那。これからどちらへ？」と父が声をかける。',
      '男は外で唸り始めた灰色の嵐雲を見上げ、ニヤリと笑った。',
      '「離島まで、絶版モナカードを一枚、約束どおり届けに行くのさ。定期船も公営郵便もみんな止まっちまったがな――託された荷を、一滴も濡らさず確実に届けるのがにすた商會だ。腹ごしらえに、世界で一番うまいテリヤキをもらっていくぜ」',
      '熱々のバーガーを頬張った男は、親指を立てて嵐の港へと駆け出していった。',
      '私は赤い看板の下で、今日も香ばしく肉を焼き続ける。この島の歴史がどれほど歪で苦くても、誰かが誰かを想って継ぎ足してきた味だけは、きっと次の世代へ渡していける。'
    ].join('\n\n'),
    nextPreview: '第4編・完 ―― 次回シリーズ：第5編「嵐の離島と、消えた特上うな重（にすた商會 編）」',
    publishDate: '2027-05-02',
    archiveUrl: '',
    isLatest: false
  },
  {
    id: 'ep21',
    ep: '第5編・第1話',
    title: '欠航の嵐と、絶版カード一枚の依頼',
    company: 'にすた商會',
    asset: 'MONAMESHI.UNAGI',
    excerpt: '全定期船欠航の大嵐の朝。一週間前に預かっていた「本日必着」の絶版モナカード一枚を届けるため、ジンはチャーター艇へ走る。',
    body: [
      '西港の桟橋に、横殴りの雨が叩きつけていた。',
      '季節外れの低気圧が群島を覆い、港湾局の掲示板には朝から真っ赤な『全定期船・欠航』の札がぶら下がっている。通り向かいの公営郵便局のシャッターはとっくに下りていた。もともとこの島の公営郵便は慢性的な予算と人手不足で、晴れた日ですら工場街や離島への荷物が何日も遅れたり、途中で行方不明や水濡れになったりすることが珍しくない。ましてやこんな嵐の日に動くはずもない。',
      'けれど、港の倉庫街の一角にある木造の事務所――『老舗・にすた商會』の灯りだけは、早朝から赤々と点っていた。',
      '机の上には、一週間前に預かっていた一通の小さな包みがある。伝票の備考欄には赤インクで『本日必着・指定日配達／西沖の離島・波見島／決済：モナコイン受領済』と記されていた。',
      '「……よし、出航の準備はできたな」',
      '革の伝票挟みへ宛先を控え、雨合羽の襟を立てた俺――ジンへ、奥の梱包棚から若い事務員が目を丸くして飛び出してきた。齢はもう四十五になるが、現場の足だけは誰にも負ける気がない。',
      '「おい、ジンさん！ 正気かよ！ 今日は定期船も全便欠航だぜ？ さすがに『本日指定日』だって、この大嵐じゃ先方だって分かってくれるよ！ 電話して明日へ延期させてもらおうぜ、中身は手榴弾でも薬でもねえ、たかが絶版モナカード一枚なんだから！」',
      '俺は防水の油紙と、ギコ木工製作所が釘ゼロの組木で作った特注の小さな木箱へ、その一枚のモナカードを丁寧に納めながら苦笑した。',
      '「……明日じゃダメなんだよ。一週間前に『この日必着』で引き受けた荷だ。にすた商會が何十年も守ってきたのは、速さ自慢じゃねえ。『どんな地域へも、託された荷を指定どおり確実・正確に届けきる』って信用だ。相手が大陸の軍部だろうと、離島の年寄りだろうと、手榴弾だろうとカード一枚だろうと、預かった約束の重さは同じなんだよ」',
      '「だけどよ、この波じゃチャーター艇の船賃で完全に赤字だぜ！」',
      '「構わねえ。一度の赤字は来月取り返せるが、一度失った信用は三十年経っても戻らねえ」',
      'そう言って、俺は事務所の壁に掲げられた古い額縁へ目を向けた。',
      '配送成功率九九・九九パーセント超を誇るにすた商會の社史――その一ページ目にだけ、赤インクで大きく刻まれた「たった一度の失敗」の記録。',
      '『先の大戦前期・土用の丑の日：特上うな重（暗号名：ブロックチェーンエクスプローラ）、作戦行動中行方不明（M.I.A）』',
      '「……うな重の二の舞は、二度と踏まねえよ」',
      '俺はポケットの中で、いつもの古いブリキの煙草ケースをポンと叩いた。中には紙巻煙草ではなく、割れないようにぴったり納まった八頭身製粉のバタークッキーが二枚。',
      'Mona\'s Burger で熱いテリヤキバーガーを腹に収めたばかりだ。気合を入れ直し、俺は馴染みの老漁師のチャーター艇が待つ荒れ狂う桟橋へと走り出した。'
    ].join('\n\n'),
    nextPreview: '次回予告：第5編・第2話「ブリキケースの二枚の記憶」',
    publishDate: '2027-05-09',
    archiveUrl: '',
    isLatest: false
  },
  {
    id: 'ep22',
    ep: '第5編・第2話',
    title: 'ブリキケースの二枚の記憶',
    company: 'にすた商會 × 八頭身製粉',
    asset: 'MONAMESHI.COOKIE',
    excerpt: '荒波に揺れるチャーター艇の中、ジンはいつものブリキケースから八頭身製粉のバタークッキーを取り出し、飢えた戦時中の師匠を想う。',
    body: [
      '荒波に木の葉のように揺れるチャーター艇の船室で、俺は濡れた前髪を拭い、ポケットからブリキの煙草ケースを取り出した。',
      'パチンと蓋を開けると、湿った潮風の奥から、甘いバターと小麦の懐かしい香りがふわりと立ち上る。',
      '「……あんた、いつもそれ持ち歩いてるな。よっぽど甘いもんが好きなのかい？」',
      '舵を握りながら、老漁師が波しぶきの向こうで笑った。',
      '「好きってのもあるが……こいつは俺にとってのお守りみたいなもんでね」',
      '俺がバタークッキーを一枚だけ口に放り込むと、サクッとした歯ごたえの奥に、二十年以上前の飢えた夜の記憶が静かに蘇る。',
      '先の大戦の末期、俺はまだ十三、四のガキだった。十数年に及んだ大戦のせいで、銃後の街からはバターも小麦粉もすっかり姿を消し、港の配給所には薄い芋の汁しか並ばなかった。戦線へ軍用缶詰カレーや物資を送り届けていたにすた商會の倉庫で、俺は見習いの小僧として荷造りを手伝いながら、空腹で目まいがする夜を何度もやり過ごした。',
      '「……ほら、泣くな小僧。戦争が終わったら、バターと小麦粉を腹いっぱい使った菓子を焼いてやるからな」',
      'そう言って俺の頭を撫でてくれたのが、当時のにすた商會の番頭――俺の師匠だった。だが、戦時中の無理が祟って、師匠は終戦を見ることなく病に倒れた。',
      'そして終戦から二年目。',
      'まだ焼け跡だらけの街に、八頭身製粉が「戦中の飢えを二度と繰り返すまい」と焼き上げたバタークッキーが初めて並んだ日――俺はなけなしの硬貨で買った二枚を、師匠の墓前に供え、残りの一枚を泣きながら噛みしめたのだ。',
      '「『一枚で十キロ走れる』なんて大げさな噂もあったが、俺にとっては本当だった。ポケットの中で割れないように、師匠の形見のブリキの煙草ケースへ二枚だけ入れておけば、どんなに腹が減る夜も、どんなに不穏な荷を運ぶ日も、不思議と怖くなくなるんだ」',
      '思えば、この二十五年、いろんな荷を運んできた。',
      'まだ二十三の若造だったころ、港の角でロイヤル食品の老職人から託された、最初の一個のアイスモナカ――「溶ける前に終身寮の弟分へ届けてくれ」と頭を下げられ、自転車を全力で漕いで裏門へ届けた夏の日。',
      '昨秋、モナッピー有志の投げ銭で決済された特注浄化フィルターを、Mona Beer Brewing の路地裏へ間違いなく届けた夜。',
      'そして真夜中の第七港湾食堂から、終身寮の若い見習い職人シュンをトラックの荷台に乗せて四時の拍子木に間に合わせた朝。',
      '「公営の郵便が死んでるこの島じゃ、俺たちが走らなきゃ届かないもんが多すぎるんだよ」',
      '「……へっ、着いたぜ、配達員。波見島の桟橋だ！」',
      '老漁師の叫び声と同時に、雨のカーテンの向こうから、小さな離島の灯台がぼんやりと浮かび上がった。'
    ].join('\n\n'),
    nextPreview: '次回予告：第5編・第3話「コードネーム『ブロックチェーンエクスプローラ』」',
    publishDate: '2027-05-16',
    archiveUrl: '',
    isLatest: false
  },
  {
    id: 'ep23',
    ep: '第5編・第3話',
    title: 'コードネーム「ブロックチェーンエクスプローラ」',
    company: 'にすた商會',
    asset: 'MONAMESHI.UNAGI',
    excerpt: '波見島で絶版カードを受け取った老人の仏壇には、特殊部隊モナベレー隊の帽子が。押し入れから出てきたのは、消えたうな重の組木重箱だった。',
    body: [
      '波見島の桟橋から雨の坂道を駆け上がり、崖の上に建つ小さな民家の戸を叩いたとき、時計はまだ午後五時を回ったばかりだった。',
      '「にすた商會です！ お預かりしたお荷物、お届けに上がりました！」',
      '引き戸がゆっくりと開き、中から白髪の老人が信じられないものを見るような顔で顔を出した。',
      '「……おいおい、嘘だろう。朝からの大嵐で定期船も公営郵便もみんな欠航だ。指定配達日とはいえ、今日届くわけがないと諦めていたのに……本当に、一滴も濡らさず届けてくれたのか……」',
      '俺はずぶ濡れの合羽のまま、防水の油紙を解き、ギコ木工製作所の組木箱から完璧な状態の絶版モナカードを取り出して差し出した。',
      '「はい。ご指定どおり、確実にお届けいたしました。――ところで、おやっさん。どうしても今日の日付を指定されたのには、何か特別な理由が？」',
      '老人は震える手でカードを受け取り、部屋の小さな仏壇の横にそっと飾った。そこには、古い軍帽と、奇妙な紋章のついたベレー帽が並んでいた。',
      '俺の息が、ぴたりと止まった。',
      '「……その帽子。まさか、先の大戦の特殊部隊……『モナベレー隊』の？」',
      '老人は驚いたように俺の顔を見つめ、やがて深く、長い息を吐いた。',
      '「……あんた、よく知ってるな。今日はな、先の大戦の塹壕戦で一緒に生き延び、戦後もずっと連れ添った戦友の命日なんだ。数年前にあいつが逝っちまうまで、死ぬほど欲しがっていた絶版カードを、どうしても今日、仏壇に供えてやりたくてな。……そしてもう一つ、にすた商會のあんたにどうしても渡しておきたいものがある」',
      '老人は押し入れの奥から、泥と煤で黒ずんだ一枚の古い無線記録の写しと、角の欠けた釘ゼロの組木重箱の蓋を取り出した。蓋の裏には、かすかに『にすた商會・特上』の焼き印が残っている。',
      '俺の心臓が、ドクンと大きく跳ねた。',
      '「……嘘だろ。これ、社史の一ページ目に載っている……『特上うな重 M.I.A 事件』の重箱じゃ……！」',
      '「そうだ。コードネーム『ブロックチェーンエクスプローラ』――土用の丑の日、塹壕の最前線から司令官が発注して、おたくのにすた商會が電報からたった二十分で俺たちモナベレー隊へ引き渡した、あの特上うな重さ」',
      '老人は苦笑しながら、古びた重箱の蓋を指でなぞった。',
      '「『ホカホカのブロックチェーンエクスプローラが冷めつつあり非常に危険』――あの最後の無線のあと、俺たちが敵に襲われてうな重を奪われたことになっているんだろう？ ……実はな、あれは違うんだ」',
      '外で嵐の風が窓を揺らした。三十年近く、にすた商會が「史上唯一の失敗」として探し続けてきた尋ね品の真相が、いま初めて明かされようとしていた。'
    ].join('\n\n'),
    nextPreview: '次回予告：第5編・第4話「冷めつつあり、非常に危険」',
    publishDate: '2027-05-23',
    archiveUrl: '',
    isLatest: false
  },
  {
    id: 'ep24',
    ep: '第5編・第4話',
    title: '冷めつつあり、非常に危険',
    company: 'にすた商會',
    asset: 'MONAMESHI.UNAGI',
    excerpt: '砲撃で孤立した塹壕の底、飢えた味方の新兵と敵の少年兵の前で、モナベレー隊が開けた組木重箱。「史上唯一の失敗」の本当の姿。',
    body: [
      '「……あの土用の丑の日、最前線の塹壕は、膝まで泥に浸かる地獄だった」',
      '元モナベレー隊の老人は、遠い目をして語り始めた。',
      '大戦前期、泥沼の塹壕戦。にすた商會の番頭――俺の師匠――は、砲弾の飛び交う後方連絡線まで命がけで駆けつけ、電報からわずか二十分で、のちのギコ木工製作所となる老舗工房が組んだ特製組木重箱に熱々の特上うな重を詰め、モナベレー隊へ引き渡したのだという。',
      '「おたくの番頭さんはな、重箱を俺に手渡すとき、真っ黒な顔で笑って言ったんだ。『司令官殿が待ってる。冷める前に必ず届けてくれよ』ってな。俺たちもその気だった」',
      'だが、最前線の司令部へ向かう途中、激しい砲撃で連絡壕が崩落し、老人たち小隊は敵味方の中間地帯――古い砲弾孔の底へ孤立してしまった。',
      'そこへ転がり込んできたのは、味方の若い新兵二人と、足を撃たれて動けなくなった敵軍の若い少年兵一人だった。誰もが三日もまともに飯を食っていなかった。',
      '「うちの新兵は、赤道スパイス工場の軍用カレーの空き缶に雨水を溜めて啜ってたよ。敵の少年兵も、泥にまみれて震えていた。……そんな連中の目の前で、俺の背嚢から、釘ゼロ組木の重箱に詰まった蒲焼の甘辛い匂いが、ふわっと漏れ出したんだ」',
      '老人は目を閉じた。',
      '「俺は迷ったさ。司令官への特上うな重だ。軍法会議にかけられるかもしれねえ。……だがな、砲撃が止むのを待っているあいだに、重箱の湯気がどんどん冷めていくのが分かった。このまま司令部へ着くころには、どうせカチカチに冷めてしまう。だったら、今ここで死にかけているこの若い連中に食わせたほうが、うなぎも報われるんじゃねえかと思ったんだ」',
      '老人たちは無言で重箱の蓋を開け、敵の少年兵にも、味方の新兵にも、温かな蒲焼とタレの染みた飯を少しずつ分け与えた。',
      '「敵の少年兵がさ、泣きながら『うまい』って言葉も通じねえのに何度も頭を下げてな。うちの新兵も、その一口で息を吹き返した。……だから俺は、無線機のスイッチを入れて、わざとああ打ったんだ」',
      '『ホカホカのブロックチェーンエクスプローラが冷めつつあり、非常に危険――』',
      '「そう打って無線を切った。うな重は『作戦行動中行方不明（M.I.A）』になった。司令官には悪いことをしたが、あの重箱ひとつで、あの日、敵味方三人の若い命が繋がったんだ。……ただ一つ、命がけで二十分で届けてくれたにすた商會の番頭さんにだけは、失敗の汚名を着せちまったのがずっと心残りでな」',
      '老人は頭を下げ、欠けた組木重箱の蓋を俺の手へ乗せた。',
      '俺はしばらく、言葉が出なかった。',
      '師匠が社史の一ページ目に刻んだ「唯一の失敗」。それは失敗なんかじゃなかった。飢えた戦場のど真ん中で、一番飯を必要としていた人間のもとへ、世界で一番正確かつ確実に届いた「奇跡の配達」だったのだ。',
      '「……おやっさん。師匠はきっと、あの世で腹を抱えて笑ってますよ。『上等じゃねえか、にすた商會史上一番の配達だ』ってね」',
      'そう言って俺は、ポケットのブリキケースから八頭身製粉のバタークッキーを一枚取り出し、老人の仏壇の前へそっと供えた。'
    ].join('\n\n'),
    nextPreview: '次回予告：第5編・第5話（最終話）「黒塗りの封筒と、モナッピーの灯」',
    publishDate: '2027-05-30',
    archiveUrl: '',
    isLatest: false
  },
  {
    id: 'ep25',
    ep: '第5編・第5話',
    title: '黒塗りの封筒と、モナッピーの灯',
    company: 'にすた商會 × マルも（もなめし）',
    asset: 'MONAMESHI.NAZONIKU',
    excerpt: '嵐の翌朝、事務所に置かれていたマルもの黒塗り封筒。「今夜の厚切りコロッケ、半額にしておきます」――その余白に記されたモナッピー事件の足取り。',
    body: [
      '嵐が嘘のように晴れ上がった翌朝。',
      '波見島から西港へ戻った俺が、にすた商會の事務所の戸を開けると、机の上に見覚えのない一通の茶封筒が置かれていた。',
      '差出人の欄は分厚い黒インクで塗りつぶされ、封蝋の代わりに、丸の中に小さく「も」とだけ押されている。',
      '――モナー事変追悼探究委員会（通称：マルも／もなめし）。',
      '民主国家の議員から大陸の独裁者まで、全世界の機密とスキャンダルを握る影の組織だ。俺が眉をひそめて封を切ると、中から出てきたのは、一枚の古びた無線ログの原本と、たった二行のタイプ打ちのメモだけだった。',
      '『【検証完了】特上うな重（暗号名：ブロックチェーンエクスプローラ）―― 事変との悪意ある関連なし。なお、当時の敵少年兵は戦後、西の旧大陸へ渡り健在。』',
      'そしてメモの余白には、まるで誰かのいたずら書きのように、手書きの細い文字でこう添えられていた。',
      '『※今夜の厚切りコロッケ、半額にしておきます。嵐の指定日配達、見事でした。なお、例の「モナッピー不正流出事件」――あのとき奪われたモナコインの足取りが、西の旧大陸の裏口座へ繋がった模様です。モナッピーの灯は必ず守り抜きます。……もし西大陸の件で、もう一仕事引き受ける気がおありなら、いつでもカウンターの奥へ。』',
      '「……ちっ、あの無口な給仕め。ほんとに何でもお見通しかよ。……だが、モナッピーの敵討ちなら、一度くらいコロッケを食いに行ってやってもいいな」',
      '俺は思わず苦笑し、欠けた組木重箱の蓋とマルものメモを、事務所の壁の社史の額縁の下へそっと並べた。',
      'その日の夕方。西港の空には、いつもの鉛色の煤煙の向こうに、ほんのわずかな茜色が滲んでいた。',
      '俺は革の伝票挟みを小脇に抱え、新しい配達伝票をめくる。',
      '宛先の一つ目は、工場街の路地裏の Mona Beer Brewing へ新着ホップの確実な納品。二つ目は、ギコ木工製作所から Mona\'s Burger 第1号店への修理済み額縁の配達。そして三つ目は――海の向こう、西の旧大陸で開かれる「リンゴ革命百五十周年記念展」へ送る、モナコイニック特選豆と記念カードの国際便だ。',
      '「おい、ジンさん！ 西大陸行きの国際蒸気船、もうすぐ出航の締切だぞ！」と若い事務員が叫ぶ。',
      '「おう、今行く！」',
      '俺はポケットの中で、八頭身製粉のバタークッキーが入ったブリキの煙草ケースをポンと叩いた。',
      '公営郵便が遅れても、財閥が川を囲い込んでも、マルもが裏で黒塗りの報告書を積み上げていても――誰かが誰かへ届けたい想いと、モナコインの約束がある限り、俺たちの足は止まらない。',
      '革靴の紐をきゅっと結び直し、俺は夕暮れの港の坂道へ、軽やかに駆け出した。'
    ].join('\n\n'),
    nextPreview: '第5編・完 ―― 次回シリーズ：第6編「吸血鬼の噂と、百五十年目の焼きリンゴ（リンゴ革命記念社 編）」',
    publishDate: '2027-06-06',
    archiveUrl: '',
    isLatest: false
  }
];

function mtReadMonameshiStoriesSheet() {
  const custom = [];
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    if (!ss) return custom;
    let sheet = ss.getSheetByName(MT_SHEETS.monameshi_stories);
    if (!sheet) {
      try {
        sheet = ss.insertSheet(MT_SHEETS.monameshi_stories);
        sheet.appendRow(['id', 'ep', 'title', 'company', 'asset', 'excerpt', 'body', 'nextPreview', 'publishDate', 'archiveUrl', 'isLatest', 'enabled']);
      } catch (_) {
        sheet = ss.getSheetByName(MT_SHEETS.monameshi_stories);
      }
      return custom;
    }
    const values = sheet.getDataRange().getValues();
    if (!values || values.length < 2) return custom;
    const headers = values[0].map(h => String(h || '').trim().toLowerCase());
    const col = name => headers.indexOf(name);
    const idxId = col('id');
    const idxEp = col('ep');
    const idxTitle = col('title');
    const idxComp = col('company');
    const idxAsset = col('asset');
    const idxExcerpt = col('excerpt');
    const idxBody = col('body');
    const idxNext = col('nextpreview');
    const idxPub = col('publishdate');
    const idxArchive = col('archiveurl');
    const idxLatest = col('islatest');
    const idxEnabled = col('enabled');

    for (let r = 1; r < values.length; r++) {
      const row = values[r];
      const enabledRaw = idxEnabled >= 0 ? String(row[idxEnabled] === undefined ? '' : row[idxEnabled]).trim().toLowerCase() : 'true';
      if (enabledRaw === 'false' || enabledRaw === '0' || enabledRaw === 'off' || enabledRaw === 'no') continue;
      const title = idxTitle >= 0 ? String(row[idxTitle] || '').trim() : '';
      const body = idxBody >= 0 ? String(row[idxBody] || '').trim() : '';
      const archiveUrl = idxArchive >= 0 ? String(row[idxArchive] || '').trim() : '';
      if (!title || (!body && !archiveUrl)) continue;
      const latestRaw = idxLatest >= 0 ? String(row[idxLatest] || '').trim().toLowerCase() : '';
      const rawPub = idxPub >= 0 ? row[idxPub] : '';
      const pubStr = rawPub instanceof Date && !isNaN(rawPub.getTime())
        ? Utilities.formatDate(rawPub, 'Asia/Tokyo', 'yyyy-MM-dd')
        : String(rawPub || '').trim();
      custom.push({
        id: (idxId >= 0 ? String(row[idxId] || '').trim() : '') || `story-${r}`,
        ep: (idxEp >= 0 ? String(row[idxEp] || '').trim() : '') || `第${r}話`,
        title,
        company: idxComp >= 0 ? String(row[idxComp] || '').trim() : '',
        asset: idxAsset >= 0 ? String(row[idxAsset] || '').trim().toUpperCase() : '',
        excerpt: (idxExcerpt >= 0 ? String(row[idxExcerpt] || '').trim() : '') || body.replace(/\s+/g, ' ').slice(0, 72),
        body,
        nextPreview: idxNext >= 0 ? String(row[idxNext] || '').trim() : '',
        publishDate: pubStr,
        archiveUrl,
        isLatest: latestRaw === 'true' || latestRaw === '1' || latestRaw === 'yes'
      });
    }
  } catch (err) {
    mtAppendLog('monameshi_stories_sheet_error', String(err.message || err));
  }
  return custom;
}

function mtBuildMonameshiStoryBundle(monatalkArticles, jstDateInput, nistaBlogArticles) {
  const todayJst = String(jstDateInput || mtGetJstDateString(new Date())).slice(0, 10);
  const sheetRows = mtReadMonameshiStoriesSheet();
  const byId = {};
  const merged = [];
  for (const s of MT_MONAMESHI_DEFAULT_STORIES) {
    byId[s.id] = merged.length;
    merged.push(s);
  }
  for (const s of sheetRows) {
    if (byId[s.id] !== undefined) {
      merged[byId[s.id]] = s;
    } else {
      byId[s.id] = merged.length;
      merged.push(s);
    }
  }

  // publishDate が未来日（YYYY-MM-DD > todayJst）の話は予約待機扱い（本文は一切返さない）
  const isScheduledFuture = s => Boolean(s.publishDate && /^\d{4}-\d{2}-\d{2}$/.test(s.publishDate) && s.publishDate > todayJst);
  const upcoming = merged
    .filter(s => isScheduledFuture(s) && s.body)
    .sort((a, b) => String(a.publishDate).localeCompare(String(b.publishDate)));
  const nextSchedule = upcoming.length
    ? {
        ep: upcoming[0].ep || '次回',
        title: upcoming[0].title || '',
        publishDate: upcoming[0].publishDate
      }
    : null;

  const publishedRaw = merged.filter(s => !isScheduledFuture(s));
  const withBody = publishedRaw.filter(s => s.body);

  // 最新話：公開済みのうち publishDate 降順（同日または未指定なら isLatest=true／末尾優先）
  const sortedForLatest = withBody.slice().sort((a, b) => {
    const pa = (a.publishDate && /^\d{4}-\d{2}-\d{2}$/.test(a.publishDate)) ? a.publishDate : '0000-00-00';
    const pb = (b.publishDate && /^\d{4}-\d{2}-\d{2}$/.test(b.publishDate)) ? b.publishDate : '0000-00-00';
    if (pa !== pb) return pa.localeCompare(pb);
    return 0;
  });
  const explicitLatest = sortedForLatest.filter(s => s.isLatest);
  // 最新の publishDate を持つ話が explicitLatest より新しければ予約公開側を優先
  const newestByDate = sortedForLatest.length ? sortedForLatest[sortedForLatest.length - 1] : null;
  let latestRaw = newestByDate;
  if (explicitLatest.length && newestByDate) {
    const expLast = explicitLatest[explicitLatest.length - 1];
    if (!newestByDate.publishDate || (expLast.publishDate && expLast.publishDate >= newestByDate.publishDate)) {
      latestRaw = expLast;
    }
  }

  const formatStory = s => {
    const meta = (s.asset && MT_MONAMESHI_CARD_META[s.asset]) || {};
    return {
      id: s.id,
      ep: s.ep || '最新話',
      title: s.title || '',
      company: s.company || '',
      asset: s.asset || '',
      cardName: meta.cardName || s.asset || '',
      image: meta.image || '',
      cardUrl: meta.cardUrl || '',
      excerpt: s.excerpt || '',
      body: s.body || '',
      nextPreview: s.nextPreview || '',
      publishDate: s.publishDate || '',
      archiveUrl: s.archiveUrl || '',
      loreUrl: MT_MONAMESHI_LORE_URL
    };
  };

  const publishedStories = sortedForLatest.map(formatStory);
  const latest = latestRaw ? formatStory(latestRaw) : null;
  const publicStories = publishedStories.filter(s => {
    if (!latest) return true;
    const isLatestItem =
      (s.id && latest.id && String(s.id).trim() === String(latest.id).trim()) ||
      (s.ep && latest.ep && String(s.ep).trim() === String(latest.ep).trim());
    if (!isLatestItem) return true;
    return Boolean(s.archiveUrl);
  });
  const teaser = latest
    ? {
        id: latest.id,
        ep: latest.ep,
        title: latest.title,
        company: latest.company,
        asset: latest.asset,
        excerpt: latest.excerpt,
        publishDate: latest.publishDate,
        publishedCount: publishedStories.length,
        nextSchedule
      }
    : null;

  // 過去回アーカイブ（①公開済みシート/デフォルトの archiveUrl → ②にすた史料編纂局 → ③もなとーく［移行期併記］）
  const archiveList = [];
  const seenUrl = {};
  for (const s of publishedRaw) {
    if (!s.archiveUrl || seenUrl[s.archiveUrl]) continue;
    seenUrl[s.archiveUrl] = true;
    archiveList.push({
      ep: s.ep || '',
      title: s.title || '',
      url: s.archiveUrl
    });
  }
  const nistaList = Array.isArray(nistaBlogArticles) ? nistaBlogArticles : [];
  for (const a of nistaList) {
    if (!a || !a.url || seenUrl[a.url]) continue;
    if (mtIsMonameshiNovelArticle(a)) {
      seenUrl[a.url] = true;
      archiveList.push({
        ep: 'にすた史料編纂局',
        source: 'にすた史料編纂局',
        title: String(a.title || '').trim(),
        url: String(a.url || '').trim()
      });
    }
  }
  const talkList = Array.isArray(monatalkArticles) ? monatalkArticles : [];
  for (const a of talkList) {
    if (!a || !a.url || seenUrl[a.url]) continue;
    if (mtIsMonameshiNovelArticle(a)) {
      seenUrl[a.url] = true;
      archiveList.push({
        ep: 'もなとーく',
        source: 'もなとーく',
        title: String(a.title || '').trim(),
        url: String(a.url || '').trim()
      });
    }
  }

  return {
    latest,
    publishedStories,
    publicStories,
    teaser,
    nextSchedule,
    archiveIndexUrl: MT_MONAMESHI_ARCHIVE_INDEX_URL,
    archiveList: archiveList.slice(0, 12)
  };
}

function mtBuildLatestMonameshiTeaser(monatalkArticles, jstDateInput, nistaBlogArticles) {
  const bundle = mtBuildMonameshiStoryBundle(monatalkArticles, jstDateInput, nistaBlogArticles);
  if (!bundle || !bundle.teaser || !bundle.latest) return null;
  // 公開フィード用：本文(body)は絶対に同梱しない
  return {
    id: bundle.teaser.id,
    ep: bundle.teaser.ep,
    title: bundle.teaser.title,
    company: bundle.teaser.company,
    asset: bundle.teaser.asset,
    cardName: bundle.latest.cardName || bundle.teaser.asset || '',
    image: bundle.latest.image || '',
    excerpt: bundle.teaser.excerpt || '',
    publishDate: bundle.teaser.publishDate || '',
    publishedCount: bundle.teaser.publishedCount || 1,
    nextSchedule: bundle.teaser.nextSchedule || null,
    archiveIndexUrl: bundle.archiveIndexUrl || MT_MONAMESHI_ARCHIVE_INDEX_URL,
    loreUrl: bundle.latest.loreUrl || MT_MONAMESHI_LORE_URL,
    archiveList: (bundle.archiveList || []).slice(0, 6)
  };
}

function mtGetLatestMonameshiTeaserCached(jstDate, frontExtras) {
  const dateKey = String(jstDate || mtGetJstDateString(new Date())).slice(0, 10);
  const cacheKey = 'mt_monameshi_teaser_v1_' + dateKey;
  const fallback = (frontExtras && frontExtras.latestMonameshiStory) || null;
  try {
    const cache = CacheService.getScriptCache();
    const cachedRaw = cache.get(cacheKey);
    if (cachedRaw) {
      const parsed = JSON.parse(cachedRaw);
      if (parsed && typeof parsed === 'object' && parsed.id) return parsed;
    }
    const talkList = (frontExtras && Array.isArray(frontExtras.featuredMonatalk)) ? frontExtras.featuredMonatalk : [];
    const nistaList = (frontExtras && Array.isArray(frontExtras.featuredNistaBlog)) ? frontExtras.featuredNistaBlog : [];
    const teaser = mtBuildLatestMonameshiTeaser(talkList, dateKey, nistaList);
    if (teaser) {
      try { cache.put(cacheKey, JSON.stringify(teaser), 300); } catch (_) {}
      return teaser;
    }
    return fallback;
  } catch (_) {
    return fallback;
  }
}

function mtIsMonameshiNovelArticle(a) {
  if (!a || !a.url) return false;
  const title = String(a.title || '').trim();
  if (!title) return false;
  if (/(?:モナコイニック[・\s]?タイムズ更新|モナタイムズ更新|アップデート|アプデ|機能追加|レイアウト対応|お知らせ|移転)/i.test(title)) return false;
  const tagsText = Array.isArray(a.tags) ? a.tags.join(' ') : String(a.tags || '');
  const isSeries = /(もなめし年代記|常夏群島物語)/.test(title) || /(もなめし年代記|常夏群島物語)/.test(tagsText);
  const isEpisode = /(第[0-9０-９]+話|第[0-9０-９]+編|プロローグ|エピローグ|外伝|番外編)/.test(title);
  return isSeries && isEpisode;
}

function mtFindMonameshiMonatalkFeature(monatalkArticles, nistaBlogArticles) {
  const nistaList = Array.isArray(nistaBlogArticles) ? nistaBlogArticles : [];
  for (const a of nistaList) {
    if (!mtIsMonameshiNovelArticle(a)) continue;
    return {
      title: String(a.title || '').trim(),
      url: String(a.url || '').trim(),
      publishedAt: String(a.publishedAt || '').trim()
    };
  }
  const list = Array.isArray(monatalkArticles) ? monatalkArticles : [];
  for (const a of list) {
    if (!mtIsMonameshiNovelArticle(a)) continue;
    return {
      title: String(a.title || '').trim(),
      url: String(a.url || '').trim(),
      publishedAt: String(a.publishedAt || '').trim()
    };
  }
  return null;
}

function mtShuffleIndicesForCycle(n, cycle) {
  const arr = [];
  for (let i = 0; i < n; i++) arr.push(i);
  if (n <= 1) return arr;
  // サイクル番号ごとに異なるシード（Mulberry32）で決定論的 Fisher-Yates シャッフル
  let seed = ((cycle + 1) * 2654435761) >>> 0;
  seed = (seed ^ 0x9e3779b9) >>> 0;
  const nextRand = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(nextRand() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

function mtComputeCycleIndex(n, dayOffset) {
  const cycle = Math.floor(dayOffset / n);
  const pos = ((dayOffset % n) + n) % n;
  const shuffled = mtShuffleIndicesForCycle(n, cycle);
  // 周回境界で直前周のラストと同じ記事が連続しないようガード
  if (n >= 2 && cycle > 0) {
    const prevShuffled = mtShuffleIndicesForCycle(n, cycle - 1);
    const prevLast = prevShuffled[n - 1];
    if (shuffled[0] === prevLast) {
      const tmp = shuffled[0];
      shuffled[0] = shuffled[1];
      shuffled[1] = tmp;
    }
  }
  return shuffled[pos];
}

function mtFormatMonameshiNo(no) {
  const n = Number(no) || 0;
  if (n <= 0) return '';
  return 'No.' + String(n).padStart(3, '0');
}

function mtPickMonameshiCornerForDate(jstDate, ctx) {
  // 記念日がある日はモナコイン史を優先し、それ以外の日に「もなめし新聞【架空世界】」を表示
  if (mtPickMonacoinHistoryForDate(jstDate)) return null;
  const customRows = mtReadMonameshiLoreSheet();
  const customById = {};
  const extraCustom = [];
  for (const item of customRows) {
    customById[item.id] = item;
  }

  // デフォルト記事の番号（No.001〜）を安定維持しつつ、同IDはシート行で上書き・新規シート行は末尾に採番
  const pool = [];
  const usedIds = {};
  for (let i = 0; i < MT_MONAMESHI_DEFAULT_LORE.length; i++) {
    const def = MT_MONAMESHI_DEFAULT_LORE[i];
    const override = customById[def.id];
    usedIds[def.id] = true;
    pool.push(Object.assign({}, override || def, { no: i + 1 }));
  }
  for (const item of customRows) {
    if (usedIds[item.id]) continue;
    extraCustom.push(item);
  }
  for (let j = 0; j < extraCustom.length; j++) {
    pool.push(Object.assign({}, extraCustom[j], { no: MT_MONAMESHI_DEFAULT_LORE.length + j + 1 }));
  }
  if (!pool.length) return null;

  const md = String(jstDate || '').slice(5, 10);
  let picked = pool.find(x => x.date && (x.date === jstDate || x.date === md)) || null;
  if (!picked) {
    // 基準日（2026-12-20）からの経過日数を使い、ランダム順かつ被りなし一巡（次周は別のランダム順）
    const parts = String(jstDate || '2026-12-20').split('-').map(Number);
    const utcDay = Math.floor(Date.UTC(parts[0] || 2026, (parts[1] || 1) - 1, parts[2] || 1) / 86400000);
    const baseUtcDay = Math.floor(Date.UTC(2026, 11, 20) / 86400000);
    const dayOffset = utcDay - baseUtcDay;
    const idx = mtComputeCycleIndex(pool.length, dayOffset);
    picked = pool[idx];
  }

  const meta = (picked.asset && MT_MONAMESHI_CARD_META[picked.asset]) || {};
  const storyFeature = mtFindMonameshiMonatalkFeature(ctx && ctx.monatalk, ctx && ctx.nistaBlog);
  const storyBundle = mtBuildMonameshiStoryBundle(ctx && ctx.monatalk, jstDate, ctx && ctx.nistaBlog);
  return {
    id: picked.id || '',
    no: picked.no || 0,
    noLabel: mtFormatMonameshiNo(picked.no),
    category: picked.category || '経済',
    era: picked.era || '戦後約30年',
    company: picked.company || '',
    asset: picked.asset || '',
    cardName: meta.cardName || picked.asset || '',
    image: picked.image || meta.image || '',
    cardUrl: picked.url || meta.cardUrl || '',
    title: picked.title || '',
    body: picked.body || '',
    loreUrl: MT_MONAMESHI_LORE_URL,
    archiveIndexUrl: storyBundle.archiveIndexUrl,
    storyFeature: storyFeature || null,
    storyTeaser: storyBundle.teaser || null,
    storyArchives: storyBundle.archiveList || []
  };
}

function mtNaturalTopicLabel(rawTitle, maxLen, fallbackPhrase) {
  const clean = String(rawTitle || '').replace(/（全\d+レス）\s*$/, '').trim();
  if (!clean) return fallbackPhrase;
  if (clean.length <= maxLen) return `「${clean}」`;
  // 長いタイトルは途中でブツ切りにせず、括弧内の自然な固有名詞・見出し語があれば優先抽出
  const inner = clean.match(/[『「【]([^』」】]{2,20})[』」】]/);
  if (inner && inner[1] && inner[1].trim().length <= maxLen) {
    return `「${inner[1].trim()}」`;
  }
  return fallbackPhrase;
}

function mtBuildFallbackDailyEdition(jstDate, ctx) {
  const topTalkRaw = String((ctx.monatalk && ctx.monatalk[0] && ctx.monatalk[0].title) || '').trim();
  const topChayaRaw = String((ctx.monachaya && ctx.monachaya[0] && ctx.monachaya[0].title) || '').replace(/（全\d+レス）\s*$/, '').trim();
  const topCardRaw = String((ctx.monacards && ctx.monacards[0] && ctx.monacards[0].title) || '').trim();
  const duelTitleRaw = String((ctx.duel && ctx.duel.title) || '').trim();
  const topTalk = topTalkRaw || 'モナコイン界隈の最新トピック';
  const topCard = topCardRaw || '新着モナカード';
  const talkInComic = mtNaturalTopicLabel(topTalkRaw, 22, 'もなとーくの新着記事');
  const chayaInComic = mtNaturalTopicLabel(topChayaRaw, 20, 'モナ茶屋の話題スレ');
  const cardInComic = mtNaturalTopicLabel(topCardRaw, 20, '新着モナカード');
  const duelInComic = mtNaturalTopicLabel(duelTitleRaw, 20, 'モナダムの注目戦');
  const blockH = (ctx.network && ctx.network.blockHeight) ? `#${ctx.network.blockHeight}` : '順調稼働中';
  const activeCount = (ctx.monachaya || []).filter(t => Number(t.postCount || 0) >= 1).length;
  const duelCount = (ctx.duels || []).length;
  const cardCount = (ctx.monacards || []).length;

  let weatherIcon = '☀️';
  let weatherLabel = '快晴';
  if (activeCount >= 3 && duelCount >= 5) {
    weatherIcon = '☀️';
    weatherLabel = '快晴・にぎわい日和';
  } else if (activeCount >= 1 || cardCount >= 1) {
    weatherIcon = '⛅';
    weatherLabel = '晴れ時々おだやか';
  } else {
    weatherIcon = '🌤️';
    weatherLabel = 'うす曇り・静かな朝';
  }

  const dayNum = Number(jstDate.replace(/-/g, '')) || 1;
  const comicVariants = [
    {
      title: '「今日もチェーンは回るの巻」',
      panels: [
        { first: 'a', moodA: 'happy', moodB: 'surprised', speakerA: `ふーん、ブロック ${blockH} か。${cardInComic}が出てるな。`, speakerB: 'へぇ、もう中身まで見たのか兄者？' },
        { first: 'a', moodA: 'smug', moodB: 'sweat', speakerA: 'OK、サムネを3秒眺めて完璧に理解ゲット。', speakerB: '……いや、それ説明文1行も読んでなくね？' }
      ]
    },
    {
      title: '「情報強者の朝刊の巻」',
      panels: [
        { first: 'b', moodA: 'smug', moodB: 'happy', speakerB: `兄者、${talkInComic}って話題になってるぞ。`, speakerA: 'ふーん、見出しだけでだいたい察したわ。' },
        { first: 'a', moodA: 'excited', moodB: 'smug', speakerA: 'OK、FMVの画面に映した時点で全容を把握ゲット。', speakerB: 'やっぱ俺らの知性、時代が追いついてないな。' }
      ]
    },
    {
      title: '「モナ茶屋とモナダムの巻」',
      panels: [
        { first: 'a', moodA: 'happy', moodB: 'happy', speakerA: `おっ、${chayaInComic}も${duelInComic}も盛り上がってんな。`, speakerB: '兄者も参戦するのか？' },
        { first: 'a', moodA: 'smug', moodB: 'smug', speakerA: 'OK、朝刊で読んだだけで観戦した気分ゲット。', speakerB: 'まあ、雰囲気だけなら完全にプロだよな俺ら。' }
      ]
    }
  ];
  const chosenComic = comicVariants[dayNum % comicVariants.length];

  const columnBody = [
    `モナコインのブロックは今朝も静かに、そして着実に ${blockH} を刻んでいる。流行り廃りの激しい暗号資産の世界にあって、変わらぬリズムで動き続ける安心感はどこか懐かしい。`,
    `▼界隈をのぞけば、もなとーくでは「${topTalk}」が話題を呼び、モナ茶屋のスレッドやモナダムの対戦盤面にも人の温もりが息づいている。`,
    `▼新着カード「${topCard}」のように、誰かの小さな創作がチェーンに刻まれ続ける限り、この街の朝はきっと晴れやかだ。今日もよいモナコイン日和を。`
  ].join('\n');

  const pickedHist = mtPickMonacoinHistoryForDate(jstDate);
  const pickedMonameshi = pickedHist ? null : mtPickMonameshiCornerForDate(jstDate, ctx);

  return {
    date: jstDate,
    version: MT_SNAPSHOT_VERSION,
    usedAI: false,
    weather: {
      icon: weatherIcon,
      label: weatherLabel,
      comment: `ブロック ${blockH} 順調。モナ茶屋アクティブ ${activeCount} スレ・新着カード ${cardCount} 枚で界隈は${weatherLabel}です。`
    },
    column: {
      title: '天声モナ語',
      body: columnBody
    },
    sasuga: chosenComic,
    history: pickedHist
      ? {
          era: pickedHist.era,
          title: pickedHist.title,
          body: pickedHist.fact,
          url: pickedHist.url,
          sourceLabel: pickedHist.sourceLabel
        }
      : null,
    monameshi: pickedMonameshi
  };
}

function mtExtractTopicSignals(item) {
  const title = String((item && item.title) || '');
  const summary = String((item && item.summary) || '');
  const hay = `${title} ${summary}`;
  const stopWords = {
    monacoin: true, mona: true, monacard: true, monaparty: true, monadom: true,
    monatalk: true, monachaya: true, monaledge: true, monacotto: true,
    http: true, https: true, html: true, www: true, com: true, org: true,
    site: true, info: true, news: true, blog: true, card: true, coin: true,
    token: true, wallet: true, web: true, api: true, rss: true, test: true,
    モナコイン: true, モナ: true, モナカード: true, モナダム: true, もなとーく: true,
    モナ茶屋: true, モナレッジ: true, もなこっと: true, ニュース: true, お知らせ: true, 記事: true
  };
  const signals = new Set();

  // 1. 本文や要約中で言及された外部URL（同一紹介先）
  const urlMatches = hay.match(/https?:\/\/[^\s"'<>）)]+/gi) || [];
  for (const u of urlMatches) {
    const clean = u.replace(/[.,、。]+$/, '').replace(/#.*$/, '').replace(/\/$/, '').toLowerCase();
    if (clean.length > 14 && !/^https?:\/\/(monatalk\.com|monachaya\.party|card\.mona\.jp|monacotto\.monatoka\.com)$/i.test(clean)) {
      signals.add('url:' + clean);
    }
  }

  // 2. タイトル内の固有英数語・バージョン番号（例: Monakeys, v0.20.6, Fernschleier, BTCPayServer）
  const latinMatches = title.match(/[A-Za-z][A-Za-z0-9._-]{3,}|v\d+\.\d+(?:\.\d+)?/g) || [];
  for (const w of latinMatches) {
    const lw = w.toLowerCase().replace(/^[._-]+|[._-]+$/g, '');
    if (lw.length >= 4 && !stopWords[lw]) {
      signals.add('kw:' + lw);
    }
  }

  // 3. タイトル内のカギ括弧語句（「〇〇」『〇〇』）
  const quoteRe = /[「『]([^」』]{3,20})[」』]/g;
  let qm;
  while ((qm = quoteRe.exec(title)) !== null) {
    const q = qm[1].trim().toLowerCase();
    if (q && !stopWords[q]) signals.add('q:' + q);
  }

  return Array.from(signals);
}

function mtBuildRuleTopicClusters(items) {
  const maxGapMs = 7 * 86400 * 1000;
  const n = items.length;
  const sigs = items.map(mtExtractTopicSignals);
  const times = items.map(it => {
    const t = new Date(it.publishedAt || it.published_at || 0).getTime();
    return isNaN(t) ? 0 : t;
  });
  const used = new Array(n).fill(false);
  const clusters = [];

  for (let i = 0; i < n; i++) {
    if (used[i] || !sigs[i].length) continue;
    const groupIdx = [i];
    let matchedTopic = '';
    for (let j = i + 1; j < n; j++) {
      if (used[j] || !sigs[j].length) continue;
      if (String(items[i].source || '') === String(items[j].source || '')) continue;
      if (times[i] && times[j] && Math.abs(times[i] - times[j]) > maxGapMs) continue;
      const shared = sigs[i].find(s => sigs[j].indexOf(s) >= 0);
      if (shared) {
        groupIdx.push(j);
        if (!matchedTopic) matchedTopic = shared.replace(/^(?:url|kw|q):/, '').slice(0, 20);
      }
    }
    if (groupIdx.length >= 2) {
      groupIdx.forEach(idx => { used[idx] = true; });
      clusters.push({
        topic: matchedTopic || '関連トピック',
        urls: groupIdx.map(idx => items[idx].url)
      });
    }
  }
  return clusters;
}

function mtClusterRelatedArticles(rawCandidates, prevFront, budgetCtx) {
  // 重複URLを除外して最新20件に絞る
  const seen = {};
  const list = [];
  for (const item of (rawCandidates || [])) {
    if (!item || !item.url || !item.title) continue;
    const key = String(item.url).replace(/#.*$/, '');
    if (seen[key]) continue;
    seen[key] = true;
    list.push({
      source: String(item.source || '').trim(),
      title: String(item.title || '').trim(),
      summary: String(item.summary || '').trim().slice(0, 90),
      url: String(item.url).trim(),
      publishedAt: item.publishedAt || item.published_at || ''
    });
  }
  list.sort((a, b) => new Date(b.publishedAt || 0).getTime() - new Date(a.publishedAt || 0).getTime());
  const topList = list.slice(0, 20);
  const sig = topList.map(x => x.url).join('|');
  if (topList.length < 2) return { clusters: [], sig };

  if (prevFront && prevFront.topicClusterSig === sig && Array.isArray(prevFront.topicClusters)) {
    return { clusters: prevFront.topicClusters, sig };
  }

  const ruleClusters = mtBuildRuleTopicClusters(topList);
  try {
    const compact = topList.map((it, idx) => ({
      idx,
      source: it.source,
      date: String(it.publishedAt || '').slice(0, 10),
      title: it.title,
      summary: it.summary
    }));
    const prompt = [
      'あなたはモナコイン情報紙「モナコイニック・タイムズ」の整理部デスクです。',
      '以下の記事一覧から、複数のサイト・情報源で「同じ出来事・同じサービス発表・同趣旨の話題」を報じている組だけを見つけてJSONのみで返してください。',
      '厳守ルール:',
      '- 単に「どちらもモナコイン関連」「どちらもモナカード新着」「どちらもモナダム話題」というだけでは絶対にまとめないこと。',
      '- 同じグループは原則として別ソース同士・公開日が7日以内の記事に限ること。',
      '- 該当する組がなければ {"groups":[]} を返すこと。',
      '形式: {"groups":[{"topic":"16字以内の共通トピック名","indices":[0,3]}]}',
      JSON.stringify(compact)
    ].join('\n');

    const text = mtCallGeminiText(prompt, { jsonMode: true, logTag: 'gemini_cluster_error', budgetCtx });
    if (!text) return { clusters: ruleClusters, sig };
    const parsed = JSON.parse(text || '{}');
    const rawGroups = Array.isArray(parsed.groups) ? parsed.groups : [];
    const assigned = {};
    const clusters = [];
    for (const g of rawGroups) {
      if (!g || !Array.isArray(g.indices)) continue;
      const urls = [];
      for (const rawIdx of g.indices) {
        const i = Number(rawIdx);
        if (!Number.isInteger(i) || i < 0 || i >= topList.length || assigned[i]) continue;
        assigned[i] = true;
        urls.push(topList[i].url);
      }
      if (urls.length >= 2) {
        clusters.push({
          topic: String(g.topic || '関連トピック').trim().slice(0, 20),
          urls
        });
      }
    }
    return { clusters: clusters.length ? clusters : ruleClusters, sig };
  } catch (_) {
    return { clusters: ruleClusters, sig };
  }
}

function mtFormatDailyShortDate(iso) {
  const ms = Date.parse(String(iso || ''));
  if (isNaN(ms)) return '';
  const jst = new Date(ms + 9 * 60 * 60 * 1000);
  return `${jst.getUTCMonth() + 1}/${jst.getUTCDate()}`;
}

function mtFormatFreshDailyItems(items, refMs, opts) {
  const o = opts || {};
  const maxAgeDays = typeof o.maxAgeDays === 'number' && o.maxAgeDays > 0 ? o.maxAgeDays : 5;
  const limit = typeof o.limit === 'number' && o.limit > 0 ? o.limit : 3;
  const stripPostCount = o.stripPostCount === true;
  const allowUndated = o.allowUndated === true;
  const baseMs = (typeof refMs === 'number' && !isNaN(refMs)) ? refMs : Date.now();
  const maxAgeMs = maxAgeDays * 86400 * 1000;
  const futureSlackMs = 86400 * 1000;

  const picked = [];
  for (const item of (Array.isArray(items) ? items : [])) {
    if (!item || !item.title) continue;
    let title = String(item.title || '').trim();
    if (stripPostCount) title = title.replace(/（全\d+レス）\s*$/, '').trim();
    if (!title) continue;
    const rawDate = item.publishedAt || item.published_at || '';
    const t = rawDate ? Date.parse(String(rawDate)) : NaN;
    if (!isNaN(t)) {
      if (baseMs - t > maxAgeMs) continue;
      if (t > baseMs + futureSlackMs) continue;
      picked.push({ title, ts: t, dateLabel: mtFormatDailyShortDate(rawDate) });
    } else if (allowUndated) {
      picked.push({ title, ts: 0, dateLabel: '' });
    }
  }
  picked.sort((a, b) => b.ts - a.ts);
  return picked.slice(0, limit).map(x => (x.dateLabel ? `[${x.dateLabel}] ${x.title}` : x.title)).join(' / ');
}

function mtFormatRecentDailyAvoidLines(jstDate, recentBacknumbers, maxDays) {
  const limit = typeof maxDays === 'number' && maxDays > 0 ? maxDays : 5;
  const curDate = String(jstDate || '');
  const list = (Array.isArray(recentBacknumbers) ? recentBacknumbers : [])
    .filter(bn => bn && bn.date && String(bn.date) < curDate)
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
    .slice(0, limit);

  return list.map(bn => {
    const sTitle = String((bn.sasuga && bn.sasuga.title) || '').trim();
    const p1 = (bn.sasuga && Array.isArray(bn.sasuga.panels) && bn.sasuga.panels[0]) || null;
    const p1Line = p1 ? String(p1.speakerA || p1.speakerB || '').replace(/\s+/g, ' ').trim().slice(0, 42) : '';
    const colLine = String((bn.column && bn.column.body) || '').replace(/\s+/g, ' ').trim().slice(0, 42);
    const parts = [];
    if (sTitle || p1Line) parts.push(`流石兄弟${sTitle}${p1Line ? `(${p1Line})` : ''}`);
    if (colLine) parts.push(`天声モナ語「${colLine}」`);
    return `- ${bn.date}: ${parts.join('／')}`;
  }).filter(line => !line.endsWith(': '));
}

function mtGenerateDailyEdition(jstDate, ctx, budgetCtx) {
  const fallback = mtBuildFallbackDailyEdition(jstDate, ctx);
  const pickedHist = mtPickMonacoinHistoryForDate(jstDate);
  try {
    const refMs = Date.parse(`${jstDate}T23:59:59+09:00`) || Date.now();
    let talkTitles = mtFormatFreshDailyItems(ctx.monatalk, refMs, { maxAgeDays: 5, limit: 3 });
    const webOtherPool = []
      .concat(ctx.nistaBlogRecent || [])
      .concat(ctx.monaledge || [])
      .concat(ctx.monaTools || [])
      .concat(ctx.noteJungjung || [])
      .concat(ctx.youtube || [])
      .concat(ctx.monadomWiki || []);
    const webOtherTitles = mtFormatFreshDailyItems(webOtherPool, refMs, { maxAgeDays: 5, limit: 5 });
    const chayaTitles = mtFormatFreshDailyItems(ctx.monachaya, refMs, { maxAgeDays: 5, limit: 3, stripPostCount: true });
    const dropTitles = mtFormatFreshDailyItems(ctx.drops, refMs, { maxAgeDays: 5, limit: 3 });
    let cardTitles = mtFormatFreshDailyItems(ctx.monacards, refMs, { maxAgeDays: 5, limit: 3 });
    const marketTitles = mtFormatFreshDailyItems(
      [].concat(ctx.monacotto || []).concat(ctx.monacharat || []),
      refMs,
      { maxAgeDays: 5, limit: 3 }
    );
    const duelTitle = (ctx.duel && ctx.duel.title) || 'なし';
    const blockH = (ctx.network && ctx.network.blockHeight) || '-';

    // 極端な閑散日（全ソースで直近5日以内の新着がゼロ）のみ日付なしフォールバックを少し補う
    if (!talkTitles && !webOtherTitles && !chayaTitles && !dropTitles && !cardTitles && !marketTitles) {
      talkTitles = (ctx.monatalk || []).slice(0, 2).map(x => x.title).join(' / ');
      cardTitles = (ctx.monacards || []).slice(0, 2).map(x => x.title).join(' / ');
    }

    const avoidLines = mtFormatRecentDailyAvoidLines(jstDate, ctx.recentBacknumbers, 5);
    const daySeed = Number(jstDate.replace(/-/g, '')) || 1;
    const focusThemes = [
      'Web記事・創作・動画（もなとーく／にすた史料編纂局／モナレッジ／MonaTools／note／YouTube等）',
      'モナ茶屋の掲示板スレッドやオンチェーンの動き',
      'モナカード界隈（新着Monacard／モナカード配布所／もなこっと／モナキャラット）',
      'モナダム対戦・Wiki更新・ブロックチェーン界隈の日常'
    ];
    const todayFocusTheme = focusThemes[daySeed % focusThemes.length];

    const brotherStyles = [
      'おだて共犯オチ（例：「さすが兄者、秒で解決だな。」「これもう実質プロだろ俺ら。」）',
      '冷静ツッコミオチ（例：「……いや、1ミリも中身読んでなくね？」「それただの言い換えだろ。」）',
      'FMV・脱力肯定オチ（例：「やっぱFMVの性能が違いすぎるわ。」「雰囲気だけなら満点だな。」）',
      '弟から先に話しかけるフリ（1コマ目は first:"b"）→兄の斜め上回答→弟の呆れ締め（例：「それで済むなら苦労しねえよな。」）',
      '謎の達観オチ（例：「俺らの知性、時代がまだ追いついてないな。」「まあ、気持ちは分かるぜ。」）',
      '王道リスペクトオチ（例：「流石だよな俺ら。」「やっぱ俺らに任せときゃ安心だな。」）'
    ];
    const todayBrotherStyle = brotherStyles[daySeed % brotherStyles.length];

    const promptLines = [
      'あなたはモナコイン情報紙「The Monacoinic Times（モナコイニック・タイムズ）」の朝刊編集長です。',
      `本日(${jstDate})の実データをもとに、以下の日替わり新聞コーナーをJSONのみで生成してください。`,
      '共通重要ルール: 直近数日間で既に扱った出来事・同じ記事・似た巻タイトルの再利用・焼き直しは厳禁。必ず別の新鮮な話題（公開日が新しいもの）を主役に選ぶこと。',
      `本日の優先テーマ候補: 「${todayFocusTheme}」（この枠に未採用の新着があれば優先し、無ければ他カテゴリの未採用新着を採用）`,
      '1) weather: 界隈の活気を表す天気予報（iconは ☀️/⛅/🌤️/🌧️ のいずれか、labelは10字以内、commentは55字以内）',
      '2) column: 朝日新聞「天声人語」風の「天声モナ語」（220〜280字、段落区切りに「▼」を2回使用、季節感＋本日の話題＋余韻のある結び。直近と別の新着話題を選び、記事タイトルやカード名を途中で文字数ブツ切りにせず、全文を自然に収めるか意味の通る自然な言い換えで表現すること）',
      `3) sasuga: 2ch発祥のAAキャラ「流石兄弟（左の兄者（ ´_ゝ\`）はFMVパソコンを操作するゆるいボケ・知ったかぶり役で「ふーん」「OK、〇〇ゲット」口調、右の弟者（´<_｀ ）は隣から覗き込むツッコミ兼相槌役）」の【2コマ漫画】（panelsは必ず要素2つ：1コマ目＝本日の話題へのフリと掛け合い、2コマ目＝脱力オチ。firstは "a" または "b"、moodA/moodBは happy|surprised|smug|excited|sweat から1コマ目と2コマ目で表情が変化するよう選ぶ。各セリフは40字以内。記事タイトルを途中でブツ切り省略するのは厳禁で、全文または自然な短い言い換えにすること。重要：直近の既出ネタと重複させず、弟者のオチを毎回「流石だよな俺ら。」に固定せず、本日は「${todayBrotherStyle}」のノリで自然なバリエーションにする）`
    ];
    if (pickedHist) {
      promptLines.push('4) history: 「今日は何の日（モナコイン史）」記念日限定ミニコラム（下記の史実メモだけを根拠に、創作や嘘の年号を足さず、新聞の回顧録風に温かく120〜160字で綴る）');
      promptLines.push('形式: {"weather":{"icon":"☀️","label":"","comment":""},"column":{"title":"天声モナ語","body":""},"sasuga":{"title":"「〜の巻」","panels":[{"first":"a","moodA":"happy","moodB":"surprised","speakerA":"","speakerB":""},{"first":"a","moodA":"smug","moodB":"sweat","speakerA":"","speakerB":""}]},"history":{"body":""}}');
    } else {
      promptLines.push('形式: {"weather":{"icon":"☀️","label":"","comment":""},"column":{"title":"天声モナ語","body":""},"sasuga":{"title":"「〜の巻」","panels":[{"first":"a","moodA":"happy","moodB":"surprised","speakerA":"","speakerB":""},{"first":"a","moodA":"smug","moodB":"sweat","speakerA":"","speakerB":""}]}}');
    }
    if (avoidLines.length) {
      promptLines.push('--- 直近の既出ネタ（重複・焼き直し厳禁） ---', ...avoidLines);
    }
    promptLines.push(
      `--- 本日の実データ (${jstDate}・直近5日以内の新着優先) ---`,
      `最新ブロック: #${blockH}`,
      `もなとーく新着: ${talkTitles || 'なし'}`,
      `その他Web/動画/Wiki新着: ${webOtherTitles || 'なし'}`,
      `モナ茶屋アクティブスレ: ${chayaTitles || 'なし'}`,
      `モナカード配布所新着: ${dropTitles || 'なし'}`,
      `新着Monacard: ${cardTitles || 'なし'}`,
      `もなこっと/モナキャラット: ${marketTitles || 'なし'}`,
      `モナダム注目戦: ${duelTitle}`
    );
    if (pickedHist) {
      promptLines.push(
        '--- 本日のモナコイン史・記念日メモ（事実厳守） ---',
        `時期: ${pickedHist.era} / 題材: ${pickedHist.title} / 事実: ${pickedHist.fact}`
      );
    }
    const prompt = promptLines.join('\n');

    const text = mtCallGeminiText(prompt, { jsonMode: true, logTag: 'gemini_daily_error', budgetCtx });
    if (!text) return fallback;
    const parsed = JSON.parse(text || '{}');
    if (!parsed.weather || !parsed.column || !parsed.sasuga || !Array.isArray(parsed.sasuga.panels) || parsed.sasuga.panels.length < 1) {
      return fallback;
    }
    return {
      date: jstDate,
      version: MT_SNAPSHOT_VERSION,
      usedAI: true,
      weather: {
        icon: String(parsed.weather.icon || fallback.weather.icon),
        label: String(parsed.weather.label || fallback.weather.label),
        comment: String(parsed.weather.comment || fallback.weather.comment)
      },
      column: {
        title: String(parsed.column.title || '天声モナ語'),
        body: String(parsed.column.body || fallback.column.body)
      },
      sasuga: {
        title: String(parsed.sasuga.title || fallback.sasuga.title),
        panels: parsed.sasuga.panels.slice(0, 2).map((p, idx) => ({
          first: p.first === 'b' ? 'b' : 'a',
          moodA: String(p.moodA || (idx === 0 ? 'happy' : 'smug')),
          moodB: String(p.moodB || (idx === 0 ? 'surprised' : 'sweat')),
          speakerA: String(p.speakerA || ''),
          speakerB: String(p.speakerB || (idx === 0 ? 'へぇ、それで？' : 'まあ、雰囲気は掴んだしな。'))
        }))
      },
      history: pickedHist
        ? {
            era: pickedHist.era,
            title: pickedHist.title,
            body: String((parsed.history && parsed.history.body) || pickedHist.fact).trim(),
            url: pickedHist.url,
            sourceLabel: pickedHist.sourceLabel
          }
        : null,
      monameshi: pickedHist ? null : mtPickMonameshiCornerForDate(jstDate, ctx)
    };
  } catch (err) {
    mtAppendLog('gemini_daily_error', String(err.message || err));
    return fallback;
  }
}

// 30分〜1時間トリガーでも単独実行できるスナップショット事前生成関数
function refreshPortalSnapshot(options) {
  const opts = options || {};
  const skipRepairs = opts.skipRepairs === true;
  const ownBudget = !opts.budgetCtx;
  const snapBudget = opts.budgetCtx || mtCreateRunBudget(MT_CRAWL_BUDGET_MS, 'refreshPortalSnapshot', { maxAiCalls: 4 });
  const tSnapStart = snapBudget.nowFn();

  if (!skipRepairs) {
    // スナップショット単独実行時のみ「無題」行修復と旧モナ茶屋行クリーンアップを実施（runCrawlAndSummarize経由の二重実行を防止）
    try {
      mtRepairUntitledSheetRows({ budgetCtx: snapBudget });
    } catch (err) {
      mtAppendLog('repair_untitled_error', String(err.message || err));
    }
    try {
      mtRemoveLegacyMonachayaSheetRows();
    } catch (err) {
      mtAppendLog('monachaya_cleanup_error', String(err.message || err));
    }
  }
  const nowIso = new Date().toISOString();
  const jstDate = mtGetJstDateString(new Date());
  const network = mtFetchMpchainNetwork();
  const prevOnchain = mtReadSnapshotFromSheet('onchain_feed');
  const mbEvents = mtFetchMonapablockOnchainEvents(24);
  let onchainItems = mbEvents;
  if (!onchainItems.length) {
    // Monapablock 取得失敗時のみ mpchain 差分スキャンへフォールバック
    const prevLastTx = Number((prevOnchain && prevOnchain.lastTxIndex) || 0);
    const scanCount = (prevLastTx > 0 && network && network.txIndex > prevLastTx)
      ? Math.min(30, network.txIndex - prevLastTx)
      : 25;
    const freshOnchain = scanCount > 0 ? mtFetchOnchainEvents(12, network, scanCount) : [];
    const onchainCutoff = Date.now() - 7 * 86400 * 1000;
    const mergedMap = {};
    const merged = [];
    for (const ev of freshOnchain.concat((prevOnchain && Array.isArray(prevOnchain.items)) ? prevOnchain.items : [])) {
      if (!ev || !ev.url) continue;
      const t = ev.publishedAt ? new Date(ev.publishedAt).getTime() : Date.now();
      if (!isNaN(t) && t < onchainCutoff) continue;
      if (mergedMap[ev.url]) continue;
      mergedMap[ev.url] = true;
      merged.push(ev);
    }
    merged.sort((a, b) => new Date(b.publishedAt || 0).getTime() - new Date(a.publishedAt || 0).getTime());
    onchainItems = merged.slice(0, 20);
  }
  const aiSummary = mtSummarizeOnchainWithGemini(network, onchainItems, snapBudget);
  const onchainDigest = {
    updatedAt: nowIso,
    blockHeight: (network && network.blockHeight) || null,
    txIndex: (network && network.txIndex) || null,
    unconfirmedMona: (network && network.unconfirmedMona) || 0,
    unconfirmedXmp: (network && network.unconfirmedXmp) || 0,
    eventCount: onchainItems.length,
    summary: aiSummary
  };

  const monadomDuels = mtFetchMonadomDuels(10);
  const monadomCards = mtFetchMonadomOfficialCards(10);
  const prevFront = mtReadSnapshotFromSheet('front_extras');
  const prevSpot = prevFront && prevFront.monadomSpotlight;
  const latestDuel = monadomDuels.length ? monadomDuels[0] : null;
  // 前回と同じ試合かつAI執筆済みならGeminiを再実行せず再利用してAIリソースを節約
  const monadomSpotlight = latestDuel
    ? (prevSpot && prevSpot.url === latestDuel.url && prevSpot.sportsHeadline && prevSpot.usedAI ? prevSpot : mtWriteSportsArticleForDuel(latestDuel, snapBudget))
    : null;
  const recentMonacards = mtFetchRecentMonacards(12);
  const monacardDrops = mtFetchMonacardDrops(12, snapBudget);
  const featuredDrops = monacardDrops.slice(0, 3);
  const monacottoListings = mtFetchMonacottoNewListings(12);
  const monacharatRecent = mtFetchMonacharatRecent(6);
  const chronicleNews = mtFetchChronicleNews(30);
  const monatalkNews = mtFetchMonatalkNews(30);
  const monachayaNews = mtFetchMonachayaNews(30);
  const vippoolNews = mtFetchVippoolNews(30);
  const featuredUpdates = monatalkNews.concat(chronicleNews, monachayaNews, vippoolNews)
    .sort((a, b) => new Date(b.publishedAt || 0).getTime() - new Date(a.publishedAt || 0).getTime())
    .slice(0, 10);
  const prevPosMap = (prevFront && prevFront.monachayaPosMap) || {};
  const prevChayaItems = (prevFront && Array.isArray(prevFront.featuredMonachaya)) ? prevFront.featuredMonachaya : [];
  const chayaData = mtFetchMonachayaActiveThreads(8, prevPosMap, prevChayaItems);
  const monatalkArticles = mtFetchMonatalkArticles(6);
  const nistaBlogAll = mtFetchNistaBlogArticles(50, { includeAllYears: true });
  const nistaBlogArticles = nistaBlogAll.filter(x => mtIsFrom2026(x.publishedAt)).slice(0, 10);
  const monaledgeArticles = mtFetchMonaledgeArticles(6);
  const monadomWikiUpdates = mtFetchMonadomWikiUpdates(6);
  const noteJungjungArticles = mtFetchNoteJungjungArticles(6);
  const youtubeVideos = mtFetchYoutubeChannelVideos('UCiRq9yOXxVYyIIHmSojDJMw', 'ちょめじ（YouTube）', 5);
  const monaToolsArticles = mtFetchMonaToolsArticles(6);

  // 総合面向けもなこっとピックアップ（販売中1件＋最新もう1件/完売ニュース優先で最大2件）
  const onSaleFirst = monacottoListings.filter(x => !x.soldOut).slice(0, 1);
  const soldOutFirst = monacottoListings.filter(x => x.soldOut).slice(0, 1);
  const featuredMonacotto = [];
  const seenCotto = new Set();
  for (const cand of onSaleFirst.concat(soldOutFirst, monacottoListings)) {
    const key = String(cand.url || '') + '#' + String(cand.title || '');
    if (seenCotto.has(key)) continue;
    seenCotto.add(key);
    featuredMonacotto.push(cand);
    if (featuredMonacotto.length >= 2) break;
  }

  // 複数サイトにまたがる同趣旨の記事を話題クラスタリング（AI＋ルール併用・前回同一候補ならキャッシュ再利用）
  const sheetSiteRecent = mtReadItemsSheet().filter(i => i.type === 'site').slice(0, 8);
  const clusterCandidates = monatalkArticles
    .concat(chayaData.items, nistaBlogArticles, monaledgeArticles, noteJungjungArticles, youtubeVideos, monaToolsArticles, monadomWikiUpdates, sheetSiteRecent, featuredDrops, featuredMonacotto, monacharatRecent.slice(0, 2));
  const clusterResult = mtClusterRelatedArticles(clusterCandidates, prevFront, snapBudget);

  // 日替わり朝刊コーナー（JST日付が変わった1回目だけ生成。同日内でAI執筆済み＋2コマ化済みなら既存を再利用）
  const prevDaily = mtReadSnapshotFromSheet('daily_edition');
  const hasTodayAnniv = Boolean(mtPickMonacoinHistoryForDate(jstDate));
  let recentBacknumbers = [];
  try {
    recentBacknumbers = mtReadBacknumbers(7);
  } catch (_) {}
  const dailyCtx = {
    network,
    monatalk: monatalkArticles,
    nistaBlog: nistaBlogAll,
    nistaBlogRecent: nistaBlogArticles,
    monachaya: chayaData.items,
    monacards: recentMonacards,
    drops: monacardDrops,
    monacotto: monacottoListings,
    monacharat: monacharatRecent,
    monaledge: monaledgeArticles,
    monadomWiki: monadomWikiUpdates,
    noteJungjung: noteJungjungArticles,
    youtube: youtubeVideos,
    monaTools: monaToolsArticles,
    recentBacknumbers,
    duels: monadomDuels,
    duel: monadomSpotlight || monadomDuels[0] || null
  };
  let dailyEdition = (
    prevDaily &&
    prevDaily.date === jstDate &&
    prevDaily.usedAI &&
    (!hasTodayAnniv || prevDaily.history) &&
    prevDaily.sasuga &&
    Array.isArray(prevDaily.sasuga.panels) &&
    prevDaily.sasuga.panels.length === 2
  )
    ? prevDaily
    : mtGenerateDailyEdition(jstDate, dailyCtx, snapBudget);
  // 同日キャッシュ再利用時も、もなめし枠（シート追記・もなとーく連載新着）はAI消費なしで最新を反映し、非記念日の旧history残留を防ぐ
  if (dailyEdition) {
    dailyEdition = Object.assign({}, dailyEdition, {
      version: MT_SNAPSHOT_VERSION,
      history: hasTodayAnniv ? (dailyEdition.history || null) : null,
      monameshi: hasTodayAnniv ? null : mtPickMonameshiCornerForDate(jstDate, dailyCtx)
    });
  }
  const latestMonameshiStory = mtBuildLatestMonameshiTeaser(monatalkArticles, jstDate, nistaBlogAll);

  const payloads = {
    front_extras: {
      ok: true,
      version: MT_SNAPSHOT_VERSION,
      updatedAt: nowIso,
      onchainDigest,
      monadomSpotlight,
      featuredMonacards: recentMonacards.filter(c => c.type === 'monacard').slice(0, 3),
      featuredDrops,
      featuredMonacotto,
      featuredMonacharat: monacharatRecent.slice(0, 2),
      featuredOnchain: onchainItems.slice(0, 3),
      featuredMonachaya: chayaData.items,
      featuredMonatalk: monatalkArticles,
      featuredNistaBlog: nistaBlogArticles,
      featuredMonaledge: monaledgeArticles,
      featuredMonadomWiki: monadomWikiUpdates,
      featuredNoteJungjung: noteJungjungArticles,
      featuredYoutube: youtubeVideos,
      featuredMonaTools: monaToolsArticles,
      featuredChronicle: chronicleNews.slice(0, 3),
      featuredUpdates,
      topicClusters: clusterResult.clusters,
      topicClusterSig: clusterResult.sig,
      latestMonameshiStory,
      monachayaPosMap: chayaData.posMap
    },
    daily_edition: dailyEdition,
    onchain_feed: {
      ok: true,
      version: MT_SNAPSHOT_VERSION,
      updatedAt: nowIso,
      lastTxIndex: (network && network.txIndex) || Number((prevOnchain && prevOnchain.lastTxIndex) || 0),
      network,
      aiSummary,
      count: onchainItems.length,
      items: onchainItems
    },
    monadom_feed: {
      ok: true,
      version: MT_SNAPSHOT_VERSION,
      updatedAt: nowIso,
      duels: monadomDuels,
      cards: monadomCards,
      wikiUpdates: monadomWikiUpdates
    },
    monacard_feed: {
      ok: true,
      version: MT_SNAPSHOT_VERSION,
      updatedAt: nowIso,
      count: recentMonacards.length,
      items: recentMonacards,
      drops: monacardDrops,
      monacotto: monacottoListings,
      monacharat: monacharatRecent
    }
  };

  mtWriteSnapshotsToSheet(payloads, nowIso);
  // バックナンバーシートへ当日の朝刊（天気予報・流石兄弟・天声モナ語）を保存
  try {
    mtSaveBacknumber(dailyEdition);
  } catch (err) {
    mtAppendLog('backnumber_error', String(err.message || err));
  }
  // 管理者向け集計シート（admin_summary）を最新化（非公開・スプレッドシート内のみ）
  try {
    mtUpdateAdminSummarySheet();
  } catch (err) {
    mtAppendLog('admin_summary_error', String(err.message || err));
  }
  mtAppendLog('refreshPortalSnapshot', `onchain=${onchainItems.length}, duels=${monadomDuels.length}, cards=${recentMonacards.length}, ms=${snapBudget.nowFn() - tSnapStart}${ownBudget ? ', slowFetches=' + snapBudget.slowFetches.length : ''}`);
  return payloads;
}

function mtFormatSheetDateKey(val) {
  if (val instanceof Date && !isNaN(val.getTime())) {
    return Utilities.formatDate(val, 'Asia/Tokyo', 'yyyy-MM-dd');
  }
  const s = String(val || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  if (!isNaN(d.getTime())) return Utilities.formatDate(d, 'Asia/Tokyo', 'yyyy-MM-dd');
  return s;
}

function mtIncrementDailyMetric(field) {
  try {
    const jstDate = mtGetJstDateString(new Date());
    const props = PropertiesService.getScriptProperties();
    const raw = props.getProperty('MT_DAILY_METRICS') || '{}';
    let map = {};
    try {
      map = JSON.parse(raw) || {};
    } catch (_) {
      map = {};
    }
    if (!map[jstDate] || typeof map[jstDate] !== 'object') {
      map[jstDate] = { feedPv: 0, storyViews: 0 };
    }
    map[jstDate][field] = Number(map[jstDate][field] || 0) + 1;
    // 直近90日分のみ保持してプロパティ肥大化を防ぐ
    const keys = Object.keys(map).sort();
    if (keys.length > 90) {
      for (const oldKey of keys.slice(0, keys.length - 90)) {
        delete map[oldKey];
      }
    }
    props.setProperty('MT_DAILY_METRICS', JSON.stringify(map));
  } catch (_) {}
}

function mtReadDailyMetrics() {
  try {
    const raw = PropertiesService.getScriptProperties().getProperty('MT_DAILY_METRICS') || '{}';
    const parsed = JSON.parse(raw);
    return (parsed && typeof parsed === 'object') ? parsed : {};
  } catch (_) {
    return {};
  }
}

function mtUpdateAdminSummarySheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) return;
  let sheet = ss.getSheetByName(MT_SHEETS.admin_summary);
  if (!sheet) {
    try {
      sheet = ss.insertSheet(MT_SHEETS.admin_summary);
    } catch (_) {
      sheet = ss.getSheetByName(MT_SHEETS.admin_summary);
    }
  }
  if (!sheet) return;

  const readerSheet = ss.getSheetByName(MT_SHEETS.reader_stats);
  const dailyMetrics = mtReadDailyMetrics();
  const todayStr = mtGetJstDateString(new Date());
  const nowStr = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss') + ' JST';

  const byDate = {};
  const byReader = {};
  if (readerSheet) {
    const rows = readerSheet.getDataRange().getValues();
    for (let r = 1; r < rows.length; r++) {
      const d = mtFormatSheetDateKey(rows[r][0]);
      const aid = String(rows[r][1] || '').trim();
      const hits = Math.max(1, Number(rows[r][2] || 1));
      const lastSeen = String(rows[r][3] || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !aid) continue;

      if (!byDate[d]) byDate[d] = { uu: 0, hits: 0, readers: [] };
      byDate[d].uu += 1;
      byDate[d].hits += hits;
      byDate[d].readers.push(aid);

      if (!byReader[aid]) byReader[aid] = { days: {}, hits: 0, lastSeen: '' };
      byReader[aid].days[d] = true;
      byReader[aid].hits += hits;
      if (lastSeen > byReader[aid].lastSeen) byReader[aid].lastSeen = lastSeen;
    }
  }

  const readerIds = Object.keys(byReader);
  const totalUniqueReaders = readerIds.length;
  const repeatReaders = readerIds.filter(id => Object.keys(byReader[id].days).length >= 2).length;
  const todayReaderStat = byDate[todayStr] || { uu: 0, hits: 0 };
  const todayMetric = dailyMetrics[todayStr] || { feedPv: 0, storyViews: 0 };

  const allDatesSet = {};
  Object.keys(byDate).forEach(d => { allDatesSet[d] = true; });
  Object.keys(dailyMetrics).forEach(d => { allDatesSet[d] = true; });
  allDatesSet[todayStr] = true;
  const sortedDates = Object.keys(allDatesSet).sort((a, b) => b.localeCompare(a)).slice(0, 30);

  const output = [];
  output.push(['The Monacoinic Times 管理者サマリー（非公開シート）', '最終更新: ' + nowStr, '', '', '', '']);
  output.push(['指標', '数値', 'メモ', '', '', '']);
  output.push(['累計ログイン読者数（匿名UU）', totalUniqueReaders, '生アドレスは非保存・匿名ハッシュで一意集計', '', '', '']);
  output.push(['リピーター読者数（2日以上訪問）', repeatReaders, '複数日にまたがってログイン訪問した読者', '', '', '']);
  output.push(['本日のログイン読者数（UU）', todayReaderStat.uu, todayStr, '', '', '']);
  output.push(['本日のログイン訪問回数', todayReaderStat.hits, '60秒以内の連打は除外', '', '', '']);
  output.push(['本日の紙面アクセス数（未ログイン含む）', Number(todayMetric.feedPv || 0), 'action=feed 呼び出し回数', '', '', '']);
  output.push(['本日の連載小説閲覧数', Number(todayMetric.storyViews || 0), 'action=monameshi_story 認証通過回数', '', '', '']);
  output.push(['', '', '', '', '', '']);
  output.push(['■ 日別推移（直近30日）', '', '', '', '', '']);
  output.push(['日付', '紙面アクセス(未ログイン含む)', 'ログインUU(人)', 'ログイン訪問回数', '小説閲覧数', 'うちリピーター(人)']);

  for (const d of sortedDates) {
    const rStat = byDate[d] || { uu: 0, hits: 0, readers: [] };
    const mStat = dailyMetrics[d] || { feedPv: 0, storyViews: 0 };
    const repCount = (rStat.readers || []).filter(id => Object.keys(byReader[id].days).length >= 2).length;
    output.push([d, Number(mStat.feedPv || 0), rStat.uu, rStat.hits, Number(mStat.storyViews || 0), repCount]);
  }

  output.push(['', '', '', '', '', '']);
  output.push(['■ 読者別リピート状況（匿名ID・上位20名）', '', '', '', '', '']);
  output.push(['匿名読者ID', '訪問日数', '累計訪問回数', '読者ランク', '最終訪問日時', '']);

  const readerRows = readerIds
    .map(id => {
      const daysCount = Object.keys(byReader[id].days).length;
      const rank = daysCount >= 20 ? '固定ハンドル級' : (daysCount >= 7 ? '常連' : (daysCount >= 3 ? '住民' : '新参'));
      return { id, daysCount, hits: byReader[id].hits, rank, lastSeen: byReader[id].lastSeen };
    })
    .sort((a, b) => (b.daysCount - a.daysCount) || (b.hits - a.hits))
    .slice(0, 20);

  for (const rr of readerRows) {
    output.push([rr.id, rr.daysCount, rr.hits, rr.rank, rr.lastSeen, '']);
  }

  sheet.clearContents();
  sheet.getRange(1, 1, output.length, 6).setValues(output);
  // 日付列がDate変換されないようテキスト指定
  if (sortedDates.length > 0) {
    sheet.getRange(12, 1, sortedDates.length, 1).setNumberFormat('@');
  }
}

function mtGetOrCreateReaderSalt() {
  const props = PropertiesService.getScriptProperties();
  let salt = props.getProperty('READER_HASH_SALT');
  if (!salt) {
    salt = Utilities.getUuid() + '-' + String(Date.now());
    props.setProperty('READER_HASH_SALT', salt);
  }
  return salt;
}

function mtHashReaderAddress(address) {
  const salt = mtGetOrCreateReaderSalt();
  const raw = String(address || '').trim() + '::' + salt;
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, raw, Utilities.Charset.UTF_8);
  return digest
    .map(b => ('0' + ((b + 256) % 256).toString(16)).slice(-2))
    .join('')
    .slice(0, 16);
}

function mtRecordReaderVisit(address) {
  const anonId = mtHashReaderAddress(address);
  const jstDate = mtGetJstDateString(new Date());
  const nowIso = new Date().toISOString();

  // 短時間（60秒以内）の連続F5連打によるhits水増しを防止
  const cache = CacheService.getScriptCache();
  const throttleKey = `reader_hit_${jstDate}_${anonId}`;
  if (cache.get(throttleKey)) {
    return anonId;
  }

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(MT_SHEETS.reader_stats);
  if (!sheet) {
    sheet = ss.insertSheet(MT_SHEETS.reader_stats);
    sheet.getRange(1, 1, 1, 4).setValues([['date', 'anon_id', 'hits', 'last_seen']]);
  }

  const rows = sheet.getDataRange().getValues();
  let foundRow = -1;
  let currentHits = 0;
  for (let r = rows.length - 1; r >= 1; r--) {
    const rowDate = mtFormatSheetDateKey(rows[r][0]);
    if (rowDate === jstDate && String(rows[r][1] || '').trim() === anonId) {
      foundRow = r + 1;
      currentHits = Number(rows[r][2] || 0);
      break;
    }
  }

  if (foundRow > 0) {
    sheet.getRange(foundRow, 3, 1, 2).setValues([[currentHits + 1, nowIso]]);
  } else {
    const nextRow = sheet.getLastRow() + 1;
    sheet.getRange(nextRow, 1).setNumberFormat('@');
    sheet.getRange(nextRow, 1, 1, 4).setValues([[jstDate, anonId, 1, nowIso]]);
  }

  cache.put(throttleKey, '1', 60);
  cache.remove('reader_heatmap_v1_84');
  return anonId;
}

function mtComputeActivityScore(uniqueReaders, totalHits) {
  const u = Number(uniqueReaders || 0);
  const h = Number(totalHits || 0);
  if (u <= 0 && h <= 0) return 0;
  return u * 2 + Math.min(u * 4, h);
}

function mtComputeActivityLevel(uniqueReaders, totalHits, baseline) {
  const score = mtComputeActivityScore(uniqueReaders, totalHits);
  if (score <= 0) return 0;
  const base = Number(baseline || 0);
  // 読者数が伸びて直近30日稼働平均が下限(17)を超えたら相対スケールへ自動移行
  if (base > 17) {
    if (score <= base * 0.30) return 1;
    if (score <= base * 0.80) return 2;
    if (score <= base * 1.65) return 3;
    return 4;
  }
  if (score <= 4) return 1;
  if (score <= 12) return 2;
  if (score <= 28) return 3;
  return 4;
}

function mtBuildReaderHeatmap(daysCount, viewerAnonId) {
  const totalDays = Math.max(7, Math.min(140, Number(daysCount) || 84));
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(MT_SHEETS.reader_stats);

  const byDate = {};
  const myDateSet = {};
  if (sheet) {
    const rows = sheet.getDataRange().getValues();
    for (let r = 1; r < rows.length; r++) {
      const d = mtFormatSheetDateKey(rows[r][0]);
      const aid = String(rows[r][1] || '').trim();
      const hits = Number(rows[r][2] || 1);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !aid) continue;
      if (!byDate[d]) byDate[d] = { u: 0, h: 0 };
      byDate[d].u += 1;
      byDate[d].h += Math.max(1, hits);
      if (viewerAnonId && aid === viewerAnonId) {
        myDateSet[d] = true;
      }
    }
  }

  // JST基準で過去 totalDays 日分の配列を生成（古い→新しい順）
  // 直近30日の稼働日平均スコアから基準値(baseline)を自動算出し、レベル4飽和を防止
  const now = new Date();
  const todayStr = mtGetJstDateString(now);
  const recentWindow = Math.min(30, totalDays);
  const recentScores = [];
  for (let i = recentWindow - 1; i >= 0; i--) {
    const dt = new Date(now.getTime() - i * 86400 * 1000);
    const stat = byDate[mtGetJstDateString(dt)];
    if (!stat) continue;
    const sc = mtComputeActivityScore(stat.u, stat.h);
    if (sc > 0) recentScores.push(sc);
  }
  const avgRecentScore = recentScores.length
    ? recentScores.reduce((acc, v) => acc + v, 0) / recentScores.length
    : 0;
  const baseline = recentScores.length >= 5 ? Math.max(17, avgRecentScore) : 17;

  const days = [];
  for (let i = totalDays - 1; i >= 0; i--) {
    const dt = new Date(now.getTime() - i * 86400 * 1000);
    const key = mtGetJstDateString(dt);
    const stat = byDate[key];
    days.push({
      date: key,
      level: stat ? mtComputeActivityLevel(stat.u, stat.h, baseline) : 0
    });
  }

  const todayStat = byDate[todayStr];
  const todayLevel = todayStat ? mtComputeActivityLevel(todayStat.u, todayStat.h, baseline) : 0;
  const myDates = Object.keys(myDateSet).sort();
  const myDaysCount = myDates.length;
  let rankLabel = '';
  if (viewerAnonId) {
    if (myDaysCount >= 30) rankLabel = '固定ハンドル級';
    else if (myDaysCount >= 10) rankLabel = '常連';
    else if (myDaysCount >= 3) rankLabel = '住民';
    else if (myDaysCount >= 1) rankLabel = '新参';
  }

  return {
    today: todayStr,
    todayLevel,
    days,
    myDates,
    rankLabel
  };
}

function mtGetReaderHeatmapCached(daysCount) {
  const n = Number(daysCount) || 84;
  const cache = CacheService.getScriptCache();
  const key = `reader_heatmap_v1_${n}`;
  const cached = cache.get(key);
  if (cached) {
    try {
      return JSON.parse(cached);
    } catch (_) {}
  }
  const hm = mtBuildReaderHeatmap(n, '');
  try {
    cache.put(key, JSON.stringify(hm), 120);
  } catch (_) {}
  return hm;
}

// ============================================================
// モナ番組表（モナダム試合・ライブ配信の予定登録／案A＋7日以上ログイン実績ルール）
// ============================================================
const MT_EVENT_CACHE_KEY = 'live_events_v1';
const MT_EVENT_CACHE_TTL_SEC = 300;
const MT_EVENT_MIN_LOGIN_DAYS_AUTO_APPROVE = 7;
const MT_EVENT_MIN_HELD_ASSETS_AUTO_APPROVE = 5;
const MT_EVENT_HELD_CACHE_TTL_SEC = 600;
const MT_EVENT_MAX_PER_DAY = 3;
const MT_EVENT_MAX_FUTURE_DAYS = 60;
const MT_EVENT_DEFAULT_DURATION_MS = 3 * 3600 * 1000;
const MT_EVENT_MAX_DURATION_MS = 12 * 3600 * 1000;
const MT_EVENT_MAX_REPEAT_WEEKS = 13;
const MT_EVENT_MAX_REPEAT_DAYS = 93;
const MT_EVENT_NG_CACHE_KEY = 'event_ng_words_v1';
const MT_EVENT_NG_CACHE_TTL_SEC = 300;
const MT_EVENT_NG_HEADERS = ['word', 'enabled', 'note'];
const MT_DEFAULT_EVENT_NG_WORDS = [
  ['シードフレーズ', true, 'ウォレット詐欺対策'],
  ['秘密鍵', true, 'ウォレット詐欺対策'],
  ['リカバリーフレーズ', true, 'ウォレット詐欺対策'],
  ['seed phrase', true, 'ウォレット詐欺対策'],
  ['private key', true, 'ウォレット詐欺対策'],
  ['ウォレット接続で受け取り', true, 'ドレイナー詐欺対策'],
  ['確実に儲かる', true, '投資詐欺対策'],
  ['元本保証', true, '投資詐欺対策'],
  ['必ず稼げる', true, '投資詐欺対策'],
  ['闇バイト', true, '違法勧誘対策'],
  ['裏バイト', true, '違法勧誘対策'],
  ['オンラインカジノ', true, '違法勧誘対策'],
  ['パパ活', true, '出会いスパム対策'],
  ['援交', true, '出会いスパム対策']
];
const MT_EVENT_HEADERS = [
  'id', 'status', 'category', 'title', 'start_at', 'end_at',
  'organizer', 'url', 'note', 'submitter_hash', 'created_at',
  'recurrence', 'repeat_until'
];
const MT_EVENT_INTEREST_HEADERS = [
  'event_id', 'occurrence_key', 'anon_id', 'icon_hex', 'role_class', 'rank', 'created_at'
];
const MT_EVENT_INTEREST_MAX_RETURN = 30;
const MT_EVENT_INTEREST_CLEANUP_DAYS = 30;
const MT_EVENT_INTEREST_VALID_RANKS = ['STANDARD', 'BRONZE', 'SILVER', 'GOLD'];
const MT_EVENT_CATEGORIES = ['monadom', 'live', 'event'];
const MT_EVENT_ALLOWED_DOMAINS = [
  'youtube.com',
  'youtu.be',
  'twitcasting.tv',
  'twitch.tv',
  'x.com',
  'twitter.com',
  'live.nicovideo.jp',
  'nicovideo.jp',
  'monatoka.com',
  'monachaya.party',
  'monatalk.com',
  'n-ista.org',
  'monaledge.com',
  'card.mona.jp',
  'monaparty.me',
  'wikiwiki.jp',
  'note.com',
  'discord.gg',
  'discord.com'
];

function mtGetOrCreateEventsSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(MT_SHEETS.events);
  if (!sheet) {
    sheet = ss.insertSheet(MT_SHEETS.events);
    sheet.getRange(1, 1, 1, MT_EVENT_HEADERS.length).setValues([MT_EVENT_HEADERS]);
    return sheet;
  }
  const lastCol = Math.max(0, sheet.getLastColumn());
  if (lastCol === 0) {
    sheet.getRange(1, 1, 1, MT_EVENT_HEADERS.length).setValues([MT_EVENT_HEADERS]);
    return sheet;
  }
  const existingHeaders = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(h => String(h || '').trim());
  const missing = MT_EVENT_HEADERS.filter(h => existingHeaders.indexOf(h) < 0);
  if (missing.length > 0) {
    sheet.getRange(1, lastCol + 1, 1, missing.length).setValues([missing]);
  }
  return sheet;
}

function mtComputeIconHex(address) {
  const raw = String(address || '').trim();
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, raw, Utilities.Charset.UTF_8);
  return digest
    .map(b => ('0' + ((b + 256) % 256).toString(16)).slice(-2))
    .join('');
}

function mtNormalizeEventInterestRank(val) {
  const s = String(val === null || val === undefined ? '' : val).trim().toUpperCase();
  return MT_EVENT_INTEREST_VALID_RANKS.indexOf(s) >= 0 ? s : 'STANDARD';
}

function mtNormalizeEventInterestRoleClass(val) {
  return String(val === null || val === undefined ? '' : val)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 24);
}

function mtBuildEventOccurrenceKey(recurrence, activeStartMs) {
  if (recurrence === 'weekly' && typeof activeStartMs === 'number' && !isNaN(activeStartMs)) {
    return mtGetJstDateString(new Date(activeStartMs));
  }
  return '';
}

function mtNormalizeOccurrenceKey(val) {
  if (val === null || val === undefined || val === '') return '';
  if (val instanceof Date) {
    return isNaN(val.getTime()) ? '' : mtGetJstDateString(val);
  }
  const s = mtStripLeadingQuote(val).trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const parsed = mtFormatSheetDateKey(s);
  return /^\d{4}-\d{2}-\d{2}$/.test(parsed) ? parsed : '';
}

function mtGetOrCreateEventInterestsSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(MT_SHEETS.event_interests);
  if (!sheet) {
    sheet = ss.insertSheet(MT_SHEETS.event_interests);
    sheet.getRange(1, 1, 1, MT_EVENT_INTEREST_HEADERS.length).setValues([MT_EVENT_INTEREST_HEADERS]);
    return sheet;
  }
  const lastCol = Math.max(0, sheet.getLastColumn());
  if (lastCol === 0) {
    sheet.getRange(1, 1, 1, MT_EVENT_INTEREST_HEADERS.length).setValues([MT_EVENT_INTEREST_HEADERS]);
    return sheet;
  }
  const existingHeaders = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(h => String(h || '').trim());
  const missing = MT_EVENT_INTEREST_HEADERS.filter(h => existingHeaders.indexOf(h) < 0);
  if (missing.length > 0) {
    sheet.getRange(1, lastCol + 1, 1, missing.length).setValues([missing]);
  }
  return sheet;
}

function mtDeleteEventInterestsByEventId(eventId) {
  const targetId = String(eventId || '').trim();
  if (!targetId) return 0;
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(MT_SHEETS.event_interests);
  if (!sheet) return 0;
  const rows = sheet.getDataRange().getValues();
  if (rows.length < 2) return 0;
  const headers = rows[0].map(h => String(h || '').trim());
  const evIdIdx = headers.indexOf('event_id');
  if (evIdIdx < 0) return 0;
  let deleted = 0;
  for (let r = rows.length - 1; r >= 1; r--) {
    const rid = String(rows[r][evIdIdx] || '').trim();
    if (rid === targetId) {
      sheet.deleteRow(r + 1);
      deleted++;
    }
  }
  return deleted;
}

function mtNormalizeRepeatUntilDate(val) {
  if (!val) return '';
  if (val instanceof Date) {
    return isNaN(val.getTime()) ? '' : mtGetJstDateString(val);
  }
  const s = mtStripLeadingQuote(val).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const parsed = mtFormatSheetDateKey(s);
  return /^\d{4}-\d{2}-\d{2}$/.test(parsed) ? parsed : '';
}

function mtResolveActiveEventOccurrence(startMs, endMs, recurrence, repeatUntilStr, nowMs, maxStartMs) {
  const durationMs = endMs - startMs;
  if (durationMs <= 0) return null;
  if (recurrence !== 'weekly') {
    if (endMs <= nowMs || startMs > maxStartMs) return null;
    return { startMs, endMs };
  }
  const weekMs = 7 * 86400 * 1000;
  const capMs = startMs + MT_EVENT_MAX_REPEAT_DAYS * 86400 * 1000;
  let untilMs = capMs;
  if (repeatUntilStr && /^\d{4}-\d{2}-\d{2}$/.test(repeatUntilStr)) {
    const parsedUntil = new Date(`${repeatUntilStr}T23:59:59+09:00`).getTime();
    if (!isNaN(parsedUntil)) {
      untilMs = Math.min(parsedUntil, capMs);
    }
  }
  for (let k = 0; k <= MT_EVENT_MAX_REPEAT_WEEKS + 2; k++) {
    const occStart = startMs + k * weekMs;
    if (occStart > untilMs) break;
    const occEnd = occStart + durationMs;
    if (occEnd > nowMs) {
      return occStart <= maxStartMs ? { startMs: occStart, endMs: occEnd } : null;
    }
  }
  return null;
}

function mtIsAllowedEventUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return true;
  if (s.length > 300) return false;
  if (/[\s<>'"]/.test(s)) return false;
  const m = s.match(/^https:\/\/([^\/:?#]+)(?::\d+)?(?:[\/?#]|$)/i);
  if (!m) return false;
  const authority = m[1];
  if (authority.indexOf('@') >= 0) return false;
  const host = authority.toLowerCase().replace(/\.+$/, '');
  if (!host) return false;
  return MT_EVENT_ALLOWED_DOMAINS.some(domain => host === domain || host.endsWith('.' + domain));
}

function mtFormatJstIso(dateObj) {
  return Utilities.formatDate(dateObj, 'Asia/Tokyo', "yyyy-MM-dd'T'HH:mm:ss'+09:00'");
}

function mtNormalizeEventIso(val) {
  if (!val) return '';
  const d = (val instanceof Date) ? val : new Date(String(val).trim());
  if (isNaN(d.getTime())) return '';
  return mtFormatJstIso(d);
}

function mtStripLeadingQuote(val) {
  const s = String(val === null || val === undefined ? '' : val);
  return s.startsWith("'") ? s.slice(1) : s;
}

function mtCountReaderLoginDays(anonId) {
  const target = String(anonId || '').trim();
  if (!target) return 0;
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(MT_SHEETS.reader_stats);
  if (!sheet) return 0;
  const rows = sheet.getDataRange().getValues();
  const dateSet = new Set();
  for (let r = 1; r < rows.length; r++) {
    const rowAnon = String(rows[r][1] || '').trim();
    if (rowAnon !== target) continue;
    const d = mtFormatSheetDateKey(rows[r][0]);
    if (/^\d{4}-\d{2}-\d{2}$/.test(d)) {
      dateSet.add(d);
    }
  }
  return dateSet.size;
}

function mtFetchHeldAssetCountCached(address) {
  const addr = String(address || '').trim();
  if (!addr || !mtIsValidMonacoinAddress(addr)) return -1;
  const cache = CacheService.getScriptCache();
  const cacheKey = 'event_held_v1_' + mtHashReaderAddress(addr);
  const cached = cache.get(cacheKey);
  if (cached !== null && cached !== undefined && cached !== '') {
    const parsed = Number(cached);
    if (!isNaN(parsed) && parsed >= 0) return parsed;
  }

  const encoded = encodeURIComponent(addr);
  let heldCount = -1;

  // 1. mpchain.info（最軽量: assets.held）
  try {
    const res = UrlFetchApp.fetch('https://mpchain.info/api/address/' + encoded, { muteHttpExceptions: true });
    if (res.getResponseCode() === 200) {
      const json = JSON.parse(res.getContentText() || '{}');
      if (json && json.assets && typeof json.assets.held === 'number' && json.assets.held >= 0) {
        heldCount = Math.floor(json.assets.held);
      }
    }
  } catch (_) {}

  // 2. フォールバック: Monapablock v2 balances result_count
  if (heldCount < 0) {
    try {
      const res2 = UrlFetchApp.fetch('https://mb.monachaya.party/v2/addresses/' + encoded + '/balances?limit=1', { muteHttpExceptions: true });
      if (res2.getResponseCode() === 200) {
        const json2 = JSON.parse(res2.getContentText() || '{}');
        if (json2 && typeof json2.result_count === 'number' && json2.result_count >= 0) {
          heldCount = Math.floor(json2.result_count);
        }
      }
    } catch (_) {}
  }

  if (heldCount >= 0) {
    try {
      cache.put(cacheKey, String(heldCount), MT_EVENT_HELD_CACHE_TTL_SEC);
    } catch (_) {}
  }
  return heldCount;
}

function mtEvaluateEventSubmitterTrust(anonId, eventsSheet, options) {
  const opts = options || {};
  const target = String(anonId || '').trim();
  const sheet = eventsSheet || SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MT_SHEETS.events);
  const todayJst = mtGetJstDateString(new Date());
  let isBlocked = false;
  let todaySubmittedCount = 0;

  if (sheet) {
    const rows = sheet.getDataRange().getValues();
    if (rows.length >= 2) {
      const headers = rows[0].map(h => String(h || '').trim());
      const statusIdx = headers.indexOf('status');
      const subIdx = headers.indexOf('submitter_hash');
      const createdIdx = headers.indexOf('created_at');
      for (let r = 1; r < rows.length; r++) {
        const st = statusIdx >= 0 ? String(rows[r][statusIdx] || '').trim().toLowerCase() : '';
        const sh = subIdx >= 0 ? String(rows[r][subIdx] || '').trim() : '';
        if (target && sh === target) {
          if (st === 'blocked') isBlocked = true;
          if (createdIdx >= 0) {
            const cIso = mtNormalizeEventIso(rows[r][createdIdx]);
            if (cIso && cIso.slice(0, 10) === todayJst) {
              todaySubmittedCount++;
            }
          }
        }
      }
    }
  }

  const loginDays = mtCountReaderLoginDays(target);
  let heldAssets = null;
  if (opts.checkAssets === true && !isBlocked && loginDays < MT_EVENT_MIN_LOGIN_DAYS_AUTO_APPROVE && opts.address) {
    heldAssets = mtFetchHeldAssetCountCached(opts.address);
  }

  let eligibleReason = 'ineligible';
  if (isBlocked) {
    eligibleReason = 'blocked';
  } else if (loginDays >= MT_EVENT_MIN_LOGIN_DAYS_AUTO_APPROVE) {
    eligibleReason = 'login_days';
  } else if (typeof heldAssets === 'number' && heldAssets >= MT_EVENT_MIN_HELD_ASSETS_AUTO_APPROVE) {
    eligibleReason = 'held_assets';
  }

  const isEligible = !isBlocked && (eligibleReason === 'login_days' || eligibleReason === 'held_assets');
  return {
    isBlocked,
    isEligible,
    isTrusted: isEligible,
    eligibleReason,
    loginDays,
    heldAssets,
    todaySubmittedCount
  };
}

function mtReadEventsFromSheet(options) {
  const opts = options || {};
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  const maxStartMs = nowMs + MT_EVENT_MAX_FUTURE_DAYS * 86400 * 1000;

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = opts.sheet || ss.getSheetByName(MT_SHEETS.events);
  if (!sheet) return { publicEvents: [] };

  const rows = sheet.getDataRange().getValues();
  if (rows.length < 2) return { publicEvents: [] };

  const headers = rows[0].map(h => String(h || '').trim());
  const idx = (name) => headers.indexOf(name);
  const idIdx = idx('id');
  const statusIdx = idx('status');
  const catIdx = idx('category');
  const titleIdx = idx('title');
  const startIdx = idx('start_at');
  const endIdx = idx('end_at');
  const orgIdx = idx('organizer');
  const urlIdx = idx('url');
  const noteIdx = idx('note');
  const subIdx = idx('submitter_hash');
  const createdIdx = idx('created_at');
  const recIdx = idx('recurrence');
  const repeatUntilIdx = idx('repeat_until');

  const publicEvents = [];

  for (let r = 1; r < rows.length; r++) {
    const status = statusIdx >= 0 ? String(rows[r][statusIdx] || '').trim().toLowerCase() : '';
    if (status !== 'approved') continue;

    const startIso = startIdx >= 0 ? mtNormalizeEventIso(rows[r][startIdx]) : '';
    if (!startIso) continue;
    const rawStartMs = new Date(startIso).getTime();
    if (isNaN(rawStartMs)) continue;

    let endIso = endIdx >= 0 ? mtNormalizeEventIso(rows[r][endIdx]) : '';
    let rawEndMs = endIso ? new Date(endIso).getTime() : NaN;
    if (isNaN(rawEndMs) || rawEndMs <= rawStartMs) {
      rawEndMs = rawStartMs + MT_EVENT_DEFAULT_DURATION_MS;
    }

    const recRaw = recIdx >= 0 ? String(rows[r][recIdx] || '').trim().toLowerCase() : '';
    const recurrence = recRaw === 'weekly' ? 'weekly' : '';
    const repeatUntil = (recurrence === 'weekly' && repeatUntilIdx >= 0)
      ? mtNormalizeRepeatUntilDate(rows[r][repeatUntilIdx])
      : '';

    const activeOcc = mtResolveActiveEventOccurrence(rawStartMs, rawEndMs, recurrence, repeatUntil, nowMs, maxStartMs);
    if (!activeOcc) continue;

    const effectiveStartIso = mtFormatJstIso(new Date(activeOcc.startMs));
    const effectiveEndIso = mtFormatJstIso(new Date(activeOcc.endMs));

    const ownerHash = subIdx >= 0 ? String(rows[r][subIdx] || '').trim() : '';
    const rawUrl = urlIdx >= 0 ? mtStripLeadingQuote(rows[r][urlIdx]).trim() : '';
    const safeEventUrl = (rawUrl && mtIsAllowedEventUrl(rawUrl)) ? rawUrl : '';
    const catRaw = catIdx >= 0 ? String(rows[r][catIdx] || '').trim().toLowerCase() : 'event';
    const category = MT_EVENT_CATEGORIES.indexOf(catRaw) >= 0 ? catRaw : 'event';

    const occurrenceKey = mtBuildEventOccurrenceKey(recurrence, activeOcc.startMs);

    const ev = {
      id: idIdx >= 0 ? String(rows[r][idIdx] || '').trim() : '',
      category,
      title: titleIdx >= 0 ? mtStripLeadingQuote(rows[r][titleIdx]).trim() : '',
      startAt: effectiveStartIso,
      endAt: effectiveEndIso,
      organizer: orgIdx >= 0 ? mtStripLeadingQuote(rows[r][orgIdx]).trim() : '',
      url: safeEventUrl,
      note: noteIdx >= 0 ? mtStripLeadingQuote(rows[r][noteIdx]).trim() : '',
      ownerHash,
      createdAt: createdIdx >= 0 ? mtNormalizeEventIso(rows[r][createdIdx]) : '',
      recurrence,
      repeatUntil,
      occurrenceKey,
      interestCount: 0,
      interests: []
    };
    if (!ev.id || !ev.title) continue;
    publicEvents.push(ev);
  }

  publicEvents.sort((a, b) => new Date(a.startAt).getTime() - new Date(b.startAt).getTime());
  const sliced = publicEvents.slice(0, 20);

  if (sliced.length > 0) {
    const interestSheet = opts.interestSheet || ss.getSheetByName(MT_SHEETS.event_interests);
    if (interestSheet) {
      const iRows = interestSheet.getDataRange().getValues();
      if (iRows.length >= 2) {
        const iHeaders = iRows[0].map(h => String(h || '').trim());
        const iIdx = (name) => iHeaders.indexOf(name);
        const iEvIdIdx = iIdx('event_id');
        const iOccIdx = iIdx('occurrence_key');
        const iAnonIdx = iIdx('anon_id');
        const iHexIdx = iIdx('icon_hex');
        const iRoleIdx = iIdx('role_class');
        const iRankIdx = iIdx('rank');
        const iCreatedIdx = iIdx('created_at');

        const bucketMap = new Map();
        for (let i = 0; i < sliced.length; i++) {
          const e = sliced[i];
          bucketMap.set(e.id + '::' + e.occurrenceKey, {
            ev: e,
            count: 0,
            seen: new Set(),
            list: []
          });
        }

        for (let r = 1; r < iRows.length; r++) {
          const rowEvId = iEvIdIdx >= 0 ? String(iRows[r][iEvIdIdx] || '').trim() : '';
          if (!rowEvId) continue;
          const rowOccKey = iOccIdx >= 0 ? mtNormalizeOccurrenceKey(iRows[r][iOccIdx]) : '';
          const bucket = bucketMap.get(rowEvId + '::' + rowOccKey);
          if (!bucket) continue;

          const rowIconHex = iHexIdx >= 0 ? String(iRows[r][iHexIdx] || '').trim().toLowerCase() : '';
          if (!/^[0-9a-f]{16,64}$/i.test(rowIconHex)) continue;
          const rowAnonId = iAnonIdx >= 0 ? String(iRows[r][iAnonIdx] || '').trim() : '';
          const dedupKey = rowAnonId || rowIconHex;
          if (bucket.seen.has(dedupKey) || bucket.seen.has('hex:' + rowIconHex)) continue;
          bucket.seen.add(dedupKey);
          bucket.seen.add('hex:' + rowIconHex);

          const rowRoleClass = iRoleIdx >= 0 ? mtStripLeadingQuote(iRows[r][iRoleIdx]).trim() : '';
          const rowRank = iRankIdx >= 0 ? mtNormalizeEventInterestRank(iRows[r][iRankIdx]) : 'STANDARD';
          const rowCreatedAt = iCreatedIdx >= 0 ? mtNormalizeEventIso(iRows[r][iCreatedIdx]) : '';

          bucket.count++;
          bucket.list.push({
            iconHex: rowIconHex,
            roleClass: rowRoleClass,
            rank: rowRank,
            createdAt: rowCreatedAt
          });
        }

        bucketMap.forEach(bucket => {
          bucket.list.sort((a, b) => {
            const ta = a.createdAt ? new Date(a.createdAt).getTime() : 0;
            const tb = b.createdAt ? new Date(b.createdAt).getTime() : 0;
            return (isNaN(tb) ? 0 : tb) - (isNaN(ta) ? 0 : ta);
          });
          bucket.ev.interestCount = bucket.count;
          bucket.ev.interests = bucket.list.slice(0, MT_EVENT_INTEREST_MAX_RETURN);
        });
      }
    }
  }

  return {
    publicEvents: sliced
  };
}

function mtGetLiveEventsCached() {
  const cache = CacheService.getScriptCache();
  const cached = cache.get(MT_EVENT_CACHE_KEY);
  if (cached) {
    try {
      const arr = JSON.parse(cached);
      if (Array.isArray(arr)) return arr;
    } catch (_) {}
  }
  let events = [];
  try {
    events = mtReadEventsFromSheet({}).publicEvents;
  } catch (err) {
    mtAppendLog('events_read_error', String(err.message || err));
  }
  try {
    cache.put(MT_EVENT_CACHE_KEY, JSON.stringify(events), MT_EVENT_CACHE_TTL_SEC);
  } catch (_) {}
  return events;
}

function mtInvalidateEventsCache() {
  try {
    CacheService.getScriptCache().remove(MT_EVENT_CACHE_KEY);
  } catch (_) {}
}

function mtGetViewerEventStatus(anonId, options) {
  const opts = options || {};
  const trust = mtEvaluateEventSubmitterTrust(anonId, null, {
    address: opts.address || '',
    checkAssets: opts.checkAssets === true
  });
  return {
    loginDays: trust.loginDays,
    heldAssets: trust.heldAssets,
    eventEligible: trust.isEligible,
    eventTrusted: trust.isEligible,
    eligibleReason: trust.eligibleReason,
    isBlocked: trust.isBlocked
  };
}

function mtNormalizeNgText(str) {
  const s = String(str === null || str === undefined ? '' : str);
  return (typeof s.normalize === 'function' ? s.normalize('NFKC') : s).toLowerCase().trim();
}

function mtGetOrCreateEventNgWordsSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(MT_SHEETS.event_ng_words);
  if (!sheet) {
    sheet = ss.insertSheet(MT_SHEETS.event_ng_words);
    const rows = [MT_EVENT_NG_HEADERS].concat(MT_DEFAULT_EVENT_NG_WORDS);
    sheet.getRange(1, 1, rows.length, MT_EVENT_NG_HEADERS.length).setValues(rows);
  }
  return sheet;
}

function mtIsNgWordEnabled(val) {
  if (val === false) return false;
  const s = String(val === null || val === undefined ? '' : val).trim().toLowerCase();
  if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
  return true;
}

function mtGetEventNgWordsCached() {
  const cache = CacheService.getScriptCache();
  const cached = cache.get(MT_EVENT_NG_CACHE_KEY);
  if (cached) {
    try {
      const arr = JSON.parse(cached);
      if (Array.isArray(arr)) return arr;
    } catch (_) {}
  }

  let words = [];
  try {
    const sheet = mtGetOrCreateEventNgWordsSheet();
    const rows = sheet.getDataRange().getValues();
    for (let r = 1; r < rows.length; r++) {
      const rawWord = mtStripLeadingQuote(rows[r][0]);
      const enabledVal = rows[r].length > 1 ? rows[r][1] : true;
      if (!mtIsNgWordEnabled(enabledVal)) continue;
      const norm = mtNormalizeNgText(rawWord);
      // 1文字誤入力による全件ブロック事故を防止
      if (norm.length >= 2) {
        words.push(norm);
      }
    }
  } catch (err) {
    mtAppendLog('event_ng_words_error', String(err.message || err));
    words = MT_DEFAULT_EVENT_NG_WORDS.map(row => mtNormalizeNgText(row[0])).filter(w => w.length >= 2);
  }

  try {
    cache.put(MT_EVENT_NG_CACHE_KEY, JSON.stringify(words), MT_EVENT_NG_CACHE_TTL_SEC);
  } catch (_) {}
  return words;
}

function mtMatchEventNgWord(fields) {
  const f = fields || {};
  const words = mtGetEventNgWordsCached();
  if (!words.length) return '';
  const combined = mtNormalizeNgText([f.title || '', f.organizer || '', f.note || '', f.url || ''].join(' '));
  const compacted = combined.replace(/\s+/g, '');
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (!w || w.length < 2) continue;
    const wCompact = w.replace(/\s+/g, '');
    if (combined.indexOf(w) >= 0 || (wCompact.length >= 2 && compacted.indexOf(wCompact) >= 0)) {
      return w;
    }
  }
  return '';
}

function mtRegisterEvent(payload) {
  const p = payload || {};
  const address = String(p.address || '').trim();
  if (!address || !mtIsValidMonacoinAddress(address)) {
    return { ok: false, error: '有効なモナコインアドレス（ウォレット連携）が必要です。' };
  }

  const category = String(p.category || '').trim().toLowerCase();
  if (MT_EVENT_CATEGORIES.indexOf(category) < 0) {
    return { ok: false, error: 'カテゴリを選択してください（モナダム / ライブ配信 / イベント）。' };
  }

  const title = String(p.title || '').replace(/\s+/g, ' ').trim();
  if (!title || title.length > 60) {
    return { ok: false, error: 'タイトルは1〜60文字で入力してください。' };
  }

  const organizer = String(p.organizer || '').replace(/\s+/g, ' ').trim();
  if (!organizer || organizer.length > 30) {
    return { ok: false, error: '主催・配信者名は1〜30文字で入力してください。' };
  }

  const note = String(p.note || '').replace(/\s+/g, ' ').trim();
  if (note.length > 120) {
    return { ok: false, error: 'ひとことメモは120文字以内で入力してください。' };
  }

  const url = String(p.url || '').trim();
  if (url && !mtIsAllowedEventUrl(url)) {
    return {
      ok: false,
      error: 'URLは https:// の許可ドメインのみ登録できます（YouTube / ツイキャス / Twitch / X / ニコ生 / モナダム / モナ茶屋 / もなとーく / n-ista.org / Discord 等）。'
    };
  }

  const hitNg = mtMatchEventNgWord({ title, organizer, note, url });
  if (hitNg) {
    return {
      ok: false,
      error: '禁止ワードが含まれているため登録できません。内容を見直してください。'
    };
  }

  const startRaw = String(p.startAt || '').trim();
  const startDate = new Date(startRaw);
  const startMs = startDate.getTime();
  const nowMs = Date.now();
  if (!startRaw || isNaN(startMs)) {
    return { ok: false, error: '開始日時を正しく入力してください。' };
  }
  if (startMs < nowMs - 60 * 60 * 1000) {
    return { ok: false, error: '開始日時は現在時刻の1時間前以降を指定してください。' };
  }
  if (startMs > nowMs + MT_EVENT_MAX_FUTURE_DAYS * 86400 * 1000) {
    return { ok: false, error: `開始日時は${MT_EVENT_MAX_FUTURE_DAYS}日以内で指定してください。` };
  }

  let endMs;
  const endRaw = String(p.endAt || '').trim();
  if (endRaw) {
    const parsedEnd = new Date(endRaw).getTime();
    if (isNaN(parsedEnd) || parsedEnd <= startMs || parsedEnd > startMs + MT_EVENT_MAX_DURATION_MS) {
      return { ok: false, error: '終了目安は開始後12時間以内で指定してください。' };
    }
    endMs = parsedEnd;
  } else {
    const durHoursRaw = Number(p.durationHours);
    const durHours = (!isNaN(durHoursRaw) && durHoursRaw >= 1 && durHoursRaw <= 6) ? durHoursRaw : 3;
    endMs = startMs + durHours * 3600 * 1000;
  }

  const startIso = mtFormatJstIso(new Date(startMs));
  const endIso = mtFormatJstIso(new Date(endMs));
  const createdIso = mtFormatJstIso(new Date(nowMs));

  const recRaw = String(p.recurrence || '').trim().toLowerCase();
  let recurrence = '';
  let repeatUntil = '';
  if (recRaw === 'weekly') {
    recurrence = 'weekly';
    const hasWeeks = p.repeatWeeks !== undefined && p.repeatWeeks !== null && String(p.repeatWeeks).trim() !== '';
    const hasUntil = p.repeatUntil !== undefined && p.repeatUntil !== null && String(p.repeatUntil).trim() !== '';
    if (hasWeeks) {
      const rw = Number(p.repeatWeeks);
      if (!Number.isInteger(rw) || rw < 2 || rw > MT_EVENT_MAX_REPEAT_WEEKS) {
        return { ok: false, error: `毎週繰り返しは2〜${MT_EVENT_MAX_REPEAT_WEEKS}週間（最大約3か月）で指定してください。` };
      }
      const untilMs = startMs + (rw - 1) * 7 * 86400 * 1000;
      repeatUntil = mtGetJstDateString(new Date(untilMs));
    } else if (hasUntil) {
      const uStr = String(p.repeatUntil).trim();
      const startJstDate = startIso.slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(uStr) || uStr < startJstDate) {
        return { ok: false, error: '繰り返しの終了日を正しく指定してください。' };
      }
      const untilEndMs = new Date(`${uStr}T23:59:59+09:00`).getTime();
      if (isNaN(untilEndMs) || untilEndMs > startMs + MT_EVENT_MAX_REPEAT_DAYS * 86400 * 1000) {
        return { ok: false, error: `毎週繰り返しは最大約3か月（${MT_EVENT_MAX_REPEAT_WEEKS}週間）まで指定できます。` };
      }
      repeatUntil = uStr;
    } else {
      const untilMs = startMs + (MT_EVENT_MAX_REPEAT_WEEKS - 1) * 7 * 86400 * 1000;
      repeatUntil = mtGetJstDateString(new Date(untilMs));
    }
  } else if (recRaw && recRaw !== 'none') {
    return { ok: false, error: '繰り返し設定が正しくありません。' };
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    return { ok: false, error: '混み合っています。少し待ってから再度お試しください。' };
  }

  try {
    // 当日の来訪を先に記録し、7日目の当日でも即時公開対象になれるようにする
    const anonId = mtRecordReaderVisit(address);
    const sheet = mtGetOrCreateEventsSheet();
    const trust = mtEvaluateEventSubmitterTrust(anonId, sheet, { address, checkAssets: true });

    if (trust.isBlocked) {
      return { ok: false, error: 'このアドレスからの予定登録は現在制限されています。' };
    }
    if (!trust.isEligible) {
      if (typeof trust.heldAssets === 'number' && trust.heldAssets < 0) {
        return {
          ok: false,
          error: '保有モナカード数の確認に失敗しました。しばらく待ってから再度お試しください（累計7日以上のログイン実績がある場合はそのまま登録できます）。'
        };
      }
      return {
        ok: false,
        error: `予定登録には「累計${MT_EVENT_MIN_LOGIN_DAYS_AUTO_APPROVE}日以上のログイン実績」または「モナカード／モナパトークン${MT_EVENT_MIN_HELD_ASSETS_AUTO_APPROVE}種類以上の保有」が必要です（現在：ログイン${trust.loginDays}日・保有${trust.heldAssets === null ? 0 : trust.heldAssets}種類）。`
      };
    }
    if (trust.todaySubmittedCount >= MT_EVENT_MAX_PER_DAY) {
      return { ok: false, error: `本日の登録上限（1日${MT_EVENT_MAX_PER_DAY}件）に達しています。` };
    }

    // 同一 (anonId, title, startAt) の重複登録を防止
    const rows = sheet.getDataRange().getValues();
    if (rows.length >= 2) {
      const headers = rows[0].map(h => String(h || '').trim());
      const stIdx = headers.indexOf('status');
      const tIdx = headers.indexOf('title');
      const sIdx = headers.indexOf('start_at');
      const subIdx = headers.indexOf('submitter_hash');
      for (let r = 1; r < rows.length; r++) {
        const st = stIdx >= 0 ? String(rows[r][stIdx] || '').trim().toLowerCase() : '';
        if (st !== 'approved') continue;
        const sh = subIdx >= 0 ? String(rows[r][subIdx] || '').trim() : '';
        const tt = tIdx >= 0 ? mtStripLeadingQuote(rows[r][tIdx]).trim() : '';
        const si = sIdx >= 0 ? mtNormalizeEventIso(rows[r][sIdx]) : '';
        if (sh === anonId && tt === title && si === startIso) {
          return { ok: false, error: '同じ日時・タイトルの予定はすでに登録されています。' };
        }
      }
    }

    const eventId = 'ev_' + Utilities.getUuid().replace(/-/g, '').slice(0, 12);
    const status = 'approved';
    const nextRow = sheet.getLastRow() + 1;
    // Sheetsの自動Date変換を防止するため日時列をテキスト書式に設定
    sheet.getRange(nextRow, 5, 1, 2).setNumberFormat('@');
    sheet.getRange(nextRow, 11, 1, 1).setNumberFormat('@');
    sheet.getRange(nextRow, 13, 1, 1).setNumberFormat('@');
    sheet.getRange(nextRow, 1, 1, MT_EVENT_HEADERS.length).setValues([[
      eventId,
      status,
      category,
      mtSanitizeCell(title),
      startIso,
      endIso,
      mtSanitizeCell(organizer),
      mtSanitizeCell(url),
      mtSanitizeCell(note),
      anonId,
      createdIso,
      recurrence,
      repeatUntil
    ]]);

    mtInvalidateEventsCache();
    mtAppendLog('event_register', `id=${eventId} status=${status} cat=${category} rec=${recurrence || 'none'} reason=${trust.eligibleReason} loginDays=${trust.loginDays} held=${trust.heldAssets === null ? 'skip' : trust.heldAssets}`);

    const fresh = mtReadEventsFromSheet({ sheet, nowMs });
    return {
      ok: true,
      status,
      event: {
        id: eventId,
        category,
        title,
        startAt: startIso,
        endAt: endIso,
        organizer,
        url,
        note,
        ownerHash: anonId,
        createdAt: createdIso,
        recurrence,
        repeatUntil,
        occurrenceKey: mtBuildEventOccurrenceKey(recurrence, startMs),
        interestCount: 0,
        interests: []
      },
      anonId,
      loginDays: trust.loginDays,
      heldAssets: trust.heldAssets,
      eventEligible: true,
      eventTrusted: true,
      eligibleReason: trust.eligibleReason,
      events: fresh.publicEvents
    };
  } finally {
    lock.releaseLock();
  }
}

function mtCancelEvent(payload) {
  const p = payload || {};
  const address = String(p.address || '').trim();
  if (!address || !mtIsValidMonacoinAddress(address)) {
    return { ok: false, error: '有効なモナコインアドレス（ウォレット連携）が必要です。' };
  }
  const eventId = String(p.eventId || '').trim();
  if (!/^ev_[a-f0-9]{12}$/.test(eventId)) {
    return { ok: false, error: '無効な予定IDです。' };
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    return { ok: false, error: '混み合っています。少し待ってから再度お試しください。' };
  }

  try {
    const anonId = mtHashReaderAddress(address);
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MT_SHEETS.events);
    if (!sheet) {
      return { ok: false, error: '取り消し可能な予定が見つかりませんでした（登録した本人アドレスでのみ取り消しできます）。' };
    }

    const rows = sheet.getDataRange().getValues();
    if (rows.length < 2) {
      return { ok: false, error: '取り消し可能な予定が見つかりませんでした（登録した本人アドレスでのみ取り消しできます）。' };
    }

    const headers = rows[0].map(h => String(h || '').trim());
    const idIdx = headers.indexOf('id');
    const stIdx = headers.indexOf('status');
    const subIdx = headers.indexOf('submitter_hash');
    let targetRow = -1;

    for (let r = rows.length - 1; r >= 1; r--) {
      const rid = idIdx >= 0 ? String(rows[r][idIdx] || '').trim() : '';
      const rst = stIdx >= 0 ? String(rows[r][stIdx] || '').trim().toLowerCase() : '';
      const rsub = subIdx >= 0 ? String(rows[r][subIdx] || '').trim() : '';
      if (rid === eventId && rsub === anonId && rst === 'approved') {
        targetRow = r + 1;
        break;
      }
    }

    if (targetRow < 0) {
      return { ok: false, error: '取り消し可能な予定が見つかりませんでした（登録した本人アドレスでのみ取り消しできます）。' };
    }

    sheet.getRange(targetRow, stIdx + 1).setValue('cancelled');
    mtDeleteEventInterestsByEventId(eventId);
    mtInvalidateEventsCache();
    mtAppendLog('event_cancel', `id=${eventId}`);

    const fresh = mtReadEventsFromSheet({ sheet });
    return {
      ok: true,
      cancelledId: eventId,
      events: fresh.publicEvents
    };
  } finally {
    lock.releaseLock();
  }
}

function mtToggleEventInterest(payload, options) {
  const p = payload || {};
  const address = String(p.address || '').trim();
  if (!address || !mtIsValidMonacoinAddress(address)) {
    return { ok: false, error: '有効なモナコインアドレス（ウォレット連携）が必要です。' };
  }
  const eventId = String(p.eventId || '').trim();
  if (!/^ev_[a-f0-9]{12}$/.test(eventId)) {
    return { ok: false, error: '無効な予定IDです。' };
  }

  const roleClass = mtNormalizeEventInterestRoleClass(p.roleClass);
  const rank = mtNormalizeEventInterestRank(p.rank);
  const anonId = mtHashReaderAddress(address);
  const iconHex = mtComputeIconHex(address);

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    return { ok: false, error: '混み合っています。少し待ってから再度お試しください。' };
  }

  try {
    const nowMs = (options && typeof options.nowMs === 'number') ? options.nowMs : Date.now();
    const maxStartMs = nowMs + MT_EVENT_MAX_FUTURE_DAYS * 86400 * 1000;
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const eventsSheet = ss.getSheetByName(MT_SHEETS.events);
    if (!eventsSheet) {
      return { ok: false, error: '対象の予定が見つかりませんでした。' };
    }

    const eRows = eventsSheet.getDataRange().getValues();
    if (eRows.length < 2) {
      return { ok: false, error: '対象の予定が見つかりませんでした。' };
    }

    const eHeaders = eRows[0].map(h => String(h || '').trim());
    const eIdx = (name) => eHeaders.indexOf(name);
    const idIdx = eIdx('id');
    const stIdx = eIdx('status');
    const startIdx = eIdx('start_at');
    const endIdx = eIdx('end_at');
    const subIdx = eIdx('submitter_hash');
    const recIdx = eIdx('recurrence');
    const repeatUntilIdx = eIdx('repeat_until');

    let isBlocked = false;
    let targetRowData = null;

    for (let r = 1; r < eRows.length; r++) {
      const st = stIdx >= 0 ? String(eRows[r][stIdx] || '').trim().toLowerCase() : '';
      const sh = subIdx >= 0 ? String(eRows[r][subIdx] || '').trim() : '';
      if (sh === anonId && st === 'blocked') {
        isBlocked = true;
      }
      if (!targetRowData && st === 'approved') {
        const rid = idIdx >= 0 ? String(eRows[r][idIdx] || '').trim() : '';
        if (rid === eventId) {
          targetRowData = eRows[r];
        }
      }
    }

    if (isBlocked) {
      return { ok: false, error: 'このアドレスからの操作は現在制限されています。' };
    }
    if (!targetRowData) {
      return { ok: false, error: '対象の予定が見つからないか、すでに終了しています。' };
    }

    const startIso = startIdx >= 0 ? mtNormalizeEventIso(targetRowData[startIdx]) : '';
    const rawStartMs = startIso ? new Date(startIso).getTime() : NaN;
    if (isNaN(rawStartMs)) {
      return { ok: false, error: '対象の予定が見つからないか、すでに終了しています。' };
    }
    const endIso = endIdx >= 0 ? mtNormalizeEventIso(targetRowData[endIdx]) : '';
    let rawEndMs = endIso ? new Date(endIso).getTime() : NaN;
    if (isNaN(rawEndMs) || rawEndMs <= rawStartMs) {
      rawEndMs = rawStartMs + MT_EVENT_DEFAULT_DURATION_MS;
    }
    const recRaw = recIdx >= 0 ? String(targetRowData[recIdx] || '').trim().toLowerCase() : '';
    const recurrence = recRaw === 'weekly' ? 'weekly' : '';
    const repeatUntil = (recurrence === 'weekly' && repeatUntilIdx >= 0)
      ? mtNormalizeRepeatUntilDate(targetRowData[repeatUntilIdx])
      : '';

    const activeOcc = mtResolveActiveEventOccurrence(rawStartMs, rawEndMs, recurrence, repeatUntil, nowMs, maxStartMs);
    if (!activeOcc) {
      return { ok: false, error: '対象の予定が見つからないか、すでに終了しています。' };
    }

    const occurrenceKey = mtBuildEventOccurrenceKey(recurrence, activeOcc.startMs);
    const interestSheet = mtGetOrCreateEventInterestsSheet();
    const cutoffDateStr = mtGetJstDateString(new Date(nowMs - MT_EVENT_INTEREST_CLEANUP_DAYS * 86400 * 1000));

    const iRows = interestSheet.getDataRange().getValues();
    let matched = false;
    let staleDeleted = 0;

    if (iRows.length >= 2) {
      const iHeaders = iRows[0].map(h => String(h || '').trim());
      const iEvIdIdx = iHeaders.indexOf('event_id');
      const iOccIdx = iHeaders.indexOf('occurrence_key');
      const iAnonIdx = iHeaders.indexOf('anon_id');

      for (let r = iRows.length - 1; r >= 1; r--) {
        const rowEvId = iEvIdIdx >= 0 ? String(iRows[r][iEvIdIdx] || '').trim() : '';
        const rowOccKey = iOccIdx >= 0 ? mtNormalizeOccurrenceKey(iRows[r][iOccIdx]) : '';
        const rowAnonId = iAnonIdx >= 0 ? String(iRows[r][iAnonIdx] || '').trim() : '';

        if (rowEvId === eventId && rowOccKey === occurrenceKey && rowAnonId === anonId) {
          matched = true;
          interestSheet.deleteRow(r + 1);
        } else if (/^\d{4}-\d{2}-\d{2}$/.test(rowOccKey) && rowOccKey < cutoffDateStr && staleDeleted < 20) {
          interestSheet.deleteRow(r + 1);
          staleDeleted++;
        }
      }
    }

    let interested = false;
    if (!matched) {
      interested = true;
      const createdIso = mtFormatJstIso(new Date(nowMs));
      const nextRow = interestSheet.getLastRow() + 1;
      interestSheet.getRange(nextRow, 2, 1, 1).setNumberFormat('@');
      interestSheet.getRange(nextRow, 7, 1, 1).setNumberFormat('@');
      interestSheet.getRange(nextRow, 1, 1, MT_EVENT_INTEREST_HEADERS.length).setValues([[
        eventId,
        occurrenceKey,
        anonId,
        iconHex,
        mtSanitizeCell(roleClass),
        rank,
        createdIso
      ]]);
    }

    mtInvalidateEventsCache();
    mtAppendLog('event_interest', `id=${eventId} occ=${occurrenceKey || 'once'} interested=${interested ? '1' : '0'}`);

    const fresh = mtReadEventsFromSheet({ sheet: eventsSheet, interestSheet, nowMs });
    const updatedEv = fresh.publicEvents.find(e => e.id === eventId) || null;
    return {
      ok: true,
      eventId,
      occurrenceKey,
      interested,
      interestCount: updatedEv ? updatedEv.interestCount : 0,
      iconHex,
      events: fresh.publicEvents
    };
  } finally {
    lock.releaseLock();
  }
}

function mtSaveBacknumber(dailyEdition) {
  if (!dailyEdition || !dailyEdition.date) return;
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(MT_SHEETS.backnumbers);
  if (!sheet) {
    try {
      sheet = ss.insertSheet(MT_SHEETS.backnumbers);
      sheet.getRange(1, 1, 1, 5).setValues([['date', 'weather', 'sasuga_title', 'updatedAt', 'json']]);
    } catch (_) {
      sheet = ss.getSheetByName(MT_SHEETS.backnumbers);
    }
  }
  if (!sheet) return;
  const dateStr = mtFormatSheetDateKey(dailyEdition.date);
  const weatherLabel = dailyEdition.weather ? `${dailyEdition.weather.icon || ''} ${dailyEdition.weather.label || ''}`.trim() : '';
  const sasugaTitle = (dailyEdition.sasuga && dailyEdition.sasuga.title) || '';
  const nowIso = new Date().toISOString();
  const jsonStr = JSON.stringify(dailyEdition);
  if (jsonStr.length >= 48000) return;

  const rows = sheet.getDataRange().getValues();
  for (let r = 1; r < rows.length; r++) {
    if (mtFormatSheetDateKey(rows[r][0]) === dateStr) {
      const range = sheet.getRange(r + 1, 1, 1, 5);
      range.getCell(1, 1).setNumberFormat('@');
      range.setValues([[dateStr, mtSanitizeCell(weatherLabel), mtSanitizeCell(sasugaTitle), nowIso, jsonStr]]);
      return;
    }
  }
  const nextRow = sheet.getLastRow() + 1;
  sheet.getRange(nextRow, 1).setNumberFormat('@');
  sheet.getRange(nextRow, 1, 1, 5).setValues([[dateStr, mtSanitizeCell(weatherLabel), mtSanitizeCell(sasugaTitle), nowIso, jsonStr]]);
}

function mtListBacknumberSummaries(limit) {
  const maxItems = limit || 30;
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MT_SHEETS.backnumbers);
  if (!sheet) return [];
  const rows = sheet.getDataRange().getValues();
  if (rows.length <= 1) return [];
  return rows.slice(1)
    .filter(r => r[0])
    .map(r => ({
      date: mtFormatSheetDateKey(r[0]),
      weather: String(r[1] || ''),
      sasugaTitle: String(r[2] || '')
    }))
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, maxItems);
}

function mtReadBacknumbers(limit) {
  const maxItems = limit || 30;
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MT_SHEETS.backnumbers);
  if (!sheet) return [];
  const rows = sheet.getDataRange().getValues();
  if (rows.length <= 1) return [];
  const results = [];
  for (let r = rows.length - 1; r >= 1 && results.length < maxItems; r--) {
    if (!rows[r][4]) continue;
    try {
      results.push(JSON.parse(String(rows[r][4])));
    } catch (_) {}
  }
  return results.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
}

function mtWriteSnapshotsToSheet(payloads, nowIso) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(MT_SHEETS.snapshot);
  if (!sheet) {
    sheet = ss.insertSheet(MT_SHEETS.snapshot);
  }
  const cache = CacheService.getScriptCache();
  const keys = Object.keys(payloads);
  const rows = [['key', 'updatedAt', 'json']];
  for (const key of keys) {
    const jsonStr = JSON.stringify(payloads[key]);
    // Google Sheets 1セル50,000文字上限を安全に下回る場合のみ保存
    if (jsonStr.length < 48000) {
      rows.push([key, nowIso, jsonStr]);
      try {
        cache.put('snap_v1_' + key, jsonStr, 300);
      } catch (_) {}
    }
  }
  sheet.clearContents();
  sheet.getRange(1, 1, rows.length, 3).setValues(rows);
}

function mtReadSnapshotFromSheet(key) {
  const cache = CacheService.getScriptCache();
  const cached = cache.get('snap_v1_' + key);
  if (cached) {
    try {
      return JSON.parse(cached);
    } catch (_) {}
  }

  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MT_SHEETS.snapshot);
  if (!sheet) return null;
  const rows = sheet.getDataRange().getValues();
  for (let r = 1; r < rows.length; r++) {
    if (String(rows[r][0] || '') === key && rows[r][2]) {
      try {
        const str = String(rows[r][2]);
        try {
          cache.put('snap_v1_' + key, str, 300);
        } catch (_) {}
        return JSON.parse(str);
      } catch (_) {
        return null;
      }
    }
  }
  return null;
}

function mtGetSnapshotOrRefresh(key) {
  const existing = mtReadSnapshotFromSheet(key);
  if (existing && Number(existing.version || 0) >= MT_SNAPSHOT_VERSION) return existing;
  // 初回またはスナップショット形式更新時のみ自動生成して保存
  const fresh = refreshPortalSnapshot();
  return fresh[key] || { ok: false, error: 'snapshot not available' };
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

function mtFetchTopPageLinkCandidates(pageUrl, sourceName, type, budgetCtx) {
  const res = mtTimedFetch('html_top', pageUrl, {
    muteHttpExceptions: true,
    followRedirects: true,
    headers: { 'User-Agent': 'MonaTimesBot/1.0 (+https://portal.n-ista.org/)' }
  }, budgetCtx);
  if (res.getResponseCode() < 200 || res.getResponseCode() >= 300) return [];

  const html = res.getContentText() || '';
  const ogImg = mtExtractOgImage(html, pageUrl);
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
      image: ogImg,
      publishedAt: new Date().toISOString()
    });
    if (results.length >= 25) break;
  }
  return results;
}

function mtExtractOgImage(html, baseUrl) {
  const m = String(html || '').match(/<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)["'][^>]+content=["']([^"']+)["']/i)
    || String(html || '').match(/<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:image|twitter:image)["']/i);
  if (!m || !m[1]) return '';
  const resolved = mtResolveUrl(baseUrl, m[1].trim());
  return mtIsSafeHttpUrl(resolved) ? resolved : '';
}

function mtFetchRssCandidates(feedUrl, sourceName, type, budgetCtx) {
  const res = mtTimedFetch('rss', feedUrl, { muteHttpExceptions: true, followRedirects: true }, budgetCtx);
  if (res.getResponseCode() < 200 || res.getResponseCode() >= 300) return [];

  const xml = XmlService.parse(res.getContentText());
  const root = xml.getRootElement();
  const ns = root.getNamespace();
  const channel = root.getChild('channel', ns) || root.getChild('channel');
  const items = channel
    ? (channel.getChildren('item', ns).length ? channel.getChildren('item', ns) : channel.getChildren('item'))
    : (root.getChildren('entry', ns).length ? root.getChildren('entry', ns) : root.getChildren('entry'));

  return items.map(item => {
    const itemNs = item.getNamespace();
    const title = mtChildText(item, 'title', itemNs) || '無題';
    const linkEl = item.getChild('link', itemNs) || item.getChild('link');
    const url = (linkEl && (linkEl.getAttribute('href') ? linkEl.getAttribute('href').getValue() : linkEl.getText())) || feedUrl;
    const rawDesc = mtChildText(item, 'description', itemNs)
      || mtChildText(item, 'summary', itemNs)
      || mtChildText(item, 'content', itemNs)
      || '';
    const cleanDesc = mtStripTags(rawDesc).replace(/\s+/g, ' ').trim();
    const summary = cleanDesc.length > 120 ? cleanDesc.slice(0, 120).trim() + '…' : cleanDesc;
    const pub = mtChildText(item, 'pubDate', itemNs) || mtChildText(item, 'updated', itemNs) || mtChildText(item, 'published', itemNs);
    const parsedDate = pub ? new Date(pub) : new Date();
    const publishedAt = isNaN(parsedDate.getTime()) ? new Date().toISOString() : parsedDate.toISOString();
    let image = '';
    const enc = item.getChild('enclosure');
    if (enc && enc.getAttribute('url')) {
      const u = enc.getAttribute('url').getValue();
      if (mtIsSafeHttpUrl(u)) image = u;
    }
    return {
      type,
      source: sourceName,
      title: mtStripTags(title).trim(),
      url: mtResolveUrl(feedUrl, url.trim()),
      image,
      summary,
      publishedAt
    };
  })
    .filter(entry => mtIsFrom2026(entry.publishedAt))
    .sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime())
    .slice(0, 20);
}

function mtFetchRecentMonacards(limit) {
  const maxItems = limit || 10;
  const sinceSec = Math.floor(Date.now() / 1000) - 30 * 86400;
  const res = UrlFetchApp.fetch('https://card.mona.jp/api/card_detail?update_time=' + sinceSec, { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) return [];
  const data = JSON.parse(res.getContentText() || '{}');
  const list = Array.isArray(data) ? data : (data.details || data.data || []);

  return list
    .filter(detail => {
      // テスト用カード（tag=TEST / サーバー移行テスト等）は除外
      const tag = String(detail.tag || '').trim();
      const name = String(detail.card_name || '').trim();
      if (/^test$/i.test(tag) || /サーバー移行テスト/i.test(name)) return false;
      return true;
    })
    .sort((a, b) => {
      // 更新日時ではなく「新規登録日時(regist_time)」降順・同値ならid降順で最新登録カードを優先
      const regDiff = Number(b.regist_time || b.update_time || 0) - Number(a.regist_time || a.update_time || 0);
      if (regDiff !== 0) return regDiff;
      return Number(b.id || 0) - Number(a.id || 0);
    })
    .slice(0, maxItems)
    .map(detail => {
      const assetKey = String(detail.asset || detail.asset_common_name || '').trim();
      const title = String(detail.card_name || detail.asset_common_name || assetKey || '新着モナカード').trim();
      const tagText = String(detail.tag || '').trim();
      const isMonadom = /モナダム|monadom/i.test(`${title} ${tagText}`);
      const url = assetKey
        ? 'https://card.mona.jp/explorer/card_detail?asset=' + encodeURIComponent(assetKey)
        : 'https://card.mona.jp/#' + encodeURIComponent(title);
      const summaryParts = [];
      if (detail.owner_name) summaryParts.push(`作者: ${detail.owner_name}`);
      if (tagText) summaryParts.push(`タグ: ${tagText}`);
      if (detail.add_description) summaryParts.push(String(detail.add_description).slice(0, 60));
      const imgUrl = detail.imgur_url && mtIsSafeHttpUrl(detail.imgur_url) ? String(detail.imgur_url).trim() : '';
      const regSec = Number(detail.regist_time || detail.update_time || 0);
      return {
        type: isMonadom ? 'monadom' : 'monacard',
        source: isMonadom ? 'Knights of Monadom' : '新着Monacard',
        title,
        url,
        image: imgUrl,
        summary: summaryParts.join(' ／ ') || '新着登録モナカード',
        publishedAt: regSec ? new Date(regSec * 1000).toISOString() : new Date().toISOString()
      };
    });
}

const MT_CHAYA_NS = 'urn:deaskmona-ext-ui:feed:1';

/** モナ茶屋の公式 RSS を取得してパースする。通信/HTTPエラー時は null を返す（0件の [] と区別） */
function mtFetchMonachayaFeed(path) {
  const res = UrlFetchApp.fetch('https://monachaya.party' + path, {
    muteHttpExceptions: true,
    headers: { 'User-Agent': 'MonaTimesBot/1.0 (+https://portal.n-ista.org/)' }
  });
  if (res.getResponseCode() !== 200) {
    mtAppendLog('monachaya_feed_error', `${path}: HTTP ${res.getResponseCode()}`);
    return null;
  }
  const ns = XmlService.getNamespace(MT_CHAYA_NS);
  const root = XmlService.parse(res.getContentText('UTF-8')).getRootElement();
  const channel = root ? root.getChild('channel') : null;
  if (!channel) return [];
  return channel.getChildren('item').map(item => {
    const std = name => {
      const el = item.getChild(name);
      return el ? String(el.getText() || '') : '';
    };
    const ext = name => {
      const el = item.getChild(name, ns);
      return el ? String(el.getText() || '') : '';
    };
    const rawPub = std('pubDate');
    const pubObj = rawPub ? new Date(rawPub) : new Date();
    const publishedAt = !isNaN(pubObj.getTime()) ? pubObj.toISOString() : new Date().toISOString();
    return {
      title: std('title').replace(/[\u0000-\u001f]+/g, ' ').trim(),
      url: std('link').trim(),
      guid: std('guid').trim(),
      publishedAt,
      ext
    };
  });
}

/** items シートに残留している旧モナ茶屋行を除去（非表示・削除投稿が残り続けないようにする） */
function mtRemoveLegacyMonachayaSheetRows(itemsSheet) {
  const sheet = itemsSheet || SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MT_SHEETS.items);
  if (!sheet || sheet.getLastRow() < 2) return 0;
  const rows = sheet.getDataRange().getValues();
  const headers = rows[0].map(h => String(h || '').trim());
  const urlCol = headers.indexOf('url');
  if (urlCol < 0) return 0;
  const deleteRows = [];
  for (let r = 1; r < rows.length; r++) {
    const u = String(rows[r][urlCol] || '').trim();
    if (/^https?:\/\/(?:www\.)?monachaya\.party(?:\/|$)/i.test(u)) {
      deleteRows.push(r + 1);
    }
  }
  for (let i = deleteRows.length - 1; i >= 0; i--) {
    sheet.deleteRow(deleteRows[i]);
  }
  return deleteRows.length;
}

/** モナ茶屋公式 RSS (/feed/threads.xml) からアクティブスレッド一覧を取得（Guest投稿・非表示反映対応） */
function mtFetchMonachayaActiveThreads(limit, prevPosMap, prevItems) {
  const prevMap = prevPosMap || {};
  const fallbackItems = Array.isArray(prevItems) ? prevItems : [];
  let feed = null;
  try {
    feed = mtFetchMonachayaFeed('/feed/threads.xml');
  } catch (err) {
    mtAppendLog('monachaya_feed_error', String(err.message || err));
  }
  // 取得失敗時は公式APIへ戻さず（非表示投稿の復活防止）、前回のRSS結果と差分記録を維持する
  if (!feed) return { items: fallbackItems, posMap: prevMap };

  const posMap = {};
  const items = feed.map(f => {
    const tid = f.ext('threadId');
    const postCount = Number(f.ext('postCount') || 0);
    const chainCount = Number(f.ext('chainCount') || 0);
    const guestCount = Number(f.ext('guestCount') || 0);
    const tipRaw = f.ext('tipMona');
    const tipMona = Number(tipRaw || 0);
    const latestKind = f.ext('latestKind') || 'none';
    const createdAt = f.ext('createdAt') || '';
    const lastPos = new Date(f.publishedAt).getTime();
    if (tid) posMap[tid] = { feed: 1, lastPos, postCount };

    // feed: 1 の無い旧API時代の記録は Guest 投稿を数えていないため差分計算に使わない
    const prev = (tid && prevMap[tid] && prevMap[tid].feed === 1) ? prevMap[tid] : null;
    const deltaPosts = prev ? Math.max(0, postCount - Number(prev.postCount || 0)) : 0;
    const isUpdated = Boolean(prev && (lastPos > Number(prev.lastPos || 0) || deltaPosts > 0));
    const newBadge = isUpdated ? (deltaPosts > 0 ? `【+${deltaPosts}新着】` : '【新着更新】') : '';

    const text = f.ext('text').replace(/[\u0000-\u001f\s]+/g, ' ').trim().slice(0, 75);
    const summaryParts = [latestKind === 'none' ? '新しいスレッド' : '最新'];
    if (tipMona > 0) summaryParts.push(`計 ${tipRaw} MONA`);
    if (text) summaryParts.push(`「${text}」`);

    return {
      type: 'site',
      source: 'モナ茶屋（スレッド更新）',
      title: `${newBadge}${f.title || 'モナ茶屋スレッド'}（全${postCount}レス）`,
      url: f.url,
      image: '',
      postCount,
      chainCount,
      guestCount,
      tipMona,
      latestKind,
      createdAt,
      deltaPosts,
      isUpdated,
      summary: summaryParts.join(' ／ ') || 'モナ茶屋のアクティブスレッドです。',
      publishedAt: f.publishedAt
    };
  });

  return { items: items.slice(0, limit || 6), posMap };
}

/**
 * 閲覧フィード向けにモナ茶屋 /feed/threads.xml だけ高頻度（10分キャッシュ）で鮮度更新する。
 * モナ茶屋側の公式指針（5分以上あける・応答5分キャッシュ）に余裕を持たせて600秒TTLとし、
 * 取得失敗時はスナップショットの前回結果へフォールバックする。
 */
function mtGetLiveMonachayaThreadsCached(frontExtras) {
  const fallbackItems = (frontExtras && Array.isArray(frontExtras.featuredMonachaya)) ? frontExtras.featuredMonachaya : [];
  const fallbackTime = (frontExtras && frontExtras.updatedAt) || new Date().toISOString();
  const prevPosMap = (frontExtras && frontExtras.monachayaPosMap) || {};
  const cacheKey = 'mt_monachaya_live_v1';
  try {
    const cache = CacheService.getScriptCache();
    const cachedRaw = cache.get(cacheKey);
    if (cachedRaw) {
      const parsed = JSON.parse(cachedRaw);
      if (parsed && Array.isArray(parsed.items)) {
        return { items: parsed.items, fetchedAt: parsed.fetchedAt || fallbackTime };
      }
    }
    const fresh = mtFetchMonachayaActiveThreads(8, prevPosMap, []);
    const gotFresh = fresh && Array.isArray(fresh.items) && fresh.items.length > 0;
    const result = {
      items: gotFresh ? fresh.items : fallbackItems,
      fetchedAt: gotFresh ? new Date().toISOString() : fallbackTime
    };
    // 成功時は10分(600秒)、失敗フォールバック時は2分(120秒)キャッシュして過負荷を防ぐ
    cache.put(cacheKey, JSON.stringify(result), gotFresh ? 600 : 120);
    return result;
  } catch (err) {
    return { items: fallbackItems, fetchedAt: fallbackTime };
  }
}

/** モナ茶屋公式 RSS (/feed/news.xml) から運営お知らせを取得（コンテンツ・アプデ速報用） */
function mtFetchMonachayaNews(daysWindow) {
  const cutoffMs = Math.max(MT_MIN_PUBLISHED_MS, Date.now() - (daysWindow || 30) * 86400 * 1000);
  try {
    return (mtFetchMonachayaFeed('/feed/news.xml') || [])
      .filter(f => new Date(f.publishedAt).getTime() >= cutoffMs)
      .map(f => ({
        type: 'site',
        kind: 'update',
        updateId: `monachaya_${f.guid}`,
        source: 'モナ茶屋（アップデート）',
        title: f.title,
        url: f.url,
        image: '',
        summary: f.ext('text').replace(/[\u0000-\u001f\s]+/g, ' ').trim().slice(0, 95) || 'モナ茶屋からのお知らせ',
        publishedAt: f.publishedAt
      }));
  } catch (err) {
    mtAppendLog('monachaya_feed_error', String(err.message || err));
    return [];
  }
}

function mtFetchMonatalkArticles(limit) {
  const maxItems = limit || 6;
  const results = [];
  try {
    // 1. トップページHTMLから記事ごとのメイン画像・コメント数を抽出
    const metaById = {};
    try {
      const topRes = UrlFetchApp.fetch('https://monatalk.com/', {
        muteHttpExceptions: true,
        headers: { 'User-Agent': 'MonaTimesBot/1.0 (+https://portal.n-ista.org/)' }
      });
      if (topRes.getResponseCode() === 200) {
        const topHtml = topRes.getContentText() || '';
        const articleRegex = /<article\b[^>]*>([\s\S]*?)<\/article>/gi;
        let m;
        while ((m = articleRegex.exec(topHtml)) !== null) {
          const block = m[1] || '';
          const idMatch = block.match(/article\.php\?id=(\d+)/i);
          if (!idMatch) continue;
          const id = idMatch[1];
          const imgMatch = block.match(/class="item item2"[^>]*>[\s\S]*?<img[^>]+src=["']([^"']+)["']/i);
          const cmtMatch = block.match(/コメント数:\s*(\d+)\s*件/);
          const imgUrl = imgMatch && imgMatch[1] ? mtResolveUrl('https://monatalk.com/', imgMatch[1].trim()) : '';
          metaById[id] = {
            image: mtIsSafeHttpUrl(imgUrl) ? imgUrl : '',
            commentCount: cmtMatch ? Number(cmtMatch[1]) : 0
          };
        }
      }
    } catch (_) {}

    // 2. 公式RSS（全体公開記事のみ配信）から個別記事を取得
    const rssRes = UrlFetchApp.fetch('https://monatalk.com/rss', {
      muteHttpExceptions: true,
      headers: { 'User-Agent': 'MonaTimesBot/1.0 (+https://portal.n-ista.org/)' }
    });
    if (rssRes.getResponseCode() !== 200) return [];
    const xml = XmlService.parse(rssRes.getContentText());
    const root = xml.getRootElement();
    const channel = root.getChild('channel');
    if (!channel) return [];
    const items = channel.getChildren('item') || [];

    for (const item of items.slice(0, maxItems)) {
      const title = mtStripTags(mtChildText(item, 'title') || '無題').trim();
      const url = mtResolveUrl('https://monatalk.com/', String(mtChildText(item, 'link') || '').trim());
      if (!mtIsSafeHttpUrl(url)) continue;
      const author = mtStripTags(mtChildText(item, 'author') || '').trim();
      const desc = mtStripTags(mtChildText(item, 'description') || '').replace(/\s+/g, ' ').trim().slice(0, 90);
      const cats = (item.getChildren('category') || []).map(c => mtStripTags(c.getText()).trim()).filter(Boolean);
      const pub = mtChildText(item, 'pubDate');
      const parsedDate = pub ? new Date(pub) : new Date();
      const publishedAt = isNaN(parsedDate.getTime()) ? new Date().toISOString() : parsedDate.toISOString();

      const idMatch = url.match(/article\.php\?id=(\d+)/i);
      const extra = (idMatch && metaById[idMatch[1]]) || { image: '', commentCount: 0 };

      const summaryParts = [];
      if (author) summaryParts.push(`作者: ${author}`);
      if (cats.length) summaryParts.push(`タグ: ${cats.join(', ')}`);
      if (extra.commentCount > 0) summaryParts.push(`コメント ${extra.commentCount}件`);
      if (desc) summaryParts.push(desc);

      results.push({
        type: 'site',
        source: 'もなとーく',
        title,
        url,
        image: extra.image || '',
        author,
        commentCount: extra.commentCount || 0,
        summary: summaryParts.join(' ／ ') || 'もなとーくの新着記事です。',
        publishedAt
      });
    }
  } catch (_) {}

  return results;
}

function mtFetchMonacharatRecent(limit) {
  const maxItems = limit || 6;
  const results = [];
  try {
    const res = UrlFetchApp.fetch('https://monacharat.s3.ap-northeast-1.amazonaws.com/json/monacharat_history.json', {
      muteHttpExceptions: true,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MonaTimesBot/1.0; +https://portal.n-ista.org/)' }
    });
    if (res.getResponseCode() !== 200) return [];
    const json = JSON.parse(res.getContentText() || '{}');
    const hist = Array.isArray(json.history) ? json.history : [];
    for (let i = hist.length - 1; i >= 0 && results.length < maxItems; i--) {
      const h = hist[i];
      if (!h || !h.ast) continue;
      const ast = String(h.ast).trim();
      const no = h.no !== undefined ? String(h.no) : '';
      const kig = String(h.kig || '').trim();
      const dayRaw = String(h.day || '').trim();
      const blk = h.blk ? `#${h.blk}` : '';
      const isoDay = dayRaw.replace(/\//g, '-');
      const parsed = /^\d{4}-\d{2}-\d{2}$/.test(isoDay) ? new Date(`${isoDay}T12:00:00+09:00`) : null;
      if (!parsed || isNaN(parsed.getTime())) continue;
      const publishedAt = parsed.toISOString();
      if (!mtIsFrom2026(publishedAt)) break;

      const title = `モナキャラット${no ? ' #' + no : ''}${kig ? '「' + kig + '」' : ''}`;
      const summaryParts = [];
      if (kig) summaryParts.push(`季語「${kig}」の新キャラが誕生`);
      else summaryParts.push('新モナキャラットが誕生');
      if (blk) summaryParts.push(`ブロック ${blk}`);
      if (dayRaw) summaryParts.push(dayRaw);

      results.push({
        type: 'monacard',
        kind: 'monacharat',
        source: 'モナキャラット新着',
        title,
        url: `https://monacharat.komikikaku.com/#${encodeURIComponent(ast)}`,
        image: `https://monacharat-img.komikikaku.com/${encodeURIComponent(ast)}_320.png`,
        summary: summaryParts.join(' ／ '),
        publishedAt
      });
    }
  } catch (_) {}
  return results;
}

function mtFormatDropJstShort(iso) {
  const ms = Date.parse(String(iso || ''));
  if (isNaN(ms)) return '';
  const jst = new Date(ms + 9 * 60 * 60 * 1000);
  const pad = n => String(n).padStart(2, '0');
  return `${jst.getUTCMonth() + 1}/${jst.getUTCDate()} ${pad(jst.getUTCHours())}:${pad(jst.getUTCMinutes())} JST`;
}

function mtNormalizeMonacardDropRecord(raw, nowMs) {
  if (!raw || typeof raw !== 'object') return null;
  const meta = (raw._monadrop && typeof raw._monadrop === 'object') ? raw._monadrop : raw;
  const slug = String(meta.slug || raw.slug || '').trim().toLowerCase();
  const rawTitle = String(raw.title || meta.title || meta.asset_name || slug).trim();
  if (!rawTitle) return null;

  const rawStatus = String(meta.status || '').trim().toLowerCase();
  if (rawStatus === 'draft' || rawStatus === 'cancelled') return null;

  const publishedAt = String(raw.date_published || raw.created_at || meta.created_at || raw.date_modified || meta.updated_at || '').trim();
  if (publishedAt && !mtIsFrom2026(publishedAt)) return null;

  const endsAt = String(meta.ends_at || '').trim();
  const endsMs = endsAt ? Date.parse(endsAt) : NaN;
  const curMs = (typeof nowMs === 'number' && !isNaN(nowMs)) ? nowMs : Date.now();
  const effectiveStatus = (rawStatus === 'open' && !isNaN(endsMs) && endsMs <= curMs) ? 'closed' : (rawStatus || 'closed');
  const isOpen = effectiveStatus === 'open';
  const statusLabel = effectiveStatus === 'open'
    ? '受付中'
    : (effectiveStatus === 'distributing'
      ? '配布中'
      : (effectiveStatus === 'completed' ? '配布完了' : '締切済'));

  const assetName = String(meta.asset_name || '').trim();
  const cardName = String(meta.card_name || assetName || '').trim();
  const amountPerWinner = String(meta.amount_per_winner !== undefined && meta.amount_per_winner !== null ? meta.amount_per_winner : '1').trim();
  const maxWinnersRaw = meta.max_winners;
  const maxWinners = (maxWinnersRaw !== undefined && maxWinnersRaw !== null && maxWinnersRaw !== '' && Number(maxWinnersRaw) > 0)
    ? Number(maxWinnersRaw)
    : null;
  const selectionMode = String(meta.selection_mode || 'fcfs').trim().toLowerCase() === 'lottery' ? 'lottery' : 'fcfs';
  const modeLabel = selectionMode === 'lottery' ? '抽選' : '先着';
  const entryCount = Math.max(0, Number(meta.entry_count || 0) || 0);
  const remainingSlots = (meta.remaining_slots !== undefined && meta.remaining_slots !== null && meta.remaining_slots !== '')
    ? Number(meta.remaining_slots)
    : null;

  const shareUrlCandidate = String(meta.share_url || raw.url || meta.public_url || (slug ? `https://drop.n-ista.org/e/${encodeURIComponent(slug)}/` : 'https://drop.n-ista.org/')).trim();
  const shareUrl = mtIsSafeHttpUrl(shareUrlCandidate) ? shareUrlCandidate : 'https://drop.n-ista.org/';

  const imgCandidate = String(meta.card_image || raw.image || meta.og_image || raw.banner_image || '').trim();
  const imgUrl = (imgCandidate && mtIsSafeHttpUrl(imgCandidate)) ? imgCandidate : '';

  const summaryParts = [];
  if (cardName || assetName) {
    const qtyDetail = `${amountPerWinner}枚/人・${modeLabel}${maxWinners ? `・上限${maxWinners}名` : ''}`;
    summaryParts.push(`${cardName || assetName}（${qtyDetail}）`);
  }
  const deadlineShort = mtFormatDropJstShort(endsAt);
  if (deadlineShort) summaryParts.push(`締切: ${deadlineShort}`);
  if (entryCount > 0) summaryParts.push(`応募${entryCount}件`);
  const descRaw = String(raw.description || '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (descRaw) summaryParts.push(descRaw.slice(0, 90));

  return {
    type: 'monacard',
    kind: 'monacard_drop',
    slug,
    assetName,
    cardName,
    amountPerWinner,
    maxWinners,
    selectionMode,
    status: effectiveStatus,
    statusLabel,
    isOpen,
    endsAt,
    entryCount,
    remainingSlots,
    source: isOpen ? 'モナカード配布【受付中】' : `モナカード配布【${statusLabel}】`,
    title: isOpen ? `【配布中】${rawTitle}` : `【${statusLabel}】${rawTitle}`,
    rawTitle,
    url: shareUrl,
    image: imgUrl,
    summary: summaryParts.join(' ／ '),
    publishedAt: publishedAt || new Date(curMs).toISOString()
  };
}

function mtFetchMonacardDrops(limit, budgetCtx) {
  const maxItems = limit || 12;
  const nowMs = Date.now();
  let normalized = [];

  // 第1経路：drop.n-ista.org 公式 JSON Feed 1.1
  try {
    const res = mtTimedFetch('monacard_drop_feed', MT_MONACARD_DROP_FEED_URL, {
      muteHttpExceptions: true,
      followRedirects: true,
      headers: {
        'User-Agent': 'MonaTimesBot/1.0 (+https://portal.n-ista.org/)',
        Accept: 'application/json'
      }
    }, budgetCtx);
    if (res && res.getResponseCode() === 200) {
      const json = JSON.parse(res.getContentText() || '{}');
      if (json && Array.isArray(json.items) && json.items.length > 0) {
        normalized = json.items
          .map(it => mtNormalizeMonacardDropRecord(it, nowMs))
          .filter(Boolean);
      }
    }
  } catch (err) {
    mtAppendLog('monacard_drop_feed_error', String(err.message || err));
  }

  // 第2経路：JSON Feed 取得不可／空時は配布所 GAS ?action=events_list へフォールバック
  if (!normalized.length) {
    try {
      const apiUrl = `${MT_MONACARD_DROP_API_URL}?action=events_list`;
      const res = mtTimedFetch('monacard_drop_api', apiUrl, {
        muteHttpExceptions: true,
        followRedirects: true,
        headers: {
          'User-Agent': 'MonaTimesBot/1.0 (+https://portal.n-ista.org/)',
          Accept: 'application/json'
        }
      }, budgetCtx);
      if (res && res.getResponseCode() === 200) {
        const data = JSON.parse(res.getContentText() || '{}');
        if (data && data.ok === true && Array.isArray(data.events) && data.events.length > 0) {
          const assetNames = [];
          for (const ev of data.events) {
            if (ev && ev.asset_name) assetNames.push(String(ev.asset_name).trim());
          }
          const cardMap = assetNames.length ? mtFetchMonacardDetailsByAssets(assetNames) : {};
          normalized = data.events.map(ev => {
            if (!ev || typeof ev !== 'object') return null;
            const assetKey = String(ev.asset_name || '').trim();
            const card = assetKey ? (cardMap[assetKey] || null) : null;
            const enriched = Object.assign({}, ev, {
              card_name: (card && card.card_name) ? String(card.card_name) : assetKey,
              card_image: (card && card.imgur_url && mtIsSafeHttpUrl(card.imgur_url)) ? String(card.imgur_url).trim() : ''
            });
            return mtNormalizeMonacardDropRecord(enriched, nowMs);
          }).filter(Boolean);
        }
      }
    } catch (err) {
      mtAppendLog('monacard_drop_api_error', String(err.message || err));
    }
  }

  normalized.sort((a, b) => {
    if (Boolean(a.isOpen) !== Boolean(b.isOpen)) return a.isOpen ? -1 : 1;
    const ta = Date.parse(a.publishedAt || '') || 0;
    const tb = Date.parse(b.publishedAt || '') || 0;
    return tb - ta;
  });
  return normalized.slice(0, maxItems);
}

function mtGetLiveMonacardDropsCached(fallbackDrops) {
  const fallback = Array.isArray(fallbackDrops) ? fallbackDrops : [];
  const cacheKey = 'mt_monacard_drops_live_v1';
  try {
    const cache = CacheService.getScriptCache();
    const cachedRaw = cache.get(cacheKey);
    if (cachedRaw) {
      const parsed = JSON.parse(cachedRaw);
      if (Array.isArray(parsed)) return parsed;
    }
    const fresh = mtFetchMonacardDrops(12);
    if (fresh.length > 0) {
      try { cache.put(cacheKey, JSON.stringify(fresh), 300); } catch (_) {}
      return fresh;
    }
    try { cache.put(cacheKey, JSON.stringify(fallback), 120); } catch (_) {}
    return fallback;
  } catch (_) {
    return fallback;
  }
}

function mtFetchMonacottoNewListings(limit) {
  const maxItems = limit || 12;
  try {
    const res = UrlFetchApp.fetch('https://api.monacotto.monatoka.com/get_item', {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify({ body: { searchType: 'new' } }),
      muteHttpExceptions: true
    });
    if (res.getResponseCode() !== 200) return [];
    const json = JSON.parse(res.getContentText() || '{}');
    const rawList = (json.body && Array.isArray(json.body.item)) ? json.body.item.slice(0, maxItems) : [];
    if (!rawList.length) return [];

    // asset と asset_longname の両方で card.mona.jp に照合してカード名・画像を補完
    const queryNames = [];
    for (const x of rawList) {
      if (x.asset) queryNames.push(String(x.asset).trim());
      if (x.asset_longname) queryNames.push(String(x.asset_longname).trim());
    }
    const cardMap = mtFetchMonacardDetailsByAssets(queryNames);
    const nowIso = new Date().toISOString();

    return rawList.map(x => {
      const asset = String(x.asset || '').trim();
      const longname = String(x.asset_longname || '').trim();
      const card = (longname && cardMap[longname]) || (asset && cardMap[asset]) || null;
      const cardName = String((card && card.card_name) || longname || asset || '出品カード').trim();
      const amountToSell = Number(x.amountToSell || 0);
      const amountFree = Number(x.amountFree || 0);
      const soldOut = amountFree <= 0 || String(x.status || '') !== 'onSale';
      const priceStr = x.priceMona !== undefined ? `${x.priceMona} MONA` : '';
      const owner = String(x.ownerName || '').trim();
      let imgUrl = (card && card.imgur_url && mtIsSafeHttpUrl(card.imgur_url)) ? String(card.imgur_url).trim() : '';
      if (!imgUrl && /^MONADOM/i.test(longname || asset) && asset) {
        imgUrl = mtMonadomCardThumbUrl(asset, 0);
      }
      const shopUrl = x.addressMain
        ? 'https://monacotto.monatoka.com/redirect?mainaddress=' + encodeURIComponent(String(x.addressMain).trim())
        : 'https://monacotto.monatoka.com/';

      const summaryParts = [];
      if (priceStr) summaryParts.push(`価格: ${priceStr}`);
      if (soldOut) {
        summaryParts.push(amountToSell > 0 ? `全${amountToSell}枚完売` : '完売');
      } else {
        summaryParts.push(`在庫 ${amountFree}/${amountToSell}`);
      }
      if (owner) summaryParts.push(`出品者: ${owner}`);

      return {
        type: 'monacard',
        kind: 'monacotto',
        soldOut,
        source: soldOut ? 'もなこっと【完売】' : 'もなこっと新着出品',
        title: soldOut ? `【完売】${cardName}` : cardName,
        url: shopUrl,
        image: imgUrl,
        summary: summaryParts.join(' ／ '),
        publishedAt: (card && card.update_time) ? new Date(Number(card.update_time) * 1000).toISOString() : nowIso
      };
    });
  } catch (_) {
    return [];
  }
}

function mtIsLikelyMonaledgeSpam(art) {
  const title = String((art && art.title) || '').trim();
  const author = String((art && art.author) || '').trim();
  const content = String((art && art.content) || '').trim();
  if (!title) return true;

  const hasJa = /[\u3040-\u30ff\u3400-\u9fff]/.test(title);
  // ボット疎通プローブ・テスト投稿（例: t31893probe / # probe）
  if (/^(?:[a-z]\d{3,}[a-z0-9_-]*|test\d*|probe\d*|spam\d*|asdf+|qwerty|hello\s*world)$/i.test(title)) return true;
  if (author && title.toLowerCase() === author.toLowerCase() && !hasJa) return true;
  if (/^https?:\/\//i.test(title)) return true;

  // ニュース記事ではないポリシー・宣伝・SEOスパム系
  const spamRe = /プライバシーポリシー|privacy\s*policy|特定商取引法|利用規約|オンラインカジノ|バイアグラ|無料登録|副業.{0,6}稼ぐ|出会い系|セフレ|エロ動画|casino|betting|viagra|backlink|crypto\s*airdrop|free\s*money|whatsapp.{0,12}invest/i;
  if (spamRe.test(title)) return true;

  if (content) {
    const plain = content.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/[#*_>`\-\s]/g, '');
    if (plain.length < 25) return true;
    if (/^#?\s*(?:probe|test|ping|hello)\b/i.test(content)) return true;
    if (spamRe.test(content.slice(0, 300))) return true;
    const linkCount = (content.match(/https?:\/\//gi) || []).length;
    if (linkCount >= 6 && plain.length < 250) return true;
  }

  return false;
}

function mtFetchMonaledgeArticles(limit) {
  const maxItems = limit || 6;
  const results = [];

  // 1. まず軽量なJSON API (:8443) を試行
  try {
    const res = UrlFetchApp.fetch('https://monaledge.com:8443/?page=1', {
      muteHttpExceptions: true,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MonaTimesBot/1.0; +https://portal.n-ista.org/)' }
    });
    if (res.getResponseCode() === 200) {
      const json = JSON.parse(res.getContentText() || '{}');
      const list = Array.isArray(json.articles) ? json.articles : [];
      for (const a of list) {
        const id = a && a.id;
        const title = String((a && a.title) || '').trim();
        const author = String((a && a.user && a.user.name) || '').trim();
        const content = String((a && a.content) || '').trim();
        const createdAt = (a && a.createdAt) || '';
        if (!id || !title || !mtIsFrom2026(createdAt)) continue;
        if (mtIsLikelyMonaledgeSpam({ title, author, content })) continue;

        const imgMatch = content.match(/https?:\/\/[^\s)"']+\.(?:png|jpe?g|webp|gif)/i);
        const ogp = (a.ogp_path && mtIsSafeHttpUrl(a.ogp_path)) ? String(a.ogp_path).trim() : '';
        const image = ogp || (imgMatch && mtIsSafeHttpUrl(imgMatch[0]) ? imgMatch[0] : '');
        const excerpt = content
          .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
          .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
          .replace(/[#*_>`]/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 85);

        const parts = [];
        if (author) parts.push(`作者: ${author}`);
        if (Number(a.sent_mona || 0) > 0) parts.push(`${Number(a.sent_mona).toFixed(4).replace(/\.?0+$/, '')} MONA`);
        if (excerpt) parts.push(excerpt);

        results.push({
          type: 'site',
          source: 'モナレッジ',
          title,
          url: `https://monaledge.com/article/${encodeURIComponent(id)}`,
          image,
          author,
          summary: parts.join(' ／ ') || 'モナレッジの新着記事です。',
          publishedAt: new Date(createdAt).toISOString()
        });
        if (results.length >= maxItems) break;
      }
      if (results.length > 0) return results;
    }
  } catch (_) {
    // ポート8443がGAS側で制限される場合は443のSSR HTMLへフォールバック
  }

  // 2. フォールバック: https://monaledge.com/ (標準443) のSSRカードHTMLから抽出
  try {
    const res = UrlFetchApp.fetch('https://monaledge.com/', {
      muteHttpExceptions: true,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MonaTimesBot/1.0; +https://portal.n-ista.org/)' }
    });
    if (res.getResponseCode() !== 200) return [];
    const html = res.getContentText() || '';
    const cardRe = /<a[^>]+href=["'](\/article\/(\d+))["'][^>]*class=["'][^"']*v-card--link[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = cardRe.exec(html)) !== null) {
      const id = m[2];
      const block = m[3] || '';
      const titleMatch = block.match(/class=["'][^"']*v-card__text[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
      const authorMatch = block.match(/class=["'][^"']*v-list-item__title[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
      const dateMatch = block.match(/(\d{4})年(\d{1,2})月(\d{1,2})日/);
      const chipMatch = block.match(/class=["']v-chip__content["'][^>]*>([\s\S]*?)<\/span>/i);

      const title = mtStripTags((titleMatch && titleMatch[1]) || '').replace(/\s+/g, ' ').trim();
      const author = mtStripTags((authorMatch && authorMatch[1]) || '').replace(/\s+/g, ' ').trim();
      const category = mtStripTags((chipMatch && chipMatch[1]) || '').replace(/\s+/g, ' ').trim();
      const publishedAt = dateMatch
        ? new Date(`${dateMatch[1]}-${String(dateMatch[2]).padStart(2, '0')}-${String(dateMatch[3]).padStart(2, '0')}T12:00:00+09:00`).toISOString()
        : '';
      if (!title || !publishedAt || !mtIsFrom2026(publishedAt)) continue;
      if (mtIsLikelyMonaledgeSpam({ title, author, content: '' })) continue;

      const parts = [];
      if (author) parts.push(`作者: ${author}`);
      if (category) parts.push(`カテゴリ: ${category}`);
      results.push({
        type: 'site',
        source: 'モナレッジ',
        title,
        url: `https://monaledge.com/article/${encodeURIComponent(id)}`,
        image: '',
        author,
        summary: parts.join(' ／ ') || 'モナレッジの新着記事です。',
        publishedAt
      });
      if (results.length >= maxItems) break;
    }
  } catch (_) {}

  return results;
}

function mtFetchNoteJungjungArticles(limit) {
  const maxItems = limit || 6;
  const results = [];
  try {
    const res = UrlFetchApp.fetch('https://note.com/jungjung/rss', {
      muteHttpExceptions: true,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MonaTimesBot/1.0; +https://portal.n-ista.org/)' }
    });
    if (res.getResponseCode() !== 200) return [];
    const xml = XmlService.parse(res.getContentText());
    const root = xml.getRootElement();
    const channel = root.getChild('channel');
    if (!channel) return [];
    const mediaNs = XmlService.getNamespace('media', 'http://search.yahoo.com/mrss/');
    const items = channel.getChildren('item') || [];
    for (const item of items) {
      const title = mtStripTags(mtChildText(item, 'title') || '').replace(/\s+/g, ' ').trim();
      const url = String(mtChildText(item, 'link') || '').trim();
      const pub = mtChildText(item, 'pubDate');
      const parsedDate = pub ? new Date(pub) : null;
      if (!title || !mtIsSafeHttpUrl(url) || !parsedDate || isNaN(parsedDate.getTime())) continue;
      const publishedAt = parsedDate.toISOString();
      if (!mtIsFrom2026(publishedAt)) continue;

      const rawDesc = mtStripTags(mtChildText(item, 'description') || '')
        .replace(/続きをみる/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 95);
      const thumbEl = item.getChild('thumbnail', mediaNs);
      const rawThumb = thumbEl ? String(thumbEl.getText() || '').trim() : '';
      const image = mtIsSafeHttpUrl(rawThumb) ? rawThumb : '';

      results.push({
        type: 'site',
        source: 'じゅんじゅん（note）',
        title,
        url,
        image,
        summary: rawDesc || 'じゅんじゅん（モナトカ）のnote新着記事です。',
        publishedAt
      });
      if (results.length >= maxItems) break;
    }
  } catch (_) {}
  return results.sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());
}

function mtFetchYoutubeChannelVideos(channelId, sourceName, limit) {
  const maxItems = limit || 5;
  const cid = String(channelId || '').trim();
  if (!/^UC[A-Za-z0-9_-]{22}$/.test(cid)) return [];
  const results = [];
  try {
    const feedUrl = 'https://www.youtube.com/feeds/videos.xml?channel_id=' + encodeURIComponent(cid);
    const res = UrlFetchApp.fetch(feedUrl, {
      muteHttpExceptions: true,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MonaTimesBot/1.0; +https://portal.n-ista.org/)' }
    });
    if (res.getResponseCode() !== 200) return [];
    const xml = XmlService.parse(res.getContentText());
    const root = xml.getRootElement();
    const atomNs = XmlService.getNamespace('http://www.w3.org/2005/Atom');
    const mediaNs = XmlService.getNamespace('media', 'http://search.yahoo.com/mrss/');
    const entries = root.getChildren('entry', atomNs) || [];
    for (const entry of entries) {
      const title = mtStripTags(mtChildText(entry, 'title', atomNs) || '').replace(/\s+/g, ' ').trim();
      const linkEl = entry.getChild('link', atomNs);
      const url = linkEl && linkEl.getAttribute('href') ? String(linkEl.getAttribute('href').getValue() || '').trim() : '';
      const pub = mtChildText(entry, 'published', atomNs) || mtChildText(entry, 'updated', atomNs);
      const parsedDate = pub ? new Date(pub) : null;
      if (!title || !mtIsSafeHttpUrl(url) || !parsedDate || isNaN(parsedDate.getTime())) continue;
      const publishedAt = parsedDate.toISOString();
      if (!mtIsFrom2026(publishedAt)) continue;

      const mediaGroup = entry.getChild('group', mediaNs);
      let image = '';
      let rawDesc = '';
      if (mediaGroup) {
        const thumbEl = mediaGroup.getChild('thumbnail', mediaNs);
        const rawThumb = thumbEl && thumbEl.getAttribute('url') ? String(thumbEl.getAttribute('url').getValue() || '').trim() : '';
        if (mtIsSafeHttpUrl(rawThumb)) image = rawThumb;
        const descEl = mediaGroup.getChild('description', mediaNs);
        if (descEl) {
          rawDesc = mtStripTags(descEl.getText() || '').replace(/\s+/g, ' ').trim().slice(0, 95);
        }
      }

      results.push({
        type: 'site',
        source: sourceName || 'YouTube',
        title,
        url,
        image,
        summary: rawDesc || `${sourceName || 'YouTube'}の新着動画です。`,
        publishedAt
      });
      if (results.length >= maxItems) break;
    }
  } catch (err) {
    mtAppendLog('youtube_feed_error', String(err.message || err));
  }
  return results.sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());
}

function mtDecodeHtmlEntities(text) {
  const named = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
    hellip: '…'
  };
  return String(text || '')
    .replace(/&#(\d+);/g, (m, dec) => {
      const code = parseInt(dec, 10);
      if (isNaN(code) || code < 0 || code > 0x10FFFF) return m;
      try {
        return String.fromCodePoint(code);
      } catch (_) {
        return m;
      }
    })
    .replace(/&#x([0-9a-f]+);/gi, (m, hex) => {
      const code = parseInt(hex, 16);
      if (isNaN(code) || code < 0 || code > 0x10FFFF) return m;
      try {
        return String.fromCodePoint(code);
      } catch (_) {
        return m;
      }
    })
    .replace(/&(amp|lt|gt|quot|apos|nbsp|hellip);/gi, (m, name) => {
      const k = String(name).toLowerCase();
      return Object.prototype.hasOwnProperty.call(named, k) ? named[k] : m;
    });
}

function mtFetchNistaBlogArticles(limit, options) {
  const maxItems = limit || 10;
  const opts = options || {};
  const includeAllYears = opts.includeAllYears === true;
  const results = [];

  const normalizeSummary = (raw) => {
    const clean = mtDecodeHtmlEntities(mtStripTags(String(raw || ''))).replace(/\s+/g, ' ').trim();
    if (!clean) return 'にすた史料編纂局 記録ブログの新着記事です。';
    return clean.length > 95 ? clean.slice(0, 95).replace(/…+$/, '').trim() + '…' : clean;
  };

  // 1. 第一候補: JSON Feed 1.1 (https://n-ista.org/feed.json)
  try {
    const res = UrlFetchApp.fetch('https://n-ista.org/feed.json', {
      muteHttpExceptions: true,
      followRedirects: true,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MonaTimesBot/1.0; +https://portal.n-ista.org/)' }
    });
    if (res.getResponseCode() === 200) {
      const json = JSON.parse(res.getContentText() || '{}');
      const items = Array.isArray(json.items) ? json.items : [];
      for (const item of items) {
        if (!item) continue;
        const title = mtDecodeHtmlEntities(mtStripTags(String(item.title || ''))).replace(/\s+/g, ' ').trim();
        const url = String(item.url || item.id || '').trim();
        const rawDate = String(item.date_published || item.date_modified || '').trim();
        const parsedDate = rawDate ? new Date(rawDate) : null;
        if (!title || !mtIsSafeHttpUrl(url) || !parsedDate || isNaN(parsedDate.getTime())) continue;
        const publishedAt = parsedDate.toISOString();
        if (!includeAllYears && !mtIsFrom2026(publishedAt)) continue;
        const rawImg = String(item.image || '').trim();
        const image = mtIsSafeHttpUrl(rawImg) ? rawImg : '';
        const tags = Array.isArray(item.tags) ? item.tags.map(t => String(t || '').trim()).filter(Boolean) : [];
        results.push({
          type: 'site',
          source: 'にすた史料編纂局',
          title,
          url,
          image,
          summary: normalizeSummary(item.summary || item.content_text || item.content_html || ''),
          tags,
          publishedAt
        });
        if (results.length >= maxItems) break;
      }
      if (results.length > 0) {
        return results.sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());
      }
    } else if (res.getResponseCode() !== 404) {
      mtAppendLog('nista_feed_error', `feed.json HTTP ${res.getResponseCode()}`);
    }
  } catch (err) {
    mtAppendLog('nista_feed_error', `feed.json: ${String(err.message || err)}`);
  }

  // 2. フォールバック: RSS 2.0 (https://n-ista.org/feed.xml)
  // 3. 切替前の保険フォールバック: 旧 Blogger RSS (https://blog.n-ista.org/feeds/posts/default?alt=rss)
  const rssFallbacks = [
    { url: 'https://n-ista.org/feed.xml', source: 'にすた史料編纂局', logTag: 'feed.xml' },
    { url: 'https://blog.n-ista.org/feeds/posts/default?alt=rss', source: '秘密結社にすた', logTag: 'blog_rss' }
  ];
  for (let f = 0; f < rssFallbacks.length; f++) {
    const fb = rssFallbacks[f];
    try {
      const res = UrlFetchApp.fetch(fb.url, {
        muteHttpExceptions: true,
        followRedirects: true,
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MonaTimesBot/1.0; +https://portal.n-ista.org/)' }
      });
      if (res.getResponseCode() !== 200) {
        if (res.getResponseCode() !== 404) mtAppendLog('nista_feed_error', `${fb.logTag} HTTP ${res.getResponseCode()}`);
        continue;
      }
      const xml = XmlService.parse(res.getContentText());
      const root = xml.getRootElement();
      const channel = root.getChild('channel');
      if (!channel) continue;
      const items = channel.getChildren('item') || [];
      for (const item of items) {
        const title = mtDecodeHtmlEntities(mtStripTags(mtChildText(item, 'title') || '')).replace(/\s+/g, ' ').trim();
        const url = String(mtChildText(item, 'link') || mtChildText(item, 'guid') || '').trim();
        const pub = mtChildText(item, 'pubDate');
        const parsedDate = pub ? new Date(pub) : null;
        if (!title || !mtIsSafeHttpUrl(url) || !parsedDate || isNaN(parsedDate.getTime())) continue;
        const publishedAt = parsedDate.toISOString();
        if (!includeAllYears && !mtIsFrom2026(publishedAt)) continue;
        const tags = (item.getChildren('category') || []).map(c => mtDecodeHtmlEntities(mtStripTags(c.getText() || '')).trim()).filter(Boolean);
        const enc = item.getChild('enclosure');
        const rawImg = enc && enc.getAttribute('url') ? String(enc.getAttribute('url').getValue() || '').trim() : '';
        const image = mtIsSafeHttpUrl(rawImg) ? rawImg : '';
        results.push({
          type: 'site',
          source: fb.source,
          title,
          url,
          image,
          summary: normalizeSummary(mtChildText(item, 'description') || ''),
          tags,
          publishedAt
        });
        if (results.length >= maxItems) break;
      }
      if (results.length > 0) {
        return results.sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());
      }
    } catch (err) {
      mtAppendLog('nista_feed_error', `${fb.logTag}: ${String(err.message || err)}`);
    }
  }

  return results;
}

function mtFetchMonaToolsArticles(limit) {
  const maxItems = limit || 6;
  const results = [];
  try {
    const res = UrlFetchApp.fetch('https://mona-tools.com/articles/feed/', {
      muteHttpExceptions: true,
      followRedirects: true,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MonaTimesBot/1.0; +https://portal.n-ista.org/)' }
    });
    if (res.getResponseCode() !== 200) return [];
    const xml = XmlService.parse(res.getContentText());
    const root = xml.getRootElement();
    const channel = root.getChild('channel');
    if (!channel) return [];
    const contentNs = XmlService.getNamespace('content', 'http://purl.org/rss/1.0/modules/content/');
    const items = channel.getChildren('item') || [];
    for (const item of items) {
      const title = mtDecodeHtmlEntities(mtStripTags(mtChildText(item, 'title') || '')).replace(/\s+/g, ' ').trim();
      const url = String(mtChildText(item, 'link') || '').trim();
      const pub = mtChildText(item, 'pubDate');
      const parsedDate = pub ? new Date(pub) : null;
      if (!title || !mtIsSafeHttpUrl(url) || !parsedDate || isNaN(parsedDate.getTime())) continue;
      const publishedAt = parsedDate.toISOString();
      if (!mtIsFrom2026(publishedAt)) continue;

      const rawDescHtml = String(mtChildText(item, 'description') || '');
      const rawContentHtml = String(mtChildText(item, 'encoded', contentNs) || '');
      let rawImg = '';
      const descImgMatch = rawDescHtml.match(/<img[^>]+src=["']([^"']+)["']/i);
      if (descImgMatch && descImgMatch[1]) {
        rawImg = descImgMatch[1];
      } else {
        const contentImgMatch = rawContentHtml.match(/<img[^>]+src=["']([^"']+)["']/i);
        if (contentImgMatch && contentImgMatch[1]) {
          rawImg = contentImgMatch[1];
        } else {
          const enc = item.getChild('enclosure');
          if (enc && enc.getAttribute('url')) {
            rawImg = String(enc.getAttribute('url').getValue() || '');
          }
        }
      }
      const decodedImg = mtDecodeHtmlEntities(rawImg).trim();
      const image = mtIsSafeHttpUrl(decodedImg) ? decodedImg : '';

      let cleanDesc = mtDecodeHtmlEntities(mtStripTags(rawDescHtml))
        .replace(/\[\s*(?:…|\.{3})\s*\]/g, '…')
        .replace(/\s+/g, ' ')
        .trim();
      if (cleanDesc.length > 95) {
        cleanDesc = cleanDesc.slice(0, 95).replace(/…+$/, '').trim() + '…';
      }

      results.push({
        type: 'site',
        source: 'MonaTools Articles',
        title,
        url,
        image,
        summary: cleanDesc || 'MonaTools Articlesの新着記事です。',
        publishedAt
      });
      if (results.length >= maxItems) break;
    }
  } catch (err) {
    mtAppendLog('monatools_feed_error', String(err.message || err));
  }
  return results.sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());
}

function mtFetchMonadomWikiUpdates(limit) {
  const maxItems = limit || 6;
  const results = [];
  const ignoredTitles = /^(?:MenuBar|SideBar|Navigation|InterWikiName|BracketName|FormattingRules|RecentChanges|RecentDeleted|SandBox|FrontPage|:config\/.*)$/i;
  try {
    const res = UrlFetchApp.fetch('https://wikiwiki.jp/monadom/?cmd=rss', {
      muteHttpExceptions: true,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MonaTimesBot/1.0; +https://portal.n-ista.org/)' }
    });
    if (res.getResponseCode() !== 200) return [];
    const xml = res.getContentText() || '';
    const itemRe = /<item>[\s\S]*?<title>([\s\S]*?)<\/title>[\s\S]*?<link>([\s\S]*?)<\/link>[\s\S]*?<description>([\s\S]*?)<\/description>[\s\S]*?<\/item>/gi;
    let m;
    while ((m = itemRe.exec(xml)) !== null) {
      const title = mtStripTags(m[1] || '').replace(/\s+/g, ' ').trim();
      const url = String(m[2] || '').trim();
      const rawDate = mtStripTags(m[3] || '').replace(/\bJST\b/g, '+0900').trim();
      if (!title || ignoredTitles.test(title) || !mtIsSafeHttpUrl(url)) continue;
      const parsed = rawDate ? new Date(rawDate) : null;
      if (!parsed || isNaN(parsed.getTime())) continue;
      const publishedAt = parsed.toISOString();
      if (!mtIsFrom2026(publishedAt)) continue;

      results.push({
        type: 'site',
        source: 'モナダム Wiki',
        title: `${title}（ページ更新）`,
        url,
        image: '',
        summary: `モナダム Wiki* のページ「${title}」が更新されました。`,
        publishedAt
      });
      if (results.length >= maxItems) break;
    }
  } catch (_) {}
  return results.sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());
}

function mtFetchMonatalkNews(daysWindow) {
  const maxAgeDays = daysWindow || 30;
  const cutoffMs = Math.max(MT_MIN_PUBLISHED_MS, Date.now() - maxAgeDays * 86400 * 1000);
  const results = [];
  try {
    // 1. トップページ(index.php)から data-announcement-id ごとの正確な投稿日時を取得
    const dateById = {};
    try {
      const idxRes = UrlFetchApp.fetch('https://monatalk.com/index.php', {
        muteHttpExceptions: true,
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MonaTimesBot/1.0; +https://portal.n-ista.org/)' }
      });
      if (idxRes.getResponseCode() === 200) {
        const idxHtml = idxRes.getContentText() || '';
        const boxRe = /<div[^>]*class=["'][^"']*announcement-box[^"']*["'][^>]*data-announcement-id=["'](\d+)["'][^>]*>([\s\S]*?)<\/details>/gi;
        let bm;
        while ((bm = boxRe.exec(idxHtml)) !== null) {
          const id = bm[1];
          const dm = (bm[2] || '').match(/投稿日:\s*(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})/);
          if (dm) {
            dateById[id] = `${dm[1]}T${dm[2]}+09:00`;
          }
        }
      }
    } catch (_) {}

    // 2. news.php からお知らせ一覧を抽出
    const res = UrlFetchApp.fetch('https://monatalk.com/news.php', {
      muteHttpExceptions: true,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MonaTimesBot/1.0; +https://portal.n-ista.org/)' }
    });
    if (res.getResponseCode() !== 200) return [];
    const html = res.getContentText() || '';
    const itemRe = /<div[^>]*class=["'][^"']*announcement-box[^"']*["'][^>]*data-announcement-id=["'](\d+)["'][^>]*>([\s\S]*?)<\/details>/gi;
    let m;
    while ((m = itemRe.exec(html)) !== null) {
      const annId = m[1];
      const block = m[2] || '';
      const catMatch = block.match(/class=["']announcement-category-label["'][^>]*>([\s\S]*?)<\/span>/i);
      const titleMatch = block.match(/class=["']announcement-title["'][^>]*>([\s\S]*?)<\/span>/i);
      const bodyMatch = block.match(/class=["']announcement-body["'][^>]*>([\s\S]*?)<\/div>/i);
      const category = mtStripTags((catMatch && catMatch[1]) || 'お知らせ').replace(/\s+/g, ' ').trim();
      const title = mtStripTags((titleMatch && titleMatch[1]) || '').replace(/\s+/g, ' ').trim();
      const bodyText = mtStripTags((bodyMatch && bodyMatch[1]) || '').replace(/\s+/g, ' ').trim().slice(0, 95);
      if (!title) continue;

      let pubMs = NaN;
      if (dateById[annId]) {
        pubMs = new Date(dateById[annId]).getTime();
      } else {
        const md = title.match(/^(\d{1,2})\/(\d{1,2})\b/);
        if (md) {
          const now = new Date();
          let year = now.getFullYear();
          const cand = new Date(`${year}-${String(md[1]).padStart(2, '0')}-${String(md[2]).padStart(2, '0')}T12:00:00+09:00`).getTime();
          pubMs = cand > Date.now() + 7 * 86400 * 1000
            ? new Date(`${year - 1}-${String(md[1]).padStart(2, '0')}-${String(md[2]).padStart(2, '0')}T12:00:00+09:00`).getTime()
            : cand;
        }
      }
      if (isNaN(pubMs) || pubMs < cutoffMs) continue;

      results.push({
        type: 'site',
        kind: 'update',
        updateId: `monatalk_news_${annId}`,
        source: `もなとーく（${category}）`,
        title,
        url: `https://monatalk.com/news.php#announcement-${encodeURIComponent(annId)}`,
        image: '',
        summary: bodyText || `もなとーく公式${category}情報`,
        publishedAt: new Date(pubMs).toISOString()
      });
    }
  } catch (_) {}
  return results.sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());
}

function mtFetchChronicleNews(daysWindow) {
  const maxAgeDays = daysWindow || 30;
  const cutoffMs = Math.max(MT_MIN_PUBLISHED_MS, Date.now() - maxAgeDays * 86400 * 1000);
  const results = [];
  try {
    const res = UrlFetchApp.fetch('https://chronicle.coin-yomoyama.site/_news.php', {
      muteHttpExceptions: true,
      followRedirects: true,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MonaTimesBot/1.0; +https://portal.n-ista.org/)' }
    });
    if (res.getResponseCode() !== 200) {
      mtAppendLog('chronicle_http', `status=${res.getResponseCode()}`);
      return [];
    }
    const html = res.getContentText() || '';
    const liRegex = /<li>\s*<a[^>]+href=["']([^"']+)["'][^>]*>\s*<time[^>]+datetime=["'](\d{4}-\d{2}-\d{2})["'][^>]*>[^<]*<\/time>\s*[：:]?\s*([\s\S]*?)<\/a>\s*<\/li>/gi;
    let m;
    while ((m = liRegex.exec(html)) !== null) {
      const href = String(m[1] || '').trim();
      const dateStr = String(m[2] || '').trim();
      const title = mtStripTags(m[3] || '').replace(/\s+/g, ' ').trim();
      if (!href || !title) continue;
      const pubMs = new Date(dateStr + 'T12:00:00+09:00').getTime();
      if (isNaN(pubMs) || pubMs < cutoffMs) continue;
      const absUrl = mtResolveUrl('https://chronicle.coin-yomoyama.site/_news.php', href);
      if (!mtIsSafeHttpUrl(absUrl)) continue;
      results.push({
        type: 'site',
        kind: 'update',
        updateId: `chronicle_${dateStr}_${title.slice(0, 24)}`,
        source: 'Monacard chronicle',
        title,
        url: absUrl,
        image: '',
        summary: `Monacard chronicle 公式お知らせ（${dateStr.replace(/-/g, '/')} 更新）`,
        publishedAt: new Date(pubMs).toISOString()
      });
    }
  } catch (_) {}
  return results.sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());
}

function mtFetchVippoolNews(daysWindow) {
  const maxAgeDays = daysWindow || 30;
  const cutoffMs = Math.max(MT_MIN_PUBLISHED_MS, Date.now() - maxAgeDays * 86400 * 1000);
  const results = [];
  try {
    const res = UrlFetchApp.fetch('https://vippool.net/', {
      muteHttpExceptions: true,
      followRedirects: true,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MonaTimesBot/1.0; +https://portal.n-ista.org/)' }
    });
    if (res.getResponseCode() !== 200) {
      mtAppendLog('vippool_http', `status=${res.getResponseCode()}`);
      return [];
    }
    const html = res.getContentText() || '';
    const accIdx = html.indexOf('id="accordion"');
    const section = accIdx >= 0 ? html.slice(accIdx) : html;
    const chunks = section.split(/<div\s+class=["']panel\s+panel-default["'][^>]*>/i).slice(1);
    const seenIds = new Set();
    for (let chunk of chunks) {
      // 末尾チャンクに後続要素（過去のお知らせリンク等）が混入しないようトリム
      const tailCut = chunk.search(/<a[^>]+href=["'][^"']*page=oldnews|<div[^>]+class=["']panel-footer["']|<\/section>|<footer\b/i);
      if (tailCut >= 0) chunk = chunk.slice(0, tailCut);

      const titleMatch = chunk.match(/<a[^>]+href=["']#collapse\d+["'][^>]*>([\s\S]*?)<\/a>/i);
      const dateMatch = chunk.match(/posted\s+(\d{2})\/(\d{2})\/(\d{4})\s+(\d{2}):(\d{2}):(\d{2})/i);
      if (!titleMatch || !dateMatch) continue;

      const title = mtDecodeHtmlEntities(mtStripTags(titleMatch[1] || '')).replace(/\s+/g, ' ').trim();
      if (!title) continue;

      const mm = dateMatch[1];
      const dd = dateMatch[2];
      const yyyy = dateMatch[3];
      const HH = dateMatch[4];
      const MM = dateMatch[5];
      const SS = dateMatch[6];
      const isoJst = `${yyyy}-${mm}-${dd}T${HH}:${MM}:${SS}+09:00`;
      const pubMs = new Date(isoJst).getTime();
      if (isNaN(pubMs) || pubMs < cutoffMs) continue;

      const stampKey = `${yyyy}${mm}${dd}_${HH}${MM}${SS}`;
      const updateId = `vippool_news_${stampKey}`;
      if (seenIds.has(updateId)) continue;
      seenIds.add(updateId);

      let bodyText = '';
      const bodyIdx = chunk.search(/<div[^>]+class=["']panel-body["'][^>]*>/i);
      if (bodyIdx >= 0) {
        const rawBody = chunk.slice(bodyIdx);
        bodyText = mtDecodeHtmlEntities(mtStripTags(rawBody)).replace(/\s+/g, ' ').trim();
        if (bodyText.length > 95) {
          bodyText = bodyText.slice(0, 95).replace(/…+$/, '').trim() + '…';
        }
      }

      results.push({
        type: 'site',
        kind: 'update',
        updateId,
        source: 'VIP Pool（お知らせ）',
        title,
        url: `https://vippool.net/#news-${stampKey}`,
        image: '',
        summary: bodyText || 'VIP Pool 公式お知らせ',
        publishedAt: new Date(pubMs).toISOString()
      });
    }
  } catch (err) {
    mtAppendLog('vippool_news_error', String(err.message || err));
  }
  return results.sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());
}

function mtMonadomCardThumbUrl(asset, imageNo) {
  const a = String(asset || '').trim();
  if (!a) return '';
  const suffix = (imageNo !== undefined && imageNo !== null && Number(imageNo) !== 0) ? `${a}_${Number(imageNo)}` : a;
  return 'https://knightsofmonadom.monatoka.com/monacard/small/' + encodeURIComponent(suffix) + '_small.png';
}

function mtFetchMonadomDuels(limit) {
  const maxItems = limit || 10;
  try {
    const res = UrlFetchApp.fetch('https://api.knightsofmonadom.monatoka.com/get_history_open', {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify({ body: { action: 'duelHistoryAll' } }),
      muteHttpExceptions: true
    });
    if (res.getResponseCode() !== 200) return [];
    const json = JSON.parse(res.getContentText() || '{}');
    const list = (json.body && Array.isArray(json.body.duelHistory)) ? json.body.duelHistory : [];
    return list.slice(0, maxItems).map(d => {
      const nameA = String(d.duelistAUserName || 'プレイヤーA').trim();
      const nameB = String(d.duelistBUserName || 'プレイヤーB').trim();
      const ptA = d.pointA !== undefined ? d.pointA : '-';
      const ptB = d.pointB !== undefined ? d.pointB : '-';
      const winnerSide = d.duelWinner === 'A' ? 'A' : (d.duelWinner === 'B' ? 'B' : '');
      const winnerName = winnerSide === 'A' ? nameA : (winnerSide === 'B' ? nameB : '引分');
      const rounds = Array.isArray(d.result) ? d.result : [];
      const lastRound = rounds.length ? rounds[rounds.length - 1] : null;
      const monA = (lastRound && lastRound.monsters && lastRound.monsters.A) || '';
      const monB = (lastRound && lastRound.monsters && lastRound.monsters.B) || '';
      const imgNoA = lastRound && lastRound.imageNo ? lastRound.imageNo.A : 0;
      const imgNoB = lastRound && lastRound.imageNo ? lastRound.imageNo.B : 0;
      const imageA = mtMonadomCardThumbUrl(monA, imgNoA);
      const imageB = mtMonadomCardThumbUrl(monB, imgNoB);
      const mainImg = winnerSide === 'B' ? (imageB || imageA) : (imageA || imageB);
      const liveText = (lastRound && lastRound.liveText) ? String(lastRound.liveText).replace(/\s+/g, ' ').trim().slice(0, 90) : '';
      const url = (d.roomId && d.duelNo !== undefined)
        ? `https://knightsofmonadom.monatoka.com/duelhistorydetail?roomid=${encodeURIComponent(d.roomId)}&duelno=${encodeURIComponent(d.duelNo)}`
        : 'https://knightsofmonadom.monatoka.com/duelhistory';
      const summaryParts = [`勝者: ${winnerName}（${rounds.length}R）`];
      if (liveText) summaryParts.push(`実況: ${liveText}…`);
      return {
        type: 'monadom',
        kind: 'duel',
        source: 'モナダム対戦速報',
        title: `Duel #${d.duelNo}: ${nameA} (${ptA} - ${ptB}) ${nameB}`,
        url,
        image: mainImg,
        imageA,
        imageB,
        playerA: nameA,
        playerB: nameB,
        scoreA: ptA,
        scoreB: ptB,
        winnerSide,
        summary: summaryParts.join(' ／ '),
        publishedAt: d.startTime ? new Date(Number(d.startTime)).toISOString() : new Date().toISOString()
      };
    });
  } catch (_) {
    return [];
  }
}

function mtFetchMonadomOfficialCards(limit) {
  const maxItems = limit || 10;
  try {
    const res = UrlFetchApp.fetch('https://api.knightsofmonadom.monatoka.com/get_registered_card', {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify({ body: {} }),
      muteHttpExceptions: true
    });
    if (res.getResponseCode() !== 200) return [];
    const json = JSON.parse(res.getContentText() || '{}');
    const list = Array.isArray(json.body) ? json.body : [];
    return list
      .filter(c => c && c.status === 'enabled' && c.asset)
      .sort((a, b) => Number(b.cardNo || 0) - Number(a.cardNo || 0))
      .slice(0, maxItems)
      .map(c => {
        const asset = String(c.asset).trim();
        const title = String(c.name || c.asset_longname || asset).trim();
        const parts = [];
        if (c.cardNo !== undefined) parts.push(`No.${c.cardNo}`);
        if (c.attribute) parts.push(`属性: ${c.attribute}`);
        if (c.creater) parts.push(`作者: ${c.creater}`);
        if (c.feature) parts.push(String(c.feature).slice(0, 60));
        return {
          type: 'monadom',
          kind: 'card',
          source: 'モナダム公式カード',
          title,
          url: 'https://card.mona.jp/explorer/card_detail?asset=' + encodeURIComponent(asset),
          image: mtMonadomCardThumbUrl(asset, 0),
          summary: parts.join(' ／ ') || 'Knights of Monadom 登録カード',
          publishedAt: new Date().toISOString()
        };
      });
  } catch (_) {
    return [];
  }
}

function mtFetchMonadomFeedCached() {
  const cache = CacheService.getScriptCache();
  const cacheKey = 'monadom_feed_v1';
  const cached = cache.get(cacheKey);
  if (cached) {
    try {
      return JSON.parse(cached);
    } catch (_) {}
  }

  const duels = mtFetchMonadomDuels(10);
  const cards = mtFetchMonadomOfficialCards(10);
  const payload = {
    ok: true,
    updatedAt: new Date().toISOString(),
    duels,
    cards
  };
  try {
    const serialized = JSON.stringify(payload);
    if (serialized.length < 95000) cache.put(cacheKey, serialized, 120);
  } catch (_) {}
  return payload;
}

function mtFetchMonacardFeedCached() {
  const cache = CacheService.getScriptCache();
  const cacheKey = 'monacard_feed_v1';
  const cached = cache.get(cacheKey);
  if (cached) {
    try {
      return JSON.parse(cached);
    } catch (_) {}
  }

  const items = mtFetchRecentMonacards(12);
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

const MT_MINING_CACHE_KEY = 'solar_mining_status_v1';
const MT_MINING_CACHE_TTL_SEC = 180; // 3分キャッシュ
const MT_MINING_OPEN_METEO_URL = 'https://api.open-meteo.com/v1/forecast?latitude=35.4437&longitude=139.6380&current=is_day,shortwave_radiation,weather_code&daily=weather_code,sunshine_duration&forecast_days=1&timezone=Asia%2FTokyo';
const MT_MINING_VIPPOOL_PUBLIC_URL = 'https://vippool.net/index.php?page=api&action=public';

function mtSolarWeatherLabelFromCode(code) {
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

function mtParseMiningJsonResponse(res) {
  if (!res || typeof res.getResponseCode !== 'function') return null;
  if (res.getResponseCode() !== 200) return null;
  try {
    return JSON.parse(res.getContentText() || '');
  } catch (_) {
    return null;
  }
}

function mtFetchMiningStatusCached(options) {
  const opts = options || {};
  const cache = CacheService.getScriptCache();
  if (!opts.bypassCache) {
    const cached = cache.get(MT_MINING_CACHE_KEY);
    if (cached) {
      try {
        const parsed = JSON.parse(cached);
        if (parsed && parsed.ok && parsed.state) return parsed;
      } catch (_) {}
    }
  }

  const nowDate = opts.now instanceof Date ? opts.now : new Date();
  const jstIso = mtFormatJstIso(nowDate);
  const jstOffset = new Date(nowDate.getTime() + 9 * 3600 * 1000);
  const jstMinutes = jstOffset.getUTCHours() * 60 + jstOffset.getUTCMinutes();
  const inSolarWindow = jstMinutes >= 360 && jstMinutes <= 930; // 06:00 - 15:30 JST

  const apiKey = String(PropertiesService.getScriptProperties().getProperty('VIPPOOL_API_KEY') || '').trim();
  const reqs = [
    { url: MT_MINING_OPEN_METEO_URL, muteHttpExceptions: true },
    { url: MT_MINING_VIPPOOL_PUBLIC_URL, muteHttpExceptions: true }
  ];
  if (apiKey) {
    reqs.push({
      url: 'https://vippool.net/index.php?page=api&action=getuserstatus&api_key=' + encodeURIComponent(apiKey),
      muteHttpExceptions: true
    });
  }

  let responses = [];
  let fetchFailed = false;
  try {
    responses = UrlFetchApp.fetchAll(reqs);
  } catch (_) {
    fetchFailed = true;
    responses = reqs.map((req) => {
      try {
        return UrlFetchApp.fetch(req.url, { muteHttpExceptions: true });
      } catch (__) {
        return null;
      }
    });
  }

  const meteo = mtParseMiningJsonResponse(responses[0]);
  const poolPublic = mtParseMiningJsonResponse(responses[1]);
  const userStatus = apiKey ? mtParseMiningJsonResponse(responses[2]) : null;
  if (fetchFailed && !meteo && !poolPublic && !userStatus) {
    // APIキーやURLをログに出さない
    mtAppendLog('mining_fetch_error', 'all_endpoints_failed');
  }

  let weather = {
    label: '取得中',
    radiationWm2: null,
    isDay: jstMinutes >= 360 && jstMinutes <= 1050
  };
  let dailyCode = 0;
  let sunshineHours = 0;
  let currentCode = 0;

  if (meteo && meteo.current) {
    currentCode = Number(meteo.current.weather_code ?? 0);
    const rad = Number(meteo.current.shortwave_radiation ?? 0);
    const isDay = Number(meteo.current.is_day ?? 0) === 1;
    dailyCode = Number((meteo.daily && meteo.daily.weather_code && meteo.daily.weather_code[0]) ?? currentCode);
    const sunSec = Number((meteo.daily && meteo.daily.sunshine_duration && meteo.daily.sunshine_duration[0]) ?? 0);
    sunshineHours = sunSec / 3600;
    weather = {
      label: mtSolarWeatherLabelFromCode(currentCode),
      radiationWm2: Number.isFinite(rad) ? Math.round(rad) : null,
      isDay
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
        lastBlock: Number.isFinite(Number(poolPublic.last_block)) ? Number(poolPublic.last_block) : null
      }
    : null;

  const userData = userStatus && userStatus.getuserstatus
    ? userStatus.getuserstatus.data
    : (userStatus ? userStatus.data : null);
  const rawHashrateKh = userData && userData.hashrate !== undefined ? Number(userData.hashrate) : NaN;

  let mode = 'weather-fallback';
  let state = 'standby';
  let active = false;
  let hashrateMhs = null;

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
    } else if (jstMinutes < 540) {
      const isSunnyMorning = Boolean(meteo && dailyCode <= 2 && sunshineHours >= 5.0 && currentCode <= 2);
      state = isSunnyMorning ? 'online' : 'standby';
      active = isSunnyMorning;
    } else {
      const clearEnough = currentCode <= 2 || rad >= 350;
      const isSolarOnline = Boolean(meteo && weather.isDay && clearEnough && rad >= 200);
      state = isSolarOnline ? 'online' : 'standby';
      active = isSolarOnline;
    }
  }

  const payload = {
    ok: true,
    source: 'gas',
    updatedAt: jstIso,
    state,
    mode,
    worker: {
      active,
      hashrateMhs
    },
    weather,
    pool
  };

  if (meteo || poolPublic || userStatus) {
    try {
      cache.put(MT_MINING_CACHE_KEY, JSON.stringify(payload), MT_MINING_CACHE_TTL_SEC);
    } catch (_) {}
  }
  return payload;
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
  const unique = Array.from(new Set((assetNames || []).filter(Boolean))).slice(0, 25);
  if (!unique.length) return map;

  try {
    // GETの方がcard.mona.jpで安定して詳細を取得できる（長大URL時のみPOSTへフォールバック）
    const joined = unique.join(',');
    const url = 'https://card.mona.jp/api/card_detail?assets=' + encodeURIComponent(joined);
    const res = url.length < 1800
      ? UrlFetchApp.fetch(url, { muteHttpExceptions: true })
      : UrlFetchApp.fetch('https://card.mona.jp/api/card_detail', {
          method: 'post',
          payload: { assets: joined },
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

function mtFetchMpchainNetwork() {
  try {
    const res = UrlFetchApp.fetch('https://mpchain.info/api/network', { muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) return null;
    const json = JSON.parse(res.getContentText() || '{}');
    const main = json.network_info && json.network_info.mainnet;
    if (!main) return null;
    return {
      blockHeight: Number(main.block_height || 0),
      txIndex: Number(main.tx_index || 0),
      unconfirmedMona: Number((main.unconfirmed && main.unconfirmed.mona) || 0),
      unconfirmedXmp: Number((main.unconfirmed && main.unconfirmed.xmp) || 0)
    };
  } catch (_) {
    return null;
  }
}

function mtFormatMpchainTxAsEntry(tx) {
  if (!tx || typeof tx !== 'object') return null;
  const txType = String(tx.tx_type || tx.type || 'Transaction');
  const txHash = String(tx.tx_hash || tx.txid || '').trim();
  const blockIndex = tx.block_index ? `#${tx.block_index}` : '';
  const ts = tx.timestamp !== undefined ? Number(tx.timestamp) : (tx.block_time !== undefined ? Number(tx.block_time) : null);
  const publishedAt = ts && !isNaN(ts) ? new Date(ts < 1e12 ? ts * 1000 : ts).toISOString() : new Date().toISOString();
  const url = txHash
    ? 'https://mpchain.info/tx/' + encodeURIComponent(txHash)
    : (tx.tx_index ? 'https://mpchain.info/tx/' + encodeURIComponent(String(tx.tx_index)) : 'https://mpchain.info/');

  let source = 'Monaparty';
  let title = '';
  const parts = [];

  if (txType === 'Issuance') {
    const assetName = String(tx.asset_longname || tx.asset || 'アセット');
    source = 'Monaparty 発行';
    title = `アセット発行: ${assetName}`;
    if (tx.quantity !== undefined && tx.quantity !== '') parts.push(`発行量: ${tx.quantity}`);
    if (tx.locked === true || tx.locked === 1) parts.push('ロック済');
    if (tx.description) parts.push(String(tx.description).slice(0, 60));
  } else if (txType === 'Dispenser') {
    const assetName = String(tx.asset_longname || tx.asset || 'アセット');
    source = 'Monaparty 販売';
    title = `ディスペンサー: ${assetName}`;
    const priceMona = tx.satoshis_per_unit !== undefined && !isNaN(Number(tx.satoshis_per_unit))
      ? (Number(tx.satoshis_per_unit) / 1e8).toFixed(4).replace(/\.?0+$/, '') + ' MONA'
      : (tx.mainchainrate ? `${tx.mainchainrate} MONA` : '');
    if (priceMona) parts.push(`価格: ${priceMona}`);
    if (tx.give_quantity !== undefined) parts.push(`1回配布: ${tx.give_quantity}`);
    if (tx.give_remaining !== undefined) parts.push(`残数: ${tx.give_remaining}`);
  } else if (txType === 'Dispense') {
    const assetName = String(tx.asset_longname || tx.asset || 'アセット');
    source = 'Monaparty 購入';
    title = `ディスペンサー約定: ${assetName}`;
    if (tx.dispense_quantity !== undefined) parts.push(`数量: ${tx.dispense_quantity}`);
  } else if (txType === 'Order') {
    const giveAsset = String(tx.give_asset_longname || tx.give_asset || '');
    const getAsset = String(tx.get_asset_longname || tx.get_asset || '');
    source = 'Monaparty DEX';
    title = `DEX注文: ${giveAsset} → ${getAsset}`;
    if (tx.give_quantity && tx.get_quantity) {
      parts.push(`${tx.give_quantity} ${giveAsset} ⇔ ${tx.get_quantity} ${getAsset}`);
    }
    if (tx.status) parts.push(`状態: ${tx.status}`);
  } else if (txType === 'Send') {
    const assetName = String(tx.asset_longname || tx.asset || 'アセット');
    source = 'Monaparty 送金';
    title = `送金: ${tx.quantity || ''} ${assetName}`.trim();
    if (tx.memo) parts.push(`メモ: ${String(tx.memo).slice(0, 50)}`);
  } else if (txType === 'Broadcast') {
    source = 'Monaparty 告知';
    title = `ブロードキャスト: ${String(tx.text || 'オンチェーン告知').slice(0, 48)}`;
    if (tx.value !== undefined && tx.value !== null) parts.push(`値: ${tx.value}`);
  } else {
    source = `Monaparty (${txType})`;
    const assetName = String(tx.asset_longname || tx.asset || '').trim();
    title = assetName ? `${txType}: ${assetName}` : `オンチェーン ${txType} (TX #${tx.tx_index || ''})`;
    if (tx.status) parts.push(`状態: ${tx.status}`);
  }

  if (blockIndex) parts.push(`ブロック ${blockIndex}`);
  return {
    type: 'onchain',
    source,
    title,
    url,
    summary: parts.join(' ／ ') || `Monaparty オンチェーンイベント (${txType})`,
    publishedAt
  };
}

function mtTrimNumStr(v) {
  const s = String(v === undefined || v === null ? '' : v).trim();
  if (!s) return '';
  return s.indexOf('.') >= 0 ? s.replace(/\.?0+$/, '') : s;
}

function mtResolveMonapablockAssetLabel(asset, longname, desc) {
  const inline = mtParseInlineMonacardMeta(desc);
  const base = String(longname || asset || '').trim() || '不明アセット';
  if (inline && inline.name) {
    return `${String(inline.name).trim()}（${base}）`;
  }
  return base;
}

function mtFetchMonapablockOnchainEvents(limitCount) {
  const maxItems = limitCount || 24;
  const reqs = [
    { url: 'https://mb.monachaya.party/v2/issuances?limit=8&verbose=true', muteHttpExceptions: true },
    { url: 'https://mb.monachaya.party/v2/dispensers?status=0&limit=6&verbose=true', muteHttpExceptions: true },
    { url: 'https://mb.monachaya.party/v2/dispenses?limit=6&verbose=true', muteHttpExceptions: true },
    { url: 'https://mb.monachaya.party/v2/dividends?limit=6&verbose=true', muteHttpExceptions: true },
    { url: 'https://mb.monachaya.party/v2/broadcasts?limit=5&verbose=true', muteHttpExceptions: true }
  ];

  let responses = [];
  try {
    responses = UrlFetchApp.fetchAll(reqs);
  } catch (_) {
    return [];
  }

  const parseList = (idx) => {
    try {
      const r = responses[idx];
      if (!r || r.getResponseCode() !== 200) return [];
      const j = JSON.parse(r.getContentText() || '{}');
      return Array.isArray(j.result) ? j.result : [];
    } catch (_) {
      return [];
    }
  };

  const results = [];
  const seenUrl = {};
  const pushEntry = (entry) => {
    if (!entry || !entry.url || seenUrl[entry.url]) return;
    if (!mtIsFrom2026(entry.publishedAt)) return;
    seenUrl[entry.url] = true;
    results.push(entry);
  };

  // 1. 新規アセット発行・ロック（issuances）
  for (const x of parseList(0)) {
    if (x.status && x.status !== 'valid') continue;
    const label = mtResolveMonapablockAssetLabel(x.asset, x.asset_longname, x.description);
    if (/(?:^|\b)TEST(?:\b|$)|サーバー移行テスト/i.test(label)) continue;
    const txHash = String(x.tx_hash || '').trim();
    const url = txHash ? 'https://mpchain.info/tx/' + encodeURIComponent(txHash) : 'https://mb.monachaya.party/ui/';
    const qty = mtTrimNumStr(x.quantity_normalized !== undefined ? x.quantity_normalized : x.quantity);
    const evKind = x.locked ? 'ロック' : (String(x.asset_events || '').indexOf('creation') >= 0 ? '新規発行' : '追加発行・更新');
    const parts = [];
    if (qty && qty !== '0') parts.push(`数量: ${qty}`);
    if (x.locked) parts.push('供給量ロック');
    if (x.description && !String(x.description).trim().startsWith('{')) {
      parts.push(String(x.description).replace(/\s+/g, ' ').trim().slice(0, 60));
    }
    if (x.block_index) parts.push(`ブロック #${x.block_index}`);
    const publishedAt = x.block_time ? new Date(Number(x.block_time) * 1000).toISOString() : new Date().toISOString();
    pushEntry({
      type: 'onchain',
      source: 'Monaparty 新規発行',
      title: `${evKind}: ${label}`,
      url,
      summary: parts.join(' ／ ') || 'Monaparty のアセット発行イベントです。',
      publishedAt
    });
  }

  // 2. ディスペンサー新規設置（dispensers）
  for (const x of parseList(1)) {
    const info = x.asset_info || {};
    const label = mtResolveMonapablockAssetLabel(x.asset, info.asset_longname, info.description);
    if (/(?:^|\b)TEST(?:\b|$)|サーバー移行テスト/i.test(label)) continue;
    const txHash = String(x.tx_hash || '').trim();
    const url = txHash ? 'https://mpchain.info/tx/' + encodeURIComponent(txHash) : 'https://mb.monachaya.party/ui/';
    const price = mtTrimNumStr(x.satoshirate_normalized);
    const giveQty = mtTrimNumStr(x.give_quantity_normalized);
    const rem = mtTrimNumStr(x.give_remaining_normalized);
    const parts = [];
    if (price) parts.push(`価格: ${price} MONA`);
    if (giveQty) parts.push(`1回: ${giveQty}`);
    if (rem) parts.push(`残数: ${rem}`);
    if (x.block_index) parts.push(`ブロック #${x.block_index}`);
    const publishedAt = x.block_time ? new Date(Number(x.block_time) * 1000).toISOString() : new Date().toISOString();
    pushEntry({
      type: 'onchain',
      source: 'Monaparty ディスペンサー',
      title: `ディスペンサー設置: ${label}`,
      url,
      summary: parts.join(' ／ ') || 'Monaparty ディスペンサーが設置されました。',
      publishedAt
    });
  }

  // 3. ディスペンサー購入成立（dispenses）
  for (const x of parseList(2)) {
    const info = x.asset_info || {};
    const label = mtResolveMonapablockAssetLabel(x.asset, info.asset_longname, info.description);
    const txHash = String(x.tx_hash || '').trim();
    const url = txHash ? 'https://mpchain.info/tx/' + encodeURIComponent(txHash) : 'https://mb.monachaya.party/ui/';
    const qty = mtTrimNumStr(x.dispense_quantity_normalized);
    const paid = mtTrimNumStr(x.btc_amount_normalized);
    const parts = [];
    if (qty) parts.push(`取得数量: ${qty}`);
    if (paid) parts.push(`支払: ${paid} MONA`);
    if (x.block_index) parts.push(`ブロック #${x.block_index}`);
    const publishedAt = x.block_time ? new Date(Number(x.block_time) * 1000).toISOString() : new Date().toISOString();
    pushEntry({
      type: 'onchain',
      source: 'Monaparty ディスペンサー購入',
      title: `購入成立: ${label}`,
      url,
      summary: parts.join(' ／ ') || 'ディスペンサーで購入が成立しました。',
      publishedAt
    });
  }

  // 4. トークン配当（dividends）
  for (const x of parseList(3)) {
    if (x.status && x.status !== 'valid') continue;
    const info = x.asset_info || {};
    const targetLabel = mtResolveMonapablockAssetLabel(x.asset, info.asset_longname, info.description);
    const divInfo = x.dividend_asset_info || {};
    const divLabel = String(divInfo.asset_longname || x.dividend_asset || '').trim();
    const txHash = String(x.tx_hash || '').trim();
    const url = txHash ? 'https://mpchain.info/tx/' + encodeURIComponent(txHash) : 'https://mb.monachaya.party/ui/';
    const perUnit = mtTrimNumStr(x.quantity_per_unit_normalized);
    const parts = [];
    if (divLabel) parts.push(`配当トークン: ${divLabel}`);
    if (perUnit) parts.push(`1単位あたり: ${perUnit}`);
    if (x.block_index) parts.push(`ブロック #${x.block_index}`);
    const publishedAt = x.block_time ? new Date(Number(x.block_time) * 1000).toISOString() : new Date().toISOString();
    pushEntry({
      type: 'onchain',
      source: 'Monaparty 配当',
      title: `配当配布: ${targetLabel} → ${divLabel}`,
      url,
      summary: parts.join(' ／ ') || '保有者向けトークン配当が配布されました。',
      publishedAt
    });
  }

  // 5. オンチェーン告知（broadcasts：機械的オラクル電文 @b.m 等は除外）
  for (const x of parseList(4)) {
    if (x.status && x.status !== 'valid') continue;
    const text = String(x.text || '').replace(/\s+/g, ' ').trim();
    if (!text || /^@b\.m\b/i.test(text)) continue;
    const txHash = String(x.tx_hash || '').trim();
    const url = txHash ? 'https://mpchain.info/tx/' + encodeURIComponent(txHash) : 'https://mb.monachaya.party/ui/';
    const parts = [text.slice(0, 80)];
    if (x.block_index) parts.push(`ブロック #${x.block_index}`);
    const publishedAt = x.block_time ? new Date(Number(x.block_time) * 1000).toISOString() : new Date().toISOString();
    pushEntry({
      type: 'onchain',
      source: 'Monaparty 告知',
      title: `オンチェーン告知: ${text.slice(0, 42)}`,
      url,
      summary: parts.join(' ／ '),
      publishedAt
    });
  }

  return results
    .sort((a, b) => new Date(b.publishedAt || 0).getTime() - new Date(a.publishedAt || 0).getTime())
    .slice(0, maxItems);
}

function mtFetchOnchainEvents(limitCount, networkInfo, scanOverride) {
  const maxItems = limitCount || 10;
  const net = networkInfo || mtFetchMpchainNetwork();
  if (!net || !net.txIndex) return [];

  // DEXの機械的注文(Order/Cancel)を除外し、発行・ディスペンサー・告知・送付などの注目イベントを抽出
  const ignoredTypes = { Order: true, Cancel: true };
  const highlightTypes = { Issuance: true, Dispenser: true, Dispense: true, Broadcast: true, Dividend: true };
  const highlighted = [];
  const others = [];
  const maxScan = scanOverride ? Math.max(1, Math.min(40, Number(scanOverride))) : 25;
  const batchSize = 15;

  for (let offset = 0; offset < maxScan && (highlighted.length + others.length) < maxItems; offset += batchSize) {
    const requests = [];
    for (let j = 0; j < batchSize && (offset + j) < maxScan; j++) {
      const idx = net.txIndex - (offset + j);
      if (idx <= 0) break;
      requests.push({
        url: 'https://mpchain.info/api/tx/' + idx,
        muteHttpExceptions: true
      });
    }
    if (!requests.length) break;

    try {
      const responses = UrlFetchApp.fetchAll(requests);
      for (const res of responses) {
        if (res.getResponseCode() !== 200) continue;
        try {
          const tx = JSON.parse(res.getContentText() || '{}');
          if (!tx || tx.error) continue;
          const txType = String(tx.tx_type || tx.type || '');
          if (ignoredTypes[txType]) continue;
          const entry = mtFormatMpchainTxAsEntry(tx);
          if (!entry) continue;
          if (highlightTypes[txType]) {
            highlighted.push(entry);
          } else {
            others.push(entry);
          }
        } catch (_) {}
      }
    } catch (_) {
      break;
    }
  }

  return highlighted.concat(others).slice(0, maxItems);
}

function mtSummarizeOnchainWithGemini(network, txs, budgetCtx) {
  const counts = {};
  const highlights = [];
  for (const tx of (txs || [])) {
    const label = String(tx.source || 'Monaparty');
    counts[label] = (counts[label] || 0) + 1;
    if (highlights.length < 5) {
      highlights.push(`${tx.title}（${tx.summary}）`);
    }
  }
  const breakdown = Object.keys(counts).map(k => `${k}:${counts[k]}件`).join('、');
  const blockText = network && network.blockHeight ? `最新ブロック #${network.blockHeight}` : 'モナコインチェーン';
  const unconfText = network ? `未確認TXはMONA ${network.unconfirmedMona || 0}件・XMP ${network.unconfirmedXmp || 0}件` : '';
  const fallbackSummary = `${blockText}。${unconfText ? unconfText + '。' : ''}${breakdown ? 'DEX注文を除いた直近の注目イベントは' + breakdown + 'です。' : '直近では新規発行・ディスペンサー等の目立った動きは落ち着いています。'}`;

  try {
    const prompt = [
      'あなたはモナコイン情報紙「モナコイニック・タイムズ」の編集者です。',
      '次のブロックチェーン実データをもとに、読者向けの「本日のオンチェーン概況」を日本語で2〜3文（130文字以内、見出し・記号装飾なし）で簡潔に要約してください。',
      `ネットワーク: ${blockText} / 最新TX #${(network && network.txIndex) || '-'} / ${unconfText}`,
      `直近イベント内訳: ${breakdown || 'なし'}`,
      `主なイベント:\n${highlights.join('\n') || 'なし'}`
    ].join('\n');

    const text = mtCallGeminiText(prompt, { logTag: 'gemini_onchain_error', budgetCtx });
    return (text || fallbackSummary).trim();
  } catch (_) {
    return fallbackSummary;
  }
}

function mtWriteSportsArticleForDuel(duel, budgetCtx) {
  if (!duel) return null;
  const winnerName = duel.winnerSide === 'A' ? duel.playerA : (duel.winnerSide === 'B' ? duel.playerB : '両者');
  const fallbackHeadline = `${winnerName}が制す！ ${duel.playerA} (${duel.scoreA}-${duel.scoreB}) ${duel.playerB}`;
  const fallbackBody = duel.summary || `モナダム Duel #${duel.duelNo} は ${duel.scoreA}-${duel.scoreB} で ${winnerName} が勝利を収めました。`;

  try {
    const prompt = [
      'あなたはモナコイン新聞「モナコイニック・タイムズ」のスポーツ面記者です。',
      '次のモナダム対戦結果をもとに、スポーツ新聞の観戦記風に JSON のみで出力してください。',
      '形式: {"headline":"30文字以内の熱い見出し","body":"日本語2〜3文・130文字以内の観戦記"}',
      `試合: ${duel.title}`,
      `詳細: ${duel.summary}`
    ].join('\n');

    const text = mtCallGeminiText(prompt, { jsonMode: true, logTag: 'gemini_duel_error', budgetCtx });
    if (text) {
      const parsed = JSON.parse(text || '{}');
      return Object.assign({}, duel, {
        usedAI: true,
        sportsHeadline: String(parsed.headline || fallbackHeadline).trim(),
        sportsBody: String(parsed.body || fallbackBody).trim()
      });
    }
  } catch (_) {}

  return Object.assign({}, duel, {
    usedAI: false,
    sportsHeadline: fallbackHeadline,
    sportsBody: fallbackBody
  });
}

function mtGetFrontPageExtrasCached() {
  const cache = CacheService.getScriptCache();
  const cacheKey = 'front_extras_v1';
  const cached = cache.get(cacheKey);
  if (cached) {
    try {
      return JSON.parse(cached);
    } catch (_) {}
  }

  const onchainDigest = mtGetOnchainDigestCached();
  const duels = mtFetchMonadomDuels(1);
  const monadomSpotlight = duels.length ? mtWriteSportsArticleForDuel(duels[0]) : null;
  const featuredMonacards = mtFetchRecentMonacards(4).filter(c => c.type === 'monacard').slice(0, 3);
  const featuredOnchain = mtFetchOnchainEvents(3);

  const extras = {
    onchainDigest,
    monadomSpotlight,
    featuredMonacards,
    featuredOnchain
  };
  try {
    const serialized = JSON.stringify(extras);
    if (serialized.length < 95000) cache.put(cacheKey, serialized, 1800);
  } catch (_) {}
  return extras;
}

function mtGetOnchainDigestCached() {
  const cache = CacheService.getScriptCache();
  const cacheKey = 'onchain_digest_v1';
  const cached = cache.get(cacheKey);
  if (cached) {
    try {
      return JSON.parse(cached);
    } catch (_) {}
  }

  const network = mtFetchMpchainNetwork();
  const txs = mtFetchOnchainEvents(10, network);
  const summary = mtSummarizeOnchainWithGemini(network, txs);
  const digest = {
    updatedAt: new Date().toISOString(),
    blockHeight: (network && network.blockHeight) || null,
    txIndex: (network && network.txIndex) || null,
    unconfirmedMona: (network && network.unconfirmedMona) || 0,
    unconfirmedXmp: (network && network.unconfirmedXmp) || 0,
    eventCount: txs.length,
    summary
  };
  try {
    // AI要約コストを抑えるため30分キャッシュ
    cache.put(cacheKey, JSON.stringify(digest), 1800);
  } catch (_) {}
  return digest;
}

function mtFetchOnchainFeedCached() {
  const cache = CacheService.getScriptCache();
  const cacheKey = 'onchain_feed_v3';
  const cached = cache.get(cacheKey);
  if (cached) {
    try {
      return JSON.parse(cached);
    } catch (_) {}
  }

  const network = mtFetchMpchainNetwork();
  const items = mtFetchOnchainEvents(12, network);
  const digest = mtGetOnchainDigestCached();
  const payload = {
    ok: true,
    updatedAt: new Date().toISOString(),
    network,
    aiSummary: digest.summary,
    count: items.length,
    items
  };
  try {
    const serialized = JSON.stringify(payload);
    if (serialized.length < 95000) cache.put(cacheKey, serialized, 120);
  } catch (_) {}
  return payload;
}

function mtFormatMonaFromSat(sat) {
  const num = Number(sat) / 1e8;
  if (isNaN(num)) return '0';
  return num.toFixed(6).replace(/\.?0+$/, '');
}

function mtFetchNativeMonaTxs(address) {
  const encoded = encodeURIComponent(address);
  try {
    const res = UrlFetchApp.fetch(
      'https://blockbook.electrum-mona.org/api/v2/address/' + encoded + '?details=txs&pageSize=20',
      { muteHttpExceptions: true }
    );
    if (res.getResponseCode() !== 200) return { balance: null, txs: [] };
    const raw = JSON.parse(res.getContentText() || '{}');
    const balance = raw.balance !== undefined ? mtFormatMonaFromSat(raw.balance) : null;
    const list = Array.isArray(raw.transactions) ? raw.transactions : [];

    const txs = list.slice(0, 20).map(tx => {
      let inSat = 0;
      let outSat = 0;
      let fromOther = '';
      let toOther = '';

      for (const vin of (tx.vin || [])) {
        const addrs = Array.isArray(vin.addresses) ? vin.addresses : [];
        if (addrs.indexOf(address) >= 0) {
          inSat += Number(vin.value || 0);
        } else if (!fromOther && addrs.length) {
          fromOther = addrs[0];
        }
      }
      for (const vout of (tx.vout || [])) {
        const addrs = Array.isArray(vout.addresses) ? vout.addresses : [];
        if (addrs.indexOf(address) >= 0) {
          outSat += Number(vout.value || 0);
        } else if (!toOther && addrs.length) {
          toOther = addrs[0];
        }
      }

      const netSat = outSat - inSat;
      const direction = netSat >= 0 ? 'in' : 'out';
      const absAmount = mtFormatMonaFromSat(Math.abs(netSat));
      const signedAmount = (direction === 'in' ? '+' : '-') + absAmount;
      const counterparty = direction === 'in' ? fromOther : toOther;
      const ts = tx.blockTime ? Number(tx.blockTime) * 1000 : null;

      return {
        txid: String(tx.txid || ''),
        timestamp: ts,
        direction,
        amount: absAmount,
        signedAmount,
        asset: 'MONA',
        counterparty: counterparty || (direction === 'in' ? '複数/マイニング' : '複数/自分宛')
      };
    });

    return { balance, txs };
  } catch (_) {
    return { balance: null, txs: [] };
  }
}

function mtParseInlineMonacardMeta(description) {
  const raw = String(description || '').trim();
  if (!raw.startsWith('{')) return null;
  try {
    const obj = JSON.parse(raw);
    if (obj && obj.monacard && typeof obj.monacard === 'object') {
      return obj.monacard;
    }
  } catch (_) {}
  return null;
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

function mtGroupReceivedTokensByTx(rawList, cardDetailMap) {
  const groups = [];
  const byTx = {};

  for (const tx of rawList) {
    const txid = String(tx.tx_hash || tx.txid || '').trim();
    const asset = String(tx.asset || '').trim();
    const longname = String(tx.asset_longname || '').trim();
    const card = cardDetailMap[asset] || (longname ? cardDetailMap[longname] : null);
    const isMonacard = Boolean(card);
    const rawTs = tx.timestamp !== undefined ? Number(tx.timestamp) : (tx.block_time !== undefined ? Number(tx.block_time) : null);
    const timestamp = rawTs && !isNaN(rawTs) ? (rawTs < 1e12 ? rawTs * 1000 : rawTs) : null;
    const qtyNum = Number(tx.quantity);
    const qtyStr = tx.quantity !== undefined ? String(tx.quantity).replace(/\.00000000$/, '') : '1';
    const itemObj = {
      asset,
      displayName: (card && card.card_name) || longname || asset || 'トークン',
      quantity: qtyStr,
      quantityNum: isNaN(qtyNum) ? 1 : qtyNum,
      isMonacard,
      ownerName: (card && card.owner_name) ? String(card.owner_name) : '',
      image: (card && card.imgur_url && mtIsSafeHttpUrl(card.imgur_url)) ? String(card.imgur_url).trim() : '',
      url: isMonacard
        ? 'https://card.mona.jp/explorer/card_detail?asset=' + encodeURIComponent(asset)
        : 'https://mpchain.info/asset/' + encodeURIComponent(asset)
    };

    const groupKey = txid || ('no_tx_' + groups.length);
    if (!byTx[groupKey]) {
      byTx[groupKey] = {
        txid,
        timestamp,
        from: String(tx.source || ''),
        memo: tx.memo ? String(tx.memo).slice(0, 60) : '',
        items: [itemObj]
      };
      groups.push(byTx[groupKey]);
    } else {
      byTx[groupKey].items.push(itemObj);
    }
  }

  return groups.slice(0, 20).map(g => {
    const first = g.items[0];
    const hasMonacard = g.items.some(i => i.isMonacard);
    const totalQty = g.items.reduce((acc, i) => acc + (i.quantityNum || 0), 0);
    const firstImg = (g.items.find(i => i.image) || {}).image || '';
    return {
      txid: g.txid,
      timestamp: g.timestamp,
      from: g.from,
      memo: g.memo,
      isMonacard: hasMonacard,
      image: firstImg,
      count: g.items.length,
      totalQuantity: String(Number(totalQty.toFixed(6))),
      asset: first.asset,
      displayName: first.displayName,
      quantity: first.quantity,
      ownerName: first.ownerName,
      url: first.url,
      items: g.items
    };
  });
}

function mtGroupFallbackMonaTxs(mpHistory, address) {
  const groups = [];
  const byTx = {};
  for (const tx of mpHistory) {
    const txid = String(tx.tx_hash || tx.txid || '').trim();
    const direction = tx.source === address ? 'out' : 'in';
    const rawTs = tx.timestamp !== undefined ? Number(tx.timestamp) : (tx.block_time !== undefined ? Number(tx.block_time) : null);
    const timestamp = rawTs && !isNaN(rawTs) ? (rawTs < 1e12 ? rawTs * 1000 : rawTs) : null;
    const qty = tx.quantity !== undefined ? String(tx.quantity).replace(/\.00000000$/, '') : '';
    const assetName = tx.asset_longname || tx.asset || '';
    const key = txid || ('fb_' + groups.length);
    if (!byTx[key]) {
      byTx[key] = {
        txid,
        timestamp,
        direction,
        amount: qty,
        signedAmount: qty ? ((direction === 'in' ? '+' : '-') + qty) : '',
        asset: assetName,
        counterparty: direction === 'out' ? (tx.destination || '') : (tx.source || ''),
        itemCount: 1
      };
      groups.push(byTx[key]);
    } else {
      byTx[key].itemCount++;
      byTx[key].signedAmount = (direction === 'in' ? '+' : '-') + byTx[key].itemCount + '種';
      byTx[key].asset = '一括送受信';
    }
  }
  return groups.slice(0, 20);
}

function mtFetchWalletTransactionsCached(address) {
  const cache = CacheService.getScriptCache();
  const cacheKey = 'wallet_tx_v5_' + address;
  const cached = cache.get(cacheKey);
  if (cached) {
    try {
      return JSON.parse(cached);
    } catch (_) {
      // キャッシュ破損時は再取得
    }
  }

  const encoded = encodeURIComponent(address);

  // 1. ネイティブ MONA 送受信履歴（Blockbook: +/- X MONA と相手、1 TX = 1行）
  const nativeData = mtFetchNativeMonaTxs(address);

  // 2. Monaparty 履歴（新たに入手したモナパトークン・モナカード＋残高フォールバック）
  let addrRaw = {};
  try {
    const addrRes = UrlFetchApp.fetch('https://mpchain.info/api/address/' + encoded, { muteHttpExceptions: true });
    if (addrRes.getResponseCode() >= 200 && addrRes.getResponseCode() < 300) {
      addrRaw = JSON.parse(addrRes.getContentText() || '{}');
    }
  } catch (_) {}

  const mpHistory = mtFetchMpchainList([
    'https://mpchain.info/api/sends/' + encoded,
    'https://mpchain.info/api/history/' + encoded
  ]);

  // 受信したモナパトークン（destination === address）を抽出し、同一TX（MPMA一括送信）は1本にまとめる
  const receivedRaw = mpHistory
    .filter(tx => tx.destination === address && tx.source !== address)
    .slice(0, 60);
  const receivedAssetNames = receivedRaw.map(tx => String(tx.asset || '').trim()).filter(Boolean);
  const cardDetailMap = mtFetchMonacardDetailsByAssets(receivedAssetNames);
  const receivedTokens = mtGroupReceivedTokensByTx(receivedRaw, cardDetailMap);

  // Blockbook取得失敗時のみ mpchain 履歴をTX単位でグルーピングしてフォールバック
  const monaTxs = nativeData.txs.length
    ? nativeData.txs
    : mtGroupFallbackMonaTxs(mpHistory, address);

  const payload = {
    ok: true,
    address,
    monaBalance: nativeData.balance || addrRaw.mona_balance || null,
    monaTxs,
    receivedTokens,
    txs: monaTxs
  };

  try {
    const serialized = JSON.stringify(payload);
    if (serialized.length < 95000) {
      cache.put(cacheKey, serialized, 120);
    }
  } catch (_) {}
  return payload;
}

function mtRepairBoilerplateSummaries(options) {
  const opts = options || {};
  const maxTargets = typeof opts.maxTargets === 'number' && opts.maxTargets > 0 ? opts.maxTargets : MT_REPAIR_SUMMARY_MAX_TARGETS;
  const maxHtmlFetches = typeof opts.maxHtmlFetches === 'number' && opts.maxHtmlFetches >= 0 ? opts.maxHtmlFetches : MT_REPAIR_SUMMARY_MAX_FETCHES;
  const budgetCtx = opts.budgetCtx || null;
  const nowFn = (budgetCtx && typeof budgetCtx.nowFn === 'function') ? budgetCtx.nowFn : () => Date.now();
  const repairStartMs = nowFn();

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) return 0;
  const itemsSheet = ss.getSheetByName(MT_SHEETS.items);
  if (!itemsSheet) return 0;
  const values = itemsSheet.getDataRange().getValues();
  if (values.length < 2) return 0;

  const headers = values[0].map(h => String(h || '').trim().toLowerCase());
  const urlIdx = headers.indexOf('url');
  const titleIdx = headers.indexOf('title');
  const sourceIdx = headers.indexOf('source');
  const summaryIdx = headers.indexOf('summary');
  const pubIdx = headers.indexOf('publishedat') >= 0 ? headers.indexOf('publishedat') : headers.indexOf('published_at');
  if (urlIdx < 0 || summaryIdx < 0) return 0;

  // 最新行から優先探索し、2026年以降＆専用APIホスト以外のみ対象（修復不能な古い行を毎回再取得しない）
  const targets = [];
  for (let r = values.length - 1; r >= 1 && targets.length < maxTargets; r--) {
    const rawUrl = String(values[r][urlIdx] || '').trim();
    const rawSum = String(values[r][summaryIdx] || '').trim();
    const rawPub = pubIdx >= 0 ? values[r][pubIdx] : '';
    if (!rawUrl || !mtIsSafeHttpUrl(rawUrl)) continue;
    if (mtIsDedicatedCrawlerHost(rawUrl)) continue;
    if (rawPub && !mtIsFrom2026(rawPub)) continue;
    if (!rawSum || /の新着項目です。$/.test(rawSum)) {
      targets.push({
        rowNum: r + 1,
        url: rawUrl,
        title: titleIdx >= 0 ? String(values[r][titleIdx] || '').trim() : '',
        source: sourceIdx >= 0 ? String(values[r][sourceIdx] || '').trim() : ''
      });
    }
  }
  if (!targets.length) return 0;

  const targetHosts = new Set(targets.map(t => {
    const m = t.url.match(/^https?:\/\/([^\/?#]+)/i);
    return m ? m[1].toLowerCase() : '';
  }).filter(Boolean));

  const descByUrl = {};
  const checkedRssHosts = new Set();
  const sources = mtReadSourcesSheet().filter(s => mtIsEnabled(s.enabled) && !mtIsExcludedSource(s));
  for (const src of sources) {
    if ((nowFn() - repairStartMs) >= MT_CRAWL_REPAIR_BUDGET_MS || (budgetCtx && budgetCtx.isExpired(45000))) break;
    const srcUrl = String(src.url || '').trim();
    if (!srcUrl || String(src.mode || '').toLowerCase() !== 'rss') continue;
    const hostMatch = srcUrl.match(/^https?:\/\/([^\/?#]+)/i);
    const host = hostMatch ? hostMatch[1].toLowerCase() : srcUrl;
    if (!targetHosts.has(host) || checkedRssHosts.has(host)) continue;
    checkedRssHosts.add(host);
    try {
      const cands = mtFetchRssCandidates(srcUrl, String(src.name || srcUrl), String(src.type || 'site'), budgetCtx);
      for (const c of cands) {
        const u = String((c && c.url) || '').trim();
        const s = String((c && c.summary) || '').trim();
        if (u && s) {
          descByUrl[u] = s;
          descByUrl[u.replace(/^https?:\/\//i, '')] = s;
        }
      }
    } catch (_) {}
  }

  let repaired = 0;
  let attempted = 0;
  let htmlFetched = 0;
  let deferred = 0;
  for (const item of targets) {
    if ((nowFn() - repairStartMs) >= MT_CRAWL_REPAIR_BUDGET_MS || (budgetCtx && budgetCtx.isExpired(45000))) {
      deferred = targets.length - attempted;
      break;
    }
    attempted++;
    let excerpt = descByUrl[item.url] || descByUrl[item.url.replace(/^https?:\/\//i, '')] || '';
    if (!excerpt && htmlFetched < maxHtmlFetches) {
      htmlFetched++;
      try {
        const res = mtTimedFetch('repair_summary_html', item.url, { muteHttpExceptions: true, followRedirects: true }, budgetCtx);
        if (res.getResponseCode() >= 200 && res.getResponseCode() < 300) {
          const html = res.getContentText().slice(0, 40000);
          const og = html.match(/<meta[^>]+(?:property=["']og:description["']|name=["']description["'])[^>]+content=["']([^"']+)["']/i)
            || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+(?:property=["']og:description["']|name=["']description["'])/i);
          if (og && og[1]) {
            const clean = mtStripTags(og[1]).replace(/\s+/g, ' ').trim();
            excerpt = clean.length > 120 ? clean.slice(0, 120).trim() + '…' : clean;
          }
        }
      } catch (_) {}
    }
    if (!excerpt) continue;
    const fixedSummary = mtSummarizeWithGemini(item.title, item.url, item.source, excerpt, { budgetCtx });
    if (fixedSummary && !/の新着項目です。$/.test(fixedSummary)) {
      itemsSheet.getRange(item.rowNum, summaryIdx + 1).setValue(mtSanitizeCell(fixedSummary));
      repaired++;
    }
  }
  if (repaired > 0 || deferred > 0) {
    mtAppendLog('repair_summary', `repaired=${repaired} attempted=${attempted} deferred=${deferred} ms=${nowFn() - repairStartMs}`);
  }
  return repaired;
}

function mtSummarizeWithGemini(title, url, sourceName, excerpt, options) {
  const opts = options || {};
  const budgetCtx = opts.budgetCtx || null;
  const cleanExcerpt = mtStripTags(String(excerpt || '')).replace(/\s+/g, ' ').trim();
  const fallbackSummary = cleanExcerpt
    ? (cleanExcerpt.length > 105 ? cleanExcerpt.slice(0, 105).trim() + '…' : cleanExcerpt)
    : `${sourceName}の新着項目です。`;

  if (opts.skipAi || (budgetCtx && (budgetCtx.geminiDisabled || budgetCtx.aiCalls >= budgetCtx.maxAiCalls || budgetCtx.isExpired(20000)))) {
    if (budgetCtx) budgetCtx.aiSkipped++;
    return fallbackSummary;
  }

  if (budgetCtx) budgetCtx.aiCalls++;
  const promptParts = [
    'モナコイン系ニュース紙「モナコイニック・タイムズ」向けに、次の項目を日本語で1〜2文（80文字以内）で簡潔に要約してください。',
    `掲載元: ${sourceName}`,
    `見出し: ${title}`,
    `URL: ${url}`
  ];
  if (cleanExcerpt) {
    promptParts.push(`本文抜粋: ${cleanExcerpt.slice(0, 200)}`);
  }
  const text = mtCallGeminiText(promptParts.join('\n'), { logTag: 'gemini_item_error', budgetCtx });
  if (text && String(text).trim()) return String(text).trim();
  return fallbackSummary;
}

function mtPlanSourceChangeWithAI(instruction, currentSources) {
  const prompt = [
    'あなたはモナコイニック・タイムズの監視ソース管理アシスタントです。JSONのみを返してください。',
    '形式: {"op":"add|enable|disable","name":"","url":"","type":"site|monacard|monadom","mode":"rss|html","priority":"high|normal","enabled":true}',
    '既存sources: ' + JSON.stringify(currentSources.slice(0, 30)),
    '指示: ' + instruction
  ].join('\n');
  const text = mtCallGeminiText(prompt, { jsonMode: true, logTag: 'gemini_plan_error' });
  if (!text) return mtBuildFallbackPlan(instruction);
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

function mtIsDedicatedCrawlerHost(url) {
  return /^https?:\/\/(?:www\.)?(?:monatalk\.com|monachaya\.party|monaledge\.com|note\.com\/jungjung|mona-tools\.com\/articles|vippool\.net|wikiwiki\.jp\/monadom|monacharat\.komikikaku\.com|monacotto\.monatoka\.com|knightsofmonadom\.monatoka\.com|card\.mona\.jp|(?:blog\.|drop\.)?n-ista\.org)(?:\/|$)/i.test(String(url || '').trim());
}

function mtIsPollutedSheetItem(item) {
  const url = String((item && item.url) || '').trim();
  const src = String((item && item.source) || '').trim();
  if (!url) return false;
  // 専用API/RSSで正確日時＆スパム除外取得しているサイトは、旧汎用HTMLスクレイプ由来のゴミ行・偽日付行を除外
  if (/^https?:\/\/(?:www\.)?monaledge\.com(?:\/|$)/i.test(url)) return true;
  if (/^https?:\/\/(?:www\.)?monatalk\.com(?:\/|$)/i.test(url) && !/monatalk\.com\/(?:article\.php\?id=\d+|news\.php)/i.test(url)) return true;
  if (/^https?:\/\/(?:www\.)?monachaya\.party(?:\/|$)/i.test(url) && src !== 'モナ茶屋（スレッド更新）') return true;
  return false;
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
  }).filter(item => !mtIsExcludedSource(item) && !mtIsPollutedSheetItem(item) && mtIsFrom2026(item.publishedAt || item.published_at)).reverse();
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

function mtGetOrCreateArticleTipsSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) return null;
  let sheet = ss.getSheetByName(MT_SHEETS.article_tips);
  if (!sheet) {
    sheet = ss.insertSheet(MT_SHEETS.article_tips);
    sheet.appendRow(['txid', 'articleId', 'sender', 'amount', 'timestamp', 'verified', 'recordedAt']);
  }
  return sheet;
}

function mtVerifyTipTxOnBlockbook(txid, fallbackSender) {
  try {
    const res = UrlFetchApp.fetch(
      'https://blockbook.electrum-mona.org/api/v2/tx/' + encodeURIComponent(txid),
      { muteHttpExceptions: true }
    );
    const code = res.getResponseCode();
    if (code === 404 || code >= 500) {
      return { ok: false, retryable: true, error: 'tx not yet indexed on blockbook (HTTP ' + code + ')' };
    }
    if (code !== 200) {
      return { ok: false, retryable: false, error: 'blockbook HTTP ' + code };
    }
    const tx = JSON.parse(res.getContentText() || '{}');
    let receivedSat = 0;
    for (const vout of (tx.vout || [])) {
      const addrs = Array.isArray(vout.addresses) ? vout.addresses : [];
      if (addrs.indexOf(MT_TIP_RECEIVE_ADDRESS) >= 0) {
        receivedSat += Number(vout.value || 0);
      }
    }
    if (!isFinite(receivedSat) || receivedSat <= 0) {
      return { ok: false, retryable: false, error: 'no tip output to receive address' };
    }

    let sender = '';
    for (const vin of (tx.vin || [])) {
      const addrs = Array.isArray(vin.addresses) ? vin.addresses : [];
      for (const a of addrs) {
        if (a && a !== MT_TIP_RECEIVE_ADDRESS) {
          sender = String(a);
          break;
        }
      }
      if (sender) break;
    }
    if (!sender && fallbackSender && mtIsValidMonacoinAddress(fallbackSender)) {
      sender = String(fallbackSender).trim();
    }
    if (!sender) sender = 'unknown';

    const amount = Math.round(receivedSat) / 1e8;
    const timestamp = tx.blockTime ? Number(tx.blockTime) * 1000 : Date.now();
    const verified = Number(tx.confirmations || 0) > 0 ? 'confirmed' : 'mempool';
    return { ok: true, sender, amount, timestamp, verified };
  } catch (err) {
    return { ok: false, retryable: true, error: 'blockbook fetch failed: ' + String(err.message || err) };
  }
}

function mtBuildArticleTipsMapFromSheet() {
  const byArticle = {};
  const seenTx = {};
  const supporterSets = {};
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) return byArticle;
  const sheet = ss.getSheetByName(MT_SHEETS.article_tips);
  if (!sheet) return byArticle;

  const values = sheet.getDataRange().getValues();
  if (!values || values.length < 2) return byArticle;

  for (let r = 1; r < values.length; r++) {
    const row = values[r];
    const txid = String(row[0] || '').trim().toLowerCase();
    const articleId = String(row[1] || '').trim();
    const sender = String(row[2] || '').trim() || 'unknown';
    const amount = Number(row[3] || 0);
    const ts = Number(row[4] || 0);
    if (!txid || !articleId || seenTx[txid]) continue;
    if (!isFinite(amount) || amount <= 0) continue;
    seenTx[txid] = true;

    if (!byArticle[articleId]) {
      byArticle[articleId] = {
        articleId,
        count: 0,
        uniqueSupporters: 0,
        totalAmount: 0,
        latestTs: 0
      };
      supporterSets[articleId] = {};
    }
    const entry = byArticle[articleId];
    entry.count += 1;
    entry.totalAmount = Math.round((entry.totalAmount + amount) * 1e8) / 1e8;
    if (isFinite(ts) && ts > entry.latestTs) entry.latestTs = ts;
    if (sender && sender !== 'unknown' && !supporterSets[articleId][sender]) {
      supporterSets[articleId][sender] = true;
      entry.uniqueSupporters += 1;
    }
  }
  return byArticle;
}

function mtGetArticleTipsSummary(articleId) {
  const cacheKey = 'article_tips_all_v1';
  const cache = CacheService.getScriptCache();
  let byArticle = null;
  try {
    const cached = cache.get(cacheKey);
    if (cached) byArticle = JSON.parse(cached);
  } catch (_) {
    byArticle = null;
  }
  if (!byArticle || typeof byArticle !== 'object') {
    byArticle = mtBuildArticleTipsMapFromSheet();
    try {
      cache.put(cacheKey, JSON.stringify(byArticle), 30);
    } catch (_) {}
  }

  const key = String(articleId || '').trim();
  if (key) {
    return {
      ok: true,
      article: byArticle[key] || {
        articleId: key,
        count: 0,
        uniqueSupporters: 0,
        totalAmount: 0,
        latestTs: 0
      }
    };
  }
  return { ok: true, articles: byArticle };
}

function mtRecordArticleTip(body) {
  const txid = String((body && body.txid) || '').trim().toLowerCase();
  const articleId = String((body && body.articleId) || '').trim();
  const fallbackSender = String((body && body.sender) || '').trim();

  if (!/^[0-9a-f]{64}$/.test(txid)) {
    return { ok: false, retryable: false, error: 'invalid txid' };
  }
  if (!/^[a-zA-Z0-9._-]{1,64}$/.test(articleId)) {
    return { ok: false, retryable: false, error: 'invalid articleId' };
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    return { ok: false, retryable: true, error: 'busy, please retry' };
  }
  try {
    const sheet = mtGetOrCreateArticleTipsSheet();
    if (!sheet) {
      return { ok: false, retryable: true, error: 'spreadsheet unavailable' };
    }
    const values = sheet.getDataRange().getValues();
    for (let r = 1; r < values.length; r++) {
      if (String(values[r][0] || '').trim().toLowerCase() === txid) {
        return {
          ok: true,
          duplicate: true,
          txid,
          articleId: String(values[r][1] || articleId).trim(),
          article: mtGetArticleTipsSummary(articleId).article
        };
      }
    }

    const v = mtVerifyTipTxOnBlockbook(txid, fallbackSender);
    if (!v.ok) {
      return { ok: false, retryable: Boolean(v.retryable), error: v.error };
    }

    sheet.appendRow([
      mtSanitizeCell(txid),
      mtSanitizeCell(articleId),
      mtSanitizeCell(v.sender),
      v.amount,
      v.timestamp,
      v.verified,
      new Date().toISOString()
    ]);

    try {
      CacheService.getScriptCache().remove('article_tips_all_v1');
    } catch (_) {}

    return {
      ok: true,
      recorded: true,
      txid,
      articleId,
      sender: v.sender,
      amount: v.amount,
      verified: v.verified,
      article: mtGetArticleTipsSummary(articleId).article
    };
  } finally {
    lock.releaseLock();
  }
}

function mtJsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}