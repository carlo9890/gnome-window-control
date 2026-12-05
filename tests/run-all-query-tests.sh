#!/usr/bin/env bash
#
# run-all-query-tests.sh - Run all read-only wctl tests
#
# This runner executes only query/read-only tests that do NOT:
# - Create new windows
# - Modify window state
# - Change system state
#
# For state-modifying tests, use run-all-modification-tests.sh
#

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/runner-lib.sh"

echo -e "${BOLD}Running all wctl query tests (read-only)${RESET}"
echo "========================================"
echo

# The query suites are read-only D-Bus tests that need the extension running.
# If it is down they all self-skip, and a green "PASSED" over zero executed
# tests would be a false signal -- so gate on the extension up front and report
# SKIPPED distinctly. (The crate's own tests run headlessly via
# `mise run test`; they are not the query gate.)
if ! gdbus call --session --dest org.gnome.Shell \
        --object-path /org/gnome/Shell/Extensions/WindowControl \
        --method org.gnome.Shell.Extensions.WindowControl.GetFocused >/dev/null 2>&1; then
    echo -e "${YELLOW}NO QUERY TESTS EXECUTED${RESET} - the Window Control extension is not running."
    echo "Enable it (main session: gnome-extensions enable window-control@carlo9890.github.io; nested or headless: docs/RUNNING.md)"
    exit 0
fi

for test_script in "$SCRIPT_DIR"/test-*.sh; do
    script_name=$(basename "$test_script")
    [[ "$script_name" == "test-helper.sh" ]] && continue
    [[ " ${MODIFICATION_TESTS[*]} " == *" $script_name "* ]] && continue
    [[ -x "$test_script" ]] || continue
    run_suite "$test_script"
done

finish QUERY "is the extension enabled? (main session: gnome-extensions enable window-control@carlo9890.github.io; nested or headless: docs/RUNNING.md)"
