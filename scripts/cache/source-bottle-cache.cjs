const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { recordMetric } = require('../lib/build-metrics.cjs');
const { prefetch: prefetchBottles } = require('./upstream-bottle-cache.cjs');
const { configurationFiles, withFreshConfiguration } = require('./source-bottle-config.cjs');

function command(program, args, { inherit = false, cwd, env } = {}) {
  if (program === 'brew' && process.env.HOMEBREW_PHP_DARWIN_RECIPES &&
      ['deps', 'info', 'fetch', 'install', 'postinstall'].includes(args[0])) {
    return brewSource('command', args, {inherit, cwd, env});
  }
  const result = spawnSync(program, args, {
    cwd, env: { ...process.env, ...env }, encoding: 'utf8',
    stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'inherit'], maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${program} ${args.join(' ')} failed (${result.status})`);
  return result.stdout || '';
}

function digest(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function brewSource(mode, args, { run = command, ...options } = {}) {
  return run('brew', ['php-darwin-source', mode, ...args], {
    ...options, env: { ...options.env, PATH: `${__dirname}${path.delimiter}${process.env.PATH}` },
  });
}

function legacyKeyFor(inputs) {
  return `php-darwin-source-v1-${digest(JSON.stringify(inputs))}`;
}

function softwareInputs(inputs) {
  const environment = inputs.environment || {};
  const php = inputs.context?.php;
  // Recipes, build scripts and runner toolchain updates are provenance only.
  // Keep installed dependency versions and the target ABI/platform distinct.
  return {
    formula: inputs.formula, version: inputs.version, source_commit: inputs.source_commit,
    ...(inputs.pkg_config_path ? {pkg_config_path: inputs.pkg_config_path} : {}),
    ...(inputs.openssl_build_environment ? {openssl_build_environment: inputs.openssl_build_environment} : {}),
    ...(inputs.configure_cache ? {configure_cache: inputs.configure_cache} : {}),
    ...(inputs.configuration_files?.length ? {configuration_files: inputs.configuration_files} : {}),
    environment: {arch: environment.arch, macos: environment.macos, prefix: environment.prefix},
    dependencies: (inputs.dependencies || []).map(dependency => ({
      name: dependency.name, version: dependency.version,
    })).sort((a, b) => a.name.localeCompare(b.name)),
    ...(inputs.context ? {context: {build: inputs.context.build, ts: inputs.context.ts,
      php: php && {version: php.version, api: php.api, source_commit: php.source_commit}}} : {}),
  };
}

function keyFor(inputs) { return legacyKeyFor(softwareInputs(inputs)); }
function validKey(inputs, key) { return keyFor(inputs) === key || legacyKeyFor(inputs) === key; }

function inspect(mode, formulae, forceSource = false, approved = {}) {
  return JSON.parse(brewSource('info', [mode, JSON.stringify(formulae), String(forceSource), JSON.stringify(approved)]));
}

function recipeHash(recipe) {
  return digest(command('bash', [path.join(__dirname, '../build/formula-build-inputs.sh'), recipe, 'source']));
}

function configureCache(info) {
  const values = {};
  for (const rule of require('../../conf/formula-policy.json').configure_cache) {
    if (new RegExp(rule.formula).test(info.full_name) &&
        !info.dependencies.some(dependency => dependency.name === rule.unless_dependency)) Object.assign(values, rule.values);
  }
  return Object.keys(values).length ? values : undefined;
}

function pinnedPhpCommit(recipe) {
  const url = fs.readFileSync(recipe, 'utf8').match(/^  url "([^"]+)"/m)?.[1];
  return url?.match(/^https:\/\/github\.com\/(?:php\/php-src|shivammathur\/php-src-backports)\/archive\/([a-f0-9]{40})\.tar\.gz(?:\?commit=\1)?$/)?.[1];
}

function buildInputs(formula, environment) {
  const [info] = inspect('inputs', [formula.full_name]);
  const sourceCommit = pinnedPhpCommit(info.recipe);
  return {
    ...(sourceCommit ? {source_commit: sourceCommit} : {}),
    environment, formula: info.full_name, version: info.version, recipe: recipeHash(info.recipe),
    ...(info.pkg_config_path ? {pkg_config_path: info.pkg_config_path, openssl_build_environment: 1} : {}),
    // Net-SNMP otherwise autodetects PCRE from the legacy PHP build dependencies.
    // Its formula does not declare PCRE, so consumers would omit that library.
    ...(configureCache(info) ? {configure_cache: configureCache(info)} : {}),
    // The bottle must contain these defaults even when a warm runner already
    // has customized etc files. Keep older incomplete bottles under old keys.
    ...(configurationFiles(info.full_name).length ? {configuration_files: configurationFiles(info.full_name)} : {}),
    dependencies: info.dependencies.map(dep => ({ ...dep, recipe: recipeHash(dep.recipe) })),
  };
}

function environment() {
  const buildEnv = {};
  for (const name of ['CC', 'CXX', 'CFLAGS', 'CXXFLAGS', 'CPPFLAGS', 'LDFLAGS',
    'MACOSX_DEPLOYMENT_TARGET', 'SDKROOT', 'HOMEBREW_CC', 'HOMEBREW_CXX', 'HOMEBREW_ARCH']) {
    buildEnv[name] = process.env[name] || '';
  }
  return {
    arch: command('uname', ['-m']).trim(),
    macos: command('sw_vers', ['-productVersion']).trim().split('.')[0],
    prefix: command('brew', ['--prefix']).trim(),
    homebrew: command('brew', ['--version']).trim().split('\n')[0].split('.')[0],
    compiler: command('xcrun', ['clang', '--version']).trim(),
    sdk: command('xcrun', ['--sdk', 'macosx', '--show-sdk-version']).trim(),
    buildEnv,
  };
}

function bottleJsonPath(bottle) {
  // Homebrew omits the optional bottle rebuild number from the JSON filename.
  return bottle.replace(/\.(?:\d+\.)?tar\.gz$/, '.json');
}

function restoreBottleJson(bottle, metadata) {
  const filename = bottleJsonPath(bottle);
  const json = metadata.bottle_json;
  if (json !== undefined) {
    const formulae = json && typeof json === 'object' && !Array.isArray(json) ? Object.keys(json) : [];
    const formula = formulae.length === 1 && json[formulae[0]];
    const tags = Object.entries(formula?.bottle?.tags || {});
    const [tag, details] = tags.length === 1 ? tags[0] : [];
    if (formulae[0] !== metadata.inputs?.formula || formula?.formula?.pkg_version !== metadata.inputs?.version ||
        !tag || tag !== metadata.file.match(/\.([^.]+)\.bottle(?:\.\d+)?\.tar\.gz$/)?.[1] ||
        details?.local_filename !== metadata.file || details?.sha256 !== metadata.sha256 ||
        !details?.tab || typeof details.tab !== 'object' || Array.isArray(details.tab)) {
      throw new Error('Invalid source bottle JSON');
    }
  }
  // The release bundle still contains just metadata.json and the bottle. Recreate
  // Homebrew's companion file before any local-bottle installer reads the tab.
  // Legacy caches keep their embedded INSTALL_RECEIPT.json and need no sidecar.
  fs.rmSync(filename, { force: true });
  if (json !== undefined) fs.writeFileSync(filename, JSON.stringify(json), { flag: 'wx' });
}

function readBottle(directory, key) {
  const metadataPath = path.join(directory, 'metadata.json');
  if (!fs.existsSync(metadataPath)) return null;
  if (!fs.lstatSync(metadataPath).isFile()) throw new Error('Invalid bottle cache metadata');
  const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
  if (metadata.key !== key || metadata.schema !== 1 ||
    typeof metadata.file !== 'string' || path.basename(metadata.file) !== metadata.file ||
    !/^[A-Za-z0-9@+_.-]+\.bottle(?:\.\d+)?\.tar\.gz$/.test(metadata.file) ||
    !/^[0-9a-f]{64}$/.test(metadata.sha256)) throw new Error('Invalid bottle cache identity');
  const bottle = path.join(directory, metadata.file);
  if (!fs.lstatSync(bottle).isFile() || digest(fs.readFileSync(bottle)) !== metadata.sha256) {
    throw new Error('Cached source bottle checksum mismatch');
  }
  restoreBottleJson(bottle, metadata);
  return bottle;
}

async function install({ formula, cache, cacheRoot = '.source-bottle-cache',
  forceSource = false, skipLink = false, context, dependencyRoots, approvedDependencies, preparedTargets = [], beforeTarget,
  cacheOnly = process.env.PHP_DARWIN_CACHE_ONLY === 'true',
  run = command, query = inspect, inputs = buildInputs, buildEnvironment = environment,
  log = console.log, warn = console.warn, prefetch = prefetchBottles }) {
  if (!/^(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/)?[A-Za-z0-9@+_.-]+$/.test(formula)) {
    throw new Error(`Invalid source cache formula: ${formula}`);
  }
  // Match the environment used by build.sh, including its preservation of
  // pinned, preinstalled dependencies. Do not cache or restore the whole Cellar.
  delete process.env.HOMEBREW_NO_INSTALL_FROM_API;
  for (const option of ['NO_AUTO_UPDATE', 'NO_AUTOREMOVE', 'NO_ENV_HINTS',
    'NO_INSTALL_CLEANUP', 'NO_INSTALLED_DEPENDENTS_CHECK', 'VERBOSE']) {
    process.env[`HOMEBREW_${option}`] = '1';
  }
  process.env.HOMEBREW_VERBOSE_USING_DOTS = '0';
  const requested = dependencyRoots || [formula];
  if (!Array.isArray(requested) || !requested.length || requested.some(name =>
    !/^(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/)?[A-Za-z0-9@+_.-]+$/.test(name))) {
    throw new Error('Invalid dependency preparation roots');
  }
  const platform = buildEnvironment();
  const policy = require('../../conf/platforms.json')[platform.arch];
  const sourceBuilds = policy?.source_builds;
  if (typeof sourceBuilds !== 'boolean') throw new Error(`Missing source-build policy for ${platform.arch}`);
  const extensionVariant = `${context?.build}/${context?.ts}`;
  const extensionTap = require('../../conf/package.json').extension_tap;
  // Only the requested ABI-specific extension may use the exception. Its
  // dependencies, PHP itself and cache-only consumers must still use bottles.
  const extensionSource = !dependencyRoots && formula.startsWith(`${extensionTap}/`) &&
    policy.extension_source_builds?.includes(extensionVariant);
  const approved = approvedDependencies?.versions(platform, {includePlatforms: true}) || {};
  const resolved = query(dependencyRoots ? 'seed' : 'plan', requested,
    dependencyRoots ? requested.some(name => name.includes('/')) : forceSource, approved);
  if (!Array.isArray(preparedTargets) || preparedTargets.some(name =>
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9@+_.-]+$/.test(name))) {
    throw new Error('Invalid prepared package targets');
  }
  // A pack can depend on a member already restored/built in this invocation
  // with the same PHP ABI. It is a package target, not an external dependency.
  // Never let this exemption compile a missing member as an unkeyed dependency.
  for (const item of resolved) {
    if (preparedTargets.includes(item.full_name) && !item.installed) {
      throw new Error(`Previously prepared target is no longer installed: ${item.full_name}`);
    }
  }
  // Dependency preparation never builds PHP or an extension. Packaging tools
  // remain in this union even when requested as roots. Tap-owned build tools
  // are dependencies too; exclude only the actual PHP/extension roots.
  // Homebrew can canonicalize php@CURRENT to php, so use resolved root names.
  const packageRoots = new Set([...requested, ...preparedTargets, ...resolved.filter(item => item.requested).map(item => item.full_name)]
    .filter(name => name.includes('/') && !approved[name]));
  const plan = dependencyRoots ? resolved.filter(item => !packageRoots.has(item.full_name)) : resolved;
  const requestedTarget = dependencyRoots ? undefined : plan.at(-1);
  if (approvedDependencies) approvedDependencies.validatePlan(plan, platform, { targets: [...packageRoots] });
  log(`Dependency plan for ${dependencyRoots ? 'all configured roots' : formula} (${platform.arch || "unknown arch"}, macOS ${platform.macos || "unknown"}):`);
  for (const item of plan) {
    log(`  ${item.full_name} ${item.version}: ${item.installed ? "current keg" :
      approvedDependencies?.has(item) ? "approved dependency bottle" :
      item.bottled && !(item === plan.at(-1) && forceSource) ? "upstream bottle" : "exact source cache or cold source build"}`);
  }
  const result = { built: 0, restored: 0 };
  const bottles = approvedDependencies && await approvedDependencies.prefetch(plan, { cache, cacheRoot });
  // Homebrew installs the plan one formula at a time. Fetch all missing
  // upstream bottles in one command so its download queue can run concurrently.
  const bottled = plan.filter(item => !item.installed && item.bottled &&
    !(item === requestedTarget && forceSource) && !approvedDependencies?.has(item)).map(item => item.full_name);
  await prefetch(plan.filter(item => bottled.includes(item.full_name) && item.bottle).map(item => item.bottle), { log, warn });
  if (bottled.length) {
    const started = Date.now();
    log(`Prefetching ${bottled.length} upstream bottles`);
    try {
      // Match test-bot: Homebrew retries downloads and clears cached files
      // whose checksums fail, including when only one bottle is missing.
      run('brew', ['fetch', '--formula', '--retry', ...bottled], { inherit: true });
      recordMetric({ kind: 'prefetch', formula, result: 'complete', count: bottled.length,
        elapsedMs: Date.now() - started });
    } catch (error) {
      // A failed prefetch may still have cached most bottles. Let the normal
      // install path retry the missing one while retaining those downloads.
      warn(`Upstream bottle prefetch incomplete: ${error.message}`);
      recordMetric({ kind: 'prefetch', formula, result: 'incomplete', count: bottled.length,
        elapsedMs: Date.now() - started });
    }
  }
  let batch = [], batchFlags;
  const flush = () => {
    if (!batch.length) return;
    const started = Date.now();
    const restored = approvedDependencies.restore(batch, { bottles, run, flags: batchFlags });
    result.restored += restored;
    recordMetric({ kind: 'dependency-install', result: 'approved', count: batch.length, restored,
      formulae: batch.map(item => item.full_name), elapsedMs: Date.now() - started });
    batch = [];
  };
  for (const item of plan) {
    if (!approvedDependencies?.has(item)) flush();
    const started = Date.now();
    const metric = values => recordMetric({ kind: 'source', formula: item.full_name,
      elapsedMs: Date.now() - started, ...values });
    const target = item === requestedTarget;
    // Approved restoration may replace stale same-version bottles and remove
    // obsolete kegs. Capture the PHP preservation baseline after that work,
    // while still detecting any dependency changes caused by PHP installation.
    if (target && beforeTarget) await beforeTarget();
    // The complete dependency plan is installed in topological order here.
    // Do not let each subsequent brew install expand it again: --build-bottle
    // would otherwise demand upgrades to the installed PHP build tool's own
    // runtime libraries, which are unrelated to building an extension.
    // Direct requests may auto-link versioned keg-only formulae in Homebrew.
    // Preserve dependency semantics so legacy Autoconf cannot claim the global
    // commands before an extension installs modern Autoconf.
    const flags = ['--verbose', '--ignore-dependencies', ...(!target ? ['--as-dependency'] : []),
      // Framework Python owns pip3/idle3 on some Intel runners. Build tools
      // resolve Python through its opt keg; do not replace those global links.
      ...((target && skipLink) || (!target && /^python(?:@|$)/.test(item.full_name)) ? ['--skip-link'] : [])];
    if (item.installed) {
      // A restored PHP cache can select an older keg while the current version
      // remains installed. Point opt at the planned keg without deleting either.
      if (item.select_current) brewSource('select', [item.full_name], { run, inherit: true });
      metric({ result: 'preinstalled' });
      continue;
    }
    if (approvedDependencies?.has(item)) {
      if (batch.length && JSON.stringify(flags) !== JSON.stringify(batchFlags)) flush();
      batchFlags = flags;
      batch.push(item);
      continue;
    }
    if (item.bottled && !(target && forceSource)) {
      const incomplete = item.missing_build_files?.length > 0;
      if (incomplete) {
        log(`Restoring incomplete ${item.full_name} bottle; missing: ${item.missing_build_files.join(', ')}`);
        // Reinstall can resolve and build dependencies again. The complete
        // dependency plan is already installed, so replace only this keg.
        run('brew', ['uninstall', '--formula', '--force', '--ignore-dependencies', item.full_name], {inherit: true});
      }
      run('brew', ['install', '--formula', '--force-bottle', ...flags, item.full_name], { inherit: true });
      metric({ result: 'upstream-bottle' });
      continue;
    }
    if (item.missing_build_files?.length) {
      throw new Error(`Incomplete installed ${item.full_name}; missing ${item.missing_build_files.join(', ')} and no usable upstream bottle`);
    }
    log(`Resolving source bottle inputs: ${item.full_name} ${item.version}`);
    const build = inputs(item, platform);
    if (target && context) build.context = context;
    const key = keyFor(build);
    const directory = path.join(cacheRoot, key);
    fs.mkdirSync(directory, { recursive: true });
    let bottle;
    let missReason = 'not-cached';
    try {
      bottle = readBottle(directory, key);
    } catch (error) {
      warn(`Local bottle rejected for ${item.full_name}; restoring the published cache: ${error.message}`);
    }
    if (!bottle) {
      // Transfers retry in the cache client. An exhausted download/validation
      // error must propagate; only a confirmed absent key permits compilation.
      const restoredKey = await cache.restoreCache([directory], key, [], build);
      if (restoredKey === key) {
        bottle = readBottle(directory, key);
        if (!bottle) throw new Error(`Restored bottle is missing: ${item.full_name} (${key})`);
      } else if (cache.missReason) missReason = cache.missReason(key, build);
    }
    if (bottle) {
      log(`Restoring source bottle: ${item.full_name} ${item.version}`);
      // Homebrew permits local bottle paths in developer mode. Scope this to
      // installing the exact, checksum-verified bottle we just restored.
      run('brew', ['install', '--formula', ...flags, path.resolve(bottle)], {
        inherit: true, env: { HOMEBREW_DEVELOPER: '1' },
      });
      result.restored++;
      metric({ result: 'restored', key });
      continue;
    }
    const canBuild = sourceBuilds || (target && item.full_name === formula && extensionSource);
    if (cacheOnly || cache.readOnly || !canBuild) {
      throw new Error(`Required bottle is unavailable: ${item.full_name} ${item.version} (${key}); ${!canBuild ? `${platform.arch} is bottle-only; source compilation is disabled by conf/platforms.json for this target` : 'prepare its cache before installation'}`);
    }
    const buildMissing = async (waitedMs = 0) => {
      // Another PHP version may have produced this library while this job
      // waited for ownership. Recheck the exact key before compiling anything.
      if (cache.withBuildLock && !cache.readOnly) {
        const restored = await cache.restoreCache([directory], key, [], build);
        const cached = restored === key ? readBottle(directory, key) : undefined;
        if (restored === key && !cached) throw new Error(`Restored bottle is missing: ${item.full_name} (${key})`);
        if (cached) {
          run('brew', ['install', '--formula', ...flags, path.resolve(cached)], {
            inherit: true, env: { HOMEBREW_DEVELOPER: '1' },
          });
          result.restored++;
          log(`Restored source bottle after coordination: ${item.full_name} ${item.version}`);
          metric({ result: 'restored-after-wait', key, waitedMs });
          return;
        }
      }
      fs.rmSync(directory, { recursive: true, force: true });
      fs.mkdirSync(directory, { recursive: true });
      // Fetch sources, resources and patches with test-bot's retry policy
      // before entering the build or temporarily moving configuration files.
      run('brew', ['fetch', '--formula', '--retry', '--build-bottle', item.full_name], { inherit: true });
      log(`Building source bottle: ${item.full_name} ${item.version} (${missReason}; ${key})`);
      metric({ result: 'build-started', key, missReason });
      const compileStarted = Date.now();
      let compileMs;
      let bottleStarted;
      withFreshConfiguration(platform.prefix, configurationFiles(item.full_name, item.configuration_files), () => {
        // PKG_CONFIG_PATH is replaced by Homebrew's superenv. Autoconf's
        // PKG_CONFIG command survives it, and pkgconf's --with-path takes
        // precedence over that recursive dependency search path.
        const env = build.pkg_config_path ? {HOMEBREW_PHP_DARWIN_PKG_CONFIG_PATH: build.pkg_config_path} : {};
        if (target && extensionSource) env.HOMEBREW_PHP_DARWIN_EXTENSION_VARIANT = extensionVariant;
        if (build.configure_cache) env.HOMEBREW_PHP_DARWIN_CONFIGURE_CACHE = JSON.stringify(build.configure_cache);
        brewSource('install', ['--formula', '--build-bottle', ...flags, item.full_name], { run, inherit: true, env });
        compileMs = Date.now() - compileStarted;
        bottleStarted = Date.now();
        // Match test-bot's normalized GNU tar path. Homebrew moves the receipt
        // into the companion JSON, which must travel with our cached bottle.
        brewSource('bottle', ['--json', '--only-json-tab', '--no-rebuild', item.full_name], {
          run, inherit: true, cwd: path.resolve(directory),
        });
      });
      const files = fs.readdirSync(directory).filter(file => file.endsWith('.tar.gz'));
      if (files.length !== 1) throw new Error(`Expected one bottle for ${item.full_name}`);
      const file = files[0];
      const sha256 = digest(fs.readFileSync(path.join(directory, file)));
      const jsonPath = bottleJsonPath(path.join(directory, file));
      const bottleJson = fs.existsSync(jsonPath) ? JSON.parse(fs.readFileSync(jsonPath, 'utf8')) : undefined;
      // brew records an absolute path for a formula built outside its repository.
      // Published companion JSON uses the standard repository-relative formula path.
      const bottledFormula = bottleJson?.[item.full_name]?.formula;
      if (process.env.HOMEBREW_PHP_DARWIN_RECIPES && !item.full_name.includes('/') && bottledFormula) {
        if (!/^Formula\/[a-z0-9]+\/[a-z0-9@+_.-]+\.rb$/.test(bottledFormula.tap_git_path)) {
          throw new Error(`Invalid source bottle recipe path: ${bottledFormula.tap_git_path}`);
        }
        bottledFormula.path = 'Library/Taps/homebrew/homebrew-core/' + bottledFormula.tap_git_path;
        fs.writeFileSync(jsonPath, JSON.stringify(bottleJson, null, 2) + '\n');
      }
      fs.writeFileSync(path.join(directory, 'metadata.json'), JSON.stringify({
        schema: 1, key, file, sha256, inputs: build, bottle_json: bottleJson,
      }));
      readBottle(directory, key);
      // --build-bottle skips post_install. Run it after bottling so first builds
      // and restored bottles both recreate PHP/PEAR and dependency configuration.
      if (item.post_install) run('brew', ['postinstall', '--verbose', item.full_name], { inherit: true });
      const bottleMs = Date.now() - bottleStarted;
      result.built++;
      const uploadStarted = Date.now();
      let saved = true;
      let saveError;
      try {
        await cache.saveCache([directory], key);
      } catch (error) {
        saved = false;
        saveError = error;
      }
      metric({ result: 'built', key, missReason, waitedMs, compileMs, bottleMs,
        uploadMs: Date.now() - uploadStarted, saved, ...(saveError ? { saveError: saveError.message } : {}) });
      if (saveError) throw new Error(`Could not publish source bottle for ${item.full_name}: ${saveError.message}`, {cause: saveError});
    };
    if (cache.withBuildLock && !cache.readOnly) {
      log(`Acquiring source build ownership: ${item.full_name} (${key})`);
      await cache.withBuildLock(key, buildMissing);
    }
    else await buildMissing();
  }
  flush();
  log(`Source bottles: ${result.restored} restored, ${result.built} built`);
  return result;
}

function extensionInputs(abstract, phpPrefix, build, ts, run = command) {
  const include = run(path.join(phpPrefix, 'bin/php-config'), ['--include-dir']).trim();
  const api = {};
  for (const [header, name] of [['main/php.h', 'PHP_API_VERSION'],
    ['Zend/zend_modules.h', 'ZEND_MODULE_API_NO'], ['Zend/zend_extensions.h', 'ZEND_EXTENSION_API_NO']]) {
    const match = fs.readFileSync(path.join(include, header), 'utf8').match(new RegExp(`^#define\\s+${name}\\s+(\\d+)`, 'm'));
    if (!match) throw new Error(`Missing ${name} in installed PHP headers`);
    api[name] = match[1];
  }
  const keg = fs.realpathSync(phpPrefix);
  const sourceCommit = pinnedPhpCommit(path.join(keg, '.brew', path.basename(path.dirname(keg)) + '.rb'));
  return {
    build, ts, abstract: digest(fs.readFileSync(abstract)),
    php: {
      ...(sourceCommit ? {source_commit: sourceCommit} : {}),
      version: run(path.join(phpPrefix, 'bin/php-config'), ['--version']).trim(),
      api,
      configure: run(path.join(phpPrefix, 'bin/php-config'), ['--configure-options']).trim(),
      extensionDirectory: run(path.join(phpPrefix, 'bin/php-config'), ['--extension-dir']).trim(),
    },
  };
}

module.exports = { pinnedPhpCommit, configureCache, command, brewSource, keyFor, legacyKeyFor, validKey, softwareInputs, readBottle, install, extensionInputs, environment, recipeHash };
