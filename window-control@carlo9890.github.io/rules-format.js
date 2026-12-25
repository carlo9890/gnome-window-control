// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
// The rules.json grammar: the token vocabulary, the tile grid, the match
// predicate, the validation that turns a parsed document into rules, and the
// message for a run of the rules. It imports nothing, so plain `gjs` can load it without the mutter typelib.
// The format contract is docs/specs/RULES-JSON.md.
//
// A change to the format changes all of these together:
// - docs/specs/RULES-JSON.md, where it alters what an implementation must do.
// - Here: RULE_KEYS and compileRule for a rule key, MATCH_KINDS and
//   matchPredicate for a match key. rules.js applies a rule key.
// - cli/src/rules.rs: RULE_KEYS, compile_rule and Rule::resolve for a rule key;
//   MATCH_KEYS and Rule::matches_window for a match key, and shadows in
//   cli/src/commands/rules.rs.
// - tests/vectors/rules-spec.json: a case for each new value and message.
// - For a new key: its capability name in CAPABILITIES in dbus-service.js and
//   in NEWER_MATCH_KEYS or NEWER_RULE_KEYS in cli/src/commands/rules.rs, its
//   line in the key table of docs/user-guide/rules.md and its row in "Keys that
//   need a newer extension". A new flag of `wctl rules add` is also in
//   cli/src/help.rs and cli/completions/.

// rules.json match key -> matchPredicate() kind.
const MATCH_KINDS = {
    class: 'class',
    title: 'title',
    substr: 'substring',
    title_prefix: 'prefix',
    title_suffix: 'suffix',
    class_prefix: 'class_prefix',
};

const MATCH_KEY_NAMES = Object.keys(MATCH_KINDS).join(', ');

// The match key that is a condition on the monitor the rule resolves
// against, not a window predicate.
const MIN_WIDTH_KEY = 'min_width';

const ALL_MATCH_KEY_NAMES = `${MATCH_KEY_NAMES}, ${MIN_WIDTH_KEY}`;

// A tile position as (startCol, endCol, startRow, endRow) of the 4x2 grid.
// docs/user-guide/concepts.md quotes these positions, counted from 1.
export const TILE_CELLS = {
    'top-left': [0, 0, 0, 0],
    'top-center': [1, 2, 0, 0],
    'top-right': [3, 3, 0, 0],
    'left': [0, 0, 0, 1],
    'center': [1, 2, 0, 1],
    'right': [3, 3, 0, 1],
    'bottom-left': [0, 0, 1, 1],
    'bottom-center': [1, 2, 1, 1],
    'bottom-right': [3, 3, 1, 1],
    // Three columns of four, full height: the pair a "cycle" keybinding
    // alternates between, and a rule can name either directly.
    'wide-left': [0, 2, 0, 1],
    'wide-right': [1, 3, 0, 1],
};

const CENTER_AXES = ['horizontal', 'vertical', 'both'];

// The position the "cycle wide" shortcut moves a window to next: wide-right,
// unless the frame already is wide-right, then wide-left. Decided from the
// frame, not remembered per window, so nothing has to be forgotten on close.
// Half a cell of slack per edge: a client that snaps to size increments (a
// terminal) misses the exact pixels, and every other grid span differs from
// wide-right by a full cell on some edge.
export function nextWidePosition(frame, workarea) {
    const wideRight = tileRect('wide-right', workarea);
    const slackW = Math.trunc(workarea.width / 8);
    const slackH = Math.trunc(workarea.height / 4);
    const isWideRight = Math.abs(frame.x - wideRight.x) <= slackW &&
        Math.abs(frame.width - wideRight.width) <= slackW &&
        Math.abs(frame.y - wideRight.y) <= slackH &&
        Math.abs(frame.height - wideRight.height) <= slackH;
    return isWideRight ? 'wide-left' : 'wide-right';
}

const RULE_KEYS = ['match', 'place', 'tile', 'center', 'workspace', 'monitor', 'overlay'];

// `place` tokens are resolved against this at load time, so a grammar error is
// reported when the file is read rather than when a window first appears.
const PROBE_WORKAREA = { x: 0, y: 0, width: 1000, height: 1000 };

// Shared by WaitForWindow, ActivateBy* and rules.json, so they agree on which
// window a value names. Returns null for an unknown kind, a value that would
// match every window (an empty substring, prefix, suffix or class prefix), or
// a pid that is not a positive integer: get_pid() is 0 for an unknown client
// pid. The window is duck-typed, which keeps this file free of gi://Meta.
export function matchPredicate(kind, value) {
    if (value === '' && kind !== 'class' && kind !== 'title')
        return null;
    switch (kind) {
    case 'class':
        return w => w.get_wm_class() === value;
    case 'title':
        return w => w.get_title() === value;
    case 'substring':
        return w => (w.get_title() || '').includes(value);
    case 'prefix':
        return w => (w.get_title() || '').startsWith(value);
    case 'suffix':
        return w => (w.get_title() || '').endsWith(value);
    case 'class_prefix':
        return w => (w.get_wm_class() || '').startsWith(value);
    case 'pid': {
        if (!/^[0-9]+$/.test(value))
            return null;
        const pid = Number(value);
        if (!Number.isSafeInteger(pid) || pid <= 0)
            return null;
        return w => w.get_pid() === pid;
    }
    default:
        return null;
    }
}

// Does a monitor this wide meet a rule's min_width? A rule without one fits
// every monitor. A width of null is a monitor that does not exist, which a
// rule with min_width never fits.
export function fitsMonitor(minWidth, monitorWidth) {
    return minWidth === null || (monitorWidth !== null && monitorWidth >= minWidth);
}

// The same arithmetic as cli/src/geometry.rs, integer and truncating, so a
// rule lands on the pixels `wctl place` and `wctl tile` would produce.

// An index, a min_width and the number of a percentage are bounded to a signed
// 32-bit integer: the type mutter takes an index as, and the bound
// cli/src/rules.rs and cli/src/geometry.rs apply.
const INT32_MAX = 2147483647;

// The largest position and the largest size of a frame request, in pixels: a
// position is from -FRAME_LIMIT to FRAME_LIMIT, a size from 1 to FRAME_LIMIT.
// Mutter adds a position to a size in int32, so a value near the int32 bound
// overflows there and the frame lands off every monitor.
// "frame_limit" in tests/vectors/rules-spec.json holds the value and says why
// this one; cli/src/geometry.rs applies it too. docs/specs/RULES-JSON.md,
// docs/user-guide/concepts.md, docs/user-guide/dbus.md and the ERRORS block in
// dbus-interface.js quote it.
export const FRAME_LIMIT = 1000000;

// WIDTH/HEIGHT: pixels, or a percentage of the workarea, from 1 to
// FRAME_LIMIT pixels. Null when the token is neither.
function resolvePlaceSize(token, baseSize) {
    if (/^[1-9][0-9]*$/.test(token))
        return Number(token) <= FRAME_LIMIT ? Number(token) : null;
    const percent = /^([0-9]+)%$/.exec(token);
    if (percent && Number(percent[1]) <= INT32_MAX) {
        const value = Math.trunc(baseSize * Number(percent[1]) / 100);
        return value > 0 && value <= FRAME_LIMIT ? value : null;
    }
    return null;
}

// X/Y: pixels from -FRAME_LIMIT to FRAME_LIMIT, or one of the three alignment
// keywords of the axis resolved against the workarea and the window's own
// size. Null for anything else.
function resolvePlacePosition(token, keywords, workareaPos, workareaSize, windowSize) {
    if (/^-?[0-9]+$/.test(token))
        return Math.abs(Number(token)) <= FRAME_LIMIT ? Number(token) : null;
    const [start, center, end] = keywords;
    switch (token) {
    case start:
        return workareaPos;
    case center:
        return workareaPos + Math.trunc((workareaSize - windowSize) / 2);
    case end:
        return workareaPos + workareaSize - windowSize;
    default:
        return null;
    }
}

// The four `place` tokens against a workarea, sizes first so the alignment
// keywords can use them. Null when any token is invalid. A token is a string
// or a number.
export function resolvePlaceRect(tokens, workarea) {
    if (!tokens.every(token => typeof token === 'string' || typeof token === 'number'))
        return null;
    const [x, y, w, h] = tokens.map(String);
    const width = resolvePlaceSize(w, workarea.width);
    const height = resolvePlaceSize(h, workarea.height);
    if (width === null || height === null)
        return null;
    const left = resolvePlacePosition(x, ['left', 'center', 'right'], workarea.x, workarea.width, width);
    const top = resolvePlacePosition(y, ['top', 'center', 'bottom'], workarea.y, workarea.height, height);
    if (left === null || top === null)
        return null;
    return { x: left, y: top, width, height };
}

// A tile position in pixels. Cells floor, so a workarea width not divisible
// by four leaves a remainder at the right edge. Null for an unknown position.
export function tileRect(position, workarea) {
    if (!Object.hasOwn(TILE_CELLS, position))
        return null;
    const [startCol, endCol, startRow, endRow] = TILE_CELLS[position];
    const cellW = Math.trunc(workarea.width / 4);
    const cellH = Math.trunc(workarea.height / 2);
    return {
        x: workarea.x + cellW * startCol,
        y: workarea.y + cellH * startRow,
        width: cellW * (endCol - startCol + 1),
        height: cellH * (endRow - startRow + 1),
    };
}

export function centerRect(axis, frame, workarea) {
    const horizontal = axis === 'horizontal' || axis === 'both';
    const vertical = axis === 'vertical' || axis === 'both';
    return {
        x: horizontal ? workarea.x + Math.trunc((workarea.width - frame.width) / 2) : frame.x,
        y: vertical ? workarea.y + Math.trunc((workarea.height - frame.height) / 2) : frame.y,
        width: frame.width,
        height: frame.height,
    };
}

// Validation of one parsed rule. Messages name the key, never its value: the
// file is the user's own, but the journal outlives it, and no log line holds a
// window title or class, wherever it comes from.

// A key as a message shows it. The key is text of the file, and the message
// goes to the journal and to a terminal: a newline in it forges a line.
// The set is the one of table::sanitize in wctl;
// tests/vectors/rules-spec.json pins it.
function shownKey(key) {
    return key.replace(/[\p{Cc}\u2028\u2029\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu, '?');
}

function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIntegerFrom(value, min) {
    return Number.isInteger(value) && value >= min && value <= INT32_MAX;
}

function compileIndex(rule, key, label) {
    if (!(key in rule))
        return null;
    const value = rule[key];
    if (!isIntegerFrom(value, 0))
        throw new Error(`${label}.${key}: must be a non-negative integer`);
    return value;
}

function compileMatch(match, label) {
    if (!isPlainObject(match))
        throw new Error(`${label}.match: must be an object`);
    const predicates = [];
    let minWidth = null;
    for (const [key, value] of Object.entries(match)) {
        if (key === MIN_WIDTH_KEY) {
            if (!isIntegerFrom(value, 1))
                throw new Error(`${label}.match.${key}: must be a positive integer`);
            minWidth = value;
            continue;
        }
        if (!Object.hasOwn(MATCH_KINDS, key))
            throw new Error(`${label}.match.${shownKey(key)}: unknown key (use ${ALL_MATCH_KEY_NAMES})`);
        if (typeof value !== 'string')
            throw new Error(`${label}.match.${key}: must be a string`);
        // matchPredicate accepts an empty class or title, but such a rule
        // silently never fires, so refuse it here with a message.
        if (value === '')
            throw new Error(`${label}.match.${key}: must not be empty`);
        predicates.push(matchPredicate(MATCH_KINDS[key], value));
    }
    if (predicates.length === 0)
        throw new Error(`${label}.match: must name at least one of ${MATCH_KEY_NAMES}`);
    return { predicates, minWidth };
}

// What the rule's place, tile or center asks for, or null without one.
function compileGeometry(rule, label) {
    if (['place', 'tile', 'center'].filter(key => key in rule).length > 1)
        throw new Error(`${label}: place, tile and center are mutually exclusive`);
    if ('place' in rule) {
        const tokens = rule.place;
        if (!Array.isArray(tokens) || tokens.length !== 4)
            throw new Error(`${label}.place: must be [X, Y, WIDTH, HEIGHT]`);
        if (!resolvePlaceRect(tokens, PROBE_WORKAREA)) {
            throw new Error(`${label}.place: X is a number or left|center|right, ` +
                'Y a number or top|center|bottom, WIDTH and HEIGHT a positive number or a percentage');
        }
        return { kind: 'place', tokens };
    }
    if ('tile' in rule) {
        if (typeof rule.tile !== 'string' || !Object.hasOwn(TILE_CELLS, rule.tile))
            throw new Error(`${label}.tile: must be one of ${Object.keys(TILE_CELLS).join(', ')}`);
        return { kind: 'tile', position: rule.tile };
    }
    if ('center' in rule) {
        if (!CENTER_AXES.includes(rule.center))
            throw new Error(`${label}.center: must be one of ${CENTER_AXES.join(', ')}`);
        return { kind: 'center', axis: rule.center };
    }
    return null;
}

// Turn one rule into predicates and an action, or throw with a message that
// names the offending key.
function compileRule(rule, index) {
    const label = `rules[${index}]`;
    if (!isPlainObject(rule))
        throw new Error(`${label}: must be an object`);
    for (const key of Object.keys(rule)) {
        if (!RULE_KEYS.includes(key))
            throw new Error(`${label}.${shownKey(key)}: unknown key (use ${RULE_KEYS.join(', ')})`);
    }

    const { predicates, minWidth } = compileMatch(rule.match, label);
    const geometry = compileGeometry(rule, label);
    const workspace = compileIndex(rule, 'workspace', label);
    const monitor = compileIndex(rule, 'monitor', label);
    if ('overlay' in rule && typeof rule.overlay !== 'boolean')
        throw new Error(`${label}.overlay: must be a boolean`);
    const overlay = rule.overlay === true;
    if (!geometry && workspace === null && monitor === null && !overlay)
        throw new Error(`${label}: has nothing to do (add place, tile, center, workspace, monitor or overlay)`);

    return { predicates, minWidth, geometry, workspace, monitor, overlay };
}

// A name in rules.d that is loaded as a rules file. ASCII only, so the
// default sort of the names is byte order, as in wctl.
export function isDropInName(name) {
    return /^[A-Za-z0-9][A-Za-z0-9._-]*\.json$/.test(name);
}

// The names of the regular files in rules.d that load, in load order. The
// caller drops what is not a regular file first.
export function dropInNames(regularFileNames) {
    return regularFileNames.filter(isDropInName).sort();
}

// What a run of the rules did, from how many windows a rule matched. The
// preferences window and the top-bar icon show the same words.
export function appliedMessage(applied) {
    if (applied === 0)
        return 'No open window matches a rule';
    return applied === 1 ? 'Applied the rules to 1 window' : `Applied the rules to ${applied} windows`;
}

// A rules.json rule, on one line, that puts a window of `wmClass` at `frame`:
// what the top-bar menu hands to the rules editor.
export function windowRuleText(wmClass, frame) {
    const { x, y, width, height } = frame;
    return `{ "match": { "class": ${JSON.stringify(wmClass)} }, "place": [${x}, ${y}, ${width}, ${height}] }`;
}

// Parse and validate the whole file. Throws on the first problem: a file with
// one bad rule loads no rules at all, so a typo cannot silently drop one rule
// while the rest keep working.
export function compileRules(text) {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed))
        throw new Error('the top-level value must be an array of rules');
    return parsed.map(compileRule);
}
