const assert = require('node:assert/strict');
const {test} = require('node:test');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const {activate, enableTogether, digest, key} = require('../../installer/install-extensions.cjs');
const platforms = require('../../../conf/platforms.json');
const context={php_version:'8.7',architecture:'arm64',thread_safety:'nts',build:'release'};
const version={...context,php_src_commit:'a'.repeat(40),php_semver:'8.7.0-dev'};
function record(name, data=Buffer.from(name)) {
  const rec={...version,name,schema:1,minimum_macos:15,php_api:'20261113',bytes:data.length,sha256:digest(data),inputs_sha256:digest('inputs')};
  return {...rec,file:key(rec)+'-'+rec.sha256+'.tar.zst'};
}
function fixture(t) {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'php87-test-')));
  const old=platforms.arm64.brew_prefix;
  platforms.arm64.brew_prefix=root;
  t.after(()=>{platforms.arm64.brew_prefix=old;fs.rmSync(root,{recursive:true,force:true});});
  const dir=path.join(root,'etc/php/8.7/conf.d');
  fs.mkdirSync(dir,{recursive:true});
  const names=['memcached','redis','imagick','mongodb'];
  for (const name of names) {
    const rec=record(name);
    const dest=path.join(root,'var/php-darwin/extensions',rec.sha256);
    fs.mkdirSync(dest,{recursive:true});
    const environment={imagick:{MAGICK_CODER_MODULE_PATH:['a/b']},mongodb:{SASL_PATH:['c/d']}}[name]||{};
    fs.writeFileSync(path.join(dest,'metadata.json'),JSON.stringify({...rec,environment}));
    fs.writeFileSync(path.join(root,name+'.json'),JSON.stringify(rec));
  }
  fs.writeFileSync(path.join(root,'requested.txt'),names.join('\n'));
  const env=path.join(root,'export');
  const calls=path.join(root,'calls');
  const php=path.join(root,'php');
  fs.writeFileSync(php,`#!${process.execPath}
const fs = require('node:fs');
const code=process.argv.at(-1);
fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify({code,sasl:process.env.SASL_PATH,magick:process.env.MAGICK_CODER_MODULE_PATH})+'\\n');
if(code.includes('get_loaded_extensions'))console.log('[]');
if(fs.existsSync(${JSON.stringify(path.join(root,'fail'))}) && code.includes("extension_loaded('mongodb')"))process.exit(1);
`,{mode:0o755});
  return {root,dir,names,env,calls,php};
}
test('shared serializers are written once and the two PHP probes receive both resource variables',t=>{
  const f=fixture(t);
  enableTogether(f.root,f.names,f.dir,{php:f.php,environmentFile:f.env});
  const log=fs.readFileSync(f.calls,'utf8').trim().split('\n').map(x=>JSON.parse(x));
  assert.equal(log.length,2);
  for (const entry of log) { assert.ok(entry.sasl.endsWith('/c/d'));assert.ok(entry.magick.endsWith('/a/b')); }
  assert.equal(fs.readFileSync(f.env,'utf8').trim().split('\n').length,2);
  assert.equal((log[1].code.match(/igbinary/g)||[]).length,1);
  assert.deepEqual(fs.readdirSync(f.dir).sort(),['20-igbinary.ini','20-imagick.ini','20-mongodb.ini','20-msgpack.ini','20-redis.ini','30-memcached.ini']);
});
test('failed grouped verification restores all INIs and partial success isolates just the broken pack',async t=>{
  const f=fixture(t);
  const legacy=path.join(f.dir,'zz-php-darwin-mongodb.ini');
  const initial='; Managed by php-darwin optional extension installer\n; retained\n';
  fs.writeFileSync(legacy,initial,{mode:0o640});
  fs.writeFileSync(path.join(f.root,'fail'),'');
  const enable=(root,names,dir)=>enableTogether(root,names,dir,{php:f.php,environmentFile:f.env});
  assert.throws(()=>enable(f.root,f.names,f.dir),/failed/);
  assert.deepEqual(fs.readdirSync(f.dir),[path.basename(legacy)]);
  assert.equal(fs.readFileSync(legacy,'utf8'),initial);
  assert.equal(fs.statSync(legacy).mode&0o777,0o640);
  assert.ok(!fs.existsSync(f.env));
  const result=await activate(f.root,version,f.dir,{installPack:async()=>{},enableBatch:enable,enablePack:(d,name,scan)=>enable(d,[name],scan)});
  assert.deepEqual(result,f.names.slice(0,3));
  assert.equal(fs.readFileSync(legacy,'utf8'),initial);
  assert.ok(!fs.readFileSync(f.env,'utf8').includes('SASL_PATH'));
});
test('batch refuses any unowned legacy INI without touching other modules',t=>{
  const f=fixture(t);
  const target=path.join(f.dir,'zz-php-darwin-redis.ini');
  fs.writeFileSync(target,'; user file');
  assert.throws(()=>enableTogether(f.root,f.names,f.dir,{php:f.php}),/Refusing/);
  assert.equal(fs.readFileSync(target,'utf8'),'; user file');
  assert.equal(fs.readdirSync(f.dir).length,1);
  assert.ok(!fs.existsSync(f.calls));
});
