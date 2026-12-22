#!/usr/bin/env -S gjs -m
// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//
// Press a key chord in the GNOME Shell on the current session bus, through
// mutter's org.gnome.Mutter.RemoteDesktop API. That is how a headless or
// nested shell receives keyboard input without a real keyboard: the virtual
// device it creates feeds the same event path as evdev, so extension
// keybindings fire on it (mutter pins this in src/tests/keybindings.c).
//
//     DBUS_SESSION_BUS_ADDRESS=... gjs -m tests/inject-keys.js Super_L Control_L KP_Home
//
// Every keysym named is pressed in order and released in reverse order, so
// modifiers go first. Names are the xkb keysym names; the table holds the
// modifiers the shortcuts use and each numpad key under both of its names, so
// the user guide's claim that a shortcut fires with Num Lock on or off can be
// pressed by hand. A KEY_ name is a key of the keyboard, as evdev numbers it,
// whatever the layout prints on it.
//
//     gjs -m tests/inject-keys.js -
//
// reads one chord per line from standard input. For a chord a client must
// receive: a client sees the virtual keyboard come and go with each run, and
// misses the keys pressed before it has reacted.
//
// Mutter accepts a session's calls only from the bus name that created it, so
// every key goes over this one connection.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const KEYSYMS = {
    Super_L: 0xffeb,
    Shift_L: 0xffe1,
    Control_L: 0xffe3,
    KP_Home: 0xff95, KP_7: 0xffb7,
    KP_Up: 0xff97, KP_8: 0xffb8,
    KP_Page_Up: 0xff9a, KP_9: 0xffb9,
    KP_Left: 0xff96, KP_4: 0xffb4,
    KP_Begin: 0xff9d, KP_5: 0xffb5,
    KP_Right: 0xff98, KP_6: 0xffb6,
    KP_End: 0xff9c, KP_1: 0xffb1,
    KP_Down: 0xff99, KP_2: 0xffb2,
    KP_Page_Down: 0xff9b, KP_3: 0xffb3,
    KP_Add: 0xffab,
    KP_Multiply: 0xffaa,
};

// linux/input-event-codes.h
const KEYCODES = {
    KEY_LEFTMETA: 125,
    KEY_LEFTSHIFT: 42,
    KEY_LEFTCTRL: 29,
    KEY_LEFTALT: 56,
    KEY_RIGHTALT: 100,
    KEY_ENTER: 28,
    KEY_TAB: 15,
    KEY_SPACE: 57,
    KEY_4: 5,
    KEY_9: 10,
    KEY_E: 18,
    KEY_COMMA: 51,
    KEY_KP7: 71,
    KEY_KPPLUS: 78,
};

if (ARGV.length === 0) {
    printerr('Usage: inject-keys.js <KEY>... | -');
    imports.system.exit(2);
}

// The method that presses a key, and the number it takes.
function keyCall(name) {
    if (Object.hasOwn(KEYCODES, name))
        return ['NotifyKeyboardKeycode', KEYCODES[name]];
    if (Object.hasOwn(KEYSYMS, name))
        return ['NotifyKeyboardKeysym', KEYSYMS[name]];
    printerr(`Unknown key: ${name}`);
    imports.system.exit(2);
}

const bus = Gio.DBus.session;

function call(path, iface, method, args) {
    const reply = bus.call_sync('org.gnome.Mutter.RemoteDesktop', path, iface, method,
        args, null, Gio.DBusCallFlags.NONE, 5000, null);
    return reply.deep_unpack();
}

const [session] = call('/org/gnome/Mutter/RemoteDesktop', 'org.gnome.Mutter.RemoteDesktop',
    'CreateSession', null);
const SESSION_IFACE = 'org.gnome.Mutter.RemoteDesktop.Session';
call(session, SESSION_IFACE, 'Start', null);

function pressChord(names) {
    const keys = names.map(keyCall);
    const send = ([method, number], pressed) => call(session, SESSION_IFACE, method,
        new GLib.Variant('(ub)', [number, pressed]));
    for (const key of keys)
        send(key, true);
    for (const key of [...keys].reverse())
        send(key, false);
}

if (ARGV[0] === '-') {
    const input = new Gio.DataInputStream({ base_stream: Gio.File.new_for_path('/dev/stdin').read(null) });
    for (let [line] = input.read_line_utf8(null); line !== null; [line] = input.read_line_utf8(null))
        pressChord(line.split(' '));
} else {
    pressChord(ARGV);
}

call(session, SESSION_IFACE, 'Stop', null);
