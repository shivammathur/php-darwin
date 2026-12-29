# Split-receipt upstream bottles need their OCI tab when installed by local
# filename. Otherwise Homebrew guesses the tap and loses build/relocation data.
require "formulary"
require "bottle"
require "json"
require "digest"

Formulary.enable_factory_cache!
JSON.parse(ARGV.fetch(0)).each do |record|
  file = Pathname.new(record.fetch("file"))
  raise "Approved bottle checksum differs: #{file}" unless
    Digest::SHA256.file(file).hexdigest == record.fetch("sha256")

  # Older bottles already contain their complete receipt. Leave them unchanged.
  next if Utils::Bottles.receipt_path(file)

  formula = Formulary.factory(record.fetch("formula"))
  raise "Approved bottle formula differs: #{file}" unless
    formula.full_name == record.fetch("formula") && formula.pkg_version.to_s == record.fetch("version")

  bottle = Bottle.new(formula, formula.bottle_specification, Utils::Bottles.tag(record.fetch("tag").to_sym))
  raise "Approved bottle metadata differs: #{file}" unless
    bottle.tag.to_s == record.fetch("tag") && bottle.resource.checksum.hexdigest == record.fetch("sha256") &&
    bottle.url == record.fetch("url")

  # Homebrew matches the manifest's tag AND blob digest before returning its tab.
  # Missing metadata must fail before any installed dependency is replaced.
  bottle.fetch_tab
  tab = bottle.tab_attributes
  raise "Missing approved bottle tab: #{file}" unless tab.is_a?(Hash) && !tab.empty?
  tab = tab.dup
  # Match Homebrew's remote-tab loader: annotations do not authenticate the
  # build prefix. Derive it from the selected tag/recipe, not the OCI payload.
  tab["built_prefix"] = if tab["padded_prefix"]
    bottle.tag.padded_prefix
  else
    cellar = formula.bottle_specification.tag_to_cellar(bottle.tag)
    Pathname(cellar).parent.to_s if cellar.is_a?(String)
  end

  json = {formula.full_name => {formula: {pkg_version: formula.pkg_version.to_s}, bottle: {tags: {
    bottle.tag.to_s => {local_filename: file.basename.to_s, sha256: record.fetch("sha256"), tab: tab}
  }}}}
  File.write(file.sub(/\.(?:\d+\.)?tar\.gz$/, ".json"), JSON.generate(json))
end
