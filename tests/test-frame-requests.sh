#!/usr/bin/env bash
#
# test-frame-requests.sh - Requests a window gets before it has answered an
# earlier one
#
# On Wayland a window takes a new size only when its client answers, and mutter
# then applies the position of that request. So this suite sends several
# requests without a pause, to a client that answers at once and to one that
# answers late (tests/frame-client.py), and asserts that the last one wins.
# A state-changing suite: it moves, maximizes and closes its own windows.
#

source "$(dirname "$0")/test-helper.sh"
source "$(dirname "$0")/geometry-helper.sh"

CLIENT="$(dirname "$0")/frame-client.py"
INJECT="$(dirname "$0")/inject-keys.js"
CLIENT_PIDS=()
trap close_clients EXIT

# Open a window of the test client. Sets CLIENT_ID.
# Usage: open_client <TITLE> [CLIENT OPTION...]
open_client() {
    "$CLIENT" "$@" >/dev/null &
    CLIENT_PIDS+=($!)
    CLIENT_ID=$("$WCTL" wait -p $! --timeout 10 2>/dev/null || echo "")
    if [[ -z "$CLIENT_ID" ]]; then
        echo -e "${RED}ERROR${RESET}: no window of the test client after 10 seconds"
        exit 1
    fi
}

close_clients() {
    (( ${#CLIENT_PIDS[@]} == 0 )) || kill "${CLIENT_PIDS[@]}" 2>/dev/null || true
}

# Wait until the test window has answered everything asked of it. A frame that
# never settles fails the assertion after it, not the whole suite.
settle() {
    gdbus call --session --dest org.gnome.Shell \
        --object-path /org/gnome/Shell/Extensions/WindowControl \
        --method org.gnome.Shell.Extensions.WindowControl.WaitForGeometry \
        "$TEST_WINDOW_ID" 300 8000 >/dev/null 2>&1 || true
}

# Put the test window on the first monitor at 200,150 with 900x600, in no
# special state, then in each STATE (a wctl command) in turn.
# Usage: start_from [STATE...]
start_from() {
    local state
    "$WCTL" activate "$TEST_WINDOW_ID" >/dev/null
    for state in unfullscreen unmaximize "move-to-monitor 0" "place 200 150 900 600" "$@"; do
        send "$state"
        settle
    done
}

# Send commands to the test window without a pause between them. The window ID
# goes in after the command name.
# Usage: send <COMMAND...>
send() {
    local command name arguments
    for command in "$@"; do
        read -r name arguments <<< "$command"
        # shellcheck disable=SC2086  # the arguments are separate words
        "$WCTL" "$name" "$TEST_WINDOW_ID" $arguments >/dev/null
    done
}

# Assert the monitor and the frame of the test window. "-" is any value.
# Usage: assert_window <MONITOR> <X|-> <Y|-> <WIDTH> <HEIGHT> <LABEL>
assert_window() {
    local monitor="$1" label="$6" field actual expected
    assert_equals "$(get_window_field .monitor_index)" "$monitor" "$label: monitor"
    for field in x:"$2" y:"$3" width:"$4" height:"$5"; do
        expected="${field#*:}"
        [[ "$expected" == - ]] && continue
        actual=$(get_window_field ".frame_rect.${field%%:*}")
        assert_within "$actual" "$expected" "$GEOM_TOLERANCE" "$label: ${field%%:*} (expected $expected)"
    done
}

echo "========================================"
echo "Frame request tests"
echo "========================================"

require_extension

if [[ -z "${WAYLAND_DISPLAY:-}" ]] || ! command -v python3 >/dev/null; then
    echo -e "${YELLOW}SKIP${RESET}: the test client needs WAYLAND_DISPLAY and python3"
    exit 0
fi

MONITORS=$("$WCTL" monitors --json | jq length)

open_client "auto-test:other"
OTHER_ID="$CLIENT_ID"
open_client "auto-test:instant"
INSTANT_ID="$CLIENT_ID"
open_client "auto-test:slow" --delay 200
SLOW_ID="$CLIENT_ID"

# ============================================================================
# A client that answers late can answer once for two changes, or with a frame
# that changes nothing. A new frame must not wait 2 s for an answer that does
# not come.
# ============================================================================

test_answer_that_changes_nothing() {
    local x y width height
    if (( MONITORS < 2 )); then
        skip "$1: a tile after unfullscreen and unmaximize needs a second monitor"
        return
    fi
    # The second monitor has no top bar: its workarea is the whole monitor, so
    # an unfullscreen of a maximized window leaves the frame as it is.
    read -r x y width height <<< "$(read_workarea 1)"
    start_from "move-to-monitor 1" maximize fullscreen
    send unfullscreen unmaximize "place $x $y $((width / 4)) $height"
    sleep 1.3
    assert_window 1 "$x" "$y" "$((width / 4))" "$height" "$1: a place after unfullscreen and unmaximize lands in 1.3 s"
}

# ============================================================================
# Mutter sends a window its last frame again when its focus changes. The answer
# to that must not undo a move.
# ============================================================================

test_focus_change() {
    start_from maximize
    "$WCTL" activate "$OTHER_ID" >/dev/null
    settle
    send unmaximize activate "move 300 200"
    settle
    assert_window 0 300 200 900 600 "$1: a move after unmaximize and activate"

    start_from
    "$WCTL" activate "$OTHER_ID" >/dev/null
    settle
    send "resize 640 480" activate "move 300 200"
    settle
    assert_window 0 300 200 640 480 "$1: a move after resize and activate"
}

# ============================================================================
# The answer to a change made just before the answer to an older one comes as
# late as that one did. A move must wait for it.
# ============================================================================

test_change_just_before_an_answer() {
    open_client "auto-test:very-slow" --delay 450
    TEST_WINDOW_ID="$CLIENT_ID"
    start_from
    send maximize
    sleep 0.38
    send unmaximize "move 300 200"
    settle
    assert_window 0 300 200 900 600 "a move after an unmaximize made just before the answer to a maximize"
}

# ============================================================================
# The late answer to an older request must not take the window back to the
# monitor it left.
# ============================================================================

test_move_to_monitor() {
    if (( MONITORS < 2 )); then
        skip "$1: move-to-monitor before an answer needs a second monitor"
        return
    fi
    start_from maximize
    send unmaximize "resize 640 480" "move-to-monitor 1"
    settle
    assert_window 1 - - 640 480 "$1: move-to-monitor after unmaximize and resize"

    start_from
    send "resize 700 500" "resize 640 480" "move-to-monitor 1"
    settle
    assert_window 1 - - 640 480 "$1: move-to-monitor after two resizes"

    start_from
    send maximize unmaximize "move-to-monitor 1"
    settle
    assert_window 1 - - 900 600 "$1: move-to-monitor after maximize and unmaximize"

    start_from maximize
    send unmaximize "move-to-monitor 1" maximize
    settle
    assert_window 1 - - "$(read_workarea 1 | cut -d' ' -f3)" "$(read_workarea 1 | cut -d' ' -f4)" \
        "$1: maximize after move-to-monitor"
    assert_equals "$(get_window_field .is_maximized)" "true" "$1: maximize after move-to-monitor stays"

    # wctl computes the tile on the monitor that the extension reports.
    local x y width height
    read -r x y width height <<< "$(read_workarea 1)"
    read -r x y width height <<< "$(resolve_tile_geometry left "$x" "$y" "$width" "$height")"
    start_from
    "$WCTL" activate "$OTHER_ID" >/dev/null
    settle
    send "resize 640 480" activate "move-to-monitor 1" "tile left"
    settle
    assert_window 1 "$x" "$y" "$width" "$height" "$1: tile after resize, activate and move-to-monitor"
}

# ============================================================================
# Mutter restores a window to the frame it had at the maximize or the
# fullscreen. A new frame asked for just before counts, answered or not.
# ============================================================================

# Usage: assert_restored <LABEL> <X> <Y> <WIDTH> <HEIGHT> <END> <COMMAND...>
# Sends the COMMANDs, ends the state with END and asserts the frame.
assert_restored() {
    local label="$1" monitor=0
    (( $2 < 1920 )) || monitor=1
    start_from
    send "${@:7}"
    settle
    send "$6"
    settle
    assert_window "$monitor" "$2" "$3" "$4" "$5" "$label"
}

test_frame_before_a_state() {
    local x y width height
    read -r x y width height <<< "$(resolve_tile_geometry left "$wa_x" "$wa_y" "$wa_w" "$wa_h")"
    assert_restored "$1: tile, fullscreen, unfullscreen" "$x" "$y" "$width" "$height" \
        unfullscreen "tile left" fullscreen
    assert_restored "$1: tile, maximize, unmaximize" "$x" "$y" "$width" "$height" unmaximize "tile left" maximize
    assert_restored "$1: tile, fullscreen and unfullscreen at once" "$x" "$y" "$width" "$height" \
        activate "tile left" fullscreen unfullscreen
    if (( MONITORS < 2 )); then
        skip "$1: a place on another monitor before a fullscreen needs a second monitor"
        return
    fi
    assert_restored "$1: place on the other monitor, fullscreen, unfullscreen" 2100 100 700 500 \
        unfullscreen "move-resize 2100 100 700 500" fullscreen
}

# ============================================================================
# A tile shortcut restores a maximized window. That restore and the changes the
# commands ask for count in one order, so the last request wins.
# ============================================================================

test_shortcut_between_maximizes() {
    if ! extension_reports keybindings; then
        skip "a tile shortcut between two maximizes needs the keybindings capability"
        return
    fi
    open_client "auto-test:slower" --delay 600
    TEST_WINDOW_ID="$CLIENT_ID"
    start_from
    send maximize
    gjs -m "$INJECT" Super_L Control_L KP_Left
    send maximize
    settle
    assert_equals "$(get_window_field .is_maximized)" "true" "maximize after a tile shortcut on a maximized window stays"

    start_from maximize
    gjs -m "$INJECT" Super_L Control_L KP_Left
    send "move 300 200"
    settle
    assert_window 0 300 200 "$TILE_WIDTH" "$TILE_HEIGHT" "a move after a tile shortcut on a maximized window"
}

# An X11 window takes its restored frame at once, so the tile runs at once too.
test_shortcut_on_x11_window() {
    if [[ -z "${DISPLAY:-}" ]] || ! command -v xterm >/dev/null || ! extension_reports keybindings; then
        skip "a tile shortcut on a maximized X11 window needs DISPLAY, xterm and the keybindings capability"
        return
    fi
    xterm &
    CLIENT_PIDS+=($!)
    TEST_WINDOW_ID=$("$WCTL" wait -p $! --timeout 10)
    wait_for_change
    start_from maximize
    gjs -m "$INJECT" Super_L Control_L KP_Left
    settle
    assert_equals "$(get_window_field .is_maximized)" "false" "a tile shortcut on an X11 window restores it"
    # xterm takes whole cells, so its size is a little below the tile.
    assert_within "$(get_window_field .frame_rect.x)" "$TILE_X" "$GEOM_TOLERANCE" "a tile shortcut on an X11 window: x"
    assert_within "$(get_window_field .frame_rect.y)" "$TILE_Y" "$GEOM_TOLERANCE" "a tile shortcut on an X11 window: y"
    assert_within "$(get_window_field .frame_rect.width)" "$TILE_WIDTH" 20 "a tile shortcut on an X11 window: width"
    assert_within "$(get_window_field .frame_rect.height)" "$TILE_HEIGHT" 30 "a tile shortcut on an X11 window: height"
}

read -r wa_x wa_y wa_w wa_h <<< "$(read_workarea 0)"
for client in "instant:$INSTANT_ID" "slow:$SLOW_ID"; do
    TEST_WINDOW_ID="${client#*:}"
    echo ""
    echo "--- The ${client%%:*} client ---"
    test_answer_that_changes_nothing "${client%%:*}"
    test_focus_change "${client%%:*}"
    test_move_to_monitor "${client%%:*}"
    test_frame_before_a_state "${client%%:*}"
done

echo ""
echo "--- A very slow client ---"
test_change_just_before_an_answer

echo ""
echo "--- Tile shortcuts ---"
read -r TILE_X TILE_Y TILE_WIDTH TILE_HEIGHT <<< "$(resolve_tile_geometry left "$wa_x" "$wa_y" "$wa_w" "$wa_h")"
test_shortcut_between_maximizes
test_shortcut_on_x11_window

summary
