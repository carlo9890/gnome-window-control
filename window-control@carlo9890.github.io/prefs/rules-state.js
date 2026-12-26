// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
// What the rules editor shows for its text against rules.json on disk: when an
// edit survives, when the buffer reloads, which buttons work and what the
// status says. Imports no GTK, so tests/check-prefs.js can run it.

import { RULES_FILE } from '../rules-files.js';
import { rulesLabel } from './rules-check.js';

const EXAMPLE = '[\n  { "match": { "class": "org.gnome.TextEditor" }, "tile": "left" }\n]\n';

// loaded, loadFailed, saved, diskChanged and diskReadFailed return what to do
// once: `notice` is 'show' for a new "changed on disk" notice in place of an
// older one, 'dismiss' or 'keep', and `bufferText` is the text to put in the
// buffer, or null to keep the text. `view` is what the page shows until the
// next event.
export class RulesState {
    constructor() {
        this._bufferText = '';
        // The text on disk, '' for no file, and the text the buffer was last
        // loaded with: the two differ when the file is missing and the buffer
        // holds EXAMPLE.
        // Both start as '', the text of the empty buffer: when the first load
        // fails there is nothing to save, and Apply must stay usable for the
        // drop-in rules.
        this._savedText = '';
        this._loadedText = '';
        // Whether there was no file at the last read; null before the first one,
        // so that an empty file loads after a failed first load.
        this._missing = null;
        this._result = { ok: false, message: '', line: null };
        this._checkPending = false;
        // The message of the last failed read of rules.json, or null.
        this._readError = null;
    }

    get savedText() {
        return this._savedText;
    }

    get readError() {
        return this._readError;
    }

    get hasErrors() {
        return this._readError !== null || !this._result.ok;
    }

    // The example shown for a missing file is no text of the user's, and an
    // empty file holds no rule.
    get hasNoUserRules() {
        return (this._bufferText === EXAMPLE && this._savedText === '') || this._bufferText.trim() === '';
    }

    // `text` is null when there is no file.
    loaded(text) {
        this._readError = null;
        this._missing = text === null;
        this._savedText = text ?? '';
        this._loadedText = text ?? EXAMPLE;
        return { notice: 'dismiss', bufferText: this._loadedText };
    }

    loadFailed(message) {
        this._readError = message;
        return { notice: 'dismiss', bufferText: null };
    }

    edited(text) {
        this._bufferText = text;
        this._checkPending = true;
    }

    // `result` is what checkRules returned for the buffer text.
    checked(result) {
        this._result = result;
        this._checkPending = false;
    }

    saved() {
        this._readError = null;
        this._missing = false;
        this._savedText = this._bufferText;
        this._loadedText = this._bufferText;
        return { notice: 'dismiss', bufferText: null };
    }

    // `text` is null when there is no file.
    diskChanged(text) {
        // A reload that failed took the notice away.
        const noticeLost = this._readError !== null && this._edited && this._reloadText !== this._loadedText;
        this._readError = null;
        const missing = text === null;
        const savedText = text ?? '';
        if (savedText === this._savedText && missing === this._missing)
            return { notice: noticeLost ? 'show' : 'keep', bufferText: null };
        if (!this._edited)
            return this.loaded(text);
        this._savedText = savedText;
        this._missing = missing;
        // The file can again hold what the user started from.
        return { notice: savedText === this._loadedText ? 'dismiss' : 'show', bufferText: null };
    }

    diskReadFailed(message) {
        this._readError = message;
        return { notice: 'keep', bufferText: null };
    }

    // Save takes a valid, changed text only: the extension loads no rule at
    // all from a file with one error. Apply waits for a save only after an
    // edit: the example shown for a missing file is no change of the user's.
    get view() {
        return {
            canSave: this._modified && !this._checkPending && this._result.ok,
            // Also for an edit taken back while the file has changed: only a
            // reload then shows what is on disk.
            canRevert: this._edited || this._bufferText !== this._reloadText,
            canApply: !(this._modified && this._edited),
            isError: this.hasErrors,
            ...this._status,
        };
    }

    get _modified() {
        return this._bufferText !== this._savedText;
    }

    get _edited() {
        return this._bufferText !== this._loadedText;
    }

    // The text a load would put in the buffer now.
    get _reloadText() {
        return this._missing ? EXAMPLE : this._savedText;
    }

    get _status() {
        if (this._readError !== null)
            return { title: `Cannot read ${RULES_FILE}`, subtitle: this._readError };
        if (this._result.ok)
            return { title: `Valid, ${rulesLabel(this._result.count)}`, subtitle: this._validSubtitle };
        const { line, message } = this._result;
        return { title: line ? `Error on line ${line}` : 'Error', subtitle: message };
    }

    get _validSubtitle() {
        if (!this._modified)
            return '';
        if (this._missing && this._loadedText === EXAMPLE && !this._edited)
            return `Example only. ${RULES_FILE} does not exist. Save to create it.`;
        return 'Not saved';
    }
}
