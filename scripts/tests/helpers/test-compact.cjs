// Validate each Linux-repacked companion against the PHP installed by the
// native test. Deliberately withhold all legacy archives and caller fallback.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {activate} = require('../../installer/install-extensions.cjs');
const {compactEntry} = require('../../release/extension-packs.cjs');
const [directory, metadata, scanDirectory] = process.argv.slice(2);
const base = JSON.parse(fs.readFileSync(metadata));
const entries = JSON.parse(fs.readFileSync(path.join(directory, 'sources.json')));
const requested = [];
for (const entry of entries) {
  if (!['architecture', 'php_version', 'build', 'thread_safety'].every(k => entry[k] === base[k])) continue;
  const pack = compactEntry(directory, entry);
  if (!pack) continue;
  fs.writeFileSync(path.join(directory, pack.name + '.json'), JSON.stringify(pack));
  requested.push(pack.name);
}
fs.writeFileSync(path.join(directory, 'requested.txt'), requested.join('\n'));
(async () => {
  assert.deepEqual(await activate(directory, base, scanDirectory), requested);
  console.log('Verified compact extension packs:', requested.join(', '));
})().catch(error => { console.error(error); process.exitCode = 1; });
