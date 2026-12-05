#!/usr/bin/env bash
#
# test-list-json.sh - Tests for wctl list --json command
#
# Requires the Window Control extension to be running.
#

# Source test helper
source "$(dirname "$0")/test-helper.sh"

echo "Testing: wctl list --json command"
echo "========================================"

# Check if extension is running
require_extension

# Test: wctl list --json returns exit code 0
run_wctl list --json
assert_exit_code 0 "$WCTL_EXIT_CODE" "wctl list --json exits with code 0"

# Test: Output is valid JSON
assert_json_valid "$WCTL_OUTPUT" "Output is valid JSON"

# Test: JSON is an array (starts with '[')
if [[ "$WCTL_OUTPUT" =~ ^\[ ]]; then
    pass "JSON output is an array"
else
    fail "JSON output should be an array"
    echo "  Output starts with: ${WCTL_OUTPUT:0:20}"
fi

# The query runner spawns no window, so a guest session reached over SSH has none.
window_count=$(echo "$WCTL_OUTPUT" | jq 'length')
if [[ "$window_count" -eq 0 ]]; then
    pass "No windows returned (empty array)"
else
    pass "At least one window returned (count: $window_count)"

    # Test: Each window has required fields
    first_window=$(echo "$WCTL_OUTPUT" | jq '.[0]')

    # Check for required fields
    for field in id title wm_class workspace_index monitor_index window_type_name; do
        if echo "$first_window" | jq -e ".$field" &>/dev/null; then
            pass "Window has '$field' field"
        else
            fail "Window missing '$field' field"
        fi
    done

    # Test: ID is a number
    id=$(echo "$first_window" | jq '.id')
    if [[ "$id" =~ ^[0-9]+$ ]]; then
        pass "Window ID is a number: $id"
    else
        fail "Window ID should be a number"
        echo "  ID: $id"
    fi
fi

summary
