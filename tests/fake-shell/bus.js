// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//
// The fake session bus and the D-Bus calls a check makes.

import GLib from 'gi://GLib';

// The session bus as the extension sees it: name watches, and a way to make a
// caller leave. As in GDBus, a watch on a name that has already left reports it
// gone from the main loop.
export const bus = {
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
export function invocation() {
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

export function showReply(call) {
    return JSON.stringify(call.reply);
}
