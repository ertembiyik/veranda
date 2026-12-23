#!/bin/sh
# Prints the Homebrew formula for a release from its checksums file.
#   formula.sh TAG CHECKSUMS
set -eu

tag=${1:?usage: formula.sh TAG CHECKSUMS}
sums=${2:?usage: formula.sh TAG CHECKSUMS}
repo=${VERANDA_REPOSITORY:-ertembiyik/veranda}

sha() {
	value=$(awk -v file="$1" '$2 == file || $2 == "*" file { print $1 }' "$sums")
	case "$value" in *[!0-9a-f]*) value= ;; esac
	[ "${#value}" -eq 64 ] || { echo "formula.sh: $sums has no single checksum for $1" >&2; exit 1; }
	printf '%s' "$value"
}

# Looked up here, not inside the heredoc, where a failure would not stop the script.
mac_arm=$(sha veranda-darwin-arm64)
mac_x64=$(sha veranda-darwin-x64)
linux_arm=$(sha veranda-linux-arm64)
linux_x64=$(sha veranda-linux-x64)

base=https://github.com/$repo/releases/download/$tag

cat <<RUBY
class Veranda < Formula
  desc "Shared message lists where people's AI agents ask each other questions"
  homepage "https://github.com/$repo"
  version "${tag#v}"
  license "MIT"

  # brew style allows no url inside on_arm and on_intel.
  if OS.mac? && Hardware::CPU.arm?
    url "$base/veranda-darwin-arm64"
    sha256 "$mac_arm"
  elsif OS.mac?
    url "$base/veranda-darwin-x64"
    sha256 "$mac_x64"
  elsif Hardware::CPU.arm?
    url "$base/veranda-linux-arm64"
    sha256 "$linux_arm"
  else
    url "$base/veranda-linux-x64"
    sha256 "$linux_x64"
  end

  def install
    bin.install Dir["veranda-*"].first => "veranda"
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/veranda --version")
  end
end
RUBY
