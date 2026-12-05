// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
// The shortcut rows of the preferences window, in numpad order, the rule for
// a key the capture accepts, and the accelerator text the rows show. Imports
// nothing, so a plain gjs check can test it.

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
            ['apply-rules', 'Apply Rules Again to All Windows'],
        ],
    },
];

// GNOME Shell takes a bound key from every app, so a key without a modifier
// other than Shift would stop that key from typing anywhere.
export function needsModifier(mods, shiftMask) {
    return (mods & ~shiftMask) === 0;
}

// The Num-Lock-off name of each numpad key, every alias of its keyval
// included, to the name of its digit. The defaults use the Num-Lock-off names
// (KP_Home), which fire with Num Lock on or off; the rows show the digit, as
// docs/user-guide/shortcuts.md says.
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

// The accelerator with a numpad key under the name of its digit, for display
// only: the settings keep the name they hold.
export function displayAccelerator(accelerator) {
    const keyStart = accelerator.lastIndexOf('>') + 1;
    const keyName = accelerator.slice(keyStart);
    return accelerator.slice(0, keyStart) + (NUMPAD_DIGITS[keyName] ?? keyName);
}
