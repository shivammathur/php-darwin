const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {activate, digest, inspectTree, key, linkKegs, prefetch, sharedKegs} = require('../../installer/install-extensions.cjs');
const {attachCompact} = require('../../release/extension-packs.cjs');
const {staleArchives} = require('../../release/extension-retention.cjs');

const context = {php_version: '8.5', architecture: 'arm64', thread_safety: 'nts', build: 'release'};
const base = {...context, php_semver: '8.5.1'};
const release = 'extensions-8.5';
function setup(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'compact-')));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const full = {...base, name: 'mongodb', schema: 1, php_api: '20250925', minimum_macos: 15,
    inputs_sha256: digest('metadata'), bytes: 4, sha256: digest('full')};
  full.file = `${key(full)}-${full.sha256}.tar.zst`;
  const compact = {sha256: digest('new'), bytes: 3, release, file: `${key(full)}-${digest('new')}.tar.zst`};
  return {dir, full, compact};
}
test('one manifest and one authenticated archive for either installer, even with a shared dependency', async t => {
  const {dir, full, compact} = setup(t);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(url);
    if (url.endsWith('-manifest.json')) return Response.json({schema: 1, assets: [{...full, compact}]});
    return new Response(url.endsWith(full.file) ? 'full' : 'new');
  });
  for (const enabled of [false, true]) {
    assert.deepEqual(await prefetch(dir, context, ['mongodb'], {compact: enabled, prepare: async () => {}}), ['mongodb']);
    assert.equal(requests.length, 2);
    assert.ok(requests[1].endsWith('/' + (enabled ? compact.file : full.file)));
    requests.length = 0;
  }
  fs.writeFileSync(path.join(dir, 'requested.txt'), 'mongodb');
  const tries = [];
  const activated = await activate(dir, base, '/opt/homebrew/etc/php/8.5/conf.d', {
    installPack(root, name) {
      const selected = JSON.parse(fs.readFileSync(path.join(root, name + '.json')));
      tries.push(selected.sha256);
      if (selected.fallback) throw new Error('PHP revision changed');
    },
    enablePack() {}
  });
  assert.deepEqual(activated, ['mongodb']);
  assert.deepEqual(tries, [compact.sha256, full.sha256]);
  assert.equal(requests.length, 1);
  assert.ok(requests[0].endsWith('/' + full.file));
});
test('external links require the exact installed PHP keg, receipt and a real private parent', t => {
  const {dir} = setup(t);
  const keg = 'openssl@4/4.1.1';
  const metadata = {php_kegs: [keg]};
  const target = path.join(dir, 'Cellar', keg);
  const root = path.join(dir, 'private');
  const targets = ['../Cellar/' + keg];
  fs.mkdirSync(target, {recursive: true});
  fs.mkdirSync(root);
  assert.throws(() => sharedKegs(metadata, dir, ['../Cellar/openssl@4/4.1.0']), /Unavailable/);
  assert.throws(() => sharedKegs(metadata, dir, targets));
  fs.writeFileSync(path.join(target, 'INSTALL_RECEIPT.json'), '{}');
  const links = sharedKegs(metadata, dir, targets);
  fs.symlinkSync(target, path.join(root, 'kegs'));
  assert.throws(() => linkKegs(root, links, false), /Unsafe/);
  fs.unlinkSync(path.join(root, 'kegs'));
  linkKegs(root, links, false);
  assert.throws(() => inspectTree(root), /Unsafe/);
  inspectTree(root, links);
  linkKegs(root, links, true);
  const link = path.join(root, 'kegs', keg);
  fs.unlinkSync(link);
  fs.symlinkSync(dir, link);
  assert.throws(() => linkKegs(root, links, true), /changed/);
  assert.throws(() => inspectTree(root, links), /Unsafe/);
  assert.throws(() => sharedKegs({php_kegs: ['../opt']}, dir, ['../Cellar/../opt']), /Unavailable/);
});
test('verify companion bytes and both deliveries before advertising, retain both referenced archives', async t => {
  const {dir, full, compact} = setup(t);
  fs.writeFileSync(path.join(dir, full.file + '.json'), JSON.stringify(compact));
  const file = path.join(dir, compact.file);
  const calls = [];
  const transfer = {
    github: async (...args) => calls.push(args),
    mirror: async () => { throw new Error('unavailable'); }
  };
  const cleanup = {capacity: async files => assert.deepEqual(files, [compact.file])};
  fs.writeFileSync(file, 'bad');
  await assert.rejects(attachCompact(dir, [full], transfer, cleanup), /checksum/);
  assert.deepEqual(calls, []);
  fs.writeFileSync(file, 'new');
  await assert.rejects(attachCompact(dir, [full], transfer, cleanup), /unavailable/);
  assert.equal(full.compact, undefined);
  transfer.mirror = transfer.github;
  await attachCompact(dir, [full], transfer, cleanup);
  assert.deepEqual(calls.slice(-2), [[file, true, release], [file, true, release]]);
  assert.deepEqual(full.compact, compact);
  const manifests = [{name: release + '-manifest.json', manifest: {schema: 1, assets: [full]}}];
  assert.deepEqual(staleArchives([], [compact.file], manifests, [], release), []);
  assert.deepEqual(staleArchives([], [full.file], manifests, [], 'extensions'), []);
});
