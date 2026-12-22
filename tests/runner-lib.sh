#!/usr/bin/env bash
#
# runner-lib.sh - What run-all-query-tests.sh and run-all-modification-tests.sh
# share: the list of state-changing suites, the run of one suite, and the
# combined results.
#
# Usage: source this file from a runner, call run_suite per suite, then finish.
#

# The query runner skips these suites: they move, focus and close windows.
MODIFICATION_TESTS=(
    test-modifications.sh
    test-monitor-moves.sh
    test-keybindings.sh
    test-frame-requests.sh
    test-xwayland.sh
    test-rules-placement.sh
    test-prefs.sh
)

if [[ -t 1 ]]; then
    BOLD='\033[1m'
    GREEN='\033[32m'
    RED='\033[31m'
    YELLOW='\033[33m'
    RESET='\033[0m'
else
    BOLD=''
    GREEN=''
    RED=''
    YELLOW=''
    RESET=''
fi

TOTAL_PASSED=0
TOTAL_FAILED=0
TOTAL_SKIPPED=0
SCRIPTS_RUN=0
SCRIPTS_FAILED=0
SCRIPTS_WITH_TESTS=0

# run_suite SCRIPT
# Runs one suite and adds the counts of its summary to the totals.
run_suite() {
    local script_name output exit_code passed failed skipped
    script_name=$(basename "$1")

    ((SCRIPTS_RUN++))

    output=$("$1" 2>&1)
    exit_code=$?

    passed=$(echo "$output" | grep -oP 'Passed:\s*\K[0-9]+' | tail -1)
    failed=$(echo "$output" | grep -oP 'Failed:\s*\K[0-9]+' | tail -1)
    skipped=$(echo "$output" | grep -oP 'Skipped:\s*\K[0-9]+' | tail -1)
    passed=${passed:-0}
    failed=${failed:-0}
    skipped=${skipped:-0}

    TOTAL_PASSED=$((TOTAL_PASSED + passed))
    TOTAL_FAILED=$((TOTAL_FAILED + failed))
    TOTAL_SKIPPED=$((TOTAL_SKIPPED + skipped))

    # A script that produced any pass/fail actually exercised something. One that
    # exited 0 with zero counts self-skipped (e.g. extension not running) and must
    # NOT be reported as a pass.
    if (( passed + failed > 0 )); then
        ((SCRIPTS_WITH_TESTS++))
    fi

    if [[ $exit_code -eq 0 && $failed -eq 0 && $((passed + failed)) -eq 0 ]]; then
        echo -e "${YELLOW}⊘${RESET} ${script_name}: no tests executed (skipped)"
    elif [[ $exit_code -eq 0 && $failed -eq 0 ]]; then
        echo -e "${GREEN}✓${RESET} ${script_name}: ${passed} passed, ${skipped} skipped"
    else
        echo -e "${RED}✗${RESET} ${script_name}: ${passed} passed, ${failed} failed, ${skipped} skipped"
        # Show WHAT failed. The child's output is captured to count results, so
        # without this a failing run reports a number and nothing else -- which
        # is all a CI log, or anyone reading it afterwards, would ever get.
        echo "$output" | grep -A5 '^FAIL' | sed 's/^/    /'
        ((SCRIPTS_FAILED++))
    fi
}

# finish KIND HINT
# Prints the combined results and exits: 1 on a failure, else 0. A run in which
# no suite executed a test reports "NO <KIND> TESTS EXECUTED" and HINT.
finish() {
    local kind="$1" hint="$2"

    echo
    echo "========================================"
    echo -e "${BOLD}Combined Results${RESET}"
    echo "========================================"
    echo -e "  Scripts run: $SCRIPTS_RUN"
    echo -e "  ${GREEN}Passed:${RESET}  $TOTAL_PASSED"
    echo -e "  ${RED}Failed:${RESET}  $TOTAL_FAILED"
    echo -e "  ${YELLOW}Skipped:${RESET} $TOTAL_SKIPPED"
    echo -e "  Total:   $((TOTAL_PASSED + TOTAL_FAILED + TOTAL_SKIPPED))"
    echo "========================================"

    if [[ $TOTAL_FAILED -gt 0 || $SCRIPTS_FAILED -gt 0 ]]; then
        echo -e "\n${RED}FAILED${RESET}"
        exit 1
    elif [[ $SCRIPTS_WITH_TESTS -eq 0 ]]; then
        echo -e "\n${YELLOW}NO $kind TESTS EXECUTED${RESET} - $hint"
        exit 0
    else
        echo -e "\n${GREEN}ALL $kind TESTS PASSED${RESET}"
        exit 0
    fi
}
