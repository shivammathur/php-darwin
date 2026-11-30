#!/usr/bin/env bash
set -euo pipefail

# Preparing a test must not upgrade or clean up existing PHP dependencies.
export HOMEBREW_NO_AUTO_UPDATE=1
export HOMEBREW_NO_INSTALL_CLEANUP=1
export HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK=1

# Compatibility tests need working archive utilities, not newer tool versions.
# Keep runner-provided tools; never start a source build to prepare a test.
missing=()
for tool in jq zstd; do
  if ! command -v "$tool" >/dev/null 2>&1; then missing+=("$tool"); fi
done
if [ "${#missing[@]}" -eq 0 ]; then exit 0; fi
unset HOMEBREW_NO_INSTALL_FROM_API
script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
"${PHP_DARWIN_NODE:-node}" "$script_dir/archive-tools.cjs" "${missing[@]}"
