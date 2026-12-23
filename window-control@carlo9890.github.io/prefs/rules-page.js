// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
// The Rules page: a rules.json editor that checks the text with the extension's
// own grammar, saves only a valid file and applies the rules over D-Bus. It
// adds the rule the top-bar menu makes from the focused window. The rules.d
// drop-ins are listed read only.

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import Pango from 'gi://Pango';
import { appliedMessage, dropInNames } from '../rules-format.js';
import { CONFIG_DIR, DROPIN_DIR, RULES_FILE, regularFileNames, DirectoryWatch, decode } from '../rules-files.js';
import { prependRule, checkRules, ruleSummary, rulesLabel } from './rules-check.js';
import { readText, writeText } from './rules-disk.js';

const PENDING_RULE_KEY = 'pending-rule';
const CHECK_DELAY_MS = 300;
// An editor's save raises several events; read the file once they stop.
const DISK_DEBOUNCE_MS = 100;
const EXAMPLE = '[\n  { "match": { "class": "org.gnome.TextEditor" }, "tile": "left" }\n]\n';

function displayPath(file) {
    const home = Gio.File.new_for_path(GLib.get_home_dir());
    const relative = home.get_relative_path(file);
    return relative ? `~/${relative}` : file.get_path();
}

export class RulesEditor {
    constructor(window, settings) {
        this._window = window;
        this._settings = settings;
        this._pendingRuleId = 0;
        this._file = Gio.File.new_for_path(GLib.build_filenamev([CONFIG_DIR, RULES_FILE]));
        this._dropInDir = Gio.File.new_for_path(GLib.build_filenamev([CONFIG_DIR, DROPIN_DIR]));
        this._dropInRows = [];
        this._dropInsFailed = false;
        this._fileWatch = new DirectoryWatch();
        this._dropInWatch = new DirectoryWatch();
        // The text on disk, '' for no file, and the text _load put in the
        // buffer: the two differ when the file is missing and the buffer
        // holds EXAMPLE.
        this._savedText = null;
        this._loadedText = null;
        // Whether there was no file at the last read.
        this._missing = false;
        this._result = { ok: false, message: '', line: null };
        // The message of the last failed read of rules.json, or null.
        this._readError = null;
        this._checkId = 0;
        this._diskId = 0;
        this._diskToast = null;
        this._cancellable = new Gio.Cancellable();

        this.page = new Adw.PreferencesPage({ title: 'Rules', icon_name: 'document-edit-symbolic' });
        this.page.add(this._buildEditorGroup());
        this.page.add(this._buildDropInGroup());
        this.page.add(this._buildApplyGroup());

        this._load();
        this._loadDropIns();
        this._watch();
        window.connect('close-request', () => {
            this._destroy();
            return false;
        });
    }

    // Whether rules.json or a drop-in cannot be read or does not validate, as
    // this page shows it. Exact only before an edit. A rules.json that is not
    // UTF-8 counts here, though the extension decodes and loads it.
    get hasErrors() {
        return this._readError !== null || !this._result.ok || this._dropInsFailed;
    }

    // Add the rule the top-bar menu made to the buffer, unsaved: now, and
    // each time the menu makes one while the window is open. Call it once the
    // page is in the window.
    followPendingRule() {
        this._pendingRuleId = this._settings.connect(`changed::${PENDING_RULE_KEY}`, () => this._takePendingRule());
        this._takePendingRule();
    }

    _takePendingRule() {
        const rule = this._settings.get_string(PENDING_RULE_KEY);
        if (!rule)
            return;
        this._settings.set_string(PENDING_RULE_KEY, '');
        this._window.visible_page = this.page;
        if (this._readError !== null) {
            this._toast(`Cannot read ${RULES_FILE}: ${this._readError}`);
            return;
        }
        // The example shown for a missing file is no text of the user's, and
        // an empty file holds no rule.
        const current = this._buffer.text;
        const empty = (current === EXAMPLE && this._savedText === '') || current.trim() === '';
        const text = prependRule(empty ? '[]' : current, rule);
        if (text === null) {
            this._toast(`Fix the errors in ${RULES_FILE}, then add the rule again`);
            return;
        }
        // One step the editor can undo, shown from the top, where the new
        // rule is.
        this._buffer.begin_user_action();
        const [start, end] = this._buffer.get_bounds();
        this._buffer.delete(start, end);
        this._buffer.insert(this._buffer.get_start_iter(), text, -1);
        this._buffer.end_user_action();
        this._buffer.place_cursor(this._buffer.get_start_iter());
        this._view.vadjustment.value = 0;
        this._toast('Rule added at the start. Edit it, then save.');
    }

    _destroy() {
        if (this._pendingRuleId) {
            this._settings.disconnect(this._pendingRuleId);
            this._pendingRuleId = 0;
        }
        this._cancellable.cancel();
        if (this._checkId) {
            GLib.source_remove(this._checkId);
            this._checkId = 0;
        }
        if (this._diskId) {
            GLib.source_remove(this._diskId);
            this._diskId = 0;
        }
        this._fileWatch.stop();
        this._dropInWatch.stop();
    }

    _buildEditorGroup() {
        const group = new Adw.PreferencesGroup({
            title: RULES_FILE,
            description: displayPath(this._file),
        });
        this._revertButton = new Gtk.Button({ label: 'Revert', valign: Gtk.Align.CENTER });
        this._revertButton.connect('clicked', () => this._load());
        this._saveButton = new Gtk.Button({
            label: 'Save',
            valign: Gtk.Align.CENTER,
            css_classes: ['suggested-action'],
        });
        this._saveButton.connect('clicked', () => this._save());
        const buttons = new Gtk.Box({ spacing: 6 });
        buttons.append(this._revertButton);
        buttons.append(this._saveButton);
        group.header_suffix = buttons;

        this._buffer = new Gtk.TextBuffer();
        this._errorTag = new Gtk.TextTag({ underline: Pango.Underline.ERROR });
        this._buffer.tag_table.add(this._errorTag);
        this._buffer.connect('changed', () => this._scheduleCheck());
        this._view = new Gtk.TextView({
            buffer: this._buffer,
            monospace: true,
            top_margin: 12,
            bottom_margin: 12,
            left_margin: 12,
            right_margin: 12,
        });
        this._view.update_property([Gtk.AccessibleProperty.LABEL], [RULES_FILE]);
        const scrolled = new Gtk.ScrolledWindow({
            child: this._view,
            propagate_natural_height: true,
            min_content_height: 160,
            max_content_height: 480,
            css_classes: ['card'],
            margin_bottom: 12,
        });
        group.add(scrolled);

        this._statusIcon = new Gtk.Image({ valign: Gtk.Align.CENTER });
        this._statusRow = new Adw.ActionRow({ subtitle_selectable: true });
        this._statusRow.add_prefix(this._statusIcon);
        const list = new Gtk.ListBox({ selection_mode: Gtk.SelectionMode.NONE, css_classes: ['boxed-list'] });
        list.append(this._statusRow);
        group.add(list);
        return group;
    }

    _buildDropInGroup() {
        this._dropInGroup = new Adw.PreferencesGroup({
            title: 'Rule Files from Other Programs',
            description: GLib.markup_escape_text(
                `${displayPath(this._dropInDir)}. Read-only. Rules in ${RULES_FILE} take priority.`, -1),
            visible: false,
        });
        return this._dropInGroup;
    }

    _buildApplyGroup() {
        const group = new Adw.PreferencesGroup();
        this._applyRow = new Adw.ActionRow({
            title: 'Apply Rules to Open Windows',
        });
        this._applyButton = new Gtk.Button({ label: 'Apply', valign: Gtk.Align.CENTER });
        this._applyButton.connect('clicked', () => this._apply());
        this._applyRow.add_suffix(this._applyButton);
        group.add(this._applyRow);
        return group;
    }

    // [name, subtitle, valid] per drop-in file. A missing rules.d has none.
    _readDropIns() {
        let infos;
        try {
            infos = [...this._dropInDir.enumerate_children('standard::name,standard::type',
                Gio.FileQueryInfoFlags.NONE, null)];
        } catch (e) {
            if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                return [];
            return [[DROPIN_DIR, `Cannot read: ${e.message}`, false]];
        }
        // Following symlinks, as the extension does, so a FIFO is never opened.
        return dropInNames(regularFileNames(infos)).map(name => {
            try {
                const [, bytes] = this._dropInDir.get_child(name).load_contents(null);
                const text = decode(bytes);
                return [name, ruleSummary(text), checkRules(text).ok];
            } catch (e) {
                return [name, `Cannot read: ${e.message}`, false];
            }
        });
    }

    _loadDropIns() {
        for (const row of this._dropInRows)
            this._dropInGroup.remove(row);
        const dropIns = this._readDropIns();
        this._dropInsFailed = dropIns.some(([, , valid]) => !valid);
        this._dropInRows = dropIns.map(([name, subtitle, valid]) => {
            const row = new Adw.ActionRow({
                title: GLib.markup_escape_text(name, -1),
                subtitle: GLib.markup_escape_text(subtitle, -1),
                subtitle_selectable: true,
            });
            if (!valid) {
                row.add_prefix(new Gtk.Image({
                    icon_name: 'dialog-error-symbolic',
                    css_classes: ['error'],
                    valign: Gtk.Align.CENTER,
                }));
            }
            this._dropInGroup.add(row);
            return row;
        });
        this._dropInGroup.visible = this._dropInRows.length > 0;
    }

    _load() {
        this._diskToast?.dismiss();
        let text;
        try {
            text = readText(this._file);
        } catch (e) {
            this._toast(`Cannot read ${RULES_FILE}: ${e.message}`);
            this._readError = e.message;
            // At the first load the buffer is empty and there is nothing
            // to save: Apply must stay usable for the drop-in rules.
            this._savedText ??= '';
            this._loadedText ??= '';
            this._syncButtons();
            return;
        }
        this._readError = null;
        this._missing = text === null;
        this._savedText = text ?? '';
        this._loadedText = text ?? EXAMPLE;
        this._buffer.text = this._loadedText;
        this._check();
    }

    _save() {
        const text = this._buffer.text;
        try {
            writeText(this._file, text, this._savedText);
        } catch (e) {
            // Changed since the page read it, which the monitor may not
            // report at all.
            if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.WRONG_ETAG))
                this._onDiskChange();
            else
                this._toast(`Cannot save ${RULES_FILE}: ${e.message}`);
            return;
        }
        this._diskToast?.dismiss();
        this._readError = null;
        this._missing = false;
        this._savedText = text;
        this._loadedText = text;
        this._syncButtons();
        this._toast(`Saved ${RULES_FILE}`);
    }

    // Watch the directory, not the file, so a save by rename is seen. The
    // rules.d monitor is made again when that folder changes, so one created
    // later is watched too.
    _watch() {
        try {
            this._file.get_parent().make_directory_with_parents(null);
        } catch (e) {
            if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS))
                this._toast(`Cannot create ${CONFIG_DIR}: ${e.message}`);
        }
        // Compared as files, not by name: get_basename() throws for a name
        // that is not UTF-8.
        try {
            const dir = this._file.get_parent();
            this._fileWatch.start(dir, file => {
                // The event of the watched folder itself reports that it was
                // deleted, or made again with other files in it.
                if (file.equal(this._dropInDir) || file.equal(dir))
                    this._watchDropIns();
                else if (!file.equal(this._file))
                    return;
                this._scheduleDiskChange();
            });
        } catch (e) {
            this._toast(`Cannot watch ${CONFIG_DIR}: ${e.message}`);
            return;
        }
        this._watchDropIns();
    }

    _watchDropIns() {
        try {
            this._dropInWatch.start(this._dropInDir, () => this._scheduleDiskChange());
        } catch (e) {
            this._toast(`Cannot watch ${DROPIN_DIR}: ${e.message}`);
        }
    }

    _scheduleDiskChange() {
        if (this._diskId)
            GLib.source_remove(this._diskId);
        this._diskId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, DISK_DEBOUNCE_MS, () => {
            this._diskId = 0;
            this._onDiskChange();
            return GLib.SOURCE_REMOVE;
        });
    }

    _onDiskChange() {
        this._loadDropIns();
        let onDisk;
        try {
            onDisk = readText(this._file);
        } catch (e) {
            this._toast(`Cannot read ${RULES_FILE}: ${e.message}`);
            this._readError = e.message;
            this._syncButtons();
            return;
        }
        this._readError = null;
        const text = onDisk ?? '';
        const missing = onDisk === null;
        if (text === this._savedText && missing === this._missing) {
            this._syncButtons();
            return;
        }
        if (this._buffer.text === this._loadedText) {
            this._load();
            return;
        }
        this._savedText = text;
        this._missing = missing;
        this._syncButtons();
        this._diskToast?.dismiss();
        // The file is again what the user started from.
        if (text === this._loadedText)
            return;
        this._diskToast = new Adw.Toast({
            title: `${RULES_FILE} changed on disk`,
            button_label: 'Reload',
            timeout: 0,
        });
        this._diskToast.connect('button-clicked', () => this._load());
        this._diskToast.connect('dismissed', () => {
            this._diskToast = null;
        });
        this._window.add_toast(this._diskToast);
    }

    _scheduleCheck() {
        if (this._checkId)
            GLib.source_remove(this._checkId);
        this._checkId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, CHECK_DELAY_MS, () => {
            this._checkId = 0;
            this._check();
            return GLib.SOURCE_REMOVE;
        });
        this._syncButtons();
    }

    _check() {
        if (this._checkId) {
            GLib.source_remove(this._checkId);
            this._checkId = 0;
        }
        const [start, end] = this._buffer.get_bounds();
        this._buffer.remove_tag(this._errorTag, start, end);
        this._result = checkRules(this._buffer.text);
        if (!this._result.ok && this._result.line)
            this._markLine(this._result.line);
        this._syncButtons();
    }

    _markLine(line) {
        const [, lineStart] = this._buffer.get_iter_at_line(line - 1);
        const lineEnd = lineStart.copy();
        if (!lineEnd.ends_line())
            lineEnd.forward_to_line_end();
        this._buffer.apply_tag(this._errorTag, lineStart, lineEnd);
    }

    // Save takes a valid, changed text only: the extension loads no rule at
    // all from a file with one error. Apply waits for a save only after an
    // edit: the example shown for a missing file is no change of the user's.
    _syncButtons() {
        const modified = this._buffer.text !== this._savedText;
        const edited = this._buffer.text !== this._loadedText;
        const checked = this._checkId === 0;
        this._saveButton.sensitive = modified && checked && this._result.ok;
        this._revertButton.sensitive = edited;
        this._applyButton.sensitive = !(modified && edited);
        this._syncStatus(modified, edited);
        this._applyRow.subtitle = modified && edited
            ? 'Save your changes first'
            : 'Uses the saved rules of all files';
    }

    _syncStatus(modified, edited) {
        const error = this._readError !== null || !this._result.ok;
        this._statusIcon.icon_name = error ? 'dialog-error-symbolic' : 'object-select-symbolic';
        this._statusIcon.css_classes = [error ? 'error' : 'success'];
        if (this._readError !== null) {
            this._statusRow.title = `Cannot read ${RULES_FILE}`;
            this._statusRow.subtitle = GLib.markup_escape_text(this._readError, -1);
        } else if (this._result.ok) {
            this._statusRow.title = `Valid, ${rulesLabel(this._result.count)}`;
            this._statusRow.subtitle = this._statusSubtitle(modified, edited);
        } else {
            const { line, message } = this._result;
            this._statusRow.title = line ? `Error on line ${line}` : 'Error';
            this._statusRow.subtitle = GLib.markup_escape_text(message, -1);
        }
    }

    _statusSubtitle(modified, edited) {
        if (!modified)
            return '';
        if (this._missing && this._loadedText === EXAMPLE && !edited)
            return `Example only. ${RULES_FILE} does not exist. Save to create it.`;
        return 'Not saved';
    }

    _apply() {
        Gio.DBus.session.call('org.gnome.Shell', '/org/gnome/Shell/Extensions/WindowControl',
            'org.gnome.Shell.Extensions.WindowControl', 'ApplyRules', new GLib.Variant('(t)', [0]),
            new GLib.VariantType('(u)'), Gio.DBusCallFlags.NONE, -1, this._cancellable, (connection, result) => {
                try {
                    const [applied] = connection.call_finish(result).deep_unpack();
                    this._toast(appliedMessage(applied));
                } catch (e) {
                    if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        return;
                    Gio.DBusError.strip_remote_error(e);
                    this._toast(`Cannot apply the rules: ${e.message}`);
                }
            });
    }

    _toast(title) {
        // The disk toast has no timeout: a toast of normal priority would wait
        // until the user closes it.
        const priority = this._diskToast ? Adw.ToastPriority.HIGH : Adw.ToastPriority.NORMAL;
        this._window.add_toast(new Adw.Toast({ title: GLib.markup_escape_text(title, -1), priority }));
    }
}
