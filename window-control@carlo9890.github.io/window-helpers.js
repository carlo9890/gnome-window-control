// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
// Helpers shared by the D-Bus service, the rules, the overlays and the
// shortcuts: the per-owner timeout and idle sources, the window helpers that
// need Meta, and the WindowPlacer. The Meta-free rules.json grammar is in
// rules-format.js.

import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

// The pending timeout and idle sources of one owner. Each class that starts
// a source starts it here and clears its own set in its own teardown, so no
// class ends a source that another class started.
export class SourceSet {
    constructor() {
        this._ids = new Set();
    }

    // A one-shot timeout. Its ID leaves the set when it fires.
    addTimeout(ms, callback) {
        return this._addOnce(done => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, done), callback);
    }

    // A one-shot idle callback. Its ID leaves the set when it runs.
    addIdle(callback) {
        return this._addOnce(done => GLib.idle_add(GLib.PRIORITY_DEFAULT, done), callback);
    }

    _addOnce(add, callback) {
        const id = add(() => {
            this._ids.delete(id);
            callback();
            return GLib.SOURCE_REMOVE;
        });
        this._ids.add(id);
        return id;
    }

    // Removes a pending source. An ID of 0, or of a source that already fired
    // or was removed, is ignored.
    remove(id) {
        if (this._ids.delete(id))
            GLib.source_remove(id);
    }

    clear() {
        for (const id of this._ids)
            GLib.source_remove(id);
        this._ids.clear();
    }
}

function nowMs() {
    return Math.round(GLib.get_monotonic_time() / 1000);
}

// A monitor index can outlive its monitor in a request that waits.
export function monitorExists(monitor) {
    return monitor >= 0 && monitor < global.display.get_n_monitors();
}

function sameRect(a, b) {
    return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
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

function maximizeWindow(win) {
    if (typeof win.get_maximized === 'function') {
        win.maximize(Meta.MaximizeFlags.BOTH);                       // GNOME <= 48
    } else {
        win.maximize();                                              // GNOME 49+
    }
}

function unmaximizeWindow(win) {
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

// How long to wait for an unmaximize to land before placing the frame anyway.
// A client whose restored size equals its maximized one never reports a
// size change, so the wait has to be bounded. docs/user-guide/dbus.md and the
// WaitForGeometry doc in dbus-interface.js quote this value.
const UNMAXIMIZE_SETTLE_MS = 1000;

// How long the WindowPlacer waits for a Wayland window to answer a new size.
// Mutter sends nothing to a window when it limits a request to the frame the
// window has, such as a window at its minimum size asked to shrink, so no
// answer comes. It is shorter than the 3 s wait of `wctl center` and
// `--settled`, so they see it end. A window that answers within it lands as
// asked; a later answer can undo what ran after it.
// docs/user-guide/dbus.md, the WaitForGeometry doc in dbus-interface.js and
// SETTLE_TIMEOUT_MS in cli/src/commands/geometry.rs quote this value.
export const ANSWER_WAIT_MS = 2000;

// How long the WindowPlacer waits for the next answer after one, when the
// window has more changes to answer. That answer can fail to come: one commit
// of the client can answer several changes, and an answer that leaves the
// frame as it is emits no signal. A client sends its answers as far apart as
// the changes were made, so that time comes on top of this.
export const NEXT_ANSWER_WAIT_MS = 300;

// The requests a window holds until its restore or its answer has landed: at
// most one that sets the whole frame, one that sets the position and one that
// sets the size. A frame replaces all three. A position or a size replaces
// only the held one that sets the same, so a Move and a Resize held together
// both run. A move to a monitor is held beside them and runs before them. It
// and a frame or a position for another monitor replace each other. A maximize
// and a fullscreen run after all of these; a newer frame replaces a maximize.
class HeldRequests {
    constructor() {
        this._held = {};                  // 'frame', 'position', 'size' -> { sets, request, monitor }
        this.moveToMonitor = null;        // the monitor a held move puts the window on
        // The monitor the newest request puts the window on, held here or sent
        // to the window and not answered; null when none names a monitor.
        this.monitor = null;
        this.workspace = null;            // a held change of workspace: { index, append }
        this.maximize = false;
        this.fullscreen = false;
        // The held requests are for a maximized window, so they restore it.
        this.restores = false;
        // The maximize flags when the newest request was held. Other flags later
        // are the user's work, and newer.
        this.flags = 0;
    }

    hold(sets, request, monitor) {
        this.maximize = false;
        if (sets === 'frame')
            this._held = {};
        this._held[sets] = { sets, request, monitor };
        if (monitor === null)
            return;
        if (monitor !== this.moveToMonitor)
            this.moveToMonitor = null;
        this._setMonitor(monitor);
    }

    // A held size stays: it keeps the position the frame has when it runs.
    holdMoveToMonitor(monitor) {
        if (monitor !== this.monitor) {
            delete this._held.frame;
            delete this._held.position;
        }
        this.moveToMonitor = monitor;
        this._setMonitor(monitor);
    }

    // A held workspace waits for the window on one monitor, so a newer request
    // for another one replaces it too.
    _setMonitor(monitor) {
        if (monitor !== this.monitor)
            this.workspace = null;
        this.monitor = monitor;
    }

    // The frame first, then the position, which mutter applies at once, then
    // the size, which keeps the position the frame has then.
    inRunOrder() {
        const { frame, position, size } = this._held;
        return [frame, position, size].filter(Boolean);
    }

    // Whether a position or a size is held behind a frame.
    get frameIsFollowed() {
        const { frame, position, size } = this._held;
        return Boolean(frame && (position || size));
    }
}

// The one owner of the frame requests of a shown window: the shortcuts, a
// rule's geometry and the D-Bus geometry methods all place through it, so a
// window holds its pending requests in one place, and the newest position and
// the newest size asked for win (see HeldRequests).
// MoveToMonitor and a rule's `monitor` go through moveToMonitor. A frame on
// another monitor goes there by itself (moveResizeFrame).
//
// A maximized window is restored first. On Wayland a restore and a new size
// both land only when the window's client answers, and mutter then applies the
// position of that request, so a request run before the answer is overwritten
// by it. A covered window is suspended and answers only once it is visible
// again, so the answer can come minutes later. A request made before the
// answer waits for it, up to ANSWER_WAIT_MS, and the held requests run after
// it: after the last answer when the window has several changes to answer. An
// answer after that can still undo a request.
export class WindowPlacer {
    constructor() {
        this._answers = new Map();        // Meta.Window -> { signalIds, idleId, timeoutId, changeTimes, held }
        this._unanswered = null;          // the window whose wait just ended without an answer
        // Meta.Window -> its maximized frame, from the start of the first wait
        // of a maximized window to the end of a wait that finds another frame.
        this._maximizedFrames = new WeakMap();
        this._lateWorkspaces = new Map(); // Meta.Window -> { index, append, enteredId, signalIds, idleId }
        this._sources = new SourceSet();
    }

    // Run `request()` now, or once the window has answered its restore or a
    // new size. `monitor` is the monitor the request puts the window on, null
    // for a size. `sets` is what the request sets: 'frame' for the position
    // and the size, else 'position' or 'size' (see HeldRequests). A request
    // for a monitor that is gone is dropped: its coordinates are on no monitor.
    place(win, request, monitor = this.monitorOf(win), sets = 'frame') {
        if (monitor !== null && !monitorExists(monitor))
            return;
        if (monitor !== null && monitor !== global.display.get_primary_monitor())
            this._dropLateWorkspace(win);
        const held = this._answers.get(win)?.held;
        // Mutter up to 48 restores a window on its way to another monitor to a
        // wrong frame, so the restore waits until the window is there.
        if (held && maximizeFlags(win) !== 0 && this.monitorOf(win) !== win.get_monitor()) {
            held.restores = true;
            this._restoreAfter(win, UNMAXIMIZE_SETTLE_MS);
        } else if (maximizeFlags(win) !== 0) {
            this._change(win, () => unmaximizeWindow(win), { waitMs: UNMAXIMIZE_SETTLE_MS });
        }
        const waiting = this._answers.get(win);
        if (waiting) {
            waiting.held.hold(sets, request, monitor);
            waiting.held.flags = maximizeFlags(win);
        } else {
            request();
        }
    }

    _runHeld(win, held) {
        const isNewest = maximizeFlags(win) === held.flags;
        if (held.moveToMonitor !== null)
            this.moveToMonitor(win, held.moveToMonitor);
        if (held.restores && isNewest)
            this.unmaximize(win);
        // place() holds a request only for a window it restores, so a maximize,
        // a tile or a fullscreen the window has now is newer than the rest. It
        // is no newer place for the window than the monitor above.
        if (!win.is_fullscreen() && maximizeFlags(win) === 0) {
            for (const { sets, request, monitor } of held.inRunOrder())
                this.place(win, request, monitor, sets);
        } else if (held.moveToMonitor === null && held.inRunOrder().some(({ monitor }) => monitor !== null)) {
            // The request that names the monitor does not run.
            held.monitor = null;
        }
        if (held.maximize && isNewest)
            this.maximize(win);
        if (held.fullscreen)
            this.fullscreen(win);
        if (!held.workspace)
            return;
        // The workspace waits for the last answer: a request above can be the
        // one that takes the window to its monitor, a restore can take it back
        // to its old monitor first, and a window that a workspace hides can
        // answer a new size with a wrong one.
        const next = this._answers.get(win);
        if (next) {
            next.held.workspace = held.workspace;
            return;
        }
        const { index, append } = held.workspace;
        const primary = global.display.get_primary_monitor();
        if (held.monitor === primary && win.get_monitor() !== primary)
            this._changeWorkspaceOnArrival(win, index, append);
        else
            this.changeWorkspace(win, index, append);
    }

    // The window can still answer a move to the primary monitor after the wait
    // for it, a covered one minutes later. Its next change of the frame is that
    // answer, or the user has moved it: either ends this wait, so the user finds
    // no window on another workspace long after the request.
    _changeWorkspaceOnArrival(win, index, append) {
        const late = { index, append, enteredId: 0, signalIds: [], idleId: 0 };
        late.enteredId = global.display.connect('window-entered-monitor', (display, monitor, entered) => {
            if (entered !== win || monitor !== display.get_primary_monitor())
                return;
            this._dropLateWorkspace(win);
            this.changeWorkspace(win, late.index, late.append);
        });
        // From an idle callback: one change of the frame emits these before or
        // after it enters the monitor.
        const changed = () => {
            late.idleId ||= this._sources.addIdle(() => this._dropLateWorkspace(win));
        };
        late.signalIds = [
            win.connect('size-changed', changed),
            win.connect('position-changed', changed),
            win.connect('unmanaged', () => this._dropLateWorkspace(win)),
        ];
        this._lateWorkspaces.set(win, late);
    }

    _dropLateWorkspace(win) {
        const late = this._lateWorkspaces.get(win);
        if (!late)
            return;
        this._sources.remove(late.idleId);
        global.display.disconnect(late.enteredId);
        for (const id of late.signalIds)
            win.disconnect(id);
        this._lateWorkspaces.delete(win);
    }

    // Put the window on all workspaces or take it off them. The newer request
    // to be on all replaces a change of workspace that waits.
    setSticky(win, sticky) {
        if (sticky) {
            this._dropLateWorkspace(win);
            const held = this._answers.get(win)?.held;
            if (held)
                held.workspace = null;
        }
        this._changeOwnWorkspace(win, () => sticky ? win.stick() : win.unstick());
    }

    // Mutter up to 48 sends a frame that is not answered yet once more with a
    // change of the workspace, so the window has one more answer to give.
    _changeOwnWorkspace(win, change) {
        const entry = this._answers.get(win);
        if (entry)
            entry.changesWorkspace = true;
        change();
        if (entry)
            entry.changesWorkspace = false;
    }

    // Move the window to monitor `index`, in the state it is in, now or once it
    // has answered: the answer sets the position of an older request, and would
    // undo the move. A maximized window stays maximized. Mutter aborts the shell
    // for a monitor that does not exist, and a monitor can go away while the
    // move waits.
    moveToMonitor(win, index) {
        if (!monitorExists(index))
            return;
        if (index !== global.display.get_primary_monitor())
            this._dropLateWorkspace(win);
        const waiting = this._answers.get(win);
        if (waiting)
            waiting.held.holdMoveToMonitor(index);
        else if (win.get_monitor() !== index)
            this._change(win, () => win.move_to_monitor(index), { monitor: index });
        // From mutter 49.1 on, move_to_monitor() puts a hidden window
        // (minimized, or on another workspace) at the origin of the monitor's
        // workarea, also when the window is on that monitor already.
        else if (!win.is_hidden())
            win.move_to_monitor(index);
    }

    // Move the window to workspace `index`, and return whether that waits.
    // Mutter ignores it for a window it holds on all workspaces, as it does on
    // a secondary monitor with workspaces-only-on-primary set (the GNOME
    // default). So the change waits for a window on its way to the primary
    // monitor.
    changeWorkspace(win, index, append) {
        const late = this._lateWorkspaces.get(win);
        if (late && win.is_on_all_workspaces()) {
            Object.assign(late, { index, append });
            return true;
        }
        this._dropLateWorkspace(win);
        const monitor = this.monitorOf(win);
        const waits = win.is_on_all_workspaces() && monitor !== win.get_monitor() &&
            monitor === global.display.get_primary_monitor();
        const held = this._answers.get(win)?.held;
        if (held)
            held.workspace = waits ? { index, append } : null;
        if (!waits)
            this._changeOwnWorkspace(win, () => win.change_workspace_by_index(index, append));
        return waits;
    }

    // Request a frame as the program, not as the user. For a user operation,
    // mutter applies a minimum size from the frame's old position, so a
    // window whose minimum is above the requested size keeps its old place
    // and never moves. As the program's request, the frame goes where it was
    // asked, grown to the minimum, and mutter keeps it on the screen (unless
    // the window is partly off the screen already: require_fully_onscreen is
    // then unset).
    //
    // Only a user operation or move_to_monitor() makes mutter record a new
    // preferred monitor, the one it puts the window back on after a monitor
    // change. So a frame on another monitor goes there with move_to_monitor()
    // first, which is a program request too.
    moveResizeFrame(win, rect) {
        const monitor = this.targetMonitor(win, rect);
        if (monitor !== win.get_monitor())
            win.move_to_monitor(monitor);
        this._change(win, () => win.move_resize_frame(false, rect.x, rect.y, rect.width, rect.height),
            { target: rect, monitor });
    }

    // As the user, so the window can go partly off the screen. The size stays,
    // so mutter moves the window at once.
    move(win, x, y) {
        win.move_frame(true, x, y);
    }

    resize(win, width, height) {
        const { x, y } = win.get_frame_rect();
        this._change(win, () => win.move_resize_frame(true, x, y, width, height),
            { target: { x, y, width, height } });
    }

    // A change of the maximize or fullscreen state is a new size too: the
    // window takes the frame only when its client answers, so a request made
    // before that waits. A maximize and a fullscreen go through here as well:
    // their answer then counts as theirs, not as the answer to a restore
    // made before it came.
    //
    // Mutter restores a window to the frame it had at the maximize or the
    // fullscreen, and that is the old one while a request for a new one is not
    // answered. So these two wait for the answer, and count as done until then
    // (isMaximized, isFullscreen). The two that end a state never wait.
    maximize(win) {
        if (this.isMaximized(win))
            return;
        if (this._waitsForFrame(win))
            this._answers.get(win).held.maximize = true;
        else
            this._change(win, () => maximizeWindow(win), { changesFrame: true });
    }

    unmaximize(win) {
        const held = this._answers.get(win)?.held;
        if (held)
            held.maximize = false;
        if (maximizeFlags(win) !== 0)
            this._change(win, () => unmaximizeWindow(win));
    }

    fullscreen(win) {
        if (this.isFullscreen(win))
            return;
        if (this._waitsForFrame(win))
            this._answers.get(win).held.fullscreen = true;
        else
            this._change(win, () => win.make_fullscreen());
    }

    // Whether the window has a new frame to answer or one held for it. When
    // only a maximize or a fullscreen waits for the answer, that wait is short:
    // a window that keeps its size, such as a terminal that is tiled already,
    // gives none, and the user sees the delay.
    _waitsForFrame(win) {
        const waiting = this._answers.get(win);
        const holdsFrame = waiting?.held.inRunOrder().length > 0;
        if (!waiting?.changesFrame && !holdsFrame)
            return false;
        waiting.held.flags = maximizeFlags(win);
        if (!holdsFrame && waiting.held.moveToMonitor === null)
            this._startAnswerTimer(win, waiting, NEXT_ANSWER_WAIT_MS, false);
        return true;
    }

    unfullscreen(win) {
        const held = this._answers.get(win)?.held;
        if (held)
            held.fullscreen = false;
        if (win.is_fullscreen())
            this._change(win, () => win.unmake_fullscreen());
    }

    // Run `change()`, and wait for the window's answer when the frame has not
    // changed yet. An X11 window takes the frame inside the call, as does a
    // Wayland window whose size stays. `target` is the frame the change asks
    // for and `monitor` the monitor it puts the window on, null for none.
    // `changesFrame`: the frame mutter would restore later changes with it.
    _change(win, change, {
        target = null, monitor = null, waitMs = ANSWER_WAIT_MS, changesFrame = target !== null || monitor !== null,
    } = {}) {
        const before = win.get_frame_rect();
        const wasMaximized = maximizeFlags(win) !== 0;
        change();
        // After a wait that ended without an answer, the window is not
        // expected to answer this one either: waiting again would only add
        // another ANSWER_WAIT_MS.
        if (win === this._unanswered || win.get_client_type() !== Meta.WindowClientType.WAYLAND ||
            !sameRect(win.get_frame_rect(), before) || (target && sameRect(target, before)))
            return;
        // A window answers its changes one by one, in the order they were
        // made. A change made before an older answer joins that wait: what
        // the window holds runs after the last answer, or when no answer comes
        // for `waitMs` after the newest change, or in time after an answer (see
        // NEXT_ANSWER_WAIT_MS).
        let entry = this._answers.get(win);
        if (!entry) {
            entry = this._startAnswerWait(win);
            // A window that has not answered its maximize has no maximized
            // frame yet, so the first change of a wait alone can tell.
            if (wasMaximized)
                this._maximizedFrames.set(win, before);
        }
        entry.changeTimes.push(nowMs());
        entry.changesFrame ||= changesFrame;
        entry.held.monitor = monitor ?? entry.held.monitor;
        // A window whose restored size is its maximized one does not answer the
        // restore, but it answers the next change.
        this._startAnswerTimer(win, entry, waitMs, waitMs === ANSWER_WAIT_MS);
    }

    // Send the restore that waits for the window to reach its monitor after
    // `ms` anyway, in the same wait: the window then has both to answer.
    _restoreAfter(win, ms) {
        const entry = this._answers.get(win);
        this._sources.remove(entry.timeoutId);
        entry.timeoutId = this._sources.addTimeout(ms, () => {
            entry.timeoutId = 0;
            if (maximizeFlags(win) !== entry.held.flags) {
                this._endAnswerWait(win, false);
                return;
            }
            entry.held.restores = false;
            this._change(win, () => unmaximizeWindow(win));
            entry.held.flags = 0;
        });
    }

    _startAnswerTimer(win, entry, ms, unanswered) {
        this._sources.remove(entry.timeoutId);
        entry.timeoutId = this._sources.addTimeout(ms, () => {
            entry.timeoutId = 0;
            this._endAnswerWait(win, unanswered);
        });
    }

    _startAnswerWait(win) {
        const entry = {
            signalIds: [], idleId: 0, timeoutId: 0, changeTimes: [], changesWorkspace: false, changesFrame: false,
            held: new HeldRequests(),
        };
        // 'size-changed' is emitted from inside mutter's own move-resize,
        // where a new request would be overwritten, so an answer counts from
        // an idle callback. An answer that changes the position and the size
        // emits both signals, and counts once.
        const answered = () => {
            if (entry.idleId)
                return;
            entry.idleId = this._sources.addIdle(() => {
                entry.idleId = 0;
                const answeredTime = entry.changeTimes.shift();
                const newestTime = entry.changeTimes.at(-1);
                if (newestTime === undefined)
                    this._endAnswerWait(win, false);
                else
                    this._startAnswerTimer(win, entry, newestTime - answeredTime + NEXT_ANSWER_WAIT_MS, false);
            });
        };
        // A window that closes first drops the wait, so it gets no request.
        // Mutter sends the window its last frame again with a change of the
        // focus, so the window has one more answer to give, and that answer
        // would undo a move made before it. The same holds for a change of the
        // workspace. Mutter makes one with the answer that takes the window to
        // another monitor, and it counts only when a later frame is not answered.
        entry.signalIds = [
            win.connect('size-changed', answered),
            win.connect('position-changed', answered),
            win.connect('notify::appears-focused', () => {
                entry.changeTimes.push(nowMs());
            }),
            win.connect('workspace-changed', () => {
                if (entry.changesWorkspace || entry.changeTimes.length > 1)
                    entry.changeTimes.push(nowMs());
            }),
            win.connect('unmanaged', () => this._dropAnswer(win)),
        ];
        this._answers.set(win, entry);
        return entry;
    }

    _endAnswerWait(win, unanswered) {
        const { held } = this._answers.get(win);
        this._dropAnswer(win);
        if (!this.isUnrestored(win))
            this._maximizedFrames.delete(win);
        // A position or a size held behind a frame still waits for the answer
        // to that frame, which would undo it.
        this._unanswered = unanswered && !held.frameIsFollowed ? win : null;
        try {
            this._runHeld(win, held);
        } finally {
            this._unanswered = null;
        }
    }

    _dropAnswer(win) {
        const entry = this._answers.get(win);
        if (!entry)
            return;
        this._sources.remove(entry.idleId);
        this._sources.remove(entry.timeoutId);
        for (const id of entry.signalIds)
            win.disconnect(id);
        this._answers.delete(win);
    }

    // Whether the window has not answered yet: a restore, or a new size it has
    // not taken. Its frame changes again when the answer comes.
    awaitsAnswer(win) {
        return this._answers.has(win);
    }

    // The maximize flags of the window once its held requests have run.
    maximizeFlagsOf(win) {
        const held = this._answers.get(win)?.held;
        if (held?.maximize)
            return Meta.MaximizeFlags.BOTH;
        return held?.restores ? 0 : maximizeFlags(win);
    }

    isMaximized(win) {
        return this.maximizeFlagsOf(win) === Meta.MaximizeFlags.BOTH;
    }

    isFullscreen(win) {
        return win.is_fullscreen() || Boolean(this._answers.get(win)?.held.fullscreen);
    }

    // The monitor the window is on once it has answered and its held requests
    // have run.
    monitorOf(win) {
        const monitor = this._answers.get(win)?.held.monitor ?? null;
        return monitor !== null && monitorExists(monitor) ? monitor : win.get_monitor();
    }

    // The monitor a frame at `rect` puts the window on: the one the rectangle
    // overlaps most. For a rectangle on no monitor, mutter names the primary
    // one, so the window's own monitor counts then.
    targetMonitor(win, { x, y, width, height }) {
        const monitor = global.display.get_monitor_index_for_rect(
            new Mtk.Rectangle({ x, y, width, height }));
        const m = global.display.get_monitor_geometry(monitor);
        const overlaps = x < m.x + m.width && m.x < x + width && y < m.y + m.height && m.y < y + height;
        return overlaps ? monitor : this.monitorOf(win);
    }

    // Whether the window still has its maximized frame after the longest wait
    // for its restore.
    isUnrestored(win) {
        const maximizedFrame = this._maximizedFrames.get(win);
        return maximizedFrame !== undefined && sameRect(win.get_frame_rect(), maximizedFrame);
    }

    // Hold `request` for an unrestored window until its answer comes, at most
    // ANSWER_WAIT_MS more. Newer requests join it or replace it, as in place().
    placeOnceAnswered(win, request, monitor) {
        this._change(win, () => {});
        this.place(win, request, monitor);
    }

    // Drop every pending request, without running it.
    destroy() {
        for (const win of [...this._answers.keys()])
            this._dropAnswer(win);
        for (const win of [...this._lateWorkspaces.keys()])
            this._dropLateWorkspace(win);
        this._sources.clear();
    }
}
