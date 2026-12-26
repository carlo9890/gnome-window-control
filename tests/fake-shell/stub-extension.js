// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//
// extensions/extension.js of GNOME Shell. The extension directory is the folder
// that holds the copy of this file.

import Gio from 'gi://Gio';

export class Extension {
    constructor() {
        this.dir = Gio.File.new_for_uri(import.meta.url).get_parent();
    }
}
