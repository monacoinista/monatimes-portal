import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const PUBLIC_SITE_FILES = Object.freeze([
  'index.html',
  'about.html',
  'favicon.svg',
  'CNAME',
]);

export const PUBLIC_SITE_DIRS = Object.freeze(['assets']);

export const PUBLIC_DATA_FILES = Object.freeze([
  'feed.json',
  'onchain.json',
  'monadom.json',
  'monacard.json',
  'meta.json',
]);

function copyDirRecursive(srcDir, destDir, copied, prefix) {
  fs.mkdirSync(destDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath, copied, rel);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
      copied.push(rel);
    }
  }
}

export function assemblePages({ siteDir, dataDir = '', outDir }) {
  if (!siteDir) throw new Error('siteDir is required');
  if (!outDir) throw new Error('outDir is required');

  const absSite = path.resolve(siteDir);
  const absOut = path.resolve(outDir);
  const absData = dataDir ? path.resolve(dataDir) : '';

  fs.rmSync(absOut, { recursive: true, force: true });
  fs.mkdirSync(absOut, { recursive: true });

  const copiedSiteFiles = [];
  for (const file of PUBLIC_SITE_FILES) {
    const src = path.join(absSite, file);
    if (fs.existsSync(src) && fs.statSync(src).isFile()) {
      fs.copyFileSync(src, path.join(absOut, file));
      copiedSiteFiles.push(file);
    }
  }

  for (const dir of PUBLIC_SITE_DIRS) {
    const src = path.join(absSite, dir);
    if (fs.existsSync(src) && fs.statSync(src).isDirectory()) {
      copyDirRecursive(src, path.join(absOut, dir), copiedSiteFiles, dir);
    }
  }

  // Ensure GitHub Pages serves dotfiles/JSON verbatim without Jekyll processing
  fs.writeFileSync(path.join(absOut, '.nojekyll'), '', 'utf8');

  const copiedDataFiles = [];
  if (absData && fs.existsSync(absData) && fs.statSync(absData).isDirectory()) {
    const dataOutDir = path.join(absOut, 'data');
    for (const file of PUBLIC_DATA_FILES) {
      const src = path.join(absData, file);
      if (fs.existsSync(src) && fs.statSync(src).isFile()) {
        fs.mkdirSync(dataOutDir, { recursive: true });
        fs.copyFileSync(src, path.join(dataOutDir, file));
        copiedDataFiles.push(`data/${file}`);
      }
    }
  }

  return {
    ok: true,
    outDir: absOut,
    siteFiles: copiedSiteFiles,
    dataFiles: copiedDataFiles,
    nojekyll: true,
  };
}

function parseCliArgs(argv) {
  const args = { siteDir: '', dataDir: '', outDir: '' };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--site-dir') {
      args.siteDir = argv[++i] || '';
    } else if (token === '--data-dir') {
      args.dataDir = argv[++i] || '';
    } else if (token === '--out-dir') {
      args.outDir = argv[++i] || '';
    } else if (token === '--help' || token === '-h') {
      args.help = true;
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }
  return args;
}

function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      'Usage: node assemble_pages.mjs --site-dir <dir> [--data-dir <dir>] --out-dir <dir>'
    );
    return;
  }
  const result = assemblePages({
    siteDir: args.siteDir,
    dataDir: args.dataDir,
    outDir: args.outDir,
  });
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
