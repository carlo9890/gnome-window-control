#!/usr/bin/env -S gjs -m
// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//
// Turn on the first <count> monitors of a headless GNOME Shell, side by side,
// and turn off the others:
//
//     gjs -m tests/set-monitors.js <count>
//
// For the virtual monitors of scripts/start-headless.sh, which have one mode
// each. On a real desktop it would drop the user's layout, so it refuses there.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import System from 'system';

if (!GLib.getenv('HEADLESS_SCRATCH')) {
    printerr('set-monitors.js: only in a headless shell (HEADLESS_SCRATCH is not set)');
    System.exit(2);
}

function call(method, args) {
    return Gio.DBus.session.call_sync('org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig',
        'org.gnome.Mutter.DisplayConfig', method, args, null, Gio.DBusCallFlags.NONE, 5000, null).recursiveUnpack();
}

const TEMPORARY = 1;
const [serial, monitors] = call('GetCurrentState', null);
let x = 0;
const logicalMonitors = monitors.slice(0, Number(ARGV[0])).map(([[connector], [[mode, width]]], index) => {
    const monitor = [x, 0, 1, 0, index === 0, [[connector, mode, {}]]];
    x += width;
    return monitor;
});
call('ApplyMonitorsConfig',
    new GLib.Variant('(uua(iiduba(ssa{sv}))a{sv})', [serial, TEMPORARY, logicalMonitors, {}]));
