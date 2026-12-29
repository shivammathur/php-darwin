const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const {roots} = require('./update-dependencies.cjs');
const {extension_tap} = require('../../conf/package.json');
const {recipeSyntax} = require('../lib/recipe-inputs.cjs');
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function capture(repositories) {
  const records = {}, bottles = {};
  for (const [name, directory] of Object.entries(repositories)) {
    const files = execFileSync('git', ['-C', directory, 'ls-files', '*.rb'], {encoding:'utf8'}).trim().split('\n').filter(Boolean);
    if (!files.length) throw new Error(`Missing tap formulae: ${name}`);
    const formulae = files.filter(file => file.startsWith('Formula/')).map(file => path.join(directory, file));
    const parsed = JSON.parse(execFileSync(process.env.PHP_DARWIN_RUBY || 'ruby', [path.join(__dirname, 'dependency-inputs.rb')],
      {input:JSON.stringify(formulae), encoding:'utf8', maxBuffer:16*1024*1024}));
    for (const file of files) {
      const parsedFormula = parsed[path.join(directory,file)];
      const value = file.startsWith('Formula/') ? parsedFormula.declarations : recipeSyntax(fs.readFileSync(path.join(directory,file)));
      if (file.startsWith('Formula/')) bottles[`${name}/${file}`] = hash(parsedFormula.bottles);
      const formulae = [...new Set([...JSON.stringify(value).matchAll(/"@tstring_content","(?:[a-z0-9_-]+\/[a-z0-9_-]+\/)?([a-z0-9][a-z0-9@+_.-]*)"/g)].map(match=>match[1]))].sort();
      const declarations = Array.isArray(value) ? Object.fromEntries(value.map(item => [hash(item),
        [...new Set([...JSON.stringify(item).matchAll(/"@tstring_content","([a-z0-9][a-z0-9@+_.-]*)"/g)].map(match => match[1]))].sort()])) : undefined;
      records[`${name}/${file}`] = {sha256:hash(value), formulae, ...(declarations ? {declarations} : {})};
    }
  }
  // Most extension variants share declarations. Store each projection once
  // so the approved snapshot remains small enough for the GitHub contents API.
  const definitions = {}, references = {};
  for (const [file, record] of Object.entries(records)) {
    definitions[record.sha256] = record; references[file] = record.sha256;
  }
  return {schema:1, sha256:hash({records: references, bottles}), records:references, definitions, bottles};
}
function changed(previous, next, options) {
  if (!previous?.records) return {changed:true, formulae:[], bootstrap:true};
  // Inspect changed bottles for their minimum runtime requirements. A bottle
  // rebuild alone must not refresh every recipe or replace verified caches.
  const lookup = (inputs, key) => typeof inputs.records[key] === 'string' ? inputs.definitions?.[inputs.records[key]] : inputs.records[key];
  // Follow the configured extension roots and their tapped dependencies.
  // Shared Ruby helpers and unversioned libraries always participate.
  const extensions = new Set(roots(options).filter(name => name.startsWith(extension_tap + '/')).map(name => name.split('/').at(-1)));
  for (const name of extensions) {
    const entry = lookup(next, `homebrew-extensions/Formula/${name}.rb`);
    for (const dep of entry?.formulae || []) if (/@\d+\.\d+$/.test(dep)) extensions.add(dep);
  }
  const formulae = new Set(); let bottleChanged=false, different=false, shared=false;
  for (const key of new Set([...Object.keys(previous.records),...Object.keys(next.records)])) {
    const extension = key.match(/^homebrew-extensions\/Formula\/(.+@\d+\.\d+)\.rb$/);
    if (extension && !extensions.has(extension[1])) continue;
    if (previous.bottles?.[key] !== next.bottles?.[key]) bottleChanged=true;
    const before=lookup(previous, key), after=lookup(next, key);
    if ((previous.records[key] && !before) || (next.records[key] && !after)) throw new Error('Missing dependency input definition');
    if (before?.sha256===after?.sha256) continue;
    different=true;
    if (!key.includes('/Formula/')) shared=true;
    if (before?.declarations && after?.declarations) {
      for (const hash of new Set([...Object.keys(before.declarations), ...Object.keys(after.declarations)])) {
        if (before.declarations[hash] && after.declarations[hash]) continue;
        for (const name of before.declarations[hash] || after.declarations[hash]) formulae.add(name);
      }
    } else for (const entry of [before, after]) for (const name of entry?.formulae || []) formulae.add(name);
  }
  return {changed:different || bottleChanged,formulae:[...formulae].sort(),allRuntime:shared, ...(bottleChanged ? {bottlesChanged:true} : {})};
}
module.exports={capture,changed};
if(require.main===module) {
  const result=capture({'homebrew-php':path.resolve('homebrew-php'),'homebrew-extensions':path.resolve('homebrew-extensions')});
  fs.writeFileSync(process.argv[2] || 'dependency-inputs.json',JSON.stringify(result,null,2)+'\n');
}
