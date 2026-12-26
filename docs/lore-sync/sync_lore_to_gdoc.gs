/**
 * もなめし年代記 LORE_MONAMESHI.md → Google ドキュメント自動同期スクリプト
 *
 * 使い方（初回のみ）:
 * 1. https://script.google.com/ で「新しいプロジェクト」を作成
 * 2. このファイルの内容をそのまま貼り付けて保存
 * 3. エディタ上部の関数選択で `setupLoreSyncDoc` を選んで「実行」
 *    （権限承認後、Google ドライブに専用ドキュメントが自動生成され、ログに URL が表示されます）
 * 4. 定期同期用に `install15MinTrigger`（または `installHourlyTrigger`）を 1 回実行
 *
 * ※公開リポジトリから読み取るため、GitHub トークンは不要です（API 利用量も 15 分おきで 4 回/時のみ）。
 * ※既存ドキュメントをそのまま使いたい場合は、スクリプトプロパティ `LORE_DOC_ID` にドキュメント ID を設定してから
 *   `forceSyncLoreToGoogleDoc` を実行してください。
 */

const LORE_SYNC_CONFIG = {
  owner: 'monacoinista',
  repo: 'monatimes-portal',
  branch: 'main',
  filePath: 'LORE_MONAMESHI.md',
  docTitle: 'もなめし年代記 正史バイブル（GitHub自動同期）',
  propDocId: 'LORE_DOC_ID',
  propLastSha: 'LAST_SYNCED_SHA',
  propLastSyncedAt: 'LAST_SYNCED_AT',
};

/**
 * 初回セットアップ: 専用 Google ドキュメントを作成（既存 ID があれば再利用）し、初回同期を実行する
 */
function setupLoreSyncDoc() {
  const props = PropertiesService.getScriptProperties();
  let docId = props.getProperty(LORE_SYNC_CONFIG.propDocId);
  let doc;

  if (docId) {
    try {
      doc = DocumentApp.openById(docId);
    } catch (_) {
      doc = null;
    }
  }

  if (!doc) {
    doc = DocumentApp.create(LORE_SYNC_CONFIG.docTitle);
    docId = doc.getId();
    props.setProperty(LORE_SYNC_CONFIG.propDocId, docId);
    props.deleteProperty(LORE_SYNC_CONFIG.propLastSha);
  }

  const result = syncLoreInternal_(true);
  Logger.log('=== セットアップ完了 ===');
  Logger.log('Google ドキュメント名: ' + doc.getName());
  Logger.log('Google ドキュメントID: ' + docId);
  Logger.log('URL (Gemの知識に追加するファイル): ' + doc.getUrl());
  Logger.log('同期結果: ' + JSON.stringify(result));
  return { docId: docId, url: doc.getUrl(), sync: result };
}

/**
 * 定期トリガー用: 最新コミット SHA が変化していた場合のみ Google ドキュメントを更新する
 */
function syncLoreToGoogleDoc() {
  return syncLoreInternal_(false);
}

/**
 * 手動実行用: SHA が同じでも強制的に再取得して Google ドキュメントを上書きする
 */
function forceSyncLoreToGoogleDoc() {
  return syncLoreInternal_(true);
}

/**
 * 15分おきの定期同期トリガーを登録（既存重複トリガーは自動削除）
 */
function install15MinTrigger() {
  removeLoreSyncTriggers();
  ScriptApp.newTrigger('syncLoreToGoogleDoc')
    .timeBased()
    .everyMinutes(15)
    .create();
  Logger.log('15分おきの自動同期トリガーを登録しました。');
}

/**
 * 1時間おきの定期同期トリガーを登録（既存重複トリガーは自動削除）
 */
function installHourlyTrigger() {
  removeLoreSyncTriggers();
  ScriptApp.newTrigger('syncLoreToGoogleDoc')
    .timeBased()
    .everyHours(1)
    .create();
  Logger.log('1時間おきの自動同期トリガーを登録しました。');
}

/**
 * 登録済みの自動同期トリガーをすべて削除する
 */
function removeLoreSyncTriggers() {
  const triggers = ScriptApp.getProjectTriggers();
  let removed = 0;
  triggers.forEach(function (t) {
    if (t.getHandlerFunction() === 'syncLoreToGoogleDoc') {
      ScriptApp.deleteTrigger(t);
      removed += 1;
    }
  });
  Logger.log('削除したトリガー件数: ' + removed);
}

/**
 * 現在の同期ステータスをログに出力する
 */
function showLoreSyncStatus() {
  const props = PropertiesService.getScriptProperties();
  const docId = props.getProperty(LORE_SYNC_CONFIG.propDocId) || '';
  const status = {
    docId: docId,
    docUrl: docId ? 'https://docs.google.com/document/d/' + docId + '/edit' : '',
    lastSyncedSha: props.getProperty(LORE_SYNC_CONFIG.propLastSha) || '',
    lastSyncedAt: props.getProperty(LORE_SYNC_CONFIG.propLastSyncedAt) || '',
  };
  Logger.log(JSON.stringify(status, null, 2));
  return status;
}

function syncLoreInternal_(force) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    Logger.log('別の同期処理が実行中のためスキップしました。');
    return { ok: true, skipped: true, reason: 'locked' };
  }

  try {
    const props = PropertiesService.getScriptProperties();
    const docId = props.getProperty(LORE_SYNC_CONFIG.propDocId);
    if (!docId) {
      throw new Error('LORE_DOC_ID が未設定です。先に setupLoreSyncDoc() を実行してください。');
    }

    const latestSha = fetchLatestCommitSha_();
    const lastSha = props.getProperty(LORE_SYNC_CONFIG.propLastSha) || '';

    if (!force && latestSha && latestSha === lastSha) {
      Logger.log('変更なしのためスキップしました (sha=' + latestSha.slice(0, 7) + ')');
      return { ok: true, updated: false, sha: latestSha };
    }

    const rawMarkdown = fetchRawLoreMarkdown_();
    if (!rawMarkdown || rawMarkdown.trim().length === 0) {
      throw new Error('GitHub から取得した LORE_MONAMESHI.md が空でした。');
    }

    // 本文を GitHub 原文と 1:1 に保つため、メタヘッダーは入れず純粋な Markdown 本文のみを書き込む
    const normalizedText = rawMarkdown.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const doc = DocumentApp.openById(docId);
    const body = doc.getBody();
    body.setText(normalizedText);
    doc.saveAndClose();

    const nowIso = new Date().toISOString();
    if (latestSha) {
      props.setProperty(LORE_SYNC_CONFIG.propLastSha, latestSha);
    }
    props.setProperty(LORE_SYNC_CONFIG.propLastSyncedAt, nowIso);

    const result = {
      ok: true,
      updated: true,
      sha: latestSha,
      chars: normalizedText.length,
      syncedAt: nowIso,
    };
    Logger.log('Google ドキュメントを更新しました: ' + JSON.stringify(result));
    return result;
  } finally {
    lock.releaseLock();
  }
}

function fetchLatestCommitSha_() {
  const url =
    'https://api.github.com/repos/' +
    encodeURIComponent(LORE_SYNC_CONFIG.owner) +
    '/' +
    encodeURIComponent(LORE_SYNC_CONFIG.repo) +
    '/commits?path=' +
    encodeURIComponent(LORE_SYNC_CONFIG.filePath) +
    '&sha=' +
    encodeURIComponent(LORE_SYNC_CONFIG.branch) +
    '&per_page=1';

  const res = UrlFetchApp.fetch(url, {
    method: 'get',
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'monatimes-lore-sync-gas',
    },
    muteHttpExceptions: true,
  });

  const code = res.getResponseCode();
  if (code !== 200) {
    throw new Error('GitHub API commits 取得失敗 (HTTP ' + code + '): ' + res.getContentText().slice(0, 200));
  }

  const json = JSON.parse(res.getContentText() || '[]');
  return Array.isArray(json) && json[0] && json[0].sha ? String(json[0].sha) : '';
}

function fetchRawLoreMarkdown_() {
  const url =
    'https://raw.githubusercontent.com/' +
    encodeURIComponent(LORE_SYNC_CONFIG.owner) +
    '/' +
    encodeURIComponent(LORE_SYNC_CONFIG.repo) +
    '/' +
    encodeURIComponent(LORE_SYNC_CONFIG.branch) +
    '/' +
    LORE_SYNC_CONFIG.filePath +
    '?t=' +
    Date.now();

  const res = UrlFetchApp.fetch(url, {
    method: 'get',
    headers: {
      'User-Agent': 'monatimes-lore-sync-gas',
    },
    muteHttpExceptions: true,
  });

  const code = res.getResponseCode();
  if (code !== 200) {
    throw new Error('GitHub raw 取得失敗 (HTTP ' + code + '): ' + res.getContentText().slice(0, 200));
  }

  return res.getContentText('UTF-8');
}
