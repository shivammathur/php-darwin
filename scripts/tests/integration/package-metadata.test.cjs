const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync, spawnSync} = require('node:child_process');

function fixture(t, version = '8.5', build = 'release', ts = 'nts') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'php-package-metadata-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const prefix = path.join(root, 'prefix'), bin = path.join(root, 'bin');
  const work = path.join(root, 'php-darwin-build'), tap = path.join(root, 'tap');
  const suffix = (build === 'debug' ? '-debug' : '') + (ts === 'zts' ? '-zts' : '');
  const formula = `${version === '8.6' ? 'php' : `php@${version}`}${suffix}`;
  const requested = `php@${version}${suffix}`;
  const write = (file, content, options) => {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, content, options);
  };
  fs.cpSync(path.join(__dirname, '../../../conf'), path.join(root, 'conf'), {recursive: true});
  const platformsFile = path.join(root, 'conf/platforms.json');
  const platforms = JSON.parse(fs.readFileSync(platformsFile));
  platforms.arm64.brew_prefix = prefix;
  fs.writeFileSync(platformsFile, JSON.stringify(platforms));
  for (const variant of ['', '-debug', '-zts', '-debug-zts']) {
    write(path.join(tap, `Formula/${version === '8.6' ? 'php' : `php@${version}`}${variant}.rb`), 'fixture recipe\n');
  }
  write(path.join(tap, 'Formula/libxml2.rb'), 'fixture dependency\n');
  if (version !== '8.6') write(path.join(tap, 'Formula/php.rb'), 'wrong php recipe\n');
  write(path.join(tap, 'Abstract/abstract-php-extension.rb'), 'fixture extension\n');
  for (const [extension, type] of [['pcov', 'extension'], ['xdebug', 'zend_extension']]) {
    write(path.join(tap, `Formula/${extension}@${version}.rb`), 'fixture extension\n');
    write(path.join(prefix, `lib/php/${extension}.so`), 'fixture module\n');
    write(path.join(work, 'cached-extension-paths.txt'), `${extension}\t${type}\tlib/php/${extension}.so\n`, {flag: 'a'});
  }
  const git = (...args) => execFileSync('git', ['-C', tap, ...args], {encoding: 'utf8', stdio: 'pipe'}).trim();
  git('init', '-q'); git('add', '.');
  git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  const commit = git('rev-parse', 'HEAD');
  write(path.join(work, 'semver'), `${version}.14\n`);
  for (const name of ['libxml2', formula]) {
    write(path.join(prefix, 'Cellar', name, '1', 'file'), 'fixture keg\n');
    fs.mkdirSync(path.join(prefix, 'opt'), {recursive: true});
    fs.symlinkSync(`../Cellar/${name}/1`, path.join(prefix, 'opt', name));
  }
  write(path.join(bin, 'uname'), '#!/bin/sh\ncase "$1" in -s) echo Darwin;; -m) echo arm64;; *) exit 1;; esac\n', {mode: 0o755});
  write(path.join(bin, 'brew'), `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
let args = process.argv.slice(2);
if (args[0] === 'php-darwin-source' && args[1] === 'recipes') {
  console.log(JSON.stringify(args.slice(2).map(input => {
    const name = input.split('/').at(-1);
    const relative = 'Formula/' + (name === process.env.TEST_REQUESTED ? process.env.TEST_FORMULA : name) + '.rb';
    return {file: path.join(process.env.TEST_TAP, relative), path: relative};
  })));
  process.exit(0);
}
if (args[0] === 'php-darwin-source' && args[1] === 'command') args = args.slice(2);
if (args[0] === '--prefix') console.log(process.env.TEST_PREFIX);
else if (args[0] === '--repository') console.log(process.env.TEST_TAP);
else if (args[0] === 'deps') console.log('libxml2');
else if (args[0] === 'list') console.log('libxml2 1\\n' + process.env.TEST_FORMULA + ' 1');
else if (args[0] === 'info') {
  const names = args.slice(1).filter(arg => !arg.startsWith('--'));
  const invalid = !args.includes('--formula') && process.env.TEST_BAD_METADATA;
  fs.appendFileSync(process.env.TEST_INFO_LOG, JSON.stringify(names) + '\\n');
  console.log(JSON.stringify({formulae: names.map(input => {
    const qualified = input.startsWith('shivammathur/php/');
    // The approved core snapshot aliases php@8.5 to php. The tap has a
    // versioned formula, while its own current-version alias resolves to php.
    const name = qualified ? process.env.TEST_FORMULA : input === 'php@8.5' ? 'php' : input;
    return {name: invalid === 'name' ? 'wrong' : name,
      full_name: qualified ? 'shivammathur/php/' + name : name,
      tap: qualified ? 'shivammathur/php' : 'homebrew/core',
      keg_only: invalid === 'keg-only' ? 'false' : false};
  })}));
} else { console.error('fixture stops before unlink: ' + args.join(' ')); process.exit(93); }
`, {mode: 0o755});
  const env = {...process.env, PATH: bin + path.delimiter + process.env.PATH,
    PHP_DARWIN_ROOT: root, PHP_DARWIN_ALLOW_LOCAL_BUILD: 'true', RUNNER_TEMP: root,
    PHP_VERSION: version, BUILD: build, TS: ts, ARCH: 'arm64',
    HOMEBREW_PHP_COMMIT: commit, HOMEBREW_EXTENSIONS_COMMIT: commit, HOMEBREW_PHP_DARWIN_RECIPES: root,
    TEST_PREFIX: prefix, TEST_TAP: tap, TEST_FORMULA: formula, TEST_REQUESTED: requested,
    TEST_INFO_LOG: path.join(root, 'info.jsonl')};
  const run = extra => spawnSync('bash', [path.join(__dirname, '../../build/build.sh'), 'package'],
    {env: {...env, ...extra}, encoding: 'utf8'});
  return {root, work, formula, requested, env, run};
}

test('package metadata qualifies PHP without changing canonical archive package names', t => {
  for (const args of [['8.5'], ['8.6'], ['8.5', 'debug', 'zts']]) {
    const f = fixture(t, ...args), result = f.run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /fixture stops before unlink: unlink --dry-run/);
    assert.doesNotMatch(result.stderr, /metadata did not match/);
    const calls = fs.readFileSync(path.join(f.root, 'info.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(calls.at(-1), ['libxml2', `shivammathur/php/${f.requested}`]);
    assert.equal(fs.readFileSync(path.join(f.work, 'packages-to-archive.txt'), 'utf8'), `libxml2\n${f.formula}\n`);
    assert.equal(fs.readFileSync(path.join(f.work, 'packages.tsv'), 'utf8'),
      `libxml2\t../Cellar/libxml2/1\tfalse\n${f.formula}\t../Cellar/${f.formula}/1\tfalse\n`);
  }
});

test('package metadata still rejects mismatched names and malformed keg-only flags', t => {
  for (const invalid of ['name', 'keg-only']) {
    const f = fixture(t), result = f.run({TEST_BAD_METADATA: invalid});
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Homebrew package metadata did not match the cache runtime package set/);
    assert.equal(fs.readFileSync(path.join(f.work, 'packages.tsv'), 'utf8'), '');
  }
});

test('archive input provenance records the selected PHP recipe rather than the core alias target', t => {
  for (const version of ['8.5', '8.6']) {
    const f = fixture(t, version), metadataFile = path.join(f.root, 'metadata.json');
    fs.writeFileSync(metadataFile, JSON.stringify({php_version: version, formula: f.formula,
      requested_formula: f.requested, packages: [{name: 'libxml2'}, {name: f.formula}], extensions: []}));
    const result = spawnSync(process.execPath, [path.join(__dirname, '../../build/package-inputs.cjs'), 'capture', metadataFile],
      {env: f.env, encoding: 'utf8'});
    assert.equal(result.status, 0, result.stderr);
    const metadata = JSON.parse(fs.readFileSync(metadataFile));
    assert.deepEqual(metadata.packages, [{name: 'libxml2'}, {name: f.formula}]);
    assert.deepEqual(metadata.build_inputs.source_records.map(({formula, repository, path}) => ({formula, repository, path})), [
      {formula: 'libxml2', repository: 'Homebrew/homebrew-core', path: 'Formula/libxml2.rb'},
      {formula: `shivammathur/php/${f.formula}`, repository: 'shivammathur/homebrew-php', path: `Formula/${f.formula}.rb`},
    ]);
  }
});
