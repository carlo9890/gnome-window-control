// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
// Window helpers that need Meta, shared by the modules that run in GNOME Shell.

import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

// A monitor index can outlive its monitor in a request that waits.
export function monitorExists(monitor) {
    return monitor >= 0 && monitor < global.display.get_n_monitors();
}

// GNOME 49 dropped the Meta.MaximizeFlags argument of maximize()/unmaximize()
// and removed get_maximized(). Its presence marks the pre-49 API, so one
// extension serves GNOME 45-51.
export function maximizeFlags(win) {
    if (typeof win.get_maximized === 'function') {
        return win.get_maximized();                                  // GNOME <= 48
    }
    return win.get_maximize_flags();                                 // GNOME 49+
}

export function maximizeWindow(win) {
    if (typeof win.get_maximized === 'function') {
        win.maximize(Meta.MaximizeFlags.BOTH);                       // GNOME <= 48
    } else {
        win.maximize();                                              // GNOME 49+
    }
}

export function unmaximizeWindow(win) {
    if (typeof win.get_maximized === 'function') {
        win.unmaximize(Meta.MaximizeFlags.BOTH);                     // GNOME <= 48
    } else {
        win.unmaximize();                                            // GNOME 49+
    }
}

// Skip the animation of the next minimize or unminimize. The skip holds until
// the actor's next effect of any kind, so arm it only for a request that
// changes the window's visibility.
export function skipNextEffect(win) {
    Main.wm.skipNextEffect(win.get_compositor_private());
}

// Minimize, and return whether the window is minimized. Mutter
// does not let every window minimize (a skip-taskbar one, for example):
// minimize() does nothing there, so a skip armed for it would wait for an
// unrelated effect. Such a window counts only when it is minimized
// already -- a client can set skip-taskbar on a window it has iconified.
export function minimizeWindow(win, skipEffect) {
    if (!win.can_minimize())
        return win.minimized;
    if (skipEffect && !win.is_hidden())
        skipNextEffect(win);
    win.minimize();
    return true;
}

// Run `shown` when mutter has mapped and placed `win`, a window it has just
// created: until then its initial placement overrides a frame request. `shown`
// can run more than once. Returns the function that ends the watch.
//
// An X11 window is not hidden before mutter places it, and one that draws its
// own title bar emits no 'shown' at its first map. Its actor draws the first
// frame only after the placement. While the screen is locked or the overview
// is open, GNOME Shell hides the group of the window actors and no frame comes:
// the actor is then shown, also after the placement, but not mapped. Mutter can
// destroy the actor before 'unmanaged'.
export function watchFirstShow(win, shown) {
    const shownId = win.connect('shown', shown);
    if (win.get_client_type() !== Meta.WindowClientType.X11)
        return () => win.disconnect(shownId);
    let actor = win.get_compositor_private();
    const actorIds = [
        actor.connect('first-frame', shown),
        actor.connect('show', () => {
            if (!actor.mapped)
                shown();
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

// Whether mutter shows the window, or would once it is mapped: it is on the
// active workspace, and neither minimized, nor transient for a minimized
// window, nor hidden by "show the desktop". is_hidden() is the result of that,
// but mutter updates it later, so it is still true right after an unminimize
// or a workspace switch.
export function mayBeVisible(win) {
    return win.showing_on_its_workspace() &&
        win.located_on_workspace(global.workspace_manager.get_active_workspace());
}

// For a window whose map was not watched: is it in the one state a window
// mutter has not mapped yet can be in, hidden with nothing that hides it?
export function looksUnmapped(win) {
    return win.is_hidden() && mayBeVisible(win);
}

// The workarea a window's geometry resolves against: the workspace the window
// is on (a window on all workspaces has none, so the active one then) and the
// given monitor, the window's own by default.
export function workareaOf(win, monitor = win.get_monitor()) {
    const workspace = win.get_workspace() || global.workspace_manager.get_active_workspace();
    return workspace.get_work_area_for_monitor(monitor);
}
