#!/usr/bin/env bash
set -euo pipefail
script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=scripts/lib/lib.sh
. "$script_dir/../../lib/lib.sh"
[ "${GITHUB_ACTIONS:-}" = true ] || php_darwin_die 'published install tests require an Actions runner'
export PHP_DARWIN_REQUIRE_CACHE=true PHP_DARWIN_REQUIRE_PACKS=true PHP_DARWIN_REQUIRE_XDEBUG=true
export PHP_DARWIN_EXTENSIONS=xdebug,pcov,apcu,imagick,mongodb,memcached,swoole,amqp,yaml,ssh2,rdkafka,redis
report="$RUNNER_TEMP/published-series.jsonl"
: > "$report"
while read -r channel version; do
  export PHP_VERSION="$version"
  export PHP_DARWIN_REQUIRE_PCOV=true
  case "$version" in 5.6|7.0) export PHP_DARWIN_REQUIRE_PCOV=false ;; esac
  bash "$script_dir/../helpers/prepare-e2e.sh"
  for phase in cold warm; do
    bash "$script_dir/release.test.sh"
    bash "$script_dir/setup-php.test.sh"
    jq -nc --arg php "$version" --arg phase "$phase" \
      '{php:$php,phase:$phase,source_builds:0,success:true}' >> "$report"
  done
done < <(php_darwin_configured_versions)
