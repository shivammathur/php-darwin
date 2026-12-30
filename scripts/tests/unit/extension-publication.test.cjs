const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {digest, key} = require('../../installer/install-extensions.cjs');
const {publicationEntries} = require('../../release/extension-packs.cjs');
const {prepare, validatePlan, uploadReceipt, verifyReceipts, commit} = require('../../release/extension-publication.cjs');
const {fixture: r2Fixture, info} = require('../helpers/r2-fixture.cjs');

function fixture(t, groups, {flatten = false} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'extension-publication-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const directory = path.join(root, 'downloads'), output = path.join(root, 'plan.json');
  fs.mkdirSync(directory);
  const entries = [], artifacts = groups.map((group, index) => ({id: 100 + index, name: group.artifact, expired: false}));
  for (const group of groups) for (const value of group.entries) {
    const entry = {schema: 1, name: 'swoole', php_version: '8.4', php_semver: '8.4.26', php_src_commit: '',
      php_api: '20240924', architecture: 'x86_64', build: 'release', thread_safety: 'nts',
      minimum_macos: 15, inputs_sha256: 'b'.repeat(64), ...value};
    const bytes = Buffer.from(key(entry));
    Object.assign(entry, {sha256: digest(bytes), bytes: bytes.length});
    entry.file = `${key(entry)}-${entry.sha256}.tar.zst`;
    const folder = path.join(directory, ...(flatten ? [] : [group.artifact]), `extension-${key(entry)}`);
    fs.mkdirSync(folder, {recursive: true});
    fs.writeFileSync(path.join(folder, entry.file), bytes);
    fs.writeFileSync(path.join(folder, 'metadata.json'), JSON.stringify(entry));
    fs.writeFileSync(path.join(folder, 'validation.txt'), JSON.stringify({name: entry.name, sha256: entry.sha256,
      bytes: entry.bytes, php_preserved: true, services_preserved: true}));
    entries.push(entry);
  }
  // Only producer payloads participate in the download pattern, not their indexes,
  // compatibility reports, publication plans, or expired earlier attempts.
  artifacts.push({id: 200, name: 'extension-index-built-8.4-x86_64-release-nts'},
    {id: 201, name: 'compatibility-8.4-macos-15-intel'},
    {id: 202, name: 'extension-publication-plan'},
    {id: 203, name: 'extension-built-8.4-arm64-release-nts', expired: true});
  for (const [name, value] of Object.entries({SOURCE_RUN: '123', GITHUB_RUN_ID: '456',
    EXTENSION_RECOVERY_KEYS: JSON.stringify(entries.map(key)), PHP_DARWIN_FAST_REFRESH: 'false',
    GITHUB_OUTPUT: path.join(root, 'outputs'), EXTENSION_PUBLISH_REPORT: path.join(root, 'report.json'),
    GITHUB_STEP_SUMMARY: path.join(root, 'summary'), CF_R2_AWS_ACCESS_KEY_ID: 'fixture',
    CF_R2_AWS_SECRET_ACCESS_KEY: 'fixture', CF_R2_AWS_S3_ENDPOINT: 'https://fixture.invalid'})) {
    const previous = process.env[name]; process.env[name] = value;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  t.mock.method(console, 'log', () => {});
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/php-8.4-manifest.json')) return Response.json({schema: 1, php_version: '8.4',
      php_semver: '8.4.26', assets: entries});
    assert.match(url, /^https:\/\/api.github.com\/repos\/shivammathur\/php-darwin\/releases\/tags\/extensions$/);
    return new Response('', {status: 200});
  });
  const run = async (program, args) => {
    if (program === 'aws' && args.includes('list-objects-v2')) return '{"Contents":[]}';
    assert.equal(program, 'gh'); assert.equal(args[0], 'api');
    if (args.includes('repos/shivammathur/php-darwin/actions/runs/123/artifacts?per_page=100')) {
      return JSON.stringify([{artifacts}]);
    }
    if (args.some(arg => arg.endsWith('/releases/tags/extensions'))) return '{"id":1}';
    assert.ok(args.includes('repos/shivammathur/php-darwin/releases/1/assets?per_page=100'));
    return '[[]]';
  };
  return {root, directory, output, artifacts, entries,
    prepare: () => prepare(directory, output, {run, retry: async (_label, fn) => fn()})};
}

for (const flatten of [false, true]) {
  test(`single producer ${flatten ? 'flattened' : 'nested'} download preserves immutable shard ownership`, async t => {
    const f = fixture(t, [{artifact: 'extension-built-8.4-x86_64-release-nts', entries: [{}]}], {flatten});
    await f.prepare();
    const plan = validatePlan(JSON.parse(fs.readFileSync(f.output))), id = digest(fs.readFileSync(f.output));
    assert.equal(plan.source_run, '123'); assert.equal(plan.publication_run, '456');
    assert.deepEqual(plan.entries, f.entries);
    assert.deepEqual(plan.shards, [{id: '8.4-x86_64-release-nts', keys: f.entries.map(key), artifact_ids: '100'}]);
    // The upload worker may also receive a flattened single-ID download. Its
    // selected records and receipt must remain bound to the prepared metadata.
    const records = publicationEntries(f.directory, plan.shards[0].keys);
    assert.deepEqual(records.map(record => record.entry), plan.entries);
    const receipts = path.join(f.root, 'receipts'); fs.mkdirSync(receipts);
    records.forEach(record => { record.delivery = {etag: '"' + 'a'.repeat(32) + '"'}; });
    fs.writeFileSync(path.join(receipts, 'receipt.json'), JSON.stringify(uploadReceipt(plan, id, plan.shards[0], records)));
    assert.equal(verifyReceipts(plan, id, receipts).size, 1);
  });
}

test('one flattened reused artifact can serve multiple variant shards', async t => {
  const f = fixture(t, [{artifact: 'extension-reused-8.4-x86_64', entries: [{}, {build: 'debug'}]}], {flatten: true});
  await f.prepare();
  const plan = JSON.parse(fs.readFileSync(f.output));
  assert.equal(plan.shards.length, 2);
  assert.deepEqual(plan.shards.map(shard => shard.artifact_ids), ['100', '100']);
  for (const shard of plan.shards) assert.equal(publicationEntries(f.directory, shard.keys).length, 1);
});

test('multiple nested built and reused producers retain their exact artifact IDs', async t => {
  const f = fixture(t, [
    {artifact: 'extension-built-8.4-x86_64-release-nts', entries: [{}]},
    {artifact: 'extension-reused-8.4-x86_64', entries: [{name: 'redis'}, {build: 'debug'}]},
  ]);
  await f.prepare();
  const plan = JSON.parse(fs.readFileSync(f.output));
  assert.equal(plan.shards.find(shard => shard.id === '8.4-x86_64-release-nts').artifact_ids, '100,101');
  assert.equal(plan.shards.find(shard => shard.id === '8.4-x86_64-debug-nts').artifact_ids, '101');
});

for (const problem of ['missing', 'expired', 'ambiguous', 'duplicate', 'invalid ID', 'unexpected directory']) {
  test(`flattened download rejects ${problem} ownership`, async t => {
    const f = fixture(t, [{artifact: 'extension-built-8.4-x86_64-release-nts', entries: [{}]}], {flatten: true});
    if (problem === 'missing') f.artifacts.shift();
    if (problem === 'expired') f.artifacts[0].expired = true;
    if (problem === 'ambiguous') f.artifacts.push({id: 101, name: 'extension-reused-8.4-x86_64'});
    if (problem === 'duplicate') f.artifacts.push({...f.artifacts[0], id: 101});
    if (problem === 'invalid ID') f.artifacts[0].id = 0;
    if (problem === 'unexpected directory') fs.renameSync(path.join(f.directory, `extension-${key(f.entries[0])}`),
      path.join(f.directory, 'unexpected'));
    await assert.rejects(f.prepare(), /Missing or ambiguous source artifact/);
    assert.equal(fs.existsSync(f.output), false);
  });
}

async function commitFixture(t) {
  const f = fixture(t, [
    {artifact: 'extension-built-8.4-x86_64-release-nts', entries: [{}, {name: 'redis'}]},
    {artifact: 'extension-built-8.4-x86_64-debug-nts', entries: [{build: 'debug'}]},
  ]);
  await f.prepare();
  const plan = JSON.parse(fs.readFileSync(f.output)), id = digest(fs.readFileSync(f.output));
  const previous = process.env.PUBLICATION_PLAN_ID; process.env.PUBLICATION_PLAN_ID = id;
  t.after(() => { if (previous === undefined) delete process.env.PUBLICATION_PLAN_ID; else process.env.PUBLICATION_PLAN_ID = previous; });
  const receipts = path.join(f.root, 'receipts'); fs.mkdirSync(receipts);
  const records = publicationEntries(f.directory);
  const origin = r2Fixture(), assets = new Map(), uploads = [], downloads = [];
  for (const record of records) {
    const bytes = fs.readFileSync(record.archive), entry = record.entry;
    origin.objects.set('extensions/' + entry.file, bytes);
    assets.set(entry.file, {name: entry.file, size: bytes.length, digest: `sha256:${entry.sha256}`, id: assets.size + 1});
    record.delivery = {etag: info(bytes).ETag};
  }
  for (const shard of plan.shards) fs.writeFileSync(path.join(receipts, shard.id + '.json'),
    JSON.stringify(uploadReceipt(plan, id, shard, records)));
  const run = async (program, args, options) => {
    if (program === 'gh') {
      if (args[0] === 'api') return JSON.stringify(args.includes('--paginate') ? [[...assets.values()]] : {id: 1});
      assert.equal(args[1], 'upload');
      const file = args[3], bytes = fs.readFileSync(file), name = path.basename(file);
      uploads.push(name);
      assets.set(name, {name, id: assets.size + 1, size: bytes.length, digest: `sha256:${digest(bytes)}`});
      return '';
    }
    if (program === 'aws') {
      if (args.includes('list-objects-v2')) return JSON.stringify({Contents: [...origin.objects.keys()].map(Key => ({Key}))});
      return origin.run(program, args, options);
    }
    assert.equal(program, 'curl');
    const url = new URL(args.at(-1)), name = path.basename(url.pathname);
    const bytes = url.hostname === 'github.com' ? Buffer.from('conflicting immutable bytes') : origin.objects.get('extensions/' + name);
    assert.ok(bytes, name);
    fs.writeFileSync(args[args.indexOf('--output') + 1], bytes);
    return '200';
  };
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/php-8.4-manifest.json')) return Response.json({schema: 1, php_version: '8.4', php_semver: '8.4.26', assets: plan.entries});
    assert.match(url, /extensions-8\.4-manifest\.json/);
    return Response.json(origin.objects.has('extensions/extensions-8.4-manifest.json') ?
      JSON.parse(origin.objects.get('extensions/extensions-8.4-manifest.json')) : {schema: 1, assets: []});
  });
  const download = async ({artifact_id}, directory) => {
    downloads.push(artifact_id);
    const artifact = f.artifacts.find(artifact => artifact.id === artifact_id);
    assert.ok(artifact, 'Only original plan artifact IDs may be downloaded');
    fs.cpSync(path.join(f.directory, artifact.name), directory, {recursive: true});
  };
  return {...f, plan, receipts, records, origin, assets, uploads, downloads, run, download,
    commit: (options = {}) => commit(f.output, receipts, {run, download, retry: async (_label, fn) => fn(), ...options})};
}

test('commit-only reruns restore deleted uploads on either origin and reuse healthy archives', async t => {
  const f = await commitFixture(t);
  const missingGitHub = f.records.find(record => record.entry.name === 'redis').entry;
  const missingR2 = f.records.find(record => record.entry.name === 'swoole' && record.entry.build === 'release').entry;
  f.assets.delete(missingGitHub.file);
  f.origin.objects.delete('extensions/' + missingR2.file);
  await f.commit();
  assert.deepEqual(f.downloads, [100], 'Shared producer artifact is downloaded once');
  assert.deepEqual(f.uploads, [missingGitHub.file, 'extensions-8.4-manifest.json', 'install-extensions.cjs']);
  assert.deepEqual(f.origin.calls.filter(call => call.operation === 'put-object').map(call => call.key),
    ['extensions/' + missingR2.file, 'extensions/extensions-8.4-manifest.json', 'extensions/install-extensions.cjs']);
  const published = JSON.parse(f.origin.objects.get('extensions/extensions-8.4-manifest.json'));
  assert.deepEqual(published.assets, f.plan.entries);
  f.downloads.length = 0;
  await f.commit();
  assert.deepEqual(f.downloads, [], 'A healthy rerun needs no producer downloads');
});

test('recovery rechecks delivered archives before committing and a later retry resumes', async t => {
  const f = await commitFixture(t), entry = f.records[0].entry;
  f.assets.delete(entry.file);
  await assert.rejects(f.commit({run: async (program, args, options) => {
    const result = await f.run(program, args, options);
    if (program === 'gh' && args[1] === 'upload') f.assets.delete(entry.file);
    return result;
  }}), /Uploaded archives are missing or changed/);
  assert.equal(f.origin.objects.has('extensions/extensions-8.4-manifest.json'), false);
  await f.commit();
  assert.deepEqual(JSON.parse(f.origin.objects.get('extensions/extensions-8.4-manifest.json')).assets, f.plan.entries);
});

for (const failure of ['expired artifact', 'archive corruption', 'changed metadata', 'failed native report', 'missing receipt', 'origin unavailable', 'conflicting GitHub asset']) {
  test(`recovery rejects ${failure} before changing manifests`, async t => {
    const f = await commitFixture(t), record = f.records[0];
    f.assets.delete(record.entry.file);
    if (failure === 'archive corruption') fs.writeFileSync(record.archive, 'corrupt');
    if (failure === 'changed metadata') fs.writeFileSync(record.metadata, JSON.stringify({...record.entry, inputs_sha256: 'c'.repeat(64)}));
    if (failure === 'failed native report') fs.writeFileSync(path.join(path.dirname(record.metadata), 'validation.txt'), '{}');
    if (failure === 'missing receipt') fs.rmSync(path.join(f.receipts, fs.readdirSync(f.receipts)[0]));
    if (failure === 'origin unavailable') f.assets.set(record.entry.file, {name: record.entry.file, size: record.entry.bytes, digest: `sha256:${record.entry.sha256}`});
    if (failure === 'conflicting GitHub asset') f.assets.set(record.entry.file, {name: record.entry.file, size: 1, digest: 'sha256:' + 'c'.repeat(64)});
    const options = failure === 'expired artifact' ? {download: async () => { throw new Error('Artifact expired'); }} :
      failure === 'origin unavailable' ? {run: async (program, args, options) => {
        if (args.includes('head-object')) throw new Error('Access denied');
        return f.run(program, args, options);
      }} : {};
    await assert.rejects(f.commit(options));
    assert.ok(f.uploads.every(name => !name.endsWith('manifest.json')));
    assert.equal(f.origin.objects.has('extensions/extensions-8.4-manifest.json'), false);
    if (['missing receipt', 'origin unavailable'].includes(failure)) assert.deepEqual(f.downloads, []);
  });
}

test('one verified variant commits without sibling receipts and a later commit preserves it', async t => {
  const f = await commitFixture(t);
  const [first, second] = f.plan.shards;
  const receipt = shard => path.join(f.receipts, shard.id + '.json');
  const deferred = fs.readFileSync(receipt(second));
  fs.rmSync(receipt(second));
  await assert.rejects(f.commit({selectedShard: 'unknown'}), /Unknown extension commit shard/);
  await assert.rejects(f.commit({selectedShard: second.id}), /receipt/);
  await f.commit({selectedShard: first.id});
  const read = () => JSON.parse(f.origin.objects.get('extensions/extensions-8.4-manifest.json'));
  assert.deepEqual(read().assets.map(key), first.keys);
  fs.rmSync(receipt(first));
  fs.writeFileSync(receipt(second), deferred);
  await f.commit({selectedShard: second.id});
  assert.deepEqual(read().assets, f.plan.entries);
  assert.deepEqual(f.downloads, []);
  assert.equal(f.uploads.filter(name => name === 'install-extensions.cjs').length, 1);
});
