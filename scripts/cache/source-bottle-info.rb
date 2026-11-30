# Invoked as a Homebrew external command so resolution and bottle selection
# retain Homebrew's initialized platform defaults.
require "formulary"
require "formula_installer"
require "json"
require "pkg_version"
require_relative "bottle-runtime-version"
require_relative "source-bottle-runtime"

PHP_DARWIN_FORMULA_POLICY = JSON.parse(File.read(File.expand_path("../../conf/formula-policy.json", __dir__))).freeze

Formulary.enable_factory_cache!
mode = ARGV.fetch(0)
formulae = JSON.parse(ARGV.fetch(1))
force_source = ARGV[2] == "true"
approved_bottles = JSON.parse(ARGV[3] || "{}")
bottle_baseline = ARGV[4] && JSON.parse(ARGV[4])
raise "Invalid source bottle mode" unless %w[plan seed graph inputs archive].include?(mode)
PHP_DARWIN_BOTTLE_RUNTIME = SourceBottleRuntime.new(approved_bottles, installed: mode == "archive")

def current_installation?(formula)
  # Homebrew requires the current formula version, even if an older keg is
  # still installed. Match Dependency#installed? before skipping an update.
  formula.latest_version_installed? && missing_build_files(formula).empty?
end

def missing_build_files(formula)
  return [] unless formula.latest_version_installed?

  PHP_DARWIN_FORMULA_POLICY.fetch("installed_files").flat_map do |rule|
    next [] unless Regexp.new(rule.fetch("formula")).match?(formula.name)

    rule.fetch("paths").reject { |relative| (formula.latest_installed_prefix/relative).file? }
  end
end

def source_dependencies(formula, planning:, force_source: false, runtime_only: false, ignore_installed: false)
  PHP_DARWIN_BOTTLE_RUNTIME.expand(formula) do |dependent, dep|
    next Dependable::PRUNE if dep.optional? || (dep.test? && !dep.build?) ||
                             PHP_DARWIN_BOTTLE_RUNTIME.from_macos?(dependent, dep)

    if dep.build?
      next Dependable::PRUNE if runtime_only
      building = if planning
        (ignore_installed || !current_installation?(dependent)) &&
          !PHP_DARWIN_BOTTLE_RUNTIME.approved?(dependent) &&
          ((dependent == formula && force_source) || !FormulaInstaller.new(dependent).pour_bottle?)
      else
        # Inputs describe a source build of this formula. Its dependencies are
        # already installed: their runtime requirements matter, their original
        # build tools do not. Keep dependencies tagged both :build and :test.
        dependent == formula
      end
      next Dependable::PRUNE unless building
      # An installed build tool (notably the PHP archive used by extensions)
      # already runs with its installed libraries. Updating that tool's entire
      # runtime graph here can rebuild curl/OpenSSL for an unrelated extension.
      # Apply this to input collection too: the installed tool's receipt records
      # its actual runtime, which can differ from its current formula's graph.
      # Direct extension runtime dependencies still follow normal resolution.
      if !ignore_installed && current_installation?(dep.to_formula)
        next Dependable::KEEP_BUT_PRUNE_RECURSIVE_DEPS
      end
    end
  end
end

def installed_inputs(dependency)
  keg = dependency.any_installed_keg
  raise "Missing build dependency #{dependency.full_name}" unless keg

  tab = Tab.for_keg(keg)
  recipe = keg/".brew/#{dependency.name}.rb"
  raise "Missing installed dependency recipe #{recipe}" unless recipe.file?

  { name: dependency.full_name, version: keg.version.to_s, recipe: recipe.to_s,
    options: tab.used_options.as_flags.sort, compiler: tab.compiler.to_s,
    runtime_dependencies: tab.runtime_dependencies }
end

resolved = formulae.map { |name| Formulary.factory(name) }
requested_names = resolved.map(&:full_name)
if %w[plan seed graph].include?(mode)
  resolved = resolved.flat_map do |formula|
    source_dependencies(formula, planning: true, force_source:, ignore_installed: %w[seed graph].include?(mode))
      .map(&:to_formula) + [formula]
  end.uniq(&:full_name)
end

records = resolved.map do |formula|
  installer = FormulaInstaller.new(formula)
  openssl = formula.deps.find { |dep| dep.name.match?(/\Aopenssl@[0-9]+\z/) && !dep.optional? && !dep.test? }
  record = {
    name: formula.name,
    full_name: formula.full_name,
    requested: requested_names.include?(formula.full_name),
    version: formula.pkg_version.to_s,
    prefix: formula.prefix.to_s,
    recipe: formula.path.to_s,
    installed: current_installation?(formula),
    installed_versions: formula.installed_kegs.map { |keg| keg.version.to_s },
    missing_build_files: missing_build_files(formula),
    select_current: current_installation?(formula) &&
      (!formula.opt_prefix.exist? || formula.opt_prefix.realpath != formula.latest_installed_prefix.realpath),
    bottled: installer.pour_bottle?,
    post_install: formula.post_install_defined? || formula.post_install_steps_defined?,
  }
  if %w[graph inputs].include?(mode) && formula.loaded_from_api?
    record[:recipe] = Utils::Output.redirect_stdout($stderr) { Homebrew::API::Formula.source_download(formula).symlink_location }.to_s
  end
  record[:openssl_major] = openssl.name.split("@").last if openssl
  if record[:installed]
    identity = formula.latest_installed_prefix/".php-darwin-source-sha256"
    record[:installed_source_sha256] = identity.read.strip if identity.file?
  end
  if mode == "graph"
    active = formula.declared_deps.reject do |dep|
      dep.optional? || (dep.test? && !dep.build?) || PHP_DARWIN_BOTTLE_RUNTIME.from_macos?(formula, dep)
    end
    record[:runtime_dependencies] = active.reject(&:build?).map do |dep|
      value = dep.to_formula
      {name: value.full_name, version: value.pkg_version.to_s}
    end.sort_by { |dep| dep[:name] }
    record[:required_formulae] = source_dependencies(formula, planning: true, ignore_installed: true)
      .map { |dep| dep.to_formula.full_name }.uniq.sort
    record[:required_dependencies] = active.map { |dep| dep.to_formula.full_name }
      .select { |name| record[:required_formulae].include?(name) }.uniq.sort
    record[:runtime_formulae] = source_dependencies(formula, planning: false, runtime_only: true)
      .map { |dep| dep.to_formula.full_name }.uniq.sort
  end
  if openssl && %w[plan seed].include?(mode)
    record[:runtime_formulae] = source_dependencies(formula, planning: false, runtime_only: true)
      .map { |dep| dep.to_formula.name }.uniq.sort
  end
  if mode == "plan"
    # Only configuration files recorded in this formula's installed bottles
    # belong to its source-build transaction. Never stage service data in var.
    record[:configuration_files] = formula.installed_kegs.flat_map do |keg|
      root = keg/".bottle"
      (root/"etc").glob("**/*", File::FNM_DOTMATCH)
        .select { |file| file.file? || file.symlink? }
        .map { |file| file.relative_path_from(root).to_s }
    end.uniq.sort
  end
  if %w[plan seed graph].include?(mode) && record[:bottled]
    # Older hosted Homebrew versions select directly from the formula. Newer
    # versions can also select an internal-API bottle through the installer.
    bottle = installer.respond_to?(:selected_bottle) ? installer.selected_bottle : formula.bottle
    record[:bottle] = {
      formula: formula.full_name, version: formula.pkg_version.to_s, tag: bottle.tag.to_s,
      sha256: bottle.resource.checksum.hexdigest, url: bottle.url,
      cached_download: bottle.cached_download.to_s,
    }
    if mode == "graph" && bottle_baseline
      # Read the selected bottle's receipt through Homebrew, including its
      # rebuild/platform identity. An older transitive dependency can disappear
      # when a compatible approved library replaces the one used to bottle it.
      attempt = 0
      begin
        attempt += 1
        bottle.fetch_tab(quiet: true)
      rescue DownloadError => e
        raise if attempt >= 3

        warn "Retrying #{formula.full_name} bottle manifest (#{attempt + 1}/3): #{e.message}"
        sleep(attempt)
        retry
      end
      requirements = bottle.tab_attributes.fetch("runtime_dependencies")
      raise "Invalid bottle dependency metadata for #{formula.full_name}" unless requirements.is_a?(Array)

      record[:bottle_requirement_updates] = requirements.filter_map do |dependency|
        name = dependency.fetch("full_name")
        next unless record[:runtime_formulae].include?(name) && !name.include?("/")

        required = PkgVersion.parse(BottleRuntimeVersion.package_version(dependency))
        if required > Formulary.factory(name).pkg_version
          raise "Recipe snapshot cannot satisfy #{formula.full_name}: #{name} #{required} is required"
        end
        current = bottle_baseline[name]
        name if !current || PkgVersion.parse(current) < required
      end.uniq.sort
    end
  end
  if mode == "archive"
    record[:packages] = (source_dependencies(formula, planning: false, runtime_only: true)
      .map(&:to_formula) + [formula]).uniq(&:full_name).map do |dependency|
        installed_inputs(dependency).merge(prefix: dependency.any_installed_keg.to_s)
      end
      .sort_by { |dependency| dependency[:name] }
  elsif mode == "inputs"
    record[:dependencies] = source_dependencies(formula, planning: false).map do |dep|
      installed_inputs(dep.to_formula)
    end.sort_by { |dep| dep[:name] }
    # Recursive dependencies can expose another major before the formula's
    # direct dependency: libpq now uses ICU 79 while PHP still declares ICU 78.
    # Keep the declared OpenSSL and ICU headers, libraries and .pc files first.
    icu = formula.deps.find { |dep| dep.name.match?(/\Aicu4c@[0-9]+\z/) && !dep.optional? && !dep.test? }
    selected = [openssl, icu].compact.map { |dep| (dep.to_formula.opt_lib/"pkgconfig").to_s }
    record[:pkg_config_path] = selected.join(File::PATH_SEPARATOR) unless selected.empty?
  end
  record
end
puts JSON.generate(records)
