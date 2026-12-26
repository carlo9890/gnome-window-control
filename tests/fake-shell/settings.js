// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//
// The settings of the extension.

// A Gio.Settings whose schema has every key the extension asks for.
export const SETTINGS = {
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
