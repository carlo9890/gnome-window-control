#!/usr/bin/env bash
#
# test-rules-placement.sh - The rules files, applied to real windows
#
# Writes rules.json, opens kitty windows and asserts where a rule puts them.
# A state-changing suite, and it writes rules: only into the scratch config
# directory of a shell that scripts/start-headless.sh started, never into the
# user's.
#

source "$(dirname "$0")/test-helper.sh"
source "$(dirname "$0")/geometry-helper.sh"

TITLE="auto-test:rules"
trap cleanup_test_window EXIT

echo "========================================"
echo "Rules placement tests"
echo "========================================"

require_extension

if [[ -z "${HEADLESS_SCRATCH:-}" ]]; then
    skip "no HEADLESS_SCRATCH: the suite writes no rules outside a headless shell"
    summary
fi
export XDG_CONFIG_HOME="$HEADLESS_SCRATCH/config"
CONFIG_DIR="$XDG_CONFIG_HOME/gnome-window-control"

# Usage: write_rules <RULE>, the keys of one rule for the test window, or no
# argument for no rules. Returns once the extension has seen the change:
# `wctl rules apply` waits for the read of a change that it has seen.
write_rules() {
    local rules="[]"
    [[ $# -eq 0 ]] || rules="[{\"match\": {\"title\": \"$TITLE\"}, $1}]"
    printf '%s\n' "$rules" > "$CONFIG_DIR/rules.json"
    sleep 0.5
}

# Close the test window and open a new one, with no rule in force.
new_window() {
    if [[ -n "$TEST_WINDOW_ID" ]]; then
        "$WCTL" close "$TEST_WINDOW_ID" >/dev/null
        wait_for_change
    fi
    write_rules
    spawn_test_window "$TITLE"
}

# Usage: apply_rule <RULE>
apply_rule() {
    write_rules "$1"
    "$WCTL" rules apply "$TEST_WINDOW_ID" >/dev/null
    wait_for_change
    wait_for_change  # two client answers: the restore, then the placement
}

assert_field() {
    assert_equals "$(get_window_field "$1")" "$2" "$3"
}

# Usage: assert_tiled <POSITION> <MONITOR> <LABEL>
assert_tiled() {
    # shellcheck disable=SC2046  # four numbers
    assert_tile_frame "$TEST_WINDOW_ID" "$1" $(read_workarea "$2") "$3"
}

echo ""
echo "--- The config folder deleted and made again ---"
# GLib finds the new folder within 4 seconds.
new_window
rm -r "$CONFIG_DIR"
sleep 1
"$WCTL" rules add -t "$TITLE" tile left >/dev/null
sleep 5
"$WCTL" rules apply "$TEST_WINDOW_ID" >/dev/null
wait_for_change
assert_tiled left "$(get_window_field .monitor_index)" "a rule added after the folder was deleted"

if gjs -c "imports.gi.versions.Adw = '1'; imports.gi.Adw" 2>/dev/null; then
    page_text=$(timeout 20 gjs -m "$(dirname "$0")/rules-page-text.js" 2>/dev/null) || true
    assert_equals "$page_text" "first second" "the preferences page shows the files of the new folder"
else
    skip "the preferences page: libadwaita for gjs not found"
fi

if [[ $("$WCTL" monitors --json | jq length) -lt 2 ]]; then
    skip "a rule with a monitor: only one monitor"
    summary
fi
primary=$("$WCTL" monitors --json | jq 'map(select(.is_primary))[0].index')
secondary=$("$WCTL" monitors --json | jq 'map(select(.is_primary | not))[0].index')

echo ""
echo "--- A rule with a workspace and a monitor ---"
for state in normal maximized; do
    for geometry in "" ', "tile": "left"'; do
        label="a $state window, workspace 1 and monitor $primary${geometry:+ and a tile}"
        new_window
        "$WCTL" move-to-monitor "$TEST_WINDOW_ID" "$secondary" >/dev/null
        wait_for_change
        [[ "$state" == normal ]] || "$WCTL" maximize "$TEST_WINDOW_ID" >/dev/null
        wait_for_change
        # Without this the workspace of the window can change on any monitor.
        if [[ "$(get_window_field .is_on_all_workspaces)" != true ]]; then
            skip "$label: workspaces-only-on-primary is not in effect"
            continue
        fi
        apply_rule "\"workspace\": 1, \"monitor\": $primary$geometry"
        assert_field .monitor_index "$primary" "$label: the monitor"
        assert_field .workspace_index 1 "$label: the workspace"
        [[ -z "$geometry" ]] || assert_tiled left "$primary" "$label"
    done
done

# A stopped client answers after the longest wait of the extension.
# Usage: workspace_of_late_client [WCTL ARGS...], run while it is stopped
workspace_of_late_client() {
    new_window
    "$WCTL" move-to-monitor "$TEST_WINDOW_ID" "$secondary" >/dev/null
    "$WCTL" maximize "$TEST_WINDOW_ID" >/dev/null
    wait_for_change
    write_rules "\"workspace\": 1, \"monitor\": $primary"
    kill -STOP "$TEST_WINDOW_PID"
    "$WCTL" rules apply "$TEST_WINDOW_ID" >/dev/null
    sleep 3
    [[ $# -eq 0 ]] || "$WCTL" "$@" >/dev/null
    kill -CONT "$TEST_WINDOW_PID"
    wait_for_change
}
workspace_of_late_client
assert_field .monitor_index "$primary" "a client that answers after 3 s: the monitor"
if [[ "$(get_window_field .is_on_all_workspaces)" == true ]]; then
    fail "a client that answers after 3 s: on all workspaces"
else
    assert_field .workspace_index 1 "a client that answers after 3 s: the workspace"
fi
workspace_of_late_client sticky -t "$TITLE" on
assert_field .is_on_all_workspaces true "a newer sticky while the client is stopped"

echo ""
echo "--- A center on a maximized window ---"
# Off the center, so that an unchanged frame is not a centered one.
new_maximized_window() {
    new_window
    "$WCTL" move-to-monitor "$TEST_WINDOW_ID" "$primary" >/dev/null
    "$WCTL" resize "$TEST_WINDOW_ID" 600 400 >/dev/null
    wait_for_change
    "$WCTL" move "$TEST_WINDOW_ID" 20 60 >/dev/null
    wait_for_change
    read -r normal_w normal_h <<< "$(get_window_field '"\(.frame_rect.width) \(.frame_rect.height)"')"
    "$WCTL" maximize "$TEST_WINDOW_ID" >/dev/null
    wait_for_change
}
# Usage: assert_normal_size <LABEL>
assert_normal_size() {
    assert_window_field_within .frame_rect.width "$normal_w" "$GEOM_TOLERANCE" "$1: the normal width"
    assert_window_field_within .frame_rect.height "$normal_h" "$GEOM_TOLERANCE" "$1: the normal height"
}

new_maximized_window
apply_rule "\"center\": \"vertical\", \"monitor\": $secondary"
assert_field .monitor_index "$secondary" "a vertical center with a monitor: the monitor"
assert_normal_size "a vertical center with a monitor"
read -r _ wa_y _ wa_h <<< "$(read_workarea "$secondary")"
assert_window_field_within .frame_rect.y $((wa_y + (wa_h - normal_h) / 2)) "$GEOM_TOLERANCE" \
    "a vertical center with a monitor: y"

# A stopped client answers no new size. Applies RULE to a maximized window of
# one, runs the WCTL ARGS after 1.3 s, and lets the client answer.
# Usage: center_slow_client <RULE> [WCTL ARGS...]
center_slow_client() {
    new_maximized_window
    write_rules "$1"
    shift
    kill -STOP "$TEST_WINDOW_PID"
    "$WCTL" rules apply "$TEST_WINDOW_ID" >/dev/null
    sleep 1.3
    [[ $# -eq 0 ]] || "$WCTL" "$@" >/dev/null
    sleep 0.3
    kill -CONT "$TEST_WINDOW_PID"
    wait_for_change
}
# Usage: assert_centered <LABEL> [MONITOR]
assert_centered() {
    local wa_x wa_y wa_w wa_h
    read -r wa_x wa_y wa_w wa_h <<< "$(read_workarea "${2:-$primary}")"
    assert_normal_size "$1"
    assert_window_field_within .frame_rect.x $((wa_x + (wa_w - normal_w) / 2)) "$GEOM_TOLERANCE" "$1: x"
    assert_window_field_within .frame_rect.y $((wa_y + (wa_h - normal_h) / 2)) "$GEOM_TOLERANCE" "$1: y"
}

center_slow_client '"center": "both"'
assert_centered "a client that answers after 1.6 s"
center_slow_client "\"center\": \"both\", \"monitor\": $secondary"
assert_centered "a client that answers after 1.6 s, on another monitor" "$secondary"
center_slow_client '"center": "both"' rules apply
assert_centered "a client that answers after a second apply"
center_slow_client '"center": "both"' move -t "$TITLE" 300 200
assert_field '"\(.frame_rect.x) \(.frame_rect.y)"' "300 200" "a client that answers after a newer move"
center_slow_client "\"center\": \"both\", \"monitor\": $primary" move-to-monitor -t "$TITLE" "$secondary"
assert_field .monitor_index "$secondary" "a client that answers after a newer move to a monitor"

echo ""
echo "--- A rule takes a maximized window to another monitor ---"
# The client answers each new size on its own, so mutter can restore the window
# to its old monitor, or hide it, between two answers.
CLIENT_PID=""
new_client() {
    "$(dirname "$0")/frame-client.py" "$TITLE" --delay 30 >/dev/null &
    CLIENT_PID=$!
    TEST_WINDOW_ID=$("$WCTL" wait -p "$CLIENT_PID" --timeout 10)
    "$WCTL" move-to-monitor "$TEST_WINDOW_ID" "$1" >/dev/null
    "$WCTL" resize "$TEST_WINDOW_ID" 700 500 >/dev/null
    wait_for_change
    "$WCTL" maximize "$TEST_WINDOW_ID" >/dev/null
    wait_for_change
}
cleanup_test_window
write_rules
normal_w=700 normal_h=500
new_client "$primary"
apply_rule "\"center\": \"both\", \"monitor\": $secondary, \"workspace\": 1"
assert_field .monitor_index "$secondary" "a center on the other monitor: the monitor"
assert_centered "a center on the other monitor" "$secondary"
kill "$CLIENT_PID"
write_rules
new_client "$secondary"
apply_rule "\"tile\": \"left\", \"monitor\": $primary, \"workspace\": 1"
assert_tiled left "$primary" "a tile on the primary monitor and workspace 1"
assert_field .workspace_index 1 "a tile on the primary monitor and workspace 1: the workspace"
kill "$CLIENT_PID"
TEST_WINDOW_ID="" TEST_WINDOW_PID=""

echo ""
echo "--- The rule's monitor goes away before the window is restored ---"
new_maximized_window
write_rules "\"tile\": \"left\", \"monitor\": $secondary"
kill -STOP "$TEST_WINDOW_PID"
"$WCTL" rules apply "$TEST_WINDOW_ID" >/dev/null
gjs -m "$(dirname "$0")/set-monitors.js" 1
wait_for_change
kill -CONT "$TEST_WINDOW_PID"
wait_for_change
assert_field .is_maximized true "the monitor went away: the rule changes nothing"
assert_field .monitor_index "$primary" "the monitor went away: the monitor"
gjs -m "$(dirname "$0")/set-monitors.js" 2

summary
