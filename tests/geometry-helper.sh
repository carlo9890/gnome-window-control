#!/usr/bin/env bash
#
# geometry-helper.sh - Expected geometry for the live suites.
#
# The parser and the grid resolver are an independent oracle for the live
# suites, not a copy of production code: they compute what the workarea reply
# means and where a grid cell should land, so a suite can assert that a real
# window arrived there. The same expectations are pinned to hardcoded pixels in
# the crate's unit tests (cli/src/geometry.rs), so the two cannot drift
# silently -- if the binary's formula changes, those tests fail first.
#
# Usage: source this file after test-helper.sh.

# Parse a GetWorkarea reply into "x y width height".
# Usage: parse_workarea_rect "(x, y, width, height)"
parse_workarea_rect() {
    local raw="$1"

    if [[ "$raw" =~ ^\((-?[0-9]+),\ (-?[0-9]+),\ ([0-9]+),\ ([0-9]+)\)$ ]]; then
        echo "${BASH_REMATCH[1]} ${BASH_REMATCH[2]} ${BASH_REMATCH[3]} ${BASH_REMATCH[4]}"
    else
        echo "Error: failed to parse workarea: $raw" >&2
        return 1
    fi
}

# Print the workarea of MONITOR as "x y width height". When GetWorkarea fails
# or its reply does not parse, print nothing, and the reason to stderr.
# Usage: read_workarea <MONITOR>
read_workarea() {
    local raw
    raw=$(gdbus call --session \
        --dest org.gnome.Shell \
        --object-path /org/gnome/Shell/Extensions/WindowControl \
        --method org.gnome.Shell.Extensions.WindowControl.GetWorkarea \
        "$1") || return 0
    parse_workarea_rect "$raw" || true
}

# Resolve a 4x2 grid tile position into "x y width height" for a given workarea.
# Usage: resolve_tile_geometry <POSITION> <WA_X> <WA_Y> <WA_W> <WA_H>
resolve_tile_geometry() {
    local position="$1"
    local wa_x="$2"
    local wa_y="$3"
    local wa_w="$4"
    local wa_h="$5"

    local cell_w=$((wa_w / 4))
    local cell_h=$((wa_h / 2))

    local start_col end_col start_row end_row
    case "$position" in
        top-left)      start_col=0 end_col=0 start_row=0 end_row=0 ;;
        top-center)    start_col=1 end_col=2 start_row=0 end_row=0 ;;
        top-right)     start_col=3 end_col=3 start_row=0 end_row=0 ;;
        left)          start_col=0 end_col=0 start_row=0 end_row=1 ;;
        center)        start_col=1 end_col=2 start_row=0 end_row=1 ;;
        right)         start_col=3 end_col=3 start_row=0 end_row=1 ;;
        bottom-left)   start_col=0 end_col=0 start_row=1 end_row=1 ;;
        bottom-center) start_col=1 end_col=2 start_row=1 end_row=1 ;;
        bottom-right)  start_col=3 end_col=3 start_row=1 end_row=1 ;;
        wide-left)     start_col=0 end_col=2 start_row=0 end_row=1 ;;
        wide-right)    start_col=1 end_col=3 start_row=0 end_row=1 ;;
        *)
            echo "Error: invalid position: $position" >&2
            return 1
            ;;
    esac

    local x=$((wa_x + cell_w * start_col))
    local y=$((wa_y + cell_h * start_row))
    local width=$((cell_w * (end_col - start_col + 1)))
    local height=$((cell_h * (end_row - start_row + 1)))
    echo "$x $y $width $height"
}

# Assert that a window's frame is the given tile position, within
# GEOM_TOLERANCE. The frame is read once for all four edges, so a frame still
# settling cannot be sampled half old and half new.
# Usage: assert_tile_frame <WINDOW_ID> <POSITION> <WA_X> <WA_Y> <WA_W> <WA_H> <LABEL>
assert_tile_frame() {
    local id="$1" position="$2" label="$7"
    local exp_x exp_y exp_w exp_h x y width height
    read -r exp_x exp_y exp_w exp_h <<< "$(resolve_tile_geometry "$position" "$3" "$4" "$5" "$6")"
    read -r x y width height <<< "$("$WCTL" info "$id" --json 2>/dev/null \
        | jq -r '"\(.frame_rect.x) \(.frame_rect.y) \(.frame_rect.width) \(.frame_rect.height)"')"
    assert_within "$x" "$exp_x" "$GEOM_TOLERANCE" "$label: x (expected $exp_x)"
    assert_within "$y" "$exp_y" "$GEOM_TOLERANCE" "$label: y (expected $exp_y)"
    assert_within "$width" "$exp_w" "$GEOM_TOLERANCE" "$label: width (expected $exp_w)"
    assert_within "$height" "$exp_h" "$GEOM_TOLERANCE" "$label: height (expected $exp_h)"
}
