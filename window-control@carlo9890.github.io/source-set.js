// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
// The timeouts and idles of one owner. Imports GLib only, so GNOME Shell and the
// preferences process load it.

import GLib from 'gi://GLib';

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
