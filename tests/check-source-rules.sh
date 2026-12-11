#!/usr/bin/env bash
#
# check-source-rules.sh - Fail if a source file breaks a rule of
# docs/CODING.md or docs/REVIEWING.md that a text scan can check. The scan
# reads calls and imports in the extension, not comments, and the SPDX header
# of each .js and .rs file in the extension and in cli/.
#
# The review covers what a line scan cannot see: a call or an import that is
# split over lines or destructured, code after a regex literal that holds a
# quote, a backtick or a comment opener, and each file a scan allows. Text in a
# string counts as code.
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
SHARED='rules-files\.js|rules-format\.js|shortcut-list\.js'
SHELL_ONLY="(?!prefs\.js|prefs/|$SHARED)[^:]*"

# Allowed: the preferences process, which draws with GTK.
scan "extension.js and its imports run in GNOME Shell and never import Gtk, Gdk or Adw: docs/CODING.md#the-extension (keep each module in its process)" \
    '(gi://|imports\.gi\.)(Gtk|Gdk|Adw)\b' "$PREFERENCES"

# Allowed: the modules that load only in GNOME Shell, which has these libraries.
scan "prefs.js, prefs/ and the modules they import never import Meta, St, Clutter or Shell: docs/CODING.md#the-extension (keep each module in its process)" \
    '(gi://|imports\.gi\.)(Meta|St|Clutter|Shell)\b' "$SHELL_ONLY"

# Allowed: the preferences process.
scan "a module of GNOME Shell never imports prefs.js or prefs/: docs/CODING.md#the-extension (keep each module in its process)" \
    '["\x27]\./prefs(\.js|/)' "$PREFERENCES"

# Allowed: the modules that load only in GNOME Shell. In prefs/, ./ is prefs/.
scan "the preferences process imports no module of GNOME Shell: docs/CODING.md#the-extension (keep each module in its process)" \
    "[\"\x27]\./(?!prefs/|(?:$SHARED)[\"\x27])[^\"\x27]*\.js" "prefs/[^:]*|$SHELL_ONLY"
scan "the preferences process imports no module of GNOME Shell: docs/CODING.md#the-extension (keep each module in its process)" \
    "[\"\x27]\.\./(?!(?:$SHARED)[\"\x27])[^\"\x27]*\.js" '(?!prefs/)[^:]*'

# Allowed: every other file.
scan "rules-format.js imports nothing: docs/CODING.md#the-extension (keep each module in its process)" \
    '\bimport\b|\bimports\.' '(?!rules-format\.js)[^:]*'

# Allowed: window-helpers.js, which defines SourceSet, and the preferences
# process, which disable() does not clean up.
scan "start a timeout or an idle with the owner's SourceSet: docs/CODING.md#the-extension" \
    '\b(timeout|idle)_(add|source_new)|\bset(Timeout|Interval)\b' "window-helpers\.js|$PREFERENCES"

# Allowed: window-helpers.js, which defines WindowPlacer.
scan "send a frame request through WindowPlacer: docs/CODING.md#the-extension" \
    '\.move_(resize_)?frame\b' 'window-helpers\.js'

# Allowed: extension.js, for the enable and disable lifecycle.
scan "console.log() is for the enable/disable lifecycle only: docs/REVIEWING.md#quality-rules (log levels)" \
    '\bconsole(\?)?\.log\b' 'extension\.js'

# Allowed: nothing. The GJS globals write lines that are visible by default.
scan "log with console, not with the GJS globals: docs/REVIEWING.md#quality-rules (log levels)" \
    '(?<![.\w])(log|logError|print|printerr)\s*(\?\.)?\(' ''

# Allowed: nothing.
scan "no dynamic code: docs/REVIEWING.md#quality-rules" \
    '\beval\b|\bFunction\s*(\?\.)?\(' ''
scan "no processes: docs/REVIEWING.md#quality-rules" \
    '\bspawn_|\bUtil(\?)?\.(spawn|trySpawn)|\bopen_new_window\b|\bshow_uri|\bSubprocess|\bmisc/util\.js|\.launch(_action|_uris|_default_for_uri)?(_async|_as_manager\w*)?\s*(\?\.)?\(' ''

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
