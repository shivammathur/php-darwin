const {origins, validateEntry} = require('../installer/install-extensions.cjs');
const {command, releaseAssets, retryPolicy, httpError} = require('./extension-transfers.cjs');

const configuration = require('../../conf/extension-packs.json');
const platforms = require('../../conf/platforms.json');
const packageConfig = require('../../conf/package.json');
const alternatives = values => values.map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
const archivePattern = new RegExp(`^(${alternatives(Object.keys(configuration.packs))})-(${alternatives(configuration.versions)})-(debug|release)-(nts|zts)-(${alternatives(Object.keys(platforms))})-[a-f0-9]{64}\\.tar\\.zst$`);
const manifestPattern = new RegExp(`^extensions-(${alternatives(configuration.versions)})-manifest\\.json$`);
// Match the producer artifacts' recovery window. An unreferenced archive may
// belong to a failed publication whose manifest has not committed yet.
const recoveryWindow = 7 * 24 * 60 * 60 * 1000;

function validateManifest(name, manifest) {
  const match = manifestPattern.exec(name);
  if (!match || manifest?.schema !== 1 || !Array.isArray(manifest.assets)) throw new Error('Invalid retention manifest');
  for (const entry of manifest.assets) {
    validateEntry(entry);
    if (entry.php_version !== match[1]) throw new Error('Retention manifest PHP version mismatch');
  }
  return manifest;
}

function staleArchives(assets, objects, manifests, retained = [], release) {
  const live = new Set(retained);
  for (const {name, manifest} of manifests) {
    for (const entry of validateManifest(name, manifest).assets) {
      if (!release || (entry.release || 'extensions') === release) live.add(entry.file);
      if (entry.compact && (!release || entry.compact.release === release)) {
        const {file, bytes, sha256, release: tag} = entry.compact;
        live.add(validateEntry({...entry, file, bytes, sha256, release: tag}).file);
      }
    }
  }
  return [...new Set([...assets.map(asset => asset.name), ...objects])]
    .filter(name => archivePattern.test(name) && !live.has(name)).sort();
}

function retention({env, endpoint, release = 'extensions', run = command, retry = retryPolicy(), fetcher = fetch, now = Date.now}) {
  if (release !== 'extensions' && !configuration.versions.some(version => release === `extensions-${version}`)) {
    throw new Error('Invalid extension retention release');
  }
  const route = `repos/${packageConfig.release_repository}/releases`;
  const aws = args => run('aws', ['--endpoint-url', endpoint, 's3api', ...args,
    '--bucket', packageConfig.artifact_bucket, '--cli-connect-timeout', '5', '--cli-read-timeout', '30'], {env});
  const report = {github_deleted: 0, cloudflare_deleted: 0, warnings: []};
  async function inventory(tag = release) {
    const assets = await releaseAssets(tag, {run, retry});
    const listing = await retry('List extension objects', async () =>
      JSON.parse(await aws(['list-objects-v2', '--prefix', `${tag}/`])));
    const modified = new Map((listing.Contents || []).map(object => [object.Key.slice(tag.length + 1), object.LastModified]));
    return {assets, objects: [...modified.keys()], modified};
  }
  async function prune(retained = [], version, retired = []) {
    const {assets, objects, modified} = await inventory();
    const central = release === 'extensions' ? {assets, objects} : await inventory('extensions');
    version ||= release === 'extensions' ? undefined : release.slice('extensions-'.length);
    const listed = new Map([[origins[0], new Set(central.assets.map(asset => asset.name))], [origins[1], new Set(central.objects)]]);
    const names = [...new Set([...central.assets.map(asset => asset.name), ...central.objects])].filter(name =>
      manifestPattern.test(name) && (!version || manifestPattern.exec(name)[1] === version));
    const manifests = [];
    // Read both commit points before deleting anything. A partial publication
    // may leave different manifests; every archive referenced by either lives.
    for (const name of names) {
      let found = false;
      for (const base of origins) {
        const manifest = await retry(`Read retention ${name}`, async () => {
          const response = await fetcher(`${base}/${name}?retention=${Date.now()}`, {signal: AbortSignal.timeout(30000), cache: 'no-store'});
          // An inventoried manifest returning 404 is unreadable, not absent.
          // Retry it and defer deletion if either commit point stays unknown.
          if (response.status === 404 && !listed.get(base).has(name)) { await response.body?.cancel(); return null; }
          if (!response.ok) { await response.body?.cancel(); throw httpError(response.status, 'Read retention manifest'); }
          return validateManifest(name, await response.json());
        });
        if (manifest) { manifests.push({name, manifest}); found = true; }
      }
      if (!found) throw new Error(`Cannot read existing manifest ${name}`);
    }
    const eligible = name => !version || archivePattern.exec(name)?.[2] === version;
    const byName = new Map(assets.map(asset => [asset.name, asset]));
    const cutoff = now() - recoveryWindow;
    const stale = staleArchives(assets.filter(asset => eligible(asset.name)), objects.filter(eligible), manifests, retained, release)
      .filter(name => {
        // Only a successful manifest replacement can retire an archive early.
        // For orphans, both origins must be old; unknown timestamps defer deletion.
        if (retired.includes(name)) return true;
        const dates = [];
        if (byName.has(name)) dates.push(Date.parse(byName.get(name).created_at));
        if (modified.has(name)) dates.push(Date.parse(modified.get(name)));
        return dates.length && dates.every(date => Number.isFinite(date) && date < cutoff);
      });
    for (const name of stale) {
      // R2 deletion is idempotent. Keep the GitHub inventory as a retry marker
      // until the corresponding object has also been removed.
      await retry(`Delete retired R2 object ${name}`, () => aws(['delete-object', '--key', `${release}/${name}`]));
      if (objects.includes(name)) report.cloudflare_deleted++;
      const asset = byName.get(name);
      if (asset) {
        await retry(`Delete retired GitHub asset ${name}`, () => run('gh', ['api', '--method', 'DELETE', `${route}/assets/${asset.id}`]));
        report.github_deleted++;
      }
    }
    return assets.filter(asset => !stale.includes(asset.name));
  }
  async function capacity(incoming, {versions, pruneFirst = true} = {}) {
    let assets;
    // Only the producer preflight can prune. Concurrent compact uploads and
    // manifest commits must never retire another worker's pending objects.
    try {
      if (pruneFirst) {
        if (release === 'extensions' && versions) {
          for (const version of versions) assets = await prune(incoming, version);
        } else assets = await prune(incoming);
      }
    } catch (error) {
      report.warnings.push(error.message);
      console.warn(`Extension retention deferred: ${error.message}`);
    }
    assets ||= await releaseAssets(release, {run, retry});
    const total = new Set([...assets.map(asset => asset.name), ...incoming]).size;
    if (total > 1000) throw new Error(`Extension release needs ${total} assets; cleanup must complete before uploading`);
  }
  return {prune, capacity, report};
}
module.exports = {staleArchives, retention, validateManifest};
