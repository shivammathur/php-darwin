const fs = require('node:fs');
const {execFileSync} = require('node:child_process');
const {githubRead} = require('../lib/github-read.cjs');
const path = require('node:path');
const { command, digest, key, validateEntry, origins, standaloneSource, supportsPack, phpReleaseMatches } = require('../installer/install-extensions.cjs');
const configuration = require('../../conf/extension-packs.json');
const acceptedBaselines = require('../../conf/extension-cache-baselines.json');
const platforms = require('../../conf/platforms.json');
const transferConfiguration = require('../../conf/transfers.json');
const { buildMatrix, reuseMatrix, testMatrix } = require('./extension-batches.cjs');
const { retention, validateManifest } = require('./extension-retention.cjs');
const { recipeCurrent } = require('../lib/recipe-inputs.cjs');
const { command: transferCommand, retryPolicy, httpError, githubJSON, workflowJobs, transfers } = require('./extension-transfers.cjs');

function versionBatches(value = configuration.versions.join(' ')) {
  const versions = [...new Set(value.trim().split(/\s+/))];
  if (versions.some(version => !configuration.versions.includes(version))) throw new Error('Unsupported PHP version');
  return versions.map(version => [version]);
}
async function activeExtensionRuns(read = githubRead) {
  // A run can switch status between filtered queries. Reconcile them against
  // a single unfiltered page, also retaining active runs older than that page.
  const active = await require('../cache/dependency-gate.cjs').activeRuns('cache-extensions.yml', read);
  const recent = JSON.parse(await read(['api',
    'repos/shivammathur/php-darwin/actions/workflows/cache-extensions.yml/runs?branch=main&per_page=100']));
  return [...new Map([...active, ...recent.workflow_runs].map(run => [run.id, run])).values()]
    .filter(run => run.status !== 'completed');
}
async function dispatch({ versions = process.env.PHP_VERSIONS || undefined, afterRun = process.env.AFTER_RUN,
  fast = process.env.PHP_DARWIN_FAST_REFRESH === 'true',
  repository = process.env.GITHUB_REPOSITORY || 'shivammathur/php-darwin', ref = process.env.GITHUB_REF_NAME || 'main',
  run = (_program, args) => githubRead(args), select = selectEntries, listRuns = activeExtensionRuns,
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)), now = Date.now } = {}) {
  if (repository !== 'shivammathur/php-darwin') throw new Error('Unexpected extension cache repository');
  const batches = versionBatches(versions);
  if (afterRun) {
    if (!/^[1-9][0-9]*$/.test(afterRun) || afterRun === process.env.GITHUB_RUN_ID) throw new Error('Invalid prerequisite run');
    const started = now();
    console.log(`Waiting for successful workflow run ${afterRun}`);
    while (true) {
      const result = JSON.parse(await run('gh', ['api', `repos/${repository}/actions/runs/${afterRun}`]));
      if (result.status === 'completed') {
        if (result.conclusion !== 'success') throw new Error(`Prerequisite run ${afterRun} concluded ${result.conclusion}`);
        break;
      }
      if (now() - started >= 5 * 60 * 60 * 1000) throw new Error('Prerequisite run did not finish within five hours');
      await wait(60000);
    }
  }
  // Resolve freshness before dispatch: run-name cannot read job outputs, so the
  // child workflow must receive only versions which actually need archives.
  const { selected } = await select({ versions: batches.flat(), builds: ['debug', 'release'], modes: ['nts', 'zts'],
    selectedPacks: Object.keys(configuration.packs), force: fast, resumeRuns: [] });
  const changed = new Set(selected.map(entry => entry.php_version));
  if (!changed.size) { console.log('No optional extension packs are ready for rebuilding'); return; }
  const active = await listRuns();
  for (const requested of batches) {
    const batch = requested.filter(version => changed.has(version));
    if (!batch.length) continue;
    if (active.some(item => item.status !== 'completed' && item.display_title === `Cache optional PHP extensions ${batch.join(' ')}`)) {
      console.log(`PHP ${batch.join(' ')} extensions already have an active run`); continue;
    }
    await run('gh', ['workflow', 'run', 'cache-extensions.yml', '--repo', repository, '--ref', ref,
      '-f', `php-versions=${batch.join(' ')}`, '-f', 'builds=debug release', '-f', 'ts=nts zts', '-f', 'publish=true',
      ...(fast ? ['-f', 'fast=true'] : [])], { inherit: true });
    console.log(`Dispatched optional extension caches for PHP ${batch.join(', ')}`);
  }
}
function publicationIdentity(entry) {
  return digest(JSON.stringify([entry.sha256, entry.php_semver, entry.php_src_commit || '', entry.source_records]));
}
function freshnessReason(entry, repositories, phpManifest, baselines = acceptedBaselines) {
  try {
    validateEntry(entry);
    if (entry.minimum_macos < platforms[entry.architecture].minimum_macos) return 'macOS baseline changed';
    if (['memcached', 'redis'].includes(entry.name) && JSON.stringify(entry.headers) !== JSON.stringify(['igbinary', 'msgpack'])) {
      return 'missing serializer development headers';
    }
    if (!phpReleaseMatches(entry, phpManifest)) return 'PHP release changed';
    if (!entry.source_records?.length) return 'missing recipe records';
    const accepted = baselines.schema === 1 && baselines.assets?.[key(entry)] === publicationIdentity(entry);
    for (const record of entry.source_records) {
      const repository = repositories[record.repository];
      if (!repository || !record.path || record.path.includes('..') || path.isAbsolute(record.path)) return 'invalid recipe record';
      // Preserve the verified migration publications across dependency-only
      // refreshes. Changed extension recipes still rebuild; replacements no
      // longer match this exact archive and provenance baseline.
      if (accepted && record.repository === 'Homebrew/homebrew-core') continue;
      if (!recipeCurrent(record, repository)) {
        return `recipe changed: ${record.repository}/${record.path}`;
      }
    }
    return null;
  } catch { return 'invalid published metadata'; }
}
function unchanged(entry, repositories, phpManifest) {
  return freshnessReason(entry, repositories, phpManifest) === null;
}
async function readManifest(version, retry = retryPolicy()) {
  return retry(`Read PHP ${version} extension manifest`, async () => {
    const response = await fetch(`${origins[0]}/extensions-${version}-manifest.json`,
      { signal: AbortSignal.timeout(transferConfiguration.metadata.timeout * 1000), cache: 'no-store' });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404) return { schema: 1, assets: [] };
      throw httpError(response.status, 'Read extension manifest');
    }
    const manifest = await response.json();
    if (manifest.schema !== 1 || !Array.isArray(manifest.assets)) throw new Error('Invalid published extension manifest');
    manifest.assets.forEach(validateEntry);
    return manifest;
  });
}
async function readPHPManifest(version, retry) {
  return retry(`Read published PHP ${version}`, async () => {
    const response = await fetch(`https://github.com/shivammathur/php-darwin/releases/download/php-${version}/php-${version}-manifest.json`,
      { signal: AbortSignal.timeout(transferConfiguration.metadata.timeout * 1000), cache: 'no-store' });
    if (!response.ok) {
      await response.body?.cancel();
      throw httpError(response.status, `Read published PHP ${version} manifest`);
    }
    const manifest = await response.json();
    if (manifest.schema !== 1 || manifest.php_version !== version || !manifest.php_semver || !Array.isArray(manifest.assets)) {
      throw new Error(`Invalid published PHP ${version} manifest`);
    }
    return manifest;
  });
}
async function validatePublishedPHP(entries, retry = retryPolicy()) {
  for (const version of new Set(entries.map(entry => entry.php_version))) {
    const manifest = await readPHPManifest(version, retry);
    for (const entry of entries.filter(entry => entry.php_version === version)) {
      if (!phpReleaseMatches(entry, manifest) ||
          !manifest.assets.some(asset => asset.architecture === entry.architecture && asset.build === entry.build &&
            asset.thread_safety === entry.thread_safety)) {
        throw new Error(`Published PHP ${version} no longer matches ${key(entry)}; refusing stale extension publication`);
      }
    }
  }
}
async function selectEntries({
  versions = (process.env.PHP_VERSIONS || '8.4').trim().split(/\s+/),
  selectedPacks = (process.env.EXTENSION_PACKS || Object.keys(configuration.packs).join(' ')).split(/\s+/),
  builds = (process.env.BUILDS || 'release').split(/\s+/),
  modes = (process.env.THREAD_SAFETY || 'nts').split(/\s+/),
  repositories = { 'shivammathur/homebrew-extensions': path.resolve('homebrew-extensions'), 'Homebrew/homebrew-core': path.resolve('homebrew-core') },
  force = process.env.FORCE === 'true', resumeRuns = (process.env.RESUME_RUNS || '').trim().split(/\s+/).filter(Boolean),
} = {}) {
  const include = [], reused = [], selected = [];
  const retry = retryPolicy();
  const recovery = new Map();
  const phpReady = process.env.PHP_DARWIN_REQUIRE_CURRENT_PHP === 'true' ? await require('./php-ready.cjs').currentChecker() : () => true;
  // Explicit recovery keeps completed artifacts even if orchestration changed.
  // Sources are ordered oldest to newest; the latest successful pack wins.
  for (const id of resumeRuns) {
    const recovered = await require('./extension-recovery.cjs').planRecovery(id);
    for (const entry of recovered.entries) recovery.set(key(entry), entry);
  }
  for (const php_version of versions) {
    if (!configuration.versions.includes(php_version)) throw new Error('Unsupported PHP version');
    const existing = await readManifest(php_version, retry);
    const phpManifest = await readPHPManifest(php_version, retry);
    if (!phpReady(php_version, phpManifest)) { console.log(`Deferring optional extensions until PHP ${php_version} is successfully published and current`); continue; }
    for (const name of selectedPacks) for (const build of builds) for (const thread_safety of modes) for (const architecture of Object.keys(platforms)) {
      if (!Object.hasOwn(configuration.packs, name)) throw new Error('Unknown extension pack');
      if (!supportsPack(name, php_version)) continue;
      const context = { name, php_version, build, thread_safety, architecture };
      const identity = key(context);
      if (!phpManifest.assets.some(asset => asset.build === build && asset.thread_safety === thread_safety && asset.architecture === architecture)) {
        throw new Error(`Published PHP cache variant is unavailable: ${identity}`);
      }
      const previous = existing.assets.find(asset => key(asset) === identity);
      if (recovery.has(identity) && recovery.get(identity).minimum_macos >= platforms[architecture].minimum_macos) {
        reused.push(recovery.get(identity)); selected.push(context); continue;
      }
      // Resume fills holes in the requested release, without rebuilding already
      // published packs. Normal scheduled runs still apply full freshness checks.
      if (resumeRuns.length && previous && previous.minimum_macos >= platforms[architecture].minimum_macos &&
          phpReleaseMatches(previous, phpManifest)) continue;
      const reason = force ? 'forced rebuild' :
        previous ? freshnessReason(previous, repositories, phpManifest) : 'not published';
      if (!reason) continue;
      console.log(`Selected ${identity}: ${reason}`);
      include.push({ ...context, runner: platforms[architecture].build_runner });
      selected.push(context);
    }
  }
  return { include, reused, selected };
}
async function plan() {
  const versions = versionBatches(process.env.PHP_VERSIONS || '8.4').flat();
  if (versions.length !== 1) throw new Error('Select one PHP version per cache run; use update-extensions.yml to dispatch multiple versions separately');
  const { include, reused, selected } = await selectEntries({ versions });
  const buildsMatrix = buildMatrix(include), reuseGroups = reuseMatrix(reused), tests = testMatrix(selected);
  if ([buildsMatrix, reuseGroups, tests].some(matrix => matrix.include.length > 256)) throw new Error('Extension matrix exceeds Actions limit');
  const result = JSON.stringify(buildsMatrix);
  console.log(result);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT,
    `matrix=${result}\ncount=${include.length}\nreuse=${JSON.stringify(reuseGroups)}\nreuse-count=${reused.length}\n` +
    `selected-count=${selected.length}\nkeys=${JSON.stringify(selected.map(key))}\ntests=${JSON.stringify(tests)}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
    `${reused.length} completed packs reused on Ubuntu; ${include.length} missing/changed packs in ${buildsMatrix.include.length} native build jobs; ` +
    (process.env.PHP_DARWIN_FAST_REFRESH === 'true' ? 'Fast refresh: native compatibility tests deferred.\n' :
      `${tests.include.length} compatibility jobs, grouped by PHP version and runner.\n`));
}
function compatibilityMatrix(entries) {
  return testMatrix(entries);
}
function scan(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(item => {
    const file = path.join(directory, item.name);
    return item.isDirectory() ? scan(file) : [file];
  });
}
async function validatePublishRun(id, run = transferCommand, retry = retryPolicy()) {
  if (!/^[1-9][0-9]*$/.test(id || '')) throw new Error('Invalid source workflow run');
  const route = `repos/shivammathur/php-darwin/actions/runs/${id}`;
  const source = await githubJSON(route, { run, retry });
  const recovery = source.path === '.github/workflows/recover-extensions.yml';
  if (source.status !== 'completed' || source.head_branch !== 'main' ||
      source.head_repository?.full_name !== 'shivammathur/php-darwin' ||
      (!recovery && source.path !== '.github/workflows/cache-extensions.yml')) throw new Error('Untrusted extension source run');
  const jobs = await workflowJobs(route, source.run_attempt, { run, retry });
  if (recovery) {
    const plan = jobs.find(job => job.name === 'plan');
    const reuse = jobs.filter(job => job.name.startsWith('reuse ('));
    const tests = jobs.filter(job => /^Test PHP /.test(job.name) && job.conclusion !== 'skipped');
    const publication = jobs.find(job => job.name === 'publish');
    if (!plan || !reuse.length || [plan, ...reuse, ...tests].some(job => job.status !== 'completed' || job.conclusion !== 'success') ||
        !publication?.steps?.some(step => step.name === 'Verify the publication contains exactly the tested variants' && step.conclusion === 'success')) {
      throw new Error('Source recovery plan, archive reuse, compatibility and exact publication selection must pass');
    }
    console.log(`Validated recovery run ${id}: ${reuse.length} archive groups; retained compatibility evidence and exact publication selection passed`);
    return;
  }
  const builds = jobs.filter(job => /^(?:(imagick|mongodb|memcached) \/ PHP |Cache PHP |Reuse PHP )/.test(job.name) && job.conclusion !== 'skipped');
  const tests = jobs.filter(job => /^Test PHP /.test(job.name));
  const fast = process.env.PHP_DARWIN_FAST_REFRESH === 'true';
  if (!builds.length || (!fast && !tests.length) || [...builds, ...(fast ? [] : tests)].some(job => job.status !== 'completed' || job.conclusion !== 'success')) {
    throw new Error('Source extension builds and compatibility tests must all pass');
  }
  console.log(`Validated source run ${id}: ${builds.length} builds; ${fast ? 'native testing deferred' : `${tests.length} compatibility jobs passed`}`);
}
function publicationEntries(directory, selectedKeys) {
  const entries = scan(directory).filter(file => file.endsWith('.json')).flatMap(file => {
    const entry = validateEntry(JSON.parse(fs.readFileSync(file)));
    if (selectedKeys && !selectedKeys.includes(key(entry))) return [];
    if (entry.minimum_macos < platforms[entry.architecture].minimum_macos) throw new Error('Extension publication requires the current macOS baseline');
    const archive = path.join(path.dirname(file), entry.file);
    const bytes = fs.readFileSync(archive);
    if (digest(bytes) !== entry.sha256 || bytes.length !== entry.bytes) throw new Error('Invalid extension publish artifact');
    if (process.env.PHP_DARWIN_FAST_REFRESH !== 'true') {
      const report = JSON.parse(fs.readFileSync(path.join(path.dirname(file), 'validation.txt')));
      if (report.name !== entry.name || report.sha256 !== entry.sha256 ||
          report.php_preserved !== true || report.services_preserved !== true) throw new Error('Extension validation did not pass');
    }
    return [{ entry, archive, metadata: file }];
  });
  if (new Set(entries.map(({ entry }) => key(entry))).size !== entries.length) throw new Error('Invalid extension publish batch');
  if (selectedKeys && (new Set(selectedKeys).size !== selectedKeys.length || entries.length !== selectedKeys.length)) {
    throw new Error('Extension publish artifacts differ from the selected keys');
  }
  return entries.sort((a, b) => key(a.entry).localeCompare(key(b.entry)));
}
// Reuse the verified full archives for older bootstraps. The companion is
// addressed by digest in the same manifest, with no second lookup at install.
function prepareCompact(version, entries, directory) {
  if (!configuration.versions.includes(version) || entries.some(entry => validateEntry(entry).php_version !== version)) {
    throw new Error('Invalid extension repack selection');
  }
  fs.mkdirSync(directory, {recursive: true});
  const input = path.join(directory, 'sources.json');
  fs.writeFileSync(input, JSON.stringify(entries));
  if (entries.some(entry => entry.dependencies?.length)) {
    execFileSync('python3', [path.join(__dirname, 'repackage-installer.py'), version, directory, '--extensions', input],
      {stdio: 'inherit'});
  }
}
function compactEntry(directory, entry) {
  const descriptor = path.join(directory, entry.file + '.json');
  if (!fs.existsSync(descriptor)) return;
  const {file, sha256, bytes, release} = JSON.parse(fs.readFileSync(descriptor));
  const compact = validateEntry({...entry, file, sha256, bytes, release});
  if (release !== 'extensions-' + entry.php_version) throw new Error('Invalid compact archive release');
  const data = fs.readFileSync(path.join(directory, file));
  if (data.length !== bytes || digest(data) !== sha256) throw new Error('Invalid compact archive checksum/size');
  return compact;
}
async function attachCompact(directory, entries, transfer, cleanup) {
  const uploads = [];
  for (const entry of entries) {
    const companion = compactEntry(directory, entry);
    delete entry.compact;
    if (!companion) continue;
    const {file, sha256, bytes, release} = companion;
    uploads.push({entry, descriptor: {file, sha256, bytes, release}});
  }
  if (!uploads.length) return;
  const release = uploads[0].descriptor.release;
  await cleanup.capacity([...entries.filter(entry => entry.release === release).map(entry => entry.file),
    ...uploads.map(item => item.descriptor.file)], {pruneFirst: false});
  // Prime the release inventory once. Bound the remaining immutable uploads
  // and drain every in-flight transfer before staging can be cleaned up.
  async function upload({entry, descriptor}) {
    const archive = path.join(directory, descriptor.file);
    await transfer.github(archive, true, descriptor.release);
    await transfer.mirror(archive, true, descriptor.release);
    entry.compact = descriptor;
  }
  await upload(uploads.shift());
  while (uploads.length) {
    const results = await Promise.allSettled(uploads.splice(0, 4).map(upload));
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }
}
function mergeManifest(version, previous, next, {sourceRun, compact = false} = {}) {
  validateManifest(`extensions-${version}-manifest.json`, previous);
  const merged = new Map(previous.assets.map(entry => [key(entry), entry]));
  if (merged.size !== previous.assets.length) throw new Error('Duplicate published extension keys');
  const runs = {...previous.published_runs};
  if (sourceRun && !/^[1-9][0-9]*$/.test(sourceRun)) throw new Error('Invalid extension publication run');
  for (const entry of next) {
    const identity = key(validateEntry(entry));
    if (entry.php_version !== version) throw new Error('Extension publication version mismatch');
    if (compact) {
      // Repackaging changes only the companion of the exact tested archive.
      const original = merged.get(identity);
      if (original?.file !== entry.file) throw new Error(`Extension changed during repack: ${identity}`);
      merged.set(identity, {...original, compact: entry.compact});
      continue;
    }
    // Reruns keep the producer ID. They can fill gaps without rolling back
    // a newer publication of the same extension and runtime variant.
    if (sourceRun && runs[identity] && BigInt(runs[identity]) > BigInt(sourceRun)) continue;
    if (sourceRun) runs[identity] = sourceRun;
    merged.set(identity, entry);
  }
  return {schema: 1, assets: [...merged.values()].sort((a, b) => key(a).localeCompare(key(b))),
    ...(Object.keys(runs).length ? {published_runs: runs} : {})};
}
async function publish(directory, { run = transferCommand, retry = retryPolicy(), stage = 'all', selectedKeys,
  metadataEntries, expectedEntries, compactDirectory, installer = true } = {}) {
  if (!['all', 'prepare', 'upload', 'commit'].includes(stage)) throw new Error('Invalid publication stage');
  const entries = stage === 'commit' ? metadataEntries.map(value => ({entry: validateEntry(value)})) :
    publicationEntries(directory, selectedKeys);
  if (new Set(entries.map(({entry}) => key(entry))).size !== entries.length ||
      entries.some(({entry}) => entry.minimum_macos < platforms[entry.architecture].minimum_macos)) {
    throw new Error('Invalid extension publication metadata');
  }
  if (expectedEntries && JSON.stringify(entries.map(({entry}) => entry)) !== JSON.stringify(expectedEntries)) {
    throw new Error('Downloaded archives differ from the prepared publication');
  }
  const prepare = stage === 'all' || stage === 'prepare';
  const upload = stage === 'all' || stage === 'upload';
  const commit = stage === 'all' || stage === 'commit';
  // Recovery may outlive a PHP series or nightly API update. Reject its stale
  // packs before uploads, even when their earlier compatibility reports passed.
  if (stage !== 'commit') await validatePublishedPHP(entries.map(({ entry }) => entry), retry);
  const repo = 'shivammathur/php-darwin';
  const releases = [...new Set(['extensions', ...entries.map(({entry}) => entry.release || 'extensions'),
    ...entries.filter(({entry}) => entry.dependencies?.length).map(({entry}) => 'extensions-' + entry.php_version)])];
  const env = { ...process.env, AWS_ACCESS_KEY_ID: process.env.CF_R2_AWS_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY: process.env.CF_R2_AWS_SECRET_ACCESS_KEY, AWS_DEFAULT_REGION: 'auto',
    AWS_EC2_METADATA_DISABLED: 'true', AWS_MAX_ATTEMPTS: '1', AWS_REQUEST_CHECKSUM_CALCULATION: 'when_required',
    AWS_RESPONSE_CHECKSUM_VALIDATION: 'when_required' };
  if (!env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY || !process.env.CF_R2_AWS_S3_ENDPOINT) throw new Error('Cloudflare credentials are required');
  if (prepare) for (const release of releases) {
    const response = await retry('Inspect extension release', async () => {
      const result = await fetch(`https://api.github.com/repos/${repo}/releases/tags/${release}`, {
        headers: { Authorization: `Bearer ${process.env.GH_TOKEN}`, 'X-GitHub-Api-Version': '2022-11-28' },
        signal: AbortSignal.timeout(transferConfiguration.metadata.timeout * 1000),
      });
      await result.body?.cancel();
      if (!result.ok && result.status !== 404) throw httpError(result.status, 'Inspect extension release');
      return result;
    });
    if (response.status === 404 && entries.length) {
      await retry('Create extension release', async () => {
        try {
          await run('gh', ['release', 'create', release, '--repo', repo, '--title',
            release === 'extensions' ? 'Optional PHP extension caches' : `Optional PHP ${release.slice(11)} extension caches`,
            '--notes', '', '--latest=false']);
        } catch (error) {
          // A simultaneous publisher may have created the same release.
          const existing = await githubJSON(`repos/${repo}/releases/tags/${release}`, {run, retry});
          if (existing.tag_name !== release) throw error;
        }
      });
    } else if (!response.ok) throw new Error(`Cannot inspect extension release: HTTP ${response.status}`);
  }
  const staging = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || '/tmp', 'extension-release-'));
  const transfer = transfers({ directory: staging, env, endpoint: process.env.CF_R2_AWS_S3_ENDPOINT, run, retry });
  const cleanups = new Map(releases.map(release => [release,
    retention({ env, endpoint: process.env.CF_R2_AWS_S3_ENDPOINT, release, run, retry })]));
  const versions = [...new Set(entries.map(({entry}) => entry.php_version))];
  const publishedVersions = [], failedVersions = [];
  let failure;
  try {
    if (prepare && entries.length) for (const [release, cleanup] of cleanups) {
      await cleanup.capacity([
        ...entries.filter(({entry}) => (entry.release || 'extensions') === release).map(({entry}) => entry.file),
        ...(release === 'extensions' ? [...new Set(entries.map(({entry}) => `extensions-${entry.php_version}-manifest.json`)), 'install-extensions.cjs'] : []),
      ], {versions});
    }
    // Commit each PHP-version manifest only after every referenced archive is
    // uploaded and verified. A failure in another version must not
    // discard that progress. Permanent validation/authentication failures stop.
    if (upload || commit) for (const version of versions) {
      try {
        const selected = entries.filter(({ entry }) => entry.php_version === version);
        if (upload) for (const record of selected) {
          const {archive, entry} = record;
          await transfer.github(archive, true, entry.release);
          record.delivery = await transfer.mirror(archive, true, entry.release);
        }
        if (!commit) continue;
        const next = selected.map(({entry}) => ({...entry}));
        const directory = compactDirectory || path.join(staging, 'compact-' + version);
        if (!compactDirectory) prepareCompact(version, next, directory);
        await attachCompact(directory, next, transfer, cleanups.get('extensions-' + version));
        const manifest = path.join(staging, `extensions-${version}-manifest.json`);
        await transfer.publishMutable(manifest, async current => {
          const previous = current ? JSON.parse(current) : await readManifest(version, retry);
          const merged = mergeManifest(version, previous, next, {compact: Boolean(compactDirectory),
            sourceRun: process.env.EXTENSION_SOURCE_RUN || process.env.GITHUB_RUN_ID});
          await validatePublishedPHP(next, retry);
          return JSON.stringify(merged, null, 2) + '\n';
        });
        publishedVersions.push(version);
      } catch (error) {
        failedVersions.push({ php_version: version, error: error.message });
        console.error(`PHP ${version} publication incomplete; continuing independent versions: ${error.message}`);
      }
    }
    if (failedVersions.length) throw new Error(`Publication incomplete: ${failedVersions.map(item => `PHP ${item.php_version}: ${item.error}`).join('; ')}`);
    if (commit && installer) {
      await transfer.publishMutable(path.join(staging, 'install-extensions.cjs'), () => standaloneSource());
    }
  } catch (error) { failure = error.message; throw error; }
  finally {
    const retained = [...cleanups.values()].reduce((sum, cleanup) => ({
      github_deleted: sum.github_deleted + cleanup.report.github_deleted,
      cloudflare_deleted: sum.cloudflare_deleted + cleanup.report.cloudflare_deleted,
      warnings: [...sum.warnings, ...cleanup.report.warnings],
    }), {github_deleted: 0, cloudflare_deleted: 0, warnings: []});
    const report = { ...transfer.report, stage, retention: retained, archives: entries.length, published_versions: publishedVersions,
      remaining_versions: commit ? versions.filter(version => !publishedVersions.includes(version)) : [],
      failed_versions: failedVersions, success: !failure, ...(failure ? { failure } : {}) };
    // Individual read records are logged above and retained in the artifact;
    // avoid duplicating hundreds of them into one oversized summary log line.
    console.log(`Extension publication: ${JSON.stringify({ ...report, reads: undefined })}`);
    if (process.env.EXTENSION_PUBLISH_REPORT) fs.writeFileSync(process.env.EXTENSION_PUBLISH_REPORT, JSON.stringify(report, null, 2) + '\n');
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      `Extension publication (${stage}) ${failure ? 'failed' : 'succeeded'}. ${report.archives} ${process.env.PHP_DARWIN_FAST_REFRESH === 'true' ? 'packaged (native tests deferred)' : 'validated'} archives.\n\n` +
      `GitHub: ${report.github_reused} reused, ${report.github_uploaded} uploaded. ` +
      `Cloudflare: ${report.cloudflare_reused} reused, ${report.cloudflare_uploaded} uploaded.\n\n` +
      `Published PHP versions: ${publishedVersions.join(', ') || 'none'}.\n\n` +
      (failure ? 'Rerun the failed publish job to resume verified transfers; passing build and test jobs do not need to run again.\n' : ''));
    fs.rmSync(staging, { recursive: true, force: true });
  }
  return entries;
}
module.exports = { prepareCompact, compactEntry, attachCompact, unchanged, freshnessReason, publicationIdentity, readManifest, selectEntries, plan, publish, publicationEntries, compatibilityMatrix, versionBatches, dispatch, activeExtensionRuns, mergeManifest, validatePublishRun, validatePublishedPHP };
if (require.main === module) (async () => {
  if (process.argv[2] === 'compact') {
    const [, , , version, directory] = process.argv;
    if (!configuration.versions.includes(version)) throw new Error('Invalid PHP version');
    const {assets} = await readManifest(version);
    if (!assets.length) throw new Error('Missing extension release');
    await validatePublishedPHP(assets);
    prepareCompact(version, assets, directory);
  } else if (process.argv[2] === 'publish-compact') {
    const compactDirectory = process.argv[3];
    const metadataEntries = JSON.parse(fs.readFileSync(path.join(compactDirectory, 'sources.json')));
    await publish(undefined, {stage: 'commit', metadataEntries, compactDirectory});
  } else if (process.argv[2] === 'dispatch') await dispatch();
  else if (process.argv[2] === 'plan') await plan();
  else if (process.argv[2] === 'publish') await publish(process.argv[3]);
  else if (process.argv[2] === 'validate-publish-run') await validatePublishRun(process.argv[3]);
  else throw new Error('Usage: extension-packs.cjs plan|publish|compact|publish-compact|dispatch|validate-publish-run');
})().catch(error => { console.error(error); process.exitCode = 1; });
