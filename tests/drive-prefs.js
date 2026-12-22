#!/usr/bin/env -S gjs -m
// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//
// Read and operate the open preferences window over AT-SPI, on the current
// session bus:
//
//     gjs -m tests/drive-prefs.js labels           # the text on screen, one label per line
//     gjs -m tests/drive-prefs.js focused          # the name of the widget with the focus
//     gjs -m tests/drive-prefs.js click <button>   # a button or a page tab
//
// <button> is an accessible name. Exits 1 when no button has it. GTK takes no
// command for a list row, nor, on GNOME 46, for a text view: press their keys with
// inject-keys.js.

import Atspi from 'gi://Atspi?version=2.0';
import System from 'system';

// The process that shows the preferences of every extension.
const PREFS_APP = 'org.gnome.Shell.Extensions';

function* walk(accessible) {
    // A widget can go away during the walk.
    if (!accessible)
        return;
    yield accessible;
    for (let i = 0; i < accessible.get_child_count(); i++)
        yield* walk(accessible.get_child_at_index(i));
}

function click(accessible) {
    for (let i = 0; i < accessible.get_n_actions(); i++) {
        if (accessible.get_action_name(i) === 'click')
            return accessible.do_action(i);
    }
    return false;
}

const [command, name] = ARGV;
Atspi.init();
const app = [...walk(Atspi.get_desktop(0))].find(a => a.get_name() === PREFS_APP);
const widgets = [...walk(app)];

if (command === 'labels') {
    for (const widget of widgets.filter(w => w.get_role() === Atspi.Role.LABEL))
        print(widget.get_name());
} else if (command === 'focused') {
    for (const widget of widgets.filter(w => w.get_state_set().contains(Atspi.StateType.FOCUSED)))
        print(widget.get_name());
} else if (command !== 'click' || !widgets.some(widget => widget.get_name() === name && click(widget))) {
    System.exit(1);
}
