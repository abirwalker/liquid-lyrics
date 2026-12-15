// Checks the romanizer files Liquid Lyrics downloads at runtime, and AMLL Core, against npm.
//
//   npm run pins                      Fail if a pin's hash is wrong; warn if a newer version is out and not skipped.
//   npm run pins -- --require-latest  Also fail on a newer version (the weekly workflow runs this).
//   npm run pins -- --update [pkg]    Move romanizer pins to the newest version and rewrite their hashes.
//   npm run pins -- --skip pkg@x.y.z  Stop reporting that version (a newer one is reported again).
//
// AMLL Core is reported only: update it by hand and test it, because its updates change rendering.
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

const root = new URL('../', import.meta.url);
const SKIPS_FILE = new URL('scripts/version-skips.json', root);
const AMLL = '@applemusic-like-lyrics/core';

// Each package's files, exactly as the extension downloads them, and the source file holding their pins.
const PINS = [
  { pkg: 'koroman', source: 'src/lyrics/romanize.ts', files: ['src/koroman.core.js'] },
  { pkg: 'pinyin-pro', source: 'src/lyrics/romanize.ts', files: ['dist/index.js'] },
  { pkg: 'to-jyutping', source: 'src/lyrics/romanize.ts', files: ['dist/index.mjs'] },
  { pkg: 'wanakana', source: 'src/lyrics/romanize-jp.ts', files: ['esm/index.js'] },
  { pkg: 'lindera-wasm-web-unidic', source: 'src/lyrics/lindera-store.ts', files: ['lindera_wasm.js', 'lindera_wasm_bg.wasm'] },
];

const args = process.argv.slice(2);
const onCi = process.env.GITHUB_ACTIONS === 'true';
const problems = [];
const problem = message => {
  problems.push(message);
  console.log(onCi ? `::error title=Pinned versions::${message}` : `✗ ${message}`);
};
// A new upstream release must not turn unrelated pull requests red, so PRs only warn about it.
const requireLatest = args.includes('--require-latest');
const outdated = message => {
  if (requireLatest) return problem(message);
  console.log(onCi ? `::warning title=Pinned versions::${message}` : `! ${message}`);
};

const parse = version => version.split('-')[0].split('.').map(Number);
const newer = (a, b) => {
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};

async function registry(pkg) {
  const response = await fetch(`https://registry.npmjs.org/${pkg.replace('/', '%2f')}`, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`npm registry returned HTTP ${response.status} for ${pkg}`);
  return response.json();
}

/** Reads every file of an npm tarball into a map keyed by its path inside the package. */
function untar(gzipped) {
  const tar = gunzipSync(gzipped);
  const files = new Map();
  let paxPath = null;
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const text = (start, length) => header.subarray(start, start + length).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(text(124, 12).trim() || '0', 8);
    const type = text(156, 1);
    const body = tar.subarray(offset + 512, offset + 512 + size);
    const prefix = text(345, 155);
    let path = paxPath ?? (prefix ? `${prefix}/${text(0, 100)}` : text(0, 100));
    paxPath = null;
    if (type === 'x') {
      paxPath = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString('utf8'))?.[1] ?? null;
    } else if (type === '0' || type === '') {
      files.set(path.replace(/^[^/]+\//, ''), Buffer.from(body));
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

async function packageFiles(meta, version, wanted) {
  const tarball = meta.versions?.[version]?.dist?.tarball;
  if (!tarball) throw new Error(`${meta.name}@${version} is not on npm`);
  const response = await fetch(tarball, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status} downloading ${meta.name}@${version}`);
  const files = untar(Buffer.from(await response.arrayBuffer()));
  return wanted.map(path => {
    const bytes = files.get(path);
    if (!bytes) throw new Error(`${meta.name}@${version} has no ${path}; update its pin by hand`);
    return { path, bytes, sha256: createHash('sha256').update(bytes).digest('base64') };
  });
}

const groupedBytes = length => String(length).replace(/\B(?=(\d{3})+(?!\d))/g, '_');

async function readSkips() {
  try {
    return JSON.parse(await readFile(SKIPS_FILE, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

const skips = await readSkips();
const skipArg = args.indexOf('--skip');
if (skipArg !== -1) {
  const match = /^(@?[^@]+)@(\d+\.\d+\.\d+)$/.exec(args[skipArg + 1] ?? '');
  if (!match) throw new Error('Use --skip <package>@<version>, for example --skip pinyin-pro@3.30.0.');
  skips[match[1]] = match[2];
  await writeFile(SKIPS_FILE, `${JSON.stringify(skips, null, 2)}\n`);
  console.log(`Skipping ${match[1]}@${match[2]}. A newer release will be reported again.`);
  process.exit(0);
}

const updateArg = args.indexOf('--update');
const updating = updateArg !== -1;
const updateOnly = updating ? args.slice(updateArg + 1).filter(arg => !arg.startsWith('--')) : [];
const sources = new Map();
const sourceText = async path => sources.get(path) ?? sources.set(path, await readFile(new URL(path, root), 'utf8')).get(path);

for (const pin of PINS) {
  const text = await sourceText(pin.source);
  const versions = [...new Set([...text.matchAll(new RegExp(`${pin.pkg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}@(\\d+\\.\\d+\\.\\d+)`, 'g'))].map(m => m[1]))];
  if (versions.length !== 1) {
    problem(`${pin.source} should name exactly one ${pin.pkg} version, found ${versions.join(', ') || 'none'}`);
    continue;
  }
  const [current] = versions;
  const meta = await registry(pin.pkg);
  const latest = meta['dist-tags']?.latest;
  const pinned = await packageFiles(meta, current, pin.files);
  const missing = pinned.filter(file => !text.includes(`'${file.sha256}'`));
  if (missing.length) {
    problem(`${pin.pkg}@${current}: ${missing.map(file => file.path).join(', ')} does not match the SHA-256 pinned in ${pin.source}`);
    continue;
  }

  const wantsUpdate = updating && (!updateOnly.length || updateOnly.includes(pin.pkg));
  if (!latest || !newer(latest, current)) {
    console.log(`✓ ${pin.pkg}@${current} is the newest version and matches its pin`);
  } else if (wantsUpdate) {
    const next = await packageFiles(meta, latest, pin.files);
    let updated = text.replaceAll(`${pin.pkg}@${current}`, `${pin.pkg}@${latest}`);
    pinned.forEach((file, index) => {
      updated = updated.replaceAll(`'${file.sha256}'`, `'${next[index].sha256}'`);
      if (file.path.endsWith('.wasm')) updated = updated.replaceAll(groupedBytes(file.bytes.length), groupedBytes(next[index].bytes.length));
    });
    sources.set(pin.source, updated);
    await writeFile(new URL(pin.source, root), updated);
    if (skips[pin.pkg]) delete skips[pin.pkg];
    console.log(`↑ ${pin.pkg} ${current} → ${latest}: pins rewritten in ${pin.source}. Run the tests before committing.`);
  } else if (skips[pin.pkg] && !newer(latest, skips[pin.pkg])) {
    console.log(`– ${pin.pkg}@${latest} is out, skipped in scripts/version-skips.json (pinned ${current})`);
  } else {
    outdated(`${pin.pkg}@${latest} is out (pinned ${current}). Run npm run pins -- --update ${pin.pkg}, or npm run pins -- --skip ${pin.pkg}@${latest}`);
  }
}

// AMLL Core changes how lyrics render, so it is never updated here.
const pkg = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
const amllCurrent = pkg.dependencies?.[AMLL];
const amllLatest = (await registry(AMLL))['dist-tags']?.latest;
if (!amllCurrent || !/^\d+\.\d+\.\d+$/.test(amllCurrent)) {
  problem(`package.json should pin ${AMLL} to an exact version, found ${amllCurrent ?? 'none'}`);
} else if (!amllLatest || !newer(amllLatest, amllCurrent)) {
  console.log(`✓ ${AMLL}@${amllCurrent} is the newest version`);
} else if (skips[AMLL] && !newer(amllLatest, skips[AMLL])) {
  console.log(`– ${AMLL}@${amllLatest} is out, skipped in scripts/version-skips.json (using ${amllCurrent})`);
} else {
  outdated(`${AMLL}@${amllLatest} is out (using ${amllCurrent}). Update it by hand and test rendering, or run npm run pins -- --skip ${AMLL}@${amllLatest}`);
}

if (updating && JSON.stringify(skips) !== JSON.stringify(await readSkips())) await writeFile(SKIPS_FILE, `${JSON.stringify(skips, null, 2)}\n`);
if (problems.length) process.exit(1);
