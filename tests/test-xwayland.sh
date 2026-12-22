#!/usr/bin/env bash
#
# test-xwayland.sh - Windows of X11 clients, through XWayland
#
# mutter shows an X11 window in another way than a Wayland one: it is never
# hidden before mutter places it, and one that draws its own title bar emits no
# 'shown'. So these windows need cases of their own for the first show.
# A state-changing suite: it opens, tiles and closes windows. It skips in a
# shell without XWayland, such as the one scripts/start-headless.sh starts.
#

source "$(dirname "$0")/test-helper.sh"
source "$(dirname "$0")/geometry-helper.sh"

GTK_CLIENT="$(dirname "$0")/gtk-client.js"
# How often the race between a new window and the tile after `wctl wait` runs.
RACES=10
trap 'kill $(jobs -p) 2>/dev/null || true' EXIT

echo "========================================"
echo "XWayland tests"
echo "========================================"

require_extension

if [[ -z "${DISPLAY:-}" ]]; then
    skip "no DISPLAY: this shell runs no XWayland"
    summary
fi

# Open a window of COMMAND, wait for its WM class, tile it right at once, and
# print whether it is at the tile's position once it has settled.
# Usage: tiled_after_wait <CLASS> <COMMAND...>
tiled_after_wait() {
    local class="$1" pid id monitor x y
    shift
    "$@" >/dev/null 2>&1 &
    pid=$!
    id=$("$WCTL" wait -c "$class" --timeout 10 2>/dev/null) || { kill "$pid"; echo "no window"; return 0; }
    "$WCTL" tile "$id" right >/dev/null
    wait_for_change
    read -r monitor x y <<< "$("$WCTL" info "$id" --json | jq -r '"\(.monitor_index) \(.frame_rect.x) \(.frame_rect.y)"')"
    kill "$pid"
    # shellcheck disable=SC2046  # four numbers
    read -r exp_x exp_y _ <<< "$(resolve_tile_geometry right $(read_workarea "$monitor"))"
    if [[ "$x $y" == "$exp_x $exp_y" ]]; then echo ok; else echo "at $x,$y, not $exp_x,$exp_y"; fi
}

# Usage: assert_tiles_stick <LABEL> <CLASS PREFIX> <COMMAND...>, where the
# command gets the WM class as its last argument.
assert_tiles_stick() {
    local label="$1" prefix="$2" i result bad=""
    shift 2
    for i in $(seq 1 "$RACES"); do
        result=$(tiled_after_wait "$prefix$i" "$@" "$prefix$i")
        [[ "$result" == ok ]] || bad+=" [$i: $result]"
    done
    assert_equals "$bad" "" "$label: a tile right after wctl wait sticks, $RACES of $RACES times"
}

echo ""
echo "--- A tile right after wctl wait ---"
if command -v xterm >/dev/null; then
    assert_tiles_stick "xterm" wctl-test-xterm xterm -class
else
    skip "xterm not found"
fi

if ! gjs -c "imports.gi.versions.Gtk = '4.0'; imports.gi.Gtk" 2>/dev/null; then
    skip "GTK 4 for gjs not found"
    summary
fi
assert_tiles_stick "a window with its own title bar" wctl-test-gtk env GDK_BACKEND=x11 gjs -m "$GTK_CLIENT"

echo ""
echo "--- A window that opens while GNOME Shell draws no window ---"
# The overview hides the windows as the lock screen does.
show_overview() {
    gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell \
        --method org.freedesktop.DBus.Properties.Set org.gnome.Shell OverviewActive "<$1>" >/dev/null
    wait_for_change
}
show_overview true
assert_tiles_stick "a window behind the overview" wctl-test-overview env GDK_BACKEND=x11 gjs -m "$GTK_CLIENT"
show_overview false

echo ""
echo "--- A window minimized before any wctl call saw it ---"
exec {client}< <(GDK_BACKEND=x11 exec gjs -m "$GTK_CLIENT" wctl-test-minimized minimize 2>/dev/null)
client_pid=$!
read -r -t 20 -u "$client" line || line="nothing"
assert_equals "$line" "minimized" "the client minimized its window"
wait_for_change
run_wctl wait -c wctl-test-minimized --timeout 3
assert_exit_code 0 "$WCTL_EXIT_CODE" "wctl wait finds the window"
assert_equals "$("$WCTL" info "$WCTL_OUTPUT" --json 2>/dev/null | jq -c '[.is_minimized, .has_been_shown]')" \
    "[true,true]" "it is minimized, and reported as shown"
kill "$client_pid" 2>/dev/null || true

echo ""
echo "--- A window that opens minimized ---"
if command -v xterm >/dev/null; then
    { sleep 1; exec xterm -iconic -class wctl-test-iconic; } >/dev/null 2>&1 &
    client_pid=$!
    run_wctl wait -c wctl-test-iconic --timeout 5
    assert_exit_code 0 "$WCTL_EXIT_CODE" "wctl wait finds the window"
    kill "$client_pid"
else
    skip "xterm not found"
fi

echo ""
echo "--- A window that opens on another workspace ---"
# mutter opens a window on the workspace of the window it is transient for.
# GTK 3, because GTK 4 makes a transient window a dialog, which wctl does not list.
if ! python3 -c "import gi; gi.require_version('Gtk', '3.0'); from gi.repository import Gtk" 2>/dev/null; then
    skip "GTK 3 for python3 not found"
    summary
fi
# The child opens after the wait has started. An undecorated one with a position
# of its own ('fixed') opens there, and mutter emits no 'position-changed'.
# The last workspace is an empty one, so it is not the active one.
other=$("$WCTL" workspaces --json | jq 'last.index')
for look in fixed undecorated decorated; do
    GDK_BACKEND=x11 python3 - "$look" >/dev/null 2>&1 <<'EOF' &
import gi
import sys
gi.require_version('Gtk', '3.0')
from gi.repository import GLib, Gtk

look = sys.argv[1]
parent = Gtk.Window(title=f'wctl-test-{look}-parent')
child = Gtk.Window(title=f'wctl-test-{look}-child', transient_for=parent, type_hint=0)
child.set_decorated(look == 'decorated')
if look == 'fixed':
    child.move(200, 200)
parent.connect('focus-out-event', lambda *args: GLib.timeout_add(1500, child.show_all) and False)
parent.show_all()
Gtk.main()
EOF
    client_pid=$!
    parent=$("$WCTL" wait -t "wctl-test-$look-parent" --timeout 10)
    wait_for_change
    "$WCTL" move-to-workspace "$parent" "$other" >/dev/null
    run_wctl wait -t "wctl-test-$look-child" --timeout 5
    assert_exit_code 0 "$WCTL_EXIT_CODE" "$look: wctl wait finds the window"
    child="$WCTL_OUTPUT"
    "$WCTL" tile "$child" left >/dev/null
    wait_for_change
    assert_equals "$("$WCTL" info "$child" --json 2>/dev/null | jq -c '[.workspace_index, .has_been_shown]')" \
        "[$other,true]" "$look: it is on workspace $other, and reported as shown"
    # shellcheck disable=SC2046  # four numbers
    assert_tile_frame "$child" left $(read_workarea "$("$WCTL" info "$child" --json | jq .monitor_index)") \
        "$look: a tile right after wctl wait"
    [[ "$look" == decorated ]] || kill "$client_pid"
done

echo ""
echo "--- A window that mutter hides ---"
"$WCTL" activate "$child" >/dev/null
wait_for_change
run_wctl focus "$child"
assert_exit_code 0 "$WCTL_EXIT_CODE" "wctl focus takes a visible window"
"$WCTL" minimize "$parent" >/dev/null
wait_for_change
run_wctl focus "$child"
assert_exit_code 3 "$WCTL_EXIT_CODE" "wctl focus refuses a window whose parent is minimized"
"$WCTL" unminimize "$parent" >/dev/null
run_wctl focus "$child"
assert_exit_code 0 "$WCTL_EXIT_CODE" "wctl focus takes it right after the parent is unminimized"
if command -v wmctrl >/dev/null; then
    # Loaded again, the extension has not seen the window shown.
    for method in DisableExtension EnableExtension; do
        gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell \
            --method "org.gnome.Shell.Extensions.$method" window-control@carlo9890.github.io >/dev/null
        wait_for_change
        [[ "$method" == EnableExtension ]] || wmctrl -k on
    done
    run_wctl wait -t wctl-test-decorated-child --timeout 3
    assert_exit_code 0 "$WCTL_EXIT_CODE" "wctl wait finds a window while the desktop is shown"
    run_wctl focus "$child"
    assert_exit_code 3 "$WCTL_EXIT_CODE" "wctl focus refuses a window while the desktop is shown"
    wmctrl -k off
else
    skip "a window while the desktop is shown: wmctrl not found"
fi
kill "$client_pid" 2>/dev/null || true

summary
