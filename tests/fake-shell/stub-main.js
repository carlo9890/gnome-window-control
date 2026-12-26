// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//
// ui/main.js of GNOME Shell: the overview, the panel, the session mode and
// the on-screen display.

const handlers = new Map();
let nextId = 1;
export const overview = {
    visible: false,
    hide() { this.visible = false; },
    connect(name, callback) {
        handlers.set(nextId, [name, callback]);
        return nextId++;
    },
    disconnect(id) {
        if (!handlers.delete(id))
            throw new Error(`bad overview handler id ${id}`);
    },
    emit(name) {
        for (const [handlerName, callback] of [...handlers.values()]) {
            if (handlerName === name)
                callback(this);
        }
    },
    handlerCount: () => handlers.size,
};
export const wm = { skipNextEffect() {}, addKeybinding: () => 1, removeKeybinding() {} };
export const activated = [];
export function activateWindow(win) {
    activated.push(win);
}
// The GNOME 49 and later form; a check swaps in the form below 49.
export const osdWindowManager = {
    shown: [],
    showOne(monitor, gicon, label) {
        this.shown.push({ monitor, gicon, label });
    },
};
export const panel = {
    statusArea: {},
    addToStatusArea(role, button) {
        if (this.statusArea[role])
            throw new Error(`${role} is already in the status area`);
        this.statusArea[role] = button;
        button.role = role;
    },
};
const modeHandlers = new Map();
export const sessionMode = {
    isLocked: false,
    connect(name, callback) {
        modeHandlers.set(nextId, [name, callback]);
        return nextId++;
    },
    disconnect(id) {
        if (!modeHandlers.delete(id))
            throw new Error(`bad sessionMode handler id ${id}`);
    },
    setLocked(locked) {
        this.isLocked = locked;
        for (const [id, [name, callback]] of [...modeHandlers]) {
            if (name === 'updated' && modeHandlers.has(id))
                callback(this);
        }
    },
    handlerCount: () => modeHandlers.size,
};
