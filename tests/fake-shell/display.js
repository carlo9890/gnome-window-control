// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//
// The fake mutter: the display, its monitors, its workspace and its windows.

import Meta from 'gi://Meta';

export class Emitter {
    constructor() {
        this._handlers = new Map();
        this._nextId = 1;
    }

    connect(name, callback) {
        const id = this._nextId++;
        this._handlers.set(id, [name, callback]);
        return id;
    }

    disconnect(id) {
        if (!this._handlers.delete(id))
            throw new Error(`bad handler id ${id}`);
    }

    emit(name, ...args) {
        for (const [handlerName, callback] of [...this._handlers.values()]) {
            if (handlerName === name)
                callback(this, ...args);
        }
    }

    handlerCount() {
        return this._handlers.size;
    }
}

export const workspace = {
    get_work_area_for_monitor: () => ({ x: 0, y: 0, width: 1920, height: 1080 }),
    index: () => 0,
    desktopShown: false,
};

export class FakeWindow extends Emitter {
    constructor({ id, wmClass, type = Meta.WindowType.NORMAL, maximizeFlags = 0 }) {
        super();
        Object.assign(this, {
            id, wmClass, type, maximizeFlags, hidden: true, minimized: false, moves: [],
            above: false, fullscreen: false, transientFor: null, minimizable: true, onActiveWorkspace: true,
            monitor: 0, frame: { x: 10, y: 10, width: 400, height: 300 }, answersLate: false, constrain: null,
            clientType: Meta.WindowClientType.WAYLAND, actor: this,
        });
    }

    get_id() { return this.id; }
    get_wm_class() { return this.wmClass; }
    get_wm_class_instance() { return ''; }
    get_sandboxed_app_id() { return ''; }
    get_gtk_application_id() { return ''; }
    has_focus() { return false; }
    is_above() { return this.above; }
    can_minimize() { return this.minimizable; }

    make_above() {
        this.above = true;
        this.emit('notify::above');
    }

    unmake_above() {
        this.above = false;
        this.emit('notify::above');
    }

    make_fullscreen() {
        this.fullscreen = true;
        this.emit('notify::fullscreen');
    }

    unmake_fullscreen() {
        this.fullscreen = false;
        this.emit('notify::fullscreen');
    }

    get_compositor_private() { return this.actor; }
    is_on_all_workspaces() { return false; }
    is_skip_taskbar() { return false; }
    get_title() { return this.title ?? ''; }
    get_pid() { return 1; }
    get_window_type() { return this.type; }
    is_hidden() { return this.hidden; }
    located_on_workspace() { return this.onActiveWorkspace; }

    // As mutter: also false for a transient window of a minimized one, and
    // while the desktop is shown.
    showing_on_its_workspace() {
        for (let win = this; win; win = win.transientFor) {
            if (win.minimized)
                return false;
        }
        return !workspace.desktopShown;
    }
    get_client_type() { return this.clientType; }
    is_fullscreen() { return this.fullscreen; }
    maximize() { this.maximizeFlags = Meta.MaximizeFlags.BOTH; }
    unmaximize() { this.maximizeFlags = 0; }
    get_monitor() { return this.monitor; }
    get_workspace() { return workspace; }
    get_transient_for() { return this.transientFor; }

    is_ancestor_of_transient(other) {
        for (let parent = other.transientFor; parent; parent = parent.transientFor) {
            if (parent === this)
                return true;
        }
        return false;
    }
    get_frame_rect() { return { ...this.frame }; }

    // A window takes a requested frame at once, as on X11. One with
    // answersLate keeps its frame until answer(), as a Wayland client
    // that has not yet answered the resize.
    move_resize_frame(userOp, x, y, width, height) {
        this.moves.push([x, y, width, height]);
        this.userOps = [...this.userOps ?? [], userOp];
        if (!this.answersLate)
            this.frame = this.constrain?.({ x, y, width, height }) ?? { x, y, width, height };
    }

    answer() {
        const [x, y, width, height] = this.moves.at(-1);
        this.frame = { x, y, width, height };
        this.emit('size-changed');
    }

    move_frame(userOp, x, y) {
        this.moves.push([x, y]);
        this.userOps = [...this.userOps ?? [], userOp];
        this.frame = { ...this.frame, x, y };
    }
    change_workspace_by_index(index) { this.workspaceMoves = [...this.workspaceMoves ?? [], index]; }
    move_to_monitor(index) {
        this.monitorMoves = [...this.monitorMoves ?? [], index];
        this.frame.x += monitors[index].x - monitors[this.monitor].x;
        this.monitor = index;
    }

    map() {
        this.hidden = false;
        this.emit('shown');
    }

    minimize() {
        this.hidden = true;
        this.minimized = true;
    }
}

// The maximize getter of the shell this typelib belongs to, so window-helpers.js
// takes the branch that shell takes: get_maximized() up to GNOME 48,
// get_maximize_flags() from 49.
const MAXIMIZE_GETTER = typeof Meta.Window.prototype.get_maximized === 'function'
    ? 'get_maximized' : 'get_maximize_flags';
FakeWindow.prototype[MAXIMIZE_GETTER] = function () {
    return this.maximizeFlags;
};

export const windows = [];
// Logical monitor rectangles; a check that adds one removes it again.
export const monitors = [{ x: 0, y: 0, width: 1920, height: 1080, scale: 1 }];
export const display = new Emitter();
Object.assign(display, {
    get_n_monitors: () => monitors.length,
    get_monitor_geometry: index => monitors[index],
    get_monitor_scale: index => monitors[index].scale,
    get_primary_monitor: () => 0,
    // The monitor the rectangle overlaps most, as mutter picks it, and
    // the primary (0 here) for a rectangle on no monitor.
    get_monitor_index_for_rect(rect) {
        const overlap = m => Math.max(0, Math.min(rect.x + rect.width, m.x + m.width) - Math.max(rect.x, m.x)) *
            Math.max(0, Math.min(rect.y + rect.height, m.y + m.height) - Math.max(rect.y, m.y));
        let best = 0;
        monitors.forEach((m, index) => {
            if (overlap(m) > overlap(monitors[best]))
                best = index;
        });
        return best;
    },
    currentMonitor: 0,
    get_current_monitor() { return this.currentMonitor; },
    list_all_windows: () => [...windows],
    focus_window: null,
    // The windows of the active workspace, most recently used first.
    tabList: [],
    get_tab_list(type, workspaceArg) {
        return workspaceArg === workspace ? [...this.tabList] : [];
    },
    get_current_time_roundtrip: () => 1234,
});

export function focus(win) {
    display.focus_window = win;
    display.emit('notify::focus-window');
}

export function createWindow(options) {
    const win = new FakeWindow(options);
    windows.push(win);
    display.emit('window-created', win);
    return win;
}

globalThis.global = {
    display,
    get_window_actors: () => windows.map(win => ({ get_meta_window: () => win })),
    workspace_manager: { get_active_workspace: () => workspace, get_n_workspaces: () => 1 },
};

// Take Meta.is_wayland_compositor away, as mutter 50 has it, until
// restore(): a stub set after this is removed with it.
export function hideIsWayland() {
    const real = Object.getOwnPropertyDescriptor(Meta, 'is_wayland_compositor');
    Meta.is_wayland_compositor = undefined;
    return {
        restore() {
            delete Meta.is_wayland_compositor;
            if (real)
                Object.defineProperty(Meta, 'is_wayland_compositor', real);
        },
    };
}
