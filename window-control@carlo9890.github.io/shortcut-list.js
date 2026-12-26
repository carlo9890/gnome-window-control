// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
// The shortcuts in numpad order, as the preferences window and the top-bar
// menu list them, the tile position each names, the rule for a key the
// capture accepts and the name it stores, and the accelerator text both show.
// Imports nothing, so GNOME Shell, the preferences process and a plain gjs
// check all load it.

export const APPLY_RULES_KEY = 'apply-rules';

export const SHORTCUT_GROUPS = [
    {
        title: 'Tile the Focused Window',
        description: 'Four columns and two rows. The center tiles span the two middle columns. Rules use the same tiles.',
        keys: [
            ['tile-top-left', 'Top Left'],
            ['tile-top-center', 'Top Center'],
            ['tile-top-right', 'Top Right'],
            ['tile-left', 'Left'],
            ['tile-center', 'Center'],
            ['tile-right', 'Right'],
            ['tile-bottom-left', 'Bottom Left'],
            ['tile-bottom-center', 'Bottom Center'],
            ['tile-bottom-right', 'Bottom Right'],
            ['cycle-wide', 'Wide Right, Then Wide Left'],
        ],
    },
    {
        title: 'Rules',
        keys: [
            [APPLY_RULES_KEY, 'Apply Rules Again to All Windows'],
        ],
    },
];

// The tile position a tile shortcut key names, or null for cycle-wide, whose
// position depends on where the window is.
export function tilePosition(key) {
    return key.startsWith('tile-') ? key.slice('tile-'.length) : null;
}

// GNOME Shell takes a bound key from every app, so a key without a modifier
// other than Shift would stop that key from typing anywhere.
export function needsModifier(mods, shiftMask) {
    return (mods & ~shiftMask) === 0;
}

// The Num-Lock-off name of each numpad key, every alias of its keyval
// included, to the name of its digit. The settings hold the Num-Lock-off names
// (KP_Home), which fire with Num Lock on or off; the rows show the digit, as
// docs/user-guide/shortcuts.md says. The first alias of a digit is the name the
// capture stores.
const NUMPAD_DIGITS = {
    KP_Insert: 'KP_0',
    KP_End: 'KP_1',
    KP_Down: 'KP_2',
    KP_Page_Down: 'KP_3', KP_Next: 'KP_3',
    KP_Left: 'KP_4',
    KP_Begin: 'KP_5',
    KP_Right: 'KP_6',
    KP_Home: 'KP_7',
    KP_Up: 'KP_8',
    KP_Page_Up: 'KP_9', KP_Prior: 'KP_9',
    KP_Delete: 'KP_Decimal',
};

const NUMPAD_KEYS = {};
for (const [keyName, digit] of Object.entries(NUMPAD_DIGITS))
    NUMPAD_KEYS[digit] ??= keyName;

function renameKey(accelerator, names) {
    const keyStart = accelerator.lastIndexOf('>') + 1;
    const keyName = accelerator.slice(keyStart);
    return accelerator.slice(0, keyStart) + (names[keyName] ?? keyName);
}

// The accelerator with a numpad key under the name of its digit, for display
// only: the settings keep the name they hold.
export function displayAccelerator(accelerator) {
    return renameKey(accelerator, NUMPAD_DIGITS);
}

// The accelerator to store for a captured chord: the digit of a numpad that
// types digits with Num Lock off too (KP_7) becomes the name the other numpads
// have (KP_Home).
export function storedAccelerator(accelerator) {
    return renameKey(accelerator, NUMPAD_KEYS);
}

// The symbol of each key whose name is a word: what GTK shows for it on the
// Shortcuts page. On the numpad, GTK puts KP before it.
const KEY_SYMBOLS = {
    exclam: '!', quotedbl: '"', numbersign: '#', dollar: '$', percent: '%', ampersand: '&', apostrophe: "'",
    parenleft: '(', parenright: ')', asterisk: '*', plus: '+', comma: ',', minus: '-', period: '.', slash: '/',
    colon: ':', semicolon: ';', less: '<', equal: '=', greater: '>', question: '?', at: '@', bracketleft: '[',
    bracketright: ']', asciicircum: '^', underscore: '_', grave: '`', braceleft: '{', bar: '|', braceright: '}',
    asciitilde: '~',
    KP_Add: 'KP +', KP_Subtract: 'KP -', KP_Multiply: 'KP *', KP_Divide: 'KP /', KP_Decimal: 'KP .',
    KP_Separator: 'KP ,', KP_Equal: 'KP =',
};

const MODIFIER_LABELS = {
    super: 'Super',
    control: 'Ctrl',
    primary: 'Ctrl',
    ctrl: 'Ctrl',
    ctl: 'Ctrl',
    alt: 'Alt',
    shift: 'Shift',
    meta: 'Meta',
    hyper: 'Hyper',
};

// The text the top-bar menu shows for an accelerator, as the Shortcuts page
// writes it: <Super><Control>KP_Home as Super+Ctrl+KP 7. GNOME Shell has no
// Gtk to format it.
export function acceleratorLabel(accelerator) {
    const keyStart = accelerator.lastIndexOf('>') + 1;
    const modifiers = [...accelerator.slice(0, keyStart).matchAll(/<([^>]+)>/g)]
        .map(([, name]) => MODIFIER_LABELS[name.toLowerCase()] ?? name);
    const keyName = displayAccelerator(accelerator.slice(keyStart));
    const key = KEY_SYMBOLS[keyName] ?? (keyName.length === 1 ? keyName.toUpperCase() : keyName.replaceAll('_', ' '));
    return [...modifiers, key].join('+');
}
