#!/usr/bin/env bash
#
# test-prefs.sh - The preferences window, driven by keys and over AT-SPI
#
# Opens the real window in a headless shell, reads the messages of the Rules
# page, records shortcuts and presses them on a kitty window. It changes the
# settings, the rules files and the schema of the headless shell, so it runs
# only where HEADLESS_SCRATCH is set, as scripts/start-headless.sh prints it.
#
# The keys are pressed by their place on the keyboard and the assertions name
# no symbol, so the suite holds for each keyboard layout. On GNOME 46 with
# another layout than us, run it in a fresh shell: once kitty has had the focus,
# that shell withholds some key presses from every client.
#

source "$(dirname "$0")/test-helper.sh"
source "$(dirname "$0")/geometry-helper.sh"

UUID="window-control@carlo9890.github.io"
PREFS_SERVICE=/usr/share/gnome-shell/org.gnome.Shell.Extensions
A11Y_CONFIG=/usr/share/defaults/at-spi2/accessibility.conf

echo "========================================"
echo "Preferences window tests"
echo "========================================"

require_extension

if [[ -z "${HEADLESS_SCRATCH:-}" ]]; then
    skip "the preferences window: HEADLESS_SCRATCH is not set, this is no headless shell"
    summary
fi
if [[ ! -f "$PREFS_SERVICE" || ! -f "$A11Y_CONFIG" ]] || ! gjs -c "imports.gi.Atspi" 2>/dev/null; then
    skip "the preferences window: needs $PREFS_SERVICE and AT-SPI (at-spi2-core, gir1.2-atspi-2.0)"
    summary
fi

export XDG_CONFIG_HOME="$HEADLESS_SCRATCH/config" XDG_DATA_HOME="$HEADLESS_SCRATCH/data"
# An accessibility bus of its own: the one of the session has its socket in
# XDG_RUNTIME_DIR, where a second shell of the same user replaces it.
export AT_SPI_BUS_ADDRESS="unix:path=$HEADLESS_SCRATCH/a11y"
SCHEMAS="$XDG_DATA_HOME/gnome-shell/extensions/$UUID/schemas"
RULES="$XDG_CONFIG_HOME/gnome-window-control/rules.json"
OVERRIDE="$SCHEMAS/recorded.gschema.override"
SETTINGS="$XDG_CONFIG_HOME/glib-2.0/settings/keyfile"
PIDS=()

a11y_registry_pid() {
    gdbus call --address "$AT_SPI_BUS_ADDRESS" --dest org.freedesktop.DBus --object-path /org/freedesktop/DBus \
        --method org.freedesktop.DBus.GetConnectionUnixProcessID org.a11y.atspi.Registry |
        sed 's/(uint32 \([0-9]*\),)/\1/'
}

cleanup() {
    cleanup_test_window
    if [[ -f "$OVERRIDE" ]]; then
        rm "$OVERRIDE"
        reload_extension
    fi
    chmod u+w "$(dirname "$RULES")"
    rm -f "$SETTINGS" "$RULES"
    # The bus starts the registry, which outlives it.
    kill "$(a11y_registry_pid)" "${PIDS[@]}" 2>/dev/null || true
}
trap cleanup EXIT

drive() {
    gjs -m "$SCRIPT_DIR/drive-prefs.js" "$@" 2>/dev/null
}

# Press one chord: the names of inject-keys.js.
press() {
    echo "$*" >&"$KEYS"
    wait_for_change
}

# Wait up to 10 s until the window shows TEXT.
wait_for_label() {
    for _ in $(seq 1 20); do
        [[ "$(drive labels)" == *"$1"* ]] && return 0
        sleep 0.5
    done
    return 1
}

require_label() {
    if ! wait_for_label "$1"; then
        echo -e "${RED}ERROR${RESET}: the preferences window does not show '$1'"
        exit 1
    fi
}

assert_label() {
    if wait_for_label "$1"; then pass "$2"; else fail "$2"; fi
}

# Press Tab until the widget NAME has the focus.
focus() {
    for _ in $(seq 1 20); do
        [[ $'\n'"$(drive focused)"$'\n' == *$'\n'"$1"$'\n'* ]] && return
        press KEY_TAB
    done
    echo -e "${RED}ERROR${RESET}: the focus does not reach '$1'"
    exit 1
}

shell_extensions() {
    gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell \
        --method "org.gnome.Shell.Extensions.$1" "$UUID" >/dev/null
}

# The extension reads the compiled schema when it starts.
reload_extension() {
    glib-compile-schemas "$SCHEMAS"
    shell_extensions DisableExtension
    shell_extensions EnableExtension
    for _ in $(seq 1 20); do
        "$WCTL" list >/dev/null 2>&1 && return
        sleep 0.5
    done
}

mkdir -p "$(dirname "$RULES")"
echo '[]' >"$RULES"

dbus-daemon --config-file="$A11Y_CONFIG" --nofork --address="$AT_SPI_BUS_ADDRESS" >/dev/null 2>&1 &
PIDS+=($!)
# One keyboard for the whole suite: the window misses the keys of a new one.
exec {KEYS}> >(gjs -m "$SCRIPT_DIR/inject-keys.js" -)
# The keyfile backend, because the settings of the memory backend cannot be
# read from here.
GSETTINGS_BACKEND=keyfile gjs -m "$PREFS_SERVICE" >/dev/null 2>&1 &
PIDS+=($!)
# The first GTK client of a headless shell can wait 25 s for the desktop portal.
gdbus wait --session --timeout 60 org.gnome.Shell.Extensions
gdbus call --session --dest org.gnome.Shell.Extensions --object-path /org/gnome/Shell/Extensions \
    --method org.gnome.Shell.Extensions.OpenExtensionPrefs "$UUID" '' '@a{sv} {}' >/dev/null
require_label "Place New Windows"

echo ""
echo "--- Record shortcuts ---"
# On a US layout the modifiers change the symbol of every key here but the last,
# whose chord GNOME Shell has bound: it is the default of Top Left.
RECORDED=(
    "top-left:KEY_LEFTMETA KEY_LEFTSHIFT KEY_9"
    "top-center:KEY_LEFTMETA KEY_LEFTSHIFT KEY_4"
    "top-right:KEY_LEFTMETA KEY_LEFTSHIFT KEY_COMMA"
    "left:KEY_LEFTCTRL KEY_LEFTALT KEY_KPPLUS"
    "center:KEY_LEFTMETA KEY_LEFTCTRL KEY_KP7"
)

drive click Shortcuts
require_label "Tile the Focused Window"
for spec in "${RECORDED[@]}"; do
    position="${spec%%:*}"
    read -ra words <<<"${position//-/ }"
    focus "${words[*]^}"  # top-left is the row Top Left
    press KEY_ENTER
    require_label "Press Esc to cancel"
    if [[ "$spec" == "${RECORDED[0]}" ]]; then
        press KEY_ENTER  # Allow, in GNOME Shell's question about the system shortcuts
    fi
    press "${spec#*:}"
done

focus "Bottom Left"
press KEY_ENTER
require_label "Press Esc to cancel"
press KEY_LEFTMETA KEY_RIGHTALT KEY_E
if grep -q '^tile-bottom-left=.*<Alt>' "$SETTINGS"; then
    skip "a chord with AltGr: the right Alt key is an ordinary Alt on this layout"
    RECORDED+=("bottom-left:KEY_LEFTMETA KEY_RIGHTALT KEY_E")
else
    assert_label "A shortcut cannot use AltGr" "a chord with AltGr is refused"
    press KEY_LEFTMETA KEY_LEFTSHIFT KEY_E
    RECORDED+=("bottom-left:KEY_LEFTMETA KEY_LEFTSHIFT KEY_E")
fi

echo ""
echo "--- The Rules page shows its messages while rules.json changed on disk ---"
DISK_MESSAGE="rules.json changed on disk"
drive click Rules
require_label "Valid, 0 rules"
focus rules.json
press KEY_SPACE  # an edit that leaves the text valid
require_label "Not saved"
"$WCTL" rules add -c other tile right >/dev/null
assert_label "$DISK_MESSAGE" "a change on disk under an edit is reported"

drive click Shortcuts
require_label "Tile the Focused Window"
drive click "Reset “Top Left” to the default"
assert_label "is already used by “Center”" "a reset to the shortcut of another row is reported"
drive click Rules
chmod a-w "$RULES" "$(dirname "$RULES")"
drive click Save
assert_label "Cannot save rules.json" "a failed save is reported"
assert_label "$DISK_MESSAGE" "the change on disk is reported again after the failed save"
chmod u+w "$RULES" "$(dirname "$RULES")"

drive click Save
assert_label "Saved rules.json" "a save is reported"
assert_not_contains "$(cat "$RULES")" "other" "the save wrote the text of the editor"
# 'Saved' covers a notice that is still up, and times out after 5 s.
if wait_for_label "$DISK_MESSAGE"; then
    fail "no change on disk is reported after the save"
else
    pass "no change on disk is reported after the save"
fi
drive click Apply
assert_label "No open window matches a rule" "the result of Apply is reported"

echo ""
echo "--- The Rules page says what is on disk ---"
# Replace rules.json as an editor does. Usage: write_rules <TEXT>
write_rules() {
    printf '%s' "$1" >"$RULES.new"
    mv -f "$RULES.new" "$RULES"
}
write_rules '[{"match": {"class": "a"}, "tile": "left"}]'
assert_label "Valid, 1 rule" "a new file on disk is shown"
printf '[]' >"$RULES.new"
chmod 000 "$RULES.new"
mv -f "$RULES.new" "$RULES"
wait_for_label "Cannot read rules.json" || true
sleep 6  # the message of the change times out after 5 s
assert_label "Cannot read rules.json" "a file that cannot be read is an error, not valid rules"
write_rules '[{"match": {"class": "a"}, "tile": "left"}]'
assert_label "Valid, 1 rule" "the file is shown when it can be read again"

focus rules.json
press KEY_SPACE
require_label "Not saved"
write_rules '[]'
assert_label "$DISK_MESSAGE" "a change on disk under an edit is reported again"
write_rules '[{"match": {"class": "a"}, "tile": "left"}]'
wait_for_change
wait_for_change
assert_not_contains "$(drive labels)" "$DISK_MESSAGE" "no change is reported when the file is what it was"
drive click Revert

rm "$RULES"
assert_label "does not exist" "a file that was deleted is reported"
write_rules ""
wait_for_change
wait_for_change
assert_not_contains "$(drive labels)" "does not exist" "an empty file exists"
write_rules '[]'
require_label "Valid, 0 rules"

drive click Close

echo ""
echo "--- A recorded shortcut fires ---"
{
    echo "[org.gnome.shell.extensions.window-control]"
    grep '^tile-' "$SETTINGS" || true
} >"$OVERRIDE"
info "Recorded: $(grep '^tile-' "$OVERRIDE" | tr '\n' ' ')"
reload_extension

spawn_test_window "auto-test:prefs"
"$WCTL" activate "$TEST_WINDOW_ID" >/dev/null
wait_for_change
read -r wa_x wa_y wa_w wa_h <<<"$(read_workarea "$(get_window_field .monitor_index)")"
for spec in "${RECORDED[@]}"; do
    press "${spec#*:}"
    assert_tile_frame "$TEST_WINDOW_ID" "${spec%%:*}" "$wa_x" "$wa_y" "$wa_w" "$wa_h" "${spec#*:}"
done

summary
