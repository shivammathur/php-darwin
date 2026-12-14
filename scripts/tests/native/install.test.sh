#!/usr/bin/env bash

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=scripts/lib/lib.sh
. "$script_dir/../../lib/lib.sh"

stage=${1:-all}
version=${PHP_VERSION:?}
build=${BUILD:?}
ts=${TS:?}
arch=$(php_darwin_normalize_arch "${ARCH:?}") || exit 1
asset=$(php_darwin_asset "$version" "$build" "$ts" "$arch") || exit 1
formula=$(php_darwin_formula "$version" "$build" "$ts") || exit 1
requested_formula=$(php_darwin_requested_formula "$version" "$build" "$ts") || exit 1
archive=${ARCHIVE_DIR:-${RUNNER_TEMP:?}/php-darwin}/$asset
cache_metadata="${archive%.tar.zst}.json"
source_commit=${HOMEBREW_PHP_COMMIT:-}
if [ -z "$source_commit" ]; then
  source_commit=$(jq -er '.homebrew_php_commit' "${archive%.tar.zst}.json") || \
    php_darwin_die 'could not derive the pinned homebrew-php source commit from cache metadata'
fi
brew_prefix=$(brew --prefix)
tap=$(php_darwin_package_config tap)
fixture_id=${GITHUB_RUN_ID:-local}-${build}-${ts}-${arch}
sentinel="$brew_prefix/etc/php-darwin-preserve-$fixture_id.conf"
installed_before="${RUNNER_TEMP:?}/php-darwin-installed-before-$fixture_id.txt"
installed_versions_before="${RUNNER_TEMP:?}/php-darwin-versions-before-$fixture_id.txt"
preserved_homebrew="${RUNNER_TEMP:?}/php-darwin-preserved-$fixture_id.json"
default_php_before="${RUNNER_TEMP:?}/php-darwin-default-php-before-$fixture_id.txt"
extensions_before="${RUNNER_TEMP:?}/php-darwin-extensions-before-$fixture_id.txt"
php_bin="$brew_prefix/opt/$formula/bin/php"
php_config="$brew_prefix/opt/$formula/bin/php-config"
php_fpm="$brew_prefix/opt/$formula/sbin/php-fpm"
pear_path=$(php_darwin_pear_path "$version" "$formula") || exit 1
config_id=$(php_darwin_config_id "$version" "$build" "$ts") || exit 1
pear_fixture="$brew_prefix/$pear_path/php-darwin-user-package-$fixture_id.php"
pear_config="etc/php/$config_id/pear.conf"
pear_before="$RUNNER_TEMP/php-darwin-pear-$fixture_id.conf"
paths_before="$RUNNER_TEMP/php-darwin-paths-$fixture_id.txt"
tap_trust_before="${RUNNER_TEMP:?}/php-darwin-tap-trust-before-$fixture_id.txt"

php_darwin_configure_homebrew_environment

php_darwin_record_formulae() {
  local versions
  versions=$(brew list --formula --versions) || php_darwin_die 'could not list installed Homebrew formulae'
  # `brew list --formula` also reports empty racks left behind by earlier jobs.
  awk 'NF > 1 { print $1 }' <<< "$versions" > "$1"
}

preserved_homebrew_state() {
  bash "$script_dir/../helpers/check-preserved-homebrew.sh" "$1" "$brew_prefix" "$preserved_homebrew" \
    "$HOME/Library/LaunchAgents" /Library/LaunchAgents /Library/LaunchDaemons || \
    php_darwin_die 'existing PHP or its service definitions were not preserved'
}

php_darwin_enable_test_cleanup() {
  trap php_darwin_test_install_cleanup EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
}

php_darwin_test_tap_trust_state() {
  local trust_status

  if php_darwin_tap_trusted "$tap"; then
    printf 'true\n'
  else
    trust_status=$?
    [ "$trust_status" -eq 1 ] || return 1
    printf 'false\n'
  fi
}

managed_test_paths() {
  php_darwin_postinstall_paths "$version" "$formula" "$build" "$ts"
  printf '%s\n' "${pear_path:?}" "etc/php/${config_id:?}"
}

prepare_homebrew() {
  local default_target
  local extension_path
  local managed_path
  local previous_default
  local tap_trust_state

  [[ "$source_commit" =~ ^[0-9a-f]{40}$ ]] || php_darwin_die 'invalid pinned homebrew-php source commit'
  [ ! -e "$pear_fixture" ] && [ ! -L "$pear_fixture" ] || \
    php_darwin_die 'the PEAR preservation fixture already exists'
  [ ! -e "$sentinel" ] && [ ! -L "$sentinel" ] || \
    php_darwin_die 'the Homebrew preservation fixture already exists'
  preserved_homebrew_state snapshot
  tap_trust_state=$(php_darwin_test_tap_trust_state) || \
    php_darwin_die "could not read the initial $tap trust state"
  printf '%s\n' "$tap_trust_state" > "$tap_trust_before" || \
    php_darwin_die "could not record the initial $tap trust state"
  # A previous unversioned PHP can own the same configuration as the
  # versioned formula under test, even when the target formula is absent.
  : > "$paths_before" || php_darwin_die 'could not record existing Homebrew paths'
  while IFS= read -r managed_path; do
    if [ -e "$brew_prefix/$managed_path" ] || [ -L "$brew_prefix/$managed_path" ]; then
      printf '%s\n' "$managed_path" >> "$paths_before" || exit 1
    fi
  done < <(managed_test_paths)
  if grep -Fxq "$pear_config" "$paths_before"; then
    (umask 077; cat "$brew_prefix/$pear_config" > "$pear_before") || php_darwin_die 'could not snapshot existing PEAR configuration'
  fi
  php_darwin_record_formulae "$installed_before"
  LC_ALL=C sort -u "$installed_before" -o "$installed_before" || \
    php_darwin_die 'could not sort the initial Homebrew formulae'
  brew list --formula --versions > "$installed_versions_before" || \
    php_darwin_die 'could not record preinstalled Homebrew formula versions'
  : > "$extensions_before" || php_darwin_die 'could not record preinstalled PHP extensions'
  while IFS= read -r extension_path; do
    if [ -e "$brew_prefix/$extension_path" ] || [ -L "$brew_prefix/$extension_path" ]; then
      printf '%s\n' "$extension_path" >> "$extensions_before" || \
        php_darwin_die 'could not record a preinstalled PHP extension'
    fi
  done < <(jq -r '(.extensions // [])[].path' "$cache_metadata")
  : > "$default_php_before" || php_darwin_die 'could not record the default PHP formula'
  if [ -L "$brew_prefix/bin/php" ] && [ -x "$brew_prefix/bin/php" ]; then
    default_target=$(readlink "$brew_prefix/bin/php") || php_darwin_die 'could not read the default PHP link'
    case "$default_target" in ../Cellar/*/*/bin/php)
      previous_default=${default_target#../Cellar/}
      previous_default=${previous_default%%/*}
      php_darwin_is_php_formula "$previous_default" || \
        php_darwin_die "unexpected default PHP formula: $previous_default"
      printf '%s\n' "$previous_default" > "$default_php_before" || \
        php_darwin_die 'could not record the default PHP formula'
      ;;
    esac
  fi
  HOMEBREW_DEVELOPER=1 brew untap "$tap" >/dev/null 2>&1 || true
  mkdir -p "${pear_fixture%/*}" || php_darwin_die 'could not create the existing PEAR fixture'
  printf 'preserve-user-pear-package\n' > "$pear_fixture" || \
    php_darwin_die 'could not write the existing PEAR fixture'
  printf 'preserve-existing-homebrew-state\n' > "$sentinel" || php_darwin_die 'could not create the preservation fixture'
  chmod 0444 "$sentinel" || php_darwin_die 'could not protect the preservation fixture'
}

install_cache() {
  local installer=${PHP_DARWIN_TEST_RELEASE_INSTALLER:-$script_dir/../../installer/install-package.sh}
  bash "$installer" "$version" "$build" "$ts" "$archive" || \
    php_darwin_die 'cache installation failed'
  if [ "${PHP_DARWIN_TEST_PREVIOUS_INSTALLER:-false}" = true ] && [ "$build/$ts" = release/nts ]; then
    # Existing clients may retain the previous installer while the release
    # manifest advances. It must still accept the new archive format.
    local previous_installer
    previous_installer="$RUNNER_TEMP/php-darwin-previous-installer-$version.sh"
    # shellcheck source=scripts/tests/helpers/published-installer.sh
    . "$script_dir/../helpers/published-installer.sh"
    php_darwin_fetch_published_installer "$version" "$previous_installer" || \
      php_darwin_die 'could not read the previous release installer'
    printf 'Previous installer SHA256: %s\n' "$(php_darwin_sha256 "$previous_installer")"
    bash "$previous_installer" "$version" "$build" "$ts" "$archive" || \
      php_darwin_die 'previous installer cannot install the repackaged archive'
    "$php_bin" -n "$script_dir/../helpers/openssl-smoke.php" "$brew_prefix/opt/$formula/.brew/$formula.rb" || \
      php_darwin_die 'previous installer left an invalid PHP runtime'
    preserved_homebrew_state check
    rm -f "$previous_installer"
  fi
  if [ "${PHP_DARWIN_TEST_WARM:-false}" = true ] && [ "$build/$ts" = release/nts ]; then
    bash "$script_dir/../../install.sh" "$version" "$build" "$ts" "$archive" || \
      php_darwin_die 'warm cache installation failed'
  fi
  if [ -n "${PHP_DARWIN_TEST_COMPACT:-}" ]; then
    PATH="$brew_prefix/opt/$formula/bin:$PATH" "${PHP_DARWIN_NODE:-node}" "$script_dir/../helpers/test-compact.cjs" \
      "$PHP_DARWIN_TEST_COMPACT" "$cache_metadata" "$brew_prefix/etc/php/$config_id/conf.d" || \
      php_darwin_die 'compact extension validation failed'
  fi
  printf 'Cache installation completed for %s\n' "$asset"
  preserved_homebrew_state check
}

validate_pear() {
  local pear="$brew_prefix/opt/$formula/bin/pear" expected="$brew_prefix/$pear_path" actual
  local defaults="$RUNNER_TEMP/php-darwin-pear-defaults-$fixture_id.conf"
  local user_config="$RUNNER_TEMP/php-darwin-no-user-$fixture_id.conf"
  local PHP_PEAR_PHP_BIN="$php_bin -d display_errors=stderr"
  export PHP_PEAR_PHP_BIN
  [ -f "$paths_before" ] || php_darwin_die 'initial Homebrew path snapshot is missing'
  # Check the packaged defaults independently when the installer correctly
  # preserved a different PEAR path. Isolate both checks from ~/.pearrc.
  if grep -Fxq "$pear_config" "$paths_before"; then
    cmp -s "$pear_before" "$brew_prefix/$pear_config" || php_darwin_die 'existing PEAR configuration changed'
    tar -xOf "$archive" "$pear_config" > "$defaults" || php_darwin_die 'could not read archived PEAR configuration'
    actual=$("$pear" -c "$user_config" -C "$defaults" config-get php_dir) || php_darwin_die 'could not read PEAR defaults'
    [ "$actual" = "$expected" ] && [ -d "$expected" ] || php_darwin_die 'invalid packaged PEAR directory'
    expected=$("$pear" -c "$user_config" -C "$pear_before" config-get php_dir) || php_darwin_die 'invalid prior PEAR configuration'
  fi
  actual=$("$pear" -c "$user_config" config-get php_dir) || php_darwin_die 'PEAR could not read its Homebrew configuration'
  [ "$actual" = "$expected" ] && [ -d "$actual" ] || php_darwin_die 'the shared Homebrew PEAR directory is missing or misconfigured'
  [ "$(cat "$pear_fixture")" = preserve-user-pear-package ] || \
    php_darwin_die 'cache installation did not preserve the existing PEAR packages'
}

validate_runtime() {
  local cached_php_link
  local php_info

  [ -d "$brew_prefix/lib/php/pecl" ] || \
    php_darwin_die 'the shared Homebrew PECL directory is missing'
  [ -L "$brew_prefix/opt/$formula/pecl" ] && [ -d "$brew_prefix/opt/$formula/pecl" ] || \
    php_darwin_die 'the cached PHP PECL link has no directory target'
  validate_pear
  "$brew_prefix/opt/$formula/bin/pecl" version >/dev/null || php_darwin_die 'PECL failed after cache installation'
  cached_php_link=$(jq -er '[.links[] | select(.path == "bin/php") | .target] | select(length == 1) | .[0]' \
    "$cache_metadata") || php_darwin_die 'the cache does not contain a default PHP link'
  [ -L "$brew_prefix/bin/php" ] && \
    [ "$(readlink "$brew_prefix/bin/php")" = "$cached_php_link" ] || \
    php_darwin_die 'the cached PHP link is not the Homebrew default'
  [ "$(command -v php)" = "$brew_prefix/bin/php" ] || \
    php_darwin_die 'the cached PHP binary is not the PATH default'
  command -v php-config >/dev/null 2>&1 || php_darwin_die 'php-config is not linked into the Homebrew prefix'
  [[ "$(php-config --version)" = "$version".* ]] || \
    php_darwin_die 'linked PHP does not match the requested version'
  "$php_bin" --ini || php_darwin_die 'php --ini failed'
  "$php_bin" -d date.timezone=UTC -v || php_darwin_die 'php -v failed'
  "$php_bin" -d date.timezone=UTC -m || php_darwin_die 'php -m failed'
  "$php_config" --version || php_darwin_die 'php-config failed'
  # This is an FPM startup check. A persistent runner may retain JIT settings
  # alongside Xdebug or PCOV, an incompatible combination that crashes PHP 8.0.
  # Override only this process; preserve the installed configuration unchanged.
  "$php_fpm" -d date.timezone=UTC -d opcache.jit_buffer_size=0 -v || php_darwin_die 'php-fpm failed'
  php_info=$("$php_bin" -d date.timezone=UTC -i) || php_darwin_die 'php -i failed'
  grep -F 'Thread Safety' <<< "$php_info" || php_darwin_die 'thread-safety metadata is missing'
  grep -F 'Debug Build' <<< "$php_info" || php_darwin_die 'debug-build metadata is missing'
  "$php_bin" -n "$script_dir/../helpers/openssl-smoke.php" "$brew_prefix/opt/$formula/.brew/$formula.rb" || \
    php_darwin_die 'OpenSSL dependency and cryptography validation failed'

  if [ "$ts" = zts ]; then
    grep -Eq '^Thread Safety => (enabled|yes)$' <<< "$php_info" || php_darwin_die 'PHP is not ZTS'
  else
    grep -Eq '^Thread Safety => (disabled|no)$' <<< "$php_info" || php_darwin_die 'PHP is not NTS'
  fi
  if [ "$build" = debug ]; then
    grep -Eq '^Debug Build => (yes|enabled)$' <<< "$php_info" || php_darwin_die 'PHP is not a debug build'
  else
    grep -Eq '^Debug Build => (no|disabled)$' <<< "$php_info" || php_darwin_die 'PHP is not a release build'
  fi
  if [ "${PHP_DARWIN_REQUIRE_PACKS:-false}" = true ]; then
    optional_names=$("${PHP_DARWIN_NODE:-node}" - "$script_dir/../../installer/install-extensions.cjs" "$version" <<'NODE'
const {packs,supportsPack} = require(process.argv[2]);
console.log(Object.keys(packs).filter(name => supportsPack(name,process.argv[3])).join(' '));
NODE
    ) || php_darwin_die 'could not read optional pack configuration'
    for optional_name in $optional_names; do
      "$php_bin" -r "exit(extension_loaded('$optional_name') ? 0 : 1);" || \
        php_darwin_die "optional $optional_name was not activated by the packaged installer"
    done
    "$php_bin" -d apc.enable_cli=1 "$script_dir/../helpers/apcu-smoke.php" || \
      php_darwin_die 'APCu runtime validation failed'
    "$php_bin" "$script_dir/../helpers/optional-network-smoke.php" || \
      php_darwin_die 'Optional networking extension runtime validation failed'
  fi
  bash "$script_dir/../helpers/check-cached-extensions.sh" \
    "$archive" "$cache_metadata" "$php_bin" "$brew_prefix" "$config_id" || \
    php_darwin_die 'cached extension validation failed'
}

cleanup_homebrew_validation() {
  if [ -e "$sentinel" ] || [ -L "$sentinel" ]; then
    chmod u+w "$sentinel" >/dev/null 2>&1 || true
    rm -f "$sentinel" >/dev/null 2>&1 || true
  fi
  return 0
}

php_darwin_test_install_cleanup() {
  local cleanup_status=$?

  trap - EXIT
  trap '' HUP INT TERM
  if ! cleanup_homebrew_validation; then
    printf 'php-darwin: could not restore the Homebrew validation trust state\n' >&2
    [ "$cleanup_status" -ne 0 ] || cleanup_status=1
  fi
  exit "$cleanup_status"
}

reset_homebrew() {
  local extension
  local extension_path
  local extension_type
  local postinstall_path
  local previous_default
  local reset_formulae
  local target_preinstalled=false
  local tap_trust_before_value
  local trust_status

  cleanup_homebrew_validation || php_darwin_die 'could not clean the previous Homebrew validation state'
  php_darwin_enable_test_cleanup
  [ -f "$installed_before" ] || \
    php_darwin_die 'initial Homebrew formula snapshot is missing; refusing to remove PHP'
  reset_formulae=${RUNNER_TEMP:?}/php-darwin-reset-formulae.txt
  php_darwin_record_formulae "$reset_formulae"
  if grep -Fxq "$formula" "$installed_before"; then
    target_preinstalled=true
  elif grep -Fxq "$formula" "$reset_formulae"; then
    brew uninstall --force --ignore-dependencies "$formula" || \
      php_darwin_die 'could not reset the newly installed PHP formula'
  fi
  while IFS=$'\t' read -r extension extension_type extension_path; do
    [[ "$extension" =~ ^[A-Za-z0-9_]+$ ]] && \
      [[ "$extension_type" =~ ^(extension|zend_extension)$ ]] && \
      [[ "$extension_path" =~ ^(Cellar|lib)/ ]] && \
      [ "${extension_path##*/}" = "$extension.so" ] || \
      php_darwin_die 'cached extension reset path is invalid'
    if grep -Fxq "$extension_path" "$extensions_before"; then
      continue
    fi
    [ -e "$brew_prefix/$extension_path" ] || [ -L "$brew_prefix/$extension_path" ] || continue
    if [ -w "$brew_prefix/${extension_path%/*}" ]; then
      rm -f "$brew_prefix/$extension_path" || php_darwin_die "could not reset cached $extension"
    else
      command -v sudo >/dev/null 2>&1 || \
        php_darwin_die 'sudo is required to reset a protected cached extension'
      sudo -n rm -f "$brew_prefix/$extension_path" || \
        php_darwin_die "could not reset cached $extension in a protected directory"
    fi
  done < <(jq -r '(.extensions // [])[] | [.name,.type,.path] | @tsv' "$cache_metadata")
  rm -f "$pear_fixture" || php_darwin_die 'could not remove the PEAR fixture'
  if [ "$target_preinstalled" = false ]; then
    [ -f "$paths_before" ] || php_darwin_die 'initial Homebrew path snapshot is missing'
    while IFS= read -r postinstall_path; do
      [ -n "$postinstall_path" ] || continue
      grep -Fxq "$postinstall_path" "$paths_before" && continue
      rm -rf "${brew_prefix:?}/${postinstall_path:?}" || \
        php_darwin_die "could not reset $postinstall_path"
    done < <(managed_test_paths)
  fi
  if [ -f "$default_php_before" ]; then
    previous_default=$(cat "$default_php_before") || \
      php_darwin_die 'could not read the previous default PHP formula'
    if [ -n "$previous_default" ]; then
      brew link --overwrite --force "$previous_default" || \
        php_darwin_die "could not restore the previous default PHP formula: $previous_default"
    fi
  fi
  php_darwin_record_formulae "$reset_formulae"
  if [ -f "$installed_before" ]; then
    LC_ALL=C sort -u "$reset_formulae" -o "$reset_formulae" || \
      php_darwin_die 'could not sort Homebrew formulae after reset'
    LC_ALL=C comm -23 "$installed_before" "$reset_formulae" > "${RUNNER_TEMP:?}/php-darwin-removed-after-reset.txt" || \
      php_darwin_die 'could not compare preinstalled Homebrew formulae after reset'
    [ ! -s "${RUNNER_TEMP:?}/php-darwin-removed-after-reset.txt" ] || \
      php_darwin_die 'reset removed a preinstalled Homebrew formula'
  fi
  tap_trust_before_value=$(cat "$tap_trust_before") || \
    php_darwin_die "could not read the initial $tap trust state during reset"
  if [ "$tap_trust_before_value" = false ] && [ "$target_preinstalled" = false ]; then
    if php_darwin_formula_trusted "$tap/$formula"; then
      php_darwin_die "Homebrew uninstall retained trust for $tap/$formula"
    else
      trust_status=$?
      [ "$trust_status" -eq 1 ] || \
        php_darwin_die "could not verify removal of $tap/$formula trust"
    fi
  fi
  cleanup_homebrew_validation || php_darwin_die 'could not clean the Homebrew validation state after reset'
  trap - EXIT HUP INT TERM
  printf 'Reset Homebrew after validating %s\n' "$asset"
}

validate_homebrew() {
  local formula_info=${RUNNER_TEMP:-/tmp}/php-darwin-formula-info.json
  local service_info=${RUNNER_TEMP:-/tmp}/php-darwin-service-info.json
  local installed_after=${RUNNER_TEMP:-/tmp}/php-darwin-installed-after.txt
  local installed_versions_after=${RUNNER_TEMP:-/tmp}/php-darwin-versions-after.txt
  local php_versions_before=${RUNNER_TEMP:-/tmp}/php-darwin-php-versions-before.txt
  local php_versions_after=${RUNNER_TEMP:-/tmp}/php-darwin-php-versions-after.txt
  local new_formulae=${RUNNER_TEMP:-/tmp}/php-darwin-new-formulae.txt
  local removed_formulae=${RUNNER_TEMP:-/tmp}/php-darwin-removed-formulae.txt
  local installed_formula
  local installed_formulae=()
  local missing
  local missing_status
  local tap_branch
  local tap_path
  local tap_repository
  local tap_trust_before_value
  local tap_trust_after
  local tap_list=${RUNNER_TEMP:-/tmp}/php-darwin-taps.txt
  local tap_formula
  local tap_formulae_file=${RUNNER_TEMP:-/tmp}/php-darwin-tap-formulae.txt
  local trust_json
  local trust_status

  php_darwin_enable_test_cleanup

  tap_path=$(brew --repository "$tap") || php_darwin_die "could not resolve the installed $tap repository"
  php_darwin_is_git_worktree "$tap_path" || php_darwin_die "the cache did not install the $tap repository"
  brew tap > "$tap_list" || php_darwin_die 'could not list installed Homebrew taps'
  grep -Fxq "$tap" "$tap_list" || php_darwin_die "Homebrew does not list the cached $tap snapshot"
  tap_repository=$(php_darwin_package_config tap_repository)
  [ "$(git -C "$tap_path" remote get-url origin)" = "$tap_repository" ] || \
    php_darwin_die "the cached $tap snapshot has the wrong origin"
  tap_branch=$(php_darwin_package_config tap_branch)
  bash "$script_dir/../../installer/validate-tap.sh" "$tap_path" "$version" \
    "$(jq -er .source_hash "$cache_metadata")" "$tap_repository" "$source_commit" "$tap_branch" >/dev/null || \
    php_darwin_die "the cached $tap snapshot does not match its published provenance"
  # Private security snapshots deliberately remain pinned to their staged
  # branch; public snapshots must retain their normal update configuration.
  if [ "$(git -C "$tap_path" symbolic-ref --short HEAD)" != php-darwin-staged ]; then
    [ "$(git -C "$tap_path" config "branch.$tap_branch.remote")" = origin ] && \
      [ "$(git -C "$tap_path" config "branch.$tap_branch.merge")" = "refs/heads/$tap_branch" ] || \
      php_darwin_die "the cached $tap snapshot is not configured for updates"
  fi
  tap_trust_before_value=$(cat "$tap_trust_before") || \
    php_darwin_die "could not read the initial $tap trust state"
  case "$tap_trust_before_value" in true|false) ;; *)
    php_darwin_die "invalid initial $tap trust state"
    ;;
  esac
  tap_trust_after=$(php_darwin_test_tap_trust_state) || \
    php_darwin_die "could not read the installed $tap trust state"
  [ "$tap_trust_after" = "$tap_trust_before_value" ] || \
    php_darwin_die 'cache installation changed the Homebrew tap trust state'
  if [ "$tap_trust_after" = false ]; then
    trust_json=$(brew trust --json=v1) || php_darwin_die 'could not read installed Homebrew formula trust'
    jq -er 'if ((.tap_formulae // []) | length) > 0 then .tap_formulae[] else .formula end' \
      "$cache_metadata" > "$tap_formulae_file" || \
      php_darwin_die 'could not read cached custom-tap formulae'
    while IFS= read -r tap_formula; do
      if php_darwin_formula_trusted "$tap/$tap_formula" "$trust_json"; then
        continue
      fi
      trust_status=$?
      [ "$trust_status" -ne 1 ] || \
        php_darwin_die "cache installation did not trust $tap/$tap_formula"
      php_darwin_die "could not verify trust for $tap/$tap_formula"
    done < "$tap_formulae_file"
  fi
  PATH="$php_darwin_root/scripts/cache:$PATH" brew php-darwin-source recipes "$tap/$requested_formula" | jq -er '.[0].file' >/dev/null || \
    php_darwin_die "Homebrew cannot resolve $tap/$requested_formula from the cached tap"

  brew list --versions "$formula" || php_darwin_die 'Homebrew does not list the cached PHP formula'
  missing=$(brew missing "$formula" 2>&1)
  missing_status=$?
  [ "$missing_status" -eq 0 ] || [ -n "$missing" ] || php_darwin_die 'Homebrew dependency validation failed without diagnostics'
  [ -z "$missing" ] || php_darwin_die "Homebrew reports missing dependencies: $missing"
  brew linkage --test "$formula" || php_darwin_die 'Homebrew linkage validation failed'
  preserved_homebrew_state check
  php_darwin_record_formulae "$installed_after"
  LC_ALL=C sort -u "$installed_after" -o "$installed_after" || \
    php_darwin_die 'could not sort the final Homebrew formulae'
  LC_ALL=C comm -23 "$installed_before" "$installed_after" > "$removed_formulae" || \
    php_darwin_die 'could not identify removed Homebrew formulae'
  [ ! -s "$removed_formulae" ] || \
    php_darwin_die "cache extraction removed existing Homebrew formulae: $(tr '\n' ' ' < "$removed_formulae")"
  brew list --formula --versions > "$installed_versions_after" || \
    php_darwin_die 'could not inspect Homebrew formula versions after cache installation'
  awk -v target="$formula" '$1 != target && $1 ~ /^php(@[0-9]+\.[0-9]+)?(-debug)?(-zts)?$/ { print }' \
    "$installed_versions_before" | LC_ALL=C sort -u > "$php_versions_before"
  awk -v target="$formula" '$1 != target && $1 ~ /^php(@[0-9]+\.[0-9]+)?(-debug)?(-zts)?$/ { print }' \
    "$installed_versions_after" | LC_ALL=C sort -u > "$php_versions_after"
  cmp -s "$php_versions_before" "$php_versions_after" || \
    php_darwin_die 'cache installation changed a preinstalled PHP version'
  LC_ALL=C comm -13 "$installed_before" "$installed_after" > "$new_formulae" || \
    php_darwin_die 'could not identify the newly installed Homebrew formulae'
  printf '%s\n' "$formula" >> "$new_formulae" || php_darwin_die 'could not record the PHP formula'
  LC_ALL=C sort -u "$new_formulae" -o "$new_formulae" || \
    php_darwin_die 'could not sort the newly installed Homebrew formulae'
  while IFS= read -r installed_formula; do
    [ -n "$installed_formula" ] && installed_formulae+=("$installed_formula")
  done < "$new_formulae"
  brew info --installed --json=v2 "${installed_formulae[@]}" > "$formula_info" || \
    php_darwin_die 'could not inspect the newly installed Homebrew formulae'
  jq -e --arg formula "$formula" \
    'any(.formulae[]; .name == $formula and (.installed | length > 0))' "$formula_info" >/dev/null || \
    php_darwin_die 'Homebrew cannot read the cached PHP receipt'
  jq -e --rawfile installed "$new_formulae" '
    ($installed | split("\n") | map(select(length > 0))) as $installed |
    all(.formulae[] | select(.name as $name | $installed | index($name));
      .keg_only or (.linked_keg | type == "string" and length > 0))
  ' "$formula_info" >/dev/null || \
    php_darwin_die 'a newly installed non-keg-only Homebrew formula is unlinked'
  jq -e --arg formula "$formula" '
    [.formulae[] |
      select((.name | test("^php(@[0-9]+\\.[0-9]+)?(-debug)?(-zts)?$")) and
        (.linked_keg | type == "string" and length > 0)) |
      .name] == [$formula]
  ' "$formula_info" >/dev/null || php_darwin_die 'the requested PHP formula is not the only linked PHP keg'
  [ "$(cat "$sentinel")" = preserve-existing-homebrew-state ] || \
    php_darwin_die 'cache extraction changed an existing Homebrew configuration file'
  [ "$(stat -f '%Lp' "$sentinel")" = 444 ] || \
    php_darwin_die 'cache extraction changed existing Homebrew configuration permissions'

  brew unlink "$tap/$formula" || php_darwin_die 'Homebrew could not unlink the cached PHP formula'
  brew link --overwrite --force "$tap/$formula" || \
    php_darwin_die 'Homebrew could not relink the cached PHP formula'
  case "$("$brew_prefix/bin/php-config" --version)" in
    "$version".*) ;;
    *) php_darwin_die 'php-config selected the wrong PHP after Homebrew relinking' ;;
  esac

  brew info --json=v2 --formula "$tap/$requested_formula" > "$service_info" || \
    php_darwin_die 'could not inspect the cached PHP service definition'
  jq -e --arg php_fpm "$php_fpm" \
    '.formulae | length == 1 and .[0].service.run[0] == $php_fpm' \
    "$service_info" >/dev/null || php_darwin_die 'the cached PHP service does not run its own php-fpm'
  # Match the startup check: validate the retained FPM configuration without
  # enabling a runner's JIT setting alongside Xdebug or PCOV.
  "$php_fpm" -d opcache.jit_buffer_size=0 -t || php_darwin_die 'the cached PHP-FPM configuration is invalid'

  cleanup_homebrew_validation || php_darwin_die 'could not clean the Homebrew validation state'
  trap - EXIT HUP INT TERM

  printf 'Homebrew validation passed for %s\n' "$asset"
}

case "$stage" in
  prepare) prepare_homebrew ;;
  install) install_cache ;;
  runtime) validate_runtime ;;
  homebrew) validate_homebrew ;;
  reset) reset_homebrew ;;
  all)
    prepare_homebrew
    install_cache
    validate_runtime
    validate_homebrew
    ;;
  *) php_darwin_die 'usage: test-install.sh prepare|install|runtime|homebrew|reset|all' ;;
esac
