#!/usr/bin/env bash
#
# run-all-modification-tests.sh - Runner for state-modifying wctl tests
#
# Shares the suite run and the summary parsing with run-all-query-tests.sh
# (runner-lib.sh), so both runners report case-level counts and treat "nothing
# executed" as SKIPPED rather than a pass. The modification suites are listed
# in runner-lib.sh, which the query runner reads to exclude them.
#

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/runner-lib.sh"

echo -e "${BOLD}========================================"
echo "Running wctl Modification Tests"
echo -e "========================================${RESET}"
echo

for test_name in "${MODIFICATION_TESTS[@]}"; do
    test_script="$SCRIPT_DIR/$test_name"
    [[ -x "$test_script" ]] || { echo -e "${YELLOW}⊘${RESET} ${test_name}: not found/executable, skipping"; continue; }
    run_suite "$test_script"
done

finish MODIFICATION "is the extension enabled in a headless shell or a VM guest? (docs/RUNNING.md)"
