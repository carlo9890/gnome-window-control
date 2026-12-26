// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//
// ui/popupMenu.js of GNOME Shell: a menu and its items.

class Signals {
    constructor() {
        this.handlers = [];
    }
    connect(signal, callback) {
        this.handlers.push([signal, callback]);
        return this.handlers.length;
    }
    disconnect(id) {
        if (!this.handlers[id - 1])
            throw new Error(`bad menu handler id ${id}`);
        this.handlers[id - 1] = null;
    }
    emit(signal, ...args) {
        for (const handler of this.handlers) {
            if (handler?.[0] === signal)
                handler[1](this, ...args);
        }
    }
}
export class Menu extends Signals {
    constructor() {
        super();
        this.items = [];
    }
    addMenuItem(item) {
        this.items.push(item);
    }
    open() {
        this.emit('open-state-changed', true);
    }
}
export class PopupBaseMenuItem extends Signals {
    constructor() {
        super();
        this.visible = true;
        this.sensitive = true;
        this.children = [];
    }
    add_child(child) {
        this.children.push(child);
    }
    insert_child_at_index(child, index) {
        this.children.splice(index, 0, child);
    }
    setSensitive(sensitive) {
        this.sensitive = sensitive;
    }
    activate() {
        this.emit('activate');
    }
}
export class PopupMenuItem extends PopupBaseMenuItem {
    constructor(text) {
        super();
        this.label = { text };
    }
}
export class PopupSwitchMenuItem extends PopupMenuItem {
    constructor(text, active) {
        super(text);
        this.state = active;
    }
    setToggleState(state) {
        this.state = state;
    }
    toggle() {
        this.state = !this.state;
        this.emit('toggled', this.state);
    }
}
export class PopupSubMenuMenuItem extends PopupMenuItem {
    constructor(text) {
        super(text);
        this.menu = new Menu();
    }
}
export class PopupSeparatorMenuItem {
    constructor() {
        this.visible = true;
    }
}
