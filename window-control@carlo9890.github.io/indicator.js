// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
// The top-bar icon, shown when the show-indicator setting is on. Its menu
// names the rules files whose rules are off, switches the placement of new
// windows, applies the rules again, makes a rule from the focused window,
// tiles the focused window and opens the preferences window.

import Clutter from 'gi://Clutter';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { TILE_CELLS } from './rules-format.js';
import { SHORTCUT_GROUPS, acceleratorLabel } from './shortcut-list.js';

// At least 3:1 on the dark and the light top bar and menu.
// docs/user-guide/shortcuts.md calls this dot amber.
const WARNING_COLOR = '#c07d00';
// More failed files are counted, not named, so the menu keeps its width.
const NAMED_FILES = 3;
const PLACE_NEW_WINDOWS_KEY = 'place-new-windows';
const APPLY_RULES_KEY = 'apply-rules';
// The cells a tile item draws: its position, and for the cycle the position
// it tiles to first.
const CYCLE_WIDE_KEY = 'cycle-wide';
const CYCLE_WIDE_CELLS = TILE_CELLS['wide-right'];
const HINT_STYLE = 'font-size: smaller;';

// `actions`: applyRules(), addRule(win), tile(shortcutKey, win), and
// targetWindow(), shortcutsServed(), canAddRule(win) and canTile(win), asked
// each time the menu opens. `win` is the window targetWindow() named then:
// while a menu holds the input, GNOME Shell reports no focused window.
export class WindowControlIndicator {
    constructor(extension, gicon, settings, actions) {
        this._name = extension.metadata.name;
        this._settings = settings;
        this._actions = actions;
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

        const menu = this._button.menu;
        // [object, handler id] pairs, disconnected in destroy().
        this._handlers = [];
        this._hints = [];
        this._failedItem = this._buildFailedItem(() => extension.openPreferences());
        this._failedSeparator = new PopupMenu.PopupSeparatorMenuItem();
        this._failedSeparator.visible = false;
        menu.addMenuItem(this._failedSeparator);
        this._buildPlaceSwitch();
        this._addItem(menu, this._hintedItem('Apply Rules Again', APPLY_RULES_KEY), () => actions.applyRules());
        this._target = null;
        this._addRuleItem = this._addItem(menu, new PopupMenu.PopupMenuItem('Add Rule for Focused Window…'),
            () => actions.addRule(this._target));
        this._tileItem = new PopupMenu.PopupSubMenuMenuItem('Tile Focused Window', false);
        for (const [key, label] of SHORTCUT_GROUPS[0].keys)
            this._addItem(this._tileItem.menu, this._tileMenuItem(key, label), () => actions.tile(key, this._target));
        menu.addMenuItem(this._tileItem);
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._addItem(menu, new PopupMenu.PopupMenuItem('Settings'), () => extension.openPreferences());
        this._connect(menu, 'open-state-changed', (m, open) => {
            if (open)
                this._syncOnOpen();
        });
        Main.panel.addToStatusArea(extension.uuid, this._button);
    }

    destroy() {
        for (const [object, id] of this._handlers)
            object.disconnect(id);
        this._handlers = [];
        this._target = null;
        this._button.destroy();
        this._button = null;
    }

    // `labels`: the rules files whose rules are off. While there is one, the
    // preferences window opens on its Rules page; a window that is open
    // already keeps the page it shows.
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

    // The focused window and the shortcuts can change while the menu is shut.
    // No hint names a key while the shortcuts are not registered.
    _syncOnOpen() {
        this._target = this._actions.targetWindow();
        this._addRuleItem.setSensitive(this._actions.canAddRule(this._target));
        this._tileItem.setSensitive(this._actions.canTile(this._target));
        const served = this._actions.shortcutsServed();
        for (const [label, key] of this._hints) {
            const [accelerator] = served && this._settings.settings_schema.has_key(key)
                ? this._settings.get_strv(key) : [];
            label.text = accelerator ? acceleratorLabel(accelerator) : '';
        }
    }

    // A schema of an older version, installed while this code runs, has no
    // place-new-windows key: then there is no switch.
    _buildPlaceSwitch() {
        if (!this._settings.settings_schema.has_key(PLACE_NEW_WINDOWS_KEY))
            return;
        const item = new PopupMenu.PopupSwitchMenuItem('Place New Windows',
            this._settings.get_boolean(PLACE_NEW_WINDOWS_KEY));
        this._connect(item, 'toggled', (i, state) => this._settings.set_boolean(PLACE_NEW_WINDOWS_KEY, state));
        this._connect(this._settings, `changed::${PLACE_NEW_WINDOWS_KEY}`,
            () => item.setToggleState(this._settings.get_boolean(PLACE_NEW_WINDOWS_KEY)));
        this._button.menu.addMenuItem(item);
    }

    // A menu item with the shortcut of settings key `key` on its right.
    _hintedItem(text, key) {
        const item = new PopupMenu.PopupMenuItem(text);
        const hint = new St.Label({
            style: HINT_STYLE,
            opacity: 200,
            x_expand: true,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
        });
        item.add_child(hint);
        this._hints.push([hint, key]);
        return item;
    }

    // A tile item: the cells of the 4x2 grid it fills, drawn in the menu's
    // text colour, its name and its shortcut.
    _tileMenuItem(key, label) {
        const item = this._hintedItem(label, key);
        const cells = key === CYCLE_WIDE_KEY ? CYCLE_WIDE_CELLS : TILE_CELLS[key.replace(/^tile-/, '')];
        const glyph = new St.DrawingArea({
            style: 'width: 16px; height: 10px;',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._connect(glyph, 'repaint', area => drawCells(area, cells));
        item.insert_child_at_index(glyph, 1);
        return item;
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
        this._failedDetail = new St.Label({ style: HINT_STYLE, opacity: 200 });
        text.add_child(this._failedTitle);
        text.add_child(this._failedDetail);
        item.add_child(text);
        item.visible = false;
        this._addItem(this._button.menu, item, activate);
        return item;
    }

    _addItem(menu, item, activate) {
        this._connect(item, 'activate', activate);
        menu.addMenuItem(item);
        return item;
    }

    _connect(object, signal, handler) {
        this._handlers.push([object, object.connect(signal, handler)]);
    }
}

// The grid as four columns and two rows of cells, the ones in
// [startCol, endCol, startRow, endRow] solid and the others faint.
function drawCells(area, [startCol, endCol, startRow, endRow]) {
    const cr = area.get_context();
    const [width, height] = area.get_surface_size();
    const { red, green, blue } = area.get_theme_node().get_foreground_color();
    const cellWidth = width / 4;
    const cellHeight = height / 2;
    for (let row = 0; row < 2; row++) {
        for (let col = 0; col < 4; col++) {
            const filled = col >= startCol && col <= endCol && row >= startRow && row <= endRow;
            cr.setSourceRGBA(red / 255, green / 255, blue / 255, filled ? 1 : 0.3);
            cr.rectangle(col * cellWidth, row * cellHeight, cellWidth - 1, cellHeight - 1);
            cr.fill();
        }
    }
    cr.$dispose();
}
