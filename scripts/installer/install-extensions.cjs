#!/usr/bin/env node
// Standalone optional extension installer. No Homebrew operations or PHP installation.
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { pipeline } = require('node:stream/promises');
const { Readable } = require('node:stream');

const configuration = require('../../conf/extension-packs.json');
const platforms = require('../../conf/platforms.json');
const packageConfig = require('../../conf/package.json');
const buildConfig = require('../../conf/build.json');
const transfers = require('../../conf/transfers.json');
const variants = require('node:fs').readFileSync(require('node:path').join(__dirname, '../../conf/variants'), 'utf8').trim().split('\n').filter(line => !line.startsWith('#')).map(line => line.trim().split(/\s+/));
const extensions = Object.fromEntries([...Object.values(configuration.packs).flat(), ...configuration.cached].map(extension => [extension.name, extension]));
const packs = Object.fromEntries(Object.entries(configuration.packs).map(([name, modules]) => [name, modules.map(module => module.name)]));
const origins = [`https://github.com/${packageConfig.release_repository}/releases/download/${packageConfig.extension_release}`,
  `${packageConfig.artifact_mirror}/${packageConfig.extension_release}`];
const hex = /^[a-f0-9]{64}$/;
function extensionFormula(name) {
  return extensions[name]?.formula || name;
}
function archiveOrigins(entry) {
  return entry.release ? origins.map(base => base.replace(/\/[^/]+$/, '/' + entry.release)) : origins;
}
function supportsPack(name, version) {
  return Object.hasOwn(packs, name) && configuration.versions.includes(version) &&
    (configuration.pack_versions?.[name] || configuration.versions).includes(version);
}
function extensionIni({ name, priority = 20 }) {
  if (!/^[a-z][a-z0-9_]*$/.test(name) || !Number.isInteger(priority) || priority < 0 || priority > 99) {
    throw new Error('Invalid extension INI configuration');
  }
  return `${String(priority).padStart(2, '0')}-${name}.ini`;
}
function standaloneSource() {
  // Published installers must carry the config without requiring a checkout.
  let source = fs.readFileSync(__filename, 'utf8');
  for (const [name, value] of Object.entries({configuration, platforms, packageConfig, buildConfig, transfers, variants})) {
    source = source.replace(new RegExp(`^const ${name} = .*;$`, 'm'), () => `const ${name} = ${JSON.stringify(value)};`);
  }
  return source;
}
function prefetchSource(compact = false) {
  // Small read-only bootstrap worker, sharing selection/validation/transfer code.
  const declarations = {
    configuration: {versions: configuration.versions, pack_versions: configuration.pack_versions, headers: configuration.headers},
    platforms: Object.fromEntries(Object.entries(platforms).map(([arch, value]) => [arch,
      {minimum_macos: value.minimum_macos, minimum_archive_macos: value.minimum_archive_macos}])),
    buildConfig: {extension_max_archive_bytes: buildConfig.extension_max_archive_bytes},
    transfers: {attempts: transfers.attempts, retry_delay: transfers.retry_delay, retry_after_max: transfers.retry_after_max,
      metadata: transfers.metadata, archive: {timeout: transfers.archive.timeout}},
    variants, packs, origins,
  };
  return `const fs = require('node:fs'), fsp = fs.promises, path = require('node:path'), crypto = require('node:crypto');
const {spawn, spawnSync} = require('node:child_process');
const {pipeline} = require('node:stream/promises');
const {Readable} = require('node:stream');
const hex = /^[a-f0-9]{64}$/;
` + Object.entries(declarations).map(([name, value]) => `const ${name} = ${JSON.stringify(value)};`).join('\n') + '\n' +
    [supportsPack, safePath, validateContext, key, validateEntry, archiveOrigins, download, prefetch, selectRequested,
      command, digest, inspectTree, readEntry, verifyArchive, preparedMetadata, prepareArchive, prepareDownloaded].map(fn => fn.toString()).join('\n') + `
(async () => {
  if (process.argv[2] === 'prepare') {
    prepareArchive(process.argv[3], process.argv[4]);
    return;
  }
  // The shell owns this private directory. Drain preparation workers before
  // allowing it to remove the directory on cancellation.
  const workers = new Set();
  process.once('SIGTERM', async () => {
    await Promise.allSettled([...workers]);
    process.exit(143);
  });
  const [directory, input, php_version, build, thread_safety, architecture] = process.argv.slice(2);
  const names = selectRequested(input);
  fs.writeFileSync(path.join(directory, 'requested.txt'), names.join('\\n'));
  if (names.length) await prefetch(directory, {php_version, build, thread_safety, architecture}, names, {
    compact: ${compact},
    prepare: async (root, name) => {
      const worker = prepareDownloaded(root, name);
      workers.add(worker);
      try { await worker; } finally { workers.delete(worker); }
    }
  });
})().catch(error => {console.error(error.message); process.exitCode = 1;});
`;
}
function command(program, args, options = {}) {
  const result = spawnSync(program, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, ...options });
  if (result.error || result.status !== 0) throw result.error || new Error(`${program} ${args.join(' ')} failed (${result.status}): ${result.stderr || result.stdout}`);
  return result.stdout.trim();
}
function digest(data) { return crypto.createHash('sha256').update(data).digest('hex'); }
function safePath(value) {
  return typeof value === 'string' && value.length > 0 && !/[\x00-\x1f\x7f\\]/.test(value) &&
    !value.startsWith('/') && value.split('/').every(part => part && part !== '.' && part !== '..');
}
function validateContext(context) {
  if (!context || !configuration.versions.includes(context.php_version) ||
      !Object.hasOwn(platforms, context.architecture) ||
      !variants.some(([build, ts]) => build === context.build && ts === context.thread_safety)) {
    throw new Error('Unsupported extension cache configuration');
  }
  return context;
}
function key(entry) {
  validateContext(entry);
  if (!Object.hasOwn(packs, entry.name)) throw new Error('Unknown extension pack');
  if (!supportsPack(entry.name, entry.php_version)) throw new Error('Unsupported PHP version for extension pack');
  return [entry.name, entry.php_version, entry.build, entry.thread_safety, entry.architecture].join('-');
}
function validateEntry(entry) {
  key(entry);
  // Old archives keep their original URL. New packs can use a per-PHP release;
  // manifests must never redirect downloads to arbitrary hosts or paths.
  if (entry.release !== undefined && entry.release !== `extensions-${entry.php_version}`) {
    throw new Error('Invalid extension archive release');
  }
  if (entry.schema !== 1 || !hex.test(entry.sha256) || !hex.test(entry.inputs_sha256) ||
      !/^[0-9]{8}$/.test(entry.php_api) ||
      !Number.isInteger(entry.bytes) || entry.bytes < 1 || entry.bytes > buildConfig.extension_max_archive_bytes ||
      !Number.isInteger(entry.minimum_macos) ||
      entry.minimum_macos < (platforms[entry.architecture].minimum_archive_macos ?? platforms[entry.architecture].minimum_macos) ||
      entry.file !== `${key(entry)}-${entry.sha256}.tar.zst`) throw new Error('Invalid extension cache metadata');
  return entry;
}
async function download(name, destination, { sha256, bytes, bases = origins,
  fresh = false, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  if (!safePath(name) || name.includes('/')) throw new Error('Invalid download name');
  let lastError;
  const missing = new Set();
  for (const base of bases) {
    const attempts = transfers.attempts;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const temporary = `${destination}.partial`;
      try {
        missing.delete(base);
        // Give archives time to finish on either origin; metadata stays bounded.
        const response = await fetch(`${base}/${name}${fresh ? `?refresh=${Date.now()}` : ''}`, { signal: AbortSignal.timeout((bytes ? transfers.archive.timeout : transfers.metadata.timeout) * 1000) });
        if (!response.ok || !response.body) {
          await response.body?.cancel();
          const retryAfter = response.headers.get('retry-after');
          if ([404, 410].includes(response.status)) missing.add(base);
          throw Object.assign(new Error(`HTTP ${response.status}`), {
            retryAfter: /^\d{1,6}$/.test(retryAfter || '') ? Math.min(transfers.retry_after_max, Number(retryAfter)) : 0
          });
        }
        let received = 0;
        const hash = crypto.createHash('sha256');
        const limit = bytes || transfers.metadata.max_bytes;
        await pipeline(Readable.fromWeb(response.body), async function* (source) {
          for await (const chunk of source) {
            received += chunk.length;
            if (received > limit) throw new Error('Download exceeds expected size');
            hash.update(chunk);
            yield chunk;
          }
        }, fs.createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
        if ((bytes && received !== bytes) || (sha256 && hash.digest('hex') !== sha256)) {
          throw new Error('Extension archive checksum/size mismatch');
        }
        await fsp.rename(temporary, destination);
        return;
      } catch (error) {
        lastError = error;
        await fsp.rm(temporary, { force: true });
        if (attempt === attempts) break;
        const delay = Math.max(transfers.retry_delay * 2 ** (attempt - 1), error.retryAfter || 0);
        console.warn(`Extension download retry ${attempt + 1}/${attempts} in ${delay}s: ${error.message}`);
        await sleep(delay * 1000);
      }
    }
  }
  throw Object.assign(new Error(`Could not download ${name}: ${lastError.message}`), { retired: missing.size === bases.length });
}
async function prefetch(directory, context, requested, options = {}) {
  validateContext(context);
  if (!requested.length || requested.some(name => !Object.hasOwn(packs, name))) throw new Error('Invalid requested extensions');
  const names = [...new Set(requested)].filter(name => supportsPack(name, context.php_version));
  if (!names.length) return [];
  await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
  const manifestPath = path.join(directory, 'manifest.json');
  await download(`extensions-${context.php_version}-manifest.json`, manifestPath, options);
  const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
  if (manifest.schema !== 1 || !Array.isArray(manifest.assets)) throw new Error('Invalid extension manifest');
  let refreshed;
  const select = (manifest, name) => {
    if (manifest.schema !== 1 || !Array.isArray(manifest.assets)) throw new Error('Invalid extension manifest');
    const candidates = manifest.assets.filter(entry => entry.name === name &&
      Object.entries(context).every(([field, value]) => entry[field] === value));
    if (candidates.length !== 1) throw new Error(`No unique compatible archive for ${name}`);
    const entry = validateEntry(candidates[0]);
    // Clients without the packaged PHP inventory still get the original pack.
    if (!options.compact || !entry.compact) return entry;
    const {compact, ...original} = entry;
    const {file, bytes, sha256, release} = compact;
    return validateEntry({...original, file, bytes, sha256, release, fallback: original});
  };
  const results = await Promise.allSettled(names.map(async name => {
    let entry = select(manifest, name);
    console.log(`Downloading ${name} cache (${entry.bytes} bytes)`);
    try {
      await download(entry.file, path.join(directory, entry.file), { bases: archiveOrigins(entry), ...options, sha256: entry.sha256, bytes: entry.bytes });
    } catch (error) {
      if (!error.retired) throw error;
      // Publication can retire the archive after this install read its manifest.
      // Refresh once, shared across packs; retain exact context and checksums.
      refreshed ||= (async () => {
        await download(`extensions-${context.php_version}-manifest.json`, manifestPath, { ...options, fresh: true });
        return JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
      })();
      const replacement = select(await refreshed, name);
      if (replacement.file === entry.file) throw error;
      entry = replacement;
      await download(entry.file, path.join(directory, entry.file), { bases: archiveOrigins(entry), ...options, sha256: entry.sha256, bytes: entry.bytes });
    }
    await fsp.writeFile(path.join(directory, `${name}.json`), JSON.stringify(entry));
    try {
      // Use independent processes so extraction cannot block other downloads.
      // This overlaps PHP setup without loading or changing the active PHP.
      await (options.prepare || prepareDownloaded)(directory, name);
    } catch (error) {
      await fsp.rm(path.join(directory, `${name}.json`), { force: true });
      throw error;
    }
    return name;
  }));
  results.forEach((result, index) => {
    if (result.status === 'rejected') console.warn(`Extension cache ${names[index]}: ${result.reason.message}`);
  });
  return results.filter(result => result.status === 'fulfilled').map(result => result.value);
}
// Keep the action's raw input opaque until it reaches the installer. Only
// unversioned pack requests are eligible; explicit disable/version/source
// requests for a pack or one of its serializers retain the caller's behavior.
function selectRequested(input, candidates = packs) {
  const tokens = String(input).split(',').map(value => value.trim().toLowerCase().replace(/^(:)?php[-_]/, '$1'));
  return Object.entries(candidates).filter(([name, modules]) => tokens.includes(name) &&
    !modules.some(module => tokens.some(token => token === `:${module}` ||
      token.startsWith(`${module}-`) || token.startsWith(`${module}@`))))
    .map(([name]) => name);
}
function requestedPacks(directory) {
  const names = fs.readFileSync(path.join(directory, 'requested.txt'), 'utf8').trim().split('\n').filter(Boolean);
  if (names.some(name => !Object.hasOwn(packs, name)) || new Set(names).size !== names.length) {
    throw new Error('Invalid requested extension packs');
  }
  return names;
}
function phpReleaseMatches(entry, base) {
  if (!entry.php_semver || !base.php_semver ||
      (base.php_version && base.php_version !== entry.php_version)) return false;
  const [major, minor] = entry.php_version.split('.').map(Number);
  const [stableMajor, stableMinor] = packageConfig.current_version.split('.').map(Number);
  const approvedApi = configuration.stable_source_commits?.[entry.php_version]?.[entry.php_src_commit];
  const approvedPrerelease = approvedApi && approvedApi === entry.php_api;
  if ((major < stableMajor || (major === stableMajor && minor <= stableMinor)) &&
      (!entry.php_src_commit || approvedPrerelease) && !base.php_src_commit) {
    // Stable modules are reusable across patch releases. Installation still
    // checks the module API, architecture, build mode and actual module load.
    // Retain the original provenance of approved pre-release module builds.
    const packVersion = approvedPrerelease ? entry.php_semver.replace(/-dev$/, '') : entry.php_semver;
    return [packVersion, base.php_semver].every(version =>
      /^\d+\.\d+\.\d+$/.test(version) && version.split('.').slice(0, 2).join('.') === entry.php_version);
  }
  return entry.php_semver.replace(/-dev$/, '') === base.php_semver.replace(/-dev$/, '') &&
    (entry.php_src_commit || '') === (base.php_src_commit || '');
}
function validateBase(entry, base) {
  validateContext(base);
  if (!['php_version', 'architecture', 'build', 'thread_safety'].every(field => entry[field] === base[field]) ||
      !phpReleaseMatches(entry, base)) {
    throw new Error('Extension cache does not match the installed PHP release/source');
  }
}
function installDownloaded(directory, name, base) {
  return new Promise((resolve, reject) => {
    const targets = (base.packages || []).map(item => item.opt_target);
    const child = spawn(process.execPath, [__filename, 'install', directory, name, JSON.stringify(targets)], { stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(`Installing ${name} failed (${code})`)));
  });
}
function installedEnvironment(directory, name) {
  const entry = readEntry(directory, name);
  const prefix = platforms[entry.architecture].brew_prefix;
  const destination = path.join(prefix, 'var/php-darwin/extensions', entry.sha256);
  if (fs.realpathSync(destination) !== destination) throw new Error('Unsafe installed extension directory');
  const installedMetadata = JSON.parse(fs.readFileSync(path.join(destination, 'metadata.json'), 'utf8'));
  if (key(installedMetadata) !== key(entry) || installedMetadata.inputs_sha256 !== entry.inputs_sha256) {
    throw new Error('Installed extension metadata changed');
  }
  const environment = packEnvironment(installedMetadata, destination);
  return { environment, destination };
}
function enableInstalled(directory, name, scanDirectory, options) {
  enableTogether(directory, [name], scanDirectory, options);
}
function enableTogether(directory, names, scanDirectory, { php = 'php', environmentFile = process.env.GITHUB_ENV } = {}) {
  const installed = names.map(name => installedEnvironment(directory, name));
  const environment = {};
  for (const pack of installed) {
    for (const [key, value] of Object.entries(pack.environment)) {
      if (Object.hasOwn(environment, key) && environment[key] !== value) throw new Error('Conflicting extension environments');
      environment[key] = value;
    }
  }
  const modules = [...new Set(names.flatMap(name => packs[name]))];
  configureModules(modules.map(module => ({ ...extensions[module], type: 'extension' })), scanDirectory, {
    php, env: { ...process.env, ...environment }, legacy: names.map(name => `zz-php-darwin-${name}.ini`), after: () => {
      // Publish only once, after every module loaded and all private files were written.
      for (const { environment: variables, destination } of installed) {
        if (!Object.keys(variables).length) continue;
        const exports = Object.entries(variables).map(([variable, value]) => `export ${variable}='${value.replaceAll("'", "'\\''")}'\n`).join('');
        fs.writeFileSync(path.join(destination, 'environment.sh'), exports);
        if (!environmentFile) console.log(`Extension environment: ${path.join(destination, 'environment.sh')}`);
      }
      if (environmentFile && Object.keys(environment).length) fs.appendFileSync(environmentFile,
        Object.entries(environment).map(([variable, value]) => `${variable}=${value}\n`).join(''));
    }
  });
}
function configureModules(modules, scanDirectory, { php = 'php', env = process.env, legacy, after = () => {} } = {}) {
  if (!modules.length) return;
  for (const module of modules) {
    extensionIni(module);
    if (!['extension', 'zend_extension'].includes(module.type)) throw new Error('Invalid extension type');
  }
  fs.mkdirSync(scanDirectory, { recursive: true });
  if (fs.realpathSync(scanDirectory) !== scanDirectory) throw new Error('PHP configuration directory traverses a symlink');
  const marker = '; Managed by php-darwin optional extension installer\n';
  const legacyFiles = new Set([legacy].flat());
  const previous = new Map();
  // Match homebrew-extensions' write_config_file: replace *<extension>*.ini
  // with one numbered file per module. Migrate the old combined pack file too,
  // otherwise replacing a serializer through Homebrew can load it twice.
  for (const file of fs.readdirSync(scanDirectory)) {
    if (!file.endsWith('.ini') || !modules.some(module => file.includes(module.name))) continue;
    const ini = path.join(scanDirectory, file);
    const stat = fs.lstatSync(ini);
    if (!stat.isFile()) throw new Error('Unsafe optional extension configuration');
    const content = fs.readFileSync(ini, 'utf8');
    if (legacyFiles.has(file) && !content.startsWith(marker)) throw new Error('Refusing to replace an existing extension configuration');
    previous.set(ini, { content, mode: stat.mode & 0o777 });
  }
  const written = [];
  const removed = [];
  const temporary = fs.mkdtempSync(path.join(scanDirectory, '.php-darwin-'));
  try {
    for (const ini of previous.keys()) { fs.unlinkSync(ini); removed.push(ini); }
    // Existing INIs can emit startup warnings while packs are being enabled.
    // Keep diagnostics out of the JSON protocol without disabling errors or
    // skipping the explicit module-load check below (also supported by PHP 5.6).
    const loaded = JSON.parse(command(php, ['-d', 'display_errors=stderr', '-r', 'echo json_encode(get_loaded_extensions());'], { env })).map(value => value.toLowerCase());
    for (const module of modules.filter(module => !loaded.includes(module.name))) {
      const ini = path.join(scanDirectory, extensionIni(module));
      const staged = path.join(temporary, path.basename(ini));
      fs.writeFileSync(staged, `${marker}[${module.name}]\n${module.type}="${module.name}.so"\n`, { flag: 'wx' });
      fs.renameSync(staged, ini);
      written.push(ini);
    }
    command(php, ['-r', `exit(${modules.map(module => `extension_loaded('${module.name}')`).join(' && ')} ? 0 : 1);`], { env });
    after();
  } catch (error) {
    for (const ini of written) fs.rmSync(ini, { force: true });
    for (const ini of removed) {
      const { content, mode } = previous.get(ini);
      fs.writeFileSync(ini, content, { mode });
    }
    throw error;
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
}
async function activate(directory, base, scanDirectory, { installPack = installDownloaded, enablePack = enableInstalled, enableBatch = enablePack === enableInstalled ? enableTogether : null } = {}) {
  validateContext(base);
  const prefix = platforms[base.architecture].brew_prefix;
  const config = base.php_version + (base.build === 'debug' ? '-debug' : '') + (base.thread_safety === 'zts' ? '-zts' : '');
  if (scanDirectory !== `${prefix}/etc/php/${config}/conf.d`) throw new Error('Invalid optional extension configuration directory');
  const names = requestedPacks(directory);
  // Packs sharing serializers also share module/header destinations. Serialize
  // those transactions while continuing to install independent packs in parallel.
  const pending = new Map();
  const installed = await Promise.allSettled(names.map(name => {
    const predecessors = [...new Set(packs[name].map(module => pending.get(module)).filter(Boolean))];
    const installation = (async () => {
      await Promise.allSettled(predecessors);
      const entry = readEntry(directory, name);
      validateBase(entry, base);
      try {
        await installPack(directory, name, base);
      } catch (error) {
        if (!entry.fallback) throw error;
        const full = validateEntry(entry.fallback);
        if (key(full) !== key(entry) || full.inputs_sha256 !== entry.inputs_sha256) throw error;
        validateBase(full, base);
        // PHP can change independently of the optional pack. Never substitute
        // a different Cellar version or trust an arbitrary host opt link.
        console.warn(`Retrying ${name} with its self-contained archive`);
        await download(full.file, path.join(directory, full.file), {
          bases: archiveOrigins(full), sha256: full.sha256, bytes: full.bytes
        });
        fs.writeFileSync(path.join(directory, `${name}.json`), JSON.stringify(full));
        await installPack(directory, name, base);
      }
      return name;
    })();
    for (const module of packs[name]) pending.set(module, installation);
    return installation;
  }));
  const ready = [];
  for (const [index, result] of installed.entries()) {
    if (result.status === 'fulfilled') ready.push(result.value);
    else console.warn(`Extension cache ${names[index]} unavailable; caller fallback remains available: ${result.reason.message}`);
  }
  // configureModules restores the old INIs on failure. Retry individually
  // to retain the same partial success behavior as single-pack installs.
  if (enableBatch && ready.length > 1) {
    try {
      await enableBatch(directory, ready, scanDirectory);
      return ready;
    } catch { /* isolate the failing pack below */ }
  }
  const enabled = [];
  for (const name of ready) {
    try {
      await enablePack(directory, name, scanDirectory);
      enabled.push(name);
    } catch (error) {
      console.warn(`Extension cache ${name} unavailable; caller fallback remains available: ${error.message}`);
    }
  }
  return enabled;
}
function activateCached(base, input, scanDirectory, { php = 'php', enable = configureModules } = {}) {
  validateContext(base);
  const prefix = platforms[base.architecture].brew_prefix;
  const config = base.php_version + (base.build === 'debug' ? '-debug' : '') + (base.thread_safety === 'zts' ? '-zts' : '');
  if (scanDirectory !== `${prefix}/etc/php/${config}/conf.d`) throw new Error('Invalid cached extension configuration directory');
  const requested = selectRequested(input, Object.fromEntries(configuration.cached.map(({ name }) => [name, [name]])));
  const modules = (base.extensions || []).filter(module => requested.includes(module.name))
    .map(module => ({ ...extensions[module.name], type: module.type }));
  // Base archives keep these modules disabled by default. Explicit requests
  // use tap-compatible INIs before setup-php probes them, avoiding php.ini entries.
  enable(modules, scanDirectory, { php });
}

function phpApi(phpConfig = 'php-config', include = command(phpConfig, ['--include-dir'])) {
  const header = fs.readFileSync(path.join(include, 'Zend/zend_modules.h'), 'utf8');
  const match = header.match(/^#define\s+ZEND_MODULE_API_NO\s+(\d{8})\b/m);
  if (!match) throw new Error('Missing PHP module API in installed headers');
  return match[1];
}
function runtimeContext(phpConfig = 'php-config') {
  const version = command(phpConfig, ['--version']);
  if (!/^\d+\.\d+\.\d+(?:[A-Za-z+-][0-9A-Za-z.+-]*)?$/.test(version)) throw new Error('Invalid php-config version');
  const flags = command(phpConfig, ['--configure-options']).replaceAll("'", '').split(/\s+/);
  const enabled = option => flags.includes(option) || flags.includes(option + '=yes');
  const include = command(phpConfig, ['--include-dir']);
  return { php_version: version.split('.').slice(0, 2).join('.'), nightly: version.endsWith('-dev'),
    build: enabled('--enable-debug') ? 'debug' : 'release',
    thread_safety: enabled('--enable-zts') || enabled('--enable-maintainer-zts') ? 'zts' : 'nts',
    architecture: process.arch === 'arm64' ? 'arm64' : 'x86_64',
    php_api: phpApi(phpConfig, include), include_dir: include, extension_dir: command(phpConfig, ['--extension-dir']) };
}
function inspectTree(root, shared = new Map()) {
  function walk(directory) {
    for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, item.name);
      if (item.isSymbolicLink()) {
        const target = fs.readlinkSync(file);
        if (target === shared.get(path.relative(root, file)) && fs.realpathSync(file) === target) continue;
        if (path.isAbsolute(target) || !path.resolve(path.dirname(file), target).startsWith(root + path.sep) ||
            !fs.realpathSync(file).startsWith(fs.realpathSync(root) + path.sep)) throw new Error('Unsafe pack symlink');
      } else if (item.isDirectory()) walk(file);
      else if (!item.isFile()) throw new Error('Unsupported pack member');
    }
  }
  walk(root);
}
function packEnvironment(metadata, destination) {
  const environment = {};
  for (const [name, values] of Object.entries(metadata.environment || {})) {
    if (!Object.values(configuration.runtime_resources).some(resources => Object.hasOwn(resources, name)) ||
        !Array.isArray(values) || !values.every(safePath)) throw new Error('Invalid pack environment');
    environment[name] = values.map(value => path.join(destination, value)).join(path.delimiter);
  }
  return environment;
}
function relocateResources(metadata, stage, destination) {
  if (!Array.isArray(metadata.relocations)) throw new Error('Missing resource relocation metadata');
  for (const relative of metadata.relocations) {
    if (!safePath(relative) || !relative.endsWith('.la')) throw new Error('Unsafe resource relocation');
    const file = path.join(stage, relative);
    if (!fs.lstatSync(file).isFile() || fs.statSync(file).size > 1000000) throw new Error('Invalid resource descriptor');
    const content = fs.readFileSync(file, 'utf8');
    if (!content.includes('@PHP_DARWIN_EXTENSION_ROOT@')) throw new Error('Missing resource relocation marker');
    fs.writeFileSync(file, content.replaceAll('@PHP_DARWIN_EXTENSION_ROOT@', destination));
  }
}
function readEntry(directory, name) {
  if (!Object.hasOwn(packs, name)) throw new Error('Unknown extension pack');
  const entry = validateEntry(JSON.parse(fs.readFileSync(path.join(directory, `${name}.json`), 'utf8')));
  if (entry.name !== name) throw new Error('Extension cache name mismatch');
  return entry;
}
function verifyArchive(directory, entry) {
  const archive = path.join(directory, entry.file);
  const data = fs.readFileSync(archive);
  if (data.length !== entry.bytes || digest(data) !== entry.sha256) throw new Error('Extension archive changed after download');
  return archive;
}
function preparedMetadata(stage, entry) {
  if (!fs.lstatSync(stage).isDirectory()) throw new Error('Invalid extension staging directory');
  inspectTree(stage);
  const metadata = JSON.parse(fs.readFileSync(path.join(stage, 'metadata.json'), 'utf8'));
  if (metadata.schema !== 1 || key(metadata) !== key(entry) || metadata.php_api !== entry.php_api || metadata.release !== entry.release ||
      metadata.inputs_sha256 !== entry.inputs_sha256 || JSON.stringify(metadata.modules) !== JSON.stringify(packs[entry.name])) {
    throw new Error('Extension archive metadata mismatch');
  }
  for (const module of metadata.modules) {
    if (!fs.lstatSync(path.join(stage, 'modules', `${module}.so`)).isFile()) throw new Error('Missing extension module');
  }
  if (JSON.stringify(metadata.headers) !== JSON.stringify(entry.headers) ||
      (metadata.headers !== undefined &&
       JSON.stringify(metadata.headers) !== JSON.stringify(Object.keys(configuration.headers[metadata.name] || {})))) throw new Error('Invalid pack headers');
  for (const module of metadata.headers || []) {
    const header = path.join(stage, 'headers', module, configuration.headers[metadata.name][module]);
    if (!fs.lstatSync(header).isFile()) throw new Error(`Missing ${module} development headers`);
  }
  return metadata;
}
function prepareArchive(directory, name) {
  const entry = readEntry(directory, name);
  const archive = verifyArchive(directory, entry);
  const ready = path.resolve(directory, `${name}-${entry.sha256}.stage`);
  const stage = fs.mkdtempSync(path.resolve(directory, `.prepare-${name}-`));
  try {
    const listing = command('tar', ['--zstd', '-tf', archive]).split('\n');
    if (!listing.every(member => safePath(member.replace(/\/$/, '')))) throw new Error('Unsafe extension archive path');
    command('tar', ['--zstd', '--no-same-owner', '-xf', archive, '-C', stage]);
    preparedMetadata(stage, entry);
    fs.renameSync(stage, ready);
    return ready;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}
function prepareDownloaded(directory, name) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [__filename, 'prepare', directory, name], { stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(`Preparing ${name} failed (${code})`)));
  });
}
function movePrepared(stage, destination) {
  try { fs.renameSync(stage, destination); }
  catch (error) {
    if (error.code !== 'EXDEV') throw error;
    // RUNNER_TEMP may be on another volume. Keep the final move atomic there.
    const local = fs.mkdtempSync(path.join(path.dirname(destination), '.install-'));
    try {
      fs.cpSync(stage, local, { recursive: true, verbatimSymlinks: true });
      fs.renameSync(local, destination);
    } finally { fs.rmSync(local, { recursive: true, force: true }); }
  }
}
function matchingModuleVersion(php, module, installed, packaged) {
  if (digest(fs.readFileSync(installed)) === digest(fs.readFileSync(packaged))) return true;
  const version = file => command(php, ['-n', '-d', 'display_errors=stderr', '-d', `extension=${file}`,
    '-r', `echo phpversion('${module}');`]);
  const actual = version(installed);
  return /^[0-9][0-9A-Za-z.+_-]*$/.test(actual) && actual === version(packaged);
}
// Only the controller may supply these links, after the archive has passed
// ordinary private-tree validation. Never follow a pack-provided keg parent.
function sharedKegs(metadata, prefix, targets) {
  const links = new Map();
  for (const keg of metadata.php_kegs || []) {
    if (!safePath(keg) || !/^[a-zA-Z0-9_@+.-]+\/[a-zA-Z0-9_+.-]+$/.test(keg) ||
        !targets.includes(`../Cellar/${keg}`)) throw new Error('Unavailable PHP dependency');
    const target = path.join(prefix, 'Cellar', keg);
    if (fs.realpathSync(target) !== target || !fs.lstatSync(path.join(target, 'INSTALL_RECEIPT.json')).isFile()) {
      throw new Error('Unsafe PHP dependency');
    }
    links.set('kegs/' + keg, target);
  }
  return links;
}
function linkKegs(root, links, existing) {
  for (const [relative, target] of links) {
    const file = path.join(root, relative);
    for (const directory of [path.join(root, 'kegs'), path.dirname(file)]) {
      if (!existing && !fs.existsSync(directory)) fs.mkdirSync(directory);
      if (!fs.lstatSync(directory).isDirectory()) throw new Error('Unsafe dependency parent');
    }
    if (existing) {
      if (fs.readlinkSync(file) !== target) throw new Error('Installed PHP dependency changed');
    } else fs.symlinkSync(target, file);
  }
}
function install(directory, name, { phpConfig = 'php-config', php = 'php', targets = [] } = {}) {
  const entry = readEntry(directory, name);
  const actual = runtimeContext(phpConfig, php);
  if (entry.name !== name || !['php_version', 'build', 'thread_safety', 'architecture', 'php_api'].every(field => actual[field] === entry[field])) {
    throw new Error('Extension cache does not match installed PHP');
  }
  if (Number(command('sw_vers', ['-productVersion']).split('.')[0]) < entry.minimum_macos) throw new Error('Extension cache requires newer macOS');
  const prefix = platforms[actual.architecture].brew_prefix;
  if (!actual.extension_dir.startsWith(prefix + '/') || !fs.statSync(actual.extension_dir).isDirectory() ||
      (actual.nightly && !fs.realpathSync(actual.extension_dir).startsWith(prefix + '/'))) throw new Error('Invalid PHP extension directory');
  const stage = path.resolve(directory, `${name}-${entry.sha256}.stage`);
  if (fs.existsSync(stage)) verifyArchive(directory, entry);
  else prepareArchive(directory, name);
  const store = path.join(prefix, 'var/php-darwin/extensions');
  fs.mkdirSync(store, { recursive: true });
  if (fs.realpathSync(store) !== store) throw new Error('Extension store traverses a symlink');
  const destination = path.join(store, entry.sha256);
  const previous = [];
  let committed = false;
  try {
    const metadata = preparedMetadata(stage, entry);
    relocateResources(metadata, stage, destination);
    const shared = sharedKegs(metadata, prefix, targets);
    if (!fs.existsSync(destination)) {
      linkKegs(stage, shared, false);
      movePrepared(stage, destination);
    } else {
      if (fs.realpathSync(destination) !== destination ||
          fs.readFileSync(path.join(destination, 'metadata.json'), 'utf8') !== fs.readFileSync(path.join(stage, 'metadata.json'), 'utf8')) {
        throw new Error('Installed private extension cache is inconsistent');
      }
      linkKegs(destination, shared, true);
      inspectTree(destination, shared);
    }
    // mkdtemp creates a private staging directory. Installed runtime files must
    // also be readable by PHP processes running under another account.
    fs.chmodSync(destination, 0o755);
    const environment = packEnvironment(metadata, destination);
    const args = metadata.modules.flatMap(module => ['-d', `extension=${path.join(destination, 'modules', `${module}.so`)}`]);
    command(php, ['-n', ...args, '-r', `exit(extension_loaded('${name}') ? 0 : 1);`], { env: { ...process.env, ...environment } });
    // Only install modules after the entire private pack loads successfully.
    for (const module of metadata.modules) {
      const target = path.join(actual.extension_dir, `${module}.so`);
      // Nightlies need the pack's matching serializers and headers.
      const preserved = !actual.nightly && module !== name && fs.existsSync(target) &&
        !(fs.lstatSync(target).isSymbolicLink() && fs.realpathSync(target).startsWith(store + path.sep));
      if (!preserved) {
        const backup = path.join(directory, `${module}.previous`);
        let hadPrevious = false;
        try {
          const stat = fs.lstatSync(target);
          if (actual.nightly && !stat.isFile() && !stat.isSymbolicLink()) throw new Error('Invalid existing extension module');
          fs.renameSync(target, backup);
          hadPrevious = true;
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
        previous.push({ target, backup, hadPrevious });
        fs.symlinkSync(path.join(destination, 'modules', `${module}.so`), target);
      }
      if (metadata.headers?.includes(module)) {
        const include = path.join(actual.include_dir, 'ext');
        if (!fs.realpathSync(include).startsWith(prefix + '/')) throw new Error('Invalid PHP include directory');
        const target = path.join(include, module);
        if (preserved) {
          // A new PHP keg can lack headers while shared PECL modules survive.
          // Preserve existing user headers, including intentional symlinks;
          // supply missing headers only for the matching module version.
          try { fs.lstatSync(target); continue; }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
          if (!matchingModuleVersion(php, module, path.join(actual.extension_dir, `${module}.so`),
            path.join(destination, 'modules', `${module}.so`))) continue;
        }
        const backup = path.join(directory, `${module}.headers.previous`);
        let hadPrevious = false;
        try { fs.lstatSync(target); fs.renameSync(target, backup); hadPrevious = true; }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        previous.push({ target, backup, hadPrevious });
        fs.symlinkSync(path.join(destination, 'headers', module), target);
      }
    }
    const installedArgs = metadata.modules.flatMap(module => ['-d', `extension=${path.join(actual.extension_dir, `${module}.so`)}`]);
    command(php, ['-n', ...installedArgs, '-r', `exit(extension_loaded('${name}') ? 0 : 1);`], { env: { ...process.env, ...environment } });
    fs.writeFileSync(path.join(directory, `${name}.env`), Object.entries(environment).map(([variable, value]) => `${variable}=${value}\n`).join(''));
    fs.writeFileSync(path.join(directory, `${name}.modules`), metadata.modules.join('\n') + '\n');
    committed = true;
    console.log(`Installed ${name} from its separate extension cache`);
    return { modules: metadata.modules, environment, destination };
  } finally {
    if (!committed) for (const item of previous.reverse()) {
      fs.rmSync(item.target, { force: true });
      if (item.hadPrevious) fs.renameSync(item.backup, item.target);
    }
    else for (const item of previous) if (item.hadPrevious) fs.rmSync(item.backup, { recursive: true, force: true });
    fs.rmSync(stage, { recursive: true, force: true });
  }
}
module.exports = { packs, supportsPack, extensions, extensionFormula, extensionIni, standaloneSource, prefetchSource, origins, archiveOrigins, command, digest, safePath, key, validateContext, validateEntry, phpApi,
  selectRequested, requestedPacks, phpReleaseMatches, validateBase, activate, activateCached, configureModules, enableInstalled, enableTogether, download, prefetch, runtimeContext, inspectTree, sharedKegs, linkKegs, packEnvironment, relocateResources, prepareArchive, movePrepared, install };
if (require.main === module) (async () => {
  const [mode, directory, ...args] = process.argv.slice(2);
  if (mode === 'standalone' && !directory) return process.stdout.write(standaloneSource());
  if (!directory) throw new Error('Extension staging directory required');
  if (mode === 'select' && args.length === 1) {
    fs.writeFileSync(path.join(directory, 'requested.txt'), selectRequested(args[0]).join('\n'));
  } else if (mode === 'prefetch-requested' && args.length === 4) {
    const [php_version, build, thread_safety, architecture] = args;
    const names = requestedPacks(directory);
    if (names.length) await prefetch(directory, { php_version, build, thread_safety, architecture }, names, { compact: true });
  } else if (mode === 'activate' && args.length === 2) {
    await activate(directory, JSON.parse(fs.readFileSync(args[0], 'utf8')), args[1]);
  } else if (mode === 'activate-cached' && args.length === 3) {
    activateCached(JSON.parse(fs.readFileSync(directory, 'utf8')), args[0], args[1], { php: args[2] });
  } else if (mode === 'prefetch') {
    const [php_version, build, thread_safety, architecture, ...names] = args;
    await prefetch(directory, { php_version, build, thread_safety, architecture }, names);
  } else if (mode === 'prepare' && args.length === 1) prepareArchive(directory, args[0]);
  else if (mode === 'install' && [1, 2].includes(args.length)) install(directory, args[0], { targets: JSON.parse(args[1] || '[]') });
  else throw new Error('Usage: install-extensions.cjs standalone | select|prefetch-requested|activate|prefetch|prepare|install DIRECTORY ...');
})().catch(error => { console.error(`php-darwin extensions: ${error.message}`); process.exitCode = 1; });
