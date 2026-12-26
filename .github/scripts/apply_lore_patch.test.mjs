import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { extractPatchJson, applyPatchToText } from './apply_lore_patch.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const SCRIPT_PATH = path.join(__dirname, 'apply_lore_patch.mjs');
const REAL_LORE_PATH = path.join(REPO_ROOT, 'LORE_MONAMESHI.md');
const realLoreRaw = fs.readFileSync(REAL_LORE_PATH, 'utf8');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lore-patch-test-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('replace applies a single exact edit on real LORE_MONAMESHI.md', () => {
  const patch = {
    title: '第五期のテスト追記',
    summary: '第七港湾食堂の説明文を少し補強',
    edits: [
      {
        op: 'replace',
        find: 'カウンター奥の無口な給仕は、深夜に集う名もなきモナーたちの度胸・腕・口の堅さを静かに見定める現場エージェント（スカウト担当）である。',
        replace: 'カウンター奥の無口な給仕は、深夜に集う名もなきモナーたちの度胸・腕・口の堅さを静かに見定める現場エージェント（スカウト担当）であり、常連には裏メニューの熱い麦茶を出す。',
        reason: '人物のディテール補強',
      },
    ],
  };

  const res = applyPatchToText(realLoreRaw, patch);
  assert.equal(res.ok, true);
  assert.equal(res.appliedEdits.length, 1);
  assert.ok(res.outputText.includes('裏メニューの熱い麦茶を出す。'));
  assert.equal(res.stats.deltaLines, 0);
});

test('insert_after and insert_before apply cleanly (including find alias)', () => {
  const patch = {
    title: '前後挿入テスト',
    summary: '後世エピローグの前後に注記を追加',
    edits: [
      {
        op: 'insert_after',
        anchor: '- **実在コラボ・番外（4作）**：`MONAMESHI.CURRY` / `BENTO` / `UNI` / `YAKINIKU`',
        content: '\n- **テスト新規枠（1作）**：`MONAMESHI.TEST`',
        reason: '末尾への追加テスト',
      },
      {
        op: 'insert_before',
        find: '## 5. 関連カード・登場企業一覧',
        content: '> テスト前挿入メモ\n\n',
        reason: 'findエイリアス確認',
      },
    ],
  };

  const res = applyPatchToText(realLoreRaw, patch);
  assert.equal(res.ok, true);
  assert.ok(res.outputText.includes('- **テスト新規枠（1作）**：`MONAMESHI.TEST`'));
  assert.ok(res.outputText.includes('> テスト前挿入メモ'));
  assert.ok(
    res.outputText.indexOf('> テスト前挿入メモ') <
      res.outputText.indexOf('## 5. 関連カード・登場企業一覧')
  );
});

test('append_to_section inserts before next heading (mid-file) and at EOF', () => {
  const patch = {
    title: 'セクション追記テスト',
    summary: '第V期と第5章にそれぞれ箇条書きを追加',
    edits: [
      {
        op: 'append_to_section',
        heading: '### 第V期：中心時代（`P.W. 30` 前後＝戦後約30年）',
        content: '- **テスト新勢力**：西港の夜間市場で活動する謎の珈琲屋台。',
        reason: '途中セクション末尾への追加',
      },
      {
        op: 'append_to_section',
        heading: '## 5. 関連カード・登場企業一覧',
        content: '- **テスト補遺枠（1作）**：`MONAMESHI.RAMEN`',
        reason: 'ファイル末尾セクションへの追加',
      },
    ],
  };

  const res = applyPatchToText(realLoreRaw, patch);
  assert.equal(res.ok, true);
  const norm = res.outputText.replace(/\r\n/g, '\n');

  const addedMid = '- **テスト新勢力**：西港の夜間市場で活動する謎の珈琲屋台。';
  const nextHeading = '### 第VI期：後世の記録・エピローグ';
  assert.ok(norm.includes(`${addedMid}\n\n${nextHeading}`));

  const addedEof = '- **テスト補遺枠（1作）**：`MONAMESHI.RAMEN`';
  assert.ok(norm.trimEnd().endsWith(addedEof));
  // Ensure list items are adjacent (no spurious blank line between bullets)
  assert.ok(norm.includes('`YAKINIKU`\n- **テスト補遺枠（1作）**：`MONAMESHI.RAMEN`'));
});

test('delete removes a single unique snippet', () => {
  const patch = {
    title: '削除テスト',
    summary: '特定の1行を削除',
    edits: [
      {
        op: 'delete',
        find: '\n- **実在コラボ・番外（4作）**：`MONAMESHI.CURRY` / `BENTO` / `UNI` / `YAKINIKU`',
        reason: 'テスト削除',
      },
    ],
  };

  const res = applyPatchToText(realLoreRaw, patch);
  assert.equal(res.ok, true);
  assert.ok(!res.outputText.includes('MONAMESHI.CURRY'));
  assert.equal(res.stats.deltaLines, -1);
});

test('extractPatchJson parses GitHub Issue Form markdown with surrounding prose', () => {
  const issueBody = [
    '### 変更パッチ JSON',
    '',
    '壁打ち結果です。よろしく！',
    '',
    '```json',
    JSON.stringify(
      {
        title: 'テスト更新（Issue Form）',
        summary: 'スマホ貼り付け形式の検証',
        edits: [
          {
            op: 'append_to_section',
            heading: '## 5. 関連カード・登場企業一覧',
            content: '- **Issue経由テスト**：`MONAMESHI.GYOZA`',
            reason: '抽出確認',
          },
        ],
      },
      null,
      2
    ),
    '```',
    '',
    '### メモ（任意）',
    '',
    '特に問題なければマージ予定。',
  ].join('\n');

  const extracted = extractPatchJson(issueBody);
  assert.equal(extracted.title, 'テスト更新（Issue Form）');
  const res = applyPatchToText(realLoreRaw, extracted);
  assert.ok(res.outputText.includes('MONAMESHI.GYOZA'));
});

test('error cases: missing target, ambiguous target, malformed JSON, large delete guard, no-op diff', () => {
  // Missing target
  assert.throws(
    () =>
      applyPatchToText(realLoreRaw, {
        title: 'not found',
        summary: 'test',
        edits: [{ op: 'replace', find: '絶対に存在しない架空の文字列XYZ999', replace: 'a' }],
      }),
    /見つかりませんでした/
  );

  // Ambiguous target (matches multiple occurrences)
  assert.throws(
    () =>
      applyPatchToText(realLoreRaw, {
        title: 'ambiguous',
        summary: 'test',
        edits: [{ op: 'replace', find: '常夏群島', replace: '常夏島' }],
      }),
    /箇所に一致しました/
  );

  // Malformed JSON
  assert.throws(
    () => extractPatchJson('### 変更パッチ JSON\n\n```json\n{ "title": "bad", }\n```'),
    /JSON構文が不正/
  );

  // Large delete guard (>40% reduction)
  const bigSectionStart = realLoreRaw.replace(/\r\n/g, '\n').indexOf('## 2. 約300年正史年表');
  const bigChunk = realLoreRaw.replace(/\r\n/g, '\n').slice(bigSectionStart);
  assert.throws(
    () =>
      applyPatchToText(realLoreRaw, {
        title: 'huge delete blocked',
        summary: 'test',
        edits: [{ op: 'delete', find: bigChunk }],
      }),
    /大幅削除のため安全停止/
  );

  // Large delete allowed when allow_large_delete: true
  const allowed = applyPatchToText(realLoreRaw, {
    title: 'huge delete allowed',
    summary: 'test',
    allow_large_delete: true,
    edits: [{ op: 'delete', find: bigChunk }],
  });
  assert.equal(allowed.ok, true);

  // No-op diff rejected
  assert.throws(
    () =>
      applyPatchToText(realLoreRaw, {
        title: 'noop',
        summary: 'test',
        edits: [
          {
            op: 'replace',
            find: 'MONAMESHI.CURRY',
            replace: 'MONAMESHI.CURRY',
          },
        ],
      }),
    /差分がありません/
  );
});

test('preserves original line endings (CRLF and LF)', () => {
  const lfText = '# Title\n\n## Sec\n\n- item 1\n';
  const crlfText = lfText.replace(/\n/g, '\r\n');
  const patch = {
    title: 'eol test',
    summary: 'preserve eol',
    edits: [{ op: 'append_to_section', heading: '## Sec', content: '- item 2' }],
  };

  const lfRes = applyPatchToText(lfText, patch);
  assert.ok(!lfRes.outputText.includes('\r\n'));
  assert.equal(lfRes.outputText, '# Title\n\n## Sec\n\n- item 1\n- item 2\n');

  const crlfRes = applyPatchToText(crlfText, patch);
  assert.ok(crlfRes.outputText.includes('\r\n'));
  assert.ok(!/(?<!\r)\n/.test(crlfRes.outputText));
  assert.equal(crlfRes.outputText, '# Title\r\n\r\n## Sec\r\n\r\n- item 1\r\n- item 2\r\n');
});

test('CLI writes --result-json on success and failure (with retryPrompt)', () => {
  withTempDir((dir) => {
    const targetFile = path.join(dir, 'LORE_MONAMESHI.md');
    const goodInput = path.join(dir, 'good.md');
    const badInput = path.join(dir, 'bad.md');
    const goodResult = path.join(dir, 'good-result.json');
    const badResult = path.join(dir, 'bad-result.json');

    fs.copyFileSync(REAL_LORE_PATH, targetFile);
    fs.writeFileSync(
      goodInput,
      JSON.stringify({
        title: 'CLI success',
        summary: 'cli test',
        edits: [
          {
            op: 'append_to_section',
            heading: '## 5. 関連カード・登場企業一覧',
            content: '- **CLIテスト**：`MONAMESHI.CLI`',
          },
        ],
      }),
      'utf8'
    );
    fs.writeFileSync(
      badInput,
      JSON.stringify({
        title: 'CLI failure',
        summary: 'cli fail test',
        edits: [{ op: 'replace', find: 'NO_SUCH_TEXT_12345', replace: 'x' }],
      }),
      'utf8'
    );

    execFileSync(
      process.execPath,
      [SCRIPT_PATH, '--input', goodInput, '--target', targetFile, '--result-json', goodResult],
      { stdio: 'pipe' }
    );
    const okJson = JSON.parse(fs.readFileSync(goodResult, 'utf8'));
    assert.equal(okJson.ok, true);
    assert.equal(okJson.title, 'CLI success');
    assert.ok(fs.readFileSync(targetFile, 'utf8').includes('MONAMESHI.CLI'));

    let failed = false;
    try {
      execFileSync(
        process.execPath,
        [SCRIPT_PATH, '--input', badInput, '--target', targetFile, '--result-json', badResult],
        { stdio: 'pipe' }
      );
    } catch (err) {
      failed = err.status === 1;
    }
    assert.equal(failed, true);
    const errJson = JSON.parse(fs.readFileSync(badResult, 'utf8'));
    assert.equal(errJson.ok, false);
    assert.ok(errJson.error.includes('NO_SUCH_TEXT_12345'));
    assert.ok(errJson.retryPrompt.includes('Gemini') || errJson.retryPrompt.includes('変更パッチJSON'));
  });
});
