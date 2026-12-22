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

export function isFullyMaximized(win) {
    return maximizeFlags(win) === Meta.MaximizeFlags.BOTH;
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

// For a window whose map was not watched: is it in the one state a window
// mutter has not mapped yet can be in? That is hidden while unminimized and on
// the active workspace. Mutter also hides a transient window while a window it
// is transient for is minimized, so such a window counts as mapped.
export function looksUnmapped(win) {
    if (!win.is_hidden() || win.minimized)
        return false;
    for (let parent = win.get_transient_for(); parent; parent = parent.get_transient_for()) {
        if (parent.minimized)
            return false;
    }
    return win.located_on_workspace(global.workspace_manager.get_active_workspace());
}

// The workarea a window's geometry resolves against: the workspace the window
// is on (a window on all workspaces has none, so the active one then) and the
// given monitor, the window's own by default.
export function workareaOf(win, monitor = win.get_monitor()) {
    const workspace = win.get_workspace() || global.workspace_manager.get_active_workspace();
    return workspace.get_work_area_for_monitor(monitor);
}

// The monitor a frame at `rect` puts the window on: the one the rectangle
// overlaps most. For a rectangle on no monitor, mutter names the primary one,
// so the window's own monitor counts then.
export function targetMonitor(win, { x, y, width, height }) {
    const monitor = global.display.get_monitor_index_for_rect(
        new Mtk.Rectangle({ x, y, width, height }));
    const m = global.display.get_monitor_geometry(monitor);
    const overlaps = x < m.x + m.width && m.x < x + width && y < m.y + m.height && m.y < y + height;
    return overlaps ? monitor : win.get_monitor();
}

// Move the window to monitor `index`, in the state it is in: a maximized
// window stays maximized. The move is the newest request, so a pending
// placement that puts the window on another monitor is dropped, of every kind;
// one for monitor `index` still runs. So does a pending size, which puts the
// window on no monitor.
export function moveToMonitor(win, placer, index) {
    const pending = placer.pendingMonitor(win);
    if (pending !== null && pending !== index)
        placer.dropHeldPositions(win);
    placer.moveToMonitor(win, index);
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

// Unmaximize, then call `settled(true)` after the next 'size-changed' or
// UNMAXIMIZE_SETTLE_MS, or `settled(false)` if the window is unmanaged first.
// destroy() gives the wait up; after it, or after `settled`, nothing is left.
//
// A frame requested while the unmaximize is still in flight is overwritten by
// the restored size, which is why the callers wait at all. 'size-changed' is
// emitted from inside mutter's own move-resize, so the frame is requested from
// an idle callback rather than from the handler: a request made re-entrantly
// is overwritten when the outer call continues.
class UnmaximizeWait {
    constructor(win, settled) {
        this._win = win;
        this._settled = settled;
        this._idleId = 0;
        this._sources = new SourceSet();
        this._signalIds = [
            win.connect('size-changed', () => this._settleFromIdle()),
            win.connect('unmanaged', () => this._finish(false)),
        ];
        this._sources.addTimeout(UNMAXIMIZE_SETTLE_MS, () => this._settleFromIdle());
        unmaximizeWindow(win);
    }

    destroy() {
        this._sources.clear();
        this._idleId = 0;
        for (const id of this._signalIds)
            this._win.disconnect(id);
        this._signalIds = [];
    }

    _finish(landed) {
        const settled = this._settled;
        this.destroy();
        settled(landed);
    }

    _settleFromIdle() {
        if (this._idleId)
            return;
        this._idleId = this._sources.addIdle(() => {
            this._idleId = 0;
            this._finish(true);
        });
    }
}

// Whether the held requests are still the newest requests of the window,
// which had the maximize flags `heldFlags` when the last of them was held. A
// maximize, a tile or a fullscreen since then is newer. The flags it was held
// with are not: place() restores the window from them first. No caller holds
// a request for a fullscreen window.
function heldRequestIsNewest(win, heldFlags) {
    const flags = maximizeFlags(win);
    return !win.is_fullscreen() && (flags === 0 || flags === heldFlags);
}

// The requests a window holds until its restore or its answer has landed: at
// most one that sets the whole frame, one that sets the position and one that
// sets the size. A frame replaces all three. A position or a size replaces
// only the held one that sets the same, so a Move and a Resize held together
// both run. A move to a monitor is held beside them and runs before them.
class HeldRequests {
    constructor() {
        this._held = {};                  // 'frame', 'position', 'size' -> { sets, request, monitor }
        this.moveToMonitor = null;        // the monitor a held move puts the window on
    }

    hold(sets, request, monitor) {
        if (sets === 'frame')
            this._held = {};
        this._held[sets] = { sets, request, monitor };
    }

    // The frame first, then the position, which mutter applies at once, then
    // the size, which keeps the position the frame has then.
    inRunOrder() {
        const { frame, position, size } = this._held;
        return [frame, position, size].filter(Boolean);
    }

    // A held size stays: it keeps the position the frame has when it runs.
    dropPositions() {
        delete this._held.frame;
        delete this._held.position;
    }

    // Whether a position or a size is held behind a frame.
    get frameIsFollowed() {
        const { frame, position, size } = this._held;
        return Boolean(frame && (position || size));
    }

    // The monitor the held requests put the window on, or null when none of
    // them sets a position or a monitor.
    get monitor() {
        const { frame, position } = this._held;
        return (position ?? frame)?.monitor ?? this.moveToMonitor;
    }
}

// The one owner of the frame requests of a shown window: the shortcuts, a
// rule's geometry and the D-Bus geometry methods all place through it, so a
// window holds its pending requests in one place, and the newest position and
// the newest size asked for win (see HeldRequests).
// MoveToMonitor and a rule's `monitor` go through moveToMonitor. A frame on
// another monitor goes there by itself (WindowPlacer.moveResizeFrame).
//
// A maximized window is restored first, and its request runs once the
// restore has landed (see UnmaximizeWait). A request made while that restore
// is still pending is held with it: run at once, it would be overwritten by
// the restored size, and the older request would then land after it.
//
// The same holds for a new size on Wayland: the window takes it only when its
// client answers, and mutter then applies the position of that request. A
// covered window is suspended and answers only once it is visible again, so
// the answer can come minutes later. A request made before the answer waits
// for it, up to ANSWER_WAIT_MS, and the held requests run after it: after the
// last answer when the window has several changes to answer. An answer after
// that can still undo a request.
export class WindowPlacer {
    constructor() {
        this._pending = new Map();        // Meta.Window -> { wait, held }
        this._answers = new Map();        // Meta.Window -> { signalIds, idleId, timeoutId, changeTimes, held, heldFlags }
        this._unanswered = null;          // the window whose wait just ended without an answer
        this._sources = new SourceSet();
    }

    // Run `request()` now, or once the window's restore or its answer to a
    // new size has landed. `monitor` is the monitor the request puts the
    // window on, null for a size. `sets` is what the request sets: 'frame'
    // for the position and the size, else 'position' or 'size' (see
    // HeldRequests).
    place(win, request, monitor = this.monitorOf(win), sets = 'frame') {
        // Held with a pending restore first, also when the window owes an
        // answer: the requests of the restore move to the answer wait when
        // the restore lands, and would replace a newer one held there.
        const pending = this._pending.get(win);
        if (pending && maximizeFlags(win) === 0) {
            pending.held.hold(sets, request, monitor);
            return;
        }
        // Maximized again while its restore was pending: that restore is
        // spent, so restore again.
        if (pending) {
            pending.wait.destroy();
            this._pending.delete(win);
        }
        const answer = this._answers.get(win);
        if (answer) {
            answer.held.hold(sets, request, monitor);
            answer.heldFlags = maximizeFlags(win);
            return;
        }
        if (maximizeFlags(win) === 0) {
            request();
            return;
        }
        const entry = { wait: null, held: new HeldRequests() };
        entry.held.hold(sets, request, monitor);
        entry.wait = new UnmaximizeWait(win, landed => {
            this._pending.delete(win);
            // A flag set since the restore cleared them is newer than the
            // held requests: place() holds one only while they are clear.
            if (landed)
                this._runHeld(win, entry.held, 0);
        });
        this._pending.set(win, entry);
    }

    // Unlike a frame, a held move to a monitor also runs on a window that is
    // maximized or fullscreen by now.
    _runHeld(win, held, heldFlags) {
        if (held.moveToMonitor !== null)
            this.moveToMonitor(win, held.moveToMonitor);
        if (!heldRequestIsNewest(win, heldFlags))
            return;
        for (const { sets, request, monitor } of held.inRunOrder())
            this.place(win, request, monitor, sets);
    }

    // Move the window to monitor `index` now, or once it has answered: the
    // answer sets the position of an older request, and would undo the move.
    moveToMonitor(win, index) {
        const waiting = this._pending.get(win) ?? this._answers.get(win);
        if (waiting)
            waiting.held.moveToMonitor = index;
        else if (win.get_monitor() !== index)
            this._change(win, () => win.move_to_monitor(index), null);
        // From mutter 49.1 on, move_to_monitor() puts a hidden window
        // (minimized, or on another workspace) at the origin of the monitor's
        // workarea, also when the window is on that monitor already.
        else if (!win.is_hidden())
            win.move_to_monitor(index);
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
        const monitor = targetMonitor(win, rect);
        if (monitor !== win.get_monitor())
            win.move_to_monitor(monitor);
        this._change(win, () => win.move_resize_frame(false, rect.x, rect.y, rect.width, rect.height), rect);
    }

    // As the user, so the window can go partly off the screen. The size stays,
    // so mutter moves the window at once.
    move(win, x, y) {
        win.move_frame(true, x, y);
    }

    resize(win, width, height) {
        const { x, y } = win.get_frame_rect();
        this._change(win, () => win.move_resize_frame(true, x, y, width, height), { x, y, width, height });
    }

    // A change of the maximize or fullscreen state is a new size too: the
    // window takes the frame only when its client answers, so a request made
    // before that waits. A maximize and a fullscreen go through here as well:
    // their answer then counts as theirs, not as the answer to a restore
    // made before it came.
    maximize(win) {
        if (!isFullyMaximized(win))
            this._change(win, () => maximizeWindow(win), null);
    }

    unmaximize(win) {
        if (maximizeFlags(win) !== 0)
            this._change(win, () => unmaximizeWindow(win), null);
    }

    fullscreen(win) {
        if (!win.is_fullscreen())
            this._change(win, () => win.make_fullscreen(), null);
    }

    unfullscreen(win) {
        if (win.is_fullscreen())
            this._change(win, () => win.unmake_fullscreen(), null);
    }

    // Run `change()`, and wait for the window's answer when the frame has not
    // changed yet. An X11 window takes the frame inside the call, as does a
    // Wayland window whose size stays.
    _change(win, change, target) {
        const before = win.get_frame_rect();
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
        // for ANSWER_WAIT_MS after the newest change, or in time after an
        // answer (see NEXT_ANSWER_WAIT_MS).
        const entry = this._answers.get(win) ?? this._startAnswerWait(win);
        entry.changeTimes.push(nowMs());
        this._startAnswerTimer(win, entry, ANSWER_WAIT_MS, true);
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
            signalIds: [], idleId: 0, timeoutId: 0, changeTimes: [], held: new HeldRequests(), heldFlags: 0,
        };
        // 'size-changed' is emitted from inside mutter's own move-resize,
        // where a new request would be overwritten (see UnmaximizeWait), so
        // an answer counts from an idle callback. An answer that changes the
        // position and the size emits both signals, and counts once.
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
        // would undo a move made before it.
        entry.signalIds = [
            win.connect('size-changed', answered),
            win.connect('position-changed', answered),
            win.connect('notify::appears-focused', () => {
                entry.changeTimes.push(nowMs());
            }),
            win.connect('unmanaged', () => this._dropAnswer(win)),
        ];
        this._answers.set(win, entry);
        return entry;
    }

    _endAnswerWait(win, unanswered) {
        const { held, heldFlags } = this._answers.get(win);
        this._dropAnswer(win);
        // A position or a size held behind a frame still waits for the answer
        // to that frame, which would undo it.
        this._unanswered = unanswered && !held.frameIsFollowed ? win : null;
        try {
            this._runHeld(win, held, heldFlags);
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
        return this._pending.has(win) || this._answers.has(win);
    }

    // The monitor the window is on once its held requests have run.
    monitorOf(win) {
        return this.pendingMonitor(win) ?? win.get_monitor();
    }

    // The monitor the window's held requests put it on, or null for none.
    pendingMonitor(win) {
        return this._pending.get(win)?.held.monitor ?? this._answers.get(win)?.held.monitor ?? null;
    }

    // Drop the window's held frame and position, without running them. Its
    // wait stays, so a newer request still waits for the restore or the
    // answer.
    dropHeldPositions(win) {
        this._pending.get(win)?.held.dropPositions();
        this._answers.get(win)?.held.dropPositions();
    }

    // Drop every pending request, without running it.
    destroy() {
        for (const { wait } of this._pending.values())
            wait.destroy();
        this._pending.clear();
        for (const win of [...this._answers.keys()])
            this._dropAnswer(win);
        this._sources.clear();
    }
}
