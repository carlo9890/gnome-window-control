#!/usr/bin/env -S gjs -m
// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//
// Check the parts of the preferences window that import no GTK: the shortcut
// list against the schema, the rules editor's validation, its file access and
// its state against the file on disk. Run from anywhere, without a display or a
// GNOME session:
//
//     env -u GI_TYPELIB_PATH gjs -m tests/check-prefs.js
//
// Exits 0 when every check passes, 1 when any fails.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import { ROOT, check, report } from './check-helper.js';

const PREFS = `${ROOT}/window-control@carlo9890.github.io/prefs`;
const { SHORTCUT_GROUPS, acceleratorLabel, displayAccelerator, needsModifier, storedAccelerator } = await import(GLib.filename_to_uri(`${PREFS}/../shortcut-list.js`, null));
const { prependRule, checkRules, elementOffsets, ruleSummary } = await import(GLib.filename_to_uri(`${PREFS}/rules-check.js`, null));
const { dropInNames, windowRuleText } = await import(GLib.filename_to_uri(`${PREFS}/../rules-format.js`, null));
const { readText, writeText } = await import(GLib.filename_to_uri(`${PREFS}/rules-disk.js`, null));
const { regularFileNames } = await import(GLib.filename_to_uri(`${PREFS}/../rules-files.js`, null));
const { RulesState } = await import(GLib.filename_to_uri(`${PREFS}/rules-state.js`, null));

// The access(2) mode bits.
const R_OK = 4, W_OK = 2;

const SCRATCH = GLib.dir_make_tmp('wctl-check-prefs-XXXXXX');

// The criticals GLib logs, so a check can assert that a call logs none.
const criticals = [];
GLib.log_set_writer_func((level, fields) => {
    const message = new TextDecoder().decode(fields.MESSAGE);
    if (level === GLib.LogLevelFlags.LEVEL_CRITICAL)
        criticals.push(message);
    printerr(message);
    return GLib.LogWriterOutput.HANDLED;
});

// -- the shortcut list holds every shortcut key of the schema, once ----------

{
    const [, bytes] = GLib.file_get_contents(
        `${ROOT}/window-control@carlo9890.github.io/schemas/org.gnome.shell.extensions.window-control.gschema.xml`);
    const xml = new TextDecoder().decode(bytes);
    const schemaKeys = [...xml.matchAll(/<key name="([^"]+)" type="as">/g)].map(m => m[1]).sort();
    const listed = SHORTCUT_GROUPS.flatMap(group => group.keys.map(([key]) => key));
    check('the schema has shortcut keys', schemaKeys.length > 0);
    check('the prefs list each shortcut key once', new Set(listed).size === listed.length, listed.join(', '));
    check('the prefs list exactly the schema shortcut keys',
        JSON.stringify([...listed].sort()) === JSON.stringify(schemaKeys),
        `prefs: ${[...listed].sort()}\n    schema: ${schemaKeys}`);
    check('every shortcut row has a title', listed.length === new Set(SHORTCUT_GROUPS.flatMap(group =>
        group.keys.filter(([, title]) => title).map(([key]) => key))).size);
}

// -- a tile shortcut key names a tile position --------------------------------

{
    const { tilePosition } = await import(GLib.filename_to_uri(`${PREFS}/../shortcut-list.js`, null));
    const { TILE_CELLS } = await import(GLib.filename_to_uri(`${PREFS}/../rules-format.js`, null));
    const unknown = SHORTCUT_GROUPS[0].keys.map(([key]) => key).filter(key => !Object.hasOwn(TILE_CELLS, tilePosition(key)));
    check('each tile shortcut but the cycle names a tile position', JSON.stringify(unknown) === '["cycle-wide"]' &&
        tilePosition('cycle-wide') === null, unknown.join(', '));
}

// -- a row shows a numpad key by its digit -----------------------------------

{
    for (const [stored, shown] of [['<Super><Control>KP_Home', '<Super><Control>KP_7'],
        ['<Super><Control>KP_Begin', '<Super><Control>KP_5'], ['<Super>KP_Insert', '<Super>KP_0'],
        ['<Super>KP_Delete', '<Super>KP_Decimal'], ['<Super>KP_Page_Down', '<Super>KP_3'],
        ['<Super>KP_Next', '<Super>KP_3'], ['<Super>KP_Page_Up', '<Super>KP_9'], ['<Super>KP_Prior', '<Super>KP_9']])
        check(`${stored} shows as ${shown}`, displayAccelerator(stored) === shown, displayAccelerator(stored));
    // '' is a disabled shortcut; schwa is a keysym GDK names U+0259.
    for (const stored of ['', '<Super>KP_Add', '<Super><Control>KP_Multiply', '<Super>KP_7', '<Super>schwa', 'a'])
        check(`'${stored}' shows unchanged`, displayAccelerator(stored) === stored, displayAccelerator(stored));
}

// -- a captured numpad digit is stored under its Num-Lock-off name ------------

{
    for (const [captured, stored] of [['<Control><Super>KP_7', '<Control><Super>KP_Home'],
        ['<Super>KP_3', '<Super>KP_Page_Down'], ['<Super>KP_9', '<Super>KP_Page_Up'], ['<Super>KP_5', '<Super>KP_Begin'],
        ['<Super>KP_0', '<Super>KP_Insert'], ['<Super>KP_Decimal', '<Super>KP_Delete']])
        check(`${captured} is stored as ${stored}`, storedAccelerator(captured) === stored, storedAccelerator(captured));
    for (const captured of ['<Super>KP_Home', '<Super>KP_Add', '<Super>z', ''])
        check(`'${captured}' is stored unchanged`, storedAccelerator(captured) === captured, storedAccelerator(captured));
}

// -- the top-bar menu writes a shortcut as the Shortcuts page does -------------

{
    for (const [stored, label] of [['<Super><Control>KP_Home', 'Super+Ctrl+KP 7'],
        ['<Super><Control>KP_Multiply', 'Super+Ctrl+KP *'], ['<Super>comma', 'Super+,'], ['<Super>odiaeresis', 'Super+odiaeresis'], ['<Primary><Alt>KP_Page_Down', 'Ctrl+Alt+KP 3'],
        ['<Shift><Super>a', 'Shift+Super+A'], ['<Super>Page_Up', 'Super+Page Up'], ['F5', 'F5']])
        check(`${stored} reads ${label} in the menu`, acceleratorLabel(stored) === label, acceleratorLabel(stored));
}

// -- the rules editor's validation -------------------------------------------

{
    const valid = checkRules('[{"match":{"class":"kitty"},"tile":"left"},{"match":{"title":"a"},"center":"both"}]');
    check('a valid file counts its rules', valid.ok && valid.count === 2, JSON.stringify(valid));
    check('an empty array is valid', checkRules('[]').ok && checkRules('[]').count === 0);

    const syntax = checkRules('[\n  { "match": { "class": "kitty" } "tile": "left" }\n]');
    check('a JSON syntax error is not ok', !syntax.ok);
    check('a JSON syntax error names its line', syntax.line === 2, JSON.stringify(syntax));

    const rule = checkRules('[\n  { "match": { "class": "a" }, "tile": "left" },\n\n  { "match": { "class": "b" }, "tile": "middle" }\n]');
    check('a rule error carries the grammar message',
        !rule.ok && rule.message.startsWith('rules[1].tile: must be one of'), JSON.stringify(rule));
    check('a rule error names the line its rule starts on', rule.line === 4, JSON.stringify(rule));

    // The editor's GtkTextBuffer ends a line at \n, \r\n, \r and U+2029, not
    // at U+2028. JSON.parse counts no U+2029. Rule b is on line 3 of each
    // text, and on line 4 after a U+2029.
    const lines = (end, title) => ['[', `{ "match": { "title": "${title}" }, "tile": "left" },`,
        '{ "match": { "class": "b" }, "tile": "middle" }', ']'].join(end);
    const syntaxError = text => text.replace('}, "tile": "middle"', '} "tile": "middle"');
    for (const [name, end, title, line] of [['LF', '\n', 'a', 3], ['CRLF', '\r\n', 'a', 3], ['CR', '\r', 'a', 3],
        ['U+2029 in a string', '\n', 'a\u2029b', 4], ['U+2028 in a string', '\n', 'a\u2028b', 3]]) {
        const ruleError = checkRules(lines(end, title));
        check(`a rule error names the editor's line with ${name}`, ruleError.line === line, JSON.stringify(ruleError));
        const jsonError = checkRules(syntaxError(lines(end, title)));
        check(`a JSON syntax error names the editor's line with ${name}`,
            jsonError.message.startsWith('JSON.parse') && jsonError.line === line, JSON.stringify(jsonError));
    }

    const top = checkRules('{"match": {}}');
    check('an error with no place in the text has no line',
        !top.ok && top.line === null && top.message === 'the top-level value must be an array of rules',
        JSON.stringify(top));
}

// -- the rules editor's state: the edit against the file on disk --------------

{
    const EXAMPLE = '[\n  { "match": { "class": "org.gnome.TextEditor" }, "tile": "left" }\n]\n';
    const ONE_RULE = '[{"match":{"class":"a"},"tile":"left"}]';
    const TWO_RULES = '[{"match":{"class":"a"},"tile":"left"},{"match":{"class":"b"},"tile":"right"}]';

    const expect = (name, actual, expected) => check(name, actual === expected, `${actual}\n    expected: ${expected}`);
    const shown = state => {
        const { canSave, canRevert, canApply, isError, title, subtitle } = state.view;
        const buttons = [canSave && 'Save', canRevert && 'Revert', canApply && 'Apply'].filter(button => button);
        return [isError ? 'error' : 'ok', title, subtitle, buttons.join(' ')].join(' | ');
    };
    const returned = ({ notice, bufferText }) => `${notice} ${JSON.stringify(bufferText)}`;
    const edit = (state, text) => {
        state.edited(text);
        state.checked(checkRules(text));
    };
    const load = text => {
        const state = new RulesState();
        edit(state, state.loaded(text).bufferText);
        return state;
    };

    // The first load.
    expect('a loaded file replaces the text', returned(new RulesState().loaded('[]')), 'dismiss "[]"');
    expect('a loaded file is valid and unchanged', shown(load(ONE_RULE)), 'ok | Valid, 1 rule |  | Apply');
    check('a loaded valid file has no error', !load(ONE_RULE).hasErrors);
    expect('a missing file loads the example', new RulesState().loaded(null).bufferText, EXAMPLE);
    {
        const state = load(null);
        expect('the example can be saved and is no edit', shown(state),
            'ok | Valid, 1 rule | Example only. rules.json does not exist. Save to create it. | Save Apply');
        edit(state, '[]');
        expect('an edit of the example is an edit', shown(state), 'ok | Valid, 0 rules | Not saved | Save Revert');
    }
    {
        const state = new RulesState();
        expect('a failed first load keeps the buffer', returned(state.loadFailed('no access')), 'dismiss null');
        expect('a failed first load leaves only Apply', shown(state),
            'error | Cannot read rules.json | no access | Apply');
        check('a failed first load is an error', state.hasErrors && state.readError === 'no access');
        expect('a file that can be read after a failed first load replaces the text',
            returned(state.diskChanged('[]')), 'dismiss "[]"');
        edit(state, '[]');
        expect('a file that can be read after a failed first load is shown', shown(state),
            'ok | Valid, 0 rules |  | Apply');
    }

    // An edit and its check.
    {
        const state = load('[]');
        state.edited(ONE_RULE);
        expect('an edit with a pending check cannot be saved', shown(state), 'ok | Valid, 0 rules | Not saved | Revert');
        state.checked(checkRules(ONE_RULE));
        expect('a checked edit can be saved', shown(state), 'ok | Valid, 1 rule | Not saved | Save Revert');
        edit(state, '[]');
        expect('an edit back to the loaded text is no edit', shown(state), 'ok | Valid, 0 rules |  | Apply');
        edit(state, '{}');
        expect('an invalid text cannot be saved', shown(state),
            'error | Error | the top-level value must be an array of rules | Revert');
        check('an invalid text is an error', state.hasErrors && state.readError === null);
        state.edited('[\n1]');
        state.checked({ ok: false, message: 'no rule', line: 2 });
        expect('an error with a line names it', shown(state), 'error | Error on line 2 | no rule | Revert');
        state.edited('[]');
        expect('the last check result stays until the next check', shown(state),
            'error | Error on line 2 | no rule | Apply');
    }

    // A save.
    {
        const state = load(null);
        edit(state, ONE_RULE);
        expect('a save dismisses the notice and keeps the buffer', returned(state.saved()), 'dismiss null');
        expect('a saved text is unchanged', shown(state), 'ok | Valid, 1 rule |  | Apply');
        expect('a save gives the text on disk', state.savedText, ONE_RULE);
        expect('the disk change of the save itself does nothing', returned(state.diskChanged(ONE_RULE)), 'keep null');
        edit(state, '[]');
        expect('an edit after a save is an edit', shown(state), 'ok | Valid, 0 rules | Not saved | Save Revert');
        state.diskReadFailed('no access');
        state.saved();
        expect('a save clears a read error', shown(state), 'ok | Valid, 0 rules |  | Apply');
    }

    // A change on disk with no edit.
    {
        const state = load('[]');
        expect('a disk change with no edit reloads', returned(state.diskChanged('{}')), 'dismiss "{}"');
        edit(state, '{}');
        expect('a reloaded file is unchanged', shown(state),
            'error | Error | the top-level value must be an array of rules | Apply');
        const deleted = state.diskChanged(null);
        expect('a deleted file with no edit dismisses the notice', deleted.notice, 'dismiss');
        expect('a deleted file with no edit loads the example', deleted.bufferText, EXAMPLE);
        edit(state, EXAMPLE);
        expect('a file that stays deleted does nothing', returned(state.diskChanged(null)), 'keep null');
        expect('an empty file is no missing file', returned(state.diskChanged('')), 'dismiss ""');
        edit(state, '');
        expect('a deleted empty file loads the example', state.diskChanged(null).bufferText, EXAMPLE);
    }

    // A change on disk under an edit.
    {
        const state = load('[]');
        edit(state, ONE_RULE);
        expect('a disk change under an edit shows the notice and keeps the edit',
            returned(state.diskChanged(TWO_RULES)), 'show null');
        expect('an edit over a disk change can be saved', shown(state), 'ok | Valid, 1 rule | Not saved | Save Revert');
        expect('a save over a disk change expects the text on disk', state.savedText, TWO_RULES);
        expect('a repeated disk event keeps the notice', returned(state.diskChanged(TWO_RULES)), 'keep null');
        expect('the next disk change shows a new notice', returned(state.diskChanged('')), 'show null');
        expect('a file that is again what the user started from dismisses the notice',
            returned(state.diskChanged('[]')), 'dismiss null');
        expect('a file deleted under an edit shows the notice', returned(state.diskChanged(null)), 'show null');
        expect('a repeated event of the deleted file keeps the notice', returned(state.diskChanged(null)), 'keep null');
        expect('a save over a deleted file expects no text', state.savedText, '');
        state.diskChanged(ONE_RULE);
        expect('an edit that is what the disk holds has nothing to save', shown(state),
            'ok | Valid, 1 rule |  | Revert Apply');
        expect('a reload replaces the edit', returned(state.loaded('{}')), 'dismiss "{}"');
    }

    // A read that fails after the first load.
    {
        const state = load('[]');
        expect('a failed read of a disk change keeps the notice and the buffer',
            returned(state.diskReadFailed('no access')), 'keep null');
        expect('a failed read is the status of a valid text', shown(state),
            'error | Cannot read rules.json | no access | Apply');
        expect('the same text read again changes nothing', returned(state.diskChanged('[]')), 'keep null');
        expect('the same text read again clears the read error', shown(state), 'ok | Valid, 0 rules |  | Apply');
        edit(state, ONE_RULE);
        state.diskReadFailed('no access');
        expect('an edit survives a failed read', shown(state),
            'error | Cannot read rules.json | no access | Save Revert');
        expect('a failed reload dismisses the notice and keeps the edit',
            returned(state.loadFailed('still no access')), 'dismiss null');
        expect('a failed reload keeps the buttons of the edit', shown(state),
            'error | Cannot read rules.json | still no access | Save Revert');
        expect('another text read after a failed read shows the notice',
            returned(state.diskChanged(TWO_RULES)), 'show null');
        expect('another text read after a failed read clears the read error', shown(state),
            'ok | Valid, 1 rule | Not saved | Save Revert');
        state.diskReadFailed('no access');
        edit(state, state.loaded('[]').bufferText);
        expect('a load clears the read error', shown(state), 'ok | Valid, 0 rules |  | Apply');
    }

    // An edit taken back while another program changed the file.
    {
        const state = load('[]');
        edit(state, ONE_RULE);
        state.diskChanged(TWO_RULES);
        edit(state, '[]');
        expect('an edit taken back over a disk change can still load the file', shown(state),
            'ok | Valid, 0 rules | Not saved | Save Revert Apply');
        state.diskChanged('[]');
        expect('no revert once the file is what the buffer holds', shown(state), 'ok | Valid, 0 rules |  | Apply');
    }

    // A reload that fails takes the notice away.
    {
        const state = load('[]');
        edit(state, ONE_RULE);
        state.diskChanged(TWO_RULES);
        state.loadFailed('no access');
        expect('the notice returns when the changed file can be read again',
            returned(state.diskChanged(TWO_RULES)), 'show null');
        const untouched = load(null);
        edit(untouched, ONE_RULE);
        untouched.diskReadFailed('no access');
        expect('no notice for a file that is still missing', returned(untouched.diskChanged(null)), 'keep null');
    }
    {
        const state = new RulesState();
        state.loadFailed('no access');
        expect('an empty file loads after a failed first load', returned(state.diskChanged('')), 'dismiss ""');
    }

    // Whether the rule of the top-bar menu starts a new list.
    check('the example for a missing file holds no rule of the user', load(null).hasNoUserRules);
    check('the example saved in the file is a rule of the user', !load(EXAMPLE).hasNoUserRules);
    check('a blank file holds no rule of the user', load(' \n').hasNoUserRules);
    check('a file with a rule holds a rule of the user', !load(ONE_RULE).hasNoUserRules);
}

// -- the rule the top-bar menu makes, added to the editor's text --------------

{
    const rule = windowRuleText('kitty "x"', { x: -5, y: 20, width: 800, height: 600 });
    check('the rule from the focused window is one valid rule that matches the class',
        checkRules(`[${rule}]`).ok && JSON.stringify(JSON.parse(rule)) ===
            '{"match":{"class":"kitty \\"x\\""},"place":[-5,20,800,600]}', rule);
    const R = '{ "match": { "class": "b" }, "tile": "right" }';
    for (const [name, text, expected] of [
        ['an empty array', '[]', `[\n  ${R}\n]\n`],
        ['an empty array over lines', '[\n]\n', `[\n  ${R}\n]\n`],
        ['a file with a rule', '[\n    {"match": {"class": "a"}, "tile": "left"}\n]\n',
            `[\n  ${R},\n    {"match": {"class": "a"}, "tile": "left"}\n]\n`],
        ['a file with CRLF line ends', '[\r\n  {"match": {"class": "a"}, "tile": "left"}\r\n]\r\n',
            `[\n  ${R},\r\n  {"match": {"class": "a"}, "tile": "left"}\r\n]\r\n`],
        ['a file on one line', '[{"match":{"class":"a"},"tile":"left"}]',
            `[\n  ${R},\n  {"match":{"class":"a"},"tile":"left"}]`],
    ]) {
        const added = prependRule(text, R);
        check(`a rule is added first to ${name}, and the text stays valid`,
            added === expected && JSON.parse(added)[0].match.class === 'b', JSON.stringify(added));
    }
    for (const [name, text] of [['an empty text', ''], ['a JSON error', '[{]'], ['an object', '{}']])
        check(`no rule is added to ${name}`, prependRule(text, R) === null);
}

// -- the drop-in list: which names, in which order, and each file's summary --

{
    const names = dropInNames(['b.json', '.b.json.tmp', 'a.json~', '10-a.json', 'B.json', 'a.json.off',
        '9-b.json', 'a-b.json', 'a.json', 'notes.txt']);
    check('dropInNames keeps the drop-in names in byte order',
        JSON.stringify(names) === JSON.stringify(['10-a.json', '9-b.json', 'B.json', 'a-b.json', 'a.json', 'b.json']),
        JSON.stringify(names));
    check('a valid drop-in counts its rules',
        ruleSummary('[{"match":{"class":"a"},"tile":"left"},{"match":{"class":"b"},"tile":"right"}]') === '2 rules');
    check('a drop-in with one rule says rule', ruleSummary('[{"match":{"class":"a"},"tile":"left"}]') === '1 rule');
    check('an empty array has 0 rules', ruleSummary('[]') === '0 rules');
    const invalid = ruleSummary('[{"match":{"class":"a"},"tile":"middle"}]');
    check('an invalid drop-in shows the grammar message', invalid.startsWith('rules[0].tile: must be one of'), invalid);
    const empty = ruleSummary('');
    check('an empty file shows the parse error', empty === checkRules('').message && empty !== '', empty);
}

// -- the folder listing skips a name Gio cannot hand out ----------------------

{
    // Not UTF-8, so get_name() throws for it.
    GLib.spawn_sync(null, ['sh', '-c', ': > "$0/$(printf \'bad\\377.json\')"', SCRATCH], null,
        GLib.SpawnFlags.SEARCH_PATH, null);
    GLib.file_set_contents(`${SCRATCH}/a.json`, '[]');
    GLib.mkdir_with_parents(`${SCRATCH}/folder.json`, 0o755);
    const infos = [...Gio.File.new_for_path(SCRATCH).enumerate_children('standard::name,standard::type',
        Gio.FileQueryInfoFlags.NONE, null)];
    const names = regularFileNames(infos);
    check('the listing holds all three entries', infos.length === 3, `${infos.length}`);
    check('regularFileNames skips a folder and a name that is not UTF-8',
        JSON.stringify(names) === '["a.json"]', JSON.stringify(names));
}

// -- the editor reads rules.json only when it is a regular file ---------------

{
    const folder = `${SCRATCH}/read`;
    GLib.mkdir_with_parents(folder, 0o755);
    const file = Gio.File.new_for_path(`${folder}/rules.json`);
    check('no rules.json reads as null', readText(file) === null);
    GLib.file_set_contents(file.get_path(), '[]');
    check('a rules.json reads as its text', readText(file) === '[]');

    // A lenient decoder reads U+FFFD in place of the Latin-1 é, and a save
    // writes that back.
    GLib.file_set_contents(file.get_path(), new Uint8Array([0x5b, 0x22, 0x43, 0x61, 0x66, 0xe9, 0x22, 0x5d]));
    let undecodable = null;
    try {
        readText(file);
    } catch (e) {
        undecodable = e;
    }
    check('a rules.json that is not UTF-8 is an error, not text', undecodable !== null, `${undecodable}`);
    GLib.unlink(file.get_path());

    // Without the type check this read never returns: nothing writes to the FIFO.
    GLib.spawn_command_line_sync(`mkfifo ${GLib.shell_quote(file.get_path())}`);
    let refusal = null;
    try {
        readText(file);
    } catch (e) {
        refusal = e;
    }
    check('a FIFO rules.json is refused before it is opened',
        refusal?.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_REGULAR_FILE) === true, `${refusal}`);

    // The open of a FIFO for a write does not return either, directly or
    // through a link, and the refused save must leave no temporary link.
    const link = Gio.File.new_for_path(`${folder}/link.json`);
    link.make_symbolic_link('rules.json', null);
    const refusals = [file, link].map(target => {
        try {
            writeText(target, '[]', '');
            return null;
        } catch (e) {
            return e;
        }
    });
    check('a save to a FIFO is refused before it is opened, behind a link too',
        refusals.every(e => e?.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_REGULAR_FILE) === true),
        `${refusals}`);
    const left = [...Gio.File.new_for_path(folder).enumerate_children('standard::name',
        Gio.FileQueryInfoFlags.NONE, null)].map(info => info.get_name()).filter(name => name.startsWith('.'));
    check('a refused save leaves no temporary link', left.length === 0, JSON.stringify(left));
    GLib.unlink(file.get_path());

    // The link has no target now: that is no file, as for wctl.
    check('a link without a target reads as null', readText(link) === null);
    GLib.unlink(link.get_path());

    // A link that cannot be followed is not "no file": the target can exist.
    link.make_symbolic_link('link.json', null);
    let loop = null;
    try {
        readText(link);
    } catch (e) {
        loop = e;
    }
    check('a link to itself is an error, not an absent file', loop !== null, `${loop}`);
    GLib.unlink(link.get_path());
}

// -- a save through a symlink keeps the link, and fails before it writes ------

{
    const config = `${SCRATCH}/config`;
    const target = `${SCRATCH}/dotfiles/rules.json`;
    GLib.mkdir_with_parents(config, 0o755);
    GLib.mkdir_with_parents(`${SCRATCH}/dotfiles`, 0o755);
    GLib.file_set_contents(target, 'old');
    const file = Gio.File.new_for_path(`${config}/rules.json`);
    file.make_symbolic_link('../dotfiles/rules.json', null);
    const read = path => new TextDecoder().decode(GLib.file_get_contents(path)[1]);
    const isLink = () => file.query_info('standard::is-symlink',
        Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null).get_is_symlink();

    // Given the link itself, Gio writes in place and empties the target at
    // the open, and a crash before the write left it empty.
    const writeAll = Gio.OutputStream.prototype.write_all;
    let atFirstWrite = null;
    Gio.OutputStream.prototype.write_all = function (...args) {
        atFirstWrite ??= read(target);
        return writeAll.apply(this, args);
    };
    try {
        writeText(file, 'new', 'old');
    } finally {
        Gio.OutputStream.prototype.write_all = writeAll;
    }
    check('a save through a symlink keeps the old target until the new text is complete',
        atFirstWrite === 'old', JSON.stringify(atFirstWrite));
    check('a save through a symlink writes the target', read(target) === 'new', read(target));
    check('a save through a symlink leaves a symlink', isLink());
    const entries = [...Gio.File.new_for_path(config).enumerate_children('standard::name',
        Gio.FileQueryInfoFlags.NONE, null)].map(info => info.get_name());
    check('a save leaves no temporary link behind', JSON.stringify(entries) === '["rules.json"]',
        JSON.stringify(entries));
    const targetEntries = [...Gio.File.new_for_path(`${SCRATCH}/dotfiles`).enumerate_children('standard::name',
        Gio.FileQueryInfoFlags.NONE, null)].map(info => info.get_name());
    check('a save through a symlink leaves no temporary file beside the target',
        JSON.stringify(targetEntries) === '["rules.json"]', JSON.stringify(targetEntries));

    // The folder takes no new entry, so the new link cannot be made. The
    // target is still writable: a save that reports a failure must not
    // have changed it.
    GLib.chmod(config, 0o555);
    // Root writes to a read-only folder, so the case proves nothing there.
    const readOnly = GLib.access(config, W_OK) !== 0;
    let failure = null;
    try {
        if (readOnly)
            writeText(file, 'lost', 'new');
    } catch (e) {
        failure = e;
    }
    GLib.chmod(config, 0o755);
    if (readOnly) {
        check('a save fails when the folder takes no new link', failure !== null);
        check('a failed save leaves the target as it was', read(target) === 'new', read(target));
    } else {
        print('SKIP  the read-only folder case: this user writes to a read-only folder');
    }

    const plain = Gio.File.new_for_path(`${config}/plain.json`);
    writeText(plain, 'text', '');
    check('a save of a new regular file writes it', read(plain.get_path()) === 'text');
    const criticalsBefore = criticals.length;
    writeText(plain, 'again', 'text');
    check('a save over a regular file writes it', read(plain.get_path()) === 'again');
    check('a save over a regular file logs no critical', criticals.length === criticalsBefore,
        JSON.stringify(criticals.slice(criticalsBefore)));
}

// -- a failed save through a symlink names the real cause --------------------

{
    const config = `${SCRATCH}/causes`;
    const real = `${SCRATCH}/causes-real`;
    GLib.mkdir_with_parents(config, 0o755);
    GLib.mkdir_with_parents(real, 0o755);
    const file = Gio.File.new_for_path(`${config}/rules.json`);
    const saveError = (linkTarget, lastRead = '') => {
        file.make_symbolic_link(linkTarget, null);
        try {
            writeText(file, 'new', lastRead);
            return null;
        } catch (e) {
            return e;
        } finally {
            GLib.unlink(file.get_path());
        }
    };
    const failsWith = (error, code) => error?.matches(Gio.IOErrorEnum, code) === true;

    check('a save to a target in a missing folder reports not found',
        failsWith(saveError('../absent/rules.json'), Gio.IOErrorEnum.NOT_FOUND));
    check('a save through a real link loop still reports the loop',
        failsWith(saveError('rules.json'), Gio.IOErrorEnum.TOO_MANY_LINKS));

    const target = `${real}/rules.json`;
    GLib.file_set_contents(target, 'old');
    GLib.chmod(target, 0o444);
    // Root opens a read-only file for a write, so the case proves nothing there.
    if (GLib.access(target, W_OK) !== 0) {
        check('a save to a read-only target reports permission denied',
            failsWith(saveError('../causes-real/rules.json', 'old'), Gio.IOErrorEnum.PERMISSION_DENIED));
        const [, bytes] = GLib.file_get_contents(target);
        check('a refused save leaves the read-only target as it was',
            new TextDecoder().decode(bytes) === 'old');
    } else {
        print('SKIP  the read-only target case: this user writes to a read-only file');
    }
    const entries = [...Gio.File.new_for_path(config).enumerate_children('standard::name',
        Gio.FileQueryInfoFlags.NONE, null)].map(info => info.get_name());
    check('a failed save leaves no temporary link', entries.length === 0, JSON.stringify(entries));
}

// -- a save refuses a file that changed since it was read --------------------

{
    const folder = `${SCRATCH}/changed`;
    GLib.mkdir_with_parents(`${folder}/config`, 0o755);
    GLib.mkdir_with_parents(`${folder}/dotfiles`, 0o755);
    const path = `${folder}/config/rules.json`;
    const read = p => new TextDecoder().decode(GLib.file_get_contents(p)[1]);
    const saveError = (savedPath, lastRead) => {
        try {
            writeText(Gio.File.new_for_path(savedPath), 'edited', lastRead);
            return null;
        } catch (e) {
            return e;
        }
    };
    const refusedAsChanged = error => error?.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.WRONG_ETAG) === true;

    GLib.file_set_contents(path, 'from another program');
    check('a save refuses a file that changed since it was read', refusedAsChanged(saveError(path, 'old')));
    check('a refused save keeps the changed file', read(path) === 'from another program', read(path));
    check('a save refuses a file created since a read that found none', refusedAsChanged(saveError(path, '')));
    GLib.unlink(path);
    check('a save refuses a file deleted since it was read', refusedAsChanged(saveError(path, 'old')));
    check('a refused save does not bring a deleted file back', !GLib.file_test(path, GLib.FileTest.EXISTS));

    // No event in the watched folder reports a change to the target.
    const target = `${folder}/dotfiles/rules.json`;
    const link = `${folder}/config/linked.json`;
    GLib.file_set_contents(target, 'from another program');
    Gio.File.new_for_path(link).make_symbolic_link('../dotfiles/rules.json', null);
    check('a save through a symlink refuses a target that changed since it was read',
        refusedAsChanged(saveError(link, 'old')));
    check('a refused save keeps the changed target', read(target) === 'from another program', read(target));
    const linkNames = [...Gio.File.new_for_path(`${folder}/config`).enumerate_children('standard::name',
        Gio.FileQueryInfoFlags.NONE, null)].map(info => info.get_name()).filter(name => name.includes('linked.json'));
    check('a save refused through a symlink leaves no temporary link', JSON.stringify(linkNames) === '["linked.json"]',
        JSON.stringify(linkNames));

    // The editor read no text from it, so it has none to compare.
    const undecodable = `${folder}/config/latin1.json`;
    const latin1 = new Uint8Array([0x5b, 0x22, 0x43, 0x61, 0x66, 0xe9, 0x22, 0x5d]);
    GLib.file_set_contents(undecodable, latin1);
    check('a save refuses to overwrite a file that is not UTF-8', saveError(undecodable, '') !== null);
    check('a refused save keeps the bytes of a file that is not UTF-8',
        JSON.stringify([...GLib.file_get_contents(undecodable)[1]]) === JSON.stringify([...latin1]));
}

// -- a write that fails partway leaves the old text ----------------------------

{
    // A file-size limit makes write() fail partway, as a full disk does, and
    // needs no privileges. The save runs in a child, which the limit binds.
    const folder = `${SCRATCH}/partial`;
    const real = `${SCRATCH}/partial-real`;
    GLib.mkdir_with_parents(folder, 0o755);
    GLib.mkdir_with_parents(real, 0o755);
    const script = `${SCRATCH}/save-limited.js`;
    GLib.file_set_contents(script, `
        import Gio from 'gi://Gio';
        import GLib from 'gi://GLib';
        import System from 'system';
        const { readText, writeText } = await import(${JSON.stringify(GLib.filename_to_uri(`${PREFS}/rules-disk.js`, null))});
        const [path, other, otherPath, during] = System.programArgs;
        const file = Gio.File.new_for_path(path);
        // As the page does after a failed read.
        let lastRead = '';
        try {
            lastRead = readText(file) ?? '';
        } catch {}
        if (during) {
            const writeAll = Gio.OutputStream.prototype.write_all;
            let fired = false;
            Gio.OutputStream.prototype.write_all = function (...args) {
                if (!fired)
                    GLib.file_set_contents(otherPath, other);
                fired = true;
                return writeAll.apply(this, args);
            };
        } else if (other) {
            const replace = Gio.File.prototype.replace;
            Gio.File.prototype.replace = function (...args) {
                GLib.file_set_contents(otherPath, other);
                return replace.apply(this, args);
            };
        }
        try {
            writeText(file, 'n'.repeat(65536), lastRead);
            print('saved');
        } catch {
            print('failed');
        }`);
    const saveLimited = (path, other = '', otherPath = path, during = '') => {
        const [, out] = GLib.spawn_sync(null,
            ['bash', '-c', 'trap "" XFSZ; ulimit -f 8; exec gjs -m "$0" "$1" "$2" "$3" "$4"', script, path, other, otherPath, during],
            null, GLib.SpawnFlags.SEARCH_PATH, null);
        return new TextDecoder().decode(out).trim();
    };
    const read = path => new TextDecoder().decode(GLib.file_get_contents(path)[1]);
    const names = dir => [...Gio.File.new_for_path(dir).enumerate_children('standard::name',
        Gio.FileQueryInfoFlags.NONE, null)].map(info => info.get_name()).sort();

    const regular = `${folder}/rules.json`;
    GLib.file_set_contents(regular, 'old');
    check('a save that cannot finish reports a failure', saveLimited(regular) === 'failed');
    check('a failed write keeps the old text of a regular file', read(regular) === 'old',
        `${read(regular).length} bytes`);
    check('a failed write leaves no temporary file', names(folder).length === 1, JSON.stringify(names(folder)));
    saveLimited(regular, 'from another program');
    check('a failed save keeps text another program wrote meanwhile',
        read(regular) === 'from another program', read(regular));
    GLib.file_set_contents(regular, 'old');
    saveLimited(regular, 'n', regular, 'during');
    check('a failed save keeps a change made during the write',
        read(regular) === 'n', read(regular));
    GLib.file_set_contents(regular, 'n');
    check('a failed save of a longer text with the same start reports a failure',
        saveLimited(regular) === 'failed');
    check('a failed save leaves an old text that is the start of the new text',
        read(regular) === 'n', `${read(regular).length} bytes`);
    GLib.unlink(regular);

    const target = `${real}/rules.json`;
    GLib.file_set_contents(target, 'old');
    Gio.File.new_for_path(regular).make_symbolic_link('../partial-real/rules.json', null);
    check('a save through a link that cannot finish reports a failure', saveLimited(regular) === 'failed');
    check('a failed write keeps the old text of a link target', read(target) === 'old',
        `${read(target).length} bytes`);
    check('a failed write through a link leaves no temporary file',
        names(folder).length === 1 && names(real).length === 1,
        JSON.stringify([names(folder), names(real)]));
    saveLimited(regular, 'from another program', target);
    check('a failed save through a link keeps text another program wrote meanwhile',
        read(target) === 'from another program', read(target));

    GLib.file_set_contents(target, 'old');
    saveLimited(regular, 'from another program', target, 'during');
    check('a failed save through a link keeps a file renamed over the target during the write',
        read(target) === 'from another program', read(target));

    // A file that cannot be read could not be put back, so the save is refused.
    GLib.file_set_contents(target, 'old');
    GLib.chmod(target, 0o200);
    const unreadable = GLib.access(target, R_OK) !== 0;
    const refused = unreadable ? saveLimited(regular) : '';
    GLib.chmod(target, 0o644);
    if (unreadable) {
        check('a save to a file it cannot read is refused', refused === 'failed', refused);
        check('a refused save keeps the text of a file it cannot read', read(target) === 'old',
            `${read(target).length} bytes`);
    } else {
        print('SKIP  the unreadable target case: this user reads a write-only file');
    }
    GLib.unlink(regular);

    const hard = `${real}/hard.json`;
    GLib.file_set_contents(regular, 'old');
    GLib.spawn_command_line_sync(`ln ${GLib.shell_quote(regular)} ${GLib.shell_quote(hard)}`);
    check('a save to a hard link that cannot finish reports a failure', saveLimited(regular) === 'failed');
    check('a failed write keeps the old text of a hard link',
        read(regular) === 'old' && read(hard) === 'old', `${read(hard).length} bytes`);

    // Gio cannot make a temporary file here and writes in place.
    const lockedDir = `${SCRATCH}/partial-locked`;
    const locked = `${lockedDir}/rules.json`;
    GLib.mkdir_with_parents(lockedDir, 0o755);
    GLib.file_set_contents(locked, 'old');
    GLib.chmod(lockedDir, 0o555);
    let lockedResult = null;
    try {
        if (GLib.access(lockedDir, W_OK) !== 0)
            lockedResult = saveLimited(locked);
    } finally {
        GLib.chmod(lockedDir, 0o755);
    }
    if (lockedResult !== null) {
        check('a save in a read-only folder that cannot finish reports a failure', lockedResult === 'failed');
        check('a failed write in a read-only folder keeps the old text', read(locked) === 'old',
            `${read(locked).length} bytes`);
    } else {
        print('SKIP  the failed write in a read-only folder: this user writes to a read-only folder');
    }
}

// -- a close that fails after an in-place write puts the old text back -------

{
    // A cancelled cancellable fails the close of Gio's stream after its
    // fsync, where a disk error fails it: the whole new text is written.
    const folder = `${SCRATCH}/close`;
    GLib.mkdir_with_parents(folder, 0o755);
    const read = path => new TextDecoder().decode(GLib.file_get_contents(path)[1]);
    const names = () => [...Gio.File.new_for_path(folder).enumerate_children('standard::name',
        Gio.FileQueryInfoFlags.NONE, null)].map(info => info.get_name()).sort();
    const saveWithFailingClose = (path, beforeClose = () => {}) => {
        const close = Gio.OutputStream.prototype.close;
        Gio.OutputStream.prototype.close = function () {
            Gio.OutputStream.prototype.close = close;
            beforeClose();
            const cancelled = new Gio.Cancellable();
            cancelled.cancel();
            return close.call(this, cancelled);
        };
        try {
            writeText(Gio.File.new_for_path(path), 'new', 'old');
            return null;
        } catch (e) {
            return e;
        } finally {
            Gio.OutputStream.prototype.close = close;
        }
    };

    const plain = `${folder}/plain.json`;
    GLib.file_set_contents(plain, 'old');
    check('a save whose close fails reports a failure', saveWithFailingClose(plain) !== null);
    check('a failed close keeps the old text of a regular file', read(plain) === 'old', read(plain));
    check('a failed close leaves no temporary file', JSON.stringify(names()) === '["plain.json"]',
        JSON.stringify(names()));

    // Gio writes a hard link in place.
    const regular = `${folder}/rules.json`;
    const hard = `${folder}/hard.json`;
    GLib.file_set_contents(regular, 'old');
    GLib.spawn_command_line_sync(`ln ${GLib.shell_quote(regular)} ${GLib.shell_quote(hard)}`);
    const failure = saveWithFailingClose(regular);
    check('a failed close of a hard link reports a failure', failure !== null);
    check('a failed close puts the old text back in a hard link',
        read(regular) === 'old' && read(hard) === 'old', `${read(regular)} / ${read(hard)}`);
    check('a failed close with the old text back does not report it lost',
        !`${failure}`.includes('could not be written back'), `${failure}`);

    // GLib.file_set_contents() renames a new file over the path.
    const renamed = `${folder}/renamed.json`;
    GLib.file_set_contents(renamed, 'old');
    GLib.spawn_command_line_sync(`ln ${GLib.shell_quote(renamed)} ${GLib.shell_quote(`${folder}/renamed-hard.json`)}`);
    saveWithFailingClose(renamed, () => GLib.file_set_contents(renamed, 'from another program'));
    check('a failed close keeps a file renamed over the path during the save',
        read(renamed) === 'from another program', read(renamed));
}

// -- a save keeps the file's mode, and follows every link ----------------------

{
    const folder = `${SCRATCH}/modes`;
    GLib.mkdir_with_parents(`${folder}/real/deep`, 0o755);
    GLib.mkdir_with_parents(`${folder}/config`, 0o755);
    const read = path => new TextDecoder().decode(GLib.file_get_contents(path)[1]);
    const modeOf = path => Gio.File.new_for_path(path).query_info('unix::mode',
        Gio.FileQueryInfoFlags.NONE, null).get_attribute_uint32('unix::mode') & 0o7777;

    const plain = `${folder}/config/plain.json`;
    GLib.file_set_contents(plain, 'old');
    for (const mode of [0o600, 0o664]) {
        GLib.chmod(plain, mode);
        writeText(Gio.File.new_for_path(plain), 'new', read(plain));
        check(`a save keeps mode ${mode.toString(8)}`, modeOf(plain) === mode, modeOf(plain).toString(8));
    }
    writeText(Gio.File.new_for_path(plain), '', 'new');
    check('a save can write an empty text', read(plain) === '');

    // `..` after a linked folder is the parent of the real folder. A chain of
    // links must end at the file, and each link must stay a link.
    const end = `${folder}/real/rules.json`;
    GLib.file_set_contents(end, 'old');
    Gio.File.new_for_path(`${folder}/config/deep`).make_symbolic_link('../real/deep', null);
    const middle = Gio.File.new_for_path(`${folder}/config/middle.json`);
    middle.make_symbolic_link('deep/../rules.json', null);
    const first = Gio.File.new_for_path(`${folder}/config/rules.json`);
    first.make_symbolic_link('middle.json', null);
    writeText(first, 'new', 'old');
    check('a save through a chain of links writes the last target', read(end) === 'new', read(end));
    const isLink = file => file.query_info('standard::is-symlink',
        Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null).get_is_symlink();
    check('a save through a chain of links keeps each link', isLink(first) && isLink(middle));

    // A hard link stays one file.
    const shared = `${folder}/real/shared.json`;
    const other = `${folder}/real/other.json`;
    GLib.file_set_contents(shared, 'old');
    GLib.spawn_command_line_sync(`ln ${GLib.shell_quote(shared)} ${GLib.shell_quote(other)}`);
    writeText(Gio.File.new_for_path(shared), 'new', 'old');
    check('a save keeps a hard link', read(other) === 'new', read(other));

    // A writable file in a read-only folder still saves.
    const lockedDir = `${folder}/locked`;
    GLib.mkdir_with_parents(lockedDir, 0o755);
    const locked = `${lockedDir}/rules.json`;
    GLib.file_set_contents(locked, 'old');
    GLib.chmod(lockedDir, 0o555);
    // Root writes to a read-only folder, so the case proves nothing there.
    const lockedFolder = GLib.access(lockedDir, W_OK) !== 0;
    try {
        if (lockedFolder)
            writeText(Gio.File.new_for_path(locked), 'new', 'old');
    } finally {
        GLib.chmod(lockedDir, 0o755);
    }
    if (lockedFolder)
        check('a writable file in a read-only folder saves', read(locked) === 'new', read(locked));
    else
        print('SKIP  the writable file in a read-only folder: this user writes to a read-only folder');

    // A link whose name is not UTF-8 is followed.
    const rawDir = GLib.shell_quote(`${folder}/config`);
    GLib.spawn_command_line_sync(`bash -c "printf old > ${rawDir}/$'bad\\377.json'; ln -s $'bad\\377.json' ${rawDir}/raw-middle.json; ln -s raw-middle.json ${rawDir}/raw.json"`);
    writeText(Gio.File.new_for_path(`${folder}/config/raw.json`), 'new', 'old');
    check('a save follows a link to a name that is not UTF-8',
        read(`${folder}/config/raw-middle.json`) === 'new');

    // A link without a target names the file to create.
    const dangling = Gio.File.new_for_path(`${folder}/config/dangling.json`);
    dangling.make_symbolic_link('../real/created.json', null);
    writeText(dangling, 'made', '');
    check('a save through a link without a target creates it',
        read(`${folder}/real/created.json`) === 'made' && isLink(dangling));
}

// -- elementOffsets skips brackets and commas inside strings and nesting ------

{
    const text = '[ {"t": "a,]\\"[{"}, [1, 2], "x,y" ,3]';
    const offsets = elementOffsets(text);
    const starts = offsets.map(offset => text[offset]);
    check('elementOffsets finds each top-level element', offsets.length === 4, JSON.stringify(offsets));
    check('elementOffsets points at each element start',
        JSON.stringify(starts) === JSON.stringify(['{', '[', '"', '3']), JSON.stringify(starts));
    check('an empty array has no element', elementOffsets('[ ]').length === 0);
}

// -- the capture refuses a key without a modifier other than Shift ------------

{
    // The Gdk.ModifierType bits; ALT is MOD1.
    const SHIFT = 1, CONTROL = 4, ALT = 8, SUPER = 1 << 26, HYPER = 1 << 27, META = 1 << 28;
    check('a plain key needs a modifier', needsModifier(0, SHIFT));
    check('Shift alone is not enough', needsModifier(SHIFT, SHIFT));
    check('any modifier other than Shift is enough', [SUPER, CONTROL, ALT, HYPER, META, CONTROL | SHIFT]
        .every(mods => !needsModifier(mods, SHIFT)));
}

GLib.spawn_command_line_sync(`rm -rf ${GLib.shell_quote(SCRATCH)}`);
report();
