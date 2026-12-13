const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync, spawnSync} = require('node:child_process');
const {generate} = require('../../installer/generate-install.cjs');
const {digest, validateContext, validateEntry, prefetchSource, selectRequested, supportsPack} = require('../../installer/install-extensions.cjs');
const {staleArchives} = require('../../release/extension-retention.cjs');
const configuration = require('../../../conf/extension-packs.json');
const platforms = require('../../../conf/platforms.json');
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'packaged-install-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  return directory;
}
test('the release bootstrap embeds download identities without build-time provenance', t => {
  const directory=fixture(t), manifest=path.join(directory,'manifest.json');
  const asset={name:'php_8.5-nts-release+darwin_arm64.tar.zst', download:`php_8.5-nts-release+darwin_arm64.${'a'.repeat(64)}.tar.zst`,
    architecture:'arm64',build:'release',thread_safety:'nts',minimum_macos:14,sha256:'a'.repeat(64),bytes:123};
  fs.writeFileSync(manifest,JSON.stringify({schema:1,php_version:'8.5',source_hash:'producer-only',assets:[{...asset,build_inputs:{source_records:['producer-only']}}]}));
  const source=generate({output:path.join(directory,'install.sh'),manifest});
  assert.ok(!source.includes('producer-only'));
  const embedded=source.match(/release-manifest\.json\) cat <<'PHP_DARWIN_MANIFEST'\n([\s\S]*?)\nPHP_DARWIN_MANIFEST/)[1];
  assert.deepEqual(JSON.parse(embedded),{schema:1,php_version:'8.5',assets:[asset]});
  for (const unused of ['build_runner', 'test_runners', 'brew_prefix', 'platform_key', 'tap_snapshot', 'tap_repository',
    'artifact_bucket', 'compression_level', 'repack_concurrency', 'runtime_resources', 'MAGICK_CONFIGURE_PATH']) {
    assert.ok(!source.includes(unused), `bootstrap must not ship ${unused}`);
  }
  assert.ok(!source.includes('platforms.json)'));
  assert.ok(!source.includes('variants)'));
});
test('trimmed prefetch retains selection and metadata checks for every supported configuration', () => {
  const source = prefetchSource();
  const api = require('node:vm').runInNewContext(source.slice(0, source.indexOf('\n(async () =>')) +
    '\n({validateEntry, selectRequested})', {require});
  for (const php_version of configuration.versions) for (const [architecture, platform] of Object.entries(platforms)) {
    for (const build of ['release', 'debug']) for (const thread_safety of ['nts', 'zts']) {
      for (const name of Object.keys(configuration.packs)) {
        const entry = {schema:1, name, php_version, architecture, build, thread_safety, minimum_macos:platform.minimum_macos,
          sha256:'a'.repeat(64), inputs_sha256:'b'.repeat(64), bytes:123, php_api:'20250925',
          file:`${name}-${php_version}-${build}-${thread_safety}-${architecture}-${'a'.repeat(64)}.tar.zst`};
        if (!supportsPack(name, php_version)) {assert.throws(() => api.validateEntry(entry)); continue;}
        assert.equal(api.validateEntry(entry), validateEntry(entry));
        const partitioned = {...entry, release: `extensions-${php_version}`};
        assert.equal(api.validateEntry(partitioned), validateEntry(partitioned));
        const previous = {...entry, minimum_macos: platform.minimum_archive_macos};
        assert.equal(api.validateEntry(previous), validateEntry(previous));
        for (const patch of [{architecture:'other'}, {build:'other'}, {thread_safety:'other'}, {php_version:'0.0'},
          {sha256:'invalid'}, {inputs_sha256:''}, {bytes:0}, {bytes:Infinity}, {minimum_macos:platform.minimum_archive_macos-1},
          {file:'../unsafe.tar.zst'}, {php_api:'invalid'}, {schema:2}, {release:'../unsafe'}]) {
          assert.throws(() => api.validateEntry({...entry, ...patch}));
          assert.throws(() => validateEntry({...entry, ...patch}));
        }
      }
    }
  }
  for (const input of ['apcu', ':apcu', 'apcu-5.1.28', 'apcu, :apcu', 'imagick, mongodb', 'PHP-imagick, :mongodb', 'memcached, :igbinary', 'mongodb-1.20',
    'imagick, imagick@3.8', 'swoole', 'xdebug, pcov', 'php_memcached, msgpack@2']) {
    assert.equal(JSON.stringify(api.selectRequested(input)), JSON.stringify(selectRequested(input)));
  }
});
test('trimmed prefetch still rejects corrupt downloads and retries the mirror', async t => {
  const directory = fixture(t), source = prefetchSource(), bytes = Buffer.from('verified pack');
  const requests = [];
  let corruptAll = false;
  const api = require('node:vm').runInNewContext(source.slice(0, source.indexOf('\n(async () =>')) + '\n({download})', {
    require, AbortSignal, setTimeout, console: {warn() {}},
    fetch: async url => {requests.push(url); return new Response(corruptAll || url.includes('primary') ? 'corrupt bytes' : bytes);},
  });
  const output = path.join(directory, 'pack.tar.zst');
  const options = {sha256:digest(bytes), bytes:bytes.length, bases:['https://primary.invalid','https://mirror.invalid'], sleep:async () => {}};
  await api.download('pack.tar.zst', output, options);
  assert.deepEqual(fs.readFileSync(output), bytes);
  assert.ok(requests.some(url => url.includes('primary')) && requests.some(url => url.includes('mirror')));
  fs.unlinkSync(output); corruptAll = true;
  await assert.rejects(api.download('pack.tar.zst', output, options), /checksum\/size mismatch/);
  assert.equal(fs.existsSync(output), false);
  assert.equal(fs.existsSync(output+'.partial'), false);
});
test('configured versions and platforms are authoritative, including retention of Swoole', () => {
  configuration.versions.push('8.8');
  try {
    assert.doesNotThrow(() => validateContext({php_version:'8.8', architecture:'arm64', build:'debug', thread_safety:'zts'}));
  } finally {configuration.versions.pop();}
  const names = Object.keys(configuration.packs).map(pack => `${pack}-8.5-release-nts-arm64-${'a'.repeat(64)}.tar.zst`);
  assert.deepEqual(staleArchives(names.map(name => ({name})), [], [], [names[0]]), names.slice(1).sort());
});
for (const architecture of Object.keys(platforms)) test(`package plan resolves ${architecture} build paths and carries its own installer`, t => {
  const directory = fixture(t), platform = platforms[architecture];
  const metadata = {php_version:'8.5', build:'debug', thread_safety:'zts', architecture, brew_prefix:platform.brew_prefix,
    minimum_macos:platform.minimum_macos, platform_key:platform.platform_key, formula:'php-debug-zts', requested_formula:'php@8.5-debug-zts',
    archive:`php_8.5-zts-debug+darwin_${architecture}.tar.zst`, pear_path:'share/pear-debug-zts', tap_snapshot:'var/php-darwin/homebrew-php',
    homebrew_php_commit:'b'.repeat(40), source_hash:'c'.repeat(64), pecl_extension:'20250925-zts', php_semver:'8.5.12',
    packages:[{name:'php-debug-zts',opt_target:'../Cellar/php-debug-zts/8.5.12',keg_only:true}], links:[{path:'bin/php',target:'../Cellar/php-debug-zts/8.5.12/bin/php'}],
    extensions:[], state_paths:['etc/php/8.5-debug-zts/pear.conf'], tap_formulae:['php-debug-zts']};
  const receipt = path.join(directory,'Cellar/php-debug-zts/8.5.12/INSTALL_RECEIPT.json');
  fs.mkdirSync(path.dirname(receipt),{recursive:true});fs.writeFileSync(receipt,JSON.stringify({runtime_dependencies:[{full_name:'homebrew/core/openssl@4'}]}));
  const file = path.join(directory, 'metadata.json');fs.writeFileSync(file,JSON.stringify(metadata));
  const output = path.join(directory,'install.sh');
  const source = generate({output,metadata:file,prefix:directory});
  assert.match(source,/openssl@4/);
  assert.ok(!source.includes('php_darwin_download_release_archive'));
  assert.ok(!source.includes('php_darwin_validate_cache_metadata'));
  assert.ok(!source.includes('$script_dir/'));
  const context = source.slice(source.indexOf('php_darwin_package_context()'),source.indexOf('php_darwin_package_metadata()'));
  const result = execFileSync('bash',['-c',`version=8.5; build=debug; ts=zts; ${context}\nphp_darwin_package_context; printf '%s\\n' "$arch/$config_id/$expected_prefix"`],{encoding:'utf8'});
  assert.equal(result.trim(),`${architecture}/8.5-debug-zts/${platform.brew_prefix}`);
  // Exercise the generated controller itself: wrong identity must fail before
  // it can inspect or mutate the machine's Homebrew prefix.
  const rejected = spawnSync('bash',[output,'8.5','release','nts','/does/not/exist'],{encoding:'utf8'});
  assert.notEqual(rejected.status,0);
  assert.match(rejected.stderr,/packaged installer does not match the request/);
});
test('bootstrap authenticates before executing a packaged controller and preserves argument handling', t => {
  const directory = fixture(t), bin=path.join(directory,'bin'), tree=path.join(directory,'tree');
  fs.mkdirSync(bin);fs.mkdirSync(path.join(tree,'var/php-darwin/installer'),{recursive:true});
  const log=path.join(directory,'executed');
  fs.writeFileSync(path.join(tree,'var/php-darwin/installer/install.sh'),`#!/bin/bash\nprintf '%s\\n' "$@" > '${log}'\n`);
  for (const [name,body] of Object.entries({uname:'case "$1" in -s) echo Darwin;; -m) echo arm64;; esac',sw_vers:'echo 14.0',brew:'exit 0'})) fs.writeFileSync(path.join(bin,name),'#!/bin/bash\n'+body+'\n',{mode:0o755});
  const archive=path.join(directory,'php_8.5-nts-release+darwin_arm64.tar.zst');
  execFileSync('tar',['--zstd','-cf',archive,'-C',tree,'var/php-darwin/installer/install.sh']);
  fs.writeFileSync(archive+'.sha256',`${digest(fs.readFileSync(archive))}  ${path.basename(archive)}\n`);
  const bootstrap=path.join(directory,'bootstrap.sh');generate({output:bootstrap});
  const options={encoding:'utf8',env:{...process.env,PATH:bin+':'+process.env.PATH,INPUT_EXTENSIONS:'',PHP_DARWIN_EXTENSIONS:''}};
  let result=spawnSync('bash',[bootstrap,'8.5','release','nts',archive,''],options);
  assert.equal(result.status,0,result.stderr);
  assert.equal(fs.readFileSync(log,'utf8'),`8.5\nrelease\nnts\n${archive}\n\n`);
  fs.unlinkSync(log);fs.appendFileSync(archive,'corruption');
  result=spawnSync('bash',[bootstrap,'8.5','release','nts',archive,''],options);
  assert.notEqual(result.status,0);assert.equal(fs.existsSync(log),false);
});
for (const architecture of Object.keys(platforms)) test(`PHP and optional-pack downloads overlap on ${architecture}, preserving multiple requests`, async t => {
  const http = require('node:http');
  const {spawn} = require('node:child_process');
  const directory = fixture(t), bin = path.join(directory,'bin'), tree = path.join(directory,'tree');
  fs.mkdirSync(bin);fs.mkdirSync(path.join(tree,'var/php-darwin/installer'),{recursive:true});
  const minimum_macos = platforms[architecture].minimum_macos;
  for (const [name,body] of Object.entries({uname:`case "$1" in -s) echo Darwin;; -m) echo ${architecture};; esac`,sw_vers:`echo ${minimum_macos}.0`,brew:'exit 0'})) fs.writeFileSync(path.join(bin,name),'#!/bin/bash\n'+body+'\n',{mode:0o755});
  fs.writeFileSync(path.join(tree,'var/php-darwin/installer/install.sh'),`#!/bin/bash
while [ ! -f "$PHP_DARWIN_PREFETCH_DIR/complete" ]; do sleep 0.01; done
cat "$PHP_DARWIN_PREFETCH_DIR/prefetch.log"
test "$(cat "$PHP_DARWIN_PREFETCH_DIR/complete")" = 0 || exit 1
for pack in imagick mongodb; do
  test -f "$PHP_DARWIN_PREFETCH_DIR/$pack.json" || exit 1
  test -s "$PHP_DARWIN_PREFETCH_DIR/$pack-"*.stage/modules/"$pack.so" || exit 1
done
cmp "$PHP_DARWIN_PREFETCH_DIR/requested.txt" '${directory}/expected'
`);
  fs.writeFileSync(path.join(directory,'expected'),'imagick\nmongodb');
  const archive = path.join(directory,'fixture.tar.zst');
  execFileSync('tar',['--zstd','-cf',archive,'-C',tree,'var/php-darwin/installer/install.sh']);
  const bytes = fs.readFileSync(archive), hash = digest(bytes), requests = new Set();
  let phpResponse;
  const manifest = {schema:1,php_version:'8.5',assets:[{architecture,build:'release',thread_safety:'nts',
    name:`php_8.5-nts-release+darwin_${architecture}.tar.zst`,download:`php_8.5-nts-release+darwin_${architecture}.${hash}.tar.zst`,sha256:hash,bytes:bytes.length,minimum_macos}]};
  const payloads = {};
  const packs = ['imagick','mongodb'].map(name => {
    const root = path.join(directory, name);
    fs.mkdirSync(path.join(root, 'modules'), {recursive: true});
    const metadata = {schema:1, name, php_version:'8.5',build:'release',thread_safety:'nts',architecture,
      inputs_sha256:'a'.repeat(64),php_api:'20250925',minimum_macos, modules:[name]};
    fs.writeFileSync(path.join(root, 'metadata.json'), JSON.stringify(metadata));
    fs.writeFileSync(path.join(root, 'modules', name + '.so'), 'verified module');
    const data = payloads[name] = execFileSync('zstd', ['-qc'], {input: execFileSync('tar', ['-cf','-','-C',root,'metadata.json','modules'])});
    return {...metadata, bytes:data.length, sha256:digest(data),
      file:`${name}-8.5-release-nts-${architecture}-${digest(data)}.tar.zst`};
  });
  let manifestRequests = 0;
  const server = http.createServer((request,response) => {
    if (request.url === '/php-manifest') {manifestRequests++; return response.end(JSON.stringify(manifest));}
    if (request.url.endsWith('-manifest.json')) return response.end(JSON.stringify({schema:1,assets:packs}));
    if (request.url === '/php-archive') phpResponse = response;
    else {
      const entry = packs.find(item => request.url.endsWith('/'+item.file));
      if (!entry) {response.statusCode=404;return response.end();}
      requests.add(entry.name); response.end(payloads[entry.name]);
    }
    if (phpResponse && requests.size === 2) phpResponse.end(bytes);
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => {server.closeAllConnections();server.close();});
  const base = `http://127.0.0.1:${server.address().port}`;
  const bootstrap = path.join(directory,'bootstrap.sh');
  const manifestFile = path.join(directory,'manifest.json');
  fs.writeFileSync(manifestFile,JSON.stringify(manifest));
  const embedded = architecture === 'x86_64';
  const source = generate({output:bootstrap, manifest:embedded ? manifestFile : undefined}).replace(/^const origins = .*;$/m, `const origins = [${JSON.stringify(base+'/extensions')}];`);
  fs.writeFileSync(bootstrap,source);
  const child = spawn('bash',[bootstrap,'8.5','release','nts','','imagick,mongodb'],{env:{...process.env,PATH:bin+':'+process.env.PATH,
    PHP_DARWIN_MANIFEST_URL:base+'/php-manifest',PHP_DARWIN_RELEASE_URL:base+'/php-archive',PHP_DARWIN_MIRROR_URL:''},stdio:['ignore','pipe','pipe']});
  let log='';child.stdout.on('data',data=>log+=data);child.stderr.on('data',data=>log+=data);
  const timeout=setTimeout(()=>child.kill('SIGTERM'),15000);t.after(()=>clearTimeout(timeout));
  const code = await new Promise(resolve=>child.on('exit',resolve));
  assert.equal(code,0,log);assert.deepEqual([...requests].sort(),['imagick','mongodb']);
  assert.equal(manifestRequests,embedded ? 0 : 1,'embedded identities must avoid an extra metadata request');
});

test('bootstrap selects one authenticated prefix only for a contiguous suffix of exact active kegs', async t => {
  const directory = fixture(t), bin = path.join(directory, 'bin'), prefix = path.join(directory, 'brew');
  const tree = path.join(directory, 'tree'), member = 'var/php-darwin/installer/install.sh';
  fs.mkdirSync(bin);
  fs.mkdirSync(path.dirname(path.join(tree, member)), {recursive:true});
  fs.mkdirSync(path.join(prefix, 'opt'), {recursive:true});
  for (const [name, body] of Object.entries({uname:'case "$1" in -s) echo Darwin;; -m) echo arm64;; esac',sw_vers:'echo 15.0',brew:'exit 0'})) {
    fs.writeFileSync(path.join(bin,name),'#!/bin/bash\n'+body+'\n',{mode:0o755});
  }
  fs.writeFileSync(path.join(tree, member), 'printf "verified %s\\n" "$PHP_DARWIN_OMITTED_KEGS"\n');
  const compress = data => execFileSync('zstd', ['-qc'], {input:data});
  const base = compress(execFileSync('tar', ['-cf','-','-C',tree,member]));
  const older = 'Cellar/icu4c@78/78.3_1', icu = 'Cellar/icu4c@79/79.1', aspell = 'Cellar/aspell/0.60.8.3_1';
  const middle = Buffer.concat([base,compress('icu')]), full = Buffer.concat([middle,compress('aspell')]);
  const hash = digest(full), name = 'php_8.5-nts-release+darwin_arm64.tar.zst';
  const manifest = path.join(directory,'manifest.json'), output = path.join(directory,'install.sh');
  fs.writeFileSync(manifest, JSON.stringify({schema:1,php_version:'8.5',assets:[{
    architecture:'arm64',build:'release',thread_safety:'nts',minimum_macos:15,name,bytes:full.length,
    download:name.replace('.tar.zst','.'+hash+'.tar.zst'),sha256:hash,
    prefixes:[{kegs:[older,icu],bytes:base.length,sha256:digest(base)},{kegs:[aspell],bytes:middle.length,sha256:digest(middle)}]
  }]}));
  fs.writeFileSync(output,generate({output,manifest}).replace('select_prefix=/opt/homebrew',`select_prefix='${prefix}'`));
  const requests = [];
  let mode = 'normal';
  const server = require('node:http').createServer((req,res) => {
    const range = req.headers.range;
    requests.push(range || 'full');
    if (mode === 'ignore' || !range) return res.end(full);
    const bytes = Number(range.split('-')[1])+1;
    if (mode === 'changed') fs.unlinkSync(path.join(prefix,'opt/aspell'));
    res.writeHead(206, {'Content-Range':`bytes 0-${bytes-1}/${full.length}`});
    res.end(mode === 'corrupt' ? Buffer.alloc(bytes) : full.subarray(0,bytes));
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  async function run(expected, omitted = '') {
    requests.length = 0;
    const {stdout} = await require('node:util').promisify(require('node:child_process').execFile)('bash',[output,'8.5','release','nts','',''], {
      env:{...process.env,PATH:bin+':'+process.env.PATH,PHP_DARWIN_MIRROR_URL:'',
        PHP_DARWIN_RELEASE_URL:`http://127.0.0.1:${server.address().port}/archive`},timeout:10000
    });
    assert.deepEqual(requests,expected);
    assert.equal(stdout,`verified ${omitted}\n`);
  }
  function install(keg) {
    fs.mkdirSync(path.join(prefix,keg), {recursive:true});
    fs.writeFileSync(path.join(prefix,keg,'INSTALL_RECEIPT.json'),'{"runtime_dependencies":[]}');
    fs.symlinkSync('../'+keg,path.join(prefix,'opt',keg.split('/')[1]));
  }
  const part = `bytes=0-${base.length-1}`, longer = `bytes=0-${middle.length-1}`;
  await run(['full']);
  install(icu);
  await run(['full']);
  install(aspell);
  await run([longer],aspell);
  install(older);
  await run([part],aspell+' '+older+' '+icu);
  const receipt = path.join(prefix,icu,'INSTALL_RECEIPT.json');
  fs.writeFileSync(receipt,'invalid');
  await run([longer],aspell);
  fs.writeFileSync(receipt,'{"runtime_dependencies":[]}');
  mode='ignore'; await run([part]);
  mode='corrupt'; await run([part,'full']);
  mode='changed'; await run([part,'full']);
  fs.symlinkSync('../Cellar/aspell/other',path.join(prefix,'opt/aspell'));
  await run(['full']);
});
