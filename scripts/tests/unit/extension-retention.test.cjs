const {test} = require('node:test');
const assert = require('node:assert/strict');
const {staleArchives, retention} = require('../../release/extension-retention.cjs');
const {key, origins} = require('../../installer/install-extensions.cjs');
const {retryPolicy} = require('../../release/extension-transfers.cjs');

function entry(hash, version = '8.5', arch = 'arm64') {
  const value = {schema: 1, name: 'imagick', php_version: version, architecture: arch,
    build: 'release', thread_safety: 'nts', sha256: hash.repeat(64), inputs_sha256: 'a'.repeat(64),
    bytes: 1, php_api: '20250925', minimum_macos: 15};
  value.file = `${key(value)}-${value.sha256}.tar.zst`; return value;
}
const manifest = (...assets) => ({schema: 1, assets});
const oldDate = '2000-01-01T00:00:00Z';
test('partitioned retention reads both central manifests and deletes only unreferenced assets in its own release', async () => {
  const release = 'extensions-8.5', name = 'extensions-8.5-manifest.json', writes = [];
  const old = {...entry('a'), release}, next = {...entry('b'), release}, orphan = {...entry('c'), release};
  const legacy = entry('d');
  const assets = [old, next, orphan].map((e, i) => ({name: e.file, id: i + 2, created_at: oldDate}));
  const run = async (program, args) => {
    if (args.includes('DELETE') || args.includes('delete-object')) {writes.push([program, ...args]); return '';}
    if (program === 'gh') {
      if (args.includes('--paginate')) return JSON.stringify([args.at(-1).includes('/10/') ? assets : [{name, id: 99}, {name: legacy.file, id: 98}]]);
      return JSON.stringify({id: args.at(-1).endsWith('/' + release) ? 10 : 11});
    }
    const tag = args[args.indexOf('--prefix') + 1];
    return JSON.stringify({Contents: (tag === release + '/' ? assets : [{name}, {name: legacy.file}]).map(asset => ({Key: tag + asset.name, LastModified: oldDate}))});
  };
  const cleanup = retention({env: {}, endpoint: 'https://example.invalid', release, run,
    fetcher: async url => {
      assert.ok(origins.some(origin => url.startsWith(origin + '/' + name)));
      return Response.json(manifest(legacy, url.startsWith(origins[0]) ? old : next));
    }});
  await cleanup.prune();
  assert.equal(cleanup.report.github_deleted, 1);
  assert.ok(writes[0].includes(release + '/' + orphan.file));
  assert.equal(writes[1].at(-1), 'repos/shivammathur/php-darwin/releases/assets/4');
  assert.ok(writes.every(call => !call.includes('extensions/' + legacy.file)));
});

function inventoryFixture({missingOrigin} = {}) {
  const old = entry('a'), next = entry('b'), orphan = entry('c');
  const name = 'extensions-8.5-manifest.json', writes = [];
  const assets = [{name, id: 1}, ...[old, next, orphan].map((item, index) => ({name: item.file, id: index + 2, created_at: oldDate}))];
  return {old, next, orphan, name, writes, run: async (program, args) => {
    if (args.includes('DELETE') || args.includes('delete-object')) { writes.push([program, ...args]); return ''; }
    if (program === 'gh') return JSON.stringify(args.includes('--paginate') ?
      [assets.filter(asset => missingOrigin !== origins[0] || asset.name !== name)] : {id: 10});
    return JSON.stringify({Contents: assets.filter(asset => missingOrigin !== origins[1] || asset.name !== name)
      .map(asset => ({Key: 'extensions/' + asset.name, LastModified: oldDate}))});
  }};
}

test('an inventoried manifest must be read on both origins before any archives are retired', async () => {
  for (const failedOrigin of origins) for (const recover of [true, false]) {
    const f = inventoryFixture(), waits = [];
    let failedReads = 0;
    const cleanup = retention({env: {}, endpoint: 'https://example.invalid', run: f.run,
      retry: retryPolicy({wait: async ms => waits.push(ms)}), fetcher: async url => {
        if (url.startsWith(failedOrigin) && (++failedReads < 3 || !recover)) return new Response('', {status: 404});
        return Response.json(manifest(url.startsWith(origins[0]) ? f.old : f.next));
      }});
    if (recover) {
      await cleanup.prune();
      assert.deepEqual(f.writes.map(args => args[0]), ['aws', 'gh']);
      assert.ok(f.writes[0].includes('extensions/' + f.orphan.file));
      assert.equal(f.writes[1].at(-1), 'repos/shivammathur/php-darwin/releases/assets/4');
    } else {
      await assert.rejects(cleanup.prune(), /HTTP 404/);
      assert.deepEqual(f.writes, []);
    }
    assert.equal(failedReads, 3);
    assert.deepEqual(waits, [1000, 2000]);
  }
});

test('a manifest absent from an origin inventory may return 404 without blocking cleanup', async () => {
  for (const missingOrigin of origins) {
    const f = inventoryFixture({missingOrigin}), waits = [];
    let missingReads = 0;
    const cleanup = retention({env: {}, endpoint: 'https://example.invalid', run: f.run,
      retry: retryPolicy({wait: async ms => waits.push(ms)}), fetcher: async url => {
        if (url.startsWith(missingOrigin)) { missingReads++; return new Response('', {status: 404}); }
        return Response.json(manifest(f.old, f.next));
      }});
    await cleanup.prune();
    assert.equal(missingReads, 1);
    assert.deepEqual(waits, []);
    assert.equal(cleanup.report.github_deleted, 1);
    assert.ok(f.writes[0].includes('extensions/' + f.orphan.file));
  }
});

test('invalid manifest bodies retry and never permit cleanup from the other origin alone', async () => {
  for (const body of [null, {}, {schema: 1, assets: [entry('a', '8.4')]}]) {
    const f = inventoryFixture();
    let reads = 0;
    const cleanup = retention({env: {}, endpoint: 'https://example.invalid', run: f.run,
      retry: retryPolicy({wait: async () => {}}), fetcher: async url => {
        if (url.startsWith(origins[0])) return Response.json(manifest(f.old));
        reads++;
        return Response.json(body);
      }});
    await assert.rejects(cleanup.prune(), /Invalid retention manifest|version mismatch/);
    assert.equal(reads, 3);
    assert.deepEqual(f.writes, []);
  }
});

test('R2 inventory retries malformed JSON three times without deleting from an incomplete listing', async () => {
  for (const recover of [true, false]) {
    let reads = 0;
    const waits = [], writes = [];
    const cleanup = retention({env: {}, endpoint: 'https://example.invalid',
      retry: retryPolicy({wait: async ms => waits.push(ms)}),
      run: async (program, args) => {
        if (args.includes('DELETE') || args.includes('delete-object')) writes.push(args);
        if (program === 'gh') return JSON.stringify(args.includes('--paginate') ? [[]] : {id: 1});
        reads++;
        return recover && reads === 3 ? '{"Contents":[]}' : '{"Contents":';
      },
    });
    if (recover) assert.deepEqual(await cleanup.prune(), []);
    else await assert.rejects(cleanup.prune(), SyntaxError);
    assert.equal(reads, 3);
    assert.deepEqual(waits, [1000, 2000]);
    assert.deepEqual(writes, []);
  }
});
test('retention protects both manifest commit points, other PHP versions, and incoming archives', () => {
  const old = entry('a'), next = entry('b'), other = entry('c', '8.4'), orphan = entry('d');
  const assets = [old, next, other, orphan].map(item => ({name: item.file}));
  const manifests = [{name: 'extensions-8.5-manifest.json', manifest: manifest(old)},
    {name: 'extensions-8.5-manifest.json', manifest: manifest(next)},
    {name: 'extensions-8.4-manifest.json', manifest: manifest(other)}];
  assert.deepEqual(staleArchives(assets, ['install-extensions.cjs', 'user-file'], manifests), [orphan.file]);
  assert.deepEqual(staleArchives(assets, [], manifests, [orphan.file]), []);
  manifests[0].manifest = manifest(next);
  assert.deepEqual(new Set(staleArchives(assets, [], manifests)), new Set([old.file, orphan.file]));
  manifests[0].manifest = manifest(other);
  assert.throws(() => staleArchives(assets, [], manifests), /version mismatch/);
});
test('retention deletes R2 first, leaves unrelated files, and tolerates interrupted publication', async () => {
  const old = entry('a'), next = entry('b'), calls = [];
  const assets = [{name: 'extensions-8.5-manifest.json', id: 1}, {name: old.file, id: 2, created_at: oldDate}, {name: next.file, id: 3, created_at: oldDate}];
  let committed = false;
  const run = async (program, args) => {
    calls.push([program, ...args]);
    if (args.includes('DELETE') || args.includes('delete-object')) return '';
    if (program === 'gh') return JSON.stringify(args.includes('--paginate') ? [assets] : {id: 10});
    return JSON.stringify({Contents: assets.map(item => ({Key: 'extensions/' + item.name, LastModified: oldDate}))});
  };
  const cleanup = retention({env: {}, endpoint: 'https://example.invalid', run,
    fetcher: async url => Response.json(manifest(committed || url.includes('github.com') ? next : old))});
  await cleanup.prune();
  assert.equal(cleanup.report.github_deleted, 0);
  committed = true;
  await cleanup.prune();
  assert.equal(cleanup.report.github_deleted, 1);
  const deletions = calls.filter(args => args.includes('DELETE') || args.includes('delete-object'));
  assert.deepEqual(deletions.map(args => args[0]), ['aws', 'gh']);
  assert.ok(deletions[0].includes('extensions/' + old.file));
});
test('failed manifest reads never delete archives; capacity can still permit a safe upload', async () => {
  const old = entry('a'), calls = [];
  const cleanup = retention({env: {}, endpoint: 'https://example.invalid',
    run: async (program, args) => {
      calls.push(args);
      if (program === 'aws') return JSON.stringify({Contents: []});
      return JSON.stringify(args.includes('--paginate') ? [[{name: old.file}, {name: 'extensions-8.5-manifest.json'}]] : {id: 1});
    }, fetcher: async () => new Response('', {status: 403})});
  await cleanup.capacity([entry('b').file]);
  assert.equal(cleanup.report.warnings.length, 1);
  assert.ok(calls.every(args => !args.includes('DELETE') && !args.includes('delete-object')));
});

test('another PHP publication preserves pending uploads until their recovery window expires', async () => {
  const pending = entry('a', '8.4'), incoming = entry('b', '8.5'), writes = [];
  const created = Date.parse('2026-12-09T06:36:00Z');
  let now = created + 60 * 60 * 1000;
  const cleanup = retention({env: {}, endpoint: 'https://example.invalid', now: () => now,
    run: async (program, args) => {
      if (args.includes('DELETE') || args.includes('delete-object')) { writes.push(args); return ''; }
      if (program === 'gh') return JSON.stringify(args.includes('--paginate') ?
        [[{name: pending.file, id: 1, created_at: new Date(created).toISOString()}]] : {id: 1});
      return JSON.stringify({Contents: [{Key: 'extensions/' + pending.file, LastModified: new Date(created).toISOString()}]});
    }});
  await cleanup.capacity([incoming.file]);
  await cleanup.prune([], '8.4');
  now = created + 7 * 24 * 60 * 60 * 1000;
  await cleanup.prune();
  assert.deepEqual(writes, []);
  now++;
  await cleanup.prune();
  assert.equal(writes.length, 2);
});

test('recent or unknown timestamps on either origin protect uncommitted archives', async () => {
  for (const dates of [[oldDate, undefined], [undefined, oldDate], [oldDate, 'invalid'],
    [oldDate, '2026-12-09T06:36:00Z'], ['2026-12-09T06:36:00Z', oldDate]]) {
    const pending = entry('a'), writes = [];
    const cleanup = retention({env: {}, endpoint: 'https://example.invalid', now: () => Date.parse('2026-12-09T07:00:00Z'),
      run: async (program, args) => {
        if (args.includes('DELETE') || args.includes('delete-object')) { writes.push(args); return ''; }
        if (program === 'gh') return JSON.stringify(args.includes('--paginate') ?
          [[{name: pending.file, id: 1, created_at: dates[0]}]] : {id: 1});
        return JSON.stringify({Contents: [{Key: 'extensions/' + pending.file, LastModified: dates[1]}]});
      }});
    await cleanup.prune();
    assert.deepEqual(writes, []);
    // Explicitly superseded archives may be removed promptly after commit.
    await cleanup.prune([], '8.5', [pending.file]);
    assert.equal(writes.length, 2);
  }
});

test('retirement never overrides either live manifest or the incoming selection', async () => {
  const f = inventoryFixture();
  const cleanup = retention({env: {}, endpoint: 'https://example.invalid', run: f.run,
    fetcher: async url => Response.json(manifest(url.startsWith(origins[0]) ? f.old : f.next))});
  await cleanup.prune([f.orphan.file], '8.5', [f.old.file, f.next.file, f.orphan.file]);
  assert.deepEqual(f.writes, []);
});
