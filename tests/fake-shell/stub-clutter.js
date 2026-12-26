// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//
// gi://Clutter: the layouts and enums the extension uses.

export default {
    BinLayout: class {},
    BoxLayout: class {
        constructor(props) {
            Object.assign(this, props);
        }
    },
    ActorAlign: { START: 1, END: 3 },
    Orientation: { VERTICAL: 1 },
};
