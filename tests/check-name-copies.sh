#!/usr/bin/env bash
#
# check-name-copies.sh - Fail unless the command table in
# docs/user-guide/wctl.md names the wctl commands in COMMANDS and no other, and
# the four places that hold the extension's D-Bus error names hold the same names.
# The copies are kept by hand.
#

set -euo pipefail

cd "$(dirname "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)")"
INTERFACE="window-control@carlo9890.github.io/dbus-interface.js"
SERVICE="window-control@carlo9890.github.io/dbus-service.js"
CLIENT="cli/src/dbus.rs"
DBUS_GUIDE="docs/user-guide/dbus.md"
WCTL_GUIDE="docs/user-guide/wctl.md"
COMMANDS="cli/src/main.rs"

# A grep with no match ends the script under set -e: the tests below report it.
commands=$(sed -n '/^pub const COMMANDS/,/^];/p' "$COMMANDS" | grep -oP '^\s+"\K[^"]+(?=",)' | sort || true)
# The first cell of a row, where a second command can be a bare name.
guide_commands=$(sed -n '/^## Commands$/,/^## /p' "$WCTL_GUIDE" | grep '^|' | cut -d'|' -f2 |
    grep -oP '`(wctl )?\K[^` ]+(?=`)' | sort || true)

if [[ -z "$commands" || -z "$guide_commands" ]]; then
    echo "Error: no command found in COMMANDS of $COMMANDS or in the Commands table of $WCTL_GUIDE" >&2
    exit 1
fi

failed=0

missing=$(comm -23 <(echo "$commands") <(echo "$guide_commands"))
if [[ -n "$missing" ]]; then
    echo "Error: the Commands table of $WCTL_GUIDE does not name these commands of COMMANDS:" >&2
    echo "$missing" | sed 's/^/  /' >&2
    failed=1
fi

extra=$(comm -13 <(echo "$commands") <(echo "$guide_commands"))
if [[ -n "$extra" ]]; then
    echo "Error: the Commands table of $WCTL_GUIDE names these commands that are not in COMMANDS, or names them twice:" >&2
    echo "$extra" | sed 's/^/  /' >&2
    failed=1
fi

ERROR_NAME='org\.gnome\.Shell\.Extensions\.WindowControl\.\w+'

declare -A error_names
error_names["$INTERFACE"]=$(sed -n '/ERRORS RAISED BY NAME/,/-->/p' "$INTERFACE" | grep -oP "^\s+\K$ERROR_NAME$" || true)
error_names["$SERVICE"]=$(grep -oP "^const DBUS_ERROR_\w+ = '\K$ERROR_NAME(?=')" "$SERVICE" || true)
# rustfmt wraps a long constant, so the name can be on the next line.
error_names["$CLIENT"]=$(grep -zoP "(?m)^const ERROR_\w+: &str =\s+\"\K$ERROR_NAME(?=\")" "$CLIENT" | tr '\0' '\n' || true)
error_names["$DBUS_GUIDE"]=$(sed -n '/^## Errors$/,/^## /p' "$DBUS_GUIDE" | grep -oP "^\| \`\K$ERROR_NAME(?=\` \|)" || true)

all_error_names=$(printf '%s\n' "${error_names[@]}" | sed '/^$/d' | sort -u)

if [[ -z "$all_error_names" ]]; then
    echo "Error: no D-Bus error name found in $INTERFACE, $SERVICE, $CLIENT or $DBUS_GUIDE" >&2
    exit 1
fi

for place in "$INTERFACE" "$SERVICE" "$CLIENT" "$DBUS_GUIDE"; do
    missing=$(comm -23 <(echo "$all_error_names") <(sort <<< "${error_names[$place]}"))
    if [[ -n "$missing" ]]; then
        echo "Error: $place does not hold these D-Bus error names that another place holds:" >&2
        echo "$missing" | sed 's/^/  /' >&2
        failed=1
    fi
done

if [[ "$failed" -ne 0 ]]; then
    exit 1
fi

echo "The wctl guide names all $(echo "$commands" | wc -l) commands, and the four places hold the same $(echo "$all_error_names" | wc -l) D-Bus error names"
