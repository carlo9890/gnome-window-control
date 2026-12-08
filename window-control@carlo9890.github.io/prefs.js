// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
// The preferences window: the top-bar icon switch, the keyboard shortcuts and
// a rules.json editor. The modules it loads are in prefs/.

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
        const rules = new RulesEditor(window);
        window.add(rules.page);
        // A file with errors has its rules off: open on the page that shows
        // them, from the top-bar icon's warning item and from anywhere else.
        if (rules.hasErrors)
            window.visible_page = rules.page;
    }

    _buildGeneralPage(settings) {
        const page = new Adw.PreferencesPage({ title: 'General', icon_name: 'preferences-system-symbolic' });
        const group = new Adw.PreferencesGroup({ title: 'Top Bar' });
        const row = new Adw.SwitchRow({
            title: 'Show Icon',
            subtitle: 'Its menu applies the rules again and opens the preferences',
        });
        settings.bind('show-indicator', row, 'active', Gio.SettingsBindFlags.DEFAULT);
        group.add(row);
        page.add(group);
        return page;
    }
}
