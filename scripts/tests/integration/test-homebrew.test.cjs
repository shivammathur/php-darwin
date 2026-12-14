const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync, spawnSync} = require('node:child_process');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'php-darwin-test-homebrew-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const upstream = path.join(root, 'upstream'), client = path.join(root, 'client');
  const git = (directory, ...args) => execFileSync('git', ['-c', 'commit.gpgSign=false', '-c', 'tag.gpgSign=false', '-C', directory, ...args], {
    encoding: 'utf8', env: {...process.env, GIT_AUTHOR_NAME: 'CI', GIT_COMMITTER_NAME: 'CI',
      GIT_AUTHOR_EMAIL: 'ci@example.org', GIT_COMMITTER_EMAIL: 'ci@example.org'},
  }).trim();
  fs.mkdirSync(upstream);
  git(upstream, 'init', '-q');
  git(upstream, 'commit', '-qm', 'Old client', '--allow-empty');
  git(upstream, 'tag', '2.0.0');
  git(root, 'clone', '-q', upstream, client);
  fs.writeFileSync(path.join(upstream, 'supported'), '');
  git(upstream, 'add', 'supported');
  git(upstream, 'commit', '-qm', 'Compatible client');
  git(upstream, 'tag', '10.0.0');
  git(upstream, 'commit', '-qm', 'Unreleased client', '--allow-empty');
  git(upstream, 'tag', '11.0.0-rc1');
  const log = path.join(root, 'commands');
  fs.writeFileSync(path.join(root, 'brew'), `#!/bin/bash
printf '%s\\n' "$1" >> "$BREW_LOG"
case "$1" in
  --repository) printf '%s\\n' "$BREW_CLIENT" ;;
  command) [ "$2" = trust ] && [ ! -f "$BREW_CLIENT/missing-trust" ] ;;
  ruby) [ -z "\${HOMEBREW_NO_INSTALL_FROM_API:-}" ] && [ -f "$BREW_CLIENT/supported" ] ;;
  *) exit 99 ;;
esac
`, {mode: 0o755});
  const run = (ci = 'true') => spawnSync('bash', [path.join(__dirname, '../helpers/prepare-homebrew.sh')], {
    encoding: 'utf8', env: {...process.env, PATH: root + path.delimiter + process.env.PATH,
      GITHUB_ACTIONS: ci, HOMEBREW_NO_INSTALL_FROM_API: '1', BREW_CLIENT: client, BREW_LOG: log},
  });
  return {client, git, log, run};
}

test('updates only the brew client to the latest stable tag and skips subsequent updates', t => {
  const {client, git, log, run} = fixture(t);
  for (let pass = 0; pass < 2; pass++) {
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(git(client, 'rev-parse', 'HEAD'), git(client, 'rev-parse', '10.0.0'));
  }
  assert.equal(fs.readFileSync(log, 'utf8'), 'command\nruby\n--repository\ncommand\nruby\ncommand\nruby\n');
});

test('client preparation preserves divergent local commits', t => {
  const {client, git, run} = fixture(t);
  git(client, 'commit', '-qm', 'Local changes', '--allow-empty');
  const head = git(client, 'rev-parse', 'HEAD');
  assert.notEqual(run().status, 0);
  assert.equal(git(client, 'rev-parse', 'HEAD'), head);
});

test('test prerequisite refuses to modify a non-Actions computer', t => {
  const {log, run} = fixture(t);
  assert.equal(run('false').status, 1);
  assert.equal(fs.existsSync(log), false);
});

test('refuses a client without brew trust even when it reads the bottle metadata', t => {
  const {client, run} = fixture(t);
  assert.equal(run().status, 0);
  fs.writeFileSync(path.join(client, 'missing-trust'), '');
  const result = run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /tap trust/);
});
