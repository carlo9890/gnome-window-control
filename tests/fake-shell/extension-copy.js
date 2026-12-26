// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//
// Copies the extension into a scratch folder, where its shell-only imports are
// pointed at the stubs of this folder. Every other line is the shipped code.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import { ROOT } from '../check-helper.js';
import { read, write } from './files.js';

const EXTENSION_DIR = `${ROOT}/window-control@carlo9890.github.io`;
const STUBS_DIR = `${ROOT}/tests/fake-shell`;
const STUBS = {
    'resource:///org/gnome/shell/ui/main.js': 'stub-main.js',
    'resource:///org/gnome/shell/extensions/extension.js': 'stub-extension.js',
    'resource:///org/gnome/shell/ui/panelMenu.js': 'stub-panel-menu.js',
    'resource:///org/gnome/shell/ui/popupMenu.js': 'stub-popup-menu.js',
    'gi://St': 'stub-st.js',
    'gi://Clutter': 'stub-clutter.js',
    'gi://Shell': 'stub-shell.js',
    'resource:///org/gnome/shell/misc/config.js': 'stub-config.js',
};

function moduleNames() {
    const files = Gio.File.new_for_path(EXTENSION_DIR)
        .enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
    return [...files].map(info => info.get_name()).filter(name => name.endsWith('.js'));
}

// `configStub` is the file that stands for misc/config.js: it sets the GNOME
// Shell version the copy runs on.
export function copyExtension(dir, configStub = 'stub-config.js') {
    GLib.mkdir_with_parents(`${dir}/icons`, 0o755);
    write(`${dir}/icons/window-control-symbolic.svg`, read(`${EXTENSION_DIR}/icons/window-control-symbolic.svg`));
    for (const name of moduleNames()) {
        let text = read(`${EXTENSION_DIR}/${name}`);
        for (const [module, stub] of Object.entries(STUBS))
            text = text.replace(`'${module}'`, `'./${stub}'`);
        write(`${dir}/${name}`, text);
    }
    for (const stub of Object.values(STUBS))
        write(`${dir}/${stub}`, read(`${STUBS_DIR}/${stub}`));
    write(`${dir}/stub-config.js`, read(`${STUBS_DIR}/${configStub}`));
}
