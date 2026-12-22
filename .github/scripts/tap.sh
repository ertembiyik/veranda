#!/bin/sh
# Puts a release's formula into the Homebrew tap, so `brew install ertembiyik/tap/veranda` finds it.
#   tap.sh TAG CHECKSUMS
# Pushes as whoever runs it. Running it again for the same release changes nothing.
set -eu

tag=${1:?usage: tap.sh TAG CHECKSUMS}
sums=${2:?usage: tap.sh TAG CHECKSUMS}
tap=${VERANDA_TAP:-ertembiyik/homebrew-tap}

root=$(cd "$(dirname "$0")/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

git clone --quiet --depth 1 "https://github.com/$tap.git" "$work/repo"
mkdir -p "$work/repo/Formula"
sh "$root/.github/scripts/formula.sh" "$tag" "$sums" > "$work/repo/Formula/veranda.rb"
ruby -c "$work/repo/Formula/veranda.rb" > /dev/null
brew style "$work/repo/Formula/veranda.rb"
# The formula was called `rooms` until 0.7; brew moves those installs over by this file.
rm -f "$work/repo/Formula/rooms.rb"
printf '{\n  "rooms": "veranda"\n}\n' > "$work/repo/formula_renames.json"

cd "$work/repo"
if [ -z "$(git status --porcelain)" ]; then
	echo "tap.sh: the tap already has $tag"
	exit 0
fi
git add --all Formula formula_renames.json
git commit --quiet -m "veranda ${tag#v}"
git push --quiet origin HEAD
echo "tap.sh: pushed veranda ${tag#v} to $tap"
