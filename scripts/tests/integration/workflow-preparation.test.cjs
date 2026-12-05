const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync, execFileSync} = require('node:child_process');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-preparation-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const bin = path.join(root, 'bin'); fs.mkdirSync(bin);
  return {root, bin, env: {...process.env, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: root}};
}
test('doctor reports config once, tolerates ordinary warnings and rejects broken cleanup', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.bin, 'brew'), `#!/bin/sh
if [ "$1" = config ]; then echo 'fixture config'; exit 0; fi
printf '%s\\n' "$DOCTOR_OUTPUT"
exit "$DOCTOR_STATUS"
`, {mode: 0o755});
  for (const [output, status, expected] of [['Ready', '0', 0], ['Warning: unlinked keg', '1', 0], ['Error: broken prefix', '1', 1]]) {
    const result = spawnSync('bash', ['scripts/build/check-homebrew.sh'], {env: {...f.env, DOCTOR_OUTPUT: output, DOCTOR_STATUS: status}, encoding: 'utf8'});
    assert.equal(result.status, expected, result.stderr);
    assert.match(result.stdout, /fixture config/);
    assert.ok(result.stdout.includes(output));
  }
});
test('PHP build preparation restores tracked recipes when advancing or reusing the tap pin', t => {
  const f = fixture(t);
  const tap = path.join(f.root, 'homebrew-php');
  const formula = path.join(tap, 'Formula/php@8.7-zts.rb');
  fs.mkdirSync(path.dirname(formula), {recursive: true});
  fs.writeFileSync(path.join(tap, 'Formula/php@8.7-debug-zts.rb'), 'debug recipe');
  const git = (...args) => execFileSync('git', ['-C', tap, ...args], {encoding: 'utf8', stdio: 'pipe'}).trim();
  git('init', '-q');
  git('remote', 'add', 'origin', require('../../../conf/package.json').tap_repository);
  const commits = ['previous', 'pinned'].map(version => {
    fs.writeFileSync(formula, version);
    git('add', 'Formula');
    git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', version);
    return git('rev-parse', 'HEAD');
  });
  git('checkout', '--detach', commits[0]);
  fs.writeFileSync(path.join(f.bin, 'uname'), '#!/bin/sh\ncase "$1" in -m) echo arm64;; -s) echo Darwin;; *) exit 1;; esac\n', {mode: 0o755});
  fs.writeFileSync(path.join(f.bin, 'brew'), `#!/bin/sh
case "$1" in
  --prefix) echo /opt/homebrew;;
  --repository) echo "$FIXTURE_TAP";;
  tap|trust) exit 0;;
  php-darwin-source) jq -n --arg file "$FIXTURE_TAP/Formula/\${3##*/}.rb" '[{file:$file}]';;
  *) exit 93;;
esac
`, {mode: 0o755});
  const env = {...f.env, GITHUB_ACTIONS: 'true', PHP_VERSION: '8.7', BUILD: 'debug', TS: 'zts', ARCH: 'arm64',
    HOMEBREW_PHP_COMMIT: commits[1], HOMEBREW_EXTENSIONS_COMMIT: 'b'.repeat(40), FIXTURE_TAP: tap};
  for (const head of commits) {
    assert.equal(git('rev-parse', 'HEAD'), head);
    fs.writeFileSync(formula, 'staged runner edit');
    git('add', 'Formula');
    fs.writeFileSync(formula, 'unstaged runner edit');
    const result = spawnSync('bash', ['scripts/build/build.sh', 'prepare'], {env, encoding: 'utf8'});
    assert.equal(result.status, 0, result.stderr);
    assert.equal(git('rev-parse', 'HEAD'), commits[1]);
    assert.equal(git('rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD');
    assert.equal(git('status', '--porcelain'), '');
    assert.equal(fs.readFileSync(formula, 'utf8'), 'pinned');
  }
  fs.writeFileSync(formula, 'local edit');
  const local = spawnSync('bash', ['scripts/build/build.sh', 'prepare'], {encoding: 'utf8',
    env: {...env, GITHUB_ACTIONS: 'false', PHP_DARWIN_ALLOW_LOCAL_BUILD: 'true'}});
  assert.notEqual(local.status, 0);
  assert.match(local.stderr, /local tap has uncommitted changes/);
  assert.equal(fs.readFileSync(formula, 'utf8'), 'local edit');
});

test('extension test preparation never fetches build formulae or requires an extension commit', t => {
  const f = fixture(t), prefix = path.join(f.root, 'prefix'), log = path.join(f.root, 'calls');
  const phpBin = path.join(prefix, 'opt/php@8.4/bin'); fs.mkdirSync(phpBin, {recursive: true});
  fs.writeFileSync(path.join(phpBin, 'php-config'), '#!/bin/sh\necho 8.4.26\n', {mode: 0o755});
  fs.writeFileSync(path.join(f.bin, 'brew'), `#!/bin/sh
printf 'brew %s\\n' "$*" >> "$CALL_LOG"
case "$1" in --prefix|--repository) echo "$FIXTURE_PREFIX";; untap) test "$2" = shivammathur/php;; *) exit 93;; esac
`, {mode: 0o755});
  fs.writeFileSync(path.join(f.bin, 'git'), '#!/bin/sh\necho unexpected-git >> "$CALL_LOG"\nexit 94\n', {mode: 0o755});
  fs.writeFileSync(path.join(f.bin, 'bash'), `#!/bin/sh
case "$1" in */../install.sh) echo existing-archive-installed >> "$CALL_LOG";; *) exit 95;; esac
`, {mode: 0o755});
  const env = {...f.env, PHP_VERSION: '8.4', BUILD: 'release', TS: 'nts', GITHUB_ACTIONS: 'true',
    CALL_LOG: log, FIXTURE_PREFIX: prefix};
  delete env.HOMEBREW_EXTENSIONS_COMMIT;
  const result = spawnSync('/bin/bash', ['scripts/build/prepare-extension-pack.sh', 'test'], {env, encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr + fs.readFileSync(log, 'utf8'));
  const calls = fs.readFileSync(log, 'utf8');
  assert.match(calls, /existing-archive-installed/);
  assert.doesNotMatch(calls, /git|tap shivammathur\/extensions|trust/);
});

test('extension build preparation rejects a Gitless tap inside the Homebrew repository', t => {
  const f = fixture(t), prefix = path.join(f.root, 'prefix');
  const repository = path.join(f.root, 'Homebrew');
  const tap = path.join(repository, 'Library/Taps/shivammathur/homebrew-extensions');
  const phpBin = path.join(prefix, 'opt/php@8.4/bin');
  fs.mkdirSync(tap, {recursive: true}); fs.mkdirSync(phpBin, {recursive: true});
  fs.writeFileSync(path.join(phpBin, 'php-config'), '#!/bin/sh\necho 8.4.27\n', {mode: 0o755});
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], {encoding: 'utf8', stdio: 'pipe'}).trim();
  const initialize = (cwd, origin) => {
    git(cwd, 'init', '-q');
    git(cwd, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture');
    git(cwd, 'remote', 'add', 'origin', origin);
    return git(cwd, 'rev-parse', 'HEAD');
  };
  const original = initialize(repository, 'https://github.com/Homebrew/brew');
  fs.writeFileSync(path.join(tap, 'formula.rb'), 'snapshot recipe\n');
  fs.writeFileSync(path.join(f.bin, 'brew'), `#!/bin/sh
case "$1" in
  --prefix) echo "$FIXTURE_PREFIX";;
  --repository) if [ "$2" = shivammathur/extensions ]; then echo "$FIXTURE_TAP"; else echo "$FIXTURE_PREFIX"; fi;;
  untap|tap|trust) exit 0;;
  *) exit 93;;
esac
`, {mode: 0o755});
  fs.writeFileSync(path.join(f.bin, 'bash'), '#!/bin/sh\ncase "$1" in */../install.sh) exit 0;; *) exec /bin/bash "$@";; esac\n', {mode: 0o755});
  const run = commit => spawnSync('/bin/bash', ['scripts/build/prepare-extension-pack.sh', 'build'], {
    encoding: 'utf8', env: {...f.env, PHP_VERSION: '8.4', BUILD: 'release', TS: 'nts', GITHUB_ACTIONS: 'true',
      FIXTURE_PREFIX: prefix, FIXTURE_TAP: tap, HOMEBREW_EXTENSIONS_COMMIT: commit},
  });
  const rejected = run('a'.repeat(40));
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /not an independent Git checkout/);
  assert.equal(git(repository, 'rev-parse', 'HEAD'), original);
  assert.equal(git(repository, 'remote', 'get-url', 'origin'), 'https://github.com/Homebrew/brew');
  assert.equal(fs.readFileSync(path.join(tap, 'formula.rb'), 'utf8'), 'snapshot recipe\n');
  const repaired = initialize(tap, require('../../../conf/package.json').extension_tap_repository);
  const accepted = run(repaired);
  assert.equal(accepted.status, 0, accepted.stderr);
  git(tap, 'remote', 'set-url', 'origin', 'https://example.invalid/unexpected');
  assert.match(run(repaired).stderr, /unexpected origin/);
});
