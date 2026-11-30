# Approved builds need historical Ruby recipes. Keep their Homebrew identity for
# bottle URLs and receipts while reading them directly from the job workspace.
require "global"
require "formulary"

module PhpDarwinWorkspaceRecipes
  ROOT = Pathname.new(ENV.fetch("HOMEBREW_PHP_DARWIN_RECIPES")).realpath
  FORMULAE = ROOT/"Formula"

  def self.recipe(name)
    return unless name.match?(/\A[a-z0-9][a-z0-9@+_.-]*\z/)

    shard = name.start_with?("lib") ? "lib" : name[0]
    file = FORMULAE/shard/"#{name}.rb"
    return file if file.file?

    link = ROOT/"Aliases"/name
    link if link.symlink? && link.file? && link.realpath.to_s.start_with?("#{FORMULAE}/")
  end

  def core_path(name)
    file = PhpDarwinWorkspaceRecipes.recipe(name.to_s)
    file ? file.realpath : super
  end

  def loader_for(ref, *args, **options)
    file = PhpDarwinWorkspaceRecipes.recipe(ref.to_s.delete_prefix("homebrew/core/"))
    return super unless file

    Formulary::FromPathLoader.new(file.realpath, alias_path: (file if file.symlink?), tap: CoreTap.instance)
  end
end

# Homebrew's build subprocess reloads the formula by absolute path.
module PhpDarwinWorkspaceTap
  def from_path(path)
    return CoreTap.instance if File.expand_path(path).start_with?("#{PhpDarwinWorkspaceRecipes::FORMULAE}/")

    super
  end
end

core = CoreTap.instance
core.define_singleton_method(:path) { PhpDarwinWorkspaceRecipes::ROOT }
core.define_singleton_method(:git_repository) { @workspace_git ||= GitRepository.new(path) }
Tap.singleton_class.prepend(PhpDarwinWorkspaceTap)
Formulary.singleton_class.prepend(PhpDarwinWorkspaceRecipes)
