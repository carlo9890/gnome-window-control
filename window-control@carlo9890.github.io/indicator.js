// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
// The top-bar icon, shown when the show-indicator setting is on. Its menu
// names the rules files whose rules are off, shows the last run of the rules,
// applies the rules again and opens the preferences window.

import Clutter from 'gi://Clutter';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

// At least 3:1 on the dark and the light top bar and menu.
// docs/user-guide/shortcuts.md calls this dot amber.
const WARNING_COLOR = '#c07d00';
// More failed files are counted, not named, so the menu keeps its width.
const NAMED_FILES = 3;

export class WindowControlIndicator {
    constructor(extension, gicon, applyRules) {
        this._name = extension.metadata.name;
        this._button = new PanelMenu.Button(0.0, this._name, false);
        const iconBox = new St.Widget({ layout_manager: new Clutter.BinLayout() });
        iconBox.add_child(new St.Icon({ gicon, style_class: 'system-status-icon' }));
        this._badge = new St.Widget({
            style: `width: 6px; height: 6px; border-radius: 3px; background-color: ${WARNING_COLOR};`,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.START,
            visible: false,
        });
        iconBox.add_child(this._badge);
        this._button.add_child(iconBox);

        this._items = [];
        this._failedItem = this._buildFailedItem(() => extension.openPreferences());
        this._failedSeparator = new PopupMenu.PopupSeparatorMenuItem();
        this._failedSeparator.visible = false;
        this._button.menu.addMenuItem(this._failedSeparator);
        this._lastRunItem = new PopupMenu.PopupMenuItem('');
        this._lastRunItem.setSensitive(false);
        this._lastRunItem.visible = false;
        this._button.menu.addMenuItem(this._lastRunItem);
        this._addItem(new PopupMenu.PopupMenuItem('Apply Rules Again'), () => applyRules());
        this._button.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._addItem(new PopupMenu.PopupMenuItem('Settings'), () => extension.openPreferences());
        Main.panel.addToStatusArea(extension.uuid, this._button);
    }

    destroy() {
        for (const [item, id] of this._items)
            item.disconnect(id);
        this._items = [];
        this._button.destroy();
        this._button = null;
    }

    // `labels`: the rules files whose rules are off. The preferences window
    // opens on its Rules page while there is one.
    setFailedFiles(labels) {
        const failed = labels.length > 0;
        this._badge.visible = failed;
        this._failedItem.visible = failed;
        this._failedSeparator.visible = failed;
        if (!failed) {
            this._button.accessible_name = this._name;
            return;
        }
        this._failedTitle.text = labels.length === 1
            ? '1 rules file has errors'
            : `${labels.length} rules files have errors`;
        const more = labels.length - NAMED_FILES;
        const named = labels.slice(0, NAMED_FILES).join(', ');
        this._failedDetail.text = `The rules of ${more > 0 ? `${named} and ${more} more` : named} are off`;
        this._button.accessible_name = `${this._name}, ${this._failedTitle.text}`;
    }

    setLastRun(text) {
        this._lastRunItem.label.text = text;
        this._lastRunItem.visible = true;
    }

    _buildFailedItem(activate) {
        const item = new PopupMenu.PopupBaseMenuItem();
        item.add_child(new St.Icon({
            icon_name: 'dialog-warning-symbolic',
            style_class: 'popup-menu-icon',
            style: `color: ${WARNING_COLOR};`,
        }));
        const text = new St.Widget({
            layout_manager: new Clutter.BoxLayout({ orientation: Clutter.Orientation.VERTICAL }),
            x_expand: true,
        });
        this._failedTitle = new St.Label();
        this._failedDetail = new St.Label({ style: 'font-size: smaller;', opacity: 200 });
        text.add_child(this._failedTitle);
        text.add_child(this._failedDetail);
        item.add_child(text);
        item.visible = false;
        this._addItem(item, activate);
        return item;
    }

    _addItem(item, activate) {
        this._items.push([item, item.connect('activate', activate)]);
        this._button.menu.addMenuItem(item);
    }
}
