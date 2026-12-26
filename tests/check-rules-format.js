#!/usr/bin/env -S gjs -m
// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//
// Assert the extension's rules.json grammar against tests/vectors/rules-spec.json,
// the same vectors cli/src/rules.rs is pinned to. Run from the repository root:
//
//     gjs -m tests/check-rules-format.js
//
// It loads rules-format.js, which imports nothing, and rules-files.js, which
// imports Gio and GLib only, so no mutter typelib and no GNOME session are
// needed -- that is what lets CI run it on a bare runner.
// Verify that property stays true with:
//
//     env -u GI_TYPELIB_PATH gjs -m tests/check-rules-format.js
//
// cli/src/rules.rs and cli/src/selector.rs read every group too, except the
// `match.no_predicate` cases of a kind the wctl selector does not take.
//
// Exits 0 when every vector passes, 1 when any fails.

import GLib from 'gi://GLib';

import { ROOT, check, report } from './check-helper.js';

const format = await import(
    GLib.filename_to_uri(`${ROOT}/window-control@carlo9890.github.io/rules-format.js`, null));
const {
    compileRules, resolvePlaceRect, tileRect, centerRect, matchPredicate, fitsMonitor, nextWidePosition,
    isDropInName, dropInNames, TILE_CELLS, FRAME_LIMIT, SELECTOR_KINDS,
} = format;

const [, bytes] = GLib.file_get_contents(`${ROOT}/tests/vectors/rules-spec.json`);
const VECTORS = JSON.parse(new TextDecoder().decode(bytes));

function equalRect(actual, expected) {
    return actual !== null && actual !== undefined &&
        actual.x === expected.x && actual.y === expected.y &&
        actual.width === expected.width && actual.height === expected.height;
}

function showRect(rect) {
    if (rect === null || rect === undefined)
        return 'null';
    return `${rect.x},${rect.y} ${rect.width}x${rect.height}`;
}

// -- validation ------------------------------------------------------------
//
// The vectors carry a parsed document, so this stringifies it back: compileRules
// takes file text, which is what the extension actually calls it with.

for (const vector of VECTORS.validation) {
    const name = `validation: ${vector.name}`;
    let error = null;
    try {
        compileRules(JSON.stringify(vector.document));
    } catch (e) {
        error = e;
    }

    if (vector.valid) {
        check(name, error === null, error && `expected it to be accepted, got: ${error.message}`);
        continue;
    }
    if (error === null) {
        check(name, false, `expected it to be refused with: ${vector.message}`);
        continue;
    }
    check(name, error.message === vector.message,
        `expected: ${vector.message}\n    actual:   ${error.message}`);
}

// A valid document must compile to one rule per entry, in file order. Without
// this, compileRules could return nothing at all and every "valid" case above
// would still pass.
for (const vector of VECTORS.validation.filter(v => v.valid)) {
    let rules = null;
    try {
        rules = compileRules(JSON.stringify(vector.document));
    } catch (e) {
        check(`validation: ${vector.name} (rule count)`, false, `threw: ${e.message}`);
        continue;
    }
    check(`validation: ${vector.name} (rule count)`,
        rules.length === vector.document.length,
        `expected ${vector.document.length} rule(s), got ${rules.length}`);
}

// -- geometry: place -------------------------------------------------------

for (const vector of VECTORS.geometry.place) {
    const actual = resolvePlaceRect(vector.tokens, vector.workarea);
    check(`place: ${vector.name}`, equalRect(actual, vector.rect),
        `expected: ${showRect(vector.rect)}\n    actual:   ${showRect(actual)}`);
}

for (const vector of VECTORS.geometry.place_invalid) {
    const actual = resolvePlaceRect(vector.tokens, vector.workarea);
    check(`place invalid: ${vector.name}`, actual === null,
        `expected null, got ${showRect(actual)}`);
}

// -- the frame limit: tests/vectors/rules-spec.json "frame_limit" -----------

check('frame limit: FRAME_LIMIT is the value of the vectors', FRAME_LIMIT === VECTORS.frame_limit.value,
    `expected ${VECTORS.frame_limit.value}, got ${FRAME_LIMIT}`);

// -- geometry: tile --------------------------------------------------------

for (const group of VECTORS.geometry.tile) {
    for (const [position, expected] of Object.entries(group.cells)) {
        const actual = tileRect(position, group.workarea);
        check(`tile: ${position} on ${showRect(group.workarea)}`, equalRect(actual, expected),
            `expected: ${showRect(expected)}\n    actual:   ${showRect(actual)}`);
    }
}

check('tile: an unknown position resolves to nothing',
    tileRect('nowhere', { x: 0, y: 0, width: 1000, height: 1000 }) === null);
check('tile: an inherited Object key resolves to nothing',
    tileRect('toString', { x: 0, y: 0, width: 1000, height: 1000 }) === null);

// The first vector group pins every cell, so a position added to the grid
// without a vector is caught here rather than going untested.
const pinned = Object.keys(VECTORS.geometry.tile[0].cells);
for (const position of Object.keys(TILE_CELLS)) {
    check(`tile: ${position} has a pinned rectangle`, pinned.includes(position),
        'add it to the first tile group in tests/vectors/rules-spec.json');
}

// -- the cycle-wide shortcut -----------------------------------------------
//
// The decision is the extension's alone, wctl has no counterpart to pin, so
// there is no vector for it. The frames are the first tile group's pinned
// rectangles, not tileRect(), so the decision is tested against the vectors
// rather than against the function it calls. Half a cell of slack there is
// 240 px wide and 263 px high.

{
    const { workarea, cells } = VECTORS.geometry.tile[0];
    const wideRight = cells['wide-right'];
    const cases = [
        ['a window elsewhere goes wide-right', cells['top-left'], 'wide-right'],
        ['a wide-right window goes wide-left', wideRight, 'wide-left'],
        ['a wide-left window goes wide-right again', cells['wide-left'], 'wide-right'],
        ['a frame snapped to a character cell is still wide-right',
            { ...wideRight, width: wideRight.width - 7, height: wideRight.height - 13 }, 'wide-left'],
        ['half a cell off is still wide-right', { ...wideRight, x: wideRight.x + 240 }, 'wide-left'],
        ['more than half a cell off is elsewhere', { ...wideRight, x: wideRight.x + 241 }, 'wide-right'],
        ['the center columns are not wide-right', cells['center'], 'wide-right'],
    ];
    for (const [name, frame, expected] of cases) {
        const actual = nextWidePosition(frame, workarea);
        check(`cycle-wide: ${name}`, actual === expected, `expected ${expected}, got ${actual}`);
    }
}

// -- geometry: center ------------------------------------------------------

for (const vector of VECTORS.geometry.center) {
    const actual = centerRect(vector.axis, vector.frame, vector.workarea);
    check(`center: ${vector.name}`, equalRect(actual, vector.rect),
        `expected: ${showRect(vector.rect)}\n    actual:   ${showRect(actual)}`);
}

// -- match predicate -------------------------------------------------------

function fakeWindow(spec) {
    return {
        get_wm_class: () => spec.wm_class,
        get_title: () => spec.title,
        get_pid: () => spec.pid,
    };
}

for (const vector of VECTORS.match.cases) {
    const predicate = matchPredicate(vector.kind, vector.value);
    if (!predicate) {
        check(`match: ${vector.name}`, false, 'expected a predicate, got null');
        continue;
    }
    const actual = predicate(fakeWindow(vector.window));
    check(`match: ${vector.name}`, actual === vector.matches,
        `expected ${vector.matches}, got ${actual}`);
}

check('selector kinds: SELECTOR_KINDS are the kinds of the vectors',
    JSON.stringify(SELECTOR_KINDS) === JSON.stringify(VECTORS.match.selector_kinds),
    `expected ${VECTORS.match.selector_kinds}, got ${SELECTOR_KINDS}`);

for (const vector of VECTORS.match.no_predicate) {
    check(`match rejected: ${vector.name}`,
        matchPredicate(vector.kind, vector.value) === null,
        'expected null, got a predicate');
}

for (const vector of VECTORS.match.min_width) {
    const actual = fitsMonitor(vector.min_width, vector.monitor_width);
    check(`min_width: ${vector.name}`, actual === vector.fits,
        `expected ${vector.fits}, got ${actual}`);
}

// A compiled rule carries the min_width the monitor condition reads, and null
// without one.
{
    const [withWidth, without] = compileRules(JSON.stringify([
        { match: { class: 'a', min_width: 3000 }, tile: 'left' },
        { match: { class: 'a' }, tile: 'left' },
    ]));
    check('min_width: a compiled rule carries it', withWidth.minWidth === 3000 && without.minWidth === null,
        `${withWidth.minWidth}, ${without.minWidth}`);
}

// -- drop-in names: tests/vectors/rules-spec.json "dropins" ----------------

for (const vector of VECTORS.dropins.names) {
    check(`drop-in name: ${JSON.stringify(vector.name)}`, isDropInName(vector.name) === vector.loaded,
        `expected ${vector.loaded}`);
}
{
    const sorted = dropInNames(VECTORS.dropins.order.input);
    check('drop-in order: byte order', JSON.stringify(sorted) === JSON.stringify(VECTORS.dropins.order.output),
        `got ${JSON.stringify(sorted)}`);
}

// -- the bytes of a rules file: tests/vectors/rules-spec.json "decoding" -----

{
    const { decode } = await import(
        GLib.filename_to_uri(`${ROOT}/window-control@carlo9890.github.io/rules-files.js`, null));
    for (const vector of VECTORS.decoding.cases) {
        const text = decode(Uint8Array.from(vector.bytes.split(' '), byte => parseInt(byte, 16)));
        check(`decoding: ${vector.name}`, text === vector.text, `got ${JSON.stringify(text)}`);
    }
}

// -- report ----------------------------------------------------------------

report();
