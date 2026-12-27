import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { assemblePages } from './assemble_pages.mjs';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-assemble-test-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('assemblePages copies only public frontend files + data JSONs and excludes backend/meta files', () => {
  withTempDir((root) => {
    const siteDir = path.join(root, 'site');
    const dataDir = path.join(root, 'data');
    const outDir = path.join(root, 'out');

    fs.mkdirSync(path.join(siteDir, 'assets', 'sub'), { recursive: true });
    fs.mkdirSync(path.join(siteDir, '.github', 'workflows'), { recursive: true });
    fs.mkdirSync(path.join(siteDir, 'docs'), { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    // Public files
    fs.writeFileSync(path.join(siteDir, 'index.html'), '<h1>index</h1>');
    fs.writeFileSync(path.join(siteDir, 'about.html'), '<h1>about</h1>');
    fs.writeFileSync(path.join(siteDir, 'favicon.svg'), '<svg></svg>');
    fs.writeFileSync(path.join(siteDir, 'CNAME'), 'portal.n-ista.org\n');
    fs.writeFileSync(path.join(siteDir, 'assets', 'cover.jpg'), 'jpgdata');
    fs.writeFileSync(path.join(siteDir, 'assets', 'sub', 'map.jpg'), 'mapdata');

    // Excluded files
    fs.writeFileSync(path.join(siteDir, 'コード.js'), 'secret backend');
    fs.writeFileSync(path.join(siteDir, 'monachaya.js'), 'poster');
    fs.writeFileSync(path.join(siteDir, 'appsscript.json'), '{}');
    fs.writeFileSync(path.join(siteDir, '.claspignore'), '');
    fs.writeFileSync(path.join(siteDir, '.gitignore'), '');
    fs.writeFileSync(path.join(siteDir, 'SOURCES.md'), '# sources');
    fs.writeFileSync(path.join(siteDir, 'LORE_MONAMESHI.md'), '# lore');
    fs.writeFileSync(path.join(siteDir, '.github', 'workflows', 'x.yml'), 'name: x');
    fs.writeFileSync(path.join(siteDir, 'docs', 'guide.md'), '# guide');

    // Data files
    fs.writeFileSync(path.join(dataDir, 'feed.json'), '{"items":[]}');
    fs.writeFileSync(path.join(dataDir, 'onchain.json'), '{"items":[]}');
    fs.writeFileSync(path.join(dataDir, 'monadom.json'), '{"duels":[],"cards":[]}');
    fs.writeFileSync(path.join(dataDir, 'monacard.json'), '{"items":[]}');
    fs.writeFileSync(path.join(dataDir, 'meta.json'), '{"syncedAt":"now"}');
    fs.writeFileSync(path.join(dataDir, 'ignored.txt'), 'nope');

    const res = assemblePages({ siteDir, dataDir, outDir });
    assert.equal(res.ok, true);
    assert.ok(fs.existsSync(path.join(outDir, 'index.html')));
    assert.ok(fs.existsSync(path.join(outDir, 'about.html')));
    assert.ok(fs.existsSync(path.join(outDir, 'favicon.svg')));
    assert.ok(fs.existsSync(path.join(outDir, 'CNAME')));
    assert.ok(fs.existsSync(path.join(outDir, '.nojekyll')));
    assert.ok(fs.existsSync(path.join(outDir, 'assets', 'cover.jpg')));
    assert.ok(fs.existsSync(path.join(outDir, 'assets', 'sub', 'map.jpg')));
    assert.ok(fs.existsSync(path.join(outDir, 'data', 'feed.json')));
    assert.ok(fs.existsSync(path.join(outDir, 'data', 'onchain.json')));
    assert.ok(fs.existsSync(path.join(outDir, 'data', 'monadom.json')));
    assert.ok(fs.existsSync(path.join(outDir, 'data', 'monacard.json')));
    assert.ok(fs.existsSync(path.join(outDir, 'data', 'meta.json')));

    // Confirm exclusions
    for (const excluded of [
      'コード.js',
      'monachaya.js',
      'appsscript.json',
      '.claspignore',
      '.gitignore',
      'SOURCES.md',
      'LORE_MONAMESHI.md',
      '.github',
      'docs',
    ]) {
      assert.equal(fs.existsSync(path.join(outDir, excluded)), false, `${excluded} should be excluded`);
    }
    assert.equal(fs.existsSync(path.join(outDir, 'data', 'ignored.txt')), false);
  });
});

test('assemblePages succeeds when dataDir is missing or empty', () => {
  withTempDir((root) => {
    const siteDir = path.join(root, 'site');
    const outDir = path.join(root, 'out');
    fs.mkdirSync(siteDir, { recursive: true });
    fs.writeFileSync(path.join(siteDir, 'index.html'), '<h1>ok</h1>');

    const res = assemblePages({ siteDir, dataDir: path.join(root, 'missing-data'), outDir });
    assert.equal(res.ok, true);
    assert.deepEqual(res.dataFiles, []);
    assert.ok(fs.existsSync(path.join(outDir, 'index.html')));
    assert.ok(fs.existsSync(path.join(outDir, '.nojekyll')));
  });
});
