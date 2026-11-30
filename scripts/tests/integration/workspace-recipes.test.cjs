const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('Homebrew resolves pinned recipes and aliases from the workspace', {skip: process.platform !== 'darwin'}, t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-recipes-')));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const relative = 'Formula/lib/librecipefixture.rb';
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, `class Librecipefixture < Formula
  desc "Workspace recipe fixture"
  homepage "https://example.org"
  url "https://example.org/librecipefixture-1.2.tar.gz"
  sha256 "${'a'.repeat(64)}"
  revision 3
end
`);
  fs.mkdirSync(path.join(root, 'Aliases'));
  fs.symlinkSync('../' + relative, path.join(root, 'Aliases', 'recipefixture'));
  const run = (...args) => JSON.parse(execFileSync('brew', ['php-darwin-source', ...args], {
    encoding: 'utf8', env: {...process.env, PATH: path.resolve('scripts/cache') + path.delimiter + process.env.PATH,
      HOMEBREW_NO_AUTO_UPDATE: '1', HOMEBREW_NO_INSTALL_FROM_API: '', HOMEBREW_PHP_DARWIN_RECIPES: root},
  }));
  const names = ['librecipefixture', 'homebrew/core/librecipefixture', 'recipefixture'];
  assert.deepEqual(run('recipes', ...names), names.map(() => ({file, path: relative})));
  const [formula] = run('command', 'info', '--json=v2', '--formula', names[0]).formulae;
  assert.equal(formula.tap, 'homebrew/core');
  assert.equal(formula.versions.stable, '1.2');
  assert.equal(formula.revision, 3);
});
