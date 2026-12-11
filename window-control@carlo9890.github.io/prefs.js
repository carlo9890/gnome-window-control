// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
// The preferences window: the top-bar icon switch, the switch for the
// placement of new windows, the keyboard shortcuts and a rules.json editor.
// The modules it loads are in prefs/.

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';
import { RulesEditor } from './prefs/rules-page.js';
import { buildShortcutsPage } from './prefs/shortcuts-page.js';

export default class WindowControlPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_default_size(720, 700);
        window.search_enabled = false;
        window.add(this._buildGeneralPage(settings));
        window.add(buildShortcutsPage(window, settings));
        const rules = new RulesEditor(window, settings);
        window.add(rules.page);
        // A file with errors has its rules off: open on the page that shows
        // them, from the top-bar icon's warning item and from anywhere else.
        if (rules.hasErrors)
            window.visible_page = rules.page;
        rules.followPendingRule();
    }

    _buildGeneralPage(settings) {
        const page = new Adw.PreferencesPage({ title: 'General', icon_name: 'preferences-system-symbolic' });
        page.add(this._switchGroup(settings, 'Top Bar', 'show-indicator', 'Show Icon',
            'A menu for the rules, the tiles of the focused window and the preferences'));
        page.add(this._switchGroup(settings, 'Rules', 'place-new-windows', 'Place New Windows',
            'Apply the rules to each window when it opens'));
        return page;
    }

    _switchGroup(settings, title, key, rowTitle, subtitle) {
        const group = new Adw.PreferencesGroup({ title });
        const row = new Adw.SwitchRow({ title: rowTitle, subtitle });
        settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
        group.add(row);
        return group;
    }
}
