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
 * ※GAS の共有 IP からの api.github.com レート制限（HTTP 403）を避けるため、
 *   raw.githubusercontent.com から直接取得し、本文の SHA-256 ハッシュで差分判定します。
 *   公開リポジトリのため GitHub トークンは不要です。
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

    const rawMarkdown = fetchRawLoreMarkdown_();
    if (!rawMarkdown || rawMarkdown.trim().length === 0) {
      throw new Error('GitHub から取得した LORE_MONAMESHI.md が空でした。');
    }

    // 本文を GitHub 原文と 1:1 に保つため、メタヘッダーは入れず純粋な Markdown 本文のみを書き込む
    const normalizedText = rawMarkdown.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const contentHash = computeSha256Hex_(normalizedText);
    const lastHash = props.getProperty(LORE_SYNC_CONFIG.propLastSha) || '';

    if (!force && contentHash === lastHash) {
      Logger.log('変更なしのためスキップしました (sha256=' + contentHash.slice(0, 12) + ')');
      return { ok: true, updated: false, sha256: contentHash };
    }

    const doc = DocumentApp.openById(docId);
    const body = doc.getBody();
    body.setText(normalizedText);
    doc.saveAndClose();

    const nowIso = new Date().toISOString();
    props.setProperty(LORE_SYNC_CONFIG.propLastSha, contentHash);
    props.setProperty(LORE_SYNC_CONFIG.propLastSyncedAt, nowIso);

    const result = {
      ok: true,
      updated: true,
      sha256: contentHash.slice(0, 12),
      chars: normalizedText.length,
      syncedAt: nowIso,
    };
    Logger.log('Google ドキュメントを更新しました: ' + JSON.stringify(result));
    return result;
  } finally {
    lock.releaseLock();
  }
}

function computeSha256Hex_(text) {
  const bytes = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    text,
    Utilities.Charset.UTF_8
  );
  return bytes
    .map(function (b) {
      const v = b < 0 ? b + 256 : b;
      return (v < 16 ? '0' : '') + v.toString(16);
    })
    .join('');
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
