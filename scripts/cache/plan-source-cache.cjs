const fs = require('node:fs');
const { ReleaseCache } = require('./source-bottle-releases.cjs');
const { releaseForFormula } = require('./source-cache-layout.cjs');
const mirror = require('./source-bottle-mirror.cjs');

// Only current, named releases receive new extension bottles. Check the two
// historical layouts once for the entire matrix. Unknown assets or unavailable
// metadata preserve the old per-bottle lookup, including opaque legacy keys.
async function partitionedExtensions(cache) {
  try {
    const shards = await cache.api('git/matching-refs/tags/cache-source-');
    if (!Array.isArray(shards) || shards.length) return false;
    const shared = await cache.release(false, 'cache');
    if (!shared) return false;
    const assets = await cache.assets(shared);
    return assets.every(asset => {
      const record = mirror.record(asset);
      return record && releaseForFormula(record.formula) === 'cache';
    });
  } catch (error) {
    cache.warn(`Keeping legacy extension lookups: ${error.message}`);
    return false;
  }
}

module.exports = { partitionedExtensions };

if (require.main === module) {
  partitionedExtensions(new ReleaseCache({ readOnly: true })).then(enabled => {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `partitioned=${enabled}\n`);
    console.log(`Search only named extension releases: ${enabled}`);
  });
}
