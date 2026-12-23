// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
// Keyboard shortcuts that do what `wctl tile focused <position>` and
// `wctl rules apply` do, without a process spawn per key. The keys are in
// schemas/*.gschema.xml. The top-bar menu tiles through the same code.

import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { nextWidePosition, tileRect } from './rules-format.js';
import { SHORTCUT_GROUPS, tilePosition } from './shortcut-list.js';
import { workareaOf } from './window-helpers.js';

const APPLY_RULES_BINDING = 'apply-rules';

// PER_WINDOW: mutter hands the focused window to the handler and does not call
// it when there is none -- the flags its own window shortcuts (maximize,
// minimize, close) carry. IGNORE_AUTOREPEAT: holding the key must not queue a
// burst of move-resize requests.
const WINDOW_FLAGS = Meta.KeyBindingFlags.PER_WINDOW | Meta.KeyBindingFlags.IGNORE_AUTOREPEAT;
// apply-rules acts on every open window, so it needs no focused window.
const GLOBAL_FLAGS = Meta.KeyBindingFlags.IGNORE_AUTOREPEAT;

// Only NORMAL windows, the same set the D-Bus surface exposes, and not a
// fullscreen one: mutter drops a frame requested there (see _frameRefusal in
// dbus-service.js). The top-bar menu offers its tiles on the same windows.
export function tileable(win, placer) {
    return !!win && win.get_window_type() === Meta.WindowType.NORMAL && !placer.isFullscreen(win);
}

export class WindowKeybindings {
    constructor(placer, applyRules) {
        this._placer = placer;
        this._applyRules = applyRules;
        this._names = [];
    }

    // All or none: when one shortcut cannot be registered, the ones before it
    // go too, and the extension runs without shortcuts.
    enable(settings) {
        const handlers = [
            ...SHORTCUT_GROUPS[0].keys.map(([name]) =>
                [name, WINDOW_FLAGS, (display, win) => this.tileWindow(name, win)]),
            [APPLY_RULES_BINDING, GLOBAL_FLAGS, () => this._applyRules()],
        ];
        for (const [name, flags, handler] of handlers) {
            if (!this._add(name, settings, flags, handler)) {
                this.disable();
                console.warn(`[Window Control] cannot register the ${name} shortcut; keyboard shortcuts disabled`);
                return;
            }
        }
        console.debug(`[Window Control] ${this._names.length} keyboard shortcut(s) registered`);
    }

    disable() {
        for (const name of this._names)
            Main.wm.removeKeybinding(name);
        this._names = [];
    }

    // Whether the shortcuts are served: all of them, or none (see enable).
    get registered() {
        return this._names.length > 0;
    }

    // GSettings aborts the shell on a key it does not know, and the schema of
    // an older version, installed while this code runs, lacks the newer keys.
    _add(name, settings, flags, handler) {
        if (!settings.settings_schema.has_key(name))
            return false;
        // NORMAL: a shortcut that moves a window has no meaning in the overview
        // or on the lock screen.
        const action = Main.wm.addKeybinding(name, settings, flags, Shell.ActionMode.NORMAL, handler);
        if (action === Meta.KeyBindingAction.NONE)
            return false;
        this._names.push(name);
        return true;
    }

    // The action of the tile shortcut `name` on `win`. A tile item of the
    // top-bar menu runs it too, also while the shortcuts are not registered.
    // The target is taken at the press, on the monitor the window is on then or
    // a held request puts it on: a maximized window is placed only once its
    // restore has landed (see WindowPlacer), and a later press replaces this one.
    tileWindow(name, win) {
        if (!tileable(win, this._placer)) {
            console.debug(win ? `[Window Control] ${name} -> ${win.get_id()}: not a normal window, or fullscreen; skipped`
                : `[Window Control] ${name}: no window focused`);
            return;
        }
        const workarea = workareaOf(win, this._placer.monitorOf(win));
        const position = tilePosition(name) ?? nextWidePosition(win.get_frame_rect(), workarea);
        const target = tileRect(position, workarea);
        this._placer.place(win, () => {
            this._placer.moveResizeFrame(win, target);
            console.debug(`[Window Control] shortcut or top-bar menu -> ${win.get_id()}: tile ${position}`);
        });
    }
}
