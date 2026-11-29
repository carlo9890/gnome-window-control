#!/usr/bin/env bash
#
# check-shexli.sh - Fail unless every finding of shexli, the analyzer of
# extensions.gnome.org, is in tests/shexli-allowlist.txt. shexli exits 0 with
# findings, so the result is read from its JSON output.
#
# It needs the network, jq, Python 3.12 or later and, on Debian or Ubuntu, the
# python3-venv package.
#

set -euo pipefail

PROJECT_ROOT="$(dirname "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)")"
# An absolute path: shexli fails on a relative one with a ValueError.
EXTENSION_DIR="$PROJECT_ROOT/window-control@carlo9890.github.io"
ALLOWLIST="$PROJECT_ROOT/tests/shexli-allowlist.txt"

# An entry that is no string of digits gives "unreadable", which meets no
# highest-shell-version: EGO-M-004 is also the code for an invalid entry.
highest_shell_version=$(jq -r '."shell-version"
    | if all(.[]; type == "string" and test("^[0-9]+$")) then map(tonumber) | max else "unreadable" end' \
    "$EXTENSION_DIR/metadata.json")

accepted=" "
while read -r code reason || [[ -n "$code" ]]; do
    [[ -z "$code" || "$code" == "#"* ]] && continue
    required_version=$highest_shell_version
    if [[ "$reason" == highest-shell-version* ]]; then
        if [[ ! "$reason" =~ ^highest-shell-version=[0-9]+( |$) ]]; then
            echo "Error: $code in tests/shexli-allowlist.txt has a highest-shell-version that cannot be read" >&2
            exit 1
        fi
        read -r condition reason <<<"$reason"
        required_version=${condition#*=}
    fi
    if [[ -z "$reason" ]]; then
        echo "Error: $code in tests/shexli-allowlist.txt has no reason" >&2
        exit 1
    fi
    if [[ "$required_version" == "$highest_shell_version" ]]; then
        accepted+="$code "
    fi
done < "$ALLOWLIST"

VENV=$(mktemp -d)
trap 'rm -rf "$VENV"' EXIT
python3 -m venv "$VENV"
# tree-sitter 0.26.0 segfaults shexli 0.2.1.
"$VENV/bin/pip" install -q --disable-pip-version-check \
    'shexli==0.2.1' 'tree-sitter==0.25.2' 'tree-sitter-javascript==0.25.0'

report=$("$VENV/bin/shexli" --format json "$EXTENSION_DIR")
if ! jq -e '.summary.finding_count == (.findings | length)' <<<"$report" >/dev/null; then
    echo "Error: shexli printed no result that can be read" >&2
    exit 1
fi

codes=$(jq -r '.findings[].rule_id' <<<"$report" | sort -u)
rejected=0
for code in $codes; do
    if [[ "$accepted" != *" $code "* ]]; then
        echo "Error: shexli reports $code, which tests/shexli-allowlist.txt does not accept:" >&2
        jq --arg code "$code" '.findings[] | select(.rule_id == $code) | .message, .evidence' <<<"$report" >&2
        rejected=1
    fi
done

if [[ "$rejected" -ne 0 ]]; then
    exit 1
fi
jq -r --arg root "$EXTENSION_DIR/" '.findings[] | .rule_id as $code | .evidence[]
    | "accepted: \($code) \(.path | ltrimstr($root))\(if .line then ":\(.line)" else "" end) \(.snippet)"' <<<"$report"
echo "shexli reports no finding outside tests/shexli-allowlist.txt"
