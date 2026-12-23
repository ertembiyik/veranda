#!/bin/sh
# Releases the version in package.json from this Mac: binaries, GitHub Release, Homebrew formula, npm package.
#   bun run release
# Every step can be rerun. npm asks for approval in the browser.
set -eu

version=$(bun -p 'require("./package.json").version')
tag=v$version
git fetch --quiet origin main --tags
[ -z "$(git status --porcelain)" ] || { echo "release: commit or stash your changes first" >&2; exit 1; }
if git rev-parse --quiet --verify "refs/tags/$tag" > /dev/null; then expected=$tag; else expected=origin/main; fi
[ "$(git rev-parse HEAD)" = "$(git rev-parse "$expected^{commit}")" ] || { echo "release: check out $expected first" >&2; exit 1; }

# What ships is built with the Bun that CI tests with, not with whatever this Mac has.
pinned=$(bun -p 'require("./package.json").packageManager.split("@")[1]')
if [ "$(bun --version)" != "$pinned" ]; then
	tools=$(mktemp -d)
	trap 'rm -rf "$tools"' EXIT
	npm install --silent --no-save --prefix "$tools" "bun@$pinned"
	PATH="$tools/node_modules/.bin:$PATH"
	export PATH
	[ "$(bun --version)" = "$pinned" ] || { echo "release: could not get Bun $pinned" >&2; exit 1; }
fi

bun install --frozen-lockfile
bun run verify
bun scripts/build.ts
bun scripts/npm.ts
[ "$("./dist/veranda-darwin-$(uname -m | sed 's/x86_64/x64/')" --version)" = "$version" ]
[ "$(node dist/npm/dist/bin.js --version)" = "$version" ]
(cd dist && shasum -a 256 veranda-* > checksums.txt)

git rev-parse --quiet --verify "refs/tags/$tag" > /dev/null || git tag "$tag"
git push --quiet origin "$tag"
# Binaries differ between builds, so a published release keeps its own and the formula is made from those.
if gh release view "$tag" > /dev/null 2>&1; then
	gh release download "$tag" --pattern checksums.txt --dir dist --clobber
else
	gh release create "$tag" --generate-notes dist/veranda-* dist/checksums.txt
fi
sh .github/scripts/tap.sh "$tag" dist/checksums.txt
npm view "veranda@$version" version > /dev/null 2>&1 || npm publish ./dist/npm --access public
