#!/usr/bin/env bash
#
# Build the GitHub Pages site from README.md and docs/user-guide/ into
# dist/site. The site renders the same Markdown files that GitHub shows: it
# copies them unchanged, so a page has one source. README.md gets front matter
# that puts it under the hero of site/overrides/home.html. Only a link to a file
# outside the site, such as LICENSE or CONTRIBUTING.md, is pointed at GitHub.
#
# Usage: scripts/build-site.sh [serve]
#   serve: preview on http://127.0.0.1:8000 instead of a build. It serves a
#          copy: run it again to see an edit.

set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SOURCE="$PROJECT_ROOT/dist/site-src"
REPO_BLOB="https://github.com/carlo9890/gnome-window-control/blob/main"
ZENSICAL=(uvx zensical==0.1.5)

rm -rf "$SOURCE"
mkdir -p "$SOURCE/docs"
cp -r "$PROJECT_ROOT/docs/user-guide" "$SOURCE/docs/"
mkdir -p "$SOURCE/docs/images"
cp "$PROJECT_ROOT"/docs/images/*.{gif,svg} "$SOURCE/docs/images/"
cp "$PROJECT_ROOT/site/site.css" "$SOURCE/"
{
    printf -- '---\ntemplate: home.html\nhide:\n  - navigation\n  - toc\n---\n\n'
    sed -E "s#\]\((LICENSE|CONTRIBUTING\.md)\)#](${REPO_BLOB}/\1)#g" "$PROJECT_ROOT/README.md"
} > "$SOURCE/README.md"
sed -i -E "s#\]\(\.\./\.\./([^)]*)\)#](${REPO_BLOB}/\1)#g" \
    "$SOURCE"/docs/user-guide/*.md

cd "$PROJECT_ROOT"
if [ "${1:-}" = "serve" ]; then
    "${ZENSICAL[@]}" serve
else
    "${ZENSICAL[@]}" build --strict
fi
