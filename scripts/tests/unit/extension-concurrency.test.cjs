const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {digest, key} = require('../../installer/install-extensions.cjs');
const {activeExtensionRuns, mergeManifest} = require('../../release/extension-packs.cjs');
const {transfers, releaseAssets, retryPolicy} = require('../../release/extension-transfers.cjs');
const {fixture, info} = require('../helpers/r2-fixture.cjs');

function entry(i, content = String(i)) {
  const record = {schema: 1, name: 'imagick', php_version: '8.5', php_api: '20250925',
    architecture: i & 1 ? 'arm64' : 'x86_64', build: i & 2 ? 'debug' : 'release',
    thread_safety: i & 4 ? 'zts' : 'nts', release: 'extensions-8.5',
    inputs_sha256: digest(content), sha256: digest(content), bytes: content.length, minimum_macos: 15};
  return {...record, file: `${key(record)}-${record.sha256}.tar.zst`};
}

test('retries can fill missing variants without replacing newer entries or attaching stale compact packs', () => {
  const old = entry(1), updated = entry(1, 'updated'), extra = entry(3);
  const first = mergeManifest('8.5', {schema: 1, assets: [old]}, [updated], {sourceRun: '101'});
  const merged = mergeManifest('8.5', first, [old, extra], {sourceRun: '99'});
  assert.deepEqual(merged.assets.find(item => key(item) === key(updated)), updated);
  assert.deepEqual(merged.published_runs, {[key(updated)]: '101', [key(extra)]: '99'});
  assert.throws(() => mergeManifest('8.5', merged, [old], {compact: true}), /changed during repack/);
  assert.throws(() => mergeManifest('8.5', {...merged, assets: [old, old]}, [extra]), /Duplicate/);
  assert.throws(() => mergeManifest('8.6', first, [extra]), /mismatch/);
});

test('recent inventory catches a retry that moved between status queries', async () => {
  const runs = await activeExtensionRuns(async args => {
    const status = new URL('https://api.github.com/' + args.at(-1)).searchParams.get('status');
    return JSON.stringify(status ? [{workflow_runs: status === 'pending' ?
      [{id: 1, status}, {id: 2, status}] : []}] : {workflow_runs: [{id: 2, status: 'completed'}, {id: 3, status: 'queued'}]});
  });
  assert.deepEqual(runs.map(run => run.id), [1, 3]);
});

test('release inventory does not paginate a second time when the tag contains assets', async () => {
  const assets = Array.from({length: 599}, (_, id) => ({id}));
  let calls = 0;
  const run = async () => { calls++; return JSON.stringify({id: 1, assets}); };
  assert.deepEqual(await releaseAssets('extensions', {run}), assets);
  assert.equal(calls, 1);
});

test('eight simultaneous variants converge on both origins even when the first GitHub write finishes last',
  {timeout: 20000}, async t => {
    t.mock.method(console, 'log', () => {});
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'parallel-publish-'));
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    const origin = fixture(), name = 'extensions-8.5-manifest.json', object = 'extensions/' + name;
    let github, assetId = 0, conflicts = 0, commits = 0, first = true, resumeFirst, releaseWrites;
    const blocked = new Promise(resolve => { resumeFirst = resolve; });
    const ready = new Promise(resolve => { releaseWrites = resolve; });
    let writes = 0;
    const run = async (program, args, options) => {
      if (program === 'aws') {
        if (args.includes('put-object')) {
          if (++writes === 8) releaseWrites();
          await ready;
          const bytes = origin.objects.get(object);
          const flag = args.includes('--if-none-match') ? '--if-none-match' : '--if-match';
          assert.ok(args.includes(flag));
          const expected = args[args.indexOf(flag) + 1];
          if (flag === '--if-none-match' ? bytes || expected !== '*' : !bytes || info(bytes).ETag !== expected) {
            conflicts++;
            throw new Error('(PreconditionFailed) when calling the PutObject operation');
          }
          commits++;
        }
        return origin.run(program, args, options);
      }
      if (program === 'curl') {
        fs.writeFileSync(args[args.indexOf('--output') + 1], origin.objects.get(object));
        return '200';
      }
      assert.equal(program, 'gh');
      if (args.includes('DELETE')) {
        if (!github || !args.at(-1).endsWith('/' + assetId)) throw new Error('HTTP 404');
        github = undefined;
        return '';
      }
      if (args[0] === 'api') return JSON.stringify({id: 1,
        assets: github ? [{id: assetId, name, size: github.length, digest: 'sha256:' + digest(github)}] : []});
      assert.ok(!args.includes('--clobber'));
      const next = fs.readFileSync(args[3]);
      if (first) { first = false; await blocked; }
      else if (JSON.parse(next).assets.length === 8) resumeFirst();
      // The first upload was accepted before it stalled. Simulate its
      // delayed visibility even if several siblings have since finished.
      assetId++;
      github = next;
      return '';
    };
    const jobs = Array.from({length: 8}, async (_, i) => {
      const directory = path.join(root, String(i));
      fs.mkdirSync(directory);
      const retry = retryPolicy({wait: async () => {}});
      const transfer = transfers({directory, run, env: {}, endpoint: 'https://fixture.invalid', retry, cloudflareRetry: retry});
      await transfer.publishMutable(path.join(directory, name), async previous => {
        const manifest = previous ? JSON.parse(previous) : {schema: 1, assets: []};
        return JSON.stringify(mergeManifest('8.5', manifest, [entry(i)], {sourceRun: '100'}));
      });
    });
    await Promise.all(jobs);
    assert.equal(commits, 8);
    assert.ok(conflicts > 0);
    assert.deepEqual(github, origin.objects.get(object));
    assert.deepEqual(JSON.parse(github).assets.map(key), Array.from({length: 8}, (_, i) => key(entry(i))).sort());
  });

test('a concurrent upload on the last 404 is accepted only for the exact committed bytes', async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'parallel-confirm-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const name = 'extensions-8.5-manifest.json', object = 'extensions/' + name;
  for (const result of ['same', 'different', 'starter', 'missing']) {
    const origin = fixture(), bytes = Buffer.from('new');
    let uploads = 0, deletes = 0, remote = Buffer.from('old');
    const run = async (program, args, options) => {
      if (program === 'aws') return origin.run(program, args, options);
      if (program === 'curl') {
        fs.writeFileSync(args[args.indexOf('--output') + 1], origin.objects.get(object));
        return '200';
      }
      if (args.includes('DELETE')) {
        assert.equal(args.at(-1), 'repos/shivammathur/php-darwin/releases/assets/42');
        remote = undefined;
        deletes++;
        return '';
      }
      if (args[0] === 'api') return JSON.stringify({id: 1, assets: remote ? [{
        id: 42, name, size: remote.length, digest: 'sha256:' + digest(remote),
        state: uploads === 3 && result === 'starter' ? 'starter' : 'uploaded',
      }] : []});
      assert.equal(args[1], 'upload');
      assert.ok(!args.includes('--clobber'));
      if (++uploads === 3 && result !== 'missing') remote = result === 'different' ? Buffer.from('bad') : bytes;
      throw new Error('HTTP 404: Not Found');
    };
    const retry = retryPolicy({wait: async () => {}});
    const transfer = transfers({directory, run, env: {}, endpoint: 'https://fixture.invalid', retry, cloudflareRetry: retry});
    const published = transfer.publishMutable(path.join(directory, name), () => bytes);
    if (result === 'same') {
      await published;
      assert.equal(transfer.report.github_reused, 1);
    } else await assert.rejects(published, /GitHub publication failed/);
    assert.equal(uploads, 3);
    assert.equal(deletes, 1);
    assert.deepEqual(origin.objects.get(object), bytes);
  }
});

test('a superseded snapshot cannot remove the current GitHub asset during a retry', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'parallel-retry-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const origin = fixture(), name = 'extensions-8.5-manifest.json', key = 'extensions/' + name;
  const current = Buffer.from('latest');
  let uploads = 0, deletes = 0;
  const run = async (program, args, options) => {
    if (program === 'aws') return origin.run(program, args, options);
    if (program === 'curl') {
      fs.writeFileSync(args[args.indexOf('--output') + 1], origin.objects.get(key));
      return '200';
    }
    if (args.includes('DELETE')) { deletes++; throw new Error('Must not delete a new asset'); }
    if (args[0] === 'api') return JSON.stringify({id: 1, assets: uploads ? [
      {name, id: 30, size: current.length, digest: 'sha256:' + digest(current)}] : []});
    uploads++;
    origin.objects.set(key, current);
    throw new Error('HTTP 422 duplicate');
  };
  const retry = retryPolicy({wait: async () => {}});
  const transfer = transfers({directory, run, env: {}, endpoint: 'https://fixture.invalid', retry, cloudflareRetry: retry});
  await transfer.publishMutable(path.join(directory, name), () => 'old');
  assert.equal(uploads, 1);
  assert.equal(deletes, 0);
  assert.equal(transfer.report.github_reused, 1);
});

test('active GitHub uploads are never removed while replacing a manifest', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'parallel-starter-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const origin = fixture(), name = 'extensions-8.5-manifest.json', bytes = Buffer.from('published');
  let reads = 0, mutations = 0;
  const run = async (program, args, options) => {
    if (program === 'aws') return origin.run(program, args, options);
    if (program === 'curl') {
      fs.writeFileSync(args[args.indexOf('--output') + 1], bytes);
      return '200';
    }
    if (args[0] !== 'api' || args.includes('DELETE')) { mutations++; throw new Error('Unexpected write'); }
    const asset = ++reads === 1 ? {id: 3, name, state: 'starter', created_at: new Date().toISOString(), size: 0} :
      {id: 3, name, state: 'uploaded', size: bytes.length, digest: 'sha256:' + digest(bytes)};
    return JSON.stringify({id: 1, assets: [asset]});
  };
  const retry = retryPolicy({wait: async () => {}});
  const transfer = transfers({directory, run, env: {}, endpoint: 'https://fixture.invalid', retry, cloudflareRetry: retry});
  await transfer.publishMutable(path.join(directory, name), () => bytes);
  assert.equal(mutations, 0);
  assert.equal(reads, 2);
  assert.equal(transfer.report.github_reused, 1);
});
