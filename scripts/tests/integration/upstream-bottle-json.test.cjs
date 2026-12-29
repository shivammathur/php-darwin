const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {spawnSync} = require('node:child_process');

test('bottle metadata command initializes Homebrew in a fresh process',
  {skip: process.platform !== 'darwin'}, t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bottle-json-command-')));
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    for (const recipes of [undefined, root]) {
      const result = spawnSync('brew', ['php-darwin-source', 'bottle-json', '[]'],
        {encoding: 'utf8', env: {...process.env, HOMEBREW_NO_AUTO_UPDATE: '1', HOMEBREW_NO_ANALYTICS: '1',
          PATH: path.resolve('scripts/cache') + path.delimiter + process.env.PATH,
          HOMEBREW_PHP_DARWIN_RECIPES: recipes,
          HOMEBREW_CACHE: path.join(root, 'cache'), HOMEBREW_LOGS: path.join(root, 'logs')}});
      assert.equal(result.status, 0, result.stdout + result.stderr);
    }
  });

for (const core of [false, true]) {
test(`split upstream receipts retain ${core ? 'newer approved core' : 'exact tap'} identity and metadata through native Homebrew loading`,
  {skip: process.platform !== 'darwin'}, t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'upstream-bottle-json-')));
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    const name = 'receipt-fixture', fullName = core ? name : `fixture/tools/${name}`, version = '1.0';
    const tapName = core ? 'homebrew/core' : 'fixture/tools';
    const rebuild = core ? 0 : 1;
    const formulaFile = core ? path.join(root, 'recipes', 'Formula', 'r', `${name}.rb`) : path.join(root, 'formula.rb');
    fs.mkdirSync(path.dirname(formulaFile), {recursive: true});
    const cellar = path.join(root, 'Cellar'), keg = path.join(cellar, name, version);
    const recipe = `class ReceiptFixture < Formula
  url "https://example.com/receipt-fixture-1.0.tar.gz"
  sha256 "${'a'.repeat(64)}"
end
`;
    fs.mkdirSync(path.join(keg, '.brew'), {recursive: true});
    fs.writeFileSync(path.join(keg, '.brew', `${name}.rb`), recipe);
    const script = path.join(root, 'brew-receipt-fixture.rb');
    fs.writeFileSync(script, `require "formulary"
require "formula_installer"
require "dev-cmd/linkage"
{HOMEBREW_PREFIX: ${JSON.stringify(root)}, HOMEBREW_CELLAR: ${JSON.stringify(cellar)},
 HOMEBREW_LINKED_KEGS: ${JSON.stringify(path.join(root, 'linked'))}}.each do |name, value|
  Object.send(:remove_const, name)
  Object.const_set(name, Pathname.new(value))
end
record = JSON.parse(ARGV.shift)
mode = ARGV.shift
${core ? `require ${JSON.stringify(path.resolve('scripts/cache/workspace-recipes.rb'))}` : `
formula = Formulary.from_contents(${JSON.stringify(name)}, Pathname.new(${JSON.stringify(path.join(root, 'formula.rb'))}),
  File.read(${JSON.stringify(path.join(root, 'formula.rb'))}), tap: Tap.fetch(${JSON.stringify(tapName)}))
Formulary.define_singleton_method(:factory) { |*args, **kwargs| formula }
# A basename cannot establish tap provenance (as with a workspace core recipe).
Formulary.define_singleton_method(:path) { |*args, **kwargs| Pathname.new(${JSON.stringify(path.join(root, 'formula.rb'))}) }
`}
Resource::BottleManifest.prepend(Module.new do
  def fetch(**); end
  def downloaded?; true; end
  def cached_manifest; File.read(${JSON.stringify(path.join(root, 'manifest.json'))}); end
end)
if mode != "baseline"
  ARGV.replace([JSON.generate([record])])
  load ${JSON.stringify(path.resolve('scripts/cache/upstream-bottle-json.rb'))}
end
loaded = Formulary.from_bottle(Pathname.new(record.fetch("file")))
raise "Fixture extraction failed" unless system("tar", "-xzf", record.fetch("file"), "-C", HOMEBREW_CELLAR.to_s)
# Exercise the same native tab loader and tap assignment as Homebrew's pour.
tab = Utils::Bottles.load_tab(loaded)
tab.tap = loaded.tap
tab.write
if tab.padded_prefix
  raise "Untrusted padded prefix" unless tab.built_prefix == Utils::Bottles.tag(record.fetch("tag").to_sym).padded_prefix
end
puts JSON.generate({name: loaded.full_name, tap: tab.tap&.to_s, built_on: tab.built_on,
  changed_files: tab.changed_files, runtime_dependencies: tab.runtime_dependencies, built_prefix: tab.built_prefix})
if mode == "foreign"
  tab.tap = "other/tools"
  tab.write
  Tab.clear_cache
end
ARGV.replace(["--test", "--strict", ${JSON.stringify(fullName)}])
load ${JSON.stringify(path.resolve('scripts/cache/source-bottle-linkage.rb'))}
exit(Homebrew.failed? ? 1 : 0)
`, {mode: 0o755});
    for (const tag of ['arm64_sonoma', 'sonoma']) {
      const builtPrefix = tag.startsWith('arm64') ? '/opt/homebrew' : '/usr/local';
      fs.rmSync(path.join(keg, 'INSTALL_RECEIPT.json'), {force: true});
      const file = path.join(root, `${name}--${version}.${tag}.bottle.tar.gz`);
      const packed = spawnSync('tar', ['-czf', file, '-C', cellar, `${name}/${version}`], {encoding: 'utf8'});
      assert.equal(packed.status, 0, packed.stderr);
      const sha256 = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      const record = {formula: fullName, version, tag, sha256, file,
        url: `https://ghcr.io/v2/${tapName}/${name}/blobs/sha256:${sha256}`};
      // The approved archive-tool version can be newer than the pinned core.
      fs.writeFileSync(formulaFile, (core ? recipe.replace('-1.0.', '-0.9.') : recipe).replace('\nend', `
  bottle do
    root_url "https://ghcr.io/v2/${tapName}"
    rebuild ${rebuild}
    sha256 cellar: "${builtPrefix}/Cellar", ${tag}: "${core ? 'b'.repeat(64) : sha256}"
  end
end`));
      if (core) {
        const other = path.join(root, 'recipes', 'Formula', 'o', 'other-fixture.rb');
        fs.mkdirSync(path.dirname(other), {recursive: true});
        fs.writeFileSync(other, recipe.replace('ReceiptFixture', 'OtherFixture').replace('-1.0.', '-0.9.'));
      }
      const tab = {homebrew_version: '4.6.20', built_on: {os: 'Macintosh', os_version: 'macOS 14.8'},
        changed_files: ['bin/tool'], runtime_dependencies: [], arch: tag.startsWith('arm64') ? 'arm64' : 'x86_64',
        built_prefix: '/untrusted/annotation/prefix'};
      const manifest = {schemaVersion: 2, manifests: [{annotations: {
        'org.opencontainers.image.ref.name': `${version}.${tag}${rebuild ? `.${rebuild}` : ''}`,
        'sh.brew.bottle.digest': sha256, 'sh.brew.tab': JSON.stringify(tab),
      }}]};
      const run = (mode, changes = {}, metadata = manifest) => {
        fs.rmSync(path.join(keg, 'INSTALL_RECEIPT.json'), {force: true});
        fs.rmSync(file.replace(/tar.gz$/, 'json'), {force: true});
        fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(metadata));
        return spawnSync('brew', ['receipt-fixture', JSON.stringify({...record, ...changes}), mode],
          {encoding: 'utf8', env: {...process.env, HOMEBREW_NO_AUTO_UPDATE: '1', HOMEBREW_NO_ANALYTICS: '1',
            PATH: root + path.delimiter + process.env.PATH,
            ...(core ? {HOMEBREW_PHP_DARWIN_RECIPES: path.join(root, 'recipes')} : {}),
            HOMEBREW_CACHE: path.join(root, 'cache'), HOMEBREW_LOGS: path.join(root, 'logs')}});
      };
      const baseline = run('baseline');
      if (!core) {
        assert.notEqual(baseline.status, 0, baseline.stdout + baseline.stderr);
        assert.match(baseline.stdout + baseline.stderr, /No such keg/);
      } else {
        assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr);
        assert.notDeepEqual(JSON.parse(baseline.stdout.split('\n').find(line => line.startsWith('{'))).built_on,
          tab.built_on);
      }
      const result = run('prepare');
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const parsed = JSON.parse(result.stdout.split('\n').find(line => line.startsWith('{')));
      assert.deepEqual(parsed, {name: fullName, tap: tapName, built_on: tab.built_on,
        changed_files: tab.changed_files, runtime_dependencies: tab.runtime_dependencies, built_prefix: builtPrefix});
      assert.equal(JSON.parse(fs.readFileSync(file.replace(/tar.gz$/, 'json')))[fullName].formula.path, formulaFile);
      assert.deepEqual(JSON.parse(fs.readFileSync(file.replace(/tar.gz$/, 'json')))[fullName].bottle.tags[tag].tab,
        {...tab, built_prefix: builtPrefix});
      const padded = structuredClone(manifest);
      padded.manifests[0].annotations['sh.brew.tab'] = JSON.stringify({...tab, padded_prefix: true});
      const paddedResult = run('prepare', {}, padded);
      assert.equal(paddedResult.status, 0, paddedResult.stdout + paddedResult.stderr);
      assert.notEqual(JSON.parse(fs.readFileSync(file.replace(/tar.gz$/, 'json')))[fullName].bottle.tags[tag].tab.built_prefix,
        tab.built_prefix);
      for (const changes of [{sha256: '0'.repeat(64)}, {formula: 'other/tools/receipt-fixture'},
        {formula: core ? 'other-fixture' : 'receipt-fixture'},
        {version: '2.0'}, {url: record.url.replace(`/${tapName}/`, '/other/tools/')}]) {
        const bad = run('prepare', changes);
        assert.notEqual(bad.status, 0, bad.stdout + bad.stderr);
        assert.match(bad.stdout + bad.stderr, /Approved bottle .* differs|No available formula/);
        assert.ok(!fs.existsSync(path.join(keg, 'INSTALL_RECEIPT.json')));
      }
      for (const key of ['sh.brew.bottle.digest', 'sh.brew.tab']) {
        const wrong = structuredClone(manifest);
        delete wrong.manifests[0].annotations[key];
        const bad = run('prepare', {}, wrong);
        assert.notEqual(bad.status, 0, bad.stdout + bad.stderr);
        assert.ok(!fs.existsSync(path.join(keg, 'INSTALL_RECEIPT.json')));
      }
      for (const ref of [`${version}.arm64_tahoe${rebuild ? `.${rebuild}` : ''}`, `${version}.${tag}.${rebuild + 1}`]) {
        const wrongRef = structuredClone(manifest);
        wrongRef.manifests[0].annotations['org.opencontainers.image.ref.name'] = ref;
        assert.notEqual(run('prepare', {}, wrongRef).status, 0);
      }
      const foreign = run(core ? 'prepare' : 'foreign');
      if (!core) {
        assert.notEqual(foreign.status, 0, foreign.stdout + foreign.stderr);
        assert.match(foreign.stdout + foreign.stderr, /No such keg/);
      } else assert.equal(foreign.status, 0, foreign.stdout + foreign.stderr);
      // Legacy archives already carry a receipt and must not need an OCI tab.
      const receipt = path.join(keg, 'INSTALL_RECEIPT.json');
      const original = JSON.parse(fs.readFileSync(receipt));
      original.source.tap = tapName;
      fs.writeFileSync(receipt, JSON.stringify(original));
      const legacy = spawnSync('tar', ['-czf', file, '-C', cellar, `${name}/${version}`], {encoding: 'utf8'});
      assert.equal(legacy.status, 0, legacy.stderr);
      const legacyHash = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      const retained = run('prepare', {sha256: legacyHash}, {});
      assert.equal(retained.status, 0, retained.stdout + retained.stderr);
      assert.ok(!fs.existsSync(file.replace(/tar.gz$/, 'json')));
    }
  });
}
