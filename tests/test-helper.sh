#!/usr/bin/env bash
#
# test-helper.sh - Common test utilities for wctl tests
#
# Usage: source this file at the beginning of each test script
#   source "$(dirname "$0")/test-helper.sh"
#

set -euo pipefail

TESTS_PASSED=0
TESTS_FAILED=0
TESTS_SKIPPED=0

# Find the wctl binary (relative to the test directory). Set WCTL to test a
# different build, e.g. an installed one: WCTL=$(command -v wctl) ...
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WCTL="${WCTL:-${SCRIPT_DIR}/../cli/target/release/wctl}"

if [[ ! -x "$WCTL" ]]; then
    echo "Error: wctl binary not found or not executable at: $WCTL" >&2
    echo "Build it first: mise run build" >&2
    exit 1
fi

if ! command -v jq >/dev/null; then
    echo "Error: jq not found" >&2
    exit 1
fi

# ============================================================================
# Color output (disabled when not a tty)
# ============================================================================

if [[ -t 1 ]]; then
    GREEN='\033[32m'
    RED='\033[31m'
    YELLOW='\033[33m'
    BOLD='\033[1m'
    RESET='\033[0m'
else
    GREEN=''
    RED=''
    YELLOW=''
    BOLD=''
    RESET=''
fi

# ============================================================================
# Test output functions
# ============================================================================

pass() {
    local msg="${1:-}"
    echo -e "${GREEN}PASS${RESET}: $msg"
    TESTS_PASSED=$((TESTS_PASSED + 1))
}

fail() {
    local msg="${1:-}"
    echo -e "${RED}FAIL${RESET}: $msg"
    TESTS_FAILED=$((TESTS_FAILED + 1))
}

skip() {
    local msg="${1:-}"
    echo -e "${YELLOW}SKIP${RESET}: $msg"
    TESTS_SKIPPED=$((TESTS_SKIPPED + 1))
}

info() {
    local msg="${1:-}"
    echo -e "${BOLD}INFO${RESET}: $msg"
}

# ============================================================================
# Assertion helpers
#
# A failing assertion returns 0, not 1.
#
# Every suite runs under `set -e` (set at the top of this file), so an assertion
# that returned non-zero would abort the suite on the spot: the remaining cases
# would never run, any diagnostic the suite prints after the assertion would be
# unreachable, and the runner would see a script that exited without a summary
# and report "no tests executed" rather than a failure. That is a false SKIPPED
# on the very run that found a bug.
#
# A failure records itself in TESTS_FAILED, and the summary -- not the exit
# status of an individual assertion -- is what the runner reads. Do not branch
# on an assertion's return value; test the value yourself before asserting.
# ============================================================================

# assert_equals VALUE EXPECTED [MESSAGE]
assert_equals() {
    local actual="$1"
    local expected="$2"
    local msg="${3:-Values should be equal}"
    
    if [[ "$actual" == "$expected" ]]; then
        pass "$msg"
        return 0
    else
        fail "$msg"
        echo "  Expected: '$expected'"
        echo "  Actual:   '$actual'"
        return 0
    fi
}

# assert_contains HAYSTACK NEEDLE [MESSAGE]
assert_contains() {
    local haystack="$1"
    local needle="$2"
    local msg="${3:-Output should contain expected string}"
    
    if [[ "$haystack" == *"$needle"* ]]; then
        pass "$msg"
        return 0
    else
        fail "$msg"
        echo "  Expected to contain: '$needle'"
        echo "  Actual output: '$haystack'"
        return 0
    fi
}

# assert_not_contains HAYSTACK NEEDLE [MESSAGE]
assert_not_contains() {
    local haystack="$1"
    local needle="$2"
    local msg="${3:-Output should not contain string}"
    
    if [[ "$haystack" != *"$needle"* ]]; then
        pass "$msg"
        return 0
    else
        fail "$msg"
        echo "  Should not contain: '$needle'"
        echo "  Actual output: '$haystack'"
        return 0
    fi
}

# assert_exit_code EXPECTED ACTUAL [MESSAGE]
assert_exit_code() {
    local expected="$1"
    local actual="$2"
    local msg="${3:-Exit code should match}"
    
    if [[ "$actual" -eq "$expected" ]]; then
        pass "$msg"
        return 0
    else
        fail "$msg"
        echo "  Expected exit code: $expected"
        echo "  Actual exit code:   $actual"
        return 0
    fi
}

# assert_json_valid JSON [MESSAGE]
assert_json_valid() {
    local json="$1"
    local msg="${2:-Output should be valid JSON}"
    
    if echo "$json" | jq . &>/dev/null; then
        pass "$msg"
        return 0
    else
        fail "$msg"
        echo "  Invalid JSON: $json"
        return 0
    fi
}

# assert_matches ACTUAL PATTERN [MESSAGE]
assert_matches() {
    local actual="$1"
    local pattern="$2"
    local msg="${3:-Output should match pattern}"

    if [[ "$actual" =~ $pattern ]]; then
        pass "$msg"
        return 0
    else
        fail "$msg"
        echo "  Pattern: '$pattern'"
        echo "  Actual:  '$actual'"
        return 0
    fi
}

# assert_within ACTUAL EXPECTED TOLERANCE [MESSAGE]
# Numeric assertion that |actual - expected| <= tolerance. Window managers can
# nudge geometry by a few pixels (decorations, snapping), so exact placement
# assertions are brittle -- but a tolerance band still fails on a genuinely wrong
# result, unlike a bare "is it non-empty" check.
assert_within() {
    local actual="$1"
    local expected="$2"
    local tol="$3"
    local msg="${4:-Value should be within tolerance}"

    if [[ ! "$actual" =~ ^-?[0-9]+$ ]]; then
        fail "$msg"
        echo "  Expected a number within +/-$tol of $expected, got: '$actual'"
        return 0
    fi

    if within_tolerance "$actual" "$expected" "$tol"; then
        pass "$msg"
        return 0
    else
        local diff=$((actual - expected))
        (( diff < 0 )) && diff=$((-diff))
        fail "$msg"
        echo "  Expected: $expected (+/-$tol)"
        echo "  Actual:   $actual (off by $diff)"
        return 0
    fi
}

# within_tolerance ACTUAL EXPECTED TOLERANCE
# True when ACTUAL is an integer and |actual - expected| <= tolerance.
within_tolerance() {
    [[ "$1" =~ ^-?[0-9]+$ ]] || return 1
    local diff=$(($1 - $2))
    (( diff < 0 )) && diff=$((-diff))
    (( diff <= $3 ))
}

# wait_for_window_field JQ_FIELD EXPECTED TOLERANCE
# Reads a field of the test window up to 50 times, 0.1 s apart, until it is
# within tolerance. For a test that checks which window a command reached, not
# how fast its frame lands: in a headless GNOME Shell 50.1 a frame request has
# stayed pending for seconds while nothing else woke the shell, and these reads
# are such a wake-up.
wait_for_window_field() {
    local field="$1" expected="$2" tol="$3"
    for _ in $(seq 1 50); do
        within_tolerance "$(get_window_field "$field")" "$expected" "$tol" && return 0
        sleep 0.1
    done
}

# assert_window_field_within JQ_FIELD EXPECTED TOLERANCE MESSAGE
# assert_within on a field of the test window, after wait_for_window_field.
assert_window_field_within() {
    local field="$1" expected="$2" tol="$3" msg="$4"
    wait_for_window_field "$field" "$expected" "$tol"
    assert_within "$(get_window_field "$field")" "$expected" "$tol" "$msg"
}

# ============================================================================
# D-Bus calls
# ============================================================================

UUID="window-control@carlo9890.github.io"

# Call a method of the extension and print its reply.
# Usage: call_method <METHOD> [ARGUMENT...]
call_method() {
    gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell/Extensions/WindowControl \
        --method "org.gnome.Shell.Extensions.WindowControl.$1" "${@:2}"
}

# Usage: shell_extensions <EnableExtension|DisableExtension>
shell_extensions() {
    gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell \
        --method "org.gnome.Shell.Extensions.$1" "$UUID" >/dev/null
}

# Usage: set_overview_active <true|false>
set_overview_active() {
    gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell \
        --method org.freedesktop.DBus.Properties.Set org.gnome.Shell OverviewActive "<$1>" >/dev/null
}

# ============================================================================
# Extension status check
# ============================================================================

# Exits the suite as skipped when the extension is not running.
require_extension() {
    if ! call_method GetFocused >/dev/null 2>&1; then
        echo -e "${YELLOW}SKIP${RESET}: Window Control extension is not running"
        echo "Enable the extension in the session under test (docs/RUNNING.md)"
        exit 0
    fi
}

# True when the loaded extension reports the capability NAME.
# `wctl version --json` exits 5 on a version mismatch and still prints the
# capabilities, so its status is dropped: under pipefail it would turn a
# reported capability into "not reported".
# Usage: extension_reports <NAME>
extension_reports() {
    local document
    document=$("$WCTL" version --json 2>/dev/null) || true
    jq -e --arg name "$1" '.capabilities | index($name)' <<< "$document" >/dev/null 2>&1
}

# ============================================================================
# Test summary
# ============================================================================

# Print test summary and exit with appropriate code
summary() {
    local total=$((TESTS_PASSED + TESTS_FAILED + TESTS_SKIPPED))
    
    echo ""
    echo "========================================"
    echo -e "${BOLD}Test Summary${RESET}"
    echo "========================================"
    echo -e "  ${GREEN}Passed${RESET}:  $TESTS_PASSED"
    echo -e "  ${RED}Failed${RESET}:  $TESTS_FAILED"
    echo -e "  ${YELLOW}Skipped${RESET}: $TESTS_SKIPPED"
    echo "  Total:   $total"
    echo "========================================"
    
    if [[ $TESTS_FAILED -gt 0 ]]; then
        exit 1
    fi
    exit 0
}

# ============================================================================
# Utility functions
# ============================================================================

# Run wctl and capture output and exit code
# Usage: run_wctl [args...]
# Sets: WCTL_OUTPUT, WCTL_EXIT_CODE
run_wctl() {
    set +e
    WCTL_OUTPUT=$("$WCTL" "$@" 2>&1)
    WCTL_EXIT_CODE=$?
    set -e
}

# Get a window ID from wctl list --json (first window)
# Returns empty string if no windows
get_first_window_id() {
    "$WCTL" list --json 2>/dev/null | jq -r '.[0].id // empty' 2>/dev/null || true
}

# ============================================================================
# The test window (state-changing suites)
#
# A kitty window the suite owns: spawn_test_window once, and arm
# `trap cleanup_test_window EXIT` before calling it so an early exit closes it.
# ============================================================================

TEST_WINDOW_PID=""
TEST_WINDOW_ID=""

# Pixel tolerance for assert_within.
GEOM_TOLERANCE=10

# Wait a moment for state changes to take effect.
#
# Geometry lands asynchronously: move_resize_frame() returns before the client
# has acked the new size, so every assertion needs a settle first. 0.5 s is
# enough on a real desktop. Under the software rendering of a nested session it
# is not, and the geometry assertions fail at random -- set WCTL_TEST_SETTLE=1.5
# there (see docs/TESTING.md).
wait_for_change() {
    sleep "${WCTL_TEST_SETTLE:-0.5}"
}

# Spawn the test window and wait until it is shown. Exits 1 when it does not
# appear; the EXIT trap does the cleanup.
# Usage: spawn_test_window <TITLE>
spawn_test_window() {
    local title="$1"
    info "Spawning test window: $title"

    if ! command -v kitty &>/dev/null; then
        echo -e "${RED}ERROR${RESET}: kitty terminal not found. Install kitty to run these tests."
        exit 1
    fi

    # remember_window_size=no: kitty otherwise restores the size and the
    # maximized state its last window had, from its cache directory.
    kitty -o remember_window_size=no --title "$title" &
    TEST_WINDOW_PID=$!

    # wctl wait replies once the window is shown (mapped and placed), which is
    # the earliest moment a geometry command sticks: a move issued before that
    # is overridden by mutter's initial placement. Polling list --json would
    # return the window while it is still unshown.
    TEST_WINDOW_ID=$("$WCTL" wait -p "$TEST_WINDOW_PID" --timeout 10 2>/dev/null || echo "")
    if [[ -z "$TEST_WINDOW_ID" ]]; then
        echo -e "${RED}ERROR${RESET}: Failed to find test window after 10 seconds"
        exit 1
    fi
    info "Test window spawned with ID: $TEST_WINDOW_ID"

    # mutter auto-maximizes a new window that covers most of a small workarea
    # (e.g. a nested session), and a maximized window ignores move/resize.
    # Start every geometry test from a normal state.
    "$WCTL" unmaximize "$TEST_WINDOW_ID" >/dev/null 2>&1 || true
    wait_for_change
}

cleanup_test_window() {
    info "Cleaning up test window"

    if [[ -n "$TEST_WINDOW_ID" ]]; then
        "$WCTL" close "$TEST_WINDOW_ID" 2>/dev/null || true
    fi

    if [[ -n "$TEST_WINDOW_PID" ]]; then
        kill "$TEST_WINDOW_PID" 2>/dev/null || true
    fi
}

# One field of the test window's `wctl info --json` document, by jq path.
get_window_field() {
    "$WCTL" info "$TEST_WINDOW_ID" --json 2>/dev/null | jq -r "$1" 2>/dev/null
}
