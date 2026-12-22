#!/usr/bin/env bash
#
# test-monitor-moves.sh - A window moved to another monitor while it still owes
# an answer to a new size, and the commands that follow at once.
#
# Needs two monitors: ./scripts/start-headless.sh 1920x1080 1600x900
#

source "$(dirname "$0")/test-helper.sh"
source "$(dirname "$0")/geometry-helper.sh"

trap cleanup EXIT
MONITOR_REMOVED=""

# A stopped client ignores the kill of cleanup_test_window until it runs again.
cleanup() {
    [[ -z "$TEST_WINDOW_PID" ]] || kill -CONT "$TEST_WINDOW_PID" 2>/dev/null || true
    cleanup_test_window
    [[ -z "$MONITOR_REMOVED" ]] || gjs -m "$(dirname "$0")/set-monitors.js" 2
}

echo "========================================"
echo "wctl Monitor Move Tests"
echo "========================================"

require_extension

n_monitors=$("$WCTL" monitors --json 2>/dev/null | jq 'length')
if [[ "$n_monitors" -lt 2 ]]; then
    skip "moves between monitors: only $n_monitors monitor available"
    summary
fi

spawn_test_window "wctl-monitor-moves-$$"

# Stop the maximized window on MONITOR (default 0) and unmaximize it, so that it
# owes the answer to its restored size until it runs again.
owe_an_answer() {
    local monitor="${1:-0}"
    kill -CONT "$TEST_WINDOW_PID"
    "$WCTL" unmaximize "$TEST_WINDOW_ID" >/dev/null 2>&1 || true
    wait_for_change
    run_wctl move-to-monitor "$TEST_WINDOW_ID" "$monitor"
    wait_for_window_field '.monitor_index' "$monitor" 0
    run_wctl maximize "$TEST_WINDOW_ID"
    wait_for_change
    kill -STOP "$TEST_WINDOW_PID"
    run_wctl unmaximize "$TEST_WINDOW_ID"
}

echo ""
echo "--- A command right after move-to-monitor ---"

read -r wa_x wa_y wa_w wa_h <<< "$(read_workarea 1)"

for command in "tile left" "place left top 25% 100%"; do
    info "Testing: unmaximize, move-to-monitor 1, $command"
    owe_an_answer
    (sleep 0.7; kill -CONT "$TEST_WINDOW_PID") &
    resume_pid=$!
    run_wctl move-to-monitor "$TEST_WINDOW_ID" 1
    assert_exit_code 0 "$WCTL_EXIT_CODE" "move-to-monitor before '$command': exits 0"
    read -r -a words <<< "$command"
    run_wctl "${words[0]}" "$TEST_WINDOW_ID" "${words[@]:1}"
    assert_exit_code 0 "$WCTL_EXIT_CODE" "$command after move-to-monitor: exits 0"
    wait "$resume_pid"
    wait_for_change
    assert_equals "$(get_window_field '.monitor_index')" 1 "$command after move-to-monitor: window is on monitor 1"
    assert_tile_frame "$TEST_WINDOW_ID" left "$wa_x" "$wa_y" "$wa_w" "$wa_h" "$command after move-to-monitor"
done

echo ""
echo "--- A window that does not answer in time ---"

info "Testing: move-to-monitor 1 of a stopped window"
owe_an_answer
run_wctl --timeout 1 move-to-monitor "$TEST_WINDOW_ID" 1
assert_exit_code 0 "$WCTL_EXIT_CODE" "move-to-monitor of a stopped window: exits 0"
assert_equals "$WCTL_OUTPUT" "Window moved to monitor 1" "move-to-monitor of a stopped window: reports the move only"
kill -CONT "$TEST_WINDOW_PID"
wait_for_window_field '.monitor_index' 1 0
assert_equals "$(get_window_field '.monitor_index')" 1 "move-to-monitor of a stopped window: it arrives once it runs again"

echo ""
echo "--- MoveToWorkspace right after MoveToMonitor ---"

# The D-Bus methods, because wctl waits between the two.
call_method() {
    gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell/Extensions/WindowControl \
        --method "org.gnome.Shell.Extensions.WindowControl.$1" "${@:2}"
}
info "Testing: unmaximize on monitor 1, MoveToMonitor 0, MoveToWorkspace 1"
owe_an_answer 1
if [[ "$(get_window_field '.is_on_all_workspaces')" == true ]]; then
    call_method MoveToMonitor "$TEST_WINDOW_ID" 0 >/dev/null
    assert_equals "$(call_method MoveToWorkspace "$TEST_WINDOW_ID" 1)" "(true,)" \
        "MoveToWorkspace after MoveToMonitor: returns true"
    kill -CONT "$TEST_WINDOW_PID"
    wait_for_change
    assert_equals "$(get_window_field '"\(.monitor_index) \(.workspace_index)"')" "0 1" \
        "MoveToWorkspace after MoveToMonitor: the window is on monitor 0 and workspace 1"
    run_wctl move-to-workspace "$TEST_WINDOW_ID" 0
else
    skip "MoveToWorkspace after MoveToMonitor: workspaces-only-on-primary is not in effect"
fi

echo ""
echo "--- A monitor that goes away before the window answers ---"

if [[ -z "${HEADLESS_SCRATCH:-}" ]]; then
    skip "a monitor that goes away: only a headless shell can remove one"
    summary
fi
info "Testing: move-to-monitor 1 of a stopped window, then no monitor 1"
MONITOR_REMOVED=1
owe_an_answer
run_wctl --timeout 1 move-to-monitor "$TEST_WINDOW_ID" 1
gjs -m "$(dirname "$0")/set-monitors.js" 1
sleep 2.5   # past the time the extension waits for the answer
run_wctl list
assert_exit_code 0 "$WCTL_EXIT_CODE" "a move to a monitor that is gone: the shell runs"
kill -CONT "$TEST_WINDOW_PID"
wait_for_change
assert_equals "$(get_window_field '.monitor_index')" 0 "a move to a monitor that is gone: the window stays"
summary
