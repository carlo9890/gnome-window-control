// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
// The Shortcuts page: one row per shortcut key. Activating a row opens a
// dialog that takes the next key chord.

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import { SHORTCUT_GROUPS, displayAccelerator, needsModifier, storedAccelerator } from '../shortcut-list.js';

// libadwaita 1.8 (GNOME 49) has the stock shortcut look; older versions get
// GTK's label, which draws a + between the keys.
const ShortcutLabel = Adw.ShortcutLabel ?? Gtk.ShortcutLabel;

export function buildShortcutsPage(window, settings) {
    const page = new Adw.PreferencesPage({
        title: 'Shortcuts',
        icon_name: 'input-keyboard-symbolic',
    });
    const titles = new Map(SHORTCUT_GROUPS.flatMap(group => group.keys));
    const handlerIds = [];
    const resetAll = resetGroup(settings, titles);
    for (const group of SHORTCUT_GROUPS) {
        const prefsGroup = new Adw.PreferencesGroup({
            title: group.title,
            description: group.description ?? null,
        });
        for (const [key, title] of group.keys) {
            const row = shortcutRow(window, settings, key, title, titles);
            prefsGroup.add(row.widget);
            handlerIds.push(settings.connect(`changed::${key}`, () => {
                row.update();
                resetAll.update();
            }));
        }
        page.add(prefsGroup);
    }
    page.add(resetAll.widget);
    window.connect('close-request', () => {
        for (const id of handlerIds)
            settings.disconnect(id);
        return false;
    });
    return page;
}

function shortcutRow(window, settings, key, title, titles) {
    const row = new Adw.ActionRow({ title, activatable: true });
    const label = new ShortcutLabel({ disabled_text: 'Disabled', valign: Gtk.Align.CENTER });
    const reset = new Gtk.Button({
        icon_name: 'edit-undo-symbolic',
        tooltip_text: 'Reset to the Default',
        valign: Gtk.Align.CENTER,
        css_classes: ['flat'],
    });
    reset.update_property([Gtk.AccessibleProperty.LABEL], [`Reset “${title}” to the default`]);
    reset.connect('clicked', () => {
        const [accelerator] = settings.get_default_value(key).deep_unpack();
        const holder = accelerator && holderOf(window, settings, accelerator, key, titles);
        if (holder)
            // The high priority shows it over the toast of the Rules page that has no timeout.
            window.add_toast(new Adw.Toast({
                title: GLib.markup_escape_text(usedBy(accelerator, holder), -1),
                priority: Adw.ToastPriority.HIGH,
            }));
        else
            settings.reset(key);
    });
    row.add_suffix(label);
    row.add_suffix(reset);
    row.connect('activated', () => captureShortcut(window, settings, key, title, titles));

    const update = () => {
        label.accelerator = displayAccelerator(settings.get_strv(key)[0] ?? '');
        // Hidden, not removed, so the key columns of the rows stay in line.
        const customized = settings.get_user_value(key) !== null;
        reset.sensitive = customized;
        reset.can_target = customized;
        reset.opacity = customized ? 1 : 0;
        reset.update_state([Gtk.AccessibleState.HIDDEN], [!customized]);
    };
    update();
    return { widget: row, update };
}

function resetGroup(settings, titles) {
    const group = new Adw.PreferencesGroup();
    const row = new Adw.ActionRow({
        title: 'Reset All Shortcuts',
        subtitle: 'Restore the default Ctrl+Super and numpad keys',
    });
    const button = new Gtk.Button({ label: 'Reset', valign: Gtk.Align.CENTER });
    button.connect('clicked', () => {
        for (const key of titles.keys())
            settings.reset(key);
    });
    row.add_suffix(button);
    group.add(row);
    const update = () => {
        button.sensitive = [...titles.keys()].some(key => settings.get_user_value(key) !== null);
    };
    update();
    return { widget: group, update };
}

function usedBy(accelerator, holder) {
    const [, keyval, mods] = Gtk.accelerator_parse(displayAccelerator(accelerator));
    return `${Gtk.accelerator_get_label(keyval, mods)} is already used by “${holder}”.`;
}

// Mutter binds a key by its keycode, so KP_7 and KP_Home, one key with Num
// Lock on and off, are the same shortcut.
function parseChord(window, accelerator) {
    const [, keyval, keycodes, mods] = Gtk.accelerator_parse_with_keycode(accelerator, window.get_display());
    return { keyval, keycodes: keycodes ?? [], mods };
}

// The shortcut that already holds `accelerator`, other than `key`, or null.
function holderOf(window, settings, accelerator, key, titles) {
    const wanted = parseChord(window, accelerator);
    for (const [other, title] of titles) {
        if (other === key)
            continue;
        for (const held of settings.get_strv(other)) {
            const chord = parseChord(window, held);
            if (chord.mods === wanted.mods && (chord.keyval === wanted.keyval ||
                chord.keycodes.some(keycode => wanted.keycodes.includes(keycode))))
                return title;
        }
    }
    return null;
}

function captureShortcut(window, settings, key, title, titles) {
    const status = new Adw.StatusPage({
        icon_name: 'input-keyboard-symbolic',
        title,
        description: 'Press Esc to cancel or Backspace to disable the shortcut.',
    });
    const toolbar = new Adw.ToolbarView({ content: status });
    toolbar.add_top_bar(new Adw.HeaderBar());
    const dialog = new Adw.Window({
        title: 'Set Shortcut',
        modal: true,
        transient_for: window,
        default_width: 480,
        default_height: 440,
        content: toolbar,
    });

    // Without the inhibit, GNOME Shell takes a chord it has bound itself,
    // these shortcuts included, before the dialog sees it.
    dialog.connect('map', () => dialog.get_surface().inhibit_system_shortcuts(null));

    // GDK reports no modifier for AltGr, so its key is followed here.
    let altGr = false;
    const controller = new Gtk.EventControllerKey();
    controller.connect('key-released', (_controller, keyval) => {
        if (keyval === Gdk.KEY_ISO_Level3_Shift)
            altGr = false;
    });
    controller.connect('key-pressed', (_controller, keyval, keycode, state) => {
        if (keyval === Gdk.KEY_ISO_Level3_Shift)
            altGr = true;
        const mods = state & Gtk.accelerator_get_default_mod_mask();
        if (mods === 0 && keyval === Gdk.KEY_Escape) {
            dialog.close();
            return Gdk.EVENT_STOP;
        }
        if (mods === 0 && keyval === Gdk.KEY_BackSpace) {
            settings.set_strv(key, []);
            dialog.close();
            return Gdk.EVENT_STOP;
        }
        // The symbol of the key without a modifier. Mutter looks for a stored
        // symbol among those first: parenleft, which Shift makes of the 9 of a
        // US keyboard, is another key there.
        const [, base] = dialog.get_display().translate_key(keycode, 0, controller.get_group());
        if (!Gtk.accelerator_valid(base, mods))
            return Gdk.EVENT_STOP;
        if (needsModifier(mods, Gdk.ModifierType.SHIFT_MASK)) {
            status.description = 'Hold Super, Ctrl or Alt with the key. Press another shortcut, or Esc to cancel.';
            return Gdk.EVENT_STOP;
        }
        if (altGr) {
            status.description = 'A shortcut cannot use AltGr. Press another shortcut, or Esc to cancel.';
            return Gdk.EVENT_STOP;
        }
        // GDK writes a symbol that has no name, such as the Romanian ș, as
        // U+0219, which neither GTK nor mutter reads.
        const accelerator = storedAccelerator(Gtk.accelerator_name(base, mods));
        if (!Gtk.accelerator_parse(accelerator)[0]) {
            status.description = 'A shortcut cannot use this key. Press another shortcut, or Esc to cancel.';
            return Gdk.EVENT_STOP;
        }
        const holder = holderOf(window, settings, accelerator, key, titles);
        if (holder) {
            status.description = GLib.markup_escape_text(
                `${usedBy(accelerator, holder)} Press another shortcut, or Esc to cancel.`, -1);
            return Gdk.EVENT_STOP;
        }
        settings.set_strv(key, [accelerator]);
        dialog.close();
        return Gdk.EVENT_STOP;
    });
    dialog.add_controller(controller);
    dialog.present();
}
