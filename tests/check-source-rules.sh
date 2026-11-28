#!/usr/bin/env bash
#
# check-source-rules.sh - Fail if a source file breaks a rule of
# docs/CODING.md or docs/REVIEWING.md that a text scan can check. The scan
# reads calls and imports in the extension, not comments, and the SPDX header
# of each .js and .rs file in the extension and in cli/.
#

set -euo pipefail

PROJECT_ROOT="$(dirname "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)")"
EXTENSION="window-control@carlo9890.github.io"
SPDX_HEADER="// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT"

cd "$PROJECT_ROOT"

# Untracked files too, so that a new file fails before it is committed. A file
# deleted but not staged is still listed, and is skipped.
source_files() {
    git -c core.quotePath=false ls-files --cached --others --exclude-standard -- "$@" |
        while IFS= read -r file; do
            if [[ -f "$file" ]]; then echo "$file"; fi
        done
}

extension_files=$(source_files "$EXTENSION/*.js")
crate_files=$(source_files 'cli/*.js' 'cli/*.rs')

if [[ -z "$extension_files" || -z "$crate_files" ]]; then
    echo "Error: no source file found in $EXTENSION or in cli" >&2
    exit 1
fi

# One <file>:<line>:<code> line for each extension line, comments removed. The
# alternatives before the comments consume strings and escapes, so that a // in
# one of them stays.
code=$(while IFS= read -r file; do
    perl -0777 -pe '
        s{("(?:\\.|[^"\\\n])*"|\x27(?:\\.|[^\x27\\\n])*\x27|`(?:\\.|[^`\\])*`|\\.)|(/\*.*?\*/|//[^\n]*)}
         {defined $1 ? $1 : "\n" x ($2 =~ tr/\n//)}gsex' "$file" |
        awk -v file="$file" '{ print file ":" NR ":" $0 }'
done <<< "$extension_files")

failed=0

report() {
    echo "Error: $1" >&2
    sed 's/^/  /' <<< "$2" >&2
    failed=1
}

# scan <rule> <pattern> <allowed files>: both are PCRE, and the allowed files
# are relative to the extension directory.
scan() {
    local hits
    hits=$(grep -P "^\Q$EXTENSION\E/(?!(?:$3):)[^:]*:\d+:.*(?:$2)" <<< "$code") || [[ $? -eq 1 ]]
    if [[ -n "$hits" ]]; then
        report "$1" "$hits"
    fi
}

PREFERENCES='prefs\.js|prefs/[^:]*'
NOT_PREFERENCES='(?!prefs\.js|prefs/)[^:]*'

# Allowed: the preferences process, which draws with GTK.
scan "extension.js and its imports run in GNOME Shell and never import Gtk, Gdk or Adw: docs/CODING.md#the-extension (keep each module in its process)" \
    '(gi://|imports\.gi\.)(Gtk|Gdk|Adw)\b' "$PREFERENCES"

# Allowed: the GNOME Shell process, which has these libraries.
scan "prefs.js and prefs/ never import Meta, St, Clutter or Shell: docs/CODING.md#the-extension (keep each module in its process)" \
    '(gi://|imports\.gi\.)(Meta|St|Clutter|Shell)\b' "$NOT_PREFERENCES"

# Allowed: window-helpers.js, which defines addTimeout and addIdle, and the
# preferences process, which disable() does not clean up.
scan "start a timeout or an idle with addTimeout or addIdle: docs/CODING.md#the-extension" \
    '\b(timeout|idle)_(add|source_new)|\bset(Timeout|Interval)\s*(\?\.)?\(' "window-helpers\.js|$PREFERENCES"

# Allowed: window-helpers.js, which defines WindowPlacer.
scan "send a frame request through WindowPlacer: docs/CODING.md#the-extension" \
    '\.move_(resize_)?frame\s*(\?\.)?\(' 'window-helpers\.js'

# Allowed: extension.js, for the enable and disable lifecycle.
scan "console.log() is for the enable/disable lifecycle only: docs/REVIEWING.md#quality-rules (log levels)" \
    '\bconsole\.log\s*(\?\.)?\(' 'extension\.js'

# Allowed: nothing.
scan "no dynamic code: docs/REVIEWING.md#quality-rules" \
    '\b(eval|Function)\s*(\?\.)?\(' ''
scan "no processes: docs/REVIEWING.md#quality-rules" \
    '\bspawn_|\bUtil\.(spawn|trySpawn)|\bSubprocess|\bmisc/util\.js|\.launch(_action|_uris|_default_for_uri)?(_async|_as_manager\w*)?\s*(\?\.)?\(' ''

while IFS= read -r file; do
    if [[ "$(head -n 2 "$file")" != "$SPDX_HEADER" ]]; then
        report "the file does not start with the SPDX header: docs/REVIEWING.md#quality-rules" "$file:1"
    fi
done <<< "$extension_files
$crate_files"

if [[ "$failed" -ne 0 ]]; then
    exit 1
fi

echo "The source rules hold in all $(wc -l <<< "$extension_files
$crate_files") files"
