#!/usr/bin/env -S gjs -m
// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//
// Drive the real extension.js, dbus-service.js, rules.js, overlay.js,
// keybindings.js and indicator.js against fake windows, without a GNOME Shell
// and without D-Bus. Run from
// anywhere, with the mutter typelib directory on GI_TYPELIB_PATH (the newest
// one installed):
//
//     dir=$(find /usr/lib* -name 'Meta-*.typelib' -printf '%h\n' | sort -V | tail -1) &&
//         GI_TYPELIB_PATH=${dir:?no Meta-*.typelib installed} gjs -m tests/check-extension-headless.js
//
// The extension files are copied into a temporary directory, where the
// shell-only imports (ui/main.js, extensions/extension.js, gi://Shell, gi://St,
// gi://Clutter, ui/panelMenu.js, ui/popupMenu.js, misc/config.js) are
// pointed at stubs written next to them. Every other line is the shipped code.
// It runs on the clock of the checks: see "the clock" below.
//
// Stub a Meta function only in a case that runs an older mutter's path, as the
// below-50 min_width section does. For the current path, take the API away for
// the case, as hideIsWayland() does: a stub hides a call that throws on the real
// shell.
//
// Exits 0 when every check passes, 1 when any fails.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';

import { ROOT, check, report } from './check-helper.js';

// Every console line, with its GLib level, so a check can assert the level a
// line is logged at. A line above debug level still reaches stderr.
const consoleLines = [];
GLib.log_set_writer_func((level, fields) => {
    const message = new TextDecoder().decode(fields.MESSAGE);
    consoleLines.push({ level, message });
    if (level !== GLib.LogLevelFlags.LEVEL_DEBUG)
        printerr(message);
    return GLib.LogWriterOutput.HANDLED;
});

// The console.log() lines (journald priority 5, visible by default) logged
// since `from`, an index into consoleLines.
function noticesSince(from) {
    return consoleLines.slice(from)
        .filter(line => line.level === GLib.LogLevelFlags.LEVEL_MESSAGE)
        .map(line => line.message);
}

// GLib's critical for a source removed twice, or never added, since `from`.
function unknownSourceRemovals(from) {
    return consoleLines.slice(from)
        .filter(line => /^Source ID \d+ was not found when attempting to remove it/.test(line.message))
        .length;
}

const EXTENSION_DIR = `${ROOT}/window-control@carlo9890.github.io`;
const DBUS_ERROR_DISABLED = 'org.gnome.Shell.Extensions.WindowControl.Disabled';
// A Gio.Settings whose schema has every key the extension asks for.
const SETTINGS = {
    values: { 'show-indicator': false, 'place-new-windows': true, 'pending-rule': '' },
    keys: null,                        // null: every key; else the keys the schema has
    handlers: new Map(),
    nextId: 1,
    settings_schema: { has_key: name => SETTINGS.keys === null || SETTINGS.keys.includes(name) },
    get_boolean(name) {
        return this.get(name);
    },
    get_string(name) {
        return this.get(name);
    },
    // A shortcut key the test has not set is unbound.
    get_strv(name) {
        return this.get(name) ?? [];
    },
    set_boolean(name, value) {
        this.set(name, value);
    },
    set_string(name, value) {
        this.set(name, value);
    },
    get(name) {
        if (!this.settings_schema.has_key(name))
            throw new Error(`GSettings key ${name} not found`);
        return this.values[name];
    },
    set(name, value) {
        this.values[name] = value;
        for (const [signal, callback] of [...this.handlers.values()]) {
            if (signal === `changed::${name}`)
                callback(this, name);
        }
    },
    connect(signal, callback) {
        this.handlers.set(this.nextId, [signal, callback]);
        return this.nextId++;
    },
    disconnect(id) {
        if (!this.handlers.delete(id))
            throw new Error(`bad settings handler id ${id}`);
    },
};

// Nothing here may reach a real session bus or the user's rules.json. The
// scratch dir is removed however the checks end; a throw still exits 1.
const SCRATCH = GLib.dir_make_tmp('wctl-check-XXXXXX');
try {
    GLib.setenv('DBUS_SESSION_BUS_ADDRESS', 'unix:path=/nonexistent', true);
    // export() reads Gio.DBus.session, which connects: to the real session bus
    // when this process already knows its address, and with no bus (CI) it
    // throws. The fake export takes the null instead.
    Gio.DBus = Object.create(Gio.DBus, { session: { value: null } });
    GLib.setenv('XDG_CONFIG_HOME', `${SCRATCH}/config`, true);
    if (GLib.get_user_config_dir() !== `${SCRATCH}/config`)
        throw new Error(`the config dir is ${GLib.get_user_config_dir()}, not the scratch one`);

    function sourceAlive(id) {
        return id !== 0 && GLib.MainContext.default().find_source_by_id(id) !== null;
    }

    // -- the clock ---------------------------------------------------------------
    //
    // The checks and the extension run on a clock of their own, so that a slow
    // machine changes no result. It stands still until a check sleeps. sleep()
    // then finishes all real work first: the file events, the file reads and the
    // idle callbacks. Only after that it moves to the next timeout that is due,
    // and it does both again until its own time is over. So a check waits with
    // sleep(), never for a promise that a timeout of the extension resolves.

    const realTimeoutAdd = GLib.timeout_add;
    const NEVER_MS = 2 ** 31 - 1;
    const STUCK_MS = 60000;            // real time: the work never ends
    const timeouts = new Map();        // source ID -> { due, ms, callback }
    let clockMs = 1000000;
    let sleeping = false;

    GLib.get_monotonic_time = () => clockMs * 1000;
    // The source is a real one, so that its ID, a removal and a removal of an
    // unknown ID behave as in GNOME Shell. Only the clock fires it.
    GLib.timeout_add = (priority, ms, callback) => {
        const id = realTimeoutAdd(priority, NEVER_MS, () => GLib.SOURCE_CONTINUE);
        timeouts.set(id, { due: clockMs + ms, ms, callback });
        return id;
    };

    function fireNextTimeout() {
        for (const id of timeouts.keys()) {
            if (!sourceAlive(id))
                timeouts.delete(id);
        }
        // The first of those due at the same time is the oldest one.
        const [id, timeout] = [...timeouts].reduce((a, b) => (b[1].due < a[1].due ? b : a));
        clockMs = timeout.due;
        let again = false;
        try {
            again = timeout.callback();
        } catch (e) {
            logError(e);
        }
        if (again) {
            timeout.due = clockMs + timeout.ms;
            return;
        }
        timeouts.delete(id);
        if (sourceAlive(id))
            GLib.source_remove(id);
    }

    // The file reads the extension started, counted below its own promises.
    let pendingReads = 0;
    let readEnded = () => {};
    for (const [prototype, method] of [
        [Gio.File.prototype, 'load_contents_async'],
        [Gio.File.prototype, 'query_info_async'],
        [Gio.File.prototype, 'enumerate_children_async'],
        [Gio.FileEnumerator.prototype, 'next_files_async'],
        [Gio.FileEnumerator.prototype, 'close_async'],
    ]) {
        const start = prototype[method];
        prototype[method] = function (...args) {
            const callback = args.pop();
            start.call(this, ...args, (source, result) => {
                pendingReads -= 1;
                readEnded();
                callback(source, result);
            });
            pendingReads += 1;
        };
    }

    // Resolves when `start(resolve)` calls back, and throws when it never does.
    async function realWork(name, start) {
        let guard = 0;
        try {
            await new Promise((resolve, reject) => {
                guard = realTimeoutAdd(GLib.PRIORITY_DEFAULT, STUCK_MS, () => {
                    guard = 0;
                    reject(new Error(`${name} did not end in ${STUCK_MS} ms`));
                    return GLib.SOURCE_REMOVE;
                });
                start(resolve);
            });
        } finally {
            if (guard)
                GLib.source_remove(guard);
        }
    }

    // Runs when no other source of the main loop is ready.
    function mainLoopIdle() {
        return realWork('the main loop', resolve => GLib.idle_add(GLib.PRIORITY_LOW * 2, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        }));
    }

    async function realWorkDone() {
        for (;;) {
            await mainLoopIdle();
            if (pendingReads === 0)
                return;
            await realWork('a file read', resolve => (readEnded = resolve));
        }
    }

    // GLib reads the events of every directory monitor from one queue. So once
    // the event of a folder made now has come, each earlier one has come too.
    const EVENTS_DIR = `${SCRATCH}/events`;
    GLib.mkdir_with_parents(EVENTS_DIR, 0o755);
    const eventsMonitor = Gio.File.new_for_path(EVENTS_DIR).monitor_directory(Gio.FileMonitorFlags.NONE, null);
    let eventsMarker = 0;

    async function fileEventsDone() {
        const marker = `${eventsMarker++}`;
        let handlerId = 0;
        try {
            await realWork('a file event', resolve => {
                handlerId = eventsMonitor.connect('changed', (_monitor, file) => {
                    if (file.get_basename() === marker)
                        resolve();
                });
                GLib.mkdir(`${EVENTS_DIR}/${marker}`, 0o755);
            });
        } finally {
            eventsMonitor.disconnect(handlerId);
        }
    }

    async function sleep(ms) {
        let over = false;
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            over = true;
            return GLib.SOURCE_REMOVE;
        });
        if (sleeping)
            throw new Error('two sleeps at the same time');
        sleeping = true;
        try {
            await fileEventsDone();
            while (!over) {
                await realWorkDone();
                fireNextTimeout();
            }
            await realWorkDone();
        } finally {
            sleeping = false;
        }
    }

    function write(path, text) {
        GLib.file_set_contents(path, text);
    }

    function read(path) {
        return new TextDecoder().decode(GLib.file_get_contents(path)[1]);
    }

    // -- the extension, with stubs for the shell-only imports -------------------

    const EXT = `${SCRATCH}/ext`;
    GLib.mkdir_with_parents(EXT, 0o755);
    for (const name of ['dbus-interface.js', 'dbus-service.js', 'extension.js', 'indicator.js', 'keybindings.js',
        'overlay.js', 'rules-files.js', 'rules-format.js', 'rules.js', 'shortcut-list.js', 'window-helpers.js']) {
        const text = read(`${EXTENSION_DIR}/${name}`)
            .replace("'resource:///org/gnome/shell/ui/main.js'", "'./stub-main.js'")
            .replace("'resource:///org/gnome/shell/extensions/extension.js'", "'./stub-extension.js'")
            .replace("'resource:///org/gnome/shell/ui/panelMenu.js'", "'./stub-panel-menu.js'")
            .replace("'resource:///org/gnome/shell/ui/popupMenu.js'", "'./stub-popup-menu.js'")
            .replace("'gi://St'", "'./stub-st.js'")
            .replace("'gi://Clutter'", "'./stub-clutter.js'")
            .replace("'gi://Shell'", "'./stub-shell.js'")
            .replace("'resource:///org/gnome/shell/misc/config.js'", "'./stub-config.js'");
        write(`${EXT}/${name}`, text);
    }
    GLib.mkdir_with_parents(`${EXT}/icons`, 0o755);
    write(`${EXT}/icons/window-control-symbolic.svg`, read(`${EXTENSION_DIR}/icons/window-control-symbolic.svg`));
    write(`${EXT}/stub-main.js`, `const handlers = new Map();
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
            throw new Error(\`bad overview handler id \${id}\`);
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
            throw new Error(\`\${role} is already in the status area\`);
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
            throw new Error(\`bad sessionMode handler id \${id}\`);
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
`);
    write(`${EXT}/stub-extension.js`, `import Gio from 'gi://Gio';
export class Extension {
    constructor() {
        this.dir = Gio.File.new_for_path('${EXT}');
    }
}
`);
    write(`${EXT}/stub-st.js`, `class Widget {
    constructor(props) {
        this.visible = true;
        this.children = [];
        Object.assign(this, props);
    }

    add_child(child) {
        this.children.push(child);
    }
}
// Records what a repaint draws: each rectangle with the alpha it is filled with.
class DrawingArea extends Widget {
    constructor(props) {
        super(props);
        this.handlers = [];
        this.drawn = null;
    }
    connect(signal, callback) {
        this.handlers.push([signal, callback]);
        return this.handlers.length;
    }
    disconnect(id) {
        if (!this.handlers[id - 1])
            throw new Error(\`bad drawing area handler id \${id}\`);
        this.handlers[id - 1] = null;
    }
    repaint() {
        this.drawn = [];
        let alpha = null;
        const cr = {
            setSourceRGBA: (r, g, b, a) => (alpha = a),
            rectangle: (x, y, width, height) => this.drawn.push({ x, y, width, height, alpha }),
            fill: () => {},
            $dispose: () => (this.disposed = true),
        };
        this.get_context = () => cr;
        this.get_surface_size = () => [16, 10];
        this.get_theme_node = () => ({ get_foreground_color: () => ({ red: 255, green: 255, blue: 255 }) });
        for (const handler of this.handlers) {
            if (handler?.[0] === 'repaint')
                handler[1](this);
        }
    }
}
export default { Widget, DrawingArea, Icon: class extends Widget {}, Label: class extends Widget {} };
`);
    write(`${EXT}/stub-clutter.js`, `export default {
    BinLayout: class {},
    BoxLayout: class {
        constructor(props) {
            Object.assign(this, props);
        }
    },
    ActorAlign: { START: 1, END: 3 },
    Orientation: { VERTICAL: 1 },
};
`);
    write(`${EXT}/stub-panel-menu.js`, `import { panel } from './stub-main.js';
import { Menu } from './stub-popup-menu.js';
export class Button {
    constructor(alignment, name) {
        this.name = name;
        this.children = [];
        this.menu = new Menu();
    }
    add_child(child) {
        this.children.push(child);
    }
    destroy() {
        delete panel.statusArea[this.role];
    }
}
`);
    write(`${EXT}/stub-popup-menu.js`, `class Signals {
    constructor() {
        this.handlers = [];
    }
    connect(signal, callback) {
        this.handlers.push([signal, callback]);
        return this.handlers.length;
    }
    disconnect(id) {
        if (!this.handlers[id - 1])
            throw new Error(\`bad menu handler id \${id}\`);
        this.handlers[id - 1] = null;
    }
    emit(signal, ...args) {
        for (const handler of this.handlers) {
            if (handler?.[0] === signal)
                handler[1](this, ...args);
        }
    }
}
export class Menu extends Signals {
    constructor() {
        super();
        this.items = [];
    }
    addMenuItem(item) {
        this.items.push(item);
    }
    open() {
        this.emit('open-state-changed', true);
    }
}
export class PopupBaseMenuItem extends Signals {
    constructor() {
        super();
        this.visible = true;
        this.sensitive = true;
        this.children = [];
    }
    add_child(child) {
        this.children.push(child);
    }
    insert_child_at_index(child, index) {
        this.children.splice(index, 0, child);
    }
    setSensitive(sensitive) {
        this.sensitive = sensitive;
    }
    activate() {
        this.emit('activate');
    }
}
export class PopupMenuItem extends PopupBaseMenuItem {
    constructor(text) {
        super();
        this.label = { text };
    }
}
export class PopupSwitchMenuItem extends PopupMenuItem {
    constructor(text, active) {
        super(text);
        this.state = active;
    }
    setToggleState(state) {
        this.state = state;
    }
    toggle() {
        this.state = !this.state;
        this.emit('toggled', this.state);
    }
}
export class PopupSubMenuMenuItem extends PopupMenuItem {
    constructor(text) {
        super(text);
        this.menu = new Menu();
    }
}
export class PopupSeparatorMenuItem {
    constructor() {
        this.visible = true;
    }
}
`);
    write(`${EXT}/stub-config.js`, "export const PACKAGE_VERSION = '50.0';\n");
    write(`${EXT}/stub-shell.js`, 'export default { ActionMode: { NORMAL: 1 } };\n');
    // The same modules as a GNOME 49 shell loads them, for the layout-mode
    // branch below mutter 50.
    const EXT49 = `${SCRATCH}/ext49`;
    GLib.mkdir_with_parents(EXT49, 0o755);
    for (const name of ['overlay.js', 'rules-files.js', 'rules-format.js', 'rules.js', 'window-helpers.js',
        'stub-main.js', 'stub-shell.js'])
        write(`${EXT49}/${name}`, read(`${EXT}/${name}`));
    write(`${EXT49}/stub-config.js`, "export const PACKAGE_VERSION = '49.2';\n");

    // -- fakes -----------------------------------------------------------------

    class Emitter {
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

    const workspace = {
        get_work_area_for_monitor: () => ({ x: 0, y: 0, width: 1920, height: 1080 }),
        index: () => 0,
    };

    let desktopShown = false;

    class FakeWindow extends Emitter {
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
            return !desktopShown;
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

    const windows = [];
    // Logical monitor rectangles; a check that adds one removes it again.
    const monitors = [{ x: 0, y: 0, width: 1920, height: 1080, scale: 1 }];
    const display = new Emitter();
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

    function focus(win) {
        display.focus_window = win;
        display.emit('notify::focus-window');
    }

    function createWindow(options) {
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

    // The session bus as the extension sees it: name watches, and a way to make a
    // caller leave. As in GDBus, a watch on a name that has already left reports it
    // gone from the main loop.
    const bus = {
        watches: new Map(),
        gone: new Set(),
        nextId: 1,
        watch_name(name, flags, appeared, vanished) {
            const id = this.nextId++;
            this.watches.set(id, { name, vanished });
            if (this.gone.has(name)) {
                GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                    this.watches.get(id)?.vanished(this, name);
                    return GLib.SOURCE_REMOVE;
                });
            }
            return id;
        },
        unwatch_name(id) {
            if (!this.watches.delete(id))
                throw new Error(`bad watch id ${id}`);
        },
        leave(name) {
            this.gone.add(name);
            for (const [id, watch] of [...this.watches]) {
                if (watch.name === name && this.watches.has(id))
                    watch.vanished(this, name);
            }
        },
    };
    let nextCaller = 1;

    // The reply a fake invocation got: {value} or {error, message}, null while none.
    // Each call comes from its own caller, named in call.sender.
    function invocation() {
        const call = { reply: null, replies: 0, sender: `:1.${nextCaller++}` };
        call.get_sender = () => call.sender;
        call.get_connection = () => bus;
        call.return_value = variant => {
            // GDBus takes null for an empty reply, which the geometry methods send.
            call.reply = { value: variant === null ? null : variant.deepUnpack() };
            call.replies += 1;
        };
        call.return_dbus_error = (error, message) => {
            call.reply = { error, message };
            call.replies += 1;
        };
        return call;
    }

    function showReply(call) {
        return JSON.stringify(call.reply);
    }

    const { WindowControlService } = await import(`file://${EXT}/dbus-service.js`);
    const { default: WindowControlExtension } = await import(`file://${EXT}/extension.js`);
    const { WindowRules } = await import(`file://${EXT}/rules.js`);
    const { WindowRules: WindowRules49 } = await import(`file://${EXT49}/rules.js`);
    const { WindowKeybindings } = await import(`file://${EXT}/keybindings.js`);
    const {
        ANSWER_WAIT_MS, NEXT_ANSWER_WAIT_MS, SourceSet, WindowPlacer,
    } = await import(`file://${EXT}/window-helpers.js`);
    const { WindowPlacer: WindowPlacer49 } = await import(`file://${EXT49}/window-helpers.js`);
    const Main = await import(`file://${EXT}/stub-main.js`);

    // Take Meta.is_wayland_compositor away, as mutter 50 has it, until
    // restore(): a stub set after this is removed with it.
    function hideIsWayland() {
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

    // An exported service, on a fake export: nothing here may reach a bus.
    function startService(placer = new WindowPlacer(), rules = { isOverlay: () => false }) {
        const service = new WindowControlService({ version: 0, 'version-name': '0' }, placer, rules);
        service._dbusImpl = { export() {}, unexport() {} };
        service.export();
        return service;
    }

    // -- GetVersion: the release, not the upload number --------------------------
    //
    // extensions.gnome.org replaces `version` in the metadata it serves with
    // its own upload number, so GetVersion reports `version-name`.

    {
        const service = new WindowControlService({ version: 9, 'version-name': '24' }, new WindowPlacer());
        check('GetVersion reports version-name, not the upload number', service.GetVersion() === '24',
            service.GetVersion());
    }

    // -- WaitForWindow: a window created during an earlier wait ------------------
    //
    // B is created while `wait A` is pending and maps only after that wait ended.
    // Its one-shot 'shown' watch records the map, so a later `wait B` finds it once
    // it is minimized, as it finds C, which predates every wait.

    {
        const service = startService();
        const c = createWindow({ id: 3, wmClass: 'C' });
        c.map();
        c.minimize();
        const waitA = invocation();
        service.WaitForWindowAsync(['class', 'A', 5000], waitA);
        const b = createWindow({ id: 2, wmClass: 'B' });
        createWindow({ id: 1, wmClass: 'A' }).map();
        check('wait A replies with A', showReply(waitA) === '{"value":[1]}', showReply(waitA));
        check('wait A leaves only the first-show watch on B', b.handlerCount() === 2,
            `${b.handlerCount()} handler(s)`);
        b.map();
        check('the first-show watch is gone once B is shown', b.handlerCount() === 0,
            `${b.handlerCount()} handler(s)`);
        b.minimize();
        const waitC = invocation();
        const waitB = invocation();
        service.WaitForWindowAsync(['class', 'C', 300], waitC);
        service.WaitForWindowAsync(['class', 'B', 300], waitB);
        await sleep(400);
        check('wait C finds the window that predates every wait', showReply(waitC) === '{"value":[3]}',
            showReply(waitC));
        check('wait B finds the window created during wait A', showReply(waitB) === '{"value":[2]}',
            showReply(waitB));
        service.unexport();
        windows.length = 0;
    }

    // -- WaitForWindow: a window created minimized during an earlier wait ---------
    //
    // M is created minimized while `wait A` is pending and is not mapped when that
    // wait ends. A later `wait M` must not take it for a placed window: it replies
    // only once M is shown.

    {
        const service = startService();
        const waitA = invocation();
        service.WaitForWindowAsync(['class', 'A', 5000], waitA);
        const m = createWindow({ id: 9, wmClass: 'M' });
        m.minimized = true;
        createWindow({ id: 1, wmClass: 'A' }).map();
        const waitM = invocation();
        service.WaitForWindowAsync(['class', 'M', 5000], waitM);
        check('wait M does not reply for a window mutter has not placed', waitM.reply === null,
            showReply(waitM));
        m.minimized = false;
        m.map();
        check('wait M replies once M is shown', showReply(waitM) === '{"value":[9]}', showReply(waitM));
        service.unexport();
        windows.length = 0;
    }

    // -- WaitForWindow: a dialog shown, hidden, then retyped to NORMAL -----------
    //
    // Its 'shown' came while it was not NORMAL, so _evaluateWindow() never saw it
    // unhidden; the 'shown' handler must have recorded it.

    {
        const service = startService();
        const wait = invocation();
        service.WaitForWindowAsync(['class', 'D', 300], wait);
        const dialog = createWindow({ id: 6, wmClass: 'D', type: Meta.WindowType.MODAL_DIALOG });
        dialog.map();
        dialog.minimize();
        dialog.type = Meta.WindowType.NORMAL;
        dialog.emit('notify::window-type');
        check('wait D finds a dialog shown before it was retyped to NORMAL',
            showReply(wait) === '{"value":[6]}', showReply(wait));
        service.unexport();
        windows.length = 0;
    }

    // -- WaitForWindow: a dialog that exists before the wait, retyped later ------
    //
    // E is created as a dialog while no wait runs. The wait must still watch it,
    // so a retype to NORMAL and its map during the wait reply with it.

    {
        const service = startService();
        const dialog = createWindow({ id: 7, wmClass: 'E', type: Meta.WindowType.MODAL_DIALOG });
        const wait = invocation();
        service.WaitForWindowAsync(['class', 'E', 300], wait);
        dialog.type = Meta.WindowType.NORMAL;
        dialog.emit('notify::window-type');
        dialog.map();
        check('wait E finds a dialog that predates the wait once it is NORMAL and shown',
            showReply(wait) === '{"value":[7]}', showReply(wait));
        await sleep(400);
        service.unexport();
        windows.length = 0;
    }

    // -- ListDetailed: has_been_shown -------------------------------------------
    //
    // N is created while no wait runs, and created minimized, so it is hidden and
    // not on screen without having been mapped. The service records it from
    // creation, so the listing and a later wait both know it is unshown. O
    // predates the service and is hidden and unminimized: the fallback reading.
    // T predates it too and is hidden only because P, its parent, is minimized.

    {
        const old = createWindow({ id: 12, wmClass: 'O' });
        const parent = createWindow({ id: 14, wmClass: 'P' });
        parent.minimized = true;
        const transient = createWindow({ id: 15, wmClass: 'T' });
        transient.transientFor = parent;
        const service = startService();
        const shown = () => Object.fromEntries(JSON.parse(service.ListDetailed())
            .map(doc => [doc.id, doc.has_been_shown]));
        const created = createWindow({ id: 11, wmClass: 'N' });
        created.minimized = true;
        check('a window created minimized has not been shown', shown()[11] === false,
            JSON.stringify(shown()));
        check('a window that predates the service and looks unmapped has not been shown',
            shown()[12] === false, JSON.stringify(shown()));
        check('a window hidden because its parent is minimized has been shown',
            shown()[15] === true, JSON.stringify(shown()));
        desktopShown = true;
        check('a window hidden because the desktop is shown has been shown',
            shown()[12] === true, JSON.stringify(shown()));
        desktopShown = false;
        check('a window created while no wait runs keeps only a first-show watch',
            created.handlerCount() === 2, `${created.handlerCount()} handler(s)`);
        const wait = invocation();
        service.WaitForWindowAsync(['class', 'N', 5000], wait);
        check('a wait does not reply for a window created minimized and never mapped',
            wait.reply === null, showReply(wait));
        created.minimized = false;
        created.map();
        check('the wait replies once the window is shown', showReply(wait) === '{"value":[11]}',
            showReply(wait));
        created.minimize();
        check('a shown window stays shown once minimized', shown()[11] === true,
            JSON.stringify(shown()));
        check('a shown window keeps no handler', created.handlerCount() === 0,
            `${created.handlerCount()} handler(s)`);
        const unshown = createWindow({ id: 13, wmClass: 'U' });
        service.unexport();
        check('unexport() drops the record of new windows and its first-show watches',
            display.handlerCount() === 0 && unshown.handlerCount() === 0 && old.handlerCount() === 0,
            `display ${display.handlerCount()}, unshown ${unshown.handlerCount()}, ` +
            `old ${old.handlerCount()}`);
        windows.length = 0;
    }

    // -- ListDetailed: client_type ----------------------------------------------
    //
    // A script tells an XWayland window from a native Wayland one by this key.

    {
        createWindow({ id: 16, wmClass: 'W' });
        const xwayland = createWindow({ id: 17, wmClass: 'X' });
        xwayland.get_client_type = () => Meta.WindowClientType.X11;
        const service = startService();
        const types = Object.fromEntries(JSON.parse(service.ListDetailed())
            .map(doc => [doc.id, doc.client_type]));
        check('ListDetailed reports a Wayland client as wayland', types[16] === 'wayland',
            JSON.stringify(types));
        check('ListDetailed reports an XWayland client as x11', types[17] === 'x11',
            JSON.stringify(types));
        createWindow({ id: 18, wmClass: 'D', type: Meta.WindowType.DIALOG });
        const listed = JSON.stringify(JSON.parse(service.ListDetailed())
            .map(doc => [doc.id, doc.window_type, doc.window_type_name]));
        check('ListDetailed lists normal windows only, with their type',
            listed === '[[16,0,"normal"],[17,0,"normal"]]', listed);
        service.unexport();
        windows.length = 0;
    }

    // -- WaitForWindow and has_been_shown: an X11 window ---------------------------
    //
    // An X11 window is not hidden when it is created. Mutter places it later,
    // and its actor then draws the first frame; with its own title bar it emits
    // no 'shown'. One that opens minimized or on another workspace is hidden
    // instead and draws nothing. Mutter places it once it has its surface, which
    // a minimized one can lack.

    {
        const service = startService();
        const x11Window = (id, wmClass) => {
            const win = new FakeWindow({ id, wmClass });
            Object.assign(win, { clientType: Meta.WindowClientType.X11, hidden: false, actor: new Emitter() });
            win.actor.get_texture = () => win.surface;
            windows.push(win);
            display.emit('window-created', win);
            return win;
        };
        const shown = win => JSON.parse(service.ListDetailed()).find(doc => doc.id === win.id).has_been_shown;
        const wait = invocation();
        service.WaitForWindowAsync(['class', 'xwait', 5000], wait);
        const waited = x11Window(90, 'xwait');
        waited.emit('position-changed');
        check('a wait does not reply for an X11 window before its first frame', wait.reply === null, showReply(wait));
        check('an X11 window has not been shown before its first frame', shown(waited) === false);
        waited.actor.emit('first-frame');
        check('a wait replies for an X11 window at its first frame', showReply(wait) === '{"value":[90]}',
            showReply(wait));
        check('a shown X11 window keeps no handler', waited.handlerCount() === 0 && waited.actor.handlerCount() === 0,
            `${waited.handlerCount()} on the window, ${waited.actor.handlerCount()} on the actor`);

        // GNOME Shell hides the group of the window actors while the screen is
        // locked or the overview is open, and no window then draws a frame.
        const waitUndrawn = invocation();
        service.WaitForWindowAsync(['class', 'xlock', 5000], waitUndrawn);
        const undrawn = x11Window(95, 'xlock');
        undrawn.actor.mapped = true;
        undrawn.actor.emit('show');
        check('a wait does not reply for an X11 window that is about to draw its first frame',
            waitUndrawn.reply === null, showReply(waitUndrawn));
        undrawn.actor.mapped = false;
        undrawn.actor.emit('show');
        check('a wait replies for an X11 window that mutter has placed and GNOME Shell does not draw',
            showReply(waitUndrawn) === '{"value":[95]}' && undrawn.actor.handlerCount() === 0, showReply(waitUndrawn));

        const minimized = x11Window(91, 'xmin');
        minimized.actor.emit('first-frame');
        minimized.minimize();
        const waitMinimized = invocation();
        service.WaitForWindowAsync(['class', 'xmin', 5000], waitMinimized);
        check('a wait finds an X11 window that was minimized before any call saw it',
            showReply(waitMinimized) === '{"value":[91]}', showReply(waitMinimized));

        const waitElsewhere = invocation();
        service.WaitForWindowAsync(['class', 'xelse', 5000], waitElsewhere);
        const elsewhere = x11Window(92, 'xelse');
        elsewhere.onActiveWorkspace = false;
        display.emit('window-visibility-updated');
        check('a wait does not reply for an X11 window on another workspace before mutter hides it',
            waitElsewhere.reply === null, showReply(waitElsewhere));
        elsewhere.hidden = true;
        display.emit('window-visibility-updated');
        check('a wait does not reply for a hidden X11 window without a surface',
            waitElsewhere.reply === null, showReply(waitElsewhere));
        elsewhere.surface = {};
        display.emit('window-visibility-updated');
        check('a wait replies for an X11 window that mutter placed on another workspace',
            showReply(waitElsewhere) === '{"value":[92]}', showReply(waitElsewhere));

        const waitIconic = invocation();
        service.WaitForWindowAsync(['class', 'xicon', 5000], waitIconic);
        const iconic = x11Window(93, 'xicon');
        iconic.minimize();
        display.emit('window-visibility-updated');
        check('a wait replies for an X11 window that opens minimized', showReply(waitIconic) === '{"value":[93]}',
            showReply(waitIconic));

        const pending = x11Window(94, 'xpending');
        service.unexport();
        check('unexport() leaves no handler on an X11 window',
            pending.handlerCount() === 0 && pending.actor.handlerCount() === 0 && display.handlerCount() === 0,
            `${pending.handlerCount()} on the window, ${pending.actor.handlerCount()} on the actor, ` +
            `${display.handlerCount()} on the display`);
        windows.length = 0;
    }

    // -- Activate and Focus: the Activities overview ----------------------------
    //
    // Meta.Window.activate() and focus() leave the overview open over the
    // window, so every activate method and Focus hide it first.

    {
        const win = createWindow({ id: 18, wmClass: 'A' });
        win.title = 'A title';
        const service = startService();
        const calls = [
            ['Activate', () => service.Activate(18)],
            ['ActivateNoAnimation', () => service.ActivateNoAnimation(18)],
            ['ActivateByTitle', () => service.ActivateByTitle('A title')],
            ['ActivateByTitleSubstring', () => service.ActivateByTitleSubstring('title')],
            ['ActivateByWmClass', () => service.ActivateByWmClass('A')],
            ['ActivateByPid', () => service.ActivateByPid(1)],
        ];
        for (const [method, call] of calls) {
            let overviewAtActivate = null;
            win.activate = () => { overviewAtActivate = Main.overview.visible; };
            Main.overview.visible = true;
            const ok = call();
            check(`${method} hides the overview before it activates the window`,
                ok === true && overviewAtActivate === false && !Main.overview.visible,
                `ok ${ok}, overview at activate ${overviewAtActivate}, after ${Main.overview.visible}`);
        }
        let overviewAtFocus = null;
        win.focus = () => { overviewAtFocus = Main.overview.visible; };
        Main.overview.visible = true;
        const focused = service.Focus(18);
        check('Focus hides the overview before it focuses the window',
            focused === true && overviewAtFocus === false && !Main.overview.visible,
            `ok ${focused}, overview at focus ${overviewAtFocus}, after ${Main.overview.visible}`);

        // Mutter focuses no window that it does not show.
        let focusCalls = 0;
        win.focus = () => focusCalls++;
        win.transientFor = createWindow({ id: 19, wmClass: 'P' });
        win.transientFor.minimized = true;
        check('Focus reports false for a window whose parent is minimized', service.Focus(18) === false);
        win.transientFor = null;
        desktopShown = true;
        check('Focus reports false while the desktop is shown', service.Focus(18) === false);
        desktopShown = false;
        check('Focus focuses no window that it refuses', focusCalls === 0, `${focusCalls} call(s)`);
        service.unexport();
        windows.length = 0;
    }

    // -- WaitForWindow / WaitForGeometry: the caller leaves the bus ---------------
    //
    // A killed caller's wait is dropped at once, with no reply and nothing left
    // behind, while another caller's wait stays pending.

    {
        const service = startService();
        const win = createWindow({ id: 7, wmClass: 'X' });
        win.map();
        const goneWindow = invocation();
        const goneGeometry = invocation();
        const stays = invocation();
        service.WaitForWindowAsync(['class', 'never', 60000], goneWindow);
        service.WaitForGeometryAsync([7, 60000, 60000], goneGeometry);
        service.WaitForWindowAsync(['class', 'never', 60000], stays);
        const goneSources = [
            service._waiters[0].timeoutId,
            service._geometryWatchers[0].quietId,
            service._geometryWatchers[0].timeoutId,
        ];
        check('each pending wait watches its caller', bus.watches.size === 3,
            `${bus.watches.size} watch(es)`);
        bus.leave(goneWindow.sender);
        bus.leave(goneGeometry.sender);
        check('a wait whose caller left gets no reply',
            goneWindow.replies === 0 && goneGeometry.replies === 0,
            `${showReply(goneWindow)} ${showReply(goneGeometry)}`);
        check('a wait whose caller left keeps no timer', !goneSources.some(sourceAlive),
            `${goneSources.filter(sourceAlive)}`);
        check('another caller\'s wait stays pending', service._waiters.length === 1 && stays.reply === null &&
            service._geometryWatchers.length === 0 && bus.watches.size === 1,
            `waiters ${service._waiters.length}, watchers ${service._geometryWatchers.length}, ` +
            `watches ${bus.watches.size}`);
        bus.leave(stays.sender);
        // What stays on the display is the service's own record of new windows.
        check('the last caller leaving drops every handler',
            display.handlerCount() === 1 && win.handlerCount() === 0 && bus.watches.size === 0,
            `display ${display.handlerCount()}, window ${win.handlerCount()}, ` +
            `watches ${bus.watches.size}`);

        // A fire-and-forget caller has left before its call is handled.
        const leftFirstWindow = invocation();
        const leftFirstGeometry = invocation();
        bus.leave(leftFirstWindow.sender);
        bus.leave(leftFirstGeometry.sender);
        service.WaitForWindowAsync(['class', 'never', 60000], leftFirstWindow);
        service.WaitForGeometryAsync([7, 60000, 60000], leftFirstGeometry);
        await sleep(50);
        check('a wait whose caller left before it was handled is dropped',
            service._waiters.length === 0 && service._geometryWatchers.length === 0 &&
            leftFirstWindow.replies === 0 && leftFirstGeometry.replies === 0 &&
            display.handlerCount() === 1 && win.handlerCount() === 0 && bus.watches.size === 0,
            `waiters ${service._waiters.length}, watchers ${service._geometryWatchers.length}, ` +
            `display ${display.handlerCount()}, window ${win.handlerCount()}, watches ${bus.watches.size}`);

        // -- disable() while a WaitForWindow and a WaitForGeometry are pending ----

        // `unshown` is created during the wait and never mapped, so a normal end
        // of the wait would leave it a first-show watch. The teardown must not
        // even connect one.
        const pendingWindow = invocation();
        const pendingGeometry = invocation();
        service.WaitForWindowAsync(['class', 'never', 60000], pendingWindow);
        service.WaitForGeometryAsync([7, 60000, 60000], pendingGeometry);
        const unshown = createWindow({ id: 10, wmClass: 'U' });
        const sources = [
            ...service._waiters.map(waiter => waiter.timeoutId),
            ...service._geometryWatchers.flatMap(watcher => [watcher.quietId, watcher.timeoutId]),
        ];
        check('the pending waits armed their timers', sources.length === 3 && sources.every(sourceAlive),
            `${sources}`);
        const unshownConnects = unshown._nextId;
        const linesBeforeUnexport = consoleLines.length;
        service.unexport();
        check('unexport() removes no source twice', unknownSourceRemovals(linesBeforeUnexport) === 0,
            `${unknownSourceRemovals(linesBeforeUnexport)} removal(s)`);
        check('unexport() connects no first-show watch', unshown._nextId === unshownConnects,
            `${unshown._nextId - unshownConnects} handler(s) connected`);
        check('unexport() fails the pending WaitForWindow with Disabled',
            pendingWindow.reply?.error === DBUS_ERROR_DISABLED && pendingWindow.replies === 1,
            showReply(pendingWindow));
        check('unexport() fails the pending WaitForGeometry with Disabled',
            pendingGeometry.reply?.error === DBUS_ERROR_DISABLED && pendingGeometry.replies === 1,
            showReply(pendingGeometry));
        check('unexport() leaves no handler, caller watch or first-show watch',
            display.handlerCount() === 0 && win.handlerCount() === 0 && unshown.handlerCount() === 0 &&
            bus.watches.size === 0,
            `display ${display.handlerCount()}, window ${win.handlerCount()}, ` +
            `unshown ${unshown.handlerCount()}, watches ${bus.watches.size}`);
        check('unexport() leaves no timer', !sources.some(sourceAlive), `${sources.filter(sourceAlive)}`);
        windows.length = 0;
    }

    // -- GetWorkarea: a missing monitor and a lookup that throws -----------------
    //
    // (-1, -1, -1, -1) is "no such monitor" and nothing else: a lookup that throws
    // reaches GJS, so a caller never reports monitor 0 as missing.

    {
        const service = startService();
        const present = JSON.stringify(service.GetWorkarea(0));
        check('GetWorkarea answers the workarea of a monitor', present === '[0,0,1920,1080]', present);

        const missing = JSON.stringify(service.GetWorkarea(1));
        check('GetWorkarea answers -1 for an index that is not a monitor', missing === '[-1,-1,-1,-1]', missing);

        const manager = global.workspace_manager;
        global.workspace_manager = {
            get_active_workspace: () => ({
                get_work_area_for_monitor: () => { throw new Error('no workarea'); },
            }),
        };
        let error = null;
        try {
            service.GetWorkarea(0);
        } catch (e) {
            error = e;
        } finally {
            global.workspace_manager = manager;
        }
        check('GetWorkarea lets a lookup that throws through to GJS', error?.message === 'no workarea', `${error}`);
        service.unexport();
    }

    // -- InvalidArgs for a size or a wait time that is not positive -------------
    //
    // The window exists, so only the argument check can refuse the call.

    {
        const service = startService();
        createWindow({ id: 9, wmClass: 'T' });
        const calls = {
            'Resize with a width of 0': call => service.ResizeAsync([9, 0, 10], call),
            'Resize with a height of 0': call => service.ResizeAsync([9, 10, 0], call),
            'MoveResize with a width of 0': call => service.MoveResizeAsync([9, 0, 0, 0, 100], call),
            'MoveResize with a negative height': call => service.MoveResizeAsync([9, 0, 0, 100, -5], call),
            'WaitForWindow with a timeout of 0': call => service.WaitForWindowAsync(['class', 'T', 0], call),
            'WaitForGeometry with a quiet_ms of 0': call => service.WaitForGeometryAsync([9, 0, 10], call),
            'WaitForGeometry with timeout_ms below quiet_ms': call => service.WaitForGeometryAsync([9, 50, 10], call),
        };
        for (const [name, start] of Object.entries(calls)) {
            const call = invocation();
            start(call);
            check(`${name} raises InvalidArgs once`,
                call.reply?.error === 'org.freedesktop.DBus.Error.InvalidArgs' && call.replies === 1,
                `${showReply(call)}, ${call.replies} reply(ies)`);
        }
        service.unexport();
        windows.length = 0;
    }

    // -- InvalidArgs for a position or a size beyond the frame limit ---------------
    //
    // The limit is "frame_limit" in tests/vectors/rules-spec.json. A refused call
    // sends no frame request, and a call at the limit sends one.

    {
        const service = startService();
        const win = createWindow({ id: 9, wmClass: 'T' });
        const calls = {
            'Move with an x above the limit': call => service.MoveAsync([9, 1000001, 0], call),
            'Move with a y below the limit': call => service.MoveAsync([9, 0, -1000001], call),
            'Move to the int32 maximum': call => service.MoveAsync([9, 2147483647, 2147483647], call),
            'Resize with a width above the limit': call => service.ResizeAsync([9, 1000001, 10], call),
            'Resize to the int32 maximum': call => service.ResizeAsync([9, 2147483647, 2147483647], call),
            'MoveResize with an x below the limit': call => service.MoveResizeAsync([9, -1000001, 0, 100, 100], call),
            'MoveResize with a y at the int32 minimum': call => service.MoveResizeAsync([9, 0, -2147483648, 100, 100], call),
            'MoveResize with a height above the limit': call => service.MoveResizeAsync([9, 0, 0, 100, 1000001], call),
        };
        for (const [name, start] of Object.entries(calls)) {
            const call = invocation();
            start(call);
            check(`${name} raises InvalidArgs once`,
                call.reply?.error === 'org.freedesktop.DBus.Error.InvalidArgs' && call.replies === 1,
                `${showReply(call)}, ${call.replies} reply(ies)`);
        }
        check('a call beyond the frame limit sends no frame request', win.moves.length === 0,
            JSON.stringify(win.moves));

        const atLimit = {
            Move: [call => service.MoveAsync([9, 1000000, -1000000], call), '[1000000,-1000000]'],
            Resize: [call => service.ResizeAsync([9, 1000000, 1000000], call), '[1000000,-1000000,1000000,1000000]'],
            MoveResize: [call => service.MoveResizeAsync([9, -1000000, 1000000, 1000000, 1000000], call),
                '[-1000000,1000000,1000000,1000000]'],
        };
        for (const [name, [start, request]] of Object.entries(atLimit)) {
            const call = invocation();
            start(call);
            check(`${name} at the frame limit sends the frame request`,
                call.reply?.value === null && JSON.stringify(win.moves.at(-1)) === request,
                `${showReply(call)}, ${JSON.stringify(win.moves.at(-1))}`);
        }
        service.unexport();
        windows.length = 0;
    }

    // -- A synchronous handler that throws ------------------------------------------
    //
    // The throw reaches GJS, which answers org.gnome.gjs.JSError.<name>; a false
    // or an empty list would read as "no such window".

    {
        const service = startService();
        const win = createWindow({ id: 9, wmClass: 'T' });
        win.get_title = () => {
            throw new Error('title lookup failed');
        };
        win.activate = () => {
            throw new Error('activate failed');
        };
        const calls = {
            List: [() => service.List(), 'title lookup failed'],
            ListDetailed: [() => service.ListDetailed(), 'title lookup failed'],
            Activate: [() => service.Activate(9), 'activate failed'],
            ActivateByTitle: [() => service.ActivateByTitle('T'), 'title lookup failed'],
            ActivateByTitleSubstring: [() => service.ActivateByTitleSubstring('T'), 'title lookup failed'],
            ActivateByWmClass: [() => service.ActivateByWmClass('T'), 'activate failed'],
            ActivateByPid: [() => service.ActivateByPid(1), 'activate failed'],
        };
        for (const [name, [call, expected]] of Object.entries(calls)) {
            let error = null;
            try {
                call();
            } catch (e) {
                error = e;
            }
            check(`${name} lets an unexpected throw through to GJS`, error?.message === expected, `${error}`);
        }
        service.unexport();
        windows.length = 0;
    }

    // -- The timestamp a window call hands mutter ---------------------------------
    //
    // global.get_current_time() is 0 outside an input event: mutter only flags a
    // window on another workspace for an activate at 0, and pings no client for a
    // delete at 0.

    {
        const service = startService();
        const win = createWindow({ id: 9, wmClass: 'T' });
        win.map();
        const times = [];
        win.activate = time => times.push(['activate', time]);
        win.focus = time => times.push(['focus', time]);
        win.delete = time => times.push(['delete', time]);
        service.Activate(9);
        service.ActivateByWmClass('T');
        service.ActivateNoAnimation(9);
        service.Focus(9);
        service.Close(9);
        check('every window call hands mutter a real timestamp',
            times.length === 5 && times.every(([, time]) => time === 1234), JSON.stringify(times));
        win.minimize();
        check('Focus answers false for a minimized window, and does not ask mutter',
            service.Focus(9) === false && times.length === 5, JSON.stringify(times));
        win.minimized = false;
        win.onActiveWorkspace = false;
        check('Focus answers false for a window on another workspace, and does not ask mutter',
            service.Focus(9) === false && times.length === 5, JSON.stringify(times));
        // Mutter updates is_hidden() later than the minimized state and the
        // workspace, so it can still be true right after an unminimize.
        win.onActiveWorkspace = true;
        check('Focus asks mutter for an unminimized window that still reads as hidden',
            win.is_hidden() && service.Focus(9) === true && times.length === 6, JSON.stringify(times));
        // activate() shows the window wherever it is, so its skip is armed on
        // any workspace; it leaves a transient parent on its own workspace, so
        // a parent's skip is armed only where the parent will be seen.
        const skipped = [];
        const realSkip = Main.wm.skipNextEffect;
        Main.wm.skipNextEffect = actor => skipped.push(actor);
        win.minimize();
        win.onActiveWorkspace = false;
        const seen = createWindow({ id: 33, wmClass: 'T' });
        seen.minimize();
        const unseen = createWindow({ id: 34, wmClass: 'T' });
        unseen.minimize();
        unseen.onActiveWorkspace = false;
        win.transientFor = seen;
        seen.transientFor = unseen;
        service.ActivateNoAnimation(9);
        Main.wm.skipNextEffect = realSkip;
        check('ActivateNoAnimation skips the animation of the window on another workspace and of a parent on the active one only',
            skipped.length === 2 && skipped[0] === win && skipped[1] === seen,
            skipped.map(actor => actor.id).join(','));
        service.unexport();
        windows.length = 0;
    }

    // -- A load that empties the rules while a rule waits for an unmaximize ------
    //
    // The rule has done its other steps and unmaximized the window; the load
    // affects new windows only, so the frame still follows once the restore
    // lands, rather than leaving the rule half applied.

    {
        const placer = new WindowPlacer();
        const rules = new WindowRules(placer);
        rules.enable();
        await sleep(300);
        rules._compile([{ label: 'rules.json', text: '[{"match":{"class":"max"},"tile":"left"}]' }]);
        const win = createWindow({ id: 31, wmClass: 'max', maximizeFlags: Meta.MaximizeFlags.BOTH });
        win.map();
        await sleep(100);
        check('a maximized window under a rule waits for its unmaximize',
            placer.awaitsAnswer(win) && win.moves.length === 0, JSON.stringify(win.moves));
        rules._compile([{ label: 'rules.json', text: '[]' }]);
        await sleep(1200);   // past UNMAXIMIZE_SETTLE_MS
        check('a load to no rules lets the pending unmaximize wait place the window',
            JSON.stringify(win.moves) === '[[0,0,480,1080]]' && !rules._tracked.has(win),
            JSON.stringify(win.moves));

        // The same for a window whose apply is queued for the next idle.
        rules._compile([{ label: 'rules.json', text: '[{"match":{"class":"max"},"tile":"left"}]' }]);
        const queued = createWindow({ id: 36, wmClass: 'max' });
        queued.map();
        rules._compile([{ label: 'rules.json', text: '[]' }]);
        await sleep(100);
        check('a load to no rules lets a queued apply place the window',
            JSON.stringify(queued.moves) === '[[0,0,480,1080]]' && !rules._tracked.has(queued),
            JSON.stringify(queued.moves));
        rules.disable();
        windows.length = 0;
    }

    // -- WindowPlacer.destroy() while a restore is pending ---------------

    {
        const placer = new WindowPlacer();
        const keybindings = new WindowKeybindings(placer);
        keybindings.enable(SETTINGS);
        const win = createWindow({ id: 8, wmClass: 'K', maximizeFlags: Meta.MaximizeFlags.BOTH });
        win.map();
        keybindings.tileWindow('tile-left', win);
        const wait = placer._answers.get(win);
        check('a shortcut on a maximized window waits for its restore', wait !== undefined && win.handlerCount() > 0,
            `${win.handlerCount()} handler(s)`);
        const waitSources = [wait?.timeoutId].filter(Boolean);
        check('the wait for a restore starts its timer', waitSources.length > 0, `${waitSources.length} source(s)`);
        keybindings.disable();
        placer.destroy();
        check('destroy() leaves no handler on the window', win.handlerCount() === 0,
            `${win.handlerCount()} handler(s)`);
        check('destroy() leaves no source of a wait for a restore', !waitSources.some(sourceAlive),
            `${waitSources.filter(sourceAlive)}`);
        await sleep(1200);   // past UNMAXIMIZE_SETTLE_MS
        check('a cancelled wait for a restore never places the window', win.moves.length === 0,
            JSON.stringify(win.moves));
        windows.length = 0;
    }

    // -- Frame requests as the program, not as the user ---------------------------
    //
    // Mutter applies a minimum size from the old position of a user operation,
    // so a narrow tile would not move. Resize keeps its position, so it stays
    // a user operation. A frame or a rule's `monitor` on another monitor moves
    // the window there with move_to_monitor() first.

    {
        windows.length = 0;
        const placer = new WindowPlacer();
        const rules = new WindowRules(placer);
        rules.enable();
        await sleep(300);
        rules._compile([{ label: 'rules.json', text: '[{"match":{"class":"flag"},"tile":"right"}]' }]);
        const service = startService(placer, rules);
        const keybindings = new WindowKeybindings(placer, () => service.applyRulesToAll(() => {}));
        const win = createWindow({ id: 61, wmClass: 'flag' });
        win.map();
        await sleep(100);
        win.userOps = [];
        keybindings.tileWindow('tile-left', win);
        service.applyRulesToAll(() => {});
        service.MoveResizeAsync([61, 0, 0, 300, 300], invocation());
        service.ResizeAsync([61, 300, 300], invocation());
        service.MoveAsync([61, 10, 10], invocation());
        check('the shortcut, the rule and MoveResize request the frame as the program, Resize and Move as the user',
            JSON.stringify(win.userOps) === '[false,false,false,true,true]', JSON.stringify(win.userOps));
        check('a frame on its own monitor does not move the window to a monitor first',
            win.monitorMoves === undefined, JSON.stringify(win.monitorMoves));

        // Only move_to_monitor() records the preferred monitor mutter returns
        // the window to after a monitor change.
        monitors.push({ x: 1920, y: 0, width: 1920, height: 1080, scale: 1 });
        win.moves = [];
        service.MoveResizeAsync([61, 2000, 100, 800, 600], invocation());
        check('MoveResize to another monitor moves the window to that monitor first',
            JSON.stringify(win.monitorMoves) === '[1]' && JSON.stringify(win.moves) === '[[2000,100,800,600]]',
            `monitor moves ${JSON.stringify(win.monitorMoves)}, moves ${JSON.stringify(win.moves)}`);
        win.monitor = 1;
        win.monitorMoves = undefined;
        service.MoveResizeAsync([61, -3000, 100, 800, 600], invocation());
        check('MoveResize to a rectangle on no monitor does not move the window to the primary first',
            win.monitorMoves === undefined, JSON.stringify(win.monitorMoves));

        win.monitor = 0;
        win.monitorMoves = undefined;
        win.moves = [];
        const workareaFor = workspace.get_work_area_for_monitor;
        workspace.get_work_area_for_monitor = index => ({ ...monitors[index] });
        rules._compile([{ label: 'rules.json', text: '[{"match":{"class":"flag"},"monitor":1,"tile":"right"}]' }]);
        service.applyRulesToAll(() => {});
        await sleep(100);
        check("a rule's monitor moves the window there once, and its frame lands on that monitor",
            JSON.stringify(win.monitorMoves) === '[1]' && JSON.stringify(win.moves) === '[[3360,0,480,1080]]',
            `monitor moves ${JSON.stringify(win.monitorMoves)}, moves ${JSON.stringify(win.moves)}`);
        win.monitor = 0;
        win.monitorMoves = undefined;
        win.moves = [];
        rules._compile([{ label: 'rules.json', text: '[{"match":{"class":"flag"},"monitor":1}]' }]);
        service.applyRulesToAll(() => {});
        await sleep(100);
        check("a rule's monitor with no geometry moves the window to that monitor",
            JSON.stringify(win.monitorMoves) === '[1]' && win.moves.length === 0,
            `monitor moves ${JSON.stringify(win.monitorMoves)}, moves ${JSON.stringify(win.moves)}`);
        workspace.get_work_area_for_monitor = workareaFor;
        win.monitor = 0;
        monitors.pop();
        service.unexport();
        rules.disable();
        placer.destroy();
        windows.length = 0;
    }

    // -- WindowPlacer: a request while a new size is unanswered ----------------
    //
    // On Wayland a window takes a new size only when its client answers, and
    // mutter then applies the position of that request. Seen in a headless
    // GNOME Shell 50.1: a covered window was suspended, its tile stayed
    // unanswered, and a Move in that time was undone by the late answer. A
    // request made before the answer waits for it. The newest position and
    // the newest size asked for in that time both run after it: a Move
    // replaces only a waiting Move, a Resize only a waiting Resize, and a
    // MoveResize both. Seen in GNOME Shell 46: a Resize and then a Move
    // before the answer to an Unmaximize left the old size. A window that
    // takes its frame at once makes nothing wait.

    {
        windows.length = 0;
        const placer = new WindowPlacer();
        const service = startService(placer);
        const win = createWindow({ id: 61, wmClass: 'late' });
        win.map();
        await sleep(100);
        const last = () => JSON.stringify(win.moves.at(-1));
        win.answersLate = true;

        service.MoveResizeAsync([61, 0, 32, 480, 524], invocation());
        service.MoveAsync([61, 120, 140], invocation());
        service.ResizeAsync([61, 600, 400], invocation());
        check('a request before the answer waits for it', last() === '[0,32,480,524]',
            JSON.stringify(win.moves));
        win.answer();
        await sleep(50);
        check('a Move and a Resize before the answer both run after it, the Resize from the moved frame',
            JSON.stringify(win.moves.slice(1)) === '[[120,140],[120,140,600,400]]', JSON.stringify(win.moves));
        win.answer();
        await sleep(50);
        check('the last answer leaves no handler on the window', win.handlerCount() === 0,
            `${win.handlerCount()} handler(s)`);

        // The requests that run after the answer to a MoveResize, for `calls`
        // made before it. The window answers each new size it is asked for.
        const ranAfterAnswer = async calls => {
            service.MoveResizeAsync([61, 0, 32, 480, 524], invocation());
            const waiting = win.moves.length;
            for (const [method, ...args] of calls)
                service[`${method}Async`]([61, ...args], invocation());
            while (placer.awaitsAnswer(win)) {
                win.answer();
                await sleep(50);
            }
            return JSON.stringify(win.moves.slice(waiting));
        };
        let ran = await ranAfterAnswer([['Resize', 600, 400], ['Move', 120, 140]]);
        check('a Resize and then a Move before the answer both run after it',
            ran === '[[120,140],[120,140,600,400]]', ran);
        ran = await ranAfterAnswer([['Move', 1, 2], ['Resize', 700, 500], ['Move', 30, 40], ['Resize', 640, 360]]);
        check('a Move replaces only a waiting Move, and a Resize only a waiting Resize',
            ran === '[[30,40],[30,40,640,360]]', ran);
        ran = await ranAfterAnswer([['Move', 1, 2], ['Resize', 700, 500], ['MoveResize', 50, 60, 300, 200]]);
        check('a MoveResize replaces a waiting Move and a waiting Resize', ran === '[[50,60,300,200]]', ran);
        ran = await ranAfterAnswer([['MoveResize', 50, 60, 300, 200], ['Move', 30, 40]]);
        check('a Move after a waiting MoveResize runs after it and keeps its size',
            ran === '[[50,60,300,200],[30,40]]', ran);
        ran = await ranAfterAnswer([['MoveResize', 50, 60, 300, 200], ['Resize', 640, 360]]);
        check('a Resize after a waiting MoveResize runs after it and keeps its position',
            ran === '[[50,60,300,200],[50,60,640,360]]', ran);

        service.MoveResizeAsync([61, 0, 32, 480, 524], invocation());
        service.MoveAsync([61, 120, 140], invocation());
        win.answer();
        await sleep(50);
        check('a Move before the answer lands after it', last() === '[120,140]', JSON.stringify(win.moves));

        // A window that mutter constrains inside the call, such as one whose
        // minimum width is above its tile, has answered already.
        win.answersLate = false;
        win.constrain = rect => ({ ...rect, width: Math.max(rect.width, 360) });
        service.MoveResizeAsync([61, 0, 32, 320, 524], invocation());
        service.MoveAsync([61, 100, 100], invocation());
        check('a frame taken inside the call makes nothing wait',
            last() === '[100,100]' && win.handlerCount() === 0, `${JSON.stringify(win.moves)} ${win.handlerCount()}`);
        win.constrain = null;

        win.answersLate = true;
        win.maximizeFlags = Meta.MaximizeFlags.BOTH;
        service.Unmaximize(61);
        service.MoveAsync([61, 7, 8], invocation());
        check('a Move before the answer to Unmaximize waits for it', last() === '[100,100]',
            JSON.stringify(win.moves));
        win.emit('size-changed');
        await sleep(50);
        check('the Move lands after the answer to Unmaximize', last() === '[7,8]', JSON.stringify(win.moves));

        win.maximizeFlags = Meta.MaximizeFlags.BOTH;
        service.Unmaximize(61);
        service.ResizeAsync([61, 1200, 800], invocation());
        service.MoveAsync([61, 640, 320], invocation());
        win.emit('size-changed');
        await sleep(50);
        check('a Resize and a Move before the answer to Unmaximize both land after it',
            JSON.stringify(win.moves.slice(-2)) === '[[640,320],[640,320,1200,800]]', JSON.stringify(win.moves));
        win.answer();
        await sleep(50);

        // Unfullscreen is a new size too: the window takes its restored frame
        // only with its answer. Seen in GNOME Shell 46: a Move right after
        // Unfullscreen was undone by that answer, and a Resize put the window
        // at the monitor origin, where the fullscreen frame was.
        const fullscreenFrame = { x: 0, y: 0, width: 1920, height: 1080 };
        const answerUnfullscreen = async () => {
            win.frame = { x: 100, y: 100, width: 1000, height: 700 };
            win.emit('size-changed');
            await sleep(50);
        };
        win.make_fullscreen();
        win.frame = { ...fullscreenFrame };
        const beforeUnfullscreen = win.moves.length;
        service.Unfullscreen(61);
        service.MoveAsync([61, 400, 300], invocation());
        check('a Move before the answer to Unfullscreen waits for it', win.moves.length === beforeUnfullscreen,
            JSON.stringify(win.moves.slice(beforeUnfullscreen)));
        await answerUnfullscreen();
        check('the Move lands after the answer to Unfullscreen',
            JSON.stringify(win.moves.slice(beforeUnfullscreen)) === '[[400,300]]',
            JSON.stringify(win.moves.slice(beforeUnfullscreen)));
        win.make_fullscreen();
        win.frame = { ...fullscreenFrame };
        service.Unfullscreen(61);
        service.ResizeAsync([61, 1200, 800], invocation());
        await answerUnfullscreen();
        check('a Resize before the answer to Unfullscreen keeps the restored position',
            last() === '[100,100,1200,800]', JSON.stringify(win.moves));
        win.answer();
        await sleep(50);
        service.Unfullscreen(61);
        check('Unfullscreen of a window that is not fullscreen makes nothing wait', !placer.awaitsAnswer(win));

        service.MoveResizeAsync([61, 0, 32, 480, 524], invocation());
        service.MoveAsync([61, 9, 9], invocation());
        monitors.push({ x: 1920, y: 0, width: 1920, height: 1080, scale: 1 });
        service.MoveToMonitor(61, 1);
        win.answer();
        await sleep(50);
        check('a dropped waiting request does not run after the answer', last() === '[0,32,480,524]',
            JSON.stringify(win.moves));
        win.monitor = 0;
        monitors.pop();

        // WaitForGeometry: a frame the window has not answered is not settled,
        // so `wctl center` after `wctl resize` reads the size it lands at.
        service.MoveResizeAsync([61, 10, 40, 500, 400], invocation());
        const waited = invocation();
        service.WaitForGeometryAsync([61, 20, 2000], waited);
        await sleep(150);
        check('WaitForGeometry does not settle while a new size is unanswered', waited.replies === 0,
            showReply(waited));
        win.answer();
        await sleep(150);
        check('WaitForGeometry settles on the answered frame after the answer',
            waited.replies === 1 && JSON.stringify(waited.reply.value) === '[10,40,500,400]', showReply(waited));
        service.MoveResizeAsync([61, 0, 32, 300, 200], invocation());
        const never = invocation();
        service.WaitForGeometryAsync([61, 20, 150], never);
        await sleep(300);
        check('WaitForGeometry times out when the answer does not come',
            never.replies === 1 && never.reply.error === 'org.gnome.Shell.Extensions.WindowControl.Timeout',
            showReply(never));
        win.answer();
        await sleep(50);

        // Mutter sends nothing to a window when it limits a request to the
        // frame the window has, so no answer comes: seen in GNOME Shell 50.1
        // with a window at its minimum size asked to shrink, after which every
        // request to it waited for good. The wait ends after ANSWER_WAIT_MS.
        service.MoveResizeAsync([61, 20, 50, 1, 1], invocation());
        service.MoveAsync([61, 300, 300], invocation());
        const unanswered = invocation();
        service.WaitForGeometryAsync([61, 20, ANSWER_WAIT_MS + 1000], unanswered);
        check('a request waits while no answer comes', placer._answers.has(win) && last() === '[20,50,1,1]',
            JSON.stringify(win.moves));
        await sleep(ANSWER_WAIT_MS + 300);
        check('a request runs after ANSWER_WAIT_MS when no answer comes', last() === '[300,300]',
            JSON.stringify(win.moves));
        check('WaitForGeometry settles after ANSWER_WAIT_MS when no answer comes', unanswered.replies === 1 &&
            JSON.stringify(unanswered.reply.value?.slice(0, 2)) === '[300,300]', showReply(unanswered));
        check('the ended wait leaves no handler on the window', win.handlerCount() === 0,
            `${win.handlerCount()} handler(s)`);

        // A request that runs after a wait ended without an answer starts no
        // wait of its own: a window at its minimum size asked to shrink twice
        // would else hold its requests, and WaitForGeometry, for 2 x 2 s.
        service.MoveResizeAsync([61, 300, 300, 2, 2], invocation());
        service.ResizeAsync([61, 3, 3], invocation());
        const chained = invocation();
        service.WaitForGeometryAsync([61, 20, ANSWER_WAIT_MS + 1000], chained);
        await sleep(ANSWER_WAIT_MS + 300);
        check('a request run after an unanswered wait starts no new wait',
            !placer._answers.has(win) && last() === '[300,300,3,3]', JSON.stringify(win.moves));
        check('WaitForGeometry settles once one unanswered wait has ended', chained.replies === 1 &&
            chained.reply.value !== undefined, showReply(chained));

        // A MoveResize and a newer Move or Resize, all held behind a change
        // that gets no answer: the window can still answer the MoveResize, and
        // that answer must not undo the newer request.
        const ranAfterNoAnswer = async (method, ...args) => {
            win.frame = { x: 10, y: 20, width: 400, height: 300 };
            service.MoveResizeAsync([61, 20, 50, 1, 1], invocation());
            service.MoveResizeAsync([61, 50, 60, 700, 500], invocation());
            service[`${method}Async`]([61, ...args], invocation());
            await sleep(ANSWER_WAIT_MS + 300);
            do {
                const [x, y, width, height] = win.moves.findLast(move => move.length === 4);
                win.frame = { x, y, width, height };
                win.emit('size-changed');
                await sleep(50);
            } while (placer.awaitsAnswer(win));
            return JSON.stringify(Object.values(win.frame));
        };
        ran = await ranAfterNoAnswer('Move', 300, 320);
        check('a Move held behind a MoveResize lands when the wait before both ends without an answer',
            ran === '[300,320,700,500]', ran);
        ran = await ranAfterNoAnswer('Resize', 640, 360);
        check('a Resize held behind a MoveResize keeps its position when the wait before both ends without an answer',
            ran === '[50,60,640,360]', ran);

        // A second change the window has not answered, from an Unmaximize
        // that does not go through place(), joins the wait of the first: one
        // timer runs, from the second change, and the held request runs
        // after both answers.
        service.MoveResizeAsync([61, 40, 60, 320, 240], invocation());
        service.MoveAsync([61, 5, 5], invocation());
        const firstTimer = placer._answers.get(win)?.timeoutId ?? 0;
        win.maximizeFlags = Meta.MaximizeFlags.BOTH;
        service.Unmaximize(61);
        const secondTimer = placer._answers.get(win)?.timeoutId ?? 0;
        check('a second unanswered change starts the timer again', firstTimer !== 0 && !sourceAlive(firstTimer) &&
            sourceAlive(secondTimer), `${firstTimer} ${secondTimer}`);
        check('a second unanswered change keeps the held request',
            placer._answers.get(win).held.monitor === 0 && last() !== '[5,5]', JSON.stringify(win.moves));
        win.answer();
        await sleep(50);
        check('the held request still waits after the first of two answers', last() !== '[5,5]',
            JSON.stringify(win.moves));
        win.emit('size-changed');
        await sleep(50);
        check('the held request runs after the second answer', last() === '[5,5]' &&
            win.handlerCount() === 0, `${JSON.stringify(win.moves)} ${win.handlerCount()}`);

        // The window closes after its answer, before the held request runs.
        const closing = createWindow({ id: 62, wmClass: 'closing' });
        closing.map();
        await sleep(100);
        closing.answersLate = true;
        service.MoveResizeAsync([62, 10, 10, 300, 200], invocation());
        service.MoveAsync([62, 77, 77], invocation());
        closing.answer();
        closing.emit('unmanaged');
        await sleep(50);
        check('a held request does not run on a window closed after its answer',
            JSON.stringify(closing.moves.at(-1)) !== '[77,77]', JSON.stringify(closing.moves));

        // A window that closes while it has not answered leaves no timer.
        service.MoveResizeAsync([61, 50, 70, 330, 250], invocation());
        const closedTimer = placer._answers.get(win)?.timeoutId ?? 0;
        win.emit('unmanaged');
        check("'unmanaged' removes the answer timer", closedTimer !== 0 && !sourceAlive(closedTimer),
            `${closedTimer}`);

        service.MoveResizeAsync([61, 0, 0, 300, 200], invocation());
        service.MoveAsync([61, 1, 1], invocation());
        const lastTimer = placer._answers.get(win)?.timeoutId ?? 0;
        placer.destroy();
        check('WindowPlacer.destroy() removes the answer timer', lastTimer !== 0 && !sourceAlive(lastTimer),
            `${lastTimer}`);
        check('WindowPlacer.destroy() leaves no handler on a window that has not answered',
            win.handlerCount() === 0, `${win.handlerCount()} handler(s)`);
        service.unexport();
    }

    // -- WindowPlacer: a maximize or fullscreen newer than a held request -------
    //
    // A Maximize or a Fullscreen waits for the answer to a new frame and runs
    // after the held requests, so that the window goes back to that frame. A
    // window that the user maximized, tiled or restored meanwhile keeps that
    // state: it is newer than all that is held. A request held while the window
    // was maximized already is newer than that maximize, so it still restores
    // the window and lands.

    {
        windows.length = 0;
        monitors.push({ x: 1920, y: 0, width: 1920, height: 1080, scale: 1 });
        const placer = new WindowPlacer();
        const service = startService(placer);
        const keybindings = new WindowKeybindings(placer, () => {});
        let nextId = 100;
        const slowWindow = () => {
            const win = createWindow({ id: nextId++, wmClass: 'slow' });
            win.map();
            win.answersLate = true;
            return win;
        };
        const show = win => `flags ${win.maximizeFlags}, monitor moves ${JSON.stringify(win.monitorMoves)}, ` +
            `moves ${JSON.stringify(win.moves)}`;

        const maximized = slowWindow();
        service.ResizeAsync([maximized.id, 800, 600], invocation());
        service.MoveAsync([maximized.id, 100, 100], invocation());
        service.Maximize(maximized.id);
        const reported = JSON.parse(service.ListDetailed()).find(({ id }) => id === maximized.id);
        const refused = invocation();
        service.MoveAsync([maximized.id, 5, 5], refused);
        check('a Maximize that waits for the frame counts as done: reported, and a Move is refused',
            maximized.maximizeFlags === 0 && reported.is_maximized && showReply(refused).includes('is maximized'),
            `${show(maximized)}, ${showReply(refused)}`);
        maximized.answer();
        await sleep(50);
        maximized.emit('size-changed');   // the answer to the Maximize
        await sleep(50);
        check('a Maximize after a held Move runs after it, so the window keeps the place to restore',
            maximized.maximizeFlags === Meta.MaximizeFlags.BOTH && !placer.awaitsAnswer(maximized) &&
            JSON.stringify(maximized.moves) === '[[10,10,800,600],[100,100]]', show(maximized));

        const ended = slowWindow();
        service.ResizeAsync([ended.id, 800, 600], invocation());
        service.Maximize(ended.id);
        service.Fullscreen(ended.id);
        const both = JSON.parse(service.ListDetailed()).find(({ id }) => id === ended.id);
        service.Unmaximize(ended.id);
        service.Unfullscreen(ended.id);
        ended.answer();
        await sleep(50);
        check('an Unmaximize and an Unfullscreen take back the requests that wait',
            both.is_maximized && both.is_fullscreen && ended.maximizeFlags === 0 && !ended.fullscreen &&
            !placer.awaitsAnswer(ended), show(ended));

        const tiledLater = slowWindow();
        service.ResizeAsync([tiledLater.id, 800, 600], invocation());
        service.Maximize(tiledLater.id);
        keybindings.tileWindow('tile-left', tiledLater);
        tiledLater.answer();
        await sleep(50);
        check('a tile shortcut replaces a Maximize that waits', tiledLater.maximizeFlags === 0 &&
            JSON.stringify(tiledLater.moves.at(-1)) === '[0,0,480,1080]', show(tiledLater));

        // Mutter's own maximize shortcut does not pass through the extension.
        const tiled = slowWindow();
        keybindings.tileWindow('tile-left', tiled);
        keybindings.tileWindow('tile-right', tiled);
        tiled.maximizeFlags = Meta.MaximizeFlags.BOTH;
        tiled.answer();
        await sleep(50);
        check('a maximize after two tile shortcuts stays',
            tiled.maximizeFlags === Meta.MaximizeFlags.BOTH && JSON.stringify(tiled.moves) === '[[0,0,480,1080]]',
            show(tiled));

        const fullscreen = slowWindow();
        service.MoveResizeAsync([fullscreen.id, 0, 0, 480, 540], invocation());
        service.MoveResizeAsync([fullscreen.id, 2000, 100, 800, 600], invocation());
        service.Fullscreen(fullscreen.id);
        fullscreen.answer();
        await sleep(50);
        const beforeAnswer = fullscreen.fullscreen;
        fullscreen.emit('size-changed');   // the answer to the second MoveResize
        await sleep(50);
        fullscreen.emit('size-changed');   // the answer to the Fullscreen
        await sleep(50);
        check('a Fullscreen after a held MoveResize to another monitor runs once the window is there',
            !beforeAnswer && fullscreen.fullscreen && JSON.stringify(fullscreen.monitorMoves) === '[1]' &&
            !placer.awaitsAnswer(fullscreen) &&
            JSON.stringify(fullscreen.moves) === '[[0,0,480,540],[2000,100,800,600]]', show(fullscreen));

        const restoring = createWindow({ id: nextId++, wmClass: 'slow', maximizeFlags: Meta.MaximizeFlags.BOTH });
        restoring.map();
        keybindings.tileWindow('tile-left', restoring);
        const restorePending = placer.awaitsAnswer(restoring);
        service.Fullscreen(restoring.id);
        restoring.emit('size-changed');
        await sleep(50);
        check('a Fullscreen while the restore of a tile is pending runs after the tile',
            restorePending && restoring.fullscreen && JSON.stringify(restoring.moves) === '[[0,0,480,1080]]',
            show(restoring));

        const newer = slowWindow();
        service.ResizeAsync([newer.id, 800, 600], invocation());
        newer.maximizeFlags = Meta.MaximizeFlags.BOTH;
        keybindings.tileWindow('tile-left', newer);
        newer.answer();
        await sleep(50);
        newer.emit('size-changed');   // the restore lands
        await sleep(50);
        check('a tile held while the window is maximized restores the window and lands',
            newer.maximizeFlags === 0 && JSON.stringify(newer.moves) === '[[10,10,800,600],[0,0,480,1080]]',
            show(newer));

        const unanswered = slowWindow();
        service.ResizeAsync([unanswered.id, 800, 600], invocation());
        service.MoveAsync([unanswered.id, 200, 200], invocation());
        service.Maximize(unanswered.id);
        await sleep(ANSWER_WAIT_MS + 300);
        check('a Maximize after a held Move runs when no answer comes',
            unanswered.maximizeFlags === Meta.MaximizeFlags.BOTH &&
            JSON.stringify(unanswered.moves) === '[[10,10,800,600],[200,200]]', show(unanswered));

        // A terminal takes whole cells. Asked for the same tile again, it has
        // nothing to answer.
        const grid = slowWindow();
        service.MoveResizeAsync([grid.id, 0, 0, 480, 540], invocation());
        grid.frame = { x: 0, y: 0, width: 475, height: 530 };
        grid.emit('size-changed');
        await sleep(50);
        const waited = [];
        for (let i = 0; i < 2; i++) {
            service.MoveResizeAsync([grid.id, 0, 0, 480, 540], invocation());
            service.Fullscreen(grid.id);
            waited.push(!grid.fullscreen);
            service.Unfullscreen(grid.id);
            await sleep(ANSWER_WAIT_MS + 100);   // no answer: the frame stays
        }
        check('a Fullscreen does not wait for a window that has its tile already, also the second time',
            JSON.stringify(waited) === '[false,false]', JSON.stringify(waited));

        const tiledTooLate = slowWindow();
        service.ResizeAsync([tiledTooLate.id, 800, 600], invocation());
        service.Fullscreen(tiledTooLate.id);
        keybindings.tileWindow('tile-left', tiledTooLate);
        tiledTooLate.answer();
        await sleep(50);
        check('a tile shortcut skips a window whose Fullscreen waits',
            tiledTooLate.fullscreen && JSON.stringify(tiledTooLate.moves) === '[[10,10,800,600]]', show(tiledTooLate));

        // The client can answer the repeated tile, so a Move waits for that.
        service.MoveResizeAsync([grid.id, 0, 0, 480, 540], invocation());
        service.MoveAsync([grid.id, 300, 200], invocation());
        const held = JSON.stringify(grid.moves.at(-1)) === '[0,0,480,540]';
        grid.emit('position-changed');
        await sleep(50);
        check('a Move after a tile that the window has already waits for an answer',
            held && JSON.stringify(grid.moves.at(-1)) === '[300,200]', show(grid));

        const kept = slowWindow();
        service.Maximize(kept.id);
        service.Fullscreen(kept.id);
        service.Unmaximize(kept.id);
        for (let answers = 0; answers < 3; answers++) {
            kept.emit('size-changed');
            await sleep(50);
        }
        check('a Fullscreen that waits stays when an Unmaximize follows it',
            kept.fullscreen && kept.maximizeFlags === 0, show(kept));

        const asked = slowWindow();
        service.ResizeAsync([asked.id, 800, 600], invocation());
        service.Fullscreen(asked.id);
        asked.maximizeFlags = Meta.MaximizeFlags.VERTICAL;
        service.Fullscreen(asked.id);
        asked.answer();
        await sleep(50);
        check('a second Fullscreen after a tile by the user runs', asked.fullscreen, show(asked));

        const fullscreenLast = slowWindow();
        service.ResizeAsync([fullscreenLast.id, 800, 600], invocation());
        service.Maximize(fullscreenLast.id);
        fullscreenLast.maximizeFlags = Meta.MaximizeFlags.VERTICAL;
        service.Fullscreen(fullscreenLast.id);
        fullscreenLast.answer();
        await sleep(50);
        check('a Fullscreen after a tile by the user does not bring back the older Maximize',
            fullscreenLast.fullscreen && fullscreenLast.maximizeFlags === Meta.MaximizeFlags.VERTICAL,
            show(fullscreenLast));

        const tiledByUser = slowWindow();
        service.ResizeAsync([tiledByUser.id, 800, 600], invocation());
        service.Maximize(tiledByUser.id);
        tiledByUser.maximizeFlags = Meta.MaximizeFlags.VERTICAL;
        tiledByUser.answer();
        await sleep(50);
        check('a window that the user tiled while a Maximize waited stays tiled',
            tiledByUser.maximizeFlags === Meta.MaximizeFlags.VERTICAL, show(tiledByUser));

        const twice = slowWindow();
        service.Maximize(twice.id);
        service.Maximize(twice.id);
        twice.maximizeFlags = 0;
        twice.emit('size-changed');
        await sleep(50);
        check('a second Maximize does not undo a restore by the user', twice.maximizeFlags === 0, show(twice));

        monitors.pop();
        service.unexport();
        placer.destroy();
        windows.length = 0;
    }

    // -- WindowPlacer: several changes the window has not answered --------------
    //
    // A window answers each new size it is asked for, in the order asked. A
    // request held behind them runs after the last answer still outstanding.
    // Seen in GNOME Shell 46: a Move after a Maximize and an Unmaximize with
    // no pause ran on the answer to the Maximize, and the answer to the
    // Unmaximize then undid it. An answer that changes the position and the
    // size emits both signals and counts once. An answer that leaves the frame
    // as it is emits none, and one commit can answer several changes, so after
    // an answer the request waits only NEXT_ANSWER_WAIT_MS longer than the time
    // between the two changes.
    // A change of the focus while the window owes an answer adds one: mutter
    // sends the window its last frame again, and in GNOME Shell 46 and 50 the
    // answer to that undid a Move made after an Unmaximize and an Activate.
    // A change of the workspace adds one when more than one answer is to come:
    // seen in both, for a maximized window that reached another monitor with
    // the first answer, before the answer to its restore.

    {
        windows.length = 0;
        const placer = new WindowPlacer();
        const service = startService(placer);
        const win = createWindow({ id: 120, wmClass: 'twice' });
        win.map();
        win.answersLate = true;
        const answer = async () => {
            win.emit('position-changed');
            win.emit('size-changed');
            await sleep(50);
        };

        service.Maximize(120);
        service.Unmaximize(120);
        service.MoveAsync([120, 400, 300], invocation());
        await answer();
        check('a Move behind an Unmaximize does not run on the answer to an earlier Maximize',
            win.moves.length === 0 && placer.awaitsAnswer(win), JSON.stringify(win.moves));
        await answer();
        check('the Move runs after the answer to the Unmaximize',
            JSON.stringify(win.moves) === '[[400,300]]' && win.handlerCount() === 0,
            `${JSON.stringify(win.moves)} ${win.handlerCount()}`);

        service.Fullscreen(120);
        service.Unfullscreen(120);
        service.ResizeAsync([120, 1200, 800], invocation());
        await answer();
        check('a Resize behind an Unfullscreen does not run on the answer to an earlier Fullscreen',
            win.moves.length === 1 && placer.awaitsAnswer(win), JSON.stringify(win.moves));
        await answer();
        check('the Resize runs after the answer to the Unfullscreen',
            JSON.stringify(win.moves.at(-1)) === '[400,300,1200,800]', JSON.stringify(win.moves));
        win.answer();
        await sleep(50);

        win.maximizeFlags = Meta.MaximizeFlags.BOTH;
        service.Maximize(120);
        win.maximizeFlags = 0;
        win.fullscreen = true;
        service.Fullscreen(120);
        win.fullscreen = false;
        check('a Maximize of a maximized window and a Fullscreen of a fullscreen window make nothing wait',
            !placer.awaitsAnswer(win) && win.handlerCount() === 0, `${win.handlerCount()} handler(s)`);

        service.Maximize(120);
        service.Unmaximize(120);
        service.MoveAsync([120, 10, 20], invocation());
        await answer();
        check('a request waits for the second of two answers', JSON.stringify(win.moves.at(-1)) !== '[10,20]',
            JSON.stringify(win.moves));
        await sleep(NEXT_ANSWER_WAIT_MS + 100);
        check('a request runs NEXT_ANSWER_WAIT_MS after the first of two answers when the second does not come',
            JSON.stringify(win.moves.at(-1)) === '[10,20]' && win.handlerCount() === 0,
            `${JSON.stringify(win.moves)} ${win.handlerCount()}`);

        // A client that needs 500 ms for each answer.
        service.Fullscreen(120);
        await sleep(400);
        service.Unfullscreen(120);
        service.MoveAsync([120, 50, 60], invocation());
        await sleep(100);
        await answer();
        await sleep(NEXT_ANSWER_WAIT_MS + 50);
        check('a request waits for an answer that comes as late after its change as the one before it',
            JSON.stringify(win.moves.at(-1)) === '[10,20]', JSON.stringify(win.moves));
        await answer();
        check('the request runs after that answer', JSON.stringify(win.moves.at(-1)) === '[50,60]' &&
            win.handlerCount() === 0, `${JSON.stringify(win.moves)} ${win.handlerCount()}`);

        // The window did answer, so what runs then waits for its own answer.
        service.Fullscreen(120);
        service.Unfullscreen(120);
        service.MoveResizeAsync([120, 0, 0, 480, 1080], invocation());
        await answer();
        await sleep(NEXT_ANSWER_WAIT_MS + 100);
        check('a frame that runs after a missing second answer waits for its own answer',
            JSON.stringify(win.moves.at(-1)) === '[0,0,480,1080]' && placer.awaitsAnswer(win),
            JSON.stringify(win.moves));
        win.answer();
        await sleep(50);

        win.maximizeFlags = Meta.MaximizeFlags.BOTH;
        service.Unmaximize(120);
        win.emit('notify::appears-focused');
        service.MoveAsync([120, 300, 200], invocation());
        await answer();
        check('a Move after an Unmaximize and a focus change waits past the answer to the Unmaximize',
            JSON.stringify(win.moves.at(-1)) === '[0,0,480,1080]', JSON.stringify(win.moves));
        await answer();
        check('the Move runs after the answer to the focus change',
            JSON.stringify(win.moves.at(-1)) === '[300,200]' && win.handlerCount() === 0,
            `${JSON.stringify(win.moves)} ${win.handlerCount()}`);

        service.Maximize(120);
        service.Unmaximize(120);
        win.emit('workspace-changed');
        service.MoveAsync([120, 310, 210], invocation());
        await answer();
        await answer();
        check('a Move waits past the answers to two changes when the window changed its workspace between them',
            JSON.stringify(win.moves.at(-1)) === '[300,200]', JSON.stringify(win.moves));
        await answer();
        check('the Move runs after the answer to the change of the workspace',
            JSON.stringify(win.moves.at(-1)) === '[310,210]' && win.handlerCount() === 0,
            `${JSON.stringify(win.moves)} ${win.handlerCount()}`);
        win.maximizeFlags = Meta.MaximizeFlags.BOTH;
        win.stick = () => win.emit('workspace-changed');
        service.Unmaximize(120);
        service.SetSticky(120, true);
        service.MoveAsync([120, 320, 220], invocation());
        await answer();
        check('a Move after an Unmaximize and a SetSticky waits past the answer to the Unmaximize',
            JSON.stringify(win.moves.at(-1)) === '[310,210]', JSON.stringify(win.moves));
        await answer();
        check('the Move runs after the answer to the SetSticky',
            JSON.stringify(win.moves.at(-1)) === '[320,220]' && win.handlerCount() === 0,
            `${JSON.stringify(win.moves)} ${win.handlerCount()}`);
        service.Unfullscreen(120);
        service.Fullscreen(120);
        win.emit('workspace-changed');
        service.Unfullscreen(120);
        await answer();
        await answer();
        check('a change of the workspace with one answer to come adds none', !placer.awaitsAnswer(win));

        // destroy() with two answers outstanding, one of them just counted
        // for the next idle.
        service.Maximize(120);
        service.Unmaximize(120);
        service.MoveAsync([120, 30, 40], invocation());
        const outstandingTimer = placer._answers.get(win)?.timeoutId ?? 0;
        win.emit('size-changed');
        const linesBeforeDestroy = consoleLines.length;
        placer.destroy();
        await sleep(50);
        check('WindowPlacer.destroy() leaves no handler, timer or idle of a window with answers outstanding',
            win.handlerCount() === 0 && outstandingTimer !== 0 && !sourceAlive(outstandingTimer) &&
            unknownSourceRemovals(linesBeforeDestroy) === 0 && JSON.stringify(win.moves.at(-1)) === '[320,220]',
            `${win.handlerCount()} handler(s), ${JSON.stringify(win.moves)}`);
        service.unexport();
        windows.length = 0;
    }

    // -- WindowPlacer: a shortcut's restore among other changes -----------------
    //
    // The restore a shortcut starts counts in the same order as the changes the
    // D-Bus methods make, so the newest request wins. A restore can get no
    // answer, when the restored size is the maximized one; the window still
    // answers the placement that runs then, and what follows waits for it.

    {
        windows.length = 0;
        const placer = new WindowPlacer();
        const service = startService(placer);
        const keybindings = new WindowKeybindings(placer, () => {});
        const win = createWindow({ id: 140, wmClass: 'newest' });
        win.map();
        win.answersLate = true;

        service.Maximize(140);
        keybindings.tileWindow('tile-left', win);
        const accepted = service.Maximize(140);
        for (let answers = 0; answers < 4; answers++) {
            win.emit('size-changed');
            await sleep(50);
        }
        check('a Maximize after a shortcut on a window that has not answered an earlier Maximize wins',
            accepted && win.maximizeFlags === Meta.MaximizeFlags.BOTH &&
            JSON.stringify(win.moves) === '[[0,0,480,1080]]' &&
            !placer.awaitsAnswer(win), `flags ${win.maximizeFlags}, ${JSON.stringify(win.moves)}`);

        win.frame = { x: 0, y: 0, width: 1920, height: 1080 };
        keybindings.tileWindow('tile-left', win);
        await sleep(1200);   // past UNMAXIMIZE_SETTLE_MS
        service.MoveAsync([140, 5, 6], invocation());
        check('a Move waits for the answer to a tile that ran after an unanswered restore',
            JSON.stringify(win.moves) === '[[0,0,480,1080],[0,0,480,1080]]', JSON.stringify(win.moves));
        win.answer();
        await sleep(50);
        check('the Move runs after the answer to the tile', JSON.stringify(win.moves.at(-1)) === '[5,6]',
            JSON.stringify(win.moves));

        service.unexport();
        placer.destroy();
        windows.length = 0;
    }

    // -- WindowPlacer: a move to a monitor while an answer is outstanding -------
    //
    // The late answer to an older request sets that request's position. Seen in
    // GNOME Shell 46 and 50: a MoveToMonitor after an Unmaximize and a Resize,
    // or after a Maximize and an Unmaximize, was undone by it. So the move
    // waits, and runs before the other held requests. The maximize and the
    // fullscreen state are no newer place for the window, so it runs then too.

    {
        windows.length = 0;
        monitors.push({ x: 1920, y: 0, width: 1920, height: 1080, scale: 1 });
        const placer = new WindowPlacer();
        const service = startService(placer);
        const keybindings = new WindowKeybindings(placer, () => {});
        const win = createWindow({ id: 130, wmClass: 'monitor', maximizeFlags: Meta.MaximizeFlags.BOTH });
        win.map();
        win.answersLate = true;
        const answer = async () => {
            win.emit('size-changed');
            await sleep(50);
        };
        const show = () => `monitor moves ${JSON.stringify(win.monitorMoves)}, moves ${JSON.stringify(win.moves)}, ` +
            `flags ${win.maximizeFlags}`;
        const reset = () => {
            win.monitor = 0;
            win.monitorMoves = undefined;
            win.moves.length = 0;
            // Another frame each time: the window answers no request twice for
            // a frame it has kept since.
            win.frame = { x: 10, y: 10, width: 400, height: win.frame.height + 1 };
        };

        service.Unmaximize(130);
        service.ResizeAsync([130, 640, 480], invocation());
        const accepted = service.MoveToMonitor(130, 1);
        check('MoveToMonitor before the answer to an Unmaximize waits for it',
            accepted && win.monitorMoves === undefined, show());
        await answer();
        check('the move to the monitor runs after the answer, before the held Resize',
            JSON.stringify(win.monitorMoves) === '[1]' && JSON.stringify(win.moves) === '[[1930,10,640,480]]', show());
        await answer();
        reset();

        service.Maximize(130);
        service.Unmaximize(130);
        service.MoveToMonitor(130, 1);
        await answer();
        check('MoveToMonitor behind an Unmaximize does not run on the answer to an earlier Maximize',
            win.monitorMoves === undefined, show());
        await answer();
        check('the move to the monitor runs after the answer to the Unmaximize',
            JSON.stringify(win.monitorMoves) === '[1]' && !placer.awaitsAnswer(win), show());
        reset();

        service.ResizeAsync([130, 640, 480], invocation());
        service.MoveToMonitor(130, 1);
        service.MoveToMonitor(130, 0);
        await answer();
        check('a second MoveToMonitor replaces the one that waits', JSON.stringify(win.monitorMoves) === '[0]', show());
        reset();

        // A shortcut made before the move has run tiles on the new monitor.
        const workareaFor = workspace.get_work_area_for_monitor;
        workspace.get_work_area_for_monitor = index => ({ ...monitors[index] });
        service.ResizeAsync([130, 640, 480], invocation());
        service.MoveToMonitor(130, 1);
        keybindings.tileWindow('tile-left', win);
        // wctl computes a tile on the monitor that the service reports.
        const reported = [service.List()[0][7], JSON.parse(service.ListDetailed())[0].monitor_index];
        check('List and ListDetailed name the monitor a held request puts the window on',
            win.monitor === 0 && JSON.stringify(reported) === '[1,1]', `${reported}, ${show()}`);
        await answer();
        check('a shortcut after a MoveToMonitor that waits tiles on the new monitor',
            win.monitor === 1 && JSON.stringify(win.moves.at(-1)) === '[1920,0,480,1080]', show());
        await answer();
        workspace.get_work_area_for_monitor = workareaFor;
        reset();

        service.ResizeAsync([130, 640, 480], invocation());
        service.MoveToMonitor(130, 1);
        service.Maximize(130);
        await answer();
        await answer();
        check('a held MoveToMonitor moves a window maximized since, and leaves it maximized',
            JSON.stringify(win.monitorMoves) === '[1]' && win.maximizeFlags === Meta.MaximizeFlags.BOTH, show());
        reset();
        win.maximizeFlags = 0;

        // A newer frame or position on another monitor replaces the held move.
        service.ResizeAsync([130, 640, 480], invocation());
        service.MoveToMonitor(130, 1);
        service.MoveAsync([130, 100, 100], invocation());
        await answer();
        check('a Move to the old monitor replaces a held MoveToMonitor',
            win.monitorMoves === undefined && JSON.stringify(win.moves.at(-1)) === '[100,100]', show());
        reset();
        service.ResizeAsync([130, 640, 480], invocation());
        service.MoveToMonitor(130, 1);
        service.MoveResizeAsync([130, 100, 100, 700, 500], invocation());
        service.Maximize(130);
        await answer();
        await answer();
        check('a held MoveToMonitor that a MoveResize replaced does not run for a window maximized since',
            win.monitorMoves === undefined && win.maximizeFlags === Meta.MaximizeFlags.BOTH, show());
        reset();

        // A maximized window changes monitor only with its answer.
        const moveAtOnce = win.move_to_monitor;
        win.move_to_monitor = index => {
            win.monitorMoves = [...win.monitorMoves ?? [], index];
        };
        workspace.get_work_area_for_monitor = index => ({ ...monitors[index] });
        service.MoveToMonitor(130, 1);
        const sentTo = [service.List()[0][7], JSON.parse(service.ListDetailed())[0].monitor_index];
        check('List and ListDetailed name the monitor of a move the window has not answered',
            win.monitor === 0 && JSON.stringify(sentTo) === '[1,1]', `${sentTo}, ${show()}`);
        keybindings.tileWindow('tile-left', win);
        win.monitor = 1;
        await answer();
        await answer();
        check('a shortcut before the answer to a MoveToMonitor tiles on the new monitor',
            JSON.stringify(win.moves) === '[[1920,0,480,1080]]', show());
        await answer();
        workspace.get_work_area_for_monitor = workareaFor;
        win.move_to_monitor = moveAtOnce;
        reset();

        // The monitor goes away while the requests for it wait: mutter aborts
        // the shell for a move to a monitor it does not have.
        const unplug = async (...calls) => {
            service.ResizeAsync([130, 640, 480], invocation());
            for (const [method, ...args] of calls)
                service[method](...args);
            const secondary = monitors.pop();
            const monitor = JSON.parse(service.ListDetailed())[0].monitor_index;
            await answer();
            monitors.push(secondary);
            const ran = JSON.stringify([monitor, win.monitorMoves ?? [], win.moves.slice(1)]);
            await answer();
            reset();
            return ran;
        };
        let ran = await unplug(['MoveToMonitor', 130, 1], ['ResizeAsync', [130, 700, 500], invocation()]);
        check('a held MoveToMonitor does not run when its monitor is gone, a Resize held with it does',
            ran === '[0,[],[[10,10,700,500]]]', ran);
        ran = await unplug(['MoveAsync', [130, 2000, 100], invocation()]);
        check('a held Move does not run when its monitor is gone', ran === '[0,[],[]]', ran);
        ran = await unplug(['MoveResizeAsync', [130, 2000, 100, 700, 500], invocation()]);
        check('a held MoveResize does not run when its monitor is gone', ran === '[0,[],[]]', ran);

        monitors.pop();
        service.unexport();
        placer.destroy();
        windows.length = 0;
    }

    // -- WindowPlacer: the requests a window holds for its restore --------------
    //
    // A shortcut, a rule and a MoveResize made while another of them still
    // waits for the window's unmaximize replace that placement: only the
    // newest lands, once, after the restore. A Move or a Resize made then
    // lands after it. Without a restore pending, a request runs at once. A
    // move to a monitor drops the pending requests when they put the window
    // on another monitor, of every kind, and keeps the wait for the restore;
    // those for the same monitor still land, and so does a Resize, which
    // puts the window on no monitor. A request made while the window
    // also owes an answer to a Fullscreen or a Maximize is still newer than
    // the one its restore holds.

    {
        windows.length = 0;
        const placer = new WindowPlacer();
        const rules = new WindowRules(placer);
        rules.enable();
        await sleep(300);
        rules._compile([{ label: 'rules.json', text: '[{"match":{"class":"race"},"tile":"right"}]' }]);
        const service = startService(placer, rules);
        const keybindings = new WindowKeybindings(placer, () => service.applyRulesToAll(() => {}));
        const LEFT = '[[0,0,480,1080]]';
        const RIGHT = '[[1440,0,480,1080]]';
        const win = createWindow({ id: 60, wmClass: 'race' });
        win.map();
        await sleep(100);
        const settle = async () => {
            await sleep(1200);   // past UNMAXIMIZE_SETTLE_MS
            const moves = JSON.stringify(win.moves);
            win.moves.length = 0;
            return moves;
        };
        const maximize = () => {
            win.moves.length = 0;
            win.maximizeFlags = Meta.MaximizeFlags.BOTH;
        };

        maximize();
        service.applyRulesToAll(() => {});
        keybindings.tileWindow('tile-left', win);
        let moves = await settle();
        check('a shortcut after apply-rules replaces the rule\'s pending placement', moves === LEFT, moves);

        maximize();
        keybindings.tileWindow('tile-left', win);
        service.applyRulesToAll(() => {});
        moves = await settle();
        check('apply-rules after a shortcut replaces the shortcut\'s pending placement', moves === RIGHT, moves);

        maximize();
        const applied = invocation();
        service.ApplyRulesAsync([60], applied);
        const moved = invocation();
        service.MoveResizeAsync([60, 100, 100, 700, 500], moved);
        moves = await settle();
        check('MoveResize after ApplyRules replaces the rule\'s pending placement',
            moves === '[[100,100,700,500]]' && moved.reply?.value === null, `${moves} ${showReply(moved)}`);

        maximize();
        keybindings.tileWindow('tile-left', win);
        service.ResizeAsync([60, 640, 360], invocation());
        service.MoveAsync([60, 5, 6], invocation());
        moves = await settle();
        check('a Resize and a Move after a shortcut land after the shortcut\'s pending placement',
            moves === '[[0,0,480,1080],[5,6],[5,6,640,360]]', moves);

        // A move to another monitor waits for the restore too: the older
        // pending placement must not put the window back after it, and a newer
        // request must still wait for the restore in flight.
        monitors.push({ x: 1920, y: 0, width: 1920, height: 1080, scale: 1 });
        const workareaFor = workspace.get_work_area_for_monitor;
        workspace.get_work_area_for_monitor = index => ({ ...monitors[index] });
        const toMonitor0 = () => {
            win.monitor = 0;
            win.monitorMoves = undefined;
        };
        const showMonitorMoves = () => `monitor moves ${JSON.stringify(win.monitorMoves)}`;

        maximize();
        keybindings.tileWindow('tile-left', win);
        const movedToMonitor = service.MoveToMonitor(60, 1);
        const waitKept = placer.awaitsAnswer(win);
        moves = await settle();
        check('MoveToMonitor drops the shortcut\'s pending placement, and its wait for the restore stays',
            movedToMonitor && waitKept && JSON.stringify(win.monitorMoves) === '[1]' && moves === '[]',
            `wait kept ${waitKept}, ${showMonitorMoves()}, moves ${moves}`);
        toMonitor0();

        maximize();
        keybindings.tileWindow('tile-left', win);
        service.MoveToMonitor(60, 1);
        service.MoveResizeAsync([60, 2000, 100, 800, 600], invocation());
        const earlyMoves = JSON.stringify(win.moves);
        moves = await settle();
        check('a frame request right after MoveToMonitor still waits for the restore',
            earlyMoves === '[]' && moves === '[[2000,100,800,600]]', `before the restore ${earlyMoves}, after ${moves}`);
        toMonitor0();

        maximize();
        keybindings.tileWindow('tile-left', win);
        service.MoveToMonitor(60, 0);
        moves = await settle();
        check('MoveToMonitor to the window\'s own monitor keeps the pending placement for that monitor',
            JSON.stringify(win.monitorMoves) === '[0]' && moves === LEFT, `${showMonitorMoves()}, moves ${moves}`);
        toMonitor0();

        maximize();
        keybindings.tileWindow('tile-left', win);
        service.MoveResizeAsync([60, 2000, 100, 800, 600], invocation());
        service.MoveToMonitor(60, 0);
        moves = await settle();
        check('MoveToMonitor to the window\'s own monitor drops a pending MoveResize to another monitor',
            JSON.stringify(win.monitorMoves) === '[0]' && moves === '[]', `${showMonitorMoves()}, moves ${moves}`);
        toMonitor0();

        // A Resize puts the window on no monitor, so it outlives the request
        // that the move drops, and runs where the window is then.
        maximize();
        keybindings.tileWindow('tile-left', win);
        service.MoveResizeAsync([60, 2000, 100, 800, 600], invocation());
        service.ResizeAsync([60, 640, 360], invocation());
        service.MoveToMonitor(60, 0);
        moves = await settle();
        check('MoveToMonitor to the window\'s own monitor keeps the Resize made after a MoveResize it drops',
            JSON.stringify(win.monitorMoves) === '[0]' && moves === '[[0,0,640,360]]',
            `${showMonitorMoves()}, moves ${moves}`);
        toMonitor0();

        maximize();
        keybindings.tileWindow('tile-left', win);
        service.ResizeAsync([60, 800, 450], invocation());
        service.MoveToMonitor(60, 1);
        moves = await settle();
        check('MoveToMonitor to another monitor keeps the Resize made after a shortcut it drops',
            JSON.stringify(win.monitorMoves) === '[1]' && moves === '[[1920,0,800,450]]',
            `${showMonitorMoves()}, moves ${moves}`);
        toMonitor0();

        maximize();
        keybindings.tileWindow('tile-left', win);
        service.MoveResizeAsync([60, 2000, 100, 800, 600], invocation());
        service.ResizeAsync([60, 640, 360], invocation());
        service.MoveToMonitor(60, 1);
        moves = await settle();
        check('MoveToMonitor keeps a pending MoveResize to that monitor and the Resize made after it',
            JSON.stringify(win.monitorMoves) === '[1]' && moves === '[[2000,100,800,600],[2000,100,640,360]]',
            `${showMonitorMoves()}, moves ${moves}`);
        toMonitor0();

        maximize();
        keybindings.tileWindow('tile-left', win);
        service.MoveResizeAsync([60, 2000, 100, 800, 600], invocation());
        service.MoveAsync([60, 5, 6], invocation());
        service.MoveToMonitor(60, 0);
        moves = await settle();
        check('MoveToMonitor keeps a pending Move to that monitor made after a MoveResize to another one',
            moves === '[[2000,100,800,600],[5,6]]', `${showMonitorMoves()}, moves ${moves}`);
        toMonitor0();

        maximize();
        service.applyRulesToAll(() => {});
        service.MoveToMonitor(60, 1);
        moves = await settle();
        check('MoveToMonitor drops a pending rule tile too',
            JSON.stringify(win.monitorMoves) === '[1]' && moves === '[]', `${showMonitorMoves()}, moves ${moves}`);
        toMonitor0();

        // From mutter 49.1 on, move_to_monitor() puts a hidden window at the
        // origin of the workarea, also on the monitor it is on already.
        win.minimize();
        const movedToOwnMonitor = service.MoveToMonitor(60, 0);
        check('MoveToMonitor to its own monitor leaves a minimized window where it is',
            movedToOwnMonitor && win.monitorMoves === undefined, `reply ${movedToOwnMonitor}, ${showMonitorMoves()}`);
        toMonitor0();
        service.MoveToMonitor(60, 1);
        check('MoveToMonitor still moves a minimized window to another monitor',
            JSON.stringify(win.monitorMoves) === '[1]', showMonitorMoves());
        toMonitor0();
        rules._compile([{ label: 'rules.json', text: '[{"match":{"class":"race"},"monitor":0}]' }]);
        const appliedToMinimized = invocation();
        service.ApplyRulesAsync([60], appliedToMinimized);
        check('a rule\'s monitor leaves a minimized window on that monitor where it is',
            showReply(appliedToMinimized) === '{"value":[1]}' && win.monitorMoves === undefined,
            `${showReply(appliedToMinimized)}, ${showMonitorMoves()}`);
        toMonitor0();
        win.minimized = false;
        win.hidden = false;

        rules._compile([{ label: 'rules.json', text: '[{"match":{"class":"race"},"monitor":1}]' }]);
        maximize();
        keybindings.tileWindow('tile-left', win);
        service.applyRulesToAll(() => {});
        moves = await settle();
        check('a rule\'s monitor drops the shortcut\'s pending placement',
            JSON.stringify(win.monitorMoves) === '[1]' && moves === '[]', `${showMonitorMoves()}, moves ${moves}`);
        toMonitor0();

        rules._compile([{ label: 'rules.json', text: '[{"match":{"class":"race"},"monitor":1,"tile":"right"}]' }]);
        maximize();
        keybindings.tileWindow('tile-left', win);
        service.applyRulesToAll(() => {});
        const earlyRuleMoves = JSON.stringify(win.moves);
        moves = await settle();
        check('a rule\'s monitor and tile replace the shortcut\'s pending placement, after the restore',
            earlyRuleMoves === '[]' && JSON.stringify(win.monitorMoves) === '[1]' && moves === '[[3360,0,480,1080]]',
            `before the restore ${earlyRuleMoves}, ${showMonitorMoves()}, after ${moves}`);
        toMonitor0();
        workspace.get_work_area_for_monitor = workareaFor;
        monitors.pop();
        rules._compile([{ label: 'rules.json', text: '[{"match":{"class":"race"},"tile":"right"}]' }]);

        maximize();
        keybindings.tileWindow('tile-left', win);
        win.maximizeFlags = Meta.MaximizeFlags.BOTH;   // maximized again before the restore landed
        keybindings.tileWindow('tile-right', win);
        moves = await settle();
        check('a window maximized again while its restore is pending is restored again',
            win.maximizeFlags === 0 && moves === RIGHT, `flags ${win.maximizeFlags}, ${moves}`);

        maximize();
        keybindings.tileWindow('tile-left', win);
        win.maximizeFlags = Meta.MaximizeFlags.BOTH;   // maximized again, and nothing newer
        moves = await settle();
        check('a window maximized again while its restore is pending stays maximized',
            win.maximizeFlags === Meta.MaximizeFlags.BOTH && moves === '[]', `flags ${win.maximizeFlags}, ${moves}`);
        win.maximizeFlags = 0;

        // A Fullscreen or a Maximize made while the restore is pending starts
        // a wait for its answer. The request the restore holds is older than
        // one made after that, and must not replace it when the restore lands.
        const answerAll = async () => {
            for (let answers = 0; answers < 3; answers++) {
                win.emit('size-changed');
                await sleep(50);
            }
            const ran = JSON.stringify(win.moves);
            win.moves.length = 0;
            return ran;
        };
        maximize();
        keybindings.tileWindow('tile-left', win);
        service.Fullscreen(60);
        service.Unfullscreen(60);
        service.MoveResizeAsync([60, 100, 100, 700, 500], invocation());
        service.MoveAsync([60, 5, 6], invocation());
        moves = await answerAll();
        check('a MoveResize and a Move made while the restore and an answer are pending run, not the shortcut\'s older placement',
            moves === '[[100,100,700,500],[5,6]]' && !placer.awaitsAnswer(win), moves);

        maximize();
        keybindings.tileWindow('tile-left', win);
        service.Maximize(60);
        keybindings.tileWindow('tile-right', win);
        service.Unmaximize(60);
        moves = await answerAll();
        check('a shortcut on a window maximized again by Maximize replaces the placement of the spent restore',
            moves === RIGHT && !placer.awaitsAnswer(win), moves);

        keybindings.tileWindow('tile-left', win);
        check('a request with no restore pending runs at once', JSON.stringify(win.moves) === LEFT,
            JSON.stringify(win.moves));

        service.unexport();
        rules.disable();
        placer.destroy();
        windows.length = 0;
    }

    // -- A fullscreen window gets no frame request -------------------------------
    //
    // Mutter drops a frame request on a fullscreen window. So the geometry
    // methods raise Refused, a shortcut does nothing, and a rule skips its
    // geometry, at the head start too, but still does its other steps.

    {
        windows.length = 0;
        const placer = new WindowPlacer();
        const rules = new WindowRules(placer);
        rules.enable();
        await sleep(300);
        rules._compile([{ label: 'rules.json', text: '[{"match":{"class":"full"},"workspace":0,"tile":"left"}]' }]);
        const service = startService(placer, rules);
        const keybindings = new WindowKeybindings(placer, () => service.applyRulesToAll(() => {}));
        const win = createWindow({ id: 110, wmClass: 'full' });
        win.map();
        await sleep(100);
        win.moves.length = 0;
        win.workspaceMoves = undefined;
        service.Fullscreen(110);
        win.emit('size-changed');   // the fullscreen frame lands
        await sleep(50);

        const calls = [['Move', [110, 5, 5]], ['Resize', [110, 300, 200]], ['MoveResize', [110, 5, 5, 300, 200]]]
            .map(([method, args]) => {
                const call = invocation();
                service[`${method}Async`](args, call);
                return call;
            });
        check('Move, Resize and MoveResize raise Refused on a fullscreen window',
            calls.every(call => call.reply?.error === 'org.gnome.Shell.Extensions.WindowControl.Refused' &&
                call.reply.message.includes('fullscreen')) && win.moves.length === 0,
            `${calls.map(showReply).join(' ')} moves ${JSON.stringify(win.moves)}`);

        win.moves.length = 0;
        keybindings.tileWindow('tile-left', win);
        keybindings.tileWindow('cycle-wide', win);
        check('a shortcut leaves a fullscreen window alone', win.moves.length === 0 && !placer.awaitsAnswer(win),
            JSON.stringify(win.moves));

        win.moves.length = 0;
        const applied = invocation();
        service.ApplyRulesAsync([110], applied);
        await sleep(100);
        check('ApplyRules skips the geometry of a fullscreen window and still does its other steps',
            showReply(applied) === '{"value":[1]}' && win.moves.length === 0 &&
            JSON.stringify(win.workspaceMoves) === '[0]',
            `${showReply(applied)} moves ${JSON.stringify(win.moves)} workspace moves ${JSON.stringify(win.workspaceMoves)}`);

        const early = createWindow({ id: 111, wmClass: 'full' });
        early.make_fullscreen();
        const config = {
            get_is_initial: () => true,
            set_position(x, y) { this.position = [x, y]; },
            set_size(width, height) { this.size = [width, height]; },
        };
        rules._preplace(early, config);
        check('a window fullscreen before its first frame gets no head start',
            config.position === undefined && config.size === undefined,
            `position ${JSON.stringify(config.position)}, size ${JSON.stringify(config.size)}`);

        service.Unfullscreen(110);
        win.emit('size-changed');   // the restored frame lands
        await sleep(50);
        win.moves.length = 0;
        keybindings.tileWindow('tile-left', win);
        check('a shortcut tiles the window again once it has left fullscreen',
            JSON.stringify(win.moves) === '[[0,0,480,1080]]', JSON.stringify(win.moves));

        service.unexport();
        rules.disable();
        placer.destroy();
        windows.length = 0;
    }

    // -- WindowKeybindings: a shortcut that cannot be registered ---------------
    //
    // All or none: the shortcuts registered before it are removed again.

    {
        const realAdd = Main.wm.addKeybinding;
        const realRemove = Main.wm.removeKeybinding;
        const added = [];
        const removed = [];
        Main.wm.addKeybinding = name => {
            if (added.length === 2)
                return Meta.KeyBindingAction.NONE;
            added.push(name);
            return 1;
        };
        Main.wm.removeKeybinding = name => removed.push(name);
        const keybindings = new WindowKeybindings(new WindowPlacer());
        try {
            keybindings.enable(SETTINGS);
        } finally {
            Main.wm.addKeybinding = realAdd;
            Main.wm.removeKeybinding = realRemove;
        }
        check('a failed registration serves no shortcut', !keybindings.registered);
        check('a failed registration removes the shortcuts added before it',
            JSON.stringify(removed) === JSON.stringify(added), `added ${added}, removed ${removed}`);
    }

    // -- WindowKeybindings: the apply-rules shortcut -----------------------------
    //
    // It acts on every open window, so mutter calls it without a focused window.

    {
        const realAdd = Main.wm.addKeybinding;
        const registered = new Map();
        Main.wm.addKeybinding = (name, settings, flags, mode, handler) => {
            registered.set(name, { flags, handler });
            return 1;
        };
        let applied = 0;
        const keybindings = new WindowKeybindings(new WindowPlacer(), () => applied++);
        try {
            keybindings.enable(SETTINGS);
        } finally {
            Main.wm.addKeybinding = realAdd;
        }
        const binding = registered.get('apply-rules');
        check('apply-rules is registered without PER_WINDOW', binding !== undefined &&
            binding.flags === Meta.KeyBindingFlags.IGNORE_AUTOREPEAT, `flags ${binding?.flags}`);
        binding?.handler(display, null);
        check('the apply-rules handler applies the rules once', applied === 1, `${applied} apply(s)`);
        check('the tile shortcuts keep PER_WINDOW',
            (registered.get('tile-left')?.flags & Meta.KeyBindingFlags.PER_WINDOW) !== 0);
        keybindings.disable();
    }

    // -- WindowKeybindings: a key the compiled schema lacks -----------------------
    //
    // A compiled schema left from an older install lacks the newer keys, and
    // GSettings aborts the shell on a key it does not know, so such a key is
    // never handed to addKeybinding.

    {
        const realAdd = Main.wm.addKeybinding;
        const asked = [];
        Main.wm.addKeybinding = name => {
            asked.push(name);
            return 1;
        };
        const keybindings = new WindowKeybindings(new WindowPlacer(), () => {});
        try {
            keybindings.enable({ settings_schema: { has_key: name => name !== 'apply-rules' } });
        } finally {
            Main.wm.addKeybinding = realAdd;
        }
        check('a key the schema lacks never reaches addKeybinding', !asked.includes('apply-rules'),
            `asked ${asked}`);
        check('a key the schema lacks serves no shortcut', !keybindings.registered);
    }

    // -- SourceSet in window-helpers.js -------------------------------------------
    //
    // Each class starts its timeouts and idles in its own SourceSet and clears
    // it in its own teardown.

    {
        const linesBefore = consoleLines.length;
        const sources = new SourceSet();
        const other = new SourceSet();
        let fired = 0;
        const firing = sources.addIdle(() => fired++);
        await sleep(50);
        check('an idle source runs once', fired === 1 && !sourceAlive(firing), `${fired} run(s)`);
        sources.remove(firing);
        sources.remove(0);
        const cancelled = sources.addTimeout(60000, () => fired++);
        sources.remove(cancelled);
        sources.remove(cancelled);
        check('remove() ends a pending source', !sourceAlive(cancelled), `source ${cancelled}`);
        const foreign = other.addTimeout(60000, () => fired++);
        sources.remove(foreign);
        check('remove() leaves a source of another set', sourceAlive(foreign), `source ${foreign}`);
        const left = [sources.addTimeout(60000, () => fired++), sources.addIdle(() => fired++)];
        sources.clear();
        check('clear() ends every pending source of its set', !left.some(sourceAlive),
            `${left.filter(sourceAlive)}`);
        check('clear() leaves the sources of another set', sourceAlive(foreign), `source ${foreign}`);
        sources.clear();
        other.clear();
        await sleep(50);
        check('a removed source never runs', fired === 1, `${fired} run(s)`);
        check('a SourceSet removes no source twice', unknownSourceRemovals(linesBefore) === 0,
            `${unknownSourceRemovals(linesBefore)} removal(s)`);
    }

    // -- enable() when the D-Bus export fails -------------------------------------
    //
    // The shell calls no disable() for an extension whose enable() threw, so the
    // export goes before anything that would outlive it.

    {
        const extension = new WindowControlExtension();
        extension.metadata = { name: 'Window Control', version: 1, 'version-name': '1' };
        extension.getSettings = () => SETTINGS;
        const realExport = WindowControlService.prototype.export;
        WindowControlService.prototype.export = function () {
            this._dbusImpl = {
                export() {
                    throw new Error('an object is already exported at this path');
                },
            };
            realExport.call(this);
        };
        let error = null;
        try {
            extension.enable();
        } catch (e) {
            error = e;
        } finally {
            WindowControlService.prototype.export = realExport;
        }
        check('enable() throws a failed export', error?.message === 'an object is already exported at this path',
            `${error}`);
        check('a failed export leaves no handler on the display', display.handlerCount() === 0,
            `${display.handlerCount()} handler(s)`);
    }

    // -- the keyboard shortcuts follow the lock screen ---------------------------
    //
    // The shell keeps the extension enabled while the screen is locked and can
    // call enable() during a lock. The service stays exported throughout; only
    // the shortcuts go while locked, and the capability reports a failed
    // registration, not the lock.

    {
        const extension = new WindowControlExtension();
        extension.metadata = { name: 'Window Control', version: 1, 'version-name': '1' };
        extension.getSettings = () => SETTINGS;
        const realExport = WindowControlService.prototype.export;
        WindowControlService.prototype.export = function () {
            this._dbusImpl = { export() {}, unexport() {} };
            realExport.call(this);
        };
        const realAdd = Main.wm.addKeybinding;
        const realRemove = Main.wm.removeKeybinding;
        let bound = [];
        let refuse = false;
        const boundHandlers = new Map();
        Main.wm.addKeybinding = (name, settings, flags, mode, handler) => {
            if (refuse)
                return Meta.KeyBindingAction.NONE;
            bound.push(name);
            boundHandlers.set(name, handler);
            return 1;
        };
        Main.wm.removeKeybinding = name => {
            bound = bound.filter(other => other !== name);
        };
        const adds = () => bound.length;
        try {
            extension.enable();
            const service = extension._service;
            // enable() starts the first read of rules.json, so an ApplyRules
            // right after it waits for that read, through the extension's
            // own wiring of the service to WindowRules.
            const wired = invocation();
            service.ApplyRulesAsync([0], wired);
            check('ApplyRules waits for the read in flight at enable()', wired.replies === 0,
                showReply(wired));
            await sleep(300);
            check('ApplyRules answers once the read landed', showReply(wired) === '{"value":[0]}',
                showReply(wired));
            check('enable() while unlocked serves the shortcuts',
                adds() === 11 && service.keybindingsServed, `${adds()} bound`);
            let pressed = 0;
            service.applyRulesToAll = () => pressed++;
            boundHandlers.get('apply-rules')?.(display, null);
            delete service.applyRulesToAll;
            check('the apply-rules press reaches the service through the extension wiring', pressed === 1,
                `${pressed} call(s)`);
            Main.sessionMode.setLocked(true);
            check('the lock removes every shortcut', adds() === 0, `${adds()} bound`);
            check('the lock keeps the keybindings capability', service.keybindingsServed);
            check('the lock keeps the service', extension._service === service && service._dbusImpl !== null);
            Main.sessionMode.setLocked(false);
            check('the unlock registers each shortcut once',
                adds() === 11 && new Set(bound).size === 11, `${adds()} bound`);
            Main.sessionMode.setLocked(true);
            extension.disable();
            extension.enable();
            check('enable() while locked registers no shortcut', adds() === 0, `${adds()} bound`);
            Main.sessionMode.setLocked(false);
            check('the unlock after enable() while locked serves the shortcuts',
                adds() === 11 && extension._service.keybindingsServed, `${adds()} bound`);
            // A shortcut on a maximized window leaves a placement pending
            // until the unmaximize lands; disable() must cancel it.
            const maximized = createWindow({ id: 90, wmClass: 'K', maximizeFlags: Meta.MaximizeFlags.BOTH });
            maximized.map();
            extension._keybindings.tileWindow('tile-left', maximized);
            const pendingSources = [extension._placer._answers.get(maximized)?.timeoutId].filter(Boolean);
            check('a shortcut on a maximized window leaves a placement pending', pendingSources.length > 0,
                `${pendingSources.length} source(s)`);
            // Each owner clears its own SourceSet in its own teardown: a source
            // that only clear() ends must be gone after disable().
            const owners = {
                placer: extension._placer, rules: extension._rules,
                overlays: extension._rules._overlays, service: extension._service,
            };
            const ownerSources = Object.entries(owners).map(
                ([name, owner]) => [name, owner._sources.addTimeout(60000, () => {})]);
            const linesBeforeExtensionDisable = consoleLines.length;
            extension.disable();
            const leftOver = ownerSources.filter(([, id]) => sourceAlive(id));
            check('disable() leaves no pending source in any owner', leftOver.length === 0,
                leftOver.map(([name]) => name).join(', '));
            check('disable() removes no source twice', unknownSourceRemovals(linesBeforeExtensionDisable) === 0,
                `${unknownSourceRemovals(linesBeforeExtensionDisable)} removal(s)`);
            check('disable() leaves no sessionMode handler', Main.sessionMode.handlerCount() === 0,
                `${Main.sessionMode.handlerCount()} handler(s)`);
            check('disable() leaves no shortcut', adds() === 0, `${adds()} bound`);
            check('disable() leaves no handler on a window with a pending placement',
                maximized.handlerCount() === 0, `${maximized.handlerCount()} handler(s)`);
            check('extension disable() ends the sources of a wait for a restore', !pendingSources.some(sourceAlive),
                `${pendingSources.filter(sourceAlive)}`);
            await sleep(1200);   // past UNMAXIMIZE_SETTLE_MS
            check('a placement cancelled by disable() never lands', maximized.moves.length === 0,
                JSON.stringify(maximized.moves));
            windows.length = 0;

            refuse = true;
            extension.enable();
            check('a failed registration drops the keybindings capability',
                adds() === 0 && !extension._service.keybindingsServed, `${adds()} bound`);
            refuse = false;
            Main.sessionMode.setLocked(true);
            Main.sessionMode.setLocked(false);
            check('the unlock does not retry a failed registration',
                adds() === 0 && !extension._service.keybindingsServed, `${adds()} bound`);
            extension.disable();
        } finally {
            if (extension._service)
                extension.disable();
            Main.sessionMode.isLocked = false;
            WindowControlService.prototype.export = realExport;
            Main.wm.addKeybinding = realAdd;
            Main.wm.removeKeybinding = realRemove;
        }
    }

    // -- the top-bar icon ----------------------------------------------------------
    //
    // Off by default; the show-indicator setting adds and removes it while the
    // extension runs. Like the shortcuts, it goes while the screen is locked.
    // Its menu switches the placement of new windows, applies the rules again
    // and says in an OSD what the run did, hands a rule made from the focused
    // window to the preferences window, tiles the focused window, and names
    // the rules files whose rules are off.

    {
        const extension = new WindowControlExtension();
        extension.metadata = { name: 'Window Control', version: 1, 'version-name': '1' };
        extension.uuid = 'window-control@test';
        extension.getSettings = () => SETTINGS;
        let preferencesOpened = 0;
        Object.getPrototypeOf(WindowControlExtension.prototype).openPreferences = () => preferencesOpened++;
        const realExport = WindowControlService.prototype.export;
        WindowControlService.prototype.export = function () {
            this._dbusImpl = { export() {}, unexport() {} };
            realExport.call(this);
        };
        const shown = () => Main.panel.statusArea[extension.uuid];
        const handlerCount = SETTINGS.handlers.size;
        SETTINGS.values['tile-top-left'] = ['<Super><Control>KP_Home'];
        SETTINGS.values['apply-rules'] = ['<Super><Control>KP_Multiply'];
        try {
            extension.enable();
            await sleep(300);
            check('the icon is off by default', shown() === undefined);
            SETTINGS.set('show-indicator', true);
            const button = shown();
            check('turning the setting on adds the icon', button !== undefined);
            const [icon, badge] = button?.children[0]?.children ?? [];
            const iconFile = icon?.gicon?.get_file();
            check('the icon is the symbolic icon the extension ships',
                iconFile?.get_path() === `${EXT}/icons/window-control-symbolic.svg` &&
                GLib.file_test(iconFile.get_path(), GLib.FileTest.IS_REGULAR), iconFile?.get_path());
            const menuItems = () => shown()?.menu.items ?? [];
            const visibleLabels = () => menuItems().filter(item => item.visible).map(item =>
                item.label?.text ?? item.children?.[1]?.children.map(label => label.text).join(' / ') ?? '---');
            check('the menu holds the switch, the actions, a separator and Settings',
                JSON.stringify(visibleLabels()) === JSON.stringify(['Place New Windows', 'Apply Rules Again',
                    'Add Rule for Focused Window…', 'Tile Focused Window', '---', 'Settings']),
                JSON.stringify(visibleLabels()));
            check('the icon has no warning dot while every rules file loads', badge?.visible === false);
            const itemLabelled = text => menuItems().find(item => item.label?.text === text);
            const hintOf = item => item?.children.find(child => child.x_expand)?.text;

            // The switch and the place-new-windows setting follow each other,
            // and the setting turns the rules for new windows on and off.
            const placeSwitch = itemLabelled('Place New Windows');
            check('the switch shows the setting', placeSwitch?.state === true);
            placeSwitch?.toggle();
            check('turning the switch off turns the setting and the placement of new windows off',
                SETTINGS.values['place-new-windows'] === false && extension._rules._placeNewWindows === false);
            SETTINGS.set('place-new-windows', true);
            check('the setting turned on elsewhere turns the switch and the placement on',
                placeSwitch?.state === true && extension._rules._placeNewWindows === true);

            // Each time the menu opens: the focused window decides what the
            // window items may do, and the hints show the current shortcuts.
            const addRule = itemLabelled('Add Rule for Focused Window…');
            const tileItem = itemLabelled('Tile Focused Window');
            const tileItems = tileItem?.menu.items ?? [];
            display.focus_window = null;
            shown().menu.open();
            check('with no focused window the window items are off',
                addRule?.sensitive === false && tileItem?.sensitive === false);
            check('Apply Rules Again shows its shortcut',
                hintOf(itemLabelled('Apply Rules Again')) === 'Super+Ctrl+KP *',
                JSON.stringify(hintOf(itemLabelled('Apply Rules Again'))));
            check('the submenu lists the tile shortcuts with their names, in numpad order',
                JSON.stringify(tileItems.map(item => item.label.text)) === JSON.stringify(['Top Left', 'Top Center',
                    'Top Right', 'Left', 'Center', 'Right', 'Bottom Left', 'Bottom Center', 'Bottom Right',
                    'Wide Right, Then Wide Left']), JSON.stringify(tileItems.map(item => item.label.text)));
            check('a tile item shows its shortcut, and an unbound one shows none',
                hintOf(tileItems[0]) === 'Super+Ctrl+KP 7' && hintOf(tileItems[1]) === '',
                JSON.stringify(tileItems.slice(0, 2).map(hintOf)));
            SETTINGS.values['tile-top-left'] = ['<Super>KP_Home'];
            shown().menu.open();
            check('a shortcut changed while the menu was shut shows at the next open',
                hintOf(tileItems[0]) === 'Super+KP 7', JSON.stringify(hintOf(tileItems[0])));
            const glyphOf = item => item?.children.find(child => child.repaint);
            const filledCells = item => {
                const glyph = glyphOf(item);
                glyph?.repaint();
                return glyph?.drawn?.map(cell => (cell.alpha === 1 ? 1 : 0)).join('');
            };
            check('a tile item draws the 4x2 grid, the cells it fills solid',
                filledCells(tileItems[0]) === '10000000' && filledCells(tileItems[4]) === '01100110' &&
                filledCells(tileItems[9]) === '01110111' && glyphOf(tileItems[0]).disposed === true,
                JSON.stringify([0, 4, 9].map(index => filledCells(tileItems[index]))));

            const target = createWindow({ id: 90, wmClass: 'kitty' });
            target.map();
            display.focus_window = target;
            shown().menu.open();
            check('with a normal window focused the window items are on',
                addRule?.sensitive === true && tileItem?.sensitive === true);
            // The menu's grab leaves GNOME Shell with no focused window.
            display.focus_window = null;
            tileItems[0]?.activate();
            await sleep(50);
            check('a tile item tiles the window focused when the menu opened',
                JSON.stringify(target.moves) === '[[0,0,480,540]]', JSON.stringify(target.moves));
            tileItems[9]?.activate();
            await sleep(50);
            check('the wide item tiles the focused window wide-right first',
                JSON.stringify(target.moves.at(-1)) === '[480,0,1440,1080]', JSON.stringify(target.moves));
            target.frame = { x: 10, y: 20, width: 400, height: 300 };
            addRule?.activate();
            check('Add Rule hands a rule for the window where it is to the preferences window, and opens it',
                SETTINGS.values['pending-rule'] ===
                    '{ "match": { "class": "kitty" }, "place": [10, 20, 400, 300] }' && preferencesOpened === 1,
                `${SETTINGS.values['pending-rule']}, ${preferencesOpened} open(s)`);
            SETTINGS.values['pending-rule'] = '';
            // The window closes while the menu is open.
            windows.length = 0;
            const movesBeforeClose = target.moves.length;
            tileItems[0]?.activate();
            addRule?.activate();
            await sleep(50);
            check('a window that closed while the menu was open gets no tile and no rule',
                target.moves.length === movesBeforeClose && SETTINGS.values['pending-rule'] === '' &&
                preferencesOpened === 1, `${target.moves.length - movesBeforeClose} move(s)`);
            windows.push(target);
            display.focus_window = target;
            target.fullscreen = true;
            shown().menu.open();
            check('a fullscreen window gets neither a rule nor a tile',
                addRule?.sensitive === false && tileItem?.sensitive === false);
            target.fullscreen = false;

            // A menu opened from another menu, or by keyboard, finds no
            // focused window: the most recently used one on the workspace.
            display.focus_window = null;
            display.tabList = [target];
            shown().menu.open();
            check('with no focused window the menu acts on the most recently used window',
                addRule?.sensitive === true && tileItem?.sensitive === true);
            tileItems[3]?.activate();
            await sleep(50);
            check('a tile item then tiles that window',
                JSON.stringify(target.moves.at(-1)) === '[0,0,480,1080]', JSON.stringify(target.moves));
            display.tabList = [];
            display.focus_window = target;

            // Shortcuts that could not be registered are not offered.
            extension._keybindings.disable();
            shown().menu.open();
            check('while the shortcuts are not registered no hint names a key',
                hintOf(itemLabelled('Apply Rules Again')) === '' && hintOf(tileItems[0]) === '');
            extension._syncKeybindings();
            shown().menu.open();
            check('the hints come back with the shortcuts', hintOf(tileItems[0]) === 'Super+KP 7',
                JSON.stringify(hintOf(tileItems[0])));
            target.type = Meta.WindowType.MODAL_DIALOG;
            shown().menu.open();
            check('a dialog gets neither a rule nor a tile',
                addRule?.sensitive === false && tileItem?.sensitive === false);
            target.type = Meta.WindowType.NORMAL;
            target.wmClass = null;
            shown().menu.open();
            check('a window without a WM class gets no rule', addRule?.sensitive === false);
            windows.length = 0;
            display.focus_window = null;

            // The real applyRulesToAll, over a rule set that matches `matched`
            // windows.
            let applied = 0;
            let matched = 3;
            extension._rules.applyRules = () => {
                applied++;
                return matched;
            };
            Main.osdWindowManager.shown = [];
            global.display.currentMonitor = 1;
            itemLabelled('Apply Rules Again')?.activate();
            check('Apply Rules Again applies the rules through the service', applied === 1, `${applied} call(s)`);
            const osd = Main.osdWindowManager.shown;
            check('a run shows the count in an OSD on the monitor of the pointer, with the icon',
                osd.length === 1 && osd[0].label === 'Applied the rules to 3 windows' && osd[0].monitor === 1 &&
                osd[0].gicon === icon.gicon, JSON.stringify(osd.map(({ monitor, label }) => ({ monitor, label }))));
            global.display.currentMonitor = 0;
            check('a run adds nothing to the menu',
                JSON.stringify(visibleLabels()) === JSON.stringify(['Place New Windows', 'Apply Rules Again',
                    'Add Rule for Focused Window…', 'Tile Focused Window', '---', 'Settings']),
                JSON.stringify(visibleLabels()));

            // Below GNOME 49 the OSD call is show(monitorIndex, ...).
            const realShowOne = Main.osdWindowManager.showOne;
            delete Main.osdWindowManager.showOne;
            Main.osdWindowManager.show = (monitor, gicon, label) =>
                Main.osdWindowManager.shown.push({ monitor, gicon, label, below49: true });
            matched = 0;
            itemLabelled('Apply Rules Again')?.activate();
            const oldOsd = Main.osdWindowManager.shown.at(-1);
            check('below GNOME 49 the OSD goes through show(monitorIndex, ...)',
                oldOsd?.below49 === true && oldOsd.monitor === 0 && oldOsd.label === 'No open window matches a rule',
                JSON.stringify(oldOsd?.label));
            delete Main.osdWindowManager.show;
            Main.osdWindowManager.showOne = realShowOne;

            // ApplyRules from wctl or the preferences: no OSD.
            matched = 7;
            const osdCount = Main.osdWindowManager.shown.length;
            extension._service.ApplyRulesAsync([0], invocation());
            await sleep(50);
            check('an ApplyRules call shows no OSD', Main.osdWindowManager.shown.length === osdCount,
                `${Main.osdWindowManager.shown.length - osdCount} OSD(s)`);

            itemLabelled('Settings')?.activate();
            check('Settings opens the preferences window', preferencesOpened === 2, `${preferencesOpened} call(s)`);

            // GNOME Shell shows one preferences window at a time, for all
            // extensions, so an open one is activated. Its title is the
            // extension's name, or an error title when it failed to load.
            const prefsWindow = createWindow({ id: 91, wmClass: 'org.gnome.Shell.Extensions',
                type: Meta.WindowType.MODAL_DIALOG });
            for (const title of ['Window Control', 'Extension Error']) {
                prefsWindow.title = title;
                Main.activated.length = 0;
                itemLabelled('Settings')?.activate();
                check(`Settings activates the open preferences window titled ${title}`,
                    Main.activated.length === 1 && Main.activated[0] === prefsWindow && preferencesOpened === 2,
                    `${Main.activated.length} activation(s), ${preferencesOpened} call(s)`);
            }
            windows.length = 0;

            // A file that does not validate and a file that cannot be read.
            extension._rules._compile([{ label: 'rules.json', text: 'not json' },
                { label: 'rules.d/b.json', text: null }]);
            check('a failed rules file puts a warning dot on the icon, and names it for a screen reader',
                badge?.visible === true && button.accessible_name === 'Window Control, 2 rules files have errors',
                button.accessible_name);
            check('a failed rules file heads the menu with a warning item and a separator',
                JSON.stringify(visibleLabels().slice(0, 3)) === JSON.stringify(
                    ['2 rules files have errors / The rules of rules.json, rules.d/b.json are off', '---',
                        'Place New Windows']),
                JSON.stringify(visibleLabels()));
            menuItems()[0]?.activate();
            check('the warning item opens the preferences window', preferencesOpened === 3,
                `${preferencesOpened} call(s)`);
            matched = 1;
            itemLabelled('Apply Rules Again')?.activate();
            check('the OSD of a run counts the rules files that are off',
                Main.osdWindowManager.shown.at(-1)?.label === 'Applied the rules to 1 window; 2 rules files are off',
                JSON.stringify(Main.osdWindowManager.shown.at(-1)?.label));
            extension._rules._compile([{ label: 'rules.d/b.json', text: '[]' }, { label: 'rules.json', text: '{' }]);
            check('one failed file is named in the warning item',
                visibleLabels()[0] === '1 rules file has errors / The rules of rules.json are off',
                JSON.stringify(visibleLabels()[0]));
            extension._rules._compile(['a', 'b', 'c', 'd', 'e'].map(name =>
                ({ label: `rules.d/${name}.json`, text: null })));
            check('past three failed files the warning item counts the rest',
                visibleLabels()[0] === '5 rules files have errors / ' +
                'The rules of rules.d/a.json, rules.d/b.json, rules.d/c.json and 2 more are off',
                JSON.stringify(visibleLabels()[0]));
            extension._rules._compile([{ label: 'rules.json', text: '[]' }]);
            check('a fixed rules file takes the warning item and the dot away',
                badge?.visible === false && button.accessible_name === 'Window Control' &&
                visibleLabels()[0] === 'Place New Windows', JSON.stringify(visibleLabels()));
            extension._rules._compile([{ label: 'rules.json', text: '{' }]);

            // A run that waits for a read while the screen locks shows no OSD
            // on the lock screen.
            let pending = null;
            extension._service.applyRulesToAll = done => (pending = done);
            itemLabelled('Apply Rules Again')?.activate();
            const lockedButton = shown();
            Main.sessionMode.setLocked(true);
            check('the lock removes the icon', shown() === undefined);
            check('removing the icon disconnects the menu, its items and the setting',
                [lockedButton.menu, ...lockedButton.menu.items, ...tileItems,
                    ...tileItems.flatMap(item => item.children)].every(item =>
                    !item.handlers || item.handlers.every(handler => handler === null)) &&
                SETTINGS.handlers.size === handlerCount + 2,
                `${SETTINGS.handlers.size - handlerCount} settings handler(s)`);
            const osdBeforeLock = Main.osdWindowManager.shown.length;
            pending?.(2);
            check('a run that lands while the screen is locked shows no OSD',
                pending !== null && Main.osdWindowManager.shown.length === osdBeforeLock,
                `${Main.osdWindowManager.shown.length - osdBeforeLock} OSD(s)`);
            delete extension._service.applyRulesToAll;
            Main.sessionMode.setLocked(false);
            check('the unlock adds the icon again', shown() !== undefined);
            check('the icon added again keeps the failed file',
                shown()?.children[0]?.children[1]?.visible === true &&
                visibleLabels()[0] === '1 rules file has errors / The rules of rules.json are off',
                JSON.stringify(visibleLabels()));
            SETTINGS.set('show-indicator', false);
            check('turning the setting off removes the icon', shown() === undefined);
            SETTINGS.set('show-indicator', true);
            extension.disable();
            check('disable() removes the icon', shown() === undefined);
            check('disable() leaves no settings handler', SETTINGS.handlers.size === handlerCount,
                `${SETTINGS.handlers.size - handlerCount} left`);

            // The schema of version 29: no place-new-windows and no
            // pending-rule. No switch, and no rule from the focused window.
            SETTINGS.keys = ['show-indicator', 'tile-top-left', 'tile-top-center', 'tile-top-right', 'tile-left',
                'tile-center', 'tile-right', 'tile-bottom-left', 'tile-bottom-center', 'tile-bottom-right',
                'cycle-wide', 'apply-rules'];
            const oldTarget = createWindow({ id: 91, wmClass: 'kitty' });
            oldTarget.map();
            display.focus_window = oldTarget;
            extension.enable();
            shown()?.menu.open();
            check('a schema without the new keys shows the menu without the switch, and no rule item works',
                visibleLabels()[0] === 'Apply Rules Again' &&
                itemLabelled('Add Rule for Focused Window…')?.sensitive === false &&
                extension._rules._placeNewWindows === true, JSON.stringify(visibleLabels()));
            extension.disable();
            windows.length = 0;
            display.focus_window = null;

            // The schema of version 23: the tile shortcut keys, no apply-rules
            // and no show-indicator.
            SETTINGS.keys = ['tile-top-left', 'tile-top-center', 'tile-top-right', 'tile-left', 'tile-center',
                'tile-right', 'tile-bottom-left', 'tile-bottom-center', 'tile-bottom-right', 'cycle-wide'];
            SETTINGS.values['show-indicator'] = true;
            extension.enable();
            check('a schema without show-indicator shows no icon and does not throw', shown() === undefined);
            extension.disable();
        } finally {
            if (extension._service)
                extension.disable();
            SETTINGS.keys = null;
            SETTINGS.values['show-indicator'] = false;
            delete SETTINGS.values['tile-top-left'];
            delete SETTINGS.values['apply-rules'];
            Main.sessionMode.isLocked = false;
            WindowControlService.prototype.export = realExport;
        }
    }

    // -- WindowRules: a window that is not NORMAL when shown ----------------------
    //
    // It gets the grace period an unmatched NORMAL window gets: a retype to
    // NORMAL within it gets the rule, one after it does not.

    {
        const configDir = `${SCRATCH}/config/gnome-window-control`;
        GLib.mkdir_with_parents(configDir, 0o755);
        // The first load finds no file, and the write after it reloads. A load
        // runs at every enable() and a reload after every save and every
        // `wctl rules add`, so neither may leave a notice-level journal line
        // (REVIEWING.md).
        const rules = new WindowRules(new WindowPlacer());
        const linesBeforeLoad = consoleLines.length;
        rules.enable();
        await sleep(300);
        write(`${configDir}/rules.json`, '[{"match":{"class":"app"},"tile":"left"}]');
        await sleep(300);
        check('rules.json is loaded', rules._rules.length === 1, `${rules._rules.length} rule(s)`);
        const loads = consoleLines.slice(linesBeforeLoad).map(line => line.message)
            .filter(message => message.includes('no rules.json') || message.includes('rule(s) loaded'));
        check('the load found no file and the reload found the rule', loads.length === 3 &&
            loads[0].includes('no rules.json') && loads[1].includes('0 rule(s) loaded') &&
            loads[2].includes('1 rule(s) loaded'), JSON.stringify(loads));
        check('loading and reloading rules.json log nothing at notice level',
            noticesSince(linesBeforeLoad).length === 0, JSON.stringify(noticesSince(linesBeforeLoad)));
        const early = createWindow({ id: 4, wmClass: 'app', type: Meta.WindowType.MODAL_DIALOG });
        const late = createWindow({ id: 5, wmClass: 'app', type: Meta.WindowType.MODAL_DIALOG });
        early.map();
        late.map();
        await sleep(500);
        const earlyGraceId = rules._tracked.get(early)?.graceId ?? 0;
        early.type = Meta.WindowType.NORMAL;
        early.emit('notify::window-type');
        check('a match within the grace period ends the grace timer', earlyGraceId !== 0 &&
            !sourceAlive(earlyGraceId), `source ${earlyGraceId}`);
        await sleep(2000);   // 2.5 s after shown, past LATE_IDENTITY_GRACE_MS
        check('a retype to NORMAL within the grace period gets the rule',
            JSON.stringify(early.moves) === '[[0,0,480,1080]]', JSON.stringify(early.moves));
        check('a dialog is untracked after the grace period',
            !rules._tracked.has(late) && late.handlerCount() === 0, `${late.handlerCount()} handler(s)`);
        late.type = Meta.WindowType.NORMAL;
        late.emit('notify::window-type');
        await sleep(200);
        check('a retype to NORMAL after the grace period moves nothing', late.moves.length === 0,
            JSON.stringify(late.moves));
        // After a main loop that was blocked past the grace period, the grace
        // timer and the apply idle are ready together, and GLib dispatches the
        // one attached first, the grace timer, first. So the next timeout fires
        // here before the idle runs: the grace timer when the match left it
        // armed, else the one below.
        const edge = createWindow({ id: 7, wmClass: 'app', type: Meta.WindowType.MODAL_DIALOG });
        edge.map();
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2100, () => GLib.SOURCE_REMOVE);   // past LATE_IDENTITY_GRACE_MS
        edge.type = Meta.WindowType.NORMAL;
        edge.emit('notify::window-type');
        fireNextTimeout();
        await sleep(200);
        check('a retype in the iteration the grace timer is due gets the rule',
            JSON.stringify(edge.moves) === '[[0,0,480,1080]]', JSON.stringify(edge.moves));
        const pending = createWindow({ id: 6, wmClass: 'app', type: Meta.WindowType.MODAL_DIALOG });
        pending.map();
        const graceId = rules._tracked.get(pending)?.graceId ?? 0;
        check('a shown dialog arms the grace timer', sourceAlive(graceId), `source ${graceId}`);
        const linesBeforeDisable = consoleLines.length;
        rules.disable();
        check('WindowRules.disable() leaves no handler on the display', display.handlerCount() === 0,
            `${display.handlerCount()} handler(s)`);
        check('WindowRules.disable() leaves no grace timer', !sourceAlive(graceId), `source ${graceId}`);
        check('WindowRules.disable() removes no source twice', unknownSourceRemovals(linesBeforeDisable) === 0,
            `${unknownSourceRemovals(linesBeforeDisable)} removal(s)`);
    }

    // -- WindowRules: the place-new-windows switch ---------------------------------
    //
    // Off, a new window is not tracked and gets no rule, and a window still
    // being evaluated stops; applying the rules again still places the open
    // windows. On again, the next new window gets its rule.

    {
        windows.length = 0;
        write(`${SCRATCH}/config/gnome-window-control/rules.json`, '[{"match":{"class":"app"},"tile":"left"}]');
        const rules = new WindowRules(new WindowPlacer());
        rules.enable();
        await sleep(300);
        const LEFT = '[[0,0,480,1080]]';
        const unmatched = createWindow({ id: 30, wmClass: 'other' });
        unmatched.map();
        check('an unmatched window is evaluated while placement is on', rules._tracked.has(unmatched));
        rules.setPlaceNewWindows(false);
        check('switching placement off stops the evaluation and the watch for new windows',
            !rules._tracked.has(unmatched) && unmatched.handlerCount() === 0 && display.handlerCount() === 0,
            `${display.handlerCount()} display handler(s)`);
        const off = createWindow({ id: 31, wmClass: 'app' });
        off.map();
        await sleep(200);
        check('a window that opens while placement is off gets no rule',
            off.moves.length === 0 && !rules._tracked.has(off), JSON.stringify(off.moves));
        const applied = rules.applyRules(null, () => false);
        await sleep(100);
        check('applying the rules again places the window while placement is off',
            applied === 1 && JSON.stringify(off.moves) === LEFT, `${applied}: ${JSON.stringify(off.moves)}`);
        rules.setPlaceNewWindows(true);
        const on = createWindow({ id: 32, wmClass: 'app' });
        on.map();
        await sleep(200);
        check('a window that opens after placement is on again gets its rule',
            JSON.stringify(on.moves) === LEFT, JSON.stringify(on.moves));
        rules.disable();
        windows.length = 0;
    }

    // -- WindowRules: an X11 window ------------------------------------------------
    //
    // An X11 window is not hidden when it is created, and mutter places it
    // after that without a 'shown'. Its rule waits for the first frame of its
    // actor. Mutter can destroy the actor before 'unmanaged', and a destroyed
    // actor takes no disconnect.

    {
        windows.length = 0;
        const rules = new WindowRules(new WindowPlacer());
        rules.enable();
        await sleep(300);
        rules._compile([{ label: 'rules.json', text: '[{"match":{"class":"xapp"},"tile":"left"}]' }]);
        const x11Window = id => {
            const win = new FakeWindow({ id, wmClass: 'xapp' });
            Object.assign(win, { clientType: Meta.WindowClientType.X11, hidden: false, actor: new Emitter() });
            windows.push(win);
            display.emit('window-created', win);
            return win;
        };

        const xterm = x11Window(80);
        await sleep(100);
        check('an X11 window gets no rule before its first frame', xterm.moves.length === 0,
            JSON.stringify(xterm.moves));
        xterm.actor.emit('first-frame');
        await sleep(100);
        check('an X11 window gets its rule after its first frame',
            JSON.stringify(xterm.moves) === '[[0,0,480,1080]]', JSON.stringify(xterm.moves));
        check('a placed X11 window keeps no handler', xterm.handlerCount() === 0 && xterm.actor.handlerCount() === 0,
            `${xterm.handlerCount()} on the window, ${xterm.actor.handlerCount()} on the actor`);

        const closed = x11Window(81);
        closed.actor.emit('destroy');
        closed.actor.disconnect = () => {
            throw new Error('disconnect on a destroyed actor');
        };
        let closeError = null;
        try {
            closed.emit('unmanaged');
        } catch (e) {
            closeError = e;
        }
        check('an X11 window whose actor went first is untracked without a disconnect on the actor',
            closeError === null && !rules._tracked.has(closed) && closed.handlerCount() === 0,
            `${closeError?.message}, ${closed.handlerCount()} handler(s)`);

        const waiting = x11Window(82);
        rules.disable();
        check('WindowRules.disable() leaves no handler on an X11 window that waits for its first frame',
            waiting.handlerCount() === 0 && waiting.actor.handlerCount() === 0,
            `${waiting.handlerCount()} on the window, ${waiting.actor.handlerCount()} on the actor`);
        windows.length = 0;
    }

    // -- WindowRules: a config directory that cannot be watched -------------------
    //
    // monitor_directory() throws when the user has no inotify instance left
    // (fs.inotify.max_user_instances), so the stub does. The failure is
    // logged, the file is still read once, and disable() has no monitor to
    // undo.

    {
        const configDir = `${SCRATCH}/config/gnome-window-control`;
        GLib.mkdir_with_parents(configDir, 0o755);
        const rulesPath = `${configDir}/rules.json`;
        write(rulesPath, '[{"match":{"class":"app"},"tile":"left"}]');
        const realMonitor = Gio.File.prototype.monitor_directory;
        Gio.File.prototype.monitor_directory = () => {
            throw new GLib.Error(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_SUPPORTED, 'no watch here');
        };
        const rules = new WindowRules(new WindowPlacer());
        const linesBeforeEnable = consoleLines.length;
        let error = null;
        try {
            rules.enable();
        } catch (e) {
            error = e;
        } finally {
            Gio.File.prototype.monitor_directory = realMonitor;
        }
        check('enable() survives a directory it cannot watch', error === null, `${error}`);
        await sleep(300);
        check('an unwatched rules.json is still read once', rules._rules.length === 1,
            `${rules._rules.length} rule(s)`);
        const failures = consoleLines.slice(linesBeforeEnable)
            .filter(line => line.message.includes('cannot watch'));
        check('the watch failure is logged at error level', failures.length === 1 &&
            failures[0].level === GLib.LogLevelFlags.LEVEL_CRITICAL, JSON.stringify(failures));
        check('a failed watch keeps no monitor', rules._fileWatch._monitor === null, `${rules._fileWatch._monitor}`);
        write(rulesPath, '[{"match":{"class":"app"},"tile":"left"},{"match":{"class":"b"},"tile":"right"}]');
        await sleep(300);
        check('an unwatched rules.json is not read again after a write', rules._rules.length === 1,
            `${rules._rules.length} rule(s)`);
        const linesBeforeDisable = consoleLines.length;
        error = null;
        try {
            rules.disable();
        } catch (e) {
            error = e;
        }
        check('disable() after a failed watch throws nothing', error === null, `${error}`);
        check('disable() after a failed watch leaves no handler on the display',
            display.handlerCount() === 0, `${display.handlerCount()} handler(s)`);
        check('disable() after a failed watch removes no source twice',
            unknownSourceRemovals(linesBeforeDisable) === 0,
            `${unknownSourceRemovals(linesBeforeDisable)} removal(s)`);
    }

    // -- WindowRules: overlay windows -------------------------------------------
    //
    // An overlay rule takes the windows already open when the file loads, and
    // new ones as they are shown. An overlay is minimized once the focus has
    // stayed on another window for the grace period, and at once when the
    // overview opens; its own dialog, a focus that comes back in time, and no
    // focused window at all leave it. A load without the rule, 'unmanaged' and
    // disable() each undo all of it.

    {
        windows.length = 0;
        const configDir = `${SCRATCH}/config/gnome-window-control`;
        const rulesPath = `${configDir}/rules.json`;
        const OVERLAY_RULES = '[{"match":{"class":"term"},"overlay":true},{"match":{"class":"app"},"tile":"left"}]';
        write(rulesPath, OVERLAY_RULES);
        const open = createWindow({ id: 20, wmClass: 'term' });
        open.map();
        const pinned = createWindow({ id: 21, wmClass: 'term' });
        pinned.above = true;
        pinned.map();
        const other = createWindow({ id: 22, wmClass: 'app' });
        other.map();
        const rules = new WindowRules(new WindowPlacer());
        rules.enable();
        await sleep(300);
        const overlays = rules._overlays;
        const grace = win => overlays._windows.get(win)?.graceId ?? 0;
        const isOverlay = win => overlays._windows.has(win) && win.skip_taskbar === true;
        const restore = win => {
            win.minimized = false;
            win.hidden = false;
        };

        check('an overlay rule takes a window open before the load', isOverlay(open) && open.above,
            `above ${open.above}, skip_taskbar ${open.skip_taskbar}`);
        check('a window another rule matches is no overlay',
            !overlays._windows.has(other) && !Object.hasOwn(other, 'skip_taskbar') && !other.above);
        check('the focus and the overview are watched while there is an overlay',
            overlays._focusId !== 0 && Main.overview.handlerCount() === 1,
            `focus ${overlays._focusId}, overview ${Main.overview.handlerCount()} handler(s)`);

        focus(open);
        focus(other);
        check('a focus change does not hide the overlay at once', !open.minimized);
        check('a focus change to another window arms the grace timer', sourceAlive(grace(open)),
            `source ${grace(open)}`);
        await sleep(400);
        check('an overlay is hidden once the focus stayed on another window', open.minimized);

        restore(open);
        focus(open);
        const clipboard = createWindow({ id: 23, wmClass: 'wl-clipboard' });
        focus(clipboard);
        await sleep(100);
        focus(open);
        check('a focus that comes back within the grace period ends the grace timer',
            grace(open) === 0, `source ${grace(open)}`);
        await sleep(300);
        check('a focus that comes back within the grace period keeps the overlay', !open.minimized);

        const dialog = createWindow({ id: 24, wmClass: 'term', type: Meta.WindowType.MODAL_DIALOG });
        dialog.transientFor = open;
        focus(dialog);
        await sleep(400);
        check("the overlay's own dialog keeps the overlay", !open.minimized && grace(open) === 0,
            `minimized ${open.minimized}, source ${grace(open)}`);

        focus(null);
        await sleep(400);
        check('no focused window keeps the overlay', !open.minimized && grace(open) === 0,
            `minimized ${open.minimized}, source ${grace(open)}`);

        focus(other);
        focus(null);
        await sleep(400);
        check('a focus gone to no window when the grace period ends keeps the overlay', !open.minimized);

        // `pinned` was hidden by an earlier focus loss; shown again, it is the
        // overlay without the focus that the overview must hide.
        restore(pinned);
        focus(open);
        Main.overview.emit('showing');
        check('an overview gesture that may still be cancelled hides no overlay',
            !open.minimized && !pinned.minimized);
        Main.overview.emit('shown');
        check('an open overview hides an overlay at once', open.minimized);
        check('an open overview hides an overlay that was not focused', pinned.minimized);

        restore(open);
        open.onActiveWorkspace = false;
        focus(other);
        check('an overlay on another workspace arms no grace timer', grace(open) === 0,
            `source ${grace(open)}`);
        open.onActiveWorkspace = true;
        focus(open);
        focus(other);
        open.onActiveWorkspace = false;
        focus(clipboard);
        check('a pending hide ends when the overlay goes to another workspace', grace(open) === 0,
            `source ${grace(open)}`);
        await sleep(400);
        check('an overlay moved to another workspace is not hidden by an earlier focus change',
            !open.minimized);
        open.onActiveWorkspace = true;

        restore(open);
        open.minimizable = false;
        focus(open);
        focus(other);
        const linesBeforeRefusal = consoleLines.length;
        await sleep(400);
        check('an overlay mutter cannot minimize is not logged as hidden', !open.minimized &&
            consoleLines.slice(linesBeforeRefusal).some(line => line.message.endsWith('cannot be minimized, left shown')) &&
            !consoleLines.slice(linesBeforeRefusal).some(line => line.message.includes('hidden,')));
        open.minimizable = true;

        const notifies = [];
        const late = createWindow({ id: 26, wmClass: 'term' });
        late.connect('notify::skip-taskbar', () => notifies.push(late.skip_taskbar === true));
        late.map();
        rules._compile([{ label: 'rules.json', text: '[{"match":{"class":"app"},"tile":"left"}]' }]);
        await sleep(100);
        check('a load between the match and the apply makes no overlay from the rule it dropped',
            !overlays._windows.has(late) && !late.above);
        rules._compile([{ label: 'rules.json', text: OVERLAY_RULES }]);
        check('both JS names of skip-taskbar read true on an overlay',
            late.skip_taskbar === true && late.skipTaskbar === true);
        check('becoming an overlay emits no notify::skip-taskbar', notifies.length === 0,
            JSON.stringify(notifies));
        late.make_above();
        late.unmake_above();
        late.make_above();
        rules._compile([{ label: 'rules.json', text: '[{"match":{"class":"app"},"tile":"left"}]' }]);
        check('a release emits no notify::skip-taskbar and removes both overrides', notifies.length === 0 &&
            !Object.hasOwn(late, 'skip_taskbar') && !Object.hasOwn(late, 'skipTaskbar'),
            JSON.stringify(notifies));
        check('a release keeps an above the user set again after the overlay set its own', late.above);
        rules._compile([{ label: 'rules.json', text: OVERLAY_RULES }]);

        // A load while a matching window is not shown yet: it becomes an
        // overlay when its rule is applied, not before, so no focus change can
        // minimize a window that was never on screen.
        const launching = createWindow({ id: 27, wmClass: 'term' });
        rules._compile([{ label: 'rules.json', text: OVERLAY_RULES }]);
        focus(other);
        await sleep(400);
        check('a load makes no overlay of a window mutter has not shown',
            !overlays._windows.has(launching) && !launching.minimized);
        launching.map();
        await sleep(100);
        check('that window becomes an overlay once shown', isOverlay(launching));
        launching.emit('unmanaged');

        // The same for a window created while no rule watched for new ones,
        // so nothing recorded its map: its state shows it is not shown yet.
        rules._compile([{ label: 'rules.json', text: '[]' }]);
        const untracked = createWindow({ id: 35, wmClass: 'term' });
        rules._compile([{ label: 'rules.json', text: OVERLAY_RULES }]);
        focus(other);
        await sleep(400);
        check('a load makes no overlay of an untracked window mutter has not shown',
            !rules._tracked.has(untracked) && !overlays._windows.has(untracked) && !untracked.minimized);
        untracked.map();
        rules._compile([{ label: 'rules.json', text: OVERLAY_RULES }]);
        check('that window becomes an overlay at the next load once shown', isOverlay(untracked));
        untracked.emit('unmanaged');

        const fresh = createWindow({ id: 25, wmClass: 'term' });
        fresh.map();
        await sleep(100);
        check('an overlay rule takes a new window once it is shown', isOverlay(fresh) && fresh.above);

        fresh.emit('unmanaged');
        check("'unmanaged' releases the overlay", !overlays._windows.has(fresh) &&
            !Object.hasOwn(fresh, 'skip_taskbar') && fresh.handlerCount() === 0,
            `${fresh.handlerCount()} handler(s)`);

        restore(open);
        focus(open);
        focus(other);
        const pendingGrace = grace(open);
        const linesBeforeReload = consoleLines.length;
        write(rulesPath, '[{"match":{"class":"app"},"tile":"left"}]');
        await sleep(300);
        check('a load without the overlay rule releases the open overlay',
            !overlays._windows.has(open) && !Object.hasOwn(open, 'skip_taskbar') && !open.above &&
            open.handlerCount() === 0, `above ${open.above}, ${open.handlerCount()} handler(s)`);
        check('a release keeps an above the overlay did not set', pinned.above);
        check('a release ends the grace timer', pendingGrace !== 0 && !sourceAlive(pendingGrace),
            `source ${pendingGrace}`);
        check('the focus and the overview are not watched without an overlay',
            overlays._focusId === 0 && Main.overview.handlerCount() === 0,
            `focus ${overlays._focusId}, overview ${Main.overview.handlerCount()} handler(s)`);
        check('a release removes no source twice', unknownSourceRemovals(linesBeforeReload) === 0);
        await sleep(400);
        check('a released window is not hidden by a focus change before the release', !open.minimized);

        write(rulesPath, OVERLAY_RULES);
        await sleep(300);
        check('a load with the overlay rule takes the open windows again',
            isOverlay(open) && isOverlay(pinned));

        const service = startService(new WindowPlacer(), rules);
        const documents = JSON.parse(service.ListDetailed());
        const overlayFlag = id => documents.find(document => document.id === id)?.is_overlay;
        check('ListDetailed reports is_overlay', overlayFlag(open.id) === true &&
            overlayFlag(other.id) === false, `${overlayFlag(open.id)}, ${overlayFlag(other.id)}`);
        service.unexport();

        restore(open);
        focus(open);
        focus(other);
        await sleep(150);
        focus(clipboard);
        await sleep(150);
        check('a second turn to another window starts the grace period again', !open.minimized);
        await sleep(200);
        check('the restarted grace period still hides the overlay', open.minimized);

        const retitled = createWindow({ id: 27, wmClass: 'nomatch' });
        retitled.map();
        await sleep(1000);
        retitled.emit('notify::title');
        await sleep(1300);
        check('a title change does not extend the late-identity grace period',
            !rules._tracked.has(retitled), `${retitled.handlerCount()} handler(s)`);

        restore(open);
        focus(open);
        focus(other);
        const disableGrace = grace(open);
        const linesBeforeDisable = consoleLines.length;
        rules.disable();
        check('WindowRules.disable() releases every overlay',
            overlays._windows.size === 0 && !Object.hasOwn(open, 'skip_taskbar') &&
            !Object.hasOwn(pinned, 'skip_taskbar') && !open.above && pinned.above);
        check('WindowRules.disable() leaves no overlay grace timer',
            disableGrace !== 0 && !sourceAlive(disableGrace), `source ${disableGrace}`);
        check('WindowRules.disable() leaves no overlay handler',
            display.handlerCount() === 0 && Main.overview.handlerCount() === 0 &&
            open.handlerCount() === 0 && pinned.handlerCount() === 0,
            `display ${display.handlerCount()}, overview ${Main.overview.handlerCount()}`);
        check('WindowRules.disable() removes no overlay source twice',
            unknownSourceRemovals(linesBeforeDisable) === 0);
        check('overlay lines log nothing at notice level',
            noticesSince(linesBeforeReload).length === 0, JSON.stringify(noticesSince(linesBeforeReload)));
    }

    // -- WindowRules: min_width -------------------------------------------------
    //
    // A rule with min_width matches only when the monitor it resolves against,
    // its own `monitor` or else the window's, is at least that wide; a monitor
    // that does not exist fits no min_width. The fake workarea is 1920x1080 on
    // every monitor, so tile left is [0,0,480,1080] and tile right
    // [1440,0,480,1080].

    {
        windows.length = 0;
        monitors.push({ x: 1920, y: 0, width: 3840, height: 2160, scale: 1 });
        write(`${SCRATCH}/config/gnome-window-control/rules.json`, JSON.stringify([
            { match: { class: 'term', min_width: 3000 }, tile: 'right' },
            { match: { class: 'term' }, tile: 'left' },
            { match: { class: 'docked', min_width: 3000 }, monitor: 1, tile: 'left' },
            { match: { class: 'docked' }, tile: 'right' },
        ]));
        const placer = new WindowPlacer();
        const rules = new WindowRules(placer);
        rules.enable();
        await sleep(300);
        const LEFT = '[[0,0,480,1080]]';
        const RIGHT = '[[1440,0,480,1080]]';

        const narrow = createWindow({ id: 30, wmClass: 'term' });
        narrow.map();
        const wide = createWindow({ id: 31, wmClass: 'term' });
        wide.monitor = 1;
        wide.map();
        const docked = createWindow({ id: 32, wmClass: 'docked' });
        docked.map();
        await sleep(200);
        check('min_width: a narrow monitor falls through to the next rule',
            JSON.stringify(narrow.moves) === LEFT, JSON.stringify(narrow.moves));
        check('min_width: a wide monitor takes the rule', JSON.stringify(wide.moves) === RIGHT,
            JSON.stringify(wide.moves));
        check("min_width: the rule's own monitor is the one tested",
            JSON.stringify(docked.moves) === LEFT, JSON.stringify(docked.moves));

        const moving = createWindow({ id: 36, wmClass: 'term' });
        moving.map();
        await sleep(200);
        moving.answersLate = true;
        moving.moves.length = 0;
        placer.resize(moving, 640, 480);
        placer.moveToMonitor(moving, 1);
        rules.applyRules(moving, () => false);
        moving.answer();
        await sleep(50);
        check('min_width: the monitor a held move puts the window on is the one tested',
            JSON.stringify(moving.moves.at(-1)) === '[1440,0,480,1080]', JSON.stringify(moving.moves));
        placer.destroy();

        monitors.pop();
        const undocked = createWindow({ id: 33, wmClass: 'docked' });
        undocked.map();
        await sleep(200);
        check('min_width: a monitor that does not exist fits no min_width',
            JSON.stringify(undocked.moves) === RIGHT, JSON.stringify(undocked.moves));

        // On mutter 50 the stage is always logical: the geometry of a 3840 px
        // panel at scale 2 is taken as it is. Mutter 50 has no
        // is_wayland_compositor(); an older typelib's is hidden, so a call
        // of it fails here on every typelib.
        const hidden = hideIsWayland();
        monitors[0] = { x: 0, y: 0, width: 3840, height: 2160, scale: 2 };
        try {
            const logical = createWindow({ id: 35, wmClass: 'term' });
            logical.map();
            await sleep(200);
            check('min_width: mutter 50 takes a scaled geometry as it is',
                JSON.stringify(logical.moves) === RIGHT, JSON.stringify(logical.moves));
        } finally {
            hidden.restore();
            monitors[0] = { x: 0, y: 0, width: 1920, height: 1080, scale: 1 };
        }
        rules.disable();
    }

    // -- min_width with a head start ---------------------------------------------
    //
    // A rule that took the head start is tested on the monitor the head start
    // resolved against, the monitor it is placed on. Another rule that wins
    // once shown is tested on the monitor the window is on.

    {
        windows.length = 0;
        monitors.push({ x: 1920, y: 0, width: 3840, height: 2160, scale: 1 });
        display.currentMonitor = 1;
        write(`${SCRATCH}/config/gnome-window-control/rules.json`, JSON.stringify([
            { match: { title: 'Loading' }, place: ['0', '0', '300', '200'] },
            { match: { class: 'pre', min_width: 3000 }, place: ['0', '0', '800', '600'] },
            { match: { class: 'pre' }, place: ['0', '0', '400', '300'] },
        ]));
        const rules = new WindowRules(new WindowPlacer());
        rules.enable();
        await sleep(300);
        const configure = () => ({
            get_is_initial: () => true,
            set_position(x, y) { this.position = [x, y]; },
            set_size(width, height) { this.size = [width, height]; },
        });

        const same = createWindow({ id: 50, wmClass: 'pre' });
        const sameConfig = configure();
        rules._preplace(same, sameConfig);
        same.monitor = 0;
        same.map();
        const other = createWindow({ id: 51, wmClass: 'pre' });
        other.title = 'Loading';
        const otherConfig = configure();
        rules._preplace(other, otherConfig);
        other.title = '';
        other.monitor = 0;
        other.map();
        await sleep(200);
        check('min_width: the head start is taken on the predicted monitor',
            JSON.stringify(sameConfig.size) === '[800,600]', JSON.stringify(sameConfig.size));
        check('min_width: the head-start rule is tested on its head-start monitor',
            JSON.stringify(same.moves) === '[[0,0,800,600]]', JSON.stringify(same.moves));
        check("min_width: another rule is tested on the window's monitor",
            JSON.stringify(other.moves) === '[[0,0,400,300]]', JSON.stringify(other.moves));
        rules.disable();
        monitors.pop();
        display.currentMonitor = 0;
    }

    // -- min_width below mutter 50 ----------------------------------------------
    //
    // A Wayland stage is logical only with scale-monitor-framebuffer in
    // org.gnome.mutter experimental-features; else the scale is divided out.

    {
        windows.length = 0;
        write(`${SCRATCH}/config/gnome-window-control/rules.json`, JSON.stringify([
            { match: { class: 'term', min_width: 3000 }, tile: 'right' },
            { match: { class: 'term' }, tile: 'left' },
        ]));
        const realSettings = Gio.Settings;
        const hidden = hideIsWayland();
        let features = [];
        Gio.Settings = class {
            get_strv(key) { return key === 'experimental-features' ? features : []; }
        };
        Meta.is_wayland_compositor = () => true;
        monitors[0] = { x: 0, y: 0, width: 3840, height: 2160, scale: 2 };
        const rules = new WindowRules49(new WindowPlacer49());
        try {
            rules.enable();
            await sleep(300);
            check('below 50: a Wayland stage without the feature is physical', rules._monitorWidth(0) === 1920,
                `${rules._monitorWidth(0)}`);
            const physical = createWindow({ id: 36, wmClass: 'term' });
            physical.map();
            await sleep(200);
            check('below 50: a physical stage falls through to the next rule',
                JSON.stringify(physical.moves) === '[[0,0,480,1080]]', JSON.stringify(physical.moves));
            features = ['scale-monitor-framebuffer'];
            check('below 50: scale-monitor-framebuffer makes the stage logical', rules._monitorWidth(0) === 3840,
                `${rules._monitorWidth(0)}`);
            Meta.is_wayland_compositor = () => false;
            check('below 50: an X11 stage is physical, whatever the feature', rules._monitorWidth(0) === 1920,
                `${rules._monitorWidth(0)}`);
            rules.disable();
            check('below 50: disable() drops the mutter settings', rules._mutterSettings === null);
        } finally {
            Gio.Settings = realSettings;
            hidden.restore();
            monitors[0] = { x: 0, y: 0, width: 1920, height: 1080, scale: 1 };
        }
    }

    // -- WindowRules: a workspace and a monitor in one rule --------------------------
    //
    // Mutter ignores a change of workspace for a window on a secondary monitor
    // with workspaces-only-on-primary set, and a Wayland window that changes
    // size leaves that monitor only when its client answers. So a change made by
    // a rule or by MoveToWorkspace waits for a window on its way to the primary.

    {
        windows.length = 0;
        monitors.push({ x: 1920, y: 0, width: 1920, height: 1080, scale: 1 });
        const placer = new WindowPlacer();
        const rules = new WindowRules(placer);
        rules.enable();
        await sleep(300);
        rules._compile([{ label: 'rules.json', text: '[{"match":{"class":"both"},"workspace":0,"monitor":0}]' }]);
        const onSecondary = (id, answersLate) => {
            const win = new FakeWindow({ id, wmClass: 'both' });
            windows.push(win);
            win.hidden = false;
            win.monitor = 1;
            win.is_on_all_workspaces = () => win.monitor === 1;
            win.change_workspace_by_index = index => {
                if (!win.is_on_all_workspaces())
                    (win.workspaceMoves ??= []).push(index);
            };
            win.arrive = async () => {
                win.monitor = 0;
                display.emit('window-entered-monitor', 0, win);
                win.emit('size-changed');
                await sleep(50);
            };
            win.move_to_monitor = () => {
                if (!answersLate) {
                    win.monitor = 0;
                    win.frame.x -= 1920;
                }
            };
            return win;
        };
        const apply = win => rules.applyRules(win, () => false);
        const moves = win => JSON.stringify(win.workspaceMoves);

        const quick = onSecondary(120, false);
        apply(quick);
        check('a rule moves the window to its monitor before it changes the workspace', moves(quick) === '[0]',
            moves(quick));

        const late = onSecondary(121, true);
        apply(late);
        check('the workspace waits for a window that is still on its old monitor', moves(late) === undefined,
            moves(late));
        await late.arrive();
        check('the workspace changes when the window enters the monitor', moves(late) === '[0]', moves(late));

        const never = onSecondary(122, true);
        apply(never);
        apply(never);
        check('a second apply replaces the wait of the first',
            placer._answers.get(never).held.workspace.index === 0 && placer._answers.size === 1,
            `${placer._answers.size} wait(s)`);
        // Newer requests, made after the wait for the answer ended.
        const service = startService(placer);
        const stays = onSecondary(127, true);
        const sticks = onSecondary(128, true);
        sticks.stick = () => {};
        const closes = onSecondary(129, true);
        for (const win of [stays, sticks, closes])
            apply(win);
        await sleep(ANSWER_WAIT_MS + 200);
        check('no wait for an answer is left, and no workspace changed', moves(never) === undefined &&
            ![never, stays, sticks, closes].some(win => placer.awaitsAnswer(win)), moves(never));
        display.emit('window-entered-monitor', 0, quick);
        await never.arrive();
        await never.arrive();
        check('a window that arrives after the wait gets its workspace, once', moves(never) === '[0]', moves(never));
        service.MoveToMonitor(127, 1);
        await stays.arrive();
        check('a newer MoveToMonitor drops the workspace of a late window', moves(stays) === undefined, moves(stays));
        service.SetSticky(128, true);
        await sticks.arrive();
        check('a newer SetSticky drops the workspace of a late window', moves(sticks) === undefined, moves(sticks));
        const dragged = onSecondary(131, true);
        const replaced = onSecondary(132, true);
        for (const win of [dragged, replaced])
            apply(win);
        await sleep(ANSWER_WAIT_MS + 200);
        dragged.emit('position-changed');
        await sleep(50);
        await dragged.arrive();
        check('a late window that moves on its old monitor first keeps its workspace', moves(dragged) === undefined,
            moves(dragged));
        const replaces = placer.changeWorkspace(replaced, 3, false);
        await replaced.arrive();
        check('a newer change of workspace replaces that of a late window', replaces && moves(replaced) === '[3]',
            `${replaces}, ${moves(replaced)}`);
        const asksAgain = onSecondary(135, true);
        apply(asksAgain);
        await sleep(ANSWER_WAIT_MS + 200);
        placer.moveToMonitor(asksAgain, 0);
        placer.changeWorkspace(asksAgain, 3, false);
        asksAgain.emit('size-changed');
        await sleep(50);
        await asksAgain.arrive();
        check('a workspace asked for with a newer move to the monitor waits for that move', moves(asksAgain) === '[3]',
            moves(asksAgain));

        const back = onSecondary(133, true);
        placer.moveToMonitor(back, 0);
        placer.changeWorkspace(back, 0, false);
        placer.moveToMonitor(back, 1);
        await back.arrive();
        await sleep(ANSWER_WAIT_MS + 200);
        check('a newer move to another monitor drops a held workspace', moves(back) === undefined &&
            placer._lateWorkspaces.size === 1, `${moves(back)}, ${placer._lateWorkspaces.size}`);
        const notSent = onSecondary(134, true);
        placer.resize(notSent, 640, 480);
        placer.place(notSent, () => {}, 0);
        placer.changeWorkspace(notSent, 0, false);
        notSent.maximizeFlags = Meta.MaximizeFlags.BOTH;
        notSent.emit('size-changed');
        await sleep(50);
        check('a workspace does not wait for a move that never ran', !placer._lateWorkspaces.has(notSent) &&
            !placer.awaitsAnswer(notSent));
        closes.emit('unmanaged');
        check('a late window that closes leaves no handler', closes.handlerCount() === 0 &&
            placer._lateWorkspaces.size === 0, `${closes.handlerCount()}, ${placer._lateWorkspaces.size}`);
        service.unexport();

        // The restore before a frame ends its wait after 1 s; the window can
        // still answer the frame.
        rules._compile([{
            label: 'rules.json', text: '[{"match":{"class":"both"},"workspace":0,"monitor":0,"tile":"left"}]',
        }]);
        const restored = onSecondary(124, true);
        restored.maximizeFlags = Meta.MaximizeFlags.BOTH;
        restored.answersLate = true;
        apply(restored);
        await sleep(1200);                 // past UNMAXIMIZE_SETTLE_MS
        await restored.arrive();
        const beforeFrame = moves(restored);
        restored.emit('size-changed');     // the answer to the restore
        await sleep(50);
        restored.emit('size-changed');     // the answer to the frame
        await sleep(50);
        check('the workspace waits for a frame that runs before the window has come', beforeFrame === undefined &&
            moves(restored) === '[0]', `${beforeFrame}, ${moves(restored)}`);

        // No move is on the way, so the change takes a sticky window off all
        // workspaces at once.
        rules._compile([{ label: 'rules.json', text: '[{"match":{"class":"both"},"workspace":0,"monitor":5}]' }]);
        const sticky = onSecondary(125, true);
        sticky.monitor = 0;
        sticky.is_on_all_workspaces = () => sticky.workspaceMoves === undefined;
        sticky.change_workspace_by_index = index => {
            sticky.workspaceMoves = [index];
        };
        apply(sticky);
        check('a rule whose monitor does not exist changes the workspace of a sticky window',
            moves(sticky) === '[0]' && !placer.awaitsAnswer(sticky), moves(sticky));

        const caller = startService(placer);
        const called = onSecondary(126, true);
        check('MoveToWorkspace refuses a window that stays on a secondary monitor', !caller.MoveToWorkspace(126, 0));
        placer.resize(called, 640, 480);
        caller.MoveToMonitor(126, 0);
        const accepted = caller.MoveToWorkspace(126, 0);
        const before = moves(called);
        await called.arrive();
        check('MoveToWorkspace after a MoveToMonitor that waits runs once the window is there',
            accepted && before === undefined && moves(called) === '[0]', `${accepted}, ${before}, ${moves(called)}`);
        caller.unexport();

        const pending = onSecondary(123, true);
        rules._compile([{ label: 'rules.json', text: '[{"match":{"class":"both"},"workspace":0,"monitor":0}]' }]);
        const lateAtDisable = onSecondary(130, true);
        apply(lateAtDisable);
        await sleep(ANSWER_WAIT_MS + 200);
        apply(pending);
        rules.disable();
        placer.destroy();
        for (const win of [pending, lateAtDisable]) {
            await win.arrive();
            check(`WindowPlacer.destroy() drops a wait for the monitor, window ${win.get_id()}`,
                win.handlerCount() === 0 && moves(win) === undefined, `${win.handlerCount()} handler(s)`);
        }
        monitors.pop();
        windows.length = 0;
    }

    // -- WindowRules: a rule on a maximized window ----------------------------------
    //
    // The frame follows once the window is restored. By then its monitor can be
    // gone, mutter can have restored it to another monitor, or the client can
    // still owe the answer: a center then has no size to keep.

    {
        windows.length = 0;
        monitors.push({ x: 1920, y: 0, width: 1920, height: 1080, scale: 1 });
        const workareaFor = workspace.get_work_area_for_monitor;
        workspace.get_work_area_for_monitor = index => ({ ...monitors[index] });
        const placer = new WindowPlacer();
        const rules = new WindowRules(placer);
        rules.enable();
        await sleep(300);
        const applyTo = (id, rule) => {
            rules._compile([{ label: 'rules.json', text: `[{"match":{"class":"restore"},${rule}}]` }]);
            const win = new FakeWindow({ id, wmClass: 'restore', maximizeFlags: Meta.MaximizeFlags.BOTH });
            windows.push(win);
            win.hidden = false;
            win.frame = { x: 0, y: 0, width: 1920, height: 1080 };
            rules.applyRules(win, () => false);
            return win;
        };
        const restore = win => {
            win.monitor = 0;
            win.frame = { x: 10, y: 10, width: 400, height: 300 };
            win.emit('size-changed');
        };
        const moves = win => JSON.stringify(win.moves);
        const CENTERED = '[[760,390,400,300]]';

        const elsewhere = applyTo(130, '"center":"both","monitor":1');
        restore(elsewhere);
        await sleep(50);
        check('a window that was restored to another monitor goes to the monitor of its rule',
            JSON.stringify(elsewhere.monitorMoves) === '[1,1]' && moves(elsewhere) === '[[2680,390,400,300]]',
            `monitor moves ${JSON.stringify(elsewhere.monitorMoves)}, moves ${moves(elsewhere)}`);

        rules._compile([{ label: 'rules.json', text: '[{"match":{"class":"axis"},"center":"vertical"}]' }]);
        const axis = new FakeWindow({ id: 138, wmClass: 'axis', maximizeFlags: Meta.MaximizeFlags.BOTH });
        axis.hidden = false;
        axis.monitor = 1;
        axis.frame = { x: 1920, y: 0, width: 1920, height: 1080 };
        windows.push(axis);
        rules.applyRules(axis, () => false);
        restore(axis);
        await sleep(50);
        check('a center on one axis takes both coordinates from one monitor',
            JSON.stringify(axis.monitorMoves) === '[1]' && axis.moves[0][0] >= 1920,
            `monitor moves ${JSON.stringify(axis.monitorMoves)}, moves ${moves(axis)}`);

        const unplugged = applyTo(131, '"tile":"left","monitor":1');
        monitors.pop();
        restore(unplugged);
        await sleep(50);
        check('a rule requests no frame on a monitor that is gone', moves(unplugged) === '[]', moves(unplugged));

        const slow = applyTo(132, '"center":"both"');
        await sleep(1200);                 // past UNMAXIMIZE_SETTLE_MS
        check('a center waits for a window that is not restored yet', moves(slow) === '[]', moves(slow));
        restore(slow);
        await sleep(50);
        check('a center places the window once it is restored', moves(slow) === CENTERED, moves(slow));
        check('a restored window keeps no handler', slow.handlerCount() === 0, `${slow.handlerCount()} handler(s)`);

        // A move of a maximized window waits for its answer too.
        monitors.push({ x: 1920, y: 0, width: 1920, height: 1080, scale: 1 });
        const moveAtOnce = FakeWindow.prototype.move_to_monitor;
        FakeWindow.prototype.move_to_monitor = () => {};
        const slowElsewhere = applyTo(137, '"center":"both","monitor":1');
        FakeWindow.prototype.move_to_monitor = moveAtOnce;
        await sleep(1200);
        check('a center on another monitor waits for a window that is not restored yet', moves(slowElsewhere) === '[]',
            moves(slowElsewhere));
        restore(slowElsewhere);
        await sleep(50);
        check('a center on another monitor places the window once it is restored',
            moves(slowElsewhere) === '[[2680,390,400,300]]', moves(slowElsewhere));
        monitors.pop();

        const again = applyTo(133, '"center":"both"');
        await sleep(1200);
        rules.applyRules(again, () => false);
        restore(again);
        await sleep(50);
        check('a second apply waits for the restore too', moves(again) === CENTERED, moves(again));

        const silent = applyTo(134, '"center":"both"');
        await sleep(1200);
        rules.applyRules(silent, () => false);
        await sleep(ANSWER_WAIT_MS);
        check('no center when the restore never comes', moves(silent) === '[]' && !placer.awaitsAnswer(silent) &&
            silent.handlerCount() === 0, `${moves(silent)}, ${silent.handlerCount()} handler(s)`);

        const movedLater = applyTo(135, '"center":"both"');
        await sleep(1200);
        placer.place(movedLater, () => placer.move(movedLater, 300, 200), 0, 'position');
        restore(movedLater);
        await sleep(50);
        check('a move made while a center waits is the last to run', moves(movedLater).endsWith(',[300,200]]'),
            moves(movedLater));

        monitors.push({ x: 1920, y: 0, width: 1920, height: 1080, scale: 1 });
        const leaves = applyTo(136, '"center":"both"');
        await sleep(1200);
        placer.moveToMonitor(leaves, 1);
        leaves.emit('size-changed');
        await sleep(50);
        check('a move to a monitor made while a center waits replaces it',
            leaves.monitor === 1 && moves(leaves) === '[]', `monitor ${leaves.monitor}, moves ${moves(leaves)}`);
        monitors.pop();

        rules.disable();
        placer.destroy();
        workspace.get_work_area_for_monitor = workareaFor;
        windows.length = 0;
    }

    // -- ApplyRules: the rules applied again to open windows ---------------------
    //
    // Every shown window a rule matches is placed again, a minimized one too
    // and without a restore, a maximized one after its unmaximize. A tracked
    // window and one mutter has not shown are skipped. A window whose rule
    // has no overlay stops being one. The D-Bus method takes 0 for every
    // window, an id for one, and raises NotFound for an id no window has.

    {
        windows.length = 0;
        write(`${SCRATCH}/config/gnome-window-control/rules.json`, JSON.stringify([
            { match: { class: 'term' }, tile: 'left' },
            { match: { class: 'quake' }, tile: 'right', overlay: true },
            { match: { class: 'far' }, workspace: 7 },
        ]));
        const placer = new WindowPlacer();
        const rules = new WindowRules(placer);
        rules.enable();
        await sleep(300);
        const service = startService(placer, rules);
        const LEFT = '[[0,0,480,1080]]';
        const RIGHT = '[[1440,0,480,1080]]';

        const placed = createWindow({ id: 40, wmClass: 'term' });
        placed.map();
        const hidden = createWindow({ id: 41, wmClass: 'term' });
        hidden.map();
        const maximized = createWindow({ id: 42, wmClass: 'term' });
        maximized.map();
        const quake = createWindow({ id: 43, wmClass: 'quake' });
        quake.map();
        await sleep(200);
        for (const win of [placed, hidden, maximized, quake])
            win.moves.length = 0;
        hidden.minimize();
        maximized.maximizeFlags = Meta.MaximizeFlags.BOTH;
        const evaluating = createWindow({ id: 44, wmClass: 'other' });
        evaluating.map();
        const unshown = new FakeWindow({ id: 45, wmClass: 'term' });
        windows.push(unshown);
        const loose = createWindow({ id: 46, wmClass: 'loose' });
        loose.map();
        const far = createWindow({ id: 47, wmClass: 'far' });
        far.map();
        await sleep(2200);   // past LATE_IDENTITY_GRACE_MS: 'loose' is untracked
        rules._overlays.add(loose);
        check('a new window goes to a workspace past the last one, as mutter appends it',
            JSON.stringify(far.workspaceMoves) === '[7]', JSON.stringify(far.workspaceMoves));

        const all = invocation();
        service.ApplyRulesAsync([0], all);
        await sleep(100);
        check('ApplyRules(0) replies with the windows a rule matched',
            showReply(all) === '{"value":[5]}', showReply(all));
        check('ApplyRules moves no window to a workspace that does not exist',
            JSON.stringify(far.workspaceMoves) === '[7]', JSON.stringify(far.workspaceMoves));
        check('ApplyRules places a shown window again', JSON.stringify(placed.moves) === LEFT,
            JSON.stringify(placed.moves));
        check('ApplyRules places a minimized window and leaves it minimized',
            JSON.stringify(hidden.moves) === LEFT && hidden.minimized, JSON.stringify(hidden.moves));
        check('ApplyRules unmaximizes a maximized window before it places it',
            maximized.maximizeFlags === 0 && maximized.moves.length === 0 && placer.awaitsAnswer(maximized),
            JSON.stringify(maximized.moves));
        check('ApplyRules keeps an overlay rule an overlay', JSON.stringify(quake.moves) === RIGHT &&
            rules.isOverlay(quake), JSON.stringify(quake.moves));
        check('ApplyRules skips a window still in its grace period', evaluating.moves.length === 0);
        check('ApplyRules skips a window mutter has not shown', unshown.moves.length === 0);
        check('ApplyRules releases an overlay no rule makes one', !rules.isOverlay(loose));
        check('ApplyRules again replaces the placement waiting for the unmaximize',
            rules.applyRules(null, win => service._isUnshown(win)) === 5 && maximized.moves.length === 0,
            JSON.stringify(maximized.moves));
        await sleep(1200);   // past UNMAXIMIZE_SETTLE_MS
        check('ApplyRules places a maximized window once, after the unmaximize landed',
            JSON.stringify(maximized.moves) === LEFT && !placer.awaitsAnswer(maximized),
            JSON.stringify(maximized.moves));

        placed.moves.length = 0;
        quake.moves.length = 0;
        const one = invocation();
        service.ApplyRulesAsync([40], one);
        await sleep(100);
        check('ApplyRules(id) places only that window', showReply(one) === '{"value":[1]}' &&
            JSON.stringify(placed.moves) === LEFT && quake.moves.length === 0, showReply(one));
        const none = invocation();
        service.ApplyRulesAsync([46], none);
        check('ApplyRules(id) replies 0 when no rule matches', showReply(none) === '{"value":[0]}',
            showReply(none));
        const missing = invocation();
        service.ApplyRulesAsync([999], missing);
        check('ApplyRules(id) raises NotFound for an id no window has', missing.replies === 1 &&
            missing.reply.error === 'org.gnome.Shell.Extensions.WindowControl.NotFound', showReply(missing));

        // The apply-rules shortcut applies the rules as ApplyRules(0) does.
        placed.moves.length = 0;
        hidden.moves.length = 0;
        quake.moves.length = 0;
        service.applyRulesToAll(() => {});
        check('applyRulesToAll places the shown, the minimized and the overlay window',
            JSON.stringify(placed.moves) === LEFT && JSON.stringify(hidden.moves) === LEFT &&
            JSON.stringify(quake.moves) === RIGHT,
            `${JSON.stringify(placed.moves)} ${JSON.stringify(hidden.moves)} ${JSON.stringify(quake.moves)}`);

        // A file saved just before the call is applied as saved: the call
        // waits for the reload, and one pending at disable() gets Disabled.
        write(`${SCRATCH}/config/gnome-window-control/rules.json`, JSON.stringify([
            { match: { class: 'term' }, tile: 'right' },
        ]));
        await sleep(5);   // the file event, not yet the debounced reload
        placed.moves.length = 0;
        const afterSave = invocation();
        service.ApplyRulesAsync([40], afterSave);
        check('ApplyRules waits for a reload that is due', afterSave.replies === 0, showReply(afterSave));
        await sleep(400);
        check('ApplyRules applies the rules as saved', showReply(afterSave) === '{"value":[1]}' &&
            JSON.stringify(placed.moves) === RIGHT, `${showReply(afterSave)} ${JSON.stringify(placed.moves)}`);
        write(`${SCRATCH}/config/gnome-window-control/rules.json`, JSON.stringify([
            { match: { class: 'term' }, tile: 'left' },
        ]));
        await sleep(5);
        placed.moves.length = 0;
        service.applyRulesToAll(() => {});
        check('applyRulesToAll waits for a reload that is due', placed.moves.length === 0,
            JSON.stringify(placed.moves));
        await sleep(400);
        check('applyRulesToAll applies the rules as saved', JSON.stringify(placed.moves) === LEFT,
            JSON.stringify(placed.moves));
        write(`${SCRATCH}/config/gnome-window-control/rules.json`, '[]');
        await sleep(5);
        const pending = invocation();
        service.ApplyRulesAsync([0], pending);
        let applies = 0;
        rules.applyRules = () => applies++;
        service.applyRulesToAll(() => {});

        rules.disable();
        check('an applyRulesToAll pending at disable() applies nothing', applies === 0, `${applies} apply(s)`);
        check('an ApplyRules pending at disable() gets Disabled', pending.replies === 1 &&
            pending.reply.error === DBUS_ERROR_DISABLED, showReply(pending));
        service.unexport();
        check('ApplyRules leaves no handler behind after disable()',
            display.handlerCount() === 0 && maximized.handlerCount() === 0,
            `display ${display.handlerCount()}, window ${maximized.handlerCount()}`);
    }

    // -- WindowRules: a config folder deleted and made again -------------------------
    //
    // GLib reports the new folder with an event for the folder itself, up to
    // four seconds later, and none for the files that are in it by then.

    {
        const configDir = `${SCRATCH}/config/gnome-window-control`;
        const sh = command => GLib.spawn_sync(null, ['sh', '-c', command, configDir], null, GLib.SpawnFlags.SEARCH_PATH,
            null);
        const rule = position => `[{"match":{"class":"app"},"tile":"${position}"}]`;
        const sources = rules => JSON.stringify(rules._rules.map(({ source, geometry }) => [source, geometry.position]));
        // GLib looks for a folder that is gone on a timer of its own, which the
        // clock of the checks does not drive.
        const settled = async (rules, expected) => {
            for (let i = 0; i < STUCK_MS / 50 && sources(rules) !== expected; i++) {
                await realWork('a pause', resolve => realTimeoutAdd(GLib.PRIORITY_DEFAULT, 50, () => {
                    resolve();
                    return GLib.SOURCE_REMOVE;
                }));
                await sleep(100);
            }
            return sources(rules) === expected;
        };
        write(`${configDir}/rules.json`, rule('left'));
        const rules = new WindowRules(new WindowPlacer());
        rules.enable();
        await settled(rules, '[["rules.json","left"]]');

        sh('mv "$0" "$0.old"');
        check('a config folder that is gone leaves no rules', await settled(rules, '[]'), sources(rules));
        GLib.mkdir_with_parents(`${configDir}/rules.d`, 0o755);
        write(`${configDir}/rules.json`, rule('right'));
        write(`${configDir}/rules.d/a.json`, rule('top-left'));
        check('the files of a config folder made again are loaded',
            await settled(rules, '[["rules.json","right"],["rules.d/a.json","top-left"]]'), sources(rules));
        write(`${configDir}/rules.d/a.json`, rule('top-right'));
        check('the rules.d of a config folder made again is watched',
            await settled(rules, '[["rules.json","right"],["rules.d/a.json","top-right"]]'), sources(rules));

        rules.disable();
        sh('rm -r "$0" && mv "$0.old" "$0"');
    }

    // -- WindowRules: the rules.d drop-in files ---------------------------------
    //
    // The rule list is rules.json, then each drop-in in name order, so
    // rules.json wins a match. A name the pattern refuses and an entry that is
    // not a regular file are skipped; a file that does not validate drops its
    // own rules only. A rules.d created after enable() is watched, and
    // disable() releases both monitors.

    {
        windows.length = 0;
        const configDir = `${SCRATCH}/config/gnome-window-control`;
        const dropIns = `${configDir}/rules.d`;
        const LEFT = '[[0,0,480,1080]]';
        const sourcesOf = rules => JSON.stringify(rules._rules.map(rule => `${rule.source}#${rule.index}`));
        const warningsSince = from => consoleLines.slice(from)
            .filter(line => line.level === GLib.LogLevelFlags.LEVEL_WARNING).map(line => line.message);
        write(`${configDir}/rules.json`, '[{"match":{"class":"app"},"tile":"left"}]');
        const rules = new WindowRules(new WindowPlacer());
        rules.enable();
        await sleep(300);
        check('rules.d: no folder means no monitor and no error', rules._dropInWatch._monitor === null &&
            sourcesOf(rules) === '["rules.json#0"]', sourcesOf(rules));

        GLib.mkdir_with_parents(dropIns, 0o755);
        await sleep(300);
        check('rules.d: a folder created after enable() is watched', rules._dropInWatch._monitor !== null,
            `${rules._dropInWatch._monitor}`);
        const SKIPPED = '[{"match":{"class":"skipped"},"tile":"left"}]';
        for (const name of ['.b.json.tmp', '.hidden.json', 'c.json~', 'c.json.off', 'c.txt'])
            write(`${dropIns}/${name}`, SKIPPED);
        GLib.mkdir_with_parents(`${dropIns}/d.json`, 0o755);
        write(`${dropIns}/b.json`, '[{"match":{"class":"app"},"tile":"right"},{"match":{"class":"b"},"tile":"right"}]');
        write(`${dropIns}/a.json`, '[{"match":{"class":"b"},"tile":"left"}]');
        await sleep(300);
        check('rules.d: a drop-in edit reloads rules.json, then the drop-ins in name order, and nothing else',
            sourcesOf(rules) === '["rules.json#0","rules.d/a.json#0","rules.d/b.json#0","rules.d/b.json#1"]',
            sourcesOf(rules));
        const linesBeforeApply = consoleLines.length;
        const app = createWindow({ id: 60, wmClass: 'app' });
        const b = createWindow({ id: 61, wmClass: 'b' });
        app.map();
        b.map();
        await sleep(100);
        check('rules.d: a rules.json rule wins over a drop-in rule', JSON.stringify(app.moves) === LEFT,
            JSON.stringify(app.moves));
        check('rules.d: an earlier drop-in wins over a later one', JSON.stringify(b.moves) === LEFT,
            JSON.stringify(b.moves));
        const named = consoleLines.slice(linesBeforeApply)
            .some(line => line.message === '[Window Control] rules.d/a.json rules[0] -> 61: tile applied');
        check('rules.d: an apply names the file and the index in it', named);

        const linesBeforeBroken = consoleLines.length;
        write(`${dropIns}/a.json`, '[{"match":{"class":"b"},"tile":"nowhere"}]');
        await sleep(300);
        check('rules.d: a broken drop-in drops its own rules only',
            sourcesOf(rules) === '["rules.json#0","rules.d/b.json#0","rules.d/b.json#1"]', sourcesOf(rules));
        const dropInWarnings = warningsSince(linesBeforeBroken);
        check('rules.d: the warning names the drop-in', dropInWarnings.length === 1 &&
            dropInWarnings[0].startsWith('[Window Control] rules.d/a.json: rules[0].tile: ') &&
            dropInWarnings[0].endsWith('; the rules of that file are off'), JSON.stringify(dropInWarnings));
        check('rules.d: the broken drop-in is the one failed file',
            JSON.stringify(rules.failedFiles) === '["rules.d/a.json"]', JSON.stringify(rules.failedFiles));

        const linesBeforeMainBroken = consoleLines.length;
        write(`${dropIns}/a.json`, '[]');
        write(`${configDir}/rules.json`, 'not json');
        await sleep(300);
        check('rules.d: a broken rules.json does not stop the drop-ins',
            sourcesOf(rules) === '["rules.d/b.json#0","rules.d/b.json#1"]', sourcesOf(rules));
        const mainWarnings = warningsSince(linesBeforeMainBroken);
        check('rules.d: the warning names rules.json', mainWarnings.length === 1 &&
            mainWarnings[0].startsWith('[Window Control] rules.json: ') &&
            mainWarnings[0].endsWith('; the rules of that file are off'), JSON.stringify(mainWarnings));
        check('rules.d: the fixed drop-in leaves the failed files, the broken rules.json joins them',
            JSON.stringify(rules.failedFiles) === '["rules.json"]', JSON.stringify(rules.failedFiles));

        // A drop-in that cannot be read is a failed file too.
        write(`${dropIns}/h.json`, '[]');
        GLib.chmod(`${dropIns}/h.json`, 0);
        let loadedFailed = null;
        rules.onLoad = () => (loadedFailed = rules.failedFiles);
        await sleep(300);
        rules.onLoad = () => {};
        check('rules.d: an unreadable drop-in is a failed file, and the load reports it',
            JSON.stringify(loadedFailed) === '["rules.json","rules.d/h.json"]', JSON.stringify(loadedFailed));
        GLib.unlink(`${dropIns}/h.json`);

        // A rules.d that cannot be listed is a failed file too. The folder
        // gets its mode back before the check, so a failure costs no later case.
        GLib.chmod(dropIns, 0);
        rules._load();
        let unlistableFailed = null;
        rules.whenLoaded(() => (unlistableFailed = rules.failedFiles));
        await sleep(300);
        GLib.chmod(dropIns, 0o755);
        check('rules.d: a folder that cannot be listed is a failed file',
            JSON.stringify(unlistableFailed) === '["rules.json","rules.d"]', JSON.stringify(unlistableFailed));

        // A read of a FIFO never finishes, so the load would never land.
        GLib.spawn_command_line_sync(`mkfifo ${GLib.shell_quote(`${dropIns}/e.json`)}`);
        Gio.File.new_for_path(`${dropIns}/f.json`).make_symbolic_link('e.json', null);
        write(`${configDir}/g-target.json`, '[{"match":{"class":"g"},"tile":"left"}]');
        Gio.File.new_for_path(`${dropIns}/g.json`).make_symbolic_link('../g-target.json', null);
        await sleep(300);
        check('rules.d: a FIFO is skipped, behind a link too, and a link to a file is followed',
            sourcesOf(rules) === '["rules.d/b.json#0","rules.d/b.json#1","rules.d/g.json#0"]', sourcesOf(rules));

        // Gio cannot hand out a name that is not UTF-8. Such a file is no
        // drop-in, and it must not cost the other drop-ins their rules.
        const linesBeforeBadName = consoleLines.length;
        GLib.spawn_sync(null, ['sh', '-c', ': > "$0/$(printf \'bad\\377.json\')"', dropIns], null,
            GLib.SpawnFlags.SEARCH_PATH, null);
        rules._load();
        await sleep(300);
        check('rules.d: a name that is not UTF-8 is skipped and the other drop-ins load',
            sourcesOf(rules) === '["rules.d/b.json#0","rules.d/b.json#1","rules.d/g.json#0"]', sourcesOf(rules));
        const badNameErrors = consoleLines.slice(linesBeforeBadName)
            .filter(line => line.level === GLib.LogLevelFlags.LEVEL_CRITICAL).map(line => line.message);
        check('rules.d: a name that is not UTF-8 logs no error', badNameErrors.length === 0,
            JSON.stringify(badNameErrors));

        // The same kind of name beside rules.json: the folder monitor hands
        // the file to its handler, which must not throw on it.
        const linesBeforeBadSibling = consoleLines.length;
        GLib.spawn_sync(null, ['sh', '-c', ': > "$0/$(printf \'bad\\377.json\')"', configDir], null,
            GLib.SpawnFlags.SEARCH_PATH, null);
        await sleep(300);
        const badSiblingErrors = consoleLines.slice(linesBeforeBadSibling)
            .filter(line => line.level === GLib.LogLevelFlags.LEVEL_CRITICAL).map(line => line.message);
        check('a name that is not UTF-8 beside rules.json logs no error and changes no rule',
            badSiblingErrors.length === 0 &&
            sourcesOf(rules) === '["rules.d/b.json#0","rules.d/b.json#1","rules.d/g.json#0"]',
            `${JSON.stringify(badSiblingErrors)} ${sourcesOf(rules)}`);
        GLib.spawn_sync(null, ['sh', '-c', 'rm -- "$0/$(printf \'bad\\377.json\')"', configDir], null,
            GLib.SpawnFlags.SEARCH_PATH, null);

        const linesBeforeReloads = consoleLines.length;
        rules._load();
        rules._load();
        let landed = null;
        rules.whenLoaded(() => (landed = sourcesOf(rules)));
        await sleep(200);
        const loadLines = consoleLines.slice(linesBeforeReloads).filter(line => line.message.includes('rule(s) loaded'));
        check('rules.d: a cancelled load changes nothing', loadLines.length === 1, JSON.stringify(loadLines));
        check('rules.d: whenLoaded waits for the drop-ins too',
            landed === '["rules.d/b.json#0","rules.d/b.json#1","rules.d/g.json#0"]', `${landed}`);

        // A file saved while the read of an earlier save is in flight: ApplyRules
        // must wait for its reload too, or it applies the older rules.
        rules._load();
        rules._scheduleReload();
        let bothLanded = false;
        rules.whenLoaded(() => (bothLanded = true));
        await sleep(50);
        check('whenLoaded waits for a reload that is due when a read ends',
            !rules._loading && sourceAlive(rules._reloadId) && !bothLanded,
            `loading ${rules._loading}, reload ${rules._reloadId}, answered ${bothLanded}`);
        await sleep(200);
        check('whenLoaded answers once that reload has landed', bothLanded);

        const syncOverlays = rules._syncOverlays;
        rules._syncOverlays = () => {
            rules._syncOverlays = syncOverlays;
            throw new Error('a throw while the rules are applied');
        };
        rules._load();
        let answered = null;
        rules.whenLoaded(ok => (answered = ok));
        await sleep(200);
        check('rules.d: a throw during a load still answers whenLoaded',
            answered === true && rules._loading === false, `answered ${answered}, loading ${rules._loading}`);

        // A rules.json that is a FIFO is never opened, so it cannot hold up
        // the drop-ins or ApplyRules.
        const rulesJson = `${configDir}/rules.json`;
        GLib.unlink(rulesJson);
        GLib.spawn_command_line_sync(`mkfifo ${GLib.shell_quote(rulesJson)}`);
        rules._load();
        let fifoAnswered = null;
        rules.whenLoaded(ok => (fifoAnswered = ok));
        await sleep(200);
        check('rules.d: a FIFO rules.json is skipped and the drop-ins load',
            fifoAnswered === true &&
            sourcesOf(rules) === '["rules.d/b.json#0","rules.d/b.json#1","rules.d/g.json#0"]',
            `answered ${fifoAnswered}, ${sourcesOf(rules)}`);
        GLib.unlink(rulesJson);

        // A rules.json link without a target is no file, as for wctl: no
        // error line, and the drop-ins load.
        Gio.File.new_for_path(rulesJson).make_symbolic_link('no-target.json', null);
        const linesBeforeDangling = consoleLines.length;
        rules._load();
        let danglingAnswered = null;
        rules.whenLoaded(ok => (danglingAnswered = ok));
        await sleep(200);
        const danglingErrors = consoleLines.slice(linesBeforeDangling)
            .filter(line => line.level <= GLib.LogLevelFlags.LEVEL_WARNING).map(line => line.message);
        check('rules.d: a rules.json link without a target logs no error and the drop-ins load',
            danglingAnswered === true && danglingErrors.length === 0 &&
            sourcesOf(rules) === '["rules.d/b.json#0","rules.d/b.json#1","rules.d/g.json#0"]',
            `answered ${danglingAnswered}, ${JSON.stringify(danglingErrors)}, ${sourcesOf(rules)}`);
        GLib.unlink(rulesJson);

        // A link that cannot be followed is not "no file": the target can
        // exist, so the load says that it cannot read it.
        Gio.File.new_for_path(rulesJson).make_symbolic_link('rules.json', null);
        const linesBeforeLoop = consoleLines.length;
        rules._load();
        await sleep(200);
        const loopErrors = consoleLines.slice(linesBeforeLoop).map(line => line.message)
            .filter(message => message.includes('rules.json: cannot read'));
        check('rules.d: a rules.json link to itself logs that it cannot be read',
            loopErrors.length > 0, JSON.stringify(consoleLines.slice(linesBeforeLoop)));
        GLib.unlink(rulesJson);

        const watches = [rules._fileWatch, rules._dropInWatch];
        const monitors = watches.map(watch => watch._monitor);
        const ids = watches.map(watch => watch._handlerId);
        rules._scheduleReload();
        const reloadId = rules._reloadId;
        rules.disable();
        check('rules.d: disable() cancels both monitors and disconnects their handlers',
            watches.every(watch => watch._monitor === null) &&
            monitors.every((monitor, i) => monitor !== null && monitor.is_cancelled() &&
                !GObject.signal_handler_is_connected(monitor, ids[i])));
        check('rules.d: disable() leaves no handler on the display and ends the reload timer',
            display.handlerCount() === 0 && reloadId !== 0 && !sourceAlive(reloadId),
            `${display.handlerCount()} handler(s), reload ${reloadId}`);
        GLib.spawn_command_line_sync(`rm -rf ${GLib.shell_quote(dropIns)} ${GLib.shell_quote(`${configDir}/g-target.json`)}`);
        // The block broke rules.json on purpose; the next block starts valid.
        write(`${configDir}/rules.json`, '[]');
        windows.length = 0;
    }

    // -- GetCapabilities: rules-dropin ------------------------------------------
    //
    // A tool that writes a drop-in checks this name first.

    {
        const service = startService();
        const capabilities = service.GetCapabilities();
        check('GetCapabilities reports rules-dropin', capabilities.includes('rules-dropin'),
            JSON.stringify(capabilities));
        service.unexport();
    }
} finally {
    GLib.spawn_command_line_sync(`rm -rf ${GLib.shell_quote(SCRATCH)}`);
}

// -- report ----------------------------------------------------------------

report();
