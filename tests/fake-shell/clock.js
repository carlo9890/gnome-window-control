// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//
// The clock of the checks.
//
// The checks and the extension run on a clock of their own, so that a slow
// machine changes no result. It stands still until a check sleeps. sleep()
// then finishes all real work first: the file events, the file reads and the
// idle callbacks. Only after that it moves to the next timeout that is due,
// and it does both again until its own time is over. So a check waits with
// sleep(), never for a promise that a timeout of the extension resolves.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export const realTimeoutAdd = GLib.timeout_add;
const NEVER_MS = 2 ** 31 - 1;
export const STUCK_MS = 60000;     // real time: the work never ends
const timeouts = new Map();        // source ID -> { due, ms, callback }
let clockMs = 1000000;
let sleeping = false;

// The file reads the extension started, counted below its own promises.
let pendingReads = 0;
let readEnded = () => {};

let eventsDir = null;
let eventsMonitor = null;
let eventsMarker = 0;

// Moves the process to the clock. Call it once, before the extension starts a
// timeout. `dir` is a scratch folder for the events of fileEventsDone().
export function startClock(dir) {
    GLib.get_monotonic_time = () => clockMs * 1000;
    // The source is a real one, so that its ID, a removal and a removal of an
    // unknown ID behave as in GNOME Shell. Only the clock fires it.
    GLib.timeout_add = (priority, ms, callback) => {
        const id = realTimeoutAdd(priority, NEVER_MS, () => GLib.SOURCE_CONTINUE);
        timeouts.set(id, { due: clockMs + ms, ms, callback });
        return id;
    };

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

    eventsDir = dir;
    GLib.mkdir_with_parents(eventsDir, 0o755);
    eventsMonitor = Gio.File.new_for_path(eventsDir).monitor_directory(Gio.FileMonitorFlags.NONE, null);
}

export function sourceAlive(id) {
    return id !== 0 && GLib.MainContext.default().find_source_by_id(id) !== null;
}

export function fireNextTimeout() {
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

// Resolves when `start(resolve)` calls back, and throws when it never does.
export async function realWork(name, start) {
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
async function fileEventsDone() {
    const marker = `${eventsMarker++}`;
    let handlerId = 0;
    try {
        await realWork('a file event', resolve => {
            handlerId = eventsMonitor.connect('changed', (_monitor, file) => {
                if (file.get_basename() === marker)
                    resolve();
            });
            GLib.mkdir(`${eventsDir}/${marker}`, 0o755);
        });
    } finally {
        eventsMonitor.disconnect(handlerId);
    }
}

export async function sleep(ms) {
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
