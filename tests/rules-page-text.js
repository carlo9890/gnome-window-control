#!/usr/bin/env -S gjs -m
// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//
// Show the Rules page of the preferences window on its own, delete its config
// folder and make it again with another rules.json, and print the text the
// page shows before and after. For test-rules-placement.sh:
//
//     XDG_CONFIG_HOME=$HEADLESS_SCRATCH/config gjs -m tests/rules-page-text.js

import Adw from 'gi://Adw?version=1';
import GLib from 'gi://GLib';
import { ROOT } from './check-helper.js';

// Deleted below, so never the user's folder.
const CONFIG_DIR = `${GLib.getenv('HEADLESS_SCRATCH')}/config/gnome-window-control`;
const { RulesEditor } = await import(`file://${ROOT}/window-control@carlo9890.github.io/prefs/rules-page.js`);

function writeRules(text) {
    GLib.mkdir_with_parents(CONFIG_DIR, 0o755);
    GLib.file_set_contents(`${CONFIG_DIR}/rules.json`, text);
}

function sleep(ms) {
    return new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
}

Adw.init();
writeRules('first');
const window = new Adw.PreferencesWindow();
const editor = new RulesEditor(window, null);
window.add(editor.page);
window.present();
await sleep(500);
const before = editor._buffer.text;
GLib.spawn_command_line_sync(`rm -r ${GLib.shell_quote(CONFIG_DIR)}`);
await sleep(500);
writeRules('second');
await sleep(5000);
print(before, editor._buffer.text);
window.close();
