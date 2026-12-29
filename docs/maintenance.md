# Maintenance

## Layout

| Path | Responsibility |
| --- | --- |
| `.github/actions/`, `.github/workflows/` | Actions integration and orchestration |
| `conf/` | Versions, variants, platforms, archive policies and installer inputs |
| `scripts/build/` | Formula inputs, build preparation, packaging and reports |
| `scripts/cache/` | Upstream/source bottles, build locks and archive checkpoints |
| `scripts/installer/` | Installation helpers and standalone installer generator |
| `scripts/release/` | Update detection, publishing and mirroring |
| `scripts/lib/` | Shared shell, HTTP, hashing and metrics helpers |
| `scripts/tests/` | Regression tests, native checks, fixtures and test helpers |
| `templates/` | JSON and installer substitution templates; no runnable helpers |
| `scripts/install.sh` | Generated standalone installer; public path must remain stable |

Edit source helpers and `conf/install-files`, then regenerate the installer.
Never edit the generated file directly. It embeds readable shell and configuration
and needs no repository checkout or Node runtime during installation.

## Checks

```sh
bash scripts/installer/generate-install.sh
bash scripts/tests/run.sh check        # Syntax, configuration and generated output
bash scripts/tests/run.sh unit         # Isolated cache and reporting behavior
bash scripts/tests/run.sh integration  # Local CLI, filesystem and HTTP fixtures
bash scripts/tests/run.sh              # All local checks
# Requires actionlint and shellcheck on PATH:
actionlint -ignore 'unexpected key "queue" for "concurrency" section'
```

Local tests use temporary directories and simulated commands. Keep credentials
and real Homebrew mutation out of these suites. Names use `*.test.sh` or
`*.test.cjs`; group tests by purpose, not language. Add fixtures only when they
protect behavior that is not already covered. Test output belongs in temporary
directories or Actions artifacts, not checked-in benchmark reports.

`validate.yml` runs `bash scripts/tests/run.sh check` on pushes, pull requests
and manual dispatches. Run `actionlint` and the simulated unit and integration
suites locally.

CI prepares missing dependency bottles, caches PHP using those dependencies,
caches optional extensions using cached PHP and dependencies, and tests installation.
Installation tests never compile packages or compiler probes. `test.yml` checks
existing PHP archives, and `e2e.yml` checks published downloads through unchanged
setup-php on ARM and Intel. Cache transfers retry within bounded limits and fail
after exhaustion; a transfer failure must never be treated as a missing bottle.

```sh
gh workflow run test.yml -R shivammathur/php-darwin \
  -f php-version=8.4 -f run-id=BUILD_RUN_ID -f runner=macos-15-intel
gh workflow run e2e.yml -R shivammathur/php-darwin -f php-version=8.4
```

Tests in `native/` and `e2e/` require workflow-provided state and are not part of
the local runner. Run all applicable suites after installer, cache or workflow
changes, and inspect artifacts and logs as well as job conclusions.

GitHub API steps use the repository's `TOKEN` Actions secret when configured,
with `github.token` as the fallback. Reusable workflows pass `TOKEN` explicitly.
The token needs repository contents and Actions access for release and workflow
operations; keep its value only in Actions secrets.
Push-triggered validation runs only on branches. Keep release tags excluded:
tags created with `TOKEN` emit push events and can recursively start cache tests.

## Build and cache

Each `conf/cached-extensions/<PHP minor>` file contains plain extension names,
one per line. `conf/zend-extensions` lists names requiring the `zend_extension`
INI directive; other names use `extension`. These are build inputs, not runtime
installer configuration.

`conf/versions`, `conf/variants` and `conf/platforms.json` are authoritative.
Builds pin the PHP and extension taps and Homebrew core, run each architecture/variant independently, then
publish only after required compatibility jobs pass. Stable/nightly update
workflows compare relevant formula, runtime dependency, packaging and php-src
inputs before dispatching work. Package metadata records normalized recipe
inputs; new bottles for unrelated platforms do not invalidate existing caches.
Ruby recipe comparisons retain build arguments, dependencies, patches and the selected
platform bottle checksums. Comments, formatting, equivalent DSL calls and the aggregate
OCI index checksum can change while a published pack remains current. New package
records carry both the source checksum and a Ruby syntax fingerprint.

For older releases, `conf/recipe-syntax-baselines.json` maps verified source checksums
to the same fingerprints. The PHP tap's reviewed SDK-path refactor in
`3db03bbae7385f39b54f1423131fb36db95725da` uses its equivalent replacement for
the 20 affected files. An unrecognized legacy record still needs a matching source
or its original build-input fingerprint to qualify for reuse. An older manifest
without dependency provenance requires a controlled refresh.

### Normal and fast refresh

`cache-stable.yml`, `cache-nightly.yml` and `cache-extensions.yml` default to
`fast=false`: check dependency freshness, build/install from prepared bottles,
save caches, package, run native compatibility tests, then publish. PHP also
runs the existing setup-php smoke check after publication.

Set `fast=true` to force the selected refresh, skip dependency freshness checks,
Homebrew diagnostics and native test jobs, and publish directly after packaging.
This mode still consumes approved dependency bottles, preserves archive checksums
and PHP/extension matching, and never compiles build tools. It does not start
setup-php tests automatically or create passing native reports. Matching source
bottles and archive checkpoints remain reusable; `reuse-archives=false` requests
fresh PHP packaging. `force=true` alone retains the normal dependency and test gates.

```sh
gh workflow run cache-nightly.yml -R shivammathur/php-darwin --ref main \
  -f php-version=8.6 -f fast=true
gh workflow run cache-nightly.yml -R shivammathur/php-darwin --ref main \
  -f php-version=8.7 -f fast=true
```

After successful PHP publication, `update-extensions.yml` selects only that PHP
version and carries its fast setting into the extension run. A freshness no-op
or `publish=false` run does not dispatch extensions. Scheduled checks still cover
all configured versions. For a separate extension refresh, dispatch
`cache-extensions.yml` with `php-versions=8.6` and `fast=true` after PHP is published.

Optional extension publication prepares the exact selection once, uploads in up
to eight parallel jobs grouped by PHP runtime variant, then commits the manifests
after every upload succeeds. The publication lock spans all three stages. Failed
upload jobs can be retried using the successful upload receipts and remote objects.

Run the deferred checks separately when ready:

```sh
# PHP artifact checks, repeated for the desired ARM/Intel compatibility runners:
gh workflow run test.yml -R shivammathur/php-darwin --ref main \
  -f php-version=8.6 -f run-id=BUILD_RUN_ID -f runner=macos-15
# Published PHP and supported optional packs through setup-php, cold and warm:
gh workflow run e2e.yml -R shivammathur/php-darwin --ref main \
  -f php-version=8.6 -f optional-packs=true
```

Wait for the optional packs to publish before the second command. This tests the
setup-php release/NTS consumer path on both architectures; it does not certify
debug/ZTS optional packs. Retry failed publication jobs without rebuilding.
`publish.yml` and `publish-extensions.yml` also accept `fast=true` for direct
publication of existing packages. Fast PHP publication accepts space-separated
completed source run IDs with complementary variants (for example, six original
variants plus two supplemental ARM variants). The combined set must have no
conflicting variants and must match the same PHP and tap sources. Default manual
publication still requires the original native compatibility evidence.

`conf/php-cache-baselines.json` acknowledges the October 2026 private security
publications against the current public tap recipes. Each entry is bound to the
published PHP version, original recipe commit, aggregate source hash, and individual
recipe hashes. It changes freshness comparisons only; archive contents and published
build provenance remain unchanged. A different publication no longer matches the
entry, and future changes to the accepted tap recipes invalidate freshness normally.
The PHP 5.6–8.5 entries use `tap_only_updates`: retain the complete published PHP
cache until its PHP tap recipes change, even if dependencies or cached coverage
extensions change. This preserves the accepted releases during dependency-cache
updates for new builds. Later publications no longer match these baselines and
resume normal dependency and coverage-extension freshness checks.
An unacknowledged private recipe mismatch must resolve its original Git baseline
before it can trigger a replacement build.
Compression settings and installer-only changes do not invalidate PHP packages.

The nightly freshness gate defers an unpinned run when the four PHP formulae
reference different php-src commits during separate tap updates. Its job summary
records the deferral, and the next scheduled nightly run checks again. `force`
does not bypass source consistency. Missing or malformed source URLs and an
explicitly pinned inconsistent tap remain errors. Once the formulae agree,
builds retain the exact PHP and extension tap commits checked by the gate;
completing an existing ARM-only release still uses its published source pins.

```sh
gh workflow run cache-bottles.yml -R shivammathur/php-darwin -f seed=true
gh workflow run cache-source-bottles.yml -R shivammathur/php-darwin -f seed=true
gh workflow run cache-stable.yml -R shivammathur/php-darwin -f php-version=8.4
```

During builds, exact upstream bottle digests are read from Cloudflare into
Homebrew's download cache. Misses fall back to Homebrew's concurrent upstream
fetch and are mirrored afterward, one dependency per job. Retain current bottle
downloads on persistent runners. Never substitute an older bottle for a new digest.

ARM64 producers install upstream or verified cached bottles for PHP, normal NTS
extensions, tools and dependencies. A missing bottle is an error; dependency
workers also respect this policy.
This policy is configured by `source_builds` in `conf/platforms.json`: `false`
for ARM64 and `true` for Intel.
`extension_source_builds` permits ARM64 `release/zts`, `debug/nts` and `debug/zts`
extension targets to build on an exact-cache miss because their ABI differs from
the upstream extension bottles. This exception never permits dependency builds
or compilation during a cache-only install. Normal nightly NTS extensions use
upstream bottles too; source identity remains part of the exact variant cache key.
Keep the approved dependencies compatible with upstream PHP/extension bottles;
resolve ABI mismatches by preparing matching dependencies or upstream bottles.
Intel producers can build missing bottles. Consumer installs use published archives.
Trusted staging runs on `main` save and mirror reusable bottles even with
`publish=false`; PHP release manifests remain unchanged until publication.
Packages without usable upstream bottles also use named GitHub Releases for
source bottles and `cache-locks` for build claims. Their bundles use Cloudflare first.
Source-bottle mirroring reads GitHub's authenticated asset API after matching the
recorded filename, size and checksum. Public release-download failures therefore
do not require rebuilding a valid bottle; retry only the failed mirror job.
Keys include software and dependency versions plus the target platform; PHP
extensions additionally include the PHP API and variant. Nightly PHP source
commits identify their software version. Recipe bytes and runner toolchain
changes do not invalidate source bottles. Legacy keys remain readable, with
checksum and software identity verification before reuse. Existing configuration
is restored after source bottling, including failed builds; service data is not staged. Keep configure/make output visible.

Source builds select a formula's declared OpenSSL and ICU majors in both pkg-config
and compiler search paths. This keeps PHP on ICU 78 when libpq introduces ICU 79.
This selection policy is part of the consumer's cache key;
OpenSSL's own cached bottle is unaffected. Dependency approval checks direct
OpenSSL linkage in installed executables, libraries and plugins against the recipe.

Archive checkpoints last seven days and require matching software inputs and
verified payloads. The php-darwin repository revision is provenance only.
Checkpoints are separate from reusable source bottles.
Partial reruns can restore a checkpoint before installing PHP when the run,
pinned taps/core, architecture, variant and toolchain match. Other runs retain
the installed-payload comparison. Missing or invalid checkpoints fall through
to the normal cache/build path.
Checkpoint schema 5 requires a controller that recognizes both the inline and
split Homebrew trust store. Unknown layouts still use the Homebrew CLI.
Source bottles remain reusable.
Normal packaging and Linux repackaging use the same tar writer. The first frame
contains the metadata, controller and shared paths. Aspell and ICU follow in
separate frames, with one tar end marker after the last frame. ICU versions
share a frame to compress common data together on cold installs. Publication
checks each frame digest and records the SHA-256 of each downloadable prefix.
Only a contiguous suffix of exact active kegs with valid receipts can be omitted.
The bootstrap authenticates the whole selected response before running the
controller. A full response to a range request uses the full archive hash.
The controller rechecks omitted kegs before mutation. Each parallel dependency
worker uses the system curl with only the file protocol enabled to seek within
the authenticated local archive. If the local range probe fails, a single tar
reads the archive. All workers finish before the controller restores permissions,
checks links or rolls back.
Archives use Zstd level 19 with `--long=27`; Actions uploads use compression level
zero. Preserve runtime/development files and licenses under the archive policy.
PHP aliases come from the installed `INSTALL_RECEIPT.json`. Packaging verifies
that each alias points to the canonical PHP keg and includes that relative opt
link in both the archive and its managed-link metadata. This applies to all PHP
variants and follows the receipt when the unversioned formula moves to a new minor.

## Publish and installer updates

The installer runs one PHP loader smoke test before committing. Version
identification uses php-config. A failed rollback retains its transaction
directory and reports the recovery path; backups never become release assets
or R2 objects. Compatibility jobs upload rollback diagnostics as workflow
artifacts, excluding the backed-up user files.

Recovery publication validates source workflow provenance, the expected matrix,
successful jobs across attempts, and exact artifact IDs/digests. New runs save
their build plan; older runs use their own checked-in platform configuration.
Use `publish.yml` to retry publication from an existing validated run without
rerunning its reusable build workflow:

```sh
gh workflow run publish.yml -R shivammathur/php-darwin \
  -f php-version=8.4 -f run-id=BUILD_RUN_ID
```

Optional extension publication verifies replacement archives on both origins
before updating manifests. Cleanup protects the union of both manifests during
partial publication, then removes superseded GitHub assets and R2 objects.
Preflight cleanup reserves release capacity; post-publication cleanup failures
are reported and retried on the next publication. An installer with a retired
archive refreshes its manifest once. Installer-only extension publication also
reclaims archives left unreferenced by older publishers.

`conf/extension-cache-baselines.json` binds the verified migration packs to their
archive checksums, PHP version/source and recipe records. These exact packs retain
their bundled dependencies until an extension recipe or PHP compatibility changes.
New publications resume normal dependency freshness checks; `force=true` still
requests a rebuild. Dependency refreshes for new builds do not replace every
working extension cache.

Use `e2e.yml` with `checkout-installer=true` to test candidate installer bytes
against existing published packages. setup-php first runs without installed PHP,
then repeats on the hot path; optional packs must come from the private cache.
Standalone E2E runs require optional packs by default. The PHP publication
workflow tests the PHP archive and bundled coverage modules immediately;
optional packs have separate compatibility gates. Stable packs are reused across
PHP patch releases; nightly packs must match the published PHP source commit.
The action source remains unchanged. The harness supplies hosted-runner context
on repository self-hosted macOS machines and verifies archive provenance, cached
modules and the absence of source builds, because stock setup-php skips the cache
on self-hosted installations.
Performance experiments belong on a new
orphan branch in `shivammathur/test-setup-php`; compare download, verification,
extraction and installation, with timing reports retained as workflow artifacts.
If only compression changes, recompress existing tar bytes on Ubuntu, verify
their decompressed hashes, republish, and remove the temporary workflow. Do not
compile PHP solely to change compression.

Each `php-X.Y` release contains eight architecture/variant archives, a manifest
and `install.sh`. The `tap_snapshot` setting is the archive path
`var/php-darwin/homebrew-php`, relative to the Homebrew prefix. It contains a
shallow Git copy of the exact PHP tap used to build the cache, including formulae
and their shared definitions. The installer validates this snapshot, keeps a
matching installed tap, or uses the bundled tap while preserving existing user
state. This avoids a tap download and mismatched formula definitions during
installation. The snapshot is generated during packaging, not stored in this
repository.

Archives have immutable checksum-addressed names. Verify
checksums, metadata, the complete matrix and public Cloudflare copies before
publishing the installer and manifest. Preserve the manifest schema and asset names.

R2 uses the `php-darwin` bucket and these repository secrets:

- `CF_R2_AWS_ACCESS_KEY_ID`
- `CF_R2_AWS_SECRET_ACCESS_KEY`
- `CF_R2_AWS_S3_ENDPOINT`

The public mirror is `https://artifacts.php-darwin.setup-php.com`. PHP packages
live under `php-X.Y/`; dependency objects live under `homebrew/bottles/sha256/`
and `homebrew/source-bottles/sha256/`. Build locks require `contents: write`
and `actions: read`; archive checkpoint pruning also needs `actions: write`.
Source bottles use named releases: `cache-php`, `cache-imagick`, `cache-mongodb`,
`cache-memcached`, and one `cache-<extension>` release for each other extension.
Shared libraries stay in `cache`. Filenames and display labels identify package
version, macOS, architecture and PHP variant; exact keys and checksums remain intact.
Build claims use `cache-locks` so they cannot exhaust bottle storage. This avoids
GitHub's 1,000-assets-per-release limit without deleting reusable builds.
Ownership reads retry every error up to three attempts, then fail without
deleting the existing claim. A network outage never authorizes a second builder.
Healthy owners remain protected throughout the coordination deadline.
Installations use the Homebrew API. Dependency planning and cache producers read
historical Ruby recipes from a shallow checkout in their job workspace. Recipe
overrides fetch only the approved commits. Tests never compile packages.

Before Homebrew operations, self-hosted macOS jobs run a bounded process preflight.
It only recovers an orphaned portable-Ruby Homebrew install/reinstall/upgrade owned
by the runner user, started before the current job, and holding an exclusive lock
in that architecture's Homebrew prefix. Recovery requires exactly one active
`Runner.Worker` and proves it is the current action's ancestor. Other active jobs,
services, newer processes and ambiguous owners are left alone. Process identities
are checked again before TERM and KILL; termination has a 1.5-second grace period.
Lock files and cached packages are never deleted. Unavailable inspection tools
produce a diagnostic without adding a workflow failure. Hosted runners and local
invocations skip this recovery. Simulated local tests cover process ownership
and recovery decisions without occupying CI runners.

Normal PHP and extension cache jobs consume `conf/dependencies.json`. It pins
Homebrew core and selects the exact dependency bottles for each architecture.
An installed, healthy keg at the approved version can be reused; otherwise the
approved bottle is restored. A different runner compiler, SDK or installed
dependency recipe does not cause an approved build tool such as GCC to compile
again. Targets can compile only when their architecture and variant policy allows it.
An unapproved dependency version or unavailable approved bottle stops with a
dependency-update instruction instead of silently upgrading or compiling it.

Tap dependency changes automatically start `update-dependencies.yml`, checked every
two hours and by the PHP/extension dispatchers. Linux fingerprints track dependency
declarations and bottle blocks independently. For changed bottles, native Homebrew
reads their minimum runtime versions and selects only missing or insufficient
dependencies. Existing source-built and upstream caches remain approved through
recipe or bottle rebuild changes when their versions and runtime dependencies
are compatible. Cold/warm validation still checks their actual linkage.
`automatic=true` runs the same path manually. No native planning is needed when
both declarations and bottles are unchanged.

Each changed formula/architecture gets its own run: linked libraries use
`prepare-dependency.yml`, build tools use `prepare-build-tool.yml`. The shared
implementation validates the immutable parent plan, source pins and successful
prerequisites. All independent workers start together. Workers restore exact
existing bottles and compile only their own target on a cache miss; a missing
prerequisite cannot start an implicit tool build. The Linux coordinator records
run IDs and recovers them by plan digest on a rerun. Retry a failed worker before
rerunning its parent; never create a duplicate for an uncertain dispatch.

After workers pass, both baseline architectures restore the complete candidate
snapshot, check native linkage/runtime, prove cold installs require zero source
builds and verify warm reuse. Mirrored bottles and matching architecture proofs
are required before promotion. PHP and extension jobs only consume this approved
snapshot; they never update build tools. Previous approved source bottles remain
protected during preparation. Source-cache identities remain based on software,
dependency versions and ABI, not on planner or workflow revisions.

`plan-only=true` saves native graphs and worker plans without builds or promotion.
`cache-only=true` skips worker dispatch and fails if a required bottle is missing.
`publish=false` keeps the verified candidate as an artifact. Manual updates accept
`homebrew-core-commit` and space-separated `formulae` for selective updates; an
empty `formulae` in manual mode explicitly advances the full core snapshot.
`bottle-recipes` can pin compatible upstream recipes. `retire-formulae` removes
obsolete snapshot entries only after graph/provenance checks; it never deletes
remote history. Diagnostics and exact worker/candidate identities are artifacts.

Successful dependency approval wakes PHP freshness checks. Each successful PHP
workflow wakes the optional-extension checker after publication and installer
validation. Scheduled checks also recover missed events, defer stale PHP inputs
and avoid duplicate active runs, including queued runs with running jobs. Current
packs do not cause gratuitous installer-only publication; dispatch
`publish-extensions.yml` with `installer-only=true` when deliberately refreshing
the installer.

Dependency updates do not force a PHP rebuild. Subsequent normal cache jobs
compare their actual PHP, extension and runtime dependency inputs as usual.

Refresh an installer without rebuilding PHP or its dependencies:

```sh
gh workflow run mirror.yml -R shivammathur/php-darwin \
  -f php-version=8.4 -f publish-installers=true
```

R2 verification precedes the GitHub installer update. Installer-only changes
normally reuse published archives; recipe/dependency changes need cache builds.

## Installation and troubleshooting

Normal installs prefer GitHub Releases and fall back to Cloudflare, validating
the final checksum before extraction. `PHP_DARWIN_PREFER_MIRROR=true` explicitly
reverses that order and is used during cache construction. Do not change the
normal setup-php download priority or add retries without diagnosing the cause.
Downloads on both origins retry every transport or HTTP error, with at most
three attempts per origin and bounded backoff. Errors still fail after the limit;
archive retries retain full SHA validation before extraction.

Preserve existing PHP kegs, configuration, services and unrelated Homebrew state.
The archive must supply the default `bin/php` link. A writable Homebrew prefix is
required; ordinary installation into a user-owned prefix needs no sudo.
Passwordless sudo remains a prerequisite for setup-php. Its self-hosted path may
reuse installed PHP or invoke Homebrew; direct release tests establish cache
coverage separately.

Production installers and routine install tests contain no elapsed-time probes
or performance gates. Native reports prove archive identity and preservation.
Performance experiments use separate test tooling. Error messages retain the
failing installation phase, and `PHP_DARWIN_VERIFY_RUNTIME=true` enables
additional extension load checks.

Use the `workflow-performance` and per-build timing artifacts to separate runner
queueing, dependency fetching, source compilation and publication. Check cache
miss records, archive metadata and actual links.

## Optional extension archives

`cache-extensions.yml` restores published PHP caches and builds Imagick, MongoDB,
Memcached and Swoole independently. It never compiles PHP or adds these libraries to
the PHP archives. `conf/extension-packs.json` defines the supported versions and
the modules belonging to each pack.

`pack_versions` can restrict a pack to a subset of the configured PHP versions.
Swoole covers PHP 5.6–8.5; the tap has no Swoole formulae for PHP 8.6/8.7.
Planning, dependency preparation and installation skip unsupported combinations.
Native Swoole checks exercise shared tables, including the legacy Swoole 2.x API
used by PHP 5.6, and the timer/event loop on Swoole 4.x and later.
`update-extensions.yml` checks every configured PHP version every six hours,
using the same recipe and published-PHP freshness checks as the cache planner.
Stable PHP patch releases through the configured current stable series do not
invalidate optional packs. Extension and dependency recipe changes still trigger
rebuilds, as do missing or invalid packs. PHP 8.6/8.7 packs continue to track the
exact PHP release and source commit. Use `force=true` on `cache-extensions.yml`
to repair a stable pack when compatibility or another problem requires rebuilding.
The installer continues to require the same PHP minor series, module API,
architecture, debug/release and NTS/ZTS variant, and a successful module-load test.
It dispatches one cache run per version with missing or changed packs, including
separate PHP 8.6 and 8.7 runs. Each run has its own version concurrency lock and
can validate and publish independently. When all packs are current, it dispatches
an installer-only refresh instead of an empty cache build.
All extension publishers share a queued publication lock, so several versions can
finish together without replacing another version's pending publication.
Its optional `after-run` input waits for a successful prerequisite before dispatching;
failed or cancelled prerequisites stop the follow-up. Unchanged packs are skipped;
changed packs reuse the source-bottle cache. Manual cache runs select one PHP version,
extensions and build variants. Use `update-extensions.yml` with a space-separated
`php-versions` list to dispatch several versions separately. Builds run independently
per PHP version, architecture and release/debug × NTS/ZTS variant. Packs within a
variant share PHP and dependency preparation;
compatibility checks share one job per PHP version and runner, covering every
selected build variant and pack. A complete 14-version campaign uses 112 native
build jobs and 42 compatibility jobs. Variant artifacts have distinct names, and
recovery also accepts the older archives grouped only by PHP version and architecture.
Each passing pack is checkpointed separately,
even if another pack in its job fails. Native cache
campaigns run on dispatch or schedule; source changes run the local validation CI.
Publication requires native installation and
functional tests on the build platforms and newer macOS releases.
Each pack must load correctly and preserve PHP and services. Archives
are published to the separate `extensions` release and Cloudflare only after all
selected tests pass. Installer updates are published even when recipes are unchanged.
If publication fails after validation, run `publish-extensions.yml` with that run's
`run-id`. It checks every source build and compatibility job before publishing the
existing artifacts, without rebuilding PHP or extensions.
The source can also be a completed `recover-extensions.yml` run whose plan,
archive reuse, compatibility checks and exact publication selection passed.
This resumes its publisher without rerunning the Ubuntu recovery dependencies.
For an installer-only change, dispatch `publish-extensions.yml` with
`installer-only=true` and no `run-id`. This shares the publication lock and
updates only `install-extensions.cjs` at both origins; archives and manifests
remain unchanged. Validate the installer against existing native packs first.
If builds partly failed or the compatibility workflow needs a fix, run
`recover-extensions.yml` with the completed source `run-id`. It selects only
successful builds and pins their artifact IDs and archive hashes. Optionally set
`php-versions` to a space-separated list to recover only those versions, for
example when another version's PHP API changed after the source run. Omit it to
select all versions; unsupported, duplicate or unavailable selections fail.
A successful compatibility job is reused only when its checksum-verified reports match every
selected archive and confirm preservation of PHP and services.
Only missing or failed groups run the current native checks. The recovery plan
artifact records reused evidence; publication waits for every remaining group.
Failed builds remain excluded and can be rebuilt separately. Missing or expired
artifacts stop recovery; rerunning failed recovery jobs preserves passing work.
Recovery API reads use the same bounded retry policy as publication;
authentication failures and invalid responses fail after the attempt limit.
For an interrupted campaign, pass completed `resume-runs` to `cache-extensions.yml`
in oldest-to-newest order. The latest successful artifact for each pack wins.
Ubuntu jobs download exact artifact IDs, verify archive hashes and native reports,
and retain their bytes; Macs only build unpublished gaps and run compatibility.
Already published variants are retained when their stable PHP minor series or
nightly PHP release/source commit still matches. Normal runs without `resume-runs`
apply full recipe freshness checks.
The planner logs why each pack needs rebuilding. PHP Darwin implementation changes
and repository revisions do not invalidate PHP, extension or dependency caches.
Dependency preparation is handled by `update-dependencies.yml`; a missing approved dependency
fails instead of compiling in an ordinary PHP cache job. Replacing unchanged
software versions requires an explicit cache repair.
This recovery path works for both architectures. Regular Homebrew ARM bottles
cannot replace debug/ZTS or development-PHP extension binaries; missing matching
binaries and Mach-O relocation/signing still require macOS.
Publication resumes by reusing GitHub assets with matching SHA256 digests.
PHP archives, optional packs and dependency bottles share an R2 client using the
AWS CLI's signed S3 API. Existence checks and upload reconciliation use
`HeadObject`, never a public CDN probe. `PutObject` sends `Content-MD5` for R2 to
validate, records SHA256 metadata, and checks the returned ETag plus the stored
object's size, ETag and metadata before reporting success. A missing object after
an apparently successful upload retries the transaction; a lost response reuses
the committed object. Existing multipart objects are verified with a conditional
`GetObject` and SHA256 rather than treating their composite ETag as a file hash.
Single-object uploads support the current archives up to 5 GiB.

Public SHA256 verification happens after origin verification. CDN errors retry
only the public read, never an already verified upload. Existing SHA-addressed
archives first use their ordinary cache URLs; mutable files, new uploads and
failed-read retries use fresh queries to avoid stale responses. Cloudflare
operations have up to three attempts with exponential backoff and a shared budget
of twelve extra attempts per job; GitHub operations retain their separate bounded
policy. Rate-limit delays are capped at thirty seconds.
Immutable PHP and extension read retries resume only locally authenticated prefixes,
validate Content-Range, and check the complete SHA256 before publishing a manifest.
Actions artifact uploads and downloads also get at most three attempts, keeping
their original compression, retention and overwrite settings. Successful steps
are not repeated.
Transfer retries cover every error, including credential and certificate errors,
and stop after three attempts. AWS internal retries are disabled where the outer
loop owns recovery, preventing multiplied attempts. Validation is never bypassed.
Lost upload responses are reconciled with the remote object before another write.
Each version's manifest is committed only after all its selected archives are
verified. An exhausted failure leaves that version incomplete while independent
versions continue; the job still fails if any version remains incomplete.
Publication reports list completed, failed and
remaining versions, plus HTTP timing, received bytes and selected Cloudflare
headers for each verification read, including timeouts. They omit URLs and
credentials. Recover only the remaining versions after diagnosing failures.
Publication has a 30-minute limit. Healthy transfers do not wait or repeat work.
Nightly packs also track the PHP source commit, so a new nightly with the same
version string rebuilds its extension modules while reusing dependency bottles.

Each archive carries private runtime libraries, relocated Mach-O load paths,
licenses and module metadata. The published standalone extension installer
(generated with `node scripts/installer/install-extensions.cjs standalone`)
prefetches requested packs concurrently, then installs only packs matching the
installed PHP API, architecture and build variant. Downloads prefer GitHub Releases
and fall back to Cloudflare. Downloaded packs are verified and extracted in private
temporary directories while PHP setup continues. PHP ABI checks, module loading,
private runtime placement and extension links wait until PHP is ready. No Homebrew
commands run in the extension installer.

### Passing optional extensions to the PHP installer

`install.sh VERSION BUILD THREAD_SAFETY [LOCAL_ARCHIVE] [EXTENSIONS]` accepts
the raw comma-separated extensions input in its fifth argument. The fourth
argument remains the optional local PHP archive; pass an empty string for a
normal release download. setup-php only forwards `INPUT_EXTENSIONS` at its
existing PHP cache call. It contains no pack selector, downloader or enabler.
Preinstalled PHP paths that do not call the cache installer retain setup-php's
normal extension handling.

The readable generated PHP installer embeds `install-extensions.cjs`. When Node
is available it selects unversioned optional packs, excluding explicit disabled,
versioned or source requests and conflicting serializer requests. Preparation
runs while PHP installs; installation waits for successful PHP verification and
requires matching release/source, ABI, architecture and build variant. Optional
failures leave the caller's existing extension fallback available. PHP-only
installation does not require Node or contact extension origins.

Each module in `conf/extension-packs.json` has a `name` and an optional `priority`
from 0 to 99, defaulting to 20. The `cached` list configures Xdebug and PCOV,
which are already included in PHP archives. Memcached sets 30 so its serializers load first.
The generated and published standalone installers embed this configuration;
changing priority does not require rebuilding PHP or extension archives.

The installer uses the same per-extension `conf.d` files as homebrew-extensions:
`20-imagick.ini`, `20-mongodb.ini`, `20-igbinary.ini`, `20-msgpack.ini` and
`30-memcached.ini`. Explicit unversioned Xdebug/PCOV requests use `20-xdebug.ini`
and `20-pcov.ini` before setup-php handles extensions. PHP-only installs keep
these modules disabled, and disabled/versioned/source requests retain the
caller behavior. As in the tap, it replaces matching extension INIs; it also
migrates the old combined `zz-php-darwin-*.ini` files. Unrelated configuration
and modules enabled elsewhere are preserved. Failed activation restores the
previous INIs. Private library/resource variables
are written to `GITHUB_ENV` for subsequent action steps. Standalone users can
source the printed private pack `environment.sh` path. No shell profiles or
services are modified. Optional downloads retry all errors on either origin with at most three attempts,
1/2-second backoff and capped Retry-After. Every promoted archive is SHA-verified.

Memcached packs carry igbinary/msgpack development headers, exposed under
`php-config --include-dir` at `ext/igbinary` and `ext/msgpack`. Headers and modules
are activated and rolled back together. Independently installed serializers are
left untouched; their provider remains responsible for their headers.

The PHP installer preserves newer active dependency kegs' opt and public links.
Missing archived kegs are still tracked for rollback. The runtime smoke test must
pass against the preserved libraries before installation commits; an incompatible
library fails installation rather than downgrading other Homebrew consumers.

### Workflow validation and runner maintenance

`e2e.yml` pins the setup-php implementation and installs PHP and requested
extensions from caches. It checks PHP binary preservation, install provenance,
and module loading after cold and hot installs. `checkout-installer=true`
tests candidate installer bytes against the published archives.

All macOS workflows use explicit versioned runner labels.
`brew config` and `brew doctor` run once after cleanup, before build/test work;
per-variant checks retain receipts, linkage, relinking, FPM and preservation.
The manual `test.yml` and normal architecture tests share the `test-cache` action,
including runner recovery, architecture validation and rollback diagnostics.

Run syntax, workflow lint and local regression checks before pushing changes.
CI tests consume existing cached binaries and fail if they cannot restore them.
Timing and diagnostic upload failures do not block publication;
required archives, compatibility evidence and approval snapshots remain gates.
