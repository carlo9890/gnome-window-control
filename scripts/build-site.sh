#!/usr/bin/env bash
#
# Build the GitHub Pages site from README.md and docs/user-guide/ into
# dist/site. The site renders the same Markdown files that GitHub shows: it
# copies them unchanged, so a page has one source. README.md gets front matter
# that puts it under the hero of site/overrides/home.html. Only links to
# LICENSE and CONTRIBUTING.md are pointed at GitHub: any other link that leaves
# the site fails the strict build, as does a hero link to a missing heading.
#
# Usage: scripts/build-site.sh [serve]
#   serve: preview on http://127.0.0.1:8000 instead of a build. It serves a
#          copy: run it again to see an edit.

set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SOURCE="$PROJECT_ROOT/dist/site-src"
REPO_BLOB="https://github.com/carlo9890/gnome-window-control/blob/main"
# --exclude-newer pins Zensical's dependencies too: move the date with a
# Zensical upgrade.
ZENSICAL=(uvx --exclude-newer 2026-12-05 zensical==0.1.5)
OUTSIDE='(LICENSE|CONTRIBUTING\.md)'

rm -rf "$SOURCE"
mkdir -p "$SOURCE/docs"
cp -r "$PROJECT_ROOT/docs/user-guide" "$SOURCE/docs/"
mkdir -p "$SOURCE/docs/images"
cp "$PROJECT_ROOT"/docs/images/*.{gif,svg} "$SOURCE/docs/images/"
cp "$PROJECT_ROOT/site/site.css" "$SOURCE/"
{
    printf -- '---\ntemplate: home.html\nhide:\n  - navigation\n  - toc\n---\n\n'
    sed -E "s#\]\(${OUTSIDE}\)#](${REPO_BLOB}/\1)#g" "$PROJECT_ROOT/README.md"
} > "$SOURCE/README.md"
sed -i -E "s#\]\(\.\./\.\./${OUTSIDE}\)#](${REPO_BLOB}/\1)#g" \
    "$SOURCE"/docs/user-guide/*.md

cd "$PROJECT_ROOT"
if [ "${1:-}" = "serve" ]; then
    "${ZENSICAL[@]}" serve
else
    "${ZENSICAL[@]}" build --strict
    # --strict checks Markdown links only, not the hero's links in home.html.
    home="$PROJECT_ROOT/dist/site/index.html"
    grep -oE 'href="#[^"]+"' "$home" | sed -E 's/href="#(.*)"/\1/' | sort -u |
        while read -r anchor; do
            grep -q "id=\"$anchor\"" "$home" ||
                { echo "The home page links to #$anchor, which no heading has" >&2; exit 1; }
        done
fi
