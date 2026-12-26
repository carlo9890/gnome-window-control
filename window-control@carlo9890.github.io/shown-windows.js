// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
// ShownWindows: which windows mutter has mapped and placed at least once. Until
// then its initial placement overrides a frame request, and a minimize keeps
// the window from ever showing.

import Meta from 'gi://Meta';
import { mayBeVisible } from './window-helpers.js';

// Run `mapped` when mutter has mapped and placed `win`, a window it has just
// created: until then its initial placement overrides a frame request. `mapped`
// can run more than once. Returns the function that ends the watch.
//
// An X11 window is not hidden before mutter places it, and one that draws its
// own title bar emits no 'shown' at its first map. Its actor draws the first
// frame only after the placement. While the screen is locked or the overview
// is open, GNOME Shell hides the group of the window actors and no frame comes:
// the actor is then shown, also after the placement, but not mapped. Mutter can
// destroy the actor before 'unmanaged'.
function watchFirstMap(win, mapped) {
    const shownId = win.connect('shown', mapped);
    if (win.get_client_type() !== Meta.WindowClientType.X11)
        return () => win.disconnect(shownId);
    let actor = win.get_compositor_private();
    const actorIds = [
        actor.connect('first-frame', mapped),
        actor.connect('show', () => {
            if (!actor.mapped)
                mapped();
        }),
        actor.connect('destroy', () => {
            actor = null;
        }),
    ];
    return () => {
        win.disconnect(shownId);
        for (const id of actorIds)
            actor?.disconnect(id);
    };
}

// For a window whose map was not watched: is it in the one state a window
// mutter has not mapped yet can be in, hidden with nothing that hides it?
function looksUnmapped(win) {
    return win.is_hidden() && mayBeVisible(win);
}

// Whether mutter has hidden an X11 window that opened minimized or on another
// workspace. Such a window can draw no frame, so its first show does not come.
// Mutter places one on another workspace once it has the surface of the window.
// A minimized one can stay without a surface, so it counts at once.
function isPlacedHidden(win) {
    return win.get_client_type() === Meta.WindowClientType.X11 && win.is_hidden() &&
        (win.minimized || Boolean(win.get_compositor_private()?.get_texture()));
}

export class ShownWindows {
    constructor() {
        // Mutter exposes no "has been mapped" getter, so record it: that never
        // becomes untrue.
        this._shown = new WeakSet();
        // Meta.Window -> { callbacks, end }, for each window created since
        // enable() that mutter has not mapped yet.
        this._unmapped = new Map();
        this._windowCreatedId = 0;
        // Set by the D-Bus service; called once with each window created since
        // enable() when isShown() becomes true for it.
        this.onShown = () => {};
    }

    enable() {
        this._windowCreatedId = global.display.connect('window-created', (display, win) => this._watch(win));
    }

    disable() {
        global.display.disconnect(this._windowCreatedId);
        this._windowCreatedId = 0;
        for (const win of [...this._unmapped.keys()])
            this._unwatch(win);
    }

    // Exact for a window created since enable(). One that existed before is
    // judged by its current state, until it is seen unhidden once: is_hidden()
    // also flips with minimize and workspace changes. A window that mutter has
    // placed and hidden counts too: its first map can be far away.
    isShown(win) {
        const watched = this._unmapped.has(win);
        if (!watched && !win.is_hidden())
            this._shown.add(win);
        return this._shown.has(win) || (!watched && !looksUnmapped(win));
    }

    // Run `callback` when mutter maps `win`, a window it has just created. Not
    // for a window that is placed and hidden: mutter can place a minimized one
    // again at its first map. Returns the function that drops the callback.
    onFirstMap(win, callback) {
        const { callbacks } = this._unmapped.get(win);
        callbacks.add(callback);
        return () => callbacks.delete(callback);
    }

    _watch(win) {
        const callbacks = new Set();
        const endMapWatch = watchFirstMap(win, () => {
            this._unwatch(win);
            this._markShown(win);
            for (const callback of [...callbacks])
                callback();
        });
        // Emitted each time mutter has placed, shown and hidden windows.
        const visibilityId = global.display.connect('window-visibility-updated', () => {
            if (isPlacedHidden(win))
                this._markShown(win);
        });
        const unmanagedId = win.connect('unmanaged', () => this._unwatch(win));
        this._unmapped.set(win, {
            callbacks,
            end: () => {
                endMapWatch();
                global.display.disconnect(visibilityId);
                win.disconnect(unmanagedId);
            },
        });
    }

    _unwatch(win) {
        this._unmapped.get(win).end();
        this._unmapped.delete(win);
    }

    _markShown(win) {
        if (this._shown.has(win))
            return;
        this._shown.add(win);
        this.onShown(win);
    }
}
