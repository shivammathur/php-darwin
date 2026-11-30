#!/usr/bin/env bash
set -euo pipefail
[ "${GITHUB_ACTIONS:-}" = true ] || exit 1
script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=scripts/lib/retry.sh
. "$script_dir/../lib/retry.sh"

# A global brew update also updates installed taps and refuses shallow ones.
# Fast-forward only the brew client, using the same stable release channel.
repository=$(brew --repository)
release=$(php_darwin_retry git -C "$repository" ls-remote --sort=-v:refname --refs origin 'refs/tags/[0-9]*' |
  awk '$2 ~ /^refs\/tags\/[0-9]+\.[0-9]+\.[0-9]+$/ && !tag { tag = $2 } END { print tag }')
[ -n "$release" ] || { echo 'Could not find the stable Homebrew release' >&2; exit 1; }
php_darwin_retry git -C "$repository" fetch --no-tags origin "$release:$release"
git -C "$repository" merge --ff-only --no-stat "$release"
