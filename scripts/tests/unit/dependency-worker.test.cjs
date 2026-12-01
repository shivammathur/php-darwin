const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {brewSource} = require('../../cache/source-bottle-cache.cjs');

for (const status of [0, 7]) {
  test(`dependency worker uses source-aware linkage and handles its status ${status}`, async () => {
    const calls = [], reports = [], errors = [];
    const file = path.resolve(__dirname, '../../cache/dependency-worker.cjs');
    const runtime = {full_name: 'freetds', version: '1.5.16', prefix: '/usr/local/Cellar/freetds/1.5.16',
      bottled: true, openssl_major: '4', packages: [{name: 'freetds', prefix: '/fixture/freetds'}]};
    const process = {platform: 'darwin', argv: ['node', file, 'freetds'], env: {
      GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'shivammathur/php-darwin',
      GITHUB_SHA: 'a'.repeat(40), PHP_DARWIN_DEPENDENCY_UPDATES: '["freetds"]',
    }};
    await vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
      process, console: {log() {}, error(error) {errors.push(error.message);}},
      require(name) {
        if (name === 'node:fs') return {existsSync: () => false,
          writeFileSync(file, value) {reports.push({file, value: JSON.parse(value)});}};
        if (name === 'node:path') return path;
        if (name === '../../conf/platforms.json') return require('../../../conf/platforms.json');
        if (name === './approved-dependencies.cjs') return {readLock: () => ({}), matchingSnapshot: () => null};
        if (name === './source-bottle-releases.cjs') return {ReleaseCache: class {}};
        if (name === './dependency-build-guard.cjs') return {buildGuard: () => {}};
        if (name === './openssl-linkage.cjs') return {
          verifyRuntimeLinkage() {calls.push('runtime');},
          verifyOpenSslLinkage() {calls.push('openssl'); return 2;},
        };
        if (name === './source-bottle-cache.cjs') return {
          install: async () => ({built: 0, restored: 1}),
          environment: () => ({arch: 'x86_64', prefix: '/usr/local', macos: '15'}),
          command() {assert.fail('Worker bypassed source-aware linkage');},
          brewSource(mode, args, options) {
            if (mode === 'info') return JSON.stringify([runtime]);
            return brewSource(mode, args, {...options, run(program, argv, commandOptions) {
              calls.push('linkage');
              assert.equal(program, 'brew');
              assert.deepEqual(argv, ['php-darwin-source', 'linkage', '--test', 'freetds']);
              assert.equal(commandOptions.inherit, true);
              assert.ok(commandOptions.env.PATH.startsWith(path.resolve('scripts/cache') + path.delimiter));
              if (status) throw new Error(`brew ${argv.join(' ')} failed (${status})`);
              return '';
            }});
          },
        };
        assert.fail(`Unexpected import: ${name}`);
      },
    });
    assert.deepEqual(calls, ['runtime', 'openssl', 'linkage']);
    if (status) {
      assert.equal(process.exitCode, 1);
      assert.deepEqual(errors, ['brew php-darwin-source linkage --test freetds failed (7)']);
      assert.deepEqual(reports, []);
    } else {
      assert.equal(process.exitCode, undefined);
      assert.deepEqual(errors, []);
      assert.equal(reports.length, 1);
      assert.equal(reports[0].file, 'dependency-worker.json');
      assert.equal(reports[0].value.formula, 'freetds');
      assert.equal(reports[0].value.openssl_links, 2);
    }
  });
}
