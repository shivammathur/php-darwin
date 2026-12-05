#!/usr/bin/env bash
set -euo pipefail
script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=scripts/lib/lib.sh
. "$script_dir/../lib/lib.sh"
# shellcheck source=scripts/lib/retry.sh
. "$script_dir/../lib/retry.sh"

tap_path=${1:?}
repository=${2:?}
commit=${3:?}
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || php_darwin_die "invalid tap commit: $commit"
[ ! -L "$tap_path" ] && [ "$(git -C "$tap_path" rev-parse --show-toplevel)" -ef "$tap_path" ] || \
  php_darwin_die "$tap_path is not an independent Git checkout"
origin=$(git -C "$tap_path" remote get-url origin)
[ "${origin%.git}" = "${repository%.git}" ] || php_darwin_die "$tap_path has an unexpected origin"

if ! git -C "$tap_path" cat-file -e "$commit^{commit}" 2>/dev/null; then
  php_darwin_retry git -C "$tap_path" fetch --depth=1 origin "$commit"
fi
# A previous job can leave tracked recipes modified even when HEAD already matches.
if [ "${GITHUB_ACTIONS:-}" = true ]; then
  git -C "$tap_path" checkout --detach --force "$commit"
else
  git -C "$tap_path" diff --quiet HEAD -- || php_darwin_die "local tap has uncommitted changes: $tap_path"
  git -C "$tap_path" checkout --detach "$commit"
fi
