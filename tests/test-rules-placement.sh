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

summary
