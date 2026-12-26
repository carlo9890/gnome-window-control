#!/usr/bin/env bash
# Start a nested GNOME Shell session for manual testing.
#
# Isolation is the whole job of this script, and it is not optional: on
# 2026-09-11 a nested shell started without it logged the user out of the real
# session. dbus-run-session gives the nested shell its own session bus, but the
# shell still inherits SESSION_MANAGER from the real session, and mutter's
# nested backend uses it to register with the REAL gnome-session as an XSMP
# client (mutter 46 src/x11/session.c, from meta_context_main_notify_ready).
# Removing those variables and passing --sm-disable is what keeps the nested
# shell from reaching out of its sandbox. Mutter 50 has no --sm-disable any
# more (the XSMP client left with the X11 session code) and rejects the flag,
# so it is passed only where `gnome-shell --help-all` still lists it.
#
# GSETTINGS_BACKEND=memory keeps its dconf writes to itself: a nested session
# otherwise shares the real dconf database, and `gnome-extensions enable` there
# makes the REAL shell react. Enable through the shell's D-Bus API instead.
#
# docs/RUNNING.md hard rule 3 sends every nested start through this script.
# scripts/start-headless.sh starts a headless shell with the same env line;
# change the two together.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"

# Newer shells have no --nested (observed on 50.1). Matched in bash on the
# whole help text, for the reason given at SM_DISABLE below.
if [[ "$(gnome-shell --help-all 2>/dev/null)" != *--nested* ]]; then
    echo "ERROR: this GNOME Shell has no --nested; use scripts/start-headless.sh" >&2
    exit 1
fi

echo "Starting nested GNOME Shell..."
echo ""

# One log per run, never reused: the log of the run that logged the user out was
# destroyed by the next run redirecting over it.
OUTPUT_FILE="$PROJECT_ROOT/nested-$(date +%Y%m%d-%H%M%S).log"

# Matched in bash on the whole help text: `grep -q` on a pipe exits at the
# match, and under pipefail gnome-shell's SIGPIPE would then read as "not listed".
SM_DISABLE=()
if [[ "$(gnome-shell --help-all 2>/dev/null)" == *--sm-disable* ]]; then
    SM_DISABLE=(--sm-disable)
fi

# tee runs in a process substitution, not at the end of a pipe: after
# `shell | tee &`, $! is the PID of tee, and killing tee leaves the shell alive.
env -u SESSION_MANAGER -u GNOME_SHELL_SESSION_MODE -u DESKTOP_AUTOSTART_ID \
    -u XDG_SESSION_ID -u INVOCATION_ID -u MANAGERPID -u JOURNAL_STREAM \
    GSETTINGS_BACKEND=memory \
    dbus-run-session gnome-shell --nested --wayland "${SM_DISABLE[@]}" \
    > >(tee "$OUTPUT_FILE") 2>&1 &
RUNNER_PID=$!

echo "Waiting for nested session to start..."
for _ in {1..30}; do
    sleep 0.5
    
    # mutter's own lines (45-49). It logs the X11 one first, so the X11
    # display is known by the time the loop stops on the Wayland one.
    WAYLAND_DISP=$(grep -oP "Using Wayland display name '\K[^']+" "$OUTPUT_FILE" 2>/dev/null || true)
    X_DISP=$(grep -oP "Using public X11 display \K[^,]+" "$OUTPUT_FILE" 2>/dev/null || true)

    if ! kill -0 "$RUNNER_PID" 2>/dev/null; then
        echo "ERROR: Nested GNOME Shell failed to start" >&2
        cat "$OUTPUT_FILE" >&2
        exit 1
    fi
    
    if [[ -n "$WAYLAND_DISP" ]]; then
        break
    fi
done

# The shell, not the runner: killing dbus-run-session leaves the shell alive
# (observed on GNOME 46), while the shell exiting takes the runner with it.
SHELL_PID="$(pgrep -P "$RUNNER_PID" -x gnome-shell || true)"
if [[ -z "$SHELL_PID" ]]; then
    echo "ERROR: no gnome-shell under dbus-run-session (PID $RUNNER_PID); see $OUTPUT_FILE" >&2
    exit 1
fi
if [[ -z "$WAYLAND_DISP" ]]; then
    echo "ERROR: no Wayland display in $OUTPUT_FILE" >&2
    kill "$SHELL_PID"
    exit 1
fi
BUS="$(tr '\0' '\n' < "/proc/$SHELL_PID/environ" | sed -n 's/^DBUS_SESSION_BUS_ADDRESS=//p')"

echo ""
echo "=========================================="
echo "=== Nested GNOME Shell Testing Setup ===="
echo "=========================================="
echo ""
echo "The nested GNOME Shell is running in a window."
echo ""
echo "=== Terminal 2: Connect to Nested Session ==="
echo ""
echo "In another terminal, run these commands:"
echo ""
echo "  export WAYLAND_DISPLAY=$WAYLAND_DISP"
[[ -n "$X_DISP" ]] && echo "  export DISPLAY=$X_DISP"
echo "  export DBUS_SESSION_BUS_ADDRESS='$BUS'"
echo ""
echo "  # Launch a test window in the nested session"
echo "  gedit &"
echo ""
echo "  # Test D-Bus interface"
echo "  ./scripts/debug-dbus.sh"
echo ""
echo "  # Or use wctl directly (build it first: mise run build)"
echo "  ./cli/target/release/wctl list"
echo ""
echo "=== View Extension Logs ==="
echo ""
echo "  tail -f $OUTPUT_FILE"
echo ""
echo "  # This session's lines land in the log above, not in journalctl --user,"
echo "  # which shows the real session's shell."
echo ""
echo "=== Enable Extension (if needed) ==="
echo ""
echo "  gdbus call --session --dest org.gnome.Shell \\"
echo "    --object-path /org/gnome/Shell \\"
echo "    --method org.gnome.Shell.Extensions.EnableExtension \\"
echo "    window-control@carlo9890.github.io"
echo ""
echo "  # Through D-Bus, never 'gnome-extensions enable': that writes dconf,"
echo "  # which the REAL shell reads, and it can disable your live extension."
echo ""
echo "=========================================="
echo "Nested shell PID: $SHELL_PID"
echo "Stop it with: kill $SHELL_PID   (never pkill -- it matches the real shell)"
echo "Log: $OUTPUT_FILE"
echo "=========================================="
echo ""

wait "$RUNNER_PID" 2>/dev/null || true
