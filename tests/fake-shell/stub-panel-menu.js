// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//
// ui/panelMenu.js of GNOME Shell: a top-bar button.

import { panel } from './stub-main.js';
import { Menu } from './stub-popup-menu.js';

export class Button {
    constructor(alignment, name) {
        this.name = name;
        this.children = [];
        this.menu = new Menu();
    }
    add_child(child) {
        this.children.push(child);
    }
    destroy() {
        delete panel.statusArea[this.role];
    }
}
