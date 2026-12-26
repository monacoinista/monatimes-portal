#!/usr/bin/env node
/**
 * Apply a structured JSON patch (from a raw JSON file or GitHub Issue Form markdown)
 * safely to LORE_MONAMESHI.md (or another target markdown file).
 * Zero external dependencies. Requires Node.js >= 20.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_EDITS = 50;
const LARGE_DELETE_RATIO = 0.4; // >40% shrink requires allow_large_delete: true
const VALID_OPS = new Set([
  'replace',
  'insert_after',
  'insert_before',
  'append_to_section',
  'delete',
]);

class PatchError extends Error {
  constructor(message, detail = '') {
    super(message);
    this.name = 'PatchError';
    this.detail = detail;
  }
}

function normalizeEol(text) {
  return String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function detectEol(text) {
  const crlf = (text.match(/\r\n/g) || []).length;
  const lf = (text.match(/(?<!\r)\n/g) || []).length;
  return crlf > lf ? '\r\n' : '\n';
}

function restoreEol(text, eol) {
  return eol === '\r\n' ? text.replace(/\n/g, '\r\n') : text;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function truncatePreview(str, maxLen = 120) {
  const single = String(str).replace(/\n/g, '\\n');
  return single.length > maxLen ? `${single.slice(0, maxLen)}...` : single;
}

function buildRetryPrompt(errorMessage) {
  return [
    '先ほどの変更パッチJSONはGitHub側の自動検証で失敗しました。',
    `エラー内容: ${errorMessage}`,
    '',
    '最新の Google ドキュメント（LORE_MONAMESHI.md）の原文を一字一句確認したうえで、',
    '以下の条件を満たす修正済みの変更パッチJSONコードブロックだけを出力してください。',
    '- `find` / `anchor` には原文と完全一致し、ファイル内で1箇所だけヒットする文字列を指定する（必要なら前後の文脈を増やす）',
    '- `append_to_section` の `heading` には `#` から始まる見出し行を完全一致で指定する',
    '- JSONの構文エラー（末尾カンマ、未エスケープの改行・ダブルクォートなど）が無いことを確認する',
    '- 大幅削除が意図どおりの場合のみ `"allow_large_delete": true` を指定する',
  ].join('\n');
}

/**
 * Extract fenced code blocks from markdown, supporting 3+ backticks.
 */
function extractFencedBlocks(markdown) {
  const blocks = [];
  const lines = markdown.split('\n');
  let i = 0;
  while (i < lines.length) {
    const openMatch = lines[i].match(/^(`{3,})([^\n]*)$/);
    if (openMatch) {
      const fence = openMatch[1];
      const info = openMatch[2].trim().toLowerCase();
      const startLine = i + 1;
      let j = startLine;
      const closeRe = new RegExp(`^\`{${fence.length},}[ \\t]*$`);
      while (j < lines.length && !closeRe.test(lines[j])) {
        j += 1;
      }
      if (j < lines.length) {
        blocks.push({
          info,
          content: lines.slice(startLine, j).join('\n'),
        });
        i = j + 1;
        continue;
      }
    }
    i += 1;
  }
  return blocks;
}

/**
 * Extract the markdown body under a matching GitHub Issue Form section heading.
 */
function extractSectionBody(markdown, headingMatcher) {
  const lines = markdown.split('\n');
  let start = -1;
  let level = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const h = lines[i].match(/^(#{1,6})\s+(.+?)[ \t]*$/);
    if (h && headingMatcher(h[2])) {
      start = i + 1;
      level = h[1].length;
      break;
    }
  }
  if (start === -1) return null;

  let end = lines.length;
  for (let i = start; i < lines.length; i += 1) {
    const h = lines[i].match(/^(#{1,6})\s+/);
    if (h && h[1].length <= level) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

export function extractPatchJson(rawInput) {
  const input = normalizeEol(rawInput).replace(/^\uFEFF/, '');
  const trimmed = input.trim();

  if (!trimmed) {
    throw new PatchError('入力が空です。変更パッチJSONを貼り付けてください。');
  }

  // 1. Raw JSON directly
  if (trimmed.startsWith('{')) {
    return parseJsonStrict(trimmed, '入力テキスト全体');
  }

  // 2. GitHub Issue Form section "### 変更パッチ JSON" (or similar)
  const sectionBody = extractSectionBody(
    input,
    (title) => /変更パッチ\s*json/i.test(title) || /patch\s*json/i.test(title) || /変更パッチ/.test(title)
  );
  if (sectionBody !== null) {
    const sectionBlocks = extractFencedBlocks(sectionBody);
    const jsonBlock =
      sectionBlocks.find((b) => b.info === 'json') ||
      sectionBlocks.find((b) => b.content.trim().startsWith('{')) ||
      sectionBlocks[0];
    if (jsonBlock) {
      return parseJsonStrict(jsonBlock.content.trim(), '「変更パッチ JSON」セクション内のコードブロック');
    }
    const sectionTrimmed = sectionBody.trim();
    if (sectionTrimmed.startsWith('{')) {
      return parseJsonStrict(sectionTrimmed, '「変更パッチ JSON」セクション本文');
    }
  }

  // 3. Fallback: any fenced block in the whole markdown
  const allBlocks = extractFencedBlocks(input);
  const candidateBlock =
    allBlocks.find((b) => b.info === 'json') ||
    allBlocks.find((b) => b.content.trim().startsWith('{'));
  if (candidateBlock) {
    return parseJsonStrict(candidateBlock.content.trim(), 'コードブロック');
  }

  throw new PatchError(
    '変更パッチJSONが見つかりませんでした。```json ... ``` で囲んだJSONオブジェクトを貼り付けてください。'
  );
}

function parseJsonStrict(text, sourceLabel) {
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new PatchError(
      `${sourceLabel}のJSON構文が不正です: ${err.message}`
    );
  }
}

export function validatePatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new PatchError('パッチJSONのトップレベルはオブジェクト `{ ... }` である必要があります。');
  }
  if (typeof patch.title !== 'string' || !patch.title.trim()) {
    throw new PatchError('`title`（PRタイトル）は空でない文字列で指定してください。');
  }
  if (typeof patch.summary !== 'string') {
    throw new PatchError('`summary`（変更概要）は文字列で指定してください。');
  }
  if (patch.allow_large_delete !== undefined && typeof patch.allow_large_delete !== 'boolean') {
    throw new PatchError('`allow_large_delete` は真偽値（true / false）で指定してください。');
  }
  if (!Array.isArray(patch.edits)) {
    throw new PatchError('`edits` は配列で指定してください。');
  }
  if (patch.edits.length < 1 || patch.edits.length > MAX_EDITS) {
    throw new PatchError(`\`edits\` の件数は 1〜${MAX_EDITS} 件の範囲にしてください（現在: ${patch.edits.length} 件）。`);
  }

  const normalizedEdits = patch.edits.map((edit, idx) => {
    const label = `edits[${idx}]`;
    if (!edit || typeof edit !== 'object' || Array.isArray(edit)) {
      throw new PatchError(`${label} はオブジェクトである必要があります。`);
    }
    const op = edit.op;
    if (!VALID_OPS.has(op)) {
      throw new PatchError(`${label}.op "${op}" は無効です。使用可能: ${[...VALID_OPS].join(', ')}`);
    }
    const reason = typeof edit.reason === 'string' ? edit.reason.trim() : '';

    if (op === 'replace') {
      if (typeof edit.find !== 'string' || edit.find.length === 0) {
        throw new PatchError(`${label}.find は空でない文字列で指定してください。`);
      }
      if (typeof edit.replace !== 'string') {
        throw new PatchError(`${label}.replace は文字列で指定してください。`);
      }
      return {
        op,
        find: normalizeEol(edit.find),
        replace: normalizeEol(edit.replace),
        reason,
      };
    }

    if (op === 'insert_after' || op === 'insert_before') {
      const anchor = edit.anchor !== undefined ? edit.anchor : edit.find;
      if (typeof anchor !== 'string' || anchor.length === 0) {
        throw new PatchError(`${label}.anchor（または find）は空でない文字列で指定してください。`);
      }
      if (typeof edit.content !== 'string' || edit.content.length === 0) {
        throw new PatchError(`${label}.content は空でない文字列で指定してください。`);
      }
      return {
        op,
        anchor: normalizeEol(anchor),
        content: normalizeEol(edit.content),
        reason,
      };
    }

    if (op === 'append_to_section') {
      if (typeof edit.heading !== 'string' || !/^#{1,6}\s+\S/.test(edit.heading.trim())) {
        throw new PatchError(`${label}.heading は "# " 〜 "###### " で始まる見出し行を指定してください。`);
      }
      if (typeof edit.content !== 'string' || edit.content.length === 0) {
        throw new PatchError(`${label}.content は空でない文字列で指定してください。`);
      }
      return {
        op,
        heading: edit.heading.trim(),
        content: normalizeEol(edit.content),
        reason,
      };
    }

    // delete
    if (typeof edit.find !== 'string' || edit.find.length === 0) {
      throw new PatchError(`${label}.find は空でない文字列で指定してください。`);
    }
    return {
      op,
      find: normalizeEol(edit.find),
      reason,
    };
  });

  return {
    title: patch.title.trim(),
    summary: patch.summary.trim(),
    allow_large_delete: Boolean(patch.allow_large_delete),
    edits: normalizedEdits,
  };
}

function findAllExact(text, needle) {
  const matches = [];
  let pos = 0;
  while (pos <= text.length) {
    const idx = text.indexOf(needle, pos);
    if (idx === -1) break;
    matches.push({ index: idx, length: needle.length });
    pos = idx + 1;
  }
  return matches;
}

function findAllTrailingTrimmed(text, needle) {
  const parts = needle.split('\n');
  const patternParts = parts.map((part, idx) => {
    const stripped = part.replace(/[ \t]+$/, '');
    const hadTrailingWs = stripped.length !== part.length;
    if (idx < parts.length - 1) {
      return `${escapeRegExp(stripped)}[ \\t]*`;
    }
    if (hadTrailingWs) {
      return `${escapeRegExp(stripped)}[ \\t]*(?=\\n|$)`;
    }
    return escapeRegExp(part);
  });

  const re = new RegExp(patternParts.join('\\n'), 'g');
  const matches = [];
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m[0].length === 0) {
      re.lastIndex += 1;
      continue;
    }
    matches.push({ index: m.index, length: m[0].length });
    re.lastIndex = m.index + 1;
  }
  return matches;
}

function findUniqueMatch(text, needle, label, fieldName) {
  let matches = findAllExact(text, needle);
  let mode = 'exact';

  if (matches.length === 0) {
    const relaxed = findAllTrailingTrimmed(text, needle);
    if (relaxed.length > 0) {
      matches = relaxed;
      mode = 'trailing-ws-normalized';
    }
  }

  if (matches.length === 0) {
    throw new PatchError(
      `${label} (${fieldName}) の対象テキストが原文に見つかりませんでした（0件一致）。対象: "${truncatePreview(needle)}"。原文を一字一句確認してください。`
    );
  }
  if (matches.length > 1) {
    throw new PatchError(
      `${label} (${fieldName}) の対象テキストが ${matches.length} 箇所に一致しました（1箇所に絞り込めません）。対象: "${truncatePreview(needle)}"。前後の文脈を増やして一意にしてください。`
    );
  }

  return { ...matches[0], mode };
}

function isBulletLine(line) {
  return /^[ \t]*[-*+]\s+/.test(line);
}

function isTableRowLine(line) {
  return /^[ \t]*\|/.test(line);
}

function applyAppendToSection(text, heading, content, label) {
  const hadTrailingNewline = text.endsWith('\n');
  const lines = hadTrailingNewline ? text.slice(0, -1).split('\n') : text.split('\n');
  const headingLevel = heading.match(/^(#{1,6})\s+/)[1].length;

  // Find matching heading lines outside fenced code blocks
  const headingHits = [];
  let inFence = false;
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const fenceMatch = line.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      if (!inFence) {
        inFence = true;
        fenceLen = fenceMatch[1].length;
      } else if (fenceMatch[1].length >= fenceLen) {
        inFence = false;
        fenceLen = 0;
      }
      continue;
    }
    if (inFence) continue;

    if (line.replace(/[ \t]+$/, '') === heading) {
      headingHits.push(i);
    }
  }

  if (headingHits.length === 0) {
    throw new PatchError(
      `${label} (heading) の見出し "${heading}" が原文に見つかりませんでした（0件一致）。`
    );
  }
  if (headingHits.length > 1) {
    throw new PatchError(
      `${label} (heading) の見出し "${heading}" が ${headingHits.length} 箇所に一致しました（1箇所に絞り込めません）。`
    );
  }

  const headingIdx = headingHits[0];
  let boundaryIdx = lines.length;
  inFence = false;
  fenceLen = 0;

  for (let i = headingIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    const fenceMatch = line.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      if (!inFence) {
        inFence = true;
        fenceLen = fenceMatch[1].length;
      } else if (fenceMatch[1].length >= fenceLen) {
        inFence = false;
        fenceLen = 0;
      }
      continue;
    }
    if (inFence) continue;

    const h = line.match(/^(#{1,6})\s+/);
    if (h && h[1].length <= headingLevel) {
      boundaryIdx = i;
      break;
    }
    if (/^---[ \t]*$/.test(line)) {
      boundaryIdx = i;
      break;
    }
  }

  // Strip trailing blank lines before boundary to keep clean spacing
  let contentEndIdx = boundaryIdx;
  while (contentEndIdx > headingIdx + 1 && lines[contentEndIdx - 1].trim() === '') {
    contentEndIdx -= 1;
  }

  const trailingBlanks = lines.slice(contentEndIdx, boundaryIdx);
  const lastContentLine = lines[contentEndIdx - 1] ?? '';
  const cleanContent = content.replace(/^\n+/, '').replace(/\n+$/, '');
  const contentLines = cleanContent.split('\n');
  const firstNewLine = contentLines[0] ?? '';

  const needsLeadingBlank = (() => {
    if (contentEndIdx === headingIdx + 1) {
      return true;
    }
    if (isBulletLine(lastContentLine) && isBulletLine(firstNewLine)) {
      return false;
    }
    if (isTableRowLine(lastContentLine) && isTableRowLine(firstNewLine)) {
      return false;
    }
    return true;
  })();

  const beforeSlice = lines.slice(0, contentEndIdx);
  const afterSlice = lines.slice(boundaryIdx);
  const nextLines = [...beforeSlice];

  if (needsLeadingBlank && beforeSlice[beforeSlice.length - 1] !== '') {
    nextLines.push('');
  }
  nextLines.push(...contentLines);

  if (trailingBlanks.length > 0) {
    nextLines.push(...trailingBlanks);
  } else if (afterSlice.length > 0) {
    nextLines.push('');
  }
  nextLines.push(...afterSlice);

  return nextLines.join('\n') + (hadTrailingNewline ? '\n' : '');
}

export function applyPatchToText(originalRawText, rawPatch) {
  const eol = detectEol(originalRawText);
  const beforeText = normalizeEol(originalRawText);
  const patch = validatePatch(rawPatch);

  let current = beforeText;
  const appliedEdits = [];

  for (let i = 0; i < patch.edits.length; i += 1) {
    const edit = patch.edits[i];
    const label = `edits[${i}] (${edit.op})`;

    if (edit.op === 'replace') {
      const m = findUniqueMatch(current, edit.find, label, 'find');
      current = current.slice(0, m.index) + edit.replace + current.slice(m.index + m.length);
      appliedEdits.push({
        index: i,
        op: edit.op,
        reason: edit.reason,
        matchMode: m.mode,
        targetPreview: truncatePreview(edit.find, 80),
      });
    } else if (edit.op === 'insert_after') {
      const m = findUniqueMatch(current, edit.anchor, label, 'anchor');
      const insertPos = m.index + m.length;
      current = current.slice(0, insertPos) + edit.content + current.slice(insertPos);
      appliedEdits.push({
        index: i,
        op: edit.op,
        reason: edit.reason,
        matchMode: m.mode,
        targetPreview: truncatePreview(edit.anchor, 80),
      });
    } else if (edit.op === 'insert_before') {
      const m = findUniqueMatch(current, edit.anchor, label, 'anchor');
      current = current.slice(0, m.index) + edit.content + current.slice(m.index);
      appliedEdits.push({
        index: i,
        op: edit.op,
        reason: edit.reason,
        matchMode: m.mode,
        targetPreview: truncatePreview(edit.anchor, 80),
      });
    } else if (edit.op === 'append_to_section') {
      current = applyAppendToSection(current, edit.heading, edit.content, label);
      appliedEdits.push({
        index: i,
        op: edit.op,
        reason: edit.reason,
        matchMode: 'heading-exact',
        targetPreview: edit.heading,
      });
    } else if (edit.op === 'delete') {
      const m = findUniqueMatch(current, edit.find, label, 'find');
      current = current.slice(0, m.index) + current.slice(m.index + m.length);
      appliedEdits.push({
        index: i,
        op: edit.op,
        reason: edit.reason,
        matchMode: m.mode,
        targetPreview: truncatePreview(edit.find, 80),
      });
    }
  }

  if (current.trim().length === 0) {
    throw new PatchError('変更後のファイル内容が空になるため、適用を中止しました。');
  }

  if (current === beforeText) {
    throw new PatchError('パッチ適用前後でファイル内容に差分がありませんでした。');
  }

  const shrinkRatio = (beforeText.length - current.length) / beforeText.length;
  if (shrinkRatio > LARGE_DELETE_RATIO && !patch.allow_large_delete) {
    const pct = Math.round(shrinkRatio * 100);
    throw new PatchError(
      `文字数が ${pct}% 減少する大幅削除のため安全停止しました（許容上限: 40%）。意図した削除であれば JSON に "allow_large_delete": true を追加してください。`
    );
  }

  const outputText = restoreEol(current, eol);
  const beforeLines = beforeText.split('\n').length;
  const afterLines = current.split('\n').length;

  return {
    ok: true,
    outputText,
    eol,
    title: patch.title,
    summary: patch.summary,
    appliedEdits,
    stats: {
      beforeBytes: Buffer.byteLength(originalRawText, 'utf8'),
      afterBytes: Buffer.byteLength(outputText, 'utf8'),
      beforeLines,
      afterLines,
      deltaLines: afterLines - beforeLines,
    },
  };
}

function parseArgs(argv) {
  const args = {
    input: null,
    target: 'LORE_MONAMESHI.md',
    dryRun: false,
    resultJson: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--input') {
      args.input = argv[++i] ?? null;
    } else if (token === '--target') {
      args.target = argv[++i] ?? args.target;
    } else if (token === '--dry-run') {
      args.dryRun = true;
    } else if (token === '--result-json') {
      args.resultJson = argv[++i] ?? null;
    } else {
      throw new PatchError(`未知の引数です: ${token}`);
    }
  }

  if (!args.input) {
    throw new PatchError('必須引数 --input <path> が指定されていません。');
  }

  return args;
}

function writeJsonSafe(filePath, data) {
  if (!filePath) return;
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function main() {
  let resultJsonPath = null;
  try {
    const args = parseArgs(process.argv.slice(2));
    resultJsonPath = args.resultJson;

    const rawInput = fs.readFileSync(args.input, 'utf8');
    const targetText = fs.readFileSync(args.target, 'utf8');

    const patchObj = extractPatchJson(rawInput);
    const result = applyPatchToText(targetText, patchObj);

    if (!args.dryRun) {
      fs.writeFileSync(args.target, result.outputText, 'utf8');
    }

    const summary = {
      ok: true,
      dryRun: args.dryRun,
      title: result.title,
      summary: result.summary,
      appliedEdits: result.appliedEdits,
      stats: result.stats,
    };
    writeJsonSafe(resultJsonPath, summary);

    console.log(
      `[OK] ${args.dryRun ? '(dry-run) ' : ''}Applied ${result.appliedEdits.length} edit(s) to ${args.target} (${result.stats.beforeLines} -> ${result.stats.afterLines} lines, delta ${result.stats.deltaLines >= 0 ? '+' : ''}${result.stats.deltaLines}).`
    );
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    const payload = {
      ok: false,
      error: message,
      retryPrompt: buildRetryPrompt(message),
    };
    try {
      writeJsonSafe(resultJsonPath, payload);
    } catch (_) {
      // Ignore secondary write error
    }
    console.error(`[ERROR] ${message}`);
    process.exit(1);
  }
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  main();
}
