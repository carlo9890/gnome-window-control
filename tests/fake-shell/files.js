// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//
// Read and write a text file.

import GLib from 'gi://GLib';

export function write(path, text) {
    GLib.file_set_contents(path, text);
}

export function read(path) {
    return new TextDecoder().decode(GLib.file_get_contents(path)[1]);
}
