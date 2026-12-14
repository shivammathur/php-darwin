#!/usr/bin/env bash
set -euo pipefail

[ "${GITHUB_ACTIONS:-}" = true ] || { echo 'Homebrew test preparation requires an Actions runner' >&2; exit 1; }
script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

# Archived formulae retain their bottle manifest checksums. Older runner images
# cannot load that DSL in brew missing, even when the cached PHP works already.
# Probe the feature instead of updating compatible runners or changing recipes.
unset HOMEBREW_NO_INSTALL_FROM_API
export HOMEBREW_NO_AUTO_UPDATE=1
export HOMEBREW_NO_INSTALL_CLEANUP=1
export HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK=1
supports_archived_php() {
  brew command trust >/dev/null 2>&1 || return 1
  HOMEBREW_DEVELOPER=1 brew ruby -rformula -e 'exit(BottleSpecification.method_defined?(:manifest_sha256) ? 0 : 1)'
}
if supports_archived_php; then exit 0; fi

printf 'Updating Homebrew for tap trust and archived bottle manifest checksums\n'
bash "$script_dir/../../build/update-homebrew.sh"
if ! supports_archived_php; then
  printf 'Homebrew still lacks tap trust or archived bottle manifest checksums after updating\n' >&2
  exit 1
fi
