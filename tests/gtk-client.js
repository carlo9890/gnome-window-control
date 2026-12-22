#!/usr/bin/env -S gjs -m
// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//
// A GTK 4 window that draws its own title bar, for the live suites:
//
//     GDK_BACKEND=x11 gjs -m tests/gtk-client.js <name> [minimize]
//
// <name> is its title and its WM class. With "minimize" it minimizes itself
// once it is shown, then prints "minimized". Runs until it is killed.

import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';

const [name, action] = ARGV;
GLib.set_prgname(name);
Gtk.init();
const win = new Gtk.Window({ title: name, default_width: 500, default_height: 400 });
win.set_titlebar(new Gtk.HeaderBar());
win.present();
if (action === 'minimize') {
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
        win.minimize();
        print('minimized');
        return GLib.SOURCE_REMOVE;
    });
}
new GLib.MainLoop(null, false).run();
