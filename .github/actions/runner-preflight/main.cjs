async function main() {
  // Self-hosted runner services can inherit a shell setting that forces brew to clone core.
  require('node:fs').appendFileSync(process.env.GITHUB_ENV, 'HOMEBREW_NO_INSTALL_FROM_API=\n');
  await require('../../../scripts/build/recover-runner.cjs').recover().catch(() => {
    console.warn('Runner preflight: recovery unavailable; continuing without automatic cleanup.');
  });
  require('../../../scripts/build/prepare-homebrew-prefix.cjs').prepare();
}

main().catch(error => {
  console.error(`Runner preflight: ${error.message}`);
  process.exitCode = 1;
});
