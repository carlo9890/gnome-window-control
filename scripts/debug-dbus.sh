#!/usr/bin/env bash
#
# Debug script to test Window Control D-Bus methods
# Run this on the bus of a nested or headless GNOME Shell (docs/RUNNING.md)
#
# Usage: debug-dbus.sh [--real-session-ok]

set -uo pipefail

REAL_SESSION_FLAG="--real-session-ok"

if [[ $# -gt 1 || ( $# -eq 1 && "$1" != "$REAL_SESSION_FLAG" ) ]]; then
    echo "Usage: $0 [$REAL_SESSION_FLAG]" >&2
    exit 2
fi

if [[ "${1:-}" != "$REAL_SESSION_FLAG" ]]; then
    LOGIN_BUS=$(systemctl --user show-environment 2>/dev/null | sed -n 's/^DBUS_SESSION_BUS_ADDRESS=//p')
    if [[ -z "${DBUS_SESSION_BUS_ADDRESS:-}" || -z "$LOGIN_BUS" || "$DBUS_SESSION_BUS_ADDRESS" == "$LOGIN_BUS" ]]; then
        echo "Refusing to run: DBUS_SESSION_BUS_ADDRESS is unset or is the login session bus," >&2
        echo "or systemctl --user show-environment reports no login session bus to compare it with." >&2
        echo "This script changes the first window of the shell on that bus." >&2
        echo "Point DBUS_SESSION_BUS_ADDRESS at a nested or headless shell, or pass $REAL_SESSION_FLAG." >&2
        exit 1
    fi
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"
OUTPUT_DIR="$PROJECT_ROOT/output"
mkdir -p "$OUTPUT_DIR"

OUTPUT_FILE="$OUTPUT_DIR/debug-$(date +%Y%m%d-%H%M%S).txt"

DBUS_DEST="org.gnome.Shell"
DBUS_PATH="/org/gnome/Shell/Extensions/WindowControl"
DBUS_IFACE="org.gnome.Shell.Extensions.WindowControl"

call() {
    gdbus call --session --dest "$DBUS_DEST" --object-path "$DBUS_PATH" --method "$DBUS_IFACE.$1" "${@:2}" 2>&1
}

show() {
    echo "=== $1 ==="
    call "${@:2}"
    echo ""
}

section() {
    echo "============================================"
    echo "=== $1 ==="
    echo "============================================"
    echo ""
}

# gdbus prints the JSON as a GVariant string: in double quotes when it holds an
# apostrophe, with each backslash and quote escaped. Undo exactly that.
list_detailed() {
    call ListDetailed | \
        sed -E "s/^\\(['\"]//; s/['\"],\\)\$//; s/\\\\([\\\\'\"])/\\1/g"
}

# gdbus parses an argument as GVariant text before it falls back to a plain
# string. A quoted literal reaches the method unchanged, and cannot fail to
# parse and so print the title into the output.
gvariant_string() {
    local s=${1//\\/\\\\}
    printf '"%s"' "${s//\"/\\\"}"
}

{
    echo "Window Control D-Bus Debug"
    echo "=========================="
    echo "Date: $(date)"
    echo "GNOME Shell: $(gnome-shell --version 2>/dev/null || echo 'unknown')"
    echo ""

    echo "=== GetFocused (window id) ==="
    call GetFocused | sed -E 's/^\(uint64 ([0-9]+),.*/\1/'
    echo ""

    WINDOW_LIST=$(list_detailed)

    echo "=== ListDetailed (window ids) ==="
    echo "$WINDOW_LIST" | jq -c '[.[].id]' 2>/dev/null || echo "(jq not available or invalid JSON)"
    echo ""

    WINDOW_ID=$(echo "$WINDOW_LIST" | jq -r '.[0].id // empty' 2>/dev/null)

    if [[ -n "$WINDOW_ID" ]]; then
        WINDOW_TITLE=$(echo "$WINDOW_LIST" | jq -r '.[0].title // empty' 2>/dev/null)
        WINDOW_CLASS=$(echo "$WINDOW_LIST" | jq -r '.[0].wm_class // empty' 2>/dev/null)
        WINDOW_PID=$(echo "$WINDOW_LIST" | jq -r '.[0].pid // empty' 2>/dev/null)
        WINDOW_WORKSPACE=$(echo "$WINDOW_LIST" | jq -r '.[0].workspace_index // 0' 2>/dev/null)
        WINDOW_MONITOR=$(echo "$WINDOW_LIST" | jq -r '.[0].monitor_index // 0' 2>/dev/null)

        echo "=== Testing with Window ID: $WINDOW_ID ==="
        echo "    PID: $WINDOW_PID"
        echo "    Workspace: $WINDOW_WORKSPACE"
        echo "    Monitor: $WINDOW_MONITOR"
        echo ""

        section "BASIC METHODS"
        show "GetGeometry $WINDOW_ID" GetGeometry "$WINDOW_ID"
        show "Activate $WINDOW_ID" Activate "$WINDOW_ID"
        show "Focus $WINDOW_ID" Focus "$WINDOW_ID"

        section "ACTIVATION BY CRITERIA"
        if [[ -n "$WINDOW_TITLE" ]]; then
            show "ActivateByTitle (title of $WINDOW_ID)" ActivateByTitle "$(gvariant_string "$WINDOW_TITLE")"
            show "ActivateByTitleSubstring (title prefix of $WINDOW_ID)" ActivateByTitleSubstring "$(gvariant_string "${WINDOW_TITLE:0:5}")"
        else
            echo "=== ActivateByTitle - SKIPPED (no title) ==="
            echo ""
            echo "=== ActivateByTitleSubstring - SKIPPED (no title) ==="
            echo ""
        fi

        if [[ -n "$WINDOW_CLASS" ]]; then
            show "ActivateByWmClass (wm_class of $WINDOW_ID)" ActivateByWmClass "$(gvariant_string "$WINDOW_CLASS")"
        else
            echo "=== ActivateByWmClass - SKIPPED (no wm_class) ==="
            echo ""
        fi

        if [[ -n "$WINDOW_PID" ]]; then
            show "ActivateByPid $WINDOW_PID" ActivateByPid "$WINDOW_PID"
        else
            echo "=== ActivateByPid - SKIPPED (no pid) ==="
            echo ""
        fi

        show "ActivateByTitle (non-existent) 'ThisTitleDoesNotExist12345'" ActivateByTitle "ThisTitleDoesNotExist12345"
        show "ActivateByWmClass (non-existent) 'NonExistentClass99'" ActivateByWmClass "NonExistentClass99"
        show "ActivateByPid (invalid) 999999999" ActivateByPid 999999999

        section "MINIMIZE / UNMINIMIZE"
        show "Minimize $WINDOW_ID" Minimize "$WINDOW_ID"
        sleep 0.5
        echo "=== Verify minimized state ==="
        list_detailed | jq ".[] | select(.id == $WINDOW_ID) | {is_minimized}" 2>/dev/null || echo "(jq not available)"
        echo ""
        show "Unminimize $WINDOW_ID" Unminimize "$WINDOW_ID"
        sleep 0.5

        section "MAXIMIZE / UNMAXIMIZE"
        show "Maximize $WINDOW_ID" Maximize "$WINDOW_ID"
        sleep 0.5
        echo "=== Verify maximized state ==="
        list_detailed | jq ".[] | select(.id == $WINDOW_ID) | {is_maximized}" 2>/dev/null || echo "(jq not available)"
        echo ""
        show "Unmaximize $WINDOW_ID" Unmaximize "$WINDOW_ID"
        sleep 0.5

        section "FULLSCREEN / UNFULLSCREEN"
        show "Fullscreen $WINDOW_ID" Fullscreen "$WINDOW_ID"
        sleep 0.5
        echo "=== Verify fullscreen state ==="
        list_detailed | jq ".[] | select(.id == $WINDOW_ID) | {is_fullscreen}" 2>/dev/null || echo "(jq not available)"
        echo ""
        show "Unfullscreen $WINDOW_ID" Unfullscreen "$WINDOW_ID"
        sleep 0.5
        echo "=== Verify unfullscreen state ==="
        list_detailed | jq ".[] | select(.id == $WINDOW_ID) | {is_fullscreen}" 2>/dev/null || echo "(jq not available)"
        echo ""

        section "SET ABOVE (ALWAYS ON TOP)"
        show "SetAbove $WINDOW_ID true" SetAbove "$WINDOW_ID" true
        sleep 0.5
        echo "=== Verify above state ==="
        list_detailed | jq ".[] | select(.id == $WINDOW_ID) | {is_above}" 2>/dev/null || echo "(jq not available)"
        echo ""
        show "SetAbove $WINDOW_ID false" SetAbove "$WINDOW_ID" false
        sleep 0.5

        section "SET STICKY (ALL WORKSPACES)"
        show "SetSticky $WINDOW_ID true" SetSticky "$WINDOW_ID" true
        sleep 0.5
        echo "=== Verify sticky state ==="
        list_detailed | jq ".[] | select(.id == $WINDOW_ID) | {is_on_all_workspaces}" 2>/dev/null || echo "(jq not available)"
        echo ""
        show "SetSticky $WINDOW_ID false" SetSticky "$WINDOW_ID" false
        sleep 0.5
        echo "=== Verify unsticky state ==="
        list_detailed | jq ".[] | select(.id == $WINDOW_ID) | {is_on_all_workspaces}" 2>/dev/null || echo "(jq not available)"
        echo ""

        section "MOVE / RESIZE / MOVERESIZE"
        show "Move $WINDOW_ID 100 100" Move "$WINDOW_ID" 100 100
        sleep 0.5
        show "GetGeometry after Move" GetGeometry "$WINDOW_ID"
        show "Resize $WINDOW_ID 800 600" Resize "$WINDOW_ID" 800 600
        sleep 0.5
        show "GetGeometry after Resize" GetGeometry "$WINDOW_ID"
        show "MoveResize $WINDOW_ID 50 50 640 480" MoveResize "$WINDOW_ID" 50 50 640 480
        sleep 0.5
        show "GetGeometry after MoveResize" GetGeometry "$WINDOW_ID"

        section "FINAL STATE"
        echo "=== Final state of $WINDOW_ID ==="
        list_detailed | jq -c ".[] | select(.id == $WINDOW_ID) | {frame_rect, is_minimized, is_maximized, is_fullscreen, is_above, is_on_all_workspaces, workspace_index, monitor_index}" 2>/dev/null || echo "(jq not available)"
        echo ""

        section "CLOSE WINDOW (SKIPPED - destructive)"
        echo "NOTE: Close method not tested automatically as it would close the test window."
        echo "To test Close manually:"
        echo "  gdbus call --session --dest $DBUS_DEST --object-path $DBUS_PATH --method $DBUS_IFACE.Close $WINDOW_ID"
        echo ""

    else
        echo "=== No windows found to test with ==="
        echo ""
    fi

    section "ERROR HANDLING TESTS"
    show "Activate (invalid ID 999999999)" Activate 999999999
    show "Focus (invalid ID 999999999)" Focus 999999999
    show "GetGeometry (invalid ID 999999999)" GetGeometry 999999999
    show "Minimize (invalid ID 999999999)" Minimize 999999999
    show "Maximize (invalid ID 999999999)" Maximize 999999999
    show "Fullscreen (invalid ID 999999999)" Fullscreen 999999999
    show "SetAbove (invalid ID 999999999)" SetAbove 999999999 true
    show "SetSticky (invalid ID 999999999)" SetSticky 999999999 true
    show "Move (invalid ID 999999999)" Move 999999999 0 0
    show "Resize (invalid ID 999999999)" Resize 999999999 100 100
    show "MoveResize (invalid ID 999999999)" MoveResize 999999999 0 0 100 100
    show "Close (invalid ID 999999999)" Close 999999999

    echo "=== Done ==="

} > "$OUTPUT_FILE" 2>&1

echo "Debug output saved to: $OUTPUT_FILE"
echo "Contents:"
echo "----------------------------------------"
cat "$OUTPUT_FILE"
