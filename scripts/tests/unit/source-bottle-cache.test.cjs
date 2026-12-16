const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { install, keyFor, readBottle, extensionInputs, pinnedPhpCommit } = require('../../cache/source-bottle-cache.cjs');
const { configurationFiles, withFreshConfiguration } = require('../../cache/source-bottle-config.cjs');
const { ApprovedDependencies } = require('../../cache/approved-dependencies.cjs');

test('the PHP baseline is captured after approved dependency batches and before target installation', async () => {
  const target = 'shivammathur/php/php@8.6';
  const events = [];
  let installed = 'aom 3.14.1 3.15.1', baseline;
  const plan = [
    {full_name: 'aom', version: '3.15.1', installed: false},
    {full_name: target, version: '8.6.0', bottled: true},
  ];
  const approvedDependencies = {
    versions: () => ({aom: '3.15.1'}),
    has: item => item.full_name === 'aom',
    validatePlan() {},
    async prefetch() {return {};},
    restore(items) {
      assert.deepEqual(items.map(item => item.full_name), ['aom']);
      installed = 'aom 3.15.1'; events.push('approved restore'); return 1;
    },
  };
  const args = {formula: target, approvedDependencies, query: () => plan,
    buildEnvironment: () => ({arch: 'x86_64'}), prefetch: async () => {}, log() {},
    beforeTarget() {baseline = installed; events.push('snapshot');},
    run(program, argv) {
      assert.equal(program, 'brew'); assert.equal(argv.at(-1), target);
      if (argv[0] === 'fetch') { assert.ok(argv.includes('--retry')); return; }
      assert.equal(baseline, 'aom 3.15.1'); events.push('PHP install');
    },
  };
  await install(args);
  assert.deepEqual(events, ['approved restore', 'snapshot', 'PHP install']);
  events.length = 0;
  plan.forEach(item => {item.installed = true;});
  await install(args);
  assert.deepEqual(events, ['snapshot']);
});

test('approved tool roots are planned together without forcing source builds or excluding tap-owned tools', async () => {
  const formulae = ['jq', 'zstd', 'shivammathur/php/bison@2.7'];
  const platform = {arch: 'arm64', macos: '14', prefix: '/opt/homebrew'};
  const packages = Object.fromEntries(formulae.map(formula => [formula, {version: '1.0', bottle: {
    formula, version: '1.0', tag: 'arm64_sonoma', sha256: 'a'.repeat(64),
    url: `https://ghcr.io/v2/homebrew/core/tool/blobs/sha256:${'a'.repeat(64)}`,
  }}]));
  const approvedDependencies = new ApprovedDependencies({platforms: {arm64: {...platform, macos: 14, packages}}});
  process.env.HOMEBREW_NO_INSTALL_FROM_API = '1';
  const versions = Object.fromEntries(formulae.map(formula => [formula, '1.0']));
  for (const roots of [formulae.slice(0, 2), formulae]) {
    const result = await install({formula: 'jq', dependencyRoots: roots, approvedDependencies,
      buildEnvironment: () => platform, log() {},
      query(mode, requested, force, approved) {
        assert.equal(process.env.HOMEBREW_NO_INSTALL_FROM_API, undefined);
        assert.equal(mode, 'seed');
        assert.deepEqual(requested, roots);
        assert.equal(force, roots.some(name => name.includes('/')));
        assert.deepEqual(approved, versions);
        return roots.map(full_name => ({full_name, version: '1.0', installed: true, requested: true}));
      },
      run() {assert.fail('Installed approved tools must be retained');},
    });
    assert.deepEqual(result, {built: 0, restored: 0});
    assert.equal(approvedDependencies.has({full_name: formulae[2]}), true);
  }
});

test('pack consumers reuse only installed targets prepared in the same invocation while external dependencies stay locked', async () => {
  const igbinary = 'shivammathur/extensions/igbinary@8.6';
  const msgpack = 'shivammathur/extensions/msgpack@8.6';
  const formula = 'shivammathur/extensions/memcached@8.6';
  const bottle = {formula: 'jq', version: '1.8.2', tag: 'all', sha256: 'a'.repeat(64),
    url: `https://ghcr.io/v2/homebrew/core/jq/blobs/sha256:${'a'.repeat(64)}`};
  const approvedDependencies = new ApprovedDependencies({platforms: {arm64: {
    macos: 14, prefix: '/opt/homebrew', packages: {jq: {version: '1.8.2', bottle}},
  }}});
  const plan = [
    {full_name: 'jq', version: '1.8.2', installed: true},
    {full_name: igbinary, version: '3.2.16_2', installed: true},
    {full_name: msgpack, version: '3.0.1_1', installed: true},
    {full_name: formula, version: '3.4.0', installed: true},
  ];
  const args = {formula, approvedDependencies, query: () => plan, log() {},
    buildEnvironment: () => ({arch: 'arm64', macos: '14', prefix: '/opt/homebrew'}),
    run() {assert.fail('Prepared targets and installed approved dependencies must be reused');},
  };
  await assert.rejects(install(args), /igbinary.*not in the approved snapshot/);
  assert.deepEqual(await install({...args, preparedTargets: [igbinary, msgpack]}), {built: 0, restored: 0});
  plan[1].installed = false;
  await assert.rejects(install({...args, preparedTargets: [igbinary, msgpack]}), /Previously prepared target is no longer installed/);
  plan[1].installed = true;
  plan.unshift({full_name: 'shivammathur/php/bison@2.7', version: '2.7.1', installed: true});
  await assert.rejects(install({...args, preparedTargets: [igbinary, msgpack]}), /bison.*not in the approved snapshot/);
  await assert.rejects(install({...args, preparedTargets: ['jq']}), /Invalid prepared package targets/);
});

test('source builds bottle clean defaults and restore existing configuration on success or failure', t => {
  const prefix = fs.mkdtempSync(path.join(os.tmpdir(), 'php-darwin-source-config-'));
  t.after(() => fs.rmSync(prefix, { recursive: true, force: true }));
  const relative = 'etc/openldap/slapd.conf';
  const target = path.join(prefix, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'user configuration', { mode: 0o600 });
  fs.writeFileSync(path.join(prefix, 'etc/unrelated'), 'unrelated');
  for (const failure of [false, true]) {
    const build = () => withFreshConfiguration(prefix, [relative], () => {
      assert.equal(fs.existsSync(target), false);
      fs.writeFileSync(target, 'new default configuration');
      assert.equal(fs.readFileSync(path.join(prefix, 'etc/unrelated'), 'utf8'), 'unrelated');
      if (failure) throw new Error('build failed');
    });
    if (failure) assert.throws(build, /build failed/); else build();
    assert.equal(fs.readFileSync(target, 'utf8'), 'user configuration');
    assert.equal(fs.statSync(target).mode & 0o777, 0o600);
    assert.equal(fs.readdirSync(path.join(prefix, 'etc')).filter(name => name.startsWith('.php-darwin')).length, 0);
  }
  fs.symlinkSync('/missing-config-directory', path.join(prefix, 'etc/redirect'));
  assert.throws(() => withFreshConfiguration(prefix, ['etc/redirect/config'], () => {}), /Unsafe/);
  assert.throws(() => withFreshConfiguration(prefix, ['etc/../outside'], () => {}), /Invalid/);
  assert.throws(() => withFreshConfiguration(prefix, ['var/service-data'], () => {}), /Invalid/);
});

test('OpenLDAP rebuilds preserve configuration after its keg inventory has been removed', t => {
  const prefix = fs.mkdtempSync(path.join(os.tmpdir(), 'php-darwin-ldap-config-'));
  t.after(() => fs.rmSync(prefix, {recursive: true, force: true}));
  const files = configurationFiles('openldap');
  fs.mkdirSync(path.join(prefix, 'etc/openldap'), {recursive: true});
  for (const relative of [...files, 'etc/openldap/ldap.conf']) {
    fs.writeFileSync(path.join(prefix, relative), `original ${relative}`, {mode: 0o600});
  }
  for (const failure of [false, true]) {
    const build = () => withFreshConfiguration(prefix, files, () => {
      for (const relative of files) {
        const target = path.join(prefix, relative);
        assert.equal(fs.existsSync(target), false);
        fs.writeFileSync(target, 'fresh formula default');
      }
      assert.equal(fs.readFileSync(path.join(prefix, 'etc/openldap/ldap.conf'), 'utf8'), 'original etc/openldap/ldap.conf');
      if (failure) throw new Error('install audit failed');
    });
    if (failure) assert.throws(build, /install audit failed/); else build();
    for (const relative of files) {
      assert.equal(fs.readFileSync(path.join(prefix, relative), 'utf8'), `original ${relative}`);
      assert.equal(fs.statSync(path.join(prefix, relative)).mode & 0o777, 0o600);
    }
  }
  assert.deepEqual(configurationFiles('openldap', files), files);
  assert.deepEqual(configurationFiles('other/tap/openldap'), []);
});

test('OpenSSL bottles include pristine defaults on warm runners and use a distinct cache key', t => {
  const prefix = fs.mkdtempSync(path.join(os.tmpdir(), 'php-darwin-openssl-config-'));
  t.after(() => fs.rmSync(prefix, {recursive: true, force: true}));
  const files = configurationFiles('openssl@4');
  assert.deepEqual(files, ['etc/openssl@4/openssl.cnf']);
  const target = path.join(prefix, files[0]);
  const bottled = path.join(prefix, 'Cellar/openssl@4/4.1.0/.bottle', files[0]);
  fs.mkdirSync(path.dirname(target), {recursive: true});
  fs.mkdirSync(path.dirname(bottled), {recursive: true});
  fs.writeFileSync(target, 'private runner configuration', {mode: 0o600});
  withFreshConfiguration(prefix, files, () => {
    assert.equal(fs.existsSync(target), false);
    fs.writeFileSync(target, 'pristine upstream configuration');
    fs.copyFileSync(target, bottled);
  });
  assert.equal(fs.readFileSync(bottled, 'utf8'), 'pristine upstream configuration');
  assert.equal(fs.readFileSync(target, 'utf8'), 'private runner configuration');
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  const old = {formula: 'openssl@4', version: '4.1.0'};
  assert.notEqual(keyFor(old), keyFor({...old, configuration_files: files}));
  assert.equal(keyFor(old), keyFor({...old, configuration_files: []}));
  // Unrelated PHP/dependency software inputs keep their existing cache keys.
  assert.equal(configurationFiles('shivammathur/php/php').length, 0);
});

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'php-darwin-source-cache-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = path.join(directory, 'remote');
  const cacheRoot = path.join(directory, 'local');
  fs.mkdirSync(store);
  const events = [];
  const warnings = [];
  const state = { library: '1.0', php: '8.4.1', recipe: 'recipe', compiler: 'clang-1', formula: 'shivammathur/php/php@8.4' };
  const plan = () => [
    { full_name: 'libxml2', name: 'libxml2', version: state.library, post_install: true },
    { full_name: state.formula, name: state.formula.split('/').at(-1), version: state.php, post_install: true },
  ];
  const cache = {
    async restoreCache([destination], key, fallback) {
      assert.deepEqual(fallback, []);
      if (!fs.existsSync(path.join(store, key))) return;
      fs.cpSync(path.join(store, key), destination, { recursive: true });
      return key;
    },
    async saveCache([source], key) {
      fs.cpSync(source, path.join(store, key), { recursive: true });
    },
  };
  const args = {
    formula: 'shivammathur/php/php@8.4', cache, cacheRoot,
    query: () => plan(), buildEnvironment: () => ({arch: 'x86_64', compiler: state.compiler}),
    inputs: (item, environment) => ({
      formula: item.full_name, version: item.version, environment, recipe: state.recipe,
      dependencies: item.name === 'libxml2' ? [] : [{ name: 'libxml2', version: state.library, post_install: true }],
    }),
    log: () => {}, warn: message => warnings.push(message),
    run: (program, argv, options = {}) => {
      assert.equal(program, 'brew');
      if (argv[0] !== 'fetch' && (argv.includes('--build-bottle') || argv[1] === 'bottle')) {
        assert.equal(argv[0], 'php-darwin-source', 'Source builds must preserve the compiler dependency environment');
        assert.ok(options.env.PATH.startsWith(path.resolve(__dirname, '../../cache') + path.delimiter));
        argv = argv.slice(1);
      }
      if (argv[0] === 'install') assert.ok(argv.includes('--ignore-dependencies'),
        'Homebrew must not repeat dependency resolution after the cache installed its complete plan');
      if (argv[0] === 'install' && argv.at(-1).endsWith('.bottle.tar.gz')) {
        assert.equal(options.env.HOMEBREW_DEVELOPER, '1');
      }
      events.push(argv);
      if (argv[0] === 'deps') return 'libxml2\n';
      if (argv[0] === 'bottle') {
        const item = plan().find(item => item.full_name === argv.at(-1));
        fs.writeFileSync(path.join(options.cwd, `${item.name}--${item.version}.arm64_sonoma.bottle.tar.gz`),
          `compiled ${item.full_name} ${item.version}`);
      }
      return '';
    },
  };
  return { args, events, state, store, cacheRoot, warnings,
    freshRunner() { fs.rmSync(cacheRoot, { recursive: true, force: true }); events.length = 0; } };
}

test('cache-only consumers restore exact bottles and reject misses before acquiring a build lock', async t => {
  const f = fixture(t);
  f.args.cache.withBuildLock = async () => assert.fail('A cache-only miss must not acquire build ownership');
  await assert.rejects(install({...f.args, cacheOnly: true}), /Required bottle is unavailable: libxml2/);
  assert.deepEqual(f.events, []);
  delete f.args.cache.withBuildLock;
  assert.deepEqual(await install({...f.args, cacheOnly: false}), {built: 2, restored: 0});
  f.freshRunner();
  assert.deepEqual(await install({...f.args, cacheOnly: true}), {built: 0, restored: 2});
  assert.ok(f.events.every(args => !args.includes('--build-bottle')));
});

test('source downloads use Homebrew retries before builds and do not repeat for cached bottles', async t => {
  const f = fixture(t);
  await install(f.args);
  for (const item of f.args.query()) {
    const fetch = f.events.findIndex(args => args[0] === 'fetch' && args.at(-1) === item.full_name);
    const build = f.events.findIndex(args => args[0] === 'install' && args.at(-1) === item.full_name);
    assert.deepEqual(f.events[fetch], ['fetch', '--formula', '--retry', '--build-bottle', item.full_name]);
    assert.ok(fetch < build);
  }
  f.freshRunner();
  await install(f.args);
  assert.ok(f.events.every(args => args[0] !== 'fetch' && !args.includes('--build-bottle')));
});

test('exhausted source fetching stops before compilation or moving existing configuration', async t => {
  const f = fixture(t);
  const prefix = path.dirname(f.cacheRoot), config = path.join(prefix, 'etc/openssl@4/openssl.cnf');
  fs.mkdirSync(path.dirname(config), {recursive: true});
  fs.writeFileSync(config, 'existing runner configuration');
  f.state.formula = f.args.formula = 'openssl@4';
  const query = f.args.query;
  f.args.query = () => query().slice(1);
  f.args.buildEnvironment = () => ({arch: 'x86_64', prefix});
  f.args.run = (program, args) => {
    assert.equal(program, 'brew');
    assert.deepEqual(args, ['fetch', '--formula', '--retry', '--build-bottle', 'openssl@4']);
    assert.equal(fs.readFileSync(config, 'utf8'), 'existing runner configuration');
    throw new Error('Homebrew fetch exhausted');
  };
  await assert.rejects(install(f.args), /Homebrew fetch exhausted/);
  assert.deepEqual(fs.readdirSync(f.store), []);
  assert.equal(fs.readFileSync(config, 'utf8'), 'existing runner configuration');
});

test('ARM64 refuses missing bottles even when a worker explicitly allows source builds', async t => {
  const f = fixture(t);
  f.args.buildEnvironment = () => ({arch: 'arm64', macos: '15', prefix: '/opt/homebrew'});
  f.args.cache.withBuildLock = async () => assert.fail('ARM must not claim source-build ownership');
  for (const forceSource of [false, true]) {
    await assert.rejects(install({...f.args, cacheOnly: false, forceSource}), /arm64 is bottle-only; source compilation is disabled/);
  }
  assert.deepEqual(f.events, []);
});

test('ARM64 consumes upstream bottles without a source fallback', async t => {
  const f = fixture(t), query = f.args.query;
  f.args.buildEnvironment = () => ({arch: 'arm64', macos: '15', prefix: '/opt/homebrew'});
  f.args.query = () => query().map(item => ({...item, bottled: true}));
  f.args.prefetch = async () => {};
  assert.deepEqual(await install(f.args), {built: 0, restored: 0});
  assert.equal(f.events.filter(args => args.includes('--force-bottle')).length, 2);
  assert.ok(!f.events.some(args => args.includes('--build-bottle')));
  f.args.run = () => {throw new Error('Upstream bottle unavailable');};
  await assert.rejects(install(f.args), /Upstream bottle unavailable/);
});

test('ARM64 builds only configured extension variants and never their missing dependencies', async t => {
  for (const [build, ts] of [['release', 'nts'], ['release', 'zts'], ['debug', 'nts'], ['debug', 'zts']]) {
    const f = fixture(t), query = f.args.query, run = f.args.run;
    f.state.formula = f.args.formula = 'shivammathur/extensions/imagick@8.5';
    f.args.context = {build, ts, php: {api: '20250925', version: '8.5.0'}};
    f.args.buildEnvironment = () => ({arch: 'arm64', macos: '15'});
    f.args.forceSource = true;
    f.args.run = (program, args, options) => {
      if (args[0] !== 'fetch' && args.includes('--build-bottle')) {
        assert.equal(args.at(-1), f.args.formula);
        assert.equal(options.env.HOMEBREW_PHP_DARWIN_EXTENSION_VARIANT, `${build}/${ts}`);
      }
      return run(program, args, options);
    };
    await assert.rejects(install(f.args), /Required bottle is unavailable: libxml2/);
    assert.deepEqual(f.events, []);
    f.args.query = () => query().map((item, index) => ({...item, installed: index === 0}));
    await assert.rejects(install({...f.args, cacheOnly: true}), /Required bottle is unavailable/);
    if (build === 'release' && ts === 'nts') {
      await assert.rejects(install(f.args), /source compilation is disabled/);
      assert.deepEqual(f.events, []);
    } else {
      assert.deepEqual(await install(f.args), {built: 1, restored: 0});
      f.freshRunner();
      assert.deepEqual(await install({...f.args, cacheOnly: true}), {built: 0, restored: 1});
      assert.ok(!f.events.some(args => args.includes('--build-bottle')));
    }
  }
});

test('the ARM64 extension exception cannot compile PHP, other taps or dependency preparation roots', async t => {
  for (const formula of ['shivammathur/php/php@8.5', 'other/extensions/imagick@8.5', 'openssl@4']) {
    const f = fixture(t), query = f.args.query;
    f.state.formula = f.args.formula = formula;
    f.args.context = {build: 'debug', ts: 'zts'};
    f.args.buildEnvironment = () => ({arch: 'arm64'});
    f.args.query = () => query().slice(1);
    await assert.rejects(install(f.args), /source compilation is disabled/);
    assert.deepEqual(f.events, []);
  }
  const f = fixture(t);
  f.args.formula = 'shivammathur/extensions/imagick@8.5';
  f.args.context = {build: 'debug', ts: 'zts'};
  f.args.dependencyRoots = [f.args.formula];
  f.args.buildEnvironment = () => ({arch: 'arm64'});
  await assert.rejects(install(f.args), /Required bottle is unavailable: libxml2/);
  assert.deepEqual(f.events, []);
});

test('ARM64 restores exact prebuilt dependency and variant bottles without compiling', async t => {
  const f = fixture(t);
  f.args.buildEnvironment = () => ({arch: 'arm64', macos: '15', prefix: '/opt/homebrew'});
  for (const item of f.args.query()) {
    const inputs = f.args.inputs(item, f.args.buildEnvironment()), key = keyFor(inputs);
    const directory = path.join(f.store, key), file = `${item.name}--${item.version}.arm64_sequoia.bottle.tar.gz`;
    const bytes = Buffer.from(`prebuilt ${item.full_name}`);
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, file), bytes);
    fs.writeFileSync(path.join(directory, 'metadata.json'), JSON.stringify({schema: 1, key, file, inputs,
      sha256: require('node:crypto').createHash('sha256').update(bytes).digest('hex')}));
  }
  assert.deepEqual(await install({...f.args, forceSource: true, cacheOnly: false}), {built: 0, restored: 2});
  assert.ok(!f.events.some(args => args.includes('--build-bottle')));
  f.freshRunner();
  f.state.library = '2.0';
  await assert.rejects(install(f.args), /arm64 is bottle-only/);
  assert.deepEqual(f.events, []);
});

test('Intel still builds missing bottles and reuses them on subsequent installs', async t => {
  const f = fixture(t);
  f.args.buildEnvironment = () => ({arch: 'x86_64', macos: '15', prefix: '/usr/local'});
  assert.deepEqual(await install(f.args), {built: 2, restored: 0});
  f.freshRunner();
  assert.deepEqual(await install(f.args), {built: 0, restored: 2});
});

test('source builds follow each platform setting and reject a missing policy', async t => {
  const platforms = require('../../../conf/platforms.json');
  for (const arch of ['arm64', 'x86_64']) {
    const original = platforms[arch].source_builds;
    try {
      const f = fixture(t);
      f.args.buildEnvironment = () => ({arch, macos: '15', prefix: platforms[arch].brew_prefix});
      platforms[arch].source_builds = false;
      await assert.rejects(install({...f.args, cacheOnly: false}), /source compilation is disabled by conf\/platforms.json/);
      assert.deepEqual(f.events, []);
      delete platforms[arch].source_builds;
      await assert.rejects(install(f.args), /Missing source-build policy/);
      platforms[arch].source_builds = true;
      assert.deepEqual(await install(f.args), {built: 2, restored: 0});
    } finally { platforms[arch].source_builds = original; }
  }
});

test('planned upstream bottle installs cannot silently fall back to source', async t => {
  const f = fixture(t);
  f.args.query = () => [{full_name: 'jq', version: '1.8.2', bottled: true, installed: false}];
  f.args.prefetch = async () => {};
  f.args.run = (_program, args) => {
    if (args[0] === 'fetch') { assert.ok(args.includes('--retry')); return; }
    assert.ok(args.includes('--force-bottle'));
    throw new Error('Bottle unavailable');
  };
  await assert.rejects(install({...f.args, cacheOnly: true}), /Bottle unavailable/);
});

test('an incomplete ICU keg restores its upstream bottle without compiling healthy dependencies', async t => {
  const f = fixture(t);
  f.args.query = () => [{full_name: 'icu4c@78', version: '78.3', installed: false, bottled: true,
    missing_build_files: ['lib/pkgconfig/icu-uc.pc']}];
  f.args.prefetch = async () => {};
  assert.deepEqual(await install(f.args), {built: 0, restored: 0});
  assert.deepEqual(f.events, [
    ['fetch', '--formula', '--retry', 'icu4c@78'],
    ['uninstall', '--formula', '--force', '--ignore-dependencies', 'icu4c@78'],
    ['install', '--formula', '--force-bottle', '--verbose', '--ignore-dependencies', 'icu4c@78'],
  ]);
  f.events.length = 0;
  f.args.query = () => [{full_name: 'icu4c@78', version: '78.3', installed: true, bottled: true, missing_build_files: []}];
  await install(f.args);
  assert.deepEqual(f.events, []);
});

test('reuse libxml2 across PHP builds and rebuild both when libxml2 changes', async t => {
  const f = fixture(t);
  assert.deepEqual(await install(f.args), { built: 2, restored: 0 });
  assert.equal(f.events.filter(args => args[0] === 'postinstall').length, 2);
  f.freshRunner();
  assert.deepEqual(await install(f.args), { built: 0, restored: 2 });
  assert.equal(f.events.filter(args => args[0] === 'install' && args.includes('--build-bottle')).length, 0);
  f.freshRunner();
  f.state.php = '8.4.2';
  assert.deepEqual(await install(f.args), { built: 1, restored: 1 });
  assert.deepEqual(f.events.filter(args => args[0] === 'install' && args.includes('--build-bottle')).map(args => args.at(-1)),
    ['shivammathur/php/php@8.4']);
  f.freshRunner();
  f.state.library = '2.0';
  assert.deepEqual(await install(f.args), { built: 2, restored: 0 });
  f.freshRunner();
  f.state.compiler = 'clang-2';
  f.state.recipe = 'changed build code';
  assert.deepEqual(await install(f.args), { built: 0, restored: 2 });
});

test('read-only consumers fail on misses and reuse prepared bottles without compiling or publishing', async t => {
  const f = fixture(t);
  const save = f.args.cache.saveCache;
  f.args.cache.readOnly = true;
  f.args.cache.withBuildLock = () => assert.fail('Read-only validation must not create release locks');
  f.args.cache.saveCache = () => assert.fail('Read-only validation must not publish source bottles');
  await assert.rejects(install(f.args), /Required bottle is unavailable/);
  assert.deepEqual(f.events, []);
  assert.equal(fs.readdirSync(f.store).length, 0);
  // Seed this isolated simulated cache through its producer path.
  f.args.cache.readOnly = false;
  f.args.cache.saveCache = save;
  delete f.args.cache.withBuildLock;
  await install(f.args);
  f.freshRunner();
  f.args.cache.readOnly = true;
  f.args.cache.saveCache = () => assert.fail('Read-only installation must not publish source bottles');
  assert.deepEqual(await install(f.args), {built: 0, restored: 2});
  assert.ok(f.events.every(args => !args.includes('--build-bottle')));
});

test('approved dependencies survive compiler and recipe fingerprint changes without rebuilding', async t => {
  const f = fixture(t);
  f.args.buildEnvironment = () => ({ arch: 'x86_64', macos: '15', prefix: '/usr/local', compiler: f.state.compiler });
  await install(f.args);
  const metadata = fs.readdirSync(f.store).map(key =>
    JSON.parse(fs.readFileSync(path.join(f.store, key, 'metadata.json')))).find(item => item.inputs.formula === 'libxml2');
  f.args.approvedDependencies = new ApprovedDependencies({ platforms: { x86_64: {
    macos: 15, prefix: '/usr/local', packages: {libxml2: {version: '1.0', source: {
      key: metadata.key, inputs: metadata.inputs, sha256: metadata.sha256,
    }}},
  }}}, {recordInstalled() {}});
  f.freshRunner();
  f.state.compiler = 'clang-2';
  f.state.recipe = 'different installed recipe provenance';
  assert.deepEqual(await install(f.args), {built: 0, restored: 2});
  assert.deepEqual(f.events.filter(args => args[0] === 'install' && args.includes('--build-bottle')), []);
  f.freshRunner();
  f.state.library = '1.0.1';
  await assert.rejects(install(f.args), /not in the approved snapshot/);
  assert.deepEqual(f.events, []);
});

test('an unavailable approved dependency never falls back to a source build', async t => {
  const f = fixture(t);
  f.args.buildEnvironment = () => ({arch: 'x86_64', macos: '15', prefix: '/usr/local'});
  await install(f.args);
  const metadata = fs.readdirSync(f.store).map(key =>
    JSON.parse(fs.readFileSync(path.join(f.store, key, 'metadata.json')))).find(item => item.inputs.formula === 'libxml2');
  f.args.approvedDependencies = new ApprovedDependencies({platforms: {x86_64: {
    macos: 15, prefix: '/usr/local', packages: {libxml2: {version: '1.0', source: {
      key: metadata.key, inputs: metadata.inputs, sha256: metadata.sha256,
    }}},
  }}});
  f.freshRunner();
  f.args.cache.restoreCache = async () => undefined;
  await assert.rejects(install(f.args), /compilation is restricted/);
  assert.deepEqual(f.events, []);
});

test('dependency preparation excludes PHP and extensions and preserves dependency linking', async t => {
  const f = fixture(t);
  f.args.dependencyRoots = [f.args.formula, 'shivammathur/extensions/xdebug@8.4'];
  f.args.query = (mode, roots, force) => {
    assert.equal(mode, 'seed');
    assert.equal(force, true);
    assert.deepEqual(roots, f.args.dependencyRoots);
    return [
      {full_name: 'libxml2', name: 'libxml2', version: '1.0'},
      {full_name: 'shivammathur/php/bison@2.7', name: 'bison@2.7', version: '2.7.1', bottled: true},
      {full_name: f.args.formula, version: '8.4.1'},
      {full_name: 'shivammathur/php/php', version: '8.5.0', requested: true},
      {full_name: 'shivammathur/extensions/xdebug@8.4', version: '3.5.0'},
    ];
  };
  assert.deepEqual(await install(f.args), {built: 1, restored: 0});
  const built = f.events.filter(args => args[0] === 'install' && args.includes('--build-bottle'));
  assert.equal(built.length, 1);
  assert.equal(built[0].at(-1), 'libxml2');
  assert.ok(built[0].includes('--as-dependency'));
  assert.ok(f.events.find(args => args[0] === 'install' && args.at(-1) === 'shivammathur/php/bison@2.7').includes('--as-dependency'));
});

test('dependencies stay dependency installs for source builds and restored bottles', async t => {
  const f = fixture(t);
  for (const expected of [{built: 2, restored: 0}, {built: 0, restored: 2}]) {
    assert.deepEqual(await install(f.args), expected);
    const installs = f.events.filter(args => args[0] === 'install');
    assert.equal(installs.length, 2);
    assert.ok(installs[0].includes('--as-dependency'));
    assert.ok(!installs[1].includes('--as-dependency'));
    f.freshRunner();
  }
});

test('Python dependencies preserve framework-owned global commands while other tools link normally', async () => {
  const commands = [];
  await install({formula: 'example', cache: {}, cacheOnly: true,
    query: () => [
      {full_name: 'python@3.14', version: '3.14.8', bottled: true},
      {full_name: 'pkgconf', version: '3.0.11', bottled: true},
      {full_name: 'example', version: '1', installed: true},
    ],
    buildEnvironment: () => ({arch: 'x86_64'}), log: () => {},
    run: (_program, args) => {commands.push(args); return '';},
    prefetch: async () => {},
  });
  const installs = commands.filter(args => args[0] === 'install');
  assert.ok(installs.find(args => args.at(-1) === 'python@3.14').includes('--skip-link'));
  assert.ok(!installs.find(args => args.at(-1) === 'pkgconf').includes('--skip-link'));
});

test('exhausted cache reads fail before compilation in consumers and producers, including after ownership', async t => {
  for (const cacheOnly of [false, true]) for (const afterOwnership of [false, true]) {
    const f = fixture(t);
    let owned = false;
    f.args.cache.restoreCache = async () => {
      if (!afterOwnership || owned) throw new Error('cache download retries exhausted');
    };
    f.args.cache.withBuildLock = async (key, build) => {owned = true; return build(0);};
    await assert.rejects(install({...f.args, cacheOnly}),
      cacheOnly && afterOwnership ? /Required bottle is unavailable/ : /cache download retries exhausted/);
    assert.deepEqual(f.events, []);
    assert.equal(owned, afterOwnership && !cacheOnly);
  }
});

test('exhausted bottle publication fails the producer before building its consumer', async t => {
  const f = fixture(t);
  f.args.cache.saveCache = async () => {throw new Error('upload retries exhausted');};
  await assert.rejects(install(f.args), /Could not publish source bottle for libxml2: upload retries exhausted/);
  assert.deepEqual(f.events.filter(args => args[0] === 'install' && args.includes('--build-bottle')).map(args => args.at(-1)), ['libxml2']);
});

test('post-install failure preserves compiled bottles for a fresh runner', async t => {
  const f = fixture(t);
  const run = f.args.run;
  f.args.run = (program, args, options) => {
    if (args[0] === 'postinstall' && args.at(-1) === f.state.formula) {
      throw new Error('Permission denied creating libexec');
    }
    return run(program, args, options);
  };
  await assert.rejects(install(f.args), /Permission denied creating libexec/);
  f.args.run = run;
  f.freshRunner();
  assert.deepEqual(await install(f.args), {built: 0, restored: 2});
  assert.equal(f.events.filter(args => args.includes('--build-bottle')).length, 0);
});

test('a library uploaded while waiting is restored instead of being compiled twice', async t => {
  const f = fixture(t);
  await install(f.args);
  f.freshRunner();
  const restore = f.args.cache.restoreCache;
  let owned = false;
  f.args.cache.restoreCache = async (...args) => owned ? restore(...args) : undefined;
  f.args.cache.withBuildLock = async (key, build) => {
    owned = true;
    try { return await build(500); } finally { owned = false; }
  };
  assert.deepEqual(await install(f.args), { built: 0, restored: 2 });
  assert.equal(f.events.filter(args => args[0] === 'install' && args.includes('--build-bottle')).length, 0);
});

test('corrupt cached bottles are rejected before installation', async t => {
  const f = fixture(t);
  await install(f.args);
  for (const key of fs.readdirSync(f.store)) {
    const metadata = JSON.parse(fs.readFileSync(path.join(f.store, key, 'metadata.json')));
    fs.appendFileSync(path.join(f.store, key, metadata.file), 'corrupt');
  }
  f.freshRunner();
  await assert.rejects(install(f.args), /checksum mismatch/);
  assert.deepEqual(f.events, []);
});

test('a failed bottle installation stops without attempting a source rebuild', async t => {
  const f = fixture(t);
  await install(f.args);
  f.freshRunner();
  const run = f.args.run;
  f.args.run = (program, args, options) => {
    if (args[0] === 'install' && args.at(-1).endsWith('.tar.gz')) throw new Error('pour failed');
    return run(program, args, options);
  };
  await assert.rejects(install(f.args), /pour failed/);
  assert.equal(f.events.filter(args => args[0] === 'install' && args.includes('--build-bottle')).length, 0);
});

test('existing dependencies and upstream bottles do not get rebuilt', async t => {
  const f = fixture(t);
  f.args.query = () => [
    { full_name: 'libxml2', installed: true },
    { full_name: 'shivammathur/php/php@8.4', bottled: true },
  ];
  assert.deepEqual(await install(f.args), { built: 0, restored: 0 });
  assert.deepEqual(f.events.at(-1), ['install', '--formula', '--force-bottle', '--verbose', '--ignore-dependencies', 'shivammathur/php/php@8.4']);
});

test('an installed current keg is selected without rebuilding when opt points to an older version', async t => {
  const f = fixture(t);
  f.args.query = () => [{ full_name: f.args.formula, installed: true, select_current: true }];
  assert.deepEqual(await install(f.args), { built: 0, restored: 0 });
  assert.deepEqual(f.events, [['php-darwin-source', 'select', f.args.formula]]);
});

test('missing upstream bottles are prefetched together and install still retries after fetch failure', async t => {
  const f = fixture(t);
  f.args.query = () => [
    { full_name: 'aspell', version: '0.60.8.2', bottled: true },
    { full_name: 'gcc', version: '16.2.0', bottled: true },
    { full_name: 'shivammathur/php/php@8.4', version: '8.4.1', bottled: false },
  ];
  const run = f.args.run;
  f.args.run = (program, argv, options) => {
    if (argv[0] === 'fetch' && !argv.includes('--build-bottle')) throw new Error('temporary download failure');
    return run(program, argv, options);
  };
  assert.deepEqual(await install(f.args), { built: 1, restored: 0 });
  assert.deepEqual(f.warnings, ['Upstream bottle prefetch incomplete: temporary download failure']);
  assert.deepEqual(f.events.filter(args => args[0] === 'install' && !args.includes('--build-bottle')),
    [['install', '--formula', '--force-bottle', '--verbose', '--ignore-dependencies', '--as-dependency', 'aspell'],
      ['install', '--formula', '--force-bottle', '--verbose', '--ignore-dependencies', '--as-dependency', 'gcc']]);
  f.args.run = run;
  f.freshRunner();
  assert.deepEqual(await install(f.args), { built: 0, restored: 1 });
  assert.deepEqual(f.events[0], ['fetch', '--formula', '--retry', 'aspell', 'gcc']);
});

test('keys use software versions, target platforms and variants; code and toolchain changes retain hits', () => {
  for (const formula of ['libxml2', 'shivammathur/php/php@8.5']) {
    const baseline = {formula, version: '1.0', recipe: 'abc',
      environment: {arch: 'arm64', macos: '14', prefix: '/opt/homebrew', compiler: 'clang-1'},
      dependencies: [{name: 'openssl', version: '3.6', recipe: 'old'}]};
    assert.equal(keyFor(baseline), keyFor({...baseline, recipe: 'new',
      environment: {...baseline.environment, compiler: 'clang-2'},
      dependencies: [{name: 'openssl', version: '3.6', recipe: 'patched'}]}));
    for (const changed of [{version: '1.0.1'}, {formula: 'other'},
      {environment: {...baseline.environment, arch: 'x86_64'}},
      {dependencies: [{name: 'openssl', version: '3.7'}]}, {source_commit: 'a'.repeat(40)}]) {
      assert.notEqual(keyFor(baseline), keyFor({...baseline, ...changed}));
    }
  }
});

test('direct OpenSSL selection invalidates only its consumer and survives source installation', async t => {
  const old = {formula: 'openldap', version: '2.7.1_1', pkg_config_path: '/opt/homebrew/opt/openssl@4/lib/pkgconfig'};
  assert.notEqual(keyFor(old), keyFor({...old, openssl_build_environment: 1}));
  const f = fixture(t);
  await install(f.args);
  f.freshRunner();
  const inputs = f.args.inputs;
  let major = 4;
  f.args.inputs = (item, platform) => ({...inputs(item, platform),
    ...(item.name.startsWith('php@') ? {pkg_config_path: `/opt/homebrew/opt/openssl@${major}/lib/pkgconfig`} : {}),
  });
  const run = f.args.run;
  const commands = [];
  f.args.run = (program, argv, options) => {
    if (argv[0] !== 'fetch' && argv.includes('--build-bottle')) commands.push(options.env.HOMEBREW_PHP_DARWIN_PKG_CONFIG_PATH);
    return run(program, argv, options);
  };
  for (const expected of [4, 3]) {
    major = expected;
    assert.deepEqual(await install(f.args), {built: 1, restored: 1});
    assert.equal(commands.at(-1), `/opt/homebrew/opt/openssl@${major}/lib/pkgconfig`);
    f.freshRunner();
    assert.deepEqual(await install(f.args), {built: 0, restored: 2});
    f.freshRunner();
  }
  assert.equal(commands.length, 2);
});

test('cache metadata cannot redirect installation outside its directory', t => {
  const f = fixture(t);
  fs.mkdirSync(f.cacheRoot);
  fs.writeFileSync(path.join(f.cacheRoot, 'metadata.json'), JSON.stringify({
    schema: 1, key: 'key', file: '../foreign.bottle.tar.gz', sha256: 'a'.repeat(64),
  }));
  assert.throws(() => readBottle(f.cacheRoot, 'key'), /identity/);
});

test('configure answers invalidate only the affected bottle and reach the source build', async t => {
  const f = fixture(t);
  await install(f.args);
  f.freshRunner();
  const inputs = f.args.inputs;
  f.args.inputs = (item, platform) => ({...inputs(item, platform),
    ...(item.name.startsWith('php@') ? {configure_cache: {ac_cv_header_pcre_h: 'no'}} : {}),
  });
  const run = f.args.run;
  const answers = [];
  f.args.run = (program, argv, options) => {
    if (argv[0] !== 'fetch' && argv.includes('--build-bottle')) answers.push(JSON.parse(options.env.HOMEBREW_PHP_DARWIN_CONFIGURE_CACHE));
    return run(program, argv, options);
  };
  assert.deepEqual(await install(f.args), {built: 1, restored: 1});
  assert.deepEqual(answers, [{ac_cv_header_pcre_h: 'no'}]);
  f.freshRunner();
  assert.deepEqual(await install(f.args), {built: 0, restored: 2});
});

test('explicit exact PHP builds bypass upstream bottles and reuse their dependency-keyed build', async t => {
  const f = fixture(t), query = f.args.query;
  f.args.query = (_mode, _requested, force) => {
    assert.equal(force, true);
    return query().map(item => ({...item, bottled: true}));
  };
  f.args.forceSource = true;
  f.args.approvedDependencies = {
    versions: () => ({libxml2: f.state.library}),
    has: item => item.name === 'libxml2',
    validatePlan() {},
    async prefetch() {return {};},
    restore(items) {assert.deepEqual(items.map(item => item.name), ['libxml2']); return 1;},
  };
  f.args.prefetch = async bottles => assert.deepEqual(bottles, []);
  assert.deepEqual(await install(f.args), {built: 1, restored: 1});
  assert.ok(f.events.some(args => args.includes('--build-bottle')));
  assert.ok(!f.events.some(args => args.includes('--force-bottle')));
  f.freshRunner();
  assert.deepEqual(await install(f.args), {built: 0, restored: 2});
  assert.ok(!f.events.some(args => args.includes('--build-bottle') || args.includes('--force-bottle')));
  f.freshRunner();
  f.state.library = '2.0';
  assert.deepEqual(await install(f.args), {built: 1, restored: 1});
});

test('extension variants bypass upstream bottles, preserve skip-link, and isolate shared source', async t => {
  const f = fixture(t);
  const query = f.args.query;
  f.args.query = () => query().map(item => ({ ...item, bottled: true }));
  f.args.forceSource = true;
  f.args.skipLink = true;
  f.args.context = { build: 'debug', ts: 'zts', abstract: 'original', php: { api: '20240924' } };
  assert.deepEqual(await install(f.args), { built: 1, restored: 0 });
  assert.deepEqual(f.events.find(args => args[0] === 'install' && args.includes('--build-bottle')).slice(0, 6),
    ['install', '--formula', '--build-bottle', '--verbose', '--ignore-dependencies', '--skip-link']);
  assert.ok(!f.events.find(args => args.at(-1) === 'libxml2').includes('--skip-link'));
  f.freshRunner();
  assert.deepEqual(await install(f.args), { built: 0, restored: 1 });
  assert.ok(f.events.find(args => args.at(-1).endsWith('.tar.gz')).includes('--skip-link'));
  for (const context of [
    { ...f.args.context, build: 'release' },
    { ...f.args.context, ts: 'nts' },
    { ...f.args.context, php: { api: '20250925' } },
  ]) {
    f.freshRunner();
    assert.deepEqual(await install({ ...f.args, context }), { built: 1, restored: 0 });
  }
});

test('backported and upstream PHP pins invalidate source bottles at the same version', t => {
  const f = fixture(t);
  const recipe = path.join(f.cacheRoot, 'php.rb');
  fs.mkdirSync(f.cacheRoot);
  const inputs = {formula: 'shivammathur/php/php@5.6', version: '5.6.40'};
  const keys = [];
  for (const [repo, sha, query] of [['shivammathur/php-src-backports', 'a', ''],
    ['shivammathur/php-src-backports', 'b', ''], ['php/php-src', 'c', '?commit=' + 'c'.repeat(40)]]) {
    fs.writeFileSync(recipe, `  url "https://github.com/${repo}/archive/${sha.repeat(40)}.tar.gz${query}"\n`);
    assert.equal(pinnedPhpCommit(recipe), sha.repeat(40));
    keys.push(keyFor({...inputs, source_commit: pinnedPhpCommit(recipe)}));
  }
  fs.writeFileSync(recipe, '  url "https://www.php.net/distributions/php-8.5.13.tar.xz"\n');
  assert.equal(pinnedPhpCommit(recipe), undefined);
  assert.equal(new Set([...keys, keyFor(inputs)]).size, 4);
});

test('extension keys retain hits after patching build code and use php-config for ABI identity', t => {
  const f = fixture(t);
  const abstract = path.join(f.cacheRoot, 'abstract.rb');
  fs.mkdirSync(f.cacheRoot);
  fs.writeFileSync(abstract, 'original recipe');
  const keg = path.join(f.cacheRoot, 'Cellar/php@5.6/5.6.40');
  const phpPrefix = path.join(f.cacheRoot, 'php-alias');
  const recipe = path.join(keg, '.brew/php@5.6.rb');
  fs.mkdirSync(path.dirname(recipe), {recursive: true});
  fs.symlinkSync(keg, phpPrefix);
  fs.writeFileSync(recipe, `  url "https://github.com/shivammathur/php-src-backports/archive/${'a'.repeat(40)}.tar.gz"\n`);
  for (const [file, name] of [['main/php.h', 'PHP_API_VERSION'],
    ['Zend/zend_modules.h', 'ZEND_MODULE_API_NO'], ['Zend/zend_extensions.h', 'ZEND_EXTENSION_API_NO']]) {
    fs.mkdirSync(path.dirname(path.join(f.cacheRoot, file)), { recursive: true });
    fs.writeFileSync(path.join(f.cacheRoot, file), `#define ${name} 20240924\n`);
  }
  const calls = [];
  const run = (program, args) => { calls.push([program, args]); return args[0] === '--include-dir' ? f.cacheRoot : args.join(' '); };
  const first = extensionInputs(abstract, phpPrefix, 'release', 'nts', run);
  assert.equal(calls.length, 4);
  assert.ok(calls.every(([program]) => program === path.join(phpPrefix, 'bin/php-config')));
  assert.ok(calls.some(([, args]) => args[0] === '--version'));
  assert.equal(first.php.source_commit, 'a'.repeat(40));
  assert.equal(first.php.api.ZEND_MODULE_API_NO, '20240924');
  fs.writeFileSync(abstract, 'patched recipe');
  assert.deepEqual(first.php, extensionInputs(abstract, phpPrefix, 'release', 'nts', run).php);
  const inputs = {formula: 'extension', version: '1', context: first};
  assert.equal(keyFor(inputs), keyFor({...inputs, context: extensionInputs(abstract, phpPrefix, 'release', 'nts', run)}));
});

test('Cloudflare prefetch completes before upstream fetch and leaves normal installation intact', async t => {
  const f = fixture(t);
  const bottles = [{ full_name: 'libxml2', name: 'libxml2', installed: false, bottled: true,
    bottle: { formula: 'libxml2', sha256: 'fixture-digest' } },
  { full_name: f.args.formula, name: 'php@8.4', installed: true }];
  f.args.query = () => bottles;
  f.args.prefetch = async records => {
    assert.deepEqual(records, [bottles[0].bottle]);
    assert.equal(f.events.length, 0);
    f.events.push(['cloudflare']);
  };
  await install(f.args);
  assert.deepEqual(f.events, [['cloudflare'], ['fetch', '--formula', '--retry', 'libxml2'],
    ['install', '--formula', '--force-bottle', '--verbose', '--ignore-dependencies', '--as-dependency', 'libxml2']]);
});


test('Python source bottles exclude undeclared gettext and use a distinct cache identity', () => {
  const {configureCache, keyFor} = require('../../cache/source-bottle-cache.cjs');
  const info = {full_name: 'python@3.14', dependencies: []};
  const cache = configureCache(info);
  assert.deepEqual(cache, {ac_cv_header_libintl_h: 'no', ac_cv_lib_intl_textdomain: 'no'});
  const inputs = {formula: info.full_name, version: '3.14.8_1', dependencies: []};
  assert.notEqual(keyFor(inputs), keyFor({...inputs, configure_cache: cache}));
  assert.equal(configureCache({...info, dependencies: [{name: 'gettext'}]}), undefined);
  assert.equal(configureCache({full_name: 'httpd', dependencies: []}), undefined);
});
